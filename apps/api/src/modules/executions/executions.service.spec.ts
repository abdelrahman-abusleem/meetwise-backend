import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PreconditionFailedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { ExecutionsService } from './executions.service';

const MEETING_ID = '33333333-3333-3333-3333-333333333333';
const EXECUTION_ID = '44444444-4444-4444-4444-444444444444';
const FAMILY_ID = '66666666-6666-6666-6666-666666666666';
const ACTOR = {
  id: '55555555-5555-5555-5555-555555555555',
  familyId: FAMILY_ID,
  tokenVersion: 0,
} as never;

type Row = Record<string, unknown>;

interface Script {
  readonly meeting?: Row[];
  readonly memberships?: Row[];
  readonly access?: Row[];
  readonly execution?: Row | null;
  readonly reconciliation?: Row[];
  readonly keepUnknownReceipts?: Row[];
  readonly retryReceipts?: Row[];
  readonly updateReturnsId?: boolean;
  readonly user?: Row;
  readonly sessionLive?: boolean;
}

function fakeDb(script: Script) {
  const writes: { sql: string; values: readonly unknown[] }[] = [];
  const queries: string[] = [];
  const db = {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
      work({
        $queryRaw(parts: TemplateStringsArray, ...values: readonly unknown[]) {
          const sql = parts.join(' ').replace(/\s+/g, ' ');
          queries.push(sql);
          if (sql.includes('FROM auth_sessions'))
            return Promise.resolve(
              script.sessionLive === false ? [] : [{ id: FAMILY_ID }],
            );
          if (sql.includes('FROM execution_keep_unknown_audits'))
            return Promise.resolve(script.keepUnknownReceipts ?? []);
          if (sql.includes('FROM execution_reconciliations'))
            return Promise.resolve(script.reconciliation ?? []);
          if (sql.includes('FROM execution_retry_requests'))
            return Promise.resolve(script.retryReceipts ?? []);
          if (sql.includes('FROM executions'))
            return Promise.resolve(
              script.execution === undefined
                ? []
                : script.execution
                  ? [script.execution]
                  : [],
            );
          if (sql.includes('FROM meetings'))
            return Promise.resolve(
              (script.meeting ?? []).map((row) => ({
                lifecycle: 'ENDED',
                departmentActive: true,
                ...row,
              })),
            );
          if (sql.includes('FROM department_memberships'))
            return Promise.resolve(script.memberships ?? []);
          if (sql.includes('FROM meeting_access'))
            return Promise.resolve(script.access ?? []);
          if (sql.includes('UPDATE executions')) {
            writes.push({ sql, values });
            return Promise.resolve(
              script.updateReturnsId === false
                ? []
                : [{ id: (script.execution as Row | undefined)?.id }],
            );
          }
          throw new Error('unexpected query: ' + sql);
        },
        $executeRaw(
          parts: TemplateStringsArray,
          ...values: readonly unknown[]
        ) {
          writes.push({
            sql: parts.join(' ').replace(/\s+/g, ' '),
            values,
          });
          return Promise.resolve(1);
        },
        user: {
          findUniqueOrThrow: () =>
            Promise.resolve(script.user ?? { role: 'MEMBER', isActive: true }),
        },
      }),
  };
  const authority = {
    assertActiveSystemActor: () => Promise.resolve(undefined),
  };
  const service = new ExecutionsService(
    db as never,
    authority,
    new ConfigService({ PHASE7_EXECUTION_MAX_ATTEMPTS: '3' }),
  );
  return { service, writes, queries };
}

const baseExecution = {
  id: EXECUTION_ID,
  operation: 'CREATE',
  destination: 'github',
  targetKey: 'org/repo',
  status: 'RETRYABLE_FAILED',
  attemptCount: 1,
  externalId: null,
  externalUrl: null,
  version: 3,
  meetingId: MEETING_ID,
  routeEnabled: true,
};

describe('execution status, retry and operator resolution', () => {
  it('returns status and the external URL for a visible meeting', async () => {
    const { service } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      execution: {
        ...baseExecution,
        status: 'SUCCEEDED',
        externalId: '42',
        externalUrl: 'https://github.com/org/repo/issues/42',
      },
    });
    await expect(service.status(ACTOR, EXECUTION_ID)).resolves.toEqual({
      id: EXECUTION_ID,
      destination: 'github',
      status: 'SUCCEEDED',
      version: 3,
      externalId: '42',
      externalUrl: 'https://github.com/org/repo/issues/42',
      retryAllowed: false,
    });
  });

  it('offers retry only for a proven no-effect execution', async () => {
    const { service } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      execution: baseExecution,
    });
    await expect(service.status(ACTOR, EXECUTION_ID)).resolves.toMatchObject({
      status: 'RETRYABLE_FAILED',
      retryAllowed: true,
    });
  });

  it('refuses further retries after the deployment attempt limit', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'APPROVER' }],
      execution: { ...baseExecution, attemptCount: 3 },
    });
    await expect(service.status(ACTOR, EXECUTION_ID)).resolves.toMatchObject({
      retryAllowed: false,
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key', '"3"'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writes).toHaveLength(0);
  });

  it('hides a foreign meeting from an uninvolved member', async () => {
    const { service } = fakeDb({
      meeting: [
        {
          id: MEETING_ID,
          departmentId: '77777777-7777-7777-7777-777777777777',
          visibility: 'PRIVATE',
        },
      ],
      memberships: [],
      access: [],
      execution: baseExecution,
    });
    await expect(service.status(ACTOR, EXECUTION_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rejects malformed identifiers without touching storage', async () => {
    const { service, queries } = fakeDb({});
    await expect(service.status(ACTOR, 'not-a-uuid')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(queries).toHaveLength(0);
  });

  it('persists a fenced retry receipt for an authorized approver', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'APPROVER' }],
      execution: baseExecution,
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '"3"'),
    ).resolves.toEqual({
      operationId: EXECUTION_ID,
      status: 'RETRY_ACCEPTED',
      requestId: 'retry-key-1',
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.sql).toContain('INSERT INTO execution_retry_requests');
    expect(writes[0]?.values.slice(0, 3)).toEqual([EXECUTION_ID, 1, 3]);
    expect(writes[0]?.values).not.toContain('retry-key-1');
  });

  it('refuses a retry with a stale If-Match version', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'APPROVER' }],
      execution: baseExecution,
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '"2"'),
    ).rejects.toBeInstanceOf(PreconditionFailedException);
    expect(writes).toHaveLength(0);
  });

  it('refuses retrying anything but a proven no-effect execution', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'APPROVER' }],
      execution: { ...baseExecution, status: 'UNKNOWN' },
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '"3"'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writes).toHaveLength(0);
  });

  it('refuses a retry for a member without authority', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'VIEWER' }],
      memberships: [],
      execution: baseExecution,
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '"3"'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(writes).toHaveLength(0);
  });

  it('requires the idempotency and If-Match headers', async () => {
    const { service, queries } = fakeDb({});
    await expect(
      service.retry(ACTOR, EXECUTION_ID, undefined, '"3"'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '3'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(queries).toHaveLength(0);
  });

  it('resolves UNKNOWN with provider correlation evidence and audits it', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      user: { role: 'OWNER', isActive: true },
      execution: { ...baseExecution, status: 'UNKNOWN', attemptCount: 2 },
      updateReturnsId: true,
    });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-1', {
        resolution: 'REMOTE_FOUND',
        reason: 'manual-correlation-check',
        externalId: '77',
        externalUrl: 'https://github.com/org/repo/issues/77',
      }),
    ).resolves.toEqual({
      operationId: EXECUTION_ID,
      status: 'SUCCEEDED',
      requestId: 'resolve-key-1',
    });
    expect(writes).toHaveLength(2);
    expect(writes[0]?.sql).toContain('UPDATE executions');
    expect(writes[1]?.sql).toContain('INSERT INTO execution_reconciliations');
    expect(writes[1]?.values).toContain('FOUND');
    expect(writes[1]?.values).toContain('77');
  });

  it('resolves UNKNOWN as proven no effect using a machine-readable reason', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      user: { role: 'MANAGER', isActive: true },
      execution: { ...baseExecution, status: 'UNKNOWN', attemptCount: 2 },
      updateReturnsId: true,
    });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-2', {
        resolution: 'PROVEN_NO_EFFECT',
        reason: 'provider-not-found',
      }),
    ).resolves.toMatchObject({ status: 'RETRYABLE_FAILED' });
    expect(writes[1]?.values).toContain('PROVEN_NO_EFFECT');
    expect(writes[1]?.values).toContain('provider-not-found');
  });

  it('refuses a resolution reason that is not a reason code', async () => {
    const { service, queries } = fakeDb({});
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-2', {
        resolution: 'PROVEN_NO_EFFECT',
        reason: 'I checked manually!',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(queries).toHaveLength(0);
  });

  it('acknowledges an exact idempotent replay without re-applying it', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      user: { role: 'OWNER', isActive: true },
      execution: {
        ...baseExecution,
        status: 'SUCCEEDED',
        attemptCount: 2,
        externalId: '77',
      },
      reconciliation: [
        {
          resolution: 'FOUND',
          commandHash: createHash('sha256')
            .update(
              JSON.stringify([
                'REMOTE_FOUND',
                'manual-correlation-check',
                '77',
                null,
              ]),
            )
            .digest('hex'),
        },
      ],
    });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-1', {
        resolution: 'REMOTE_FOUND',
        reason: 'manual-correlation-check',
        externalId: '77',
      }),
    ).resolves.toMatchObject({ status: 'SUCCEEDED' });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-1', {
        resolution: 'REMOTE_FOUND',
        reason: 'manual-correlation-check',
        externalId: '77',
        externalUrl: 'https://github.com/org/repo/issues/78',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writes).toHaveLength(0);
  });

  it('refuses a resolution of an already settled execution without a matching ledger', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      user: { role: 'OWNER', isActive: true },
      execution: {
        ...baseExecution,
        status: 'RETRYABLE_FAILED',
        attemptCount: 2,
      },
      reconciliation: [],
    });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-2', {
        resolution: 'PROVEN_NO_EFFECT',
        reason: 'provider-not-found',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writes).toHaveLength(0);
  });

  it('keeps UNKNOWN for later reconciliation and audits actor-scoped replay', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      user: { role: 'OWNER', isActive: true },
      execution: { ...baseExecution, status: 'UNKNOWN', attemptCount: 2 },
    });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-3', {
        resolution: 'KEEP_UNKNOWN',
        reason: 'awaiting-provider-evidence',
      }),
    ).resolves.toEqual({
      operationId: EXECUTION_ID,
      status: 'UNKNOWN',
      requestId: 'resolve-key-3',
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.sql).toContain(
      'INSERT INTO execution_keep_unknown_audits',
    );

    const keepHash = createHash('sha256')
      .update(
        JSON.stringify([
          'KEEP_UNKNOWN',
          'awaiting-provider-evidence',
          null,
          null,
        ]),
      )
      .digest('hex');
    const replay = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      user: { role: 'OWNER', isActive: true },
      execution: { ...baseExecution, status: 'UNKNOWN', attemptCount: 2 },
      keepUnknownReceipts: [{ commandHash: keepHash }],
    });
    await expect(
      replay.service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-3', {
        resolution: 'KEEP_UNKNOWN',
        reason: 'awaiting-provider-evidence',
      }),
    ).resolves.toEqual({
      operationId: EXECUTION_ID,
      status: 'UNKNOWN',
      requestId: 'resolve-key-3',
    });
    await expect(
      replay.service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-3', {
        resolution: 'PROVEN_NO_EFFECT',
        reason: 'provider-not-found',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(replay.writes).toHaveLength(0);
  });

  it('denies execution visibility and retry when department membership or approval flag is revoked', async () => {
    const deptId = '77777777-7777-7777-7777-777777777777';
    const revokedMember = fakeDb({
      meeting: [
        { id: MEETING_ID, departmentId: deptId, visibility: 'PRIVATE' },
      ],
      memberships: [],
      access: [{ role: 'APPROVER' }],
      execution: baseExecution,
    });
    await expect(
      revokedMember.service.status(ACTOR, EXECUTION_ID),
    ).rejects.toBeInstanceOf(NotFoundException);

    const noApproveFlag = fakeDb({
      meeting: [
        { id: MEETING_ID, departmentId: deptId, visibility: 'DEPARTMENT' },
      ],
      memberships: [{ role: 'MEMBER', canApproveMeetings: false }],
      access: [{ role: 'APPROVER' }],
      execution: baseExecution,
    });
    await expect(
      noApproveFlag.service.retry(ACTOR, EXECUTION_ID, 'retry-key-2', '"3"'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses retry when route is disabled, department inactive, or meeting cancelled', async () => {
    for (const override of [
      { execution: { ...baseExecution, routeEnabled: false } },
      {
        meeting: [
          {
            id: MEETING_ID,
            departmentId: null,
            visibility: 'COMPANY',
            departmentActive: false,
          },
        ],
      },
      {
        meeting: [
          {
            id: MEETING_ID,
            departmentId: null,
            visibility: 'COMPANY',
            lifecycle: 'CANCELLED',
          },
        ],
      },
    ]) {
      const { service, writes } = fakeDb({
        meeting: [
          { id: MEETING_ID, departmentId: null, visibility: 'COMPANY' },
        ],
        access: [{ role: 'APPROVER' }],
        execution: baseExecution,
        ...override,
      });
      await expect(service.status(ACTOR, EXECUTION_ID)).resolves.toMatchObject({
        retryAllowed: false,
      });
      await expect(
        service.retry(ACTOR, EXECUTION_ID, 'retry-key-3', '"3"'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(writes).toHaveLength(0);
    }
  });

  it('replays matching retry receipt without writes and rejects version conflict on key reuse', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'APPROVER' }],
      execution: baseExecution,
      retryReceipts: [{ version: 3 }],
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '"3"'),
    ).resolves.toEqual({
      operationId: EXECUTION_ID,
      status: 'RETRY_ACCEPTED',
      requestId: 'retry-key-1',
    });
    await expect(
      service.retry(ACTOR, EXECUTION_ID, 'retry-key-1', '"4"'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writes).toHaveLength(0);
  });

  it('rejects unexpected resolution fields, control chars, query strings, and fragments in external references', async () => {
    const { service, queries } = fakeDb({});
    for (const body of [
      {
        resolution: 'REMOTE_FOUND',
        reason: 'ok',
        externalId: '77',
        extra: true,
      },
      {
        resolution: 'REMOTE_FOUND',
        reason: 'ok',
        externalId: '77\n',
      },
      {
        resolution: 'REMOTE_FOUND',
        reason: 'ok',
        externalId: ' 77',
      },
      {
        resolution: 'REMOTE_FOUND',
        reason: 'ok',
        externalId: '77',
        externalUrl: 'https://github.com/org/repo/issues/1\r\nInjected',
      },
      {
        resolution: 'REMOTE_FOUND',
        reason: 'ok',
        externalId: '77',
        externalUrl: 'https://github.com/org/repo/issues/1?token=secret',
      },
      {
        resolution: 'REMOTE_FOUND',
        reason: 'ok',
        externalId: '77',
        externalUrl: 'https://github.com/org/repo/issues/1#frag',
      },
    ]) {
      await expect(
        service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-bad', body),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(queries).toHaveLength(0);
  });

  it('refuses operator resolution for a non-operator member', async () => {
    const { service, writes } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      access: [{ role: 'VIEWER' }],
      execution: { ...baseExecution, status: 'UNKNOWN', attemptCount: 2 },
    });
    await expect(
      service.resolveUnknown(ACTOR, EXECUTION_ID, 'resolve-key-1', {
        resolution: 'REMOTE_FOUND',
        reason: 'manual-correlation-check',
        externalId: '77',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(writes).toHaveLength(0);
  });

  it('hides an execution of another meeting', async () => {
    const { service } = fakeDb({
      meeting: [{ id: MEETING_ID, departmentId: null, visibility: 'COMPANY' }],
      execution: null,
    });
    await expect(service.status(ACTOR, EXECUTION_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
