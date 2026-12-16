import { createHash } from 'node:crypto';
import type { BotJoinDispatchPayload } from '../../application/bot-join-provider.port';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from '../analysis/postgres-analysis-run-lease.store';
import {
  VexaMeetingGateway,
  vexaNativeMeetingId,
  type VexaBoundSession,
  type VexaCaptureAdmission,
  type VexaGatewayConfig,
  type VexaStartIdentity,
  type VexaStartResult,
} from './vexa-meeting-gateway';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface VexaCapturePolicy {
  // Explicit deployment-owned authority: current consent, provider connection,
  // capture prerequisites, and exact attempt eligibility. Must lock mutable
  // facts in the supplied transaction; no network I/O or default grants.
  authorizeStart(
    read: Read,
    identity: VexaStartIdentity,
    connectionId: string,
    scheduleVersion: number,
  ): Promise<boolean>;
  authorizeRead(
    read: Read,
    session: VexaBoundSession,
    connectionId: string,
    purpose: 'STATUS' | 'TRANSCRIPT',
  ): Promise<boolean>;
}

const INVALID = 'vexa-capture-runtime-invalid';
const SETTLEMENT = 'vexa-capture-settlement-required';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
function positive(value: unknown, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= max
  );
}
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(INVALID);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(INVALID);
  return row as Record<string, unknown>;
}
function readonly(tx: AnalysisRunSqlClient): Read {
  return { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
}
function startIdentity(
  input: BotJoinDispatchPayload,
): VexaStartIdentity | null {
  const nativeMeetingId = vexaNativeMeetingId(input?.joinUrl);
  if (
    !input ||
    !nativeMeetingId ||
    !id(input.meetingId) ||
    !id(input.botSessionId) ||
    !positive(input.attempt, 2147483647) ||
    typeof input.idempotencyKey !== 'string' ||
    !/^[\x21-\x7e]{1,8192}$/.test(input.idempotencyKey)
  )
    return null;
  return Object.freeze({
    meetingId: input.meetingId,
    botSessionId: input.botSessionId,
    attempt: input.attempt,
    idempotencyKey: input.idempotencyKey,
    joinUrl: input.joinUrl,
    nativeMeetingId,
  });
}
function requestHash(identity: VexaStartIdentity) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'vexa-capture-start-v1',
        identity.meetingId,
        identity.botSessionId,
        identity.attempt,
        identity.idempotencyKey,
        identity.nativeMeetingId,
      ]),
    )
    .digest('hex');
}

// No state reset, retry, or release by age. A crash after the claim or an
// ambiguous provider response deliberately blocks this native link on the
// connection until a separately approved reconciliation/release protocol.
export class PostgresVexaCaptureAdmission implements VexaCaptureAdmission {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly connectionId: string,
    private readonly policy: VexaCapturePolicy,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      !id(connectionId) ||
      typeof policy?.authorizeStart !== 'function' ||
      typeof policy.authorizeRead !== 'function'
    )
      throw new Error(INVALID);
  }

  async consumeStart(input: VexaStartIdentity): Promise<boolean> {
    const identity = startIdentity(input);
    if (!identity || identity.nativeMeetingId !== input.nativeMeetingId)
      return false;
    return this.runner.$transaction(async (tx) => {
      const read = readonly(tx);
      const local = one(
        await tx.$queryRaw`
          SELECT m.id,m.kind,m.department_id AS "departmentId",m.lifecycle,
            m.schedule_version AS "scheduleVersion",m.join_url AS "joinUrl",
            m.scheduled_at IS NOT NULL AND m.scheduled_at<=clock_timestamp() AS due,
            s.schedule_version AS "sessionVersion"
          FROM meetings m JOIN bot_sessions s ON s.meeting_id=m.id
          WHERE m.id=${identity.meetingId}::uuid AND s.id=${identity.botSessionId}::uuid
          FOR UPDATE OF m,s
        `,
      );
      if (
        !local ||
        local.id !== identity.meetingId ||
        local.lifecycle !== 'SCHEDULED' ||
        local.due !== true ||
        local.joinUrl !== identity.joinUrl ||
        !positive(local.scheduleVersion, 2147483647) ||
        local.sessionVersion !== local.scheduleVersion
      )
        return false;
      if (local.kind === 'GENERAL') {
        if (local.departmentId !== null) return false;
      } else {
        if (
          (local.kind !== 'TECH' && local.kind !== 'SALES') ||
          !id(local.departmentId)
        )
          return false;
        const department = one(
          await tx.$queryRaw`SELECT id FROM departments WHERE id=${local.departmentId}::uuid AND status='ACTIVE' AND kind::text=${local.kind} FOR SHARE`,
        );
        if (!department) return false;
      }
      if (
        (await this.policy.authorizeStart(
          read,
          identity,
          this.connectionId,
          local.scheduleVersion,
        )) !== true
      )
        return false;
      const inserted = one(
        await tx.$queryRaw`
          INSERT INTO vexa_capture_dispatches
            (bot_session_id,meeting_id,schedule_version,connection_id,native_meeting_id,attempt,request_hash)
          VALUES(${identity.botSessionId}::uuid,${identity.meetingId}::uuid,${local.scheduleVersion},
            ${this.connectionId}::uuid,${identity.nativeMeetingId},${identity.attempt},${requestHash(identity)})
          ON CONFLICT DO NOTHING RETURNING bot_session_id AS id
        `,
      );
      if (!inserted) return false;
      if (inserted.id !== identity.botSessionId) throw new Error(INVALID);
      return true;
    });
  }

  async settle(
    identity: VexaStartIdentity,
    result: VexaStartResult,
  ): Promise<boolean> {
    if (result.kind === 'REFUSED') return false;
    const accepted = result.kind === 'ACCEPTED';
    let providerId: number | null = null;
    let observation: string | null = null;
    if (accepted) {
      if (
        result.session.meetingId !== identity.meetingId ||
        result.session.botSessionId !== identity.botSessionId ||
        result.session.attempt !== identity.attempt ||
        result.session.nativeMeetingId !== identity.nativeMeetingId ||
        !positive(result.session.providerMeetingId, Number.MAX_SAFE_INTEGER) ||
        !['JOINING', 'WAITING_FOR_HOST', 'ADMITTED'].includes(
          result.observation,
        )
      )
        throw new Error(INVALID);
      providerId = result.session.providerMeetingId;
      observation = result.observation;
    }
    const state = accepted ? 'BOUND' : 'UNKNOWN';
    const row = one(
      await this.runner.$queryRaw`
        UPDATE vexa_capture_dispatches SET state=${state},
          provider_meeting_id=${providerId}::bigint,observation=${observation},
          settled_at=clock_timestamp()
        WHERE bot_session_id=${identity.botSessionId}::uuid
          AND meeting_id=${identity.meetingId}::uuid
          AND connection_id=${this.connectionId}::uuid
          AND native_meeting_id=${identity.nativeMeetingId}
          AND attempt=${identity.attempt} AND request_hash=${requestHash(identity)}
          AND state='DISPATCHING'
        RETURNING bot_session_id AS id
      `,
    );
    if (!row) return false;
    if (row.id !== identity.botSessionId) throw new Error(INVALID);
    return true;
  }

  async authorizeRead(
    session: VexaBoundSession,
    purpose: 'STATUS' | 'TRANSCRIPT',
  ): Promise<boolean> {
    if (
      !session ||
      !id(session.meetingId) ||
      !id(session.botSessionId) ||
      !positive(session.attempt, 2147483647) ||
      !positive(session.providerMeetingId, Number.MAX_SAFE_INTEGER) ||
      !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(session.nativeMeetingId) ||
      (purpose !== 'STATUS' && purpose !== 'TRANSCRIPT')
    )
      return false;
    return this.runner.$transaction(async (tx) => {
      const local = one(
        await tx.$queryRaw`
          SELECT m.id,m.lifecycle,m.schedule_version AS "scheduleVersion",
            s.schedule_version AS "sessionVersion",d.schedule_version AS "dispatchVersion"
          FROM meetings m JOIN bot_sessions s ON s.meeting_id=m.id
          JOIN vexa_capture_dispatches d ON d.bot_session_id=s.id AND d.meeting_id=m.id
          WHERE m.id=${session.meetingId}::uuid AND s.id=${session.botSessionId}::uuid
            AND d.connection_id=${this.connectionId}::uuid AND d.state='BOUND'
            AND d.native_meeting_id=${session.nativeMeetingId}
            AND d.provider_meeting_id=${session.providerMeetingId}::bigint
            AND d.attempt=${session.attempt}
          FOR UPDATE OF m,s,d
        `,
      );
      if (
        !local ||
        local.id !== session.meetingId ||
        !positive(local.scheduleVersion, 2147483647) ||
        local.scheduleVersion !== local.sessionVersion ||
        local.scheduleVersion !== local.dispatchVersion ||
        (purpose === 'TRANSCRIPT'
          ? !['IN_PROGRESS', 'ENDED'].includes(String(local.lifecycle))
          : !['SCHEDULED', 'IN_PROGRESS', 'ENDED'].includes(
              String(local.lifecycle),
            ))
      )
        return false;
      return (
        (await this.policy.authorizeRead(
          readonly(tx),
          session,
          this.connectionId,
          purpose,
        )) === true
      );
    });
  }

  async authorizeStop(
    target: Readonly<{ nativeMeetingId: string }>,
  ): Promise<boolean> {
    if (!target || !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(target.nativeMeetingId))
      return false;
    return this.runner.$transaction(async (tx) => {
      const cmd = one(
        await tx.$queryRaw`
          SELECT id FROM vexa_capture_stop_commands
          WHERE connection_id = ${this.connectionId}::uuid
            AND native_meeting_id = ${target.nativeMeetingId}
            AND state IN ('REQUESTED', 'UNKNOWN')
          LIMIT 1
        `,
      );
      return !!cmd && id(cmd.id);
    });
  }
}

// Network I/O runs after the claim transaction commits. The only accepted
// source of an external record binding is the gateway's exact response.
export class PostgresVexaCaptureRuntime {
  private readonly admission: PostgresVexaCaptureAdmission;
  private readonly gateway: VexaMeetingGateway;

  constructor(
    runner: AnalysisRunSqlRunner,
    connectionId: string,
    config: VexaGatewayConfig,
    policy: VexaCapturePolicy,
    transport: typeof fetch = fetch,
  ) {
    this.admission = new PostgresVexaCaptureAdmission(
      runner,
      connectionId,
      policy,
    );
    this.gateway = new VexaMeetingGateway(config, this.admission, transport);
  }

  async start(input: BotJoinDispatchPayload): Promise<VexaStartResult> {
    const identity = startIdentity(input);
    if (!identity) return { kind: 'REFUSED' };
    const result = await this.gateway.start(identity);
    if (result.kind !== 'REFUSED') {
      try {
        if (!(await this.admission.settle(identity, result)))
          throw new Error(SETTLEMENT);
      } catch {
        throw new Error(SETTLEMENT);
      }
    }
    return result;
  }

  observe(session: VexaBoundSession) {
    return this.gateway.observe(session);
  }

  readCompletedCandidate(session: VexaBoundSession) {
    return this.gateway.readCompletedCandidate(session);
  }

  stop(target: Readonly<{ nativeMeetingId: string }>) {
    return this.gateway.stop(target);
  }

  reconcileUnknown(
    target: Readonly<{ nativeMeetingId: string; claimedAt: Date }>,
  ) {
    return this.gateway.reconcileUnknown(target);
  }
}
