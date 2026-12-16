import type { AnalysisRunSqlClient } from '../analysis/postgres-analysis-run-lease.store';
import type { VexaCapturePolicy } from './postgres-vexa-capture-runtime';
import type { VexaCompletionAttestationPolicy } from './postgres-vexa-completion-attestation';
import type {
  VexaCompletedCapturePolicy,
  VexaCompletedCaptureProof,
} from './vexa-completed-capture-importer';
import type {
  VexaBoundSession,
  VexaStartIdentity,
} from './vexa-meeting-gateway';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error('vexa-capture-policy-corrupt');
  return value as T[];
}

/**
 * MW-032 Production Vexa Capture Policy:
 * - Never grants capture by default.
 * - Requires an explicit, durable, non-revoked meeting_capture_consents row
 *   matching the exact current schedule_version (rescheduling invalidates old
 *   consent generations).
 * - Requires active department (for TECH/SALES), non-cancelled meeting, and no
 *   pending/settled capture stop command for the bot session.
 */
export class PostgresVexaCapturePolicy
  implements
    VexaCapturePolicy,
    VexaCompletionAttestationPolicy,
    VexaCompletedCapturePolicy
{
  async authorizeStart(
    read: Read,
    identity: VexaStartIdentity,
    connectionId: string,
    scheduleVersion: number,
  ): Promise<boolean> {
    if (
      !UUID.test(identity.meetingId) ||
      !UUID.test(identity.botSessionId) ||
      !UUID.test(connectionId) ||
      !Number.isSafeInteger(scheduleVersion) ||
      scheduleVersion < 1
    )
      return false;

    const consents = asRows<{ id: string }>(
      await read.$queryRaw`
        SELECT id FROM meeting_capture_consents
        WHERE meeting_id = ${identity.meetingId}::uuid
          AND schedule_version = ${scheduleVersion}::integer
          AND status = 'GRANTED'
        FOR SHARE
      `,
    );
    if (consents.length !== 1) return false;

    const stopped = asRows<{ id: string }>(
      await read.$queryRaw`
        SELECT id FROM vexa_capture_stop_commands
        WHERE meeting_id = ${identity.meetingId}::uuid
          AND bot_session_id = ${identity.botSessionId}::uuid
        LIMIT 1
      `,
    );
    return stopped.length === 0;
  }

  async authorizeRead(
    read: Read,
    session: VexaBoundSession,
    connectionId: string,
    purpose: 'STATUS' | 'TRANSCRIPT',
  ): Promise<boolean> {
    void purpose;
    return this.authorizeBoundSession(read, session, connectionId);
  }

  async authorize(
    read: Read,
    session: VexaBoundSession,
    connectionId: string,
    proof?: VexaCompletedCaptureProof,
  ): Promise<boolean> {
    void proof;
    return this.authorizeBoundSession(read, session, connectionId);
  }

  private async authorizeBoundSession(
    read: Read,
    session: VexaBoundSession,
    connectionId: string,
  ): Promise<boolean> {
    if (
      !UUID.test(session.meetingId) ||
      !UUID.test(session.botSessionId) ||
      !UUID.test(connectionId)
    )
      return false;

    const meetings = asRows<{
      kind: string;
      departmentId: string | null;
      lifecycle: string;
      scheduleVersion: number;
    }>(
      await read.$queryRaw`
        SELECT kind, department_id AS "departmentId", lifecycle,
          schedule_version AS "scheduleVersion"
        FROM meetings
        WHERE id = ${session.meetingId}::uuid
        FOR SHARE
      `,
    );
    const meeting = meetings[0];
    if (!meeting || meeting.lifecycle === 'CANCELLED') return false;

    if (meeting.departmentId !== null) {
      const dept = asRows<{ id: string }>(
        await read.$queryRaw`
          SELECT id FROM departments
          WHERE id = ${meeting.departmentId}::uuid
            AND kind::text = ${meeting.kind}
            AND status = 'ACTIVE'
          FOR SHARE
        `,
      );
      if (dept.length !== 1) return false;
    }

    const consents = asRows<{ id: string }>(
      await read.$queryRaw`
        SELECT id FROM meeting_capture_consents
        WHERE meeting_id = ${session.meetingId}::uuid
          AND schedule_version = ${meeting.scheduleVersion}::integer
          AND status = 'GRANTED'
        FOR SHARE
      `,
    );
    if (consents.length !== 1) return false;

    const stopped = asRows<{ id: string }>(
      await read.$queryRaw`
        SELECT id FROM vexa_capture_stop_commands
        WHERE bot_session_id = ${session.botSessionId}::uuid
          AND meeting_id = ${session.meetingId}::uuid
        LIMIT 1
      `,
    );
    return stopped.length === 0;
  }
}
