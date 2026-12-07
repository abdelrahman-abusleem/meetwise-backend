import { createHmac, randomUUID } from 'node:crypto';
import type { TranscriptEnvelope } from '../transcript-envelope';
import {
  PostgresTranscriptConsumer,
  type TranscriptSqlTransaction,
  type TranscriptTransactionRunner,
} from '../transcript-ingest.postgres';
import type {
  VexaBoundSession,
  VexaTranscriptCandidate,
  VexaSegmentCandidate,
} from './vexa-meeting-gateway';

type Read = Pick<TranscriptSqlTransaction, '$queryRaw'>;
export interface VexaCompletedCaptureProof {
  readonly candidateFingerprint: string;
  readonly segmentCount: number;
}
export interface VexaCompletedCapturePolicy {
  // Independently verify capture completion and current consent, and lock
  // those facts in this transaction. Provider status alone is not proof.
  // Implementations must not perform network I/O or grant blanket access.
  authorize(
    read: Read,
    session: VexaBoundSession,
    connectionId: string,
    proof: VexaCompletedCaptureProof,
  ): Promise<boolean>;
}
export interface VexaCompletedCaptureSource {
  readCompletedCandidate(
    session: VexaBoundSession,
  ): Promise<VexaTranscriptCandidate>;
}
export type VexaImportResult =
  | Readonly<{ kind: 'UNAVAILABLE' }>
  | Readonly<{
      kind: 'IMPORTED' | 'REPLAYED';
      transcriptId: string;
      revision: number;
      segmentCount: number;
    }>;

const INVALID = 'vexa-completed-import-invalid';
const CONFLICT = 'vexa-completed-import-conflict';
const UNAVAILABLE = Object.freeze({ kind: 'UNAVAILABLE' as const });
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
function positive(value: unknown, limit: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= limit
  );
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(INVALID);
  return value as Record<string, unknown>;
}
function one(rows: readonly unknown[]) {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(INVALID);
  return rows.length ? record(rows[0]) : null;
}
function validSession(value: VexaBoundSession): boolean {
  return (
    !!value &&
    id(value.meetingId) &&
    id(value.botSessionId) &&
    positive(value.attempt, 2147483647) &&
    positive(value.providerMeetingId, Number.MAX_SAFE_INTEGER) &&
    /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(value.nativeMeetingId)
  );
}
function sameSession(left: VexaBoundSession, right: VexaBoundSession) {
  return (
    left.meetingId === right.meetingId &&
    left.botSessionId === right.botSessionId &&
    left.attempt === right.attempt &&
    left.providerMeetingId === right.providerMeetingId &&
    left.nativeMeetingId === right.nativeMeetingId
  );
}
function text(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    Buffer.byteLength(value, 'utf8') <= limit
  );
}
function millis(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Explicit final-snapshot import only. Not a streaming webhook or a provider
// completion verifier. Every normalized event, receipt, segment and the
// final revision-ready outbox commit atomically; no queue ordering assumption.
export class VexaCompletedCaptureImporter {
  private readonly key: Buffer;

  constructor(
    private readonly runner: TranscriptTransactionRunner,
    private readonly source: VexaCompletedCaptureSource,
    private readonly encryption: Pick<TranscriptEnvelope, 'seal' | 'open'>,
    private readonly connectionId: string,
    private readonly policy: VexaCompletedCapturePolicy,
    commitmentKey: Buffer,
    private readonly maxSegments: number,
    private readonly maxTextBytes: number,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof source?.readCompletedCandidate !== 'function' ||
      typeof encryption?.seal !== 'function' ||
      typeof encryption.open !== 'function' ||
      !id(connectionId) ||
      typeof policy?.authorize !== 'function' ||
      !Buffer.isBuffer(commitmentKey) ||
      commitmentKey.length !== 32 ||
      !positive(maxSegments, 1000) ||
      !positive(maxTextBytes, 4 * 1024 * 1024)
    )
      throw new Error(INVALID);
    this.key = Buffer.from(commitmentKey);
  }

  private commitment(value: unknown) {
    return createHmac('sha256', this.key)
      .update(JSON.stringify(value))
      .digest('hex');
  }

  private normalized(segments: readonly VexaSegmentCandidate[]) {
    if (
      !Array.isArray(segments) ||
      !segments.length ||
      segments.length > this.maxSegments
    )
      return null;
    const seen = new Set<string>();
    const result: VexaSegmentCandidate[] = [];
    let total = 0;
    for (const value of segments as readonly VexaSegmentCandidate[]) {
      if (
        !value ||
        !text(value.providerSegmentId, 256) ||
        seen.has(value.providerSegmentId) ||
        !millis(value.startMs) ||
        !millis(value.endMs) ||
        value.endMs < value.startMs ||
        !text(value.text, this.maxTextBytes) ||
        (value.speakerLabel !== null && !text(value.speakerLabel, 256)) ||
        (value.language !== null && !text(value.language, 32))
      )
        return null;
      total += Buffer.byteLength(value.text, 'utf8');
      if (total > this.maxTextBytes) return null;
      seen.add(value.providerSegmentId);
      result.push(
        Object.freeze({
          providerSegmentId: value.providerSegmentId,
          startMs: value.startMs,
          endMs: value.endMs,
          text: value.text,
          speakerLabel: value.speakerLabel,
          language: value.language,
        }),
      );
    }
    return Object.freeze(
      result.sort(
        (left, right) =>
          left.startMs - right.startMs ||
          left.endMs - right.endMs ||
          left.providerSegmentId.localeCompare(right.providerSegmentId),
      ),
    );
  }

  async importCompleted(input: VexaBoundSession): Promise<VexaImportResult> {
    if (!validSession(input)) return UNAVAILABLE;
    const session = Object.freeze({
      meetingId: input.meetingId,
      botSessionId: input.botSessionId,
      attempt: input.attempt,
      nativeMeetingId: input.nativeMeetingId,
      providerMeetingId: input.providerMeetingId,
    });
    const candidate = await this.source.readCompletedCandidate(session);
    if (
      candidate.kind !== 'CANDIDATE' ||
      !validSession(candidate.session) ||
      !sameSession(candidate.session, session)
    )
      return UNAVAILABLE;
    const segments = this.normalized(candidate.segments);
    if (!segments) return UNAVAILABLE;
    const scope = ['meetwise-vexa-final-v1', this.connectionId, session];
    const proof = Object.freeze({
      candidateFingerprint: this.commitment([...scope, segments]),
      segmentCount: segments.length,
    });
    const completionKey = this.commitment([...scope, 'completion']);
    return this.runner.$transaction(
      async (tx) => {
        const locked = one(
          await tx.$queryRaw<readonly unknown[]>`
            SELECT m.id,m.lifecycle,m.schedule_version AS "scheduleVersion",
              s.schedule_version AS "sessionVersion",d.schedule_version AS "dispatchVersion"
            FROM meetings m JOIN bot_sessions s ON s.meeting_id=m.id
            JOIN vexa_capture_dispatches d ON d.bot_session_id=s.id AND d.meeting_id=m.id
            JOIN vexa_completion_attestations c ON c.bot_session_id=d.bot_session_id
              AND c.meeting_id=d.meeting_id AND c.connection_id=d.connection_id
              AND c.provider_meeting_id=d.provider_meeting_id
            WHERE m.id=${session.meetingId}::uuid AND s.id=${session.botSessionId}::uuid
              AND d.state='BOUND' AND d.connection_id=${this.connectionId}::uuid
              AND d.provider_meeting_id=${session.providerMeetingId}::bigint
              AND d.native_meeting_id=${session.nativeMeetingId} AND d.attempt=${session.attempt}
            FOR UPDATE OF m,s,d,c
          `,
        );
        if (
          !locked ||
          locked.id !== session.meetingId ||
          locked.lifecycle !== 'ENDED' ||
          !positive(locked.scheduleVersion, 2147483647) ||
          locked.sessionVersion !== locked.scheduleVersion ||
          locked.dispatchVersion !== locked.scheduleVersion
        )
          return UNAVAILABLE;
        const read: Read = {
          $queryRaw: (q, ...v: unknown[]) => tx.$queryRaw(q, ...v),
        };
        const allowed = () =>
          this.policy.authorize(read, session, this.connectionId, proof);
        if ((await allowed()) !== true) return UNAVAILABLE;
        const existing = one(
          await tx.$queryRaw<readonly unknown[]>`
            SELECT i.id,i.encrypted_event AS "encryptedEvent",
              t.id AS "transcriptId",t.revision,
              (SELECT count(*)::int FROM transcript_revision_segments m WHERE m.transcript_id=t.id) AS "segmentCount"
            FROM transcript_inbox i
            JOIN transcript_inbox_receipts r ON r.event_id=i.id AND r.consumer='transcript-ingest'
            JOIN transcripts t ON t.meeting_id=i.meeting_id AND t.bot_session_id=i.bot_session_id
            WHERE i.provider='vexa' AND i.provider_event_id=${completionKey}
              AND i.meeting_id=${session.meetingId}::uuid AND i.bot_session_id=${session.botSessionId}::uuid
              AND t.state='COMPLETE' AND NOT t.is_partial
            ORDER BY t.revision DESC LIMIT 1 FOR SHARE OF i,t
          `,
        );
        if (existing) {
          if (
            !id(existing.id) ||
            !id(existing.transcriptId) ||
            !positive(existing.revision, 2147483647) ||
            existing.segmentCount !== proof.segmentCount
          )
            throw new Error(CONFLICT);
          const original = record(
            JSON.parse(
              this.encryption.open(existing.encryptedEvent, {
                recordId: existing.id,
                purpose: 'transcript-inbox',
                meetingId: session.meetingId,
                botSessionId: session.botSessionId,
              }),
            ) as unknown,
          );
          if (
            original.kind !== 'PROVIDER_COMPLETION' ||
            original.candidateFingerprint !== proof.candidateFingerprint ||
            original.segmentCount !== proof.segmentCount
          )
            throw new Error(CONFLICT);
          if ((await allowed()) !== true) return UNAVAILABLE;
          return Object.freeze({
            kind: 'REPLAYED' as const,
            transcriptId: existing.transcriptId,
            revision: existing.revision,
            segmentCount: proof.segmentCount,
          });
        }
        // Never overwrite or merge an existing partial/live/legacy capture.
        const previous = await tx.$queryRaw<readonly unknown[]>`
          SELECT id FROM transcripts WHERE meeting_id=${session.meetingId}::uuid
          UNION ALL SELECT id FROM transcript_inbox WHERE meeting_id=${session.meetingId}::uuid
          LIMIT 1
        `;
        if (previous.length) throw new Error(CONFLICT);
        const consumer = new PostgresTranscriptConsumer(
          { $transaction: (work) => work(tx) },
          this.encryption,
        );
        const ingest = async (
          providerEventId: string,
          eventId: string,
          event: unknown,
        ) => {
          const ciphertext = this.encryption.seal(JSON.stringify(event), {
            recordId: eventId,
            purpose: 'transcript-inbox',
            meetingId: session.meetingId,
            botSessionId: session.botSessionId,
          });
          const inserted = await tx.$executeRaw`
            INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event)
            VALUES(${eventId}::uuid,${session.meetingId}::uuid,${session.botSessionId}::uuid,'vexa',${providerEventId},clock_timestamp(),'vexa-final-bound-v1',${JSON.stringify(ciphertext)}::jsonb)
          `;
          if (inserted !== 1) throw new Error(INVALID);
          return consumer.consume(eventId);
        };
        for (const [ordinal, segment] of segments.entries()) {
          const eventId = randomUUID();
          const result = await ingest(
            this.commitment([...scope, 'segment', segment.providerSegmentId]),
            eventId,
            {
              kind: 'SEGMENT',
              segment: {
                ordinal,
                providerSegmentId: segment.providerSegmentId,
                startMs: segment.startMs,
                endMs: segment.endMs,
                speakerText: segment.speakerLabel ?? undefined,
                language: segment.language ?? undefined,
                textEncryptedRef: eventId,
                contentHash: this.commitment([...scope, segment]),
                text: segment.text,
              },
            },
          );
          if (result.to !== 'RECEIVING' || !result.segmentRecordId)
            throw new Error(CONFLICT);
        }
        if ((await allowed()) !== true) throw new Error(CONFLICT);
        const completed = await ingest(completionKey, randomUUID(), {
          kind: 'PROVIDER_COMPLETION',
          ...proof,
        });
        if (
          completed.to !== 'COMPLETE' ||
          !completed.revisionReadyRecorded ||
          !id(completed.transcriptId) ||
          (await allowed()) !== true
        )
          throw new Error(CONFLICT);
        return Object.freeze({
          kind: 'IMPORTED' as const,
          transcriptId: completed.transcriptId,
          revision: completed.revisionAfter,
          segmentCount: proof.segmentCount,
        });
      },
      { timeout: 60000, maxWait: 5000 },
    );
  }
}
