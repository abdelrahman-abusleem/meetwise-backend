import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { MeetingAssignmentsService } from './meeting-assignments.service';

const MEETING_ID = '11111111-1111-1111-1111-111111111111';
const DEPARTMENT_ID = '22222222-2222-2222-2222-222222222222';
const ACTOR_ID = '33333333-3333-3333-3333-333333333333';
const TARGET_ID = '44444444-4444-4444-4444-444444444444';
const ACTOR = {
  id: ACTOR_ID,
  familyId: '55555555-5555-5555-5555-555555555555',
  tokenVersion: 0,
} as never;

type Row = Record<string, unknown>;

interface Script {
  readonly meeting?: Row | Row[];
  readonly departmentStatus?: string;
  readonly actorMembership?: Row | null;
  readonly actorAccess?: Row | null;
  readonly targetUser?: Row | null;
  readonly targetMembership?: Row | null;
  readonly targetAccess?: Row | null;
  readonly targetAccessAfterInsert?: Row | null;
  readonly insertReturnsRow?: boolean;
  readonly actorRole?: string;
}

function fakeDb(script: Script) {
  const grants: { sql: string; values: readonly unknown[] }[] = [];
  const audits: { sql: string; values: readonly unknown[] }[] = [];
  const queries: string[] = [];
  let accessSelects = 0;
  const db = {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
      work({
        $queryRaw(parts: TemplateStringsArray, ...values: readonly unknown[]) {
          const sql = parts.join(' ').replace(/\s+/g, ' ');
          queries.push(sql);
          if (sql.includes('FROM meetings'))
            return Promise.resolve(
              Array.isArray(script.meeting)
                ? script.meeting
                : script.meeting
                  ? [script.meeting]
                  : [],
            );
          if (sql.includes('FROM departments'))
            return Promise.resolve([
              { status: script.departmentStatus ?? 'ACTIVE' },
            ]);
          if (sql.includes('FROM department_memberships'))
            return Promise.resolve(
              values.includes(TARGET_ID)
                ? script.targetMembership
                  ? [script.targetMembership]
                  : []
                : script.actorMembership
                  ? [script.actorMembership]
                  : [],
            );
          if (sql.includes('INSERT INTO meeting_access')) {
            grants.push({ sql, values });
            return Promise.resolve(
              script.insertReturnsRow === false ? [] : [{ id: TARGET_ID }],
            );
          }
          if (sql.includes('FROM meeting_access')) {
            if (values.includes(TARGET_ID)) {
              accessSelects += 1;
              const row =
                script.insertReturnsRow === false && accessSelects > 1
                  ? script.targetAccessAfterInsert
                  : script.targetAccess;
              return Promise.resolve(row ? [row] : []);
            }
            return Promise.resolve(
              script.actorAccess ? [script.actorAccess] : [],
            );
          }
          if (sql.includes('FROM users'))
            return Promise.resolve(
              script.targetUser ? [script.targetUser] : [],
            );
          throw new Error('unexpected query: ' + sql);
        },
        $executeRaw(
          parts: TemplateStringsArray,
          ...values: readonly unknown[]
        ) {
          const sql = parts.join(' ').replace(/\s+/g, ' ');
          audits.push({ sql, values });
          return Promise.resolve(1);
        },
        user: {
          findUniqueOrThrow: () =>
            Promise.resolve({
              role: script.actorRole ?? 'MEMBER',
              isActive: true,
            }),
        },
        authSession: {
          findUnique: () =>
            Promise.resolve({ expiresAt: new Date(Date.now() + 60000) }),
        },
      }),
  };
  const authority = {
    assertActiveSystemActor: () => Promise.resolve(undefined),
  };
  const service = new MeetingAssignmentsService(db as never, authority);
  return { service, grants, audits, queries };
}

const techMeeting = {
  id: MEETING_ID,
  kind: 'TECH',
  departmentId: DEPARTMENT_ID,
  visibility: 'DEPARTMENT',
  meetingAdminId: ACTOR_ID,
};

describe('meeting reviewer/approver assignment', () => {
  it('lets the department admin assign an eligible approver', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: techMeeting,
      actorMembership: { role: 'ADMIN', canApproveMeetings: false },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: true, role: 'MEMBER' },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'APPROVER', { userId: TARGET_ID }),
    ).resolves.toEqual({ operationId: TARGET_ID, status: 'ASSIGNED' });
    expect(grants).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.sql).toContain('INSERT INTO meeting_assignment_audit');
    expect(audits[0]?.values).toContain('APPROVER');
  });

  it('refuses an approver without department approver eligibility', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: techMeeting,
      actorMembership: { role: 'ADMIN', canApproveMeetings: false },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: false, role: 'MEMBER' },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'APPROVER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('lets the delegated meeting admin assign a reviewer but not an approver', async () => {
    const reviewer = fakeDb({
      meeting: techMeeting,
      actorMembership: null,
      actorAccess: { role: 'MEETING_ADMIN' },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: false, role: 'MEMBER' },
    });
    await expect(
      reviewer.service.assign(ACTOR, MEETING_ID, 'REVIEWER', {
        userId: TARGET_ID,
      }),
    ).resolves.toEqual({ operationId: TARGET_ID, status: 'ASSIGNED' });
    const approver = fakeDb({
      meeting: techMeeting,
      actorMembership: null,
      actorAccess: { role: 'MEETING_ADMIN' },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: true, role: 'MEMBER' },
    });
    await expect(
      approver.service.assign(ACTOR, MEETING_ID, 'APPROVER', {
        userId: TARGET_ID,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(approver.grants).toHaveLength(0);
    expect(approver.audits).toHaveLength(0);
  });

  it('refuses assignment on GENERAL meetings by a delegated meeting admin', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: {
        ...techMeeting,
        kind: 'GENERAL',
        departmentId: null,
        visibility: 'COMPANY',
      },
      actorMembership: null,
      actorAccess: { role: 'MEETING_ADMIN' },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('lets a global role assign a reviewer on a GENERAL meeting', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: {
        ...techMeeting,
        kind: 'GENERAL',
        departmentId: null,
        visibility: 'COMPANY',
      },
      actorRole: 'MANAGER',
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).resolves.toEqual({ operationId: TARGET_ID, status: 'ASSIGNED' });
    expect(grants).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  it('hides a foreign private meeting from an uninvolved member', async () => {
    const { service, queries } = fakeDb({
      meeting: {
        ...techMeeting,
        visibility: 'PRIVATE',
        departmentId: '66666666-6666-6666-6666-666666666666',
      },
      actorMembership: null,
      actorAccess: null,
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(queries).toHaveLength(4);
  });

  it('refuses a visible member without assignment authority', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: {
        ...techMeeting,
        visibility: 'COMPANY',
        meetingAdminId: '99999999-9999-9999-9999-999999999999',
      },
      actorMembership: { role: 'MEMBER', canApproveMeetings: false },
      actorAccess: { role: 'VIEWER' },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('acknowledges an identical existing grant without a second row', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: { ...techMeeting, visibility: 'COMPANY' },
      actorMembership: { role: 'ADMIN', canApproveMeetings: false },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: false, role: 'MEMBER' },
      targetAccess: { role: 'REVIEWER' },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).resolves.toEqual({ operationId: TARGET_ID, status: 'ASSIGNED' });
    expect(grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('refuses replacing a different existing meeting role', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: { ...techMeeting, visibility: 'COMPANY' },
      actorMembership: { role: 'ADMIN', canApproveMeetings: false },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: false, role: 'MEMBER' },
      targetAccess: { role: 'APPROVER' },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('refuses an inactive target', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: { ...techMeeting, visibility: 'COMPANY' },
      actorMembership: { role: 'ADMIN', canApproveMeetings: false },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: false },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(grants).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('refuses a concurrently granted different role', async () => {
    const { service, grants, audits } = fakeDb({
      meeting: { ...techMeeting, visibility: 'COMPANY' },
      actorMembership: { role: 'ADMIN', canApproveMeetings: false },
      targetUser: { id: TARGET_ID, role: 'MEMBER', isActive: true },
      targetMembership: { canApproveMeetings: false, role: 'MEMBER' },
      targetAccess: null,
      insertReturnsRow: false,
      targetAccessAfterInsert: { role: 'APPROVER' },
    });
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: TARGET_ID }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(grants).toHaveLength(1);
    expect(audits).toHaveLength(0);
  });

  it('validates the target identifier before any database work', async () => {
    const { service, queries } = fakeDb({});
    await expect(
      service.assign(ACTOR, MEETING_ID, 'REVIEWER', { userId: 'nope' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(queries).toHaveLength(0);
  });
});
