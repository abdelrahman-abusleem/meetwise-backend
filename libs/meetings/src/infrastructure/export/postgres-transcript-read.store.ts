import { createHash } from 'node:crypto';
import type { AnalysisRunSqlRunner } from '../analysis/postgres-analysis-run-lease.store';
import type { Phase7AuthenticatedActor } from '../nest/phase7-postgres-authorities';
import type { TranscriptEnvelope } from '../transcript-envelope';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVALID = 'transcript-read-invalid';
const UNAVAILABLE = 'transcript-read-unavailable';

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error(UNAVAILABLE);
  return value as T[];
}

export interface ProtectedTranscriptSegmentView {
  readonly segmentId: string;
  readonly ordinal: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly language: string | null;
  readonly speakerLabel: string | null;
  readonly speakerTrust: 'INTERNAL' | 'EXTERNAL' | null;
  readonly identityStatus:
    'VERIFIED' | 'SUGGESTED' | 'AMBIGUOUS' | 'UNRESOLVED' | null;
}

export interface ProtectedTranscriptPage {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly revision: number;
  readonly state: 'COMPLETE' | 'PARTIAL';
  readonly isPartial: boolean;
  readonly totalSegments: number;
  readonly items: readonly ProtectedTranscriptSegmentView[];
  readonly nextCursor: string | null;
}

/**
 * Explicit-consent protected transcript reader (GET /meetings/:meetingId/transcript).
 *
 * - Enforces active session (DB clock), active user, non-cancelled meeting,
 *   active department + active membership for TECH/SALES, and explicit
 *   meeting_access.can_read_transcript = true (MW-025).
 * - Supports COMPLETE transcripts and MW-043 preserved PARTIAL transcripts.
 * - Authenticates every segment's encrypted_event digest and decrypts via
 *   TranscriptEnvelope; never leaks unverified speakerTrust.
 */
export class PostgresTranscriptReadStore {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly encryption: Pick<TranscriptEnvelope, 'open'>,
    private readonly maxBytes: number,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof encryption?.open !== 'function' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0
    )
      throw new Error(UNAVAILABLE);
  }

  async readPage(
    actor: Phase7AuthenticatedActor,
    meetingId: string,
    query: Readonly<{ limit?: unknown; cursor?: unknown }> = {},
  ): Promise<ProtectedTranscriptPage | null> {
    if (
      !actor ||
      !UUID.test(actor.id) ||
      !UUID.test(actor.familyId) ||
      !Number.isSafeInteger(actor.tokenVersion) ||
      actor.tokenVersion < 0 ||
      !UUID.test(meetingId)
    )
      throw new Error(INVALID);

    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (
      (query.limit !== undefined &&
        (typeof query.limit !== 'string' ||
          !/^[1-9][0-9]{0,2}$/.test(query.limit))) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new Error(INVALID);

    let afterOrdinal = -1;
    if (query.cursor !== undefined) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.length > 128 ||
        !/^[a-zA-Z0-9_-]+$/.test(query.cursor)
      )
        throw new Error(INVALID);
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.from(query.cursor, 'base64url').toString('utf8'),
        );
      } catch {
        throw new Error(INVALID);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(INVALID);
      const record = parsed as Record<string, unknown>;
      if (
        Object.keys(record).join(',') !== 'ordinal' ||
        typeof record.ordinal !== 'number' ||
        !Number.isSafeInteger(record.ordinal) ||
        record.ordinal < 0 ||
        record.ordinal > 2_147_483_647
      )
        throw new Error(INVALID);
      afterOrdinal = record.ordinal;
    }

    return this.runner.$transaction(async (tx) => {
      const [session] = asRows<{ id: string; tokenVersion: number }>(
        await tx.$queryRaw`
          SELECT id, token_version AS "tokenVersion"
          FROM auth_sessions
          WHERE id = ${actor.familyId}::uuid
            AND user_id = ${actor.id}::uuid
            AND revoked_at IS NULL
            AND expires_at > clock_timestamp()
          FOR UPDATE
        `,
      );
      if (!session || session.tokenVersion !== actor.tokenVersion) return null;

      const [user] = asRows<{
        id: string;
        role: string;
        tokenVersion: number;
        active: boolean;
        mustChange: boolean;
      }>(
        await tx.$queryRaw`
          SELECT id, role::text AS role, token_version AS "tokenVersion",
            is_active AS "active", must_change_password AS "mustChange"
          FROM users WHERE id = ${actor.id}::uuid FOR NO KEY UPDATE
        `,
      );
      if (
        !user ||
        user.active !== true ||
        user.mustChange !== false ||
        user.tokenVersion !== actor.tokenVersion
      )
        return null;

      const [meeting] = asRows<{
        id: string;
        kind: string;
        visibility: string;
        lifecycle: string;
        departmentId: string | null;
      }>(
        await tx.$queryRaw`
          SELECT id, kind, visibility, lifecycle, department_id AS "departmentId"
          FROM meetings WHERE id = ${meetingId}::uuid FOR SHARE
        `,
      );
      if (!meeting || meeting.lifecycle === 'CANCELLED') return null;

      if (meeting.kind === 'TECH' || meeting.kind === 'SALES') {
        if (!meeting.departmentId) return null;
        const [dept] = asRows<{ id: string }>(
          await tx.$queryRaw`
            SELECT id FROM departments
            WHERE id = ${meeting.departmentId}::uuid
              AND kind::text = ${meeting.kind}
              AND status = 'ACTIVE'
            FOR SHARE
          `,
        );
        if (!dept) return null;
        if (user.role !== 'OWNER' && user.role !== 'MANAGER') {
          const [member] = asRows<{ id: string }>(
            await tx.$queryRaw`
              SELECT id FROM department_memberships
              WHERE department_id = ${meeting.departmentId}::uuid
                AND user_id = ${actor.id}::uuid
                AND revoked_at IS NULL
              FOR SHARE
            `,
          );
          if (!member) return null;
        }
      } else if (meeting.kind !== 'GENERAL') {
        return null;
      }

      const [access] = asRows<{ canReadTranscript: boolean }>(
        await tx.$queryRaw`
          SELECT can_read_transcript AS "canReadTranscript"
          FROM meeting_access
          WHERE meeting_id = ${meetingId}::uuid AND user_id = ${actor.id}::uuid
          FOR SHARE
        `,
      );
      if (!access || access.canReadTranscript !== true) return null;

      // Latest COMPLETE or PARTIAL transcript head.
      const [head] = asRows<{
        id: string;
        botSessionId: string;
        revision: number;
        state: 'COMPLETE' | 'PARTIAL';
        isPartial: boolean;
      }>(
        await tx.$queryRaw`
          SELECT id, bot_session_id AS "botSessionId", revision,
            state, is_partial AS "isPartial"
          FROM transcripts
          WHERE meeting_id = ${meetingId}::uuid
            AND state IN ('COMPLETE', 'PARTIAL')
          ORDER BY revision DESC
          LIMIT 1
          FOR SHARE
        `,
      );
      if (!head) return null;

      const [countRow] = asRows<{ total: number }>(
        await tx.$queryRaw`
          SELECT COUNT(*)::integer AS total
          FROM transcript_revision_segments
          WHERE transcript_id = ${head.id}::uuid
            AND meeting_id = ${meetingId}::uuid
        `,
      );

      const rows = asRows<{
        segmentId: string;
        eventId: string;
        botSessionId: string;
        ordinal: number;
        startMs: string;
        endMs: string;
        contentHash: string;
        encryptedEvent: unknown;
        speakerLabel: string | null;
        identityStatus:
          'VERIFIED' | 'SUGGESTED' | 'AMBIGUOUS' | 'UNRESOLVED' | null;
        speakerTrust: 'INTERNAL' | 'EXTERNAL' | null;
      }>(
        await tx.$queryRaw`
          SELECT s.id AS "segmentId", s.event_id AS "eventId",
            s.bot_session_id AS "botSessionId",
            r.ordinal, s.start_ms::text AS "startMs", s.end_ms::text AS "endMs",
            s.content_hash AS "contentHash",
            i.encrypted_event AS "encryptedEvent",
            m.speaker_label AS "speakerLabel",
            m.identity_status AS "identityStatus",
            CASE
              WHEN m.identity_status = 'VERIFIED' THEN p.speaker_trust
              ELSE NULL
            END AS "speakerTrust"
          FROM transcript_revision_segments r
          JOIN transcript_segments s
            ON s.id = r.segment_id AND s.meeting_id = r.meeting_id
          JOIN transcript_inbox i
            ON i.id = s.event_id AND i.meeting_id = s.meeting_id
              AND i.bot_session_id = s.bot_session_id
          LEFT JOIN transcript_segment_speakers tss
            ON tss.segment_id = s.id AND tss.meeting_id = s.meeting_id
          LEFT JOIN speaker_identity_mappings m
            ON m.id = tss.mapping_id AND m.meeting_id = tss.meeting_id
          LEFT JOIN meeting_participants p
            ON p.id = m.participant_id AND p.meeting_id = m.meeting_id
          WHERE r.transcript_id = ${head.id}::uuid
            AND r.meeting_id = ${meetingId}::uuid
            AND r.ordinal > ${afterOrdinal}::integer
          ORDER BY r.ordinal ASC
          LIMIT ${limit + 1}
        `,
      );

      const hasMore = rows.length > limit;
      const pageRows = rows.slice(0, limit);
      const items: ProtectedTranscriptSegmentView[] = [];
      let totalBytes = 0;

      for (const row of pageRows) {
        if (digest(row.encryptedEvent) !== row.contentHash) {
          throw new Error(UNAVAILABLE);
        }
        const plaintext = this.encryption.open(row.encryptedEvent, {
          recordId: row.eventId,
          purpose: 'transcript-inbox',
          meetingId,
          botSessionId: row.botSessionId,
        });
        totalBytes += Buffer.byteLength(plaintext, 'utf8');
        if (totalBytes > this.maxBytes) throw new Error(UNAVAILABLE);

        let parsed: unknown;
        try {
          parsed = JSON.parse(plaintext);
        } catch {
          throw new Error(UNAVAILABLE);
        }
        const obj =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        const seg =
          obj?.segment &&
          typeof obj.segment === 'object' &&
          !Array.isArray(obj.segment)
            ? (obj.segment as Record<string, unknown>)
            : null;
        if (!seg || typeof seg.text !== 'string') throw new Error(UNAVAILABLE);

        items.push(
          Object.freeze({
            segmentId: row.segmentId,
            ordinal: row.ordinal,
            startMs: Number(row.startMs),
            endMs: Number(row.endMs),
            text: seg.text,
            language: typeof seg.language === 'string' ? seg.language : null,
            speakerLabel:
              row.speakerLabel ??
              (typeof seg.speakerLabel === 'string' ? seg.speakerLabel : null),
            speakerTrust:
              row.identityStatus === 'VERIFIED' ? row.speakerTrust : null,
            identityStatus: row.identityStatus,
          }),
        );
      }

      const [live] = asRows<{ id: string }>(
        await tx.$queryRaw`
          SELECT id FROM auth_sessions
          WHERE id = ${actor.familyId}::uuid
            AND user_id = ${actor.id}::uuid
            AND token_version = ${actor.tokenVersion}
            AND revoked_at IS NULL
            AND expires_at > clock_timestamp()
        `,
      );
      if (!live) return null;

      const lastItem = items.at(-1);
      const nextCursor =
        hasMore && lastItem
          ? Buffer.from(
              JSON.stringify({ ordinal: lastItem.ordinal }),
              'utf8',
            ).toString('base64url')
          : null;

      return Object.freeze({
        meetingId,
        transcriptId: head.id,
        revision: head.revision,
        state: head.state,
        isPartial: head.isPartial,
        totalSegments: countRow?.total ?? items.length,
        items: Object.freeze(items),
        nextCursor,
      });
    });
  }
}
