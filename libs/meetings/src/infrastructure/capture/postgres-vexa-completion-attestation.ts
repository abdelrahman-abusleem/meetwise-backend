import { createHash } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from '../analysis/postgres-analysis-run-lease.store';
import type { VexaBoundSession } from './vexa-meeting-gateway';
import { VexaWebhookSignatureVerifier } from './vexa-webhook-signature';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface VexaCompletionAttestationPolicy {
  authorize(
    read: Read,
    session: VexaBoundSession,
    connectionId: string,
  ): Promise<boolean>;
}
export type CompletionAttestationResult =
  | 'REJECTED'
  | 'IGNORED'
  | 'DEFER'
  | 'RECORDED'
  | 'REPLAYED';

const INVALID = 'vexa-completion-attestation-invalid';
const CONFLICT = 'vexa-completion-attestation-conflict';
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
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function one(rows: readonly unknown[]) {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(INVALID);
  if (!rows.length) return null;
  const row = record(rows[0]);
  if (!row) throw new Error(INVALID);
  return row;
}
function instant(value: unknown): Date | null {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(value)
  )
    return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

// Signed terminal provenance is a necessary input to final capture import,
// not a claim that every segment was captured. Match the frozen upstream
// webhook.v1 envelope and service_provenance versions, not arbitrary aliases.
export class PostgresVexaCompletionAttestation {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly verifier: VexaWebhookSignatureVerifier,
    private readonly connectionId: string,
    private readonly providerUserId: number,
    private readonly transcriptionProvider: 'vexa' | 'customer',
    private readonly policy: VexaCompletionAttestationPolicy,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof verifier?.verify !== 'function' ||
      !id(connectionId) ||
      !positive(providerUserId, Number.MAX_SAFE_INTEGER) ||
      !['vexa', 'customer'].includes(transcriptionProvider) ||
      typeof policy?.authorize !== 'function'
    )
      throw new Error(INVALID);
  }

  async accept(
    rawBody: unknown,
    signature: unknown,
    timestamp: unknown,
  ): Promise<CompletionAttestationResult> {
    return this.runner.$transaction(async (tx) => {
      const clock = one(
        await tx.$queryRaw`SELECT floor(extract(epoch FROM clock_timestamp()))::text AS seconds`,
      );
      if (!clock || typeof clock.seconds !== 'string')
        throw new Error(INVALID);
      const verified = this.verifier.verify(
        rawBody,
        signature,
        timestamp,
        Number(clock.seconds),
      );
      if (
        verified.kind !== 'VERIFIED' ||
        verified.connectionId !== this.connectionId
      )
        return 'REJECTED';
      if (verified.eventType !== 'meeting.completed') return 'IGNORED';
      const envelope = verified.payload;
      const eventId = envelope.event_id;
      const meeting = record(record(envelope.data)?.meeting);
      const provenance = record(meeting?.service_provenance);
      const admitted = instant(provenance?.bot_admitted_at);
      const departed = instant(provenance?.bot_departed_at);
      const created = instant(envelope.created_at);
      if (
        envelope.api_version !== '2026-03-01' ||
        typeof eventId !== 'string' ||
        !/^evt_[a-f0-9]{32}$/.test(eventId) ||
        !meeting ||
        !positive(meeting.id, Number.MAX_SAFE_INTEGER) ||
        meeting.user_id !== this.providerUserId ||
        meeting.platform !== 'google_meet' ||
        typeof meeting.native_meeting_id !== 'string' ||
        !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meeting.native_meeting_id) ||
        meeting.status !== 'completed' ||
        provenance?.lifecycle_contract_version !== '2026-07-28' ||
        provenance.bot_outcome !== 'served' ||
        provenance.transcription_outcome !== 'served' ||
        provenance.transcription_provider !== this.transcriptionProvider ||
        !admitted ||
        !departed ||
        !created ||
        admitted > departed ||
        departed > created ||
        created.getTime() > (verified.signedAtSeconds + 300) * 1000
      )
        return 'REJECTED';
      const providerId = meeting.id;
      const nativeMeetingId = meeting.native_meeting_id;
      // Resolve only by provider record + connection, never a supplied local ID.
      const bound = one(
        await tx.$queryRaw`
          SELECT d.bot_session_id AS "botSessionId",d.meeting_id AS "meetingId",d.attempt,
            d.schedule_version AS "dispatchVersion",s.schedule_version AS "sessionVersion",
            m.schedule_version AS "scheduleVersion",m.lifecycle
          FROM vexa_capture_dispatches d JOIN meetings m ON m.id=d.meeting_id
          JOIN bot_sessions s ON s.id=d.bot_session_id AND s.meeting_id=m.id
          WHERE d.connection_id=${this.connectionId}::uuid AND d.provider_meeting_id=${providerId}::bigint
            AND d.native_meeting_id=${nativeMeetingId} AND d.state='BOUND'
          FOR UPDATE OF m,s,d
        `,
      );
      if (!bound) return 'DEFER';
      if (
        !id(bound.botSessionId) ||
        !id(bound.meetingId) ||
        !positive(bound.attempt, 2147483647) ||
        !positive(bound.scheduleVersion, 2147483647) ||
        bound.dispatchVersion !== bound.scheduleVersion ||
        bound.sessionVersion !== bound.scheduleVersion ||
        !['SCHEDULED', 'IN_PROGRESS', 'ENDED'].includes(
          String(bound.lifecycle),
        )
      )
        return 'REJECTED';
      const session = Object.freeze({
        meetingId: bound.meetingId,
        botSessionId: bound.botSessionId,
        attempt: bound.attempt,
        providerMeetingId: providerId,
        nativeMeetingId,
      });
      const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
      if (
        (await this.policy.authorize(read, session, this.connectionId)) !==
        true
      )
        return 'REJECTED';
      const eventHash = createHash('sha256')
        .update(
          JSON.stringify([
            'vexa-completion-attestation-v1',
            this.connectionId,
            this.providerUserId,
            session,
            eventId,
            admitted.toISOString(),
            departed.toISOString(),
            this.transcriptionProvider,
          ]),
        )
        .digest('hex');
      const prior = one(
        await tx.$queryRaw`
          SELECT provider_event_id AS "eventId",event_hash AS "eventHash"
          FROM vexa_completion_attestations WHERE bot_session_id=${session.botSessionId}::uuid FOR SHARE
        `,
      );
      if (prior) {
        if (prior.eventId !== eventId || prior.eventHash !== eventHash)
          throw new Error(CONFLICT);
        return 'REPLAYED';
      }
      const inserted = await tx.$executeRaw`
        INSERT INTO vexa_completion_attestations(bot_session_id,meeting_id,connection_id,provider_meeting_id,provider_event_id,event_hash,admitted_at,departed_at,transcription_provider)
        VALUES(${session.botSessionId}::uuid,${session.meetingId}::uuid,${this.connectionId}::uuid,
          ${providerId}::bigint,${eventId},${eventHash},${admitted},${departed},${this.transcriptionProvider})
        ON CONFLICT DO NOTHING
      `;
      if (inserted !== 1) throw new Error(CONFLICT);
      return 'RECORDED';
    });
  }
}
