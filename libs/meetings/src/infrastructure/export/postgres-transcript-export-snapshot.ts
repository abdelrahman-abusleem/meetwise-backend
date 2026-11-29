import { createHash } from 'node:crypto';
import type { TranscriptEnvelope } from '../transcript-envelope';
import type { ExportPinnedSnapshot } from './fenced-export-generation';
import type { ExportDownloadSqlClient } from './postgres-export-download.store';

export interface PinnedTranscriptIdentity {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly revision: number;
  readonly snapshotHash: string;
}

const UNAVAILABLE = 'transcript-export-snapshot-unavailable';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const hash = (value: unknown): value is string =>
  typeof value === 'string' && DIGEST.test(value);
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(UNAVAILABLE);
  return value as Record<string, unknown>;
}

function millis(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(0|[1-9]\d{0,15})$/.test(value) &&
    Number.isSafeInteger(Number(value))
  );
}

// Internal reader, not an authorization policy. The caller must select an
// explicitly authorized COMPLETE revision and hold its purpose grants in the
// same transaction. Never select the latest revision implicitly.
export class PostgresTranscriptExportSnapshot {
  constructor(
    private readonly encryption: Pick<TranscriptEnvelope, 'open'>,
    private readonly maxBytes: number,
  ) {
    if (
      !encryption ||
      typeof encryption.open !== 'function' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0
    )
      throw new Error(UNAVAILABLE);
  }

  async read(
    client: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    input: PinnedTranscriptIdentity,
  ): Promise<ExportPinnedSnapshot | null> {
    if (
      !input ||
      !id(input.meetingId) ||
      !id(input.transcriptId) ||
      !Number.isSafeInteger(input.revision) ||
      input.revision <= 0 ||
      input.revision > 2147483647 ||
      !hash(input.snapshotHash)
    )
      throw new Error(UNAVAILABLE);
    const pin = Object.freeze({
      meetingId: input.meetingId,
      transcriptId: input.transcriptId,
      revision: input.revision,
      snapshotHash: input.snapshotHash,
    });
    const locked = await client.$queryRaw`
      SELECT id FROM meetings WHERE id=${pin.meetingId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) return null;
    if (locked.length !== 1 || record(locked[0]).id !== pin.meetingId)
      throw new Error(UNAVAILABLE);
    const heads = await client.$queryRaw`
      SELECT id,bot_session_id AS "botSessionId" FROM transcripts
      WHERE id=${pin.transcriptId}::uuid AND meeting_id=${pin.meetingId}::uuid
        AND revision=${pin.revision} AND snapshot_hash=${pin.snapshotHash}
        AND state='COMPLETE' AND NOT is_partial FOR SHARE
    `;
    if (!heads.length) return null;
    if (heads.length !== 1) throw new Error(UNAVAILABLE);
    const head = record(heads[0]);
    if (head.id !== pin.transcriptId || !id(head.botSessionId))
      throw new Error(UNAVAILABLE);
    const members = await client.$queryRaw`
      SELECT s.id,s.event_id AS "eventId",s.ordinal,
        s.content_hash AS "contentHash",s.start_ms::text AS "startMs",
        s.end_ms::text AS "endMs",s.bot_session_id AS "botSessionId",
        i.encrypted_event AS "encryptedEvent"
      FROM transcript_revision_segments m
      JOIN transcript_segments s ON s.id=m.segment_id AND s.meeting_id=m.meeting_id AND s.ordinal=m.ordinal
      JOIN transcript_inbox i ON i.id=s.event_id AND i.meeting_id=s.meeting_id AND i.bot_session_id=s.bot_session_id
      WHERE m.transcript_id=${pin.transcriptId}::uuid AND m.meeting_id=${pin.meetingId}::uuid
      ORDER BY m.ordinal LIMIT 10001 FOR SHARE OF m,s,i
    `;
    if (members.length === 0 || members.length > 10000) return null;
    const metadata = [];
    const rows: ExportPinnedSnapshot['rows'] = [];
    let previous = -1;
    let total = 0;
    for (const raw of members) {
      const member = record(raw);
      if (
        !id(member.id) ||
        !id(member.eventId) ||
        !id(member.botSessionId) ||
        typeof member.ordinal !== 'number' ||
        !Number.isSafeInteger(member.ordinal) ||
        member.ordinal <= previous ||
        !hash(member.contentHash) ||
        !millis(member.startMs) ||
        !millis(member.endMs) ||
        Number(member.startMs) > Number(member.endMs) ||
        digest(member.encryptedEvent) !== member.contentHash
      )
        throw new Error(UNAVAILABLE);
      previous = member.ordinal;
      // Match the persisted ingestion snapshot hash field order exactly.
      metadata.push({
        id: member.id,
        eventId: member.eventId,
        ordinal: member.ordinal,
        contentHash: member.contentHash,
        startMs: member.startMs,
        endMs: member.endMs,
      });
      const plaintext = this.encryption.open(member.encryptedEvent, {
        recordId: member.eventId,
        purpose: 'transcript-inbox',
        meetingId: pin.meetingId,
        botSessionId: member.botSessionId,
      });
      total += Buffer.byteLength(plaintext, 'utf8');
      if (total > this.maxBytes) throw new Error(UNAVAILABLE);
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(plaintext);
        event = record(parsed);
      } catch {
        throw new Error(UNAVAILABLE);
      }
      const segment = record(event.segment);
      if (
        event.kind !== 'SEGMENT' ||
        segment.textEncryptedRef !== member.eventId ||
        segment.ordinal !== member.ordinal ||
        segment.startMs !== Number(member.startMs) ||
        segment.endMs !== Number(member.endMs) ||
        !hash(segment.contentHash) ||
        typeof segment.text !== 'string' ||
        !segment.text.trim()
      )
        throw new Error(UNAVAILABLE);
      rows.push(
        Object.freeze({
          segmentId: member.id,
          ordinal: member.ordinal,
          startMs: Number(member.startMs),
          endMs: Number(member.endMs),
          text: segment.text,
        }),
      );
    }
    if (digest(metadata) !== pin.snapshotHash) throw new Error(UNAVAILABLE);
    Object.freeze(rows);
    return Object.freeze({
      snapshotFingerprint: digest([
        'meetwise-transcript-export-snapshot-v1',
        pin.meetingId,
        pin.transcriptId,
        pin.revision,
        pin.snapshotHash,
      ]),
      rows,
    });
  }
}
