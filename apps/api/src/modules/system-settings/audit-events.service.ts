import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService, SystemRole } from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface AuditEventView {
  readonly id: string;
  readonly category: string;
  readonly action: string;
  readonly meetingId: string | null;
  readonly actorId: string | null;
  readonly targetId: string | null;
  readonly recordedAt: string;
}

export interface AuditEventPage {
  readonly items: readonly AuditEventView[];
  readonly nextCursor: string | null;
}

/**
 * Redacted metadata-only operational audit viewer (GET /audit-events).
 *
 * - Strictly restricted to active system OWNER / MANAGER.
 * - Never returns transcript content, item titles/bodies, reasons, or secrets.
 * - Deterministic cursor pagination over `(recordedAt DESC, id DESC)`.
 */
@Injectable()
export class AuditEventsService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async list(
    actor: AuthenticatedUser,
    query: Readonly<{
      limit?: unknown;
      cursor?: unknown;
      meetingId?: unknown;
    }> = {},
  ): Promise<AuditEventPage> {
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (
      (query.limit !== undefined &&
        (typeof query.limit !== 'string' ||
          !/^[1-9][0-9]{0,2}$/.test(query.limit))) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new BadRequestException();

    let meetingId: string | null = null;
    if (query.meetingId !== undefined) {
      if (typeof query.meetingId !== 'string' || !UUID.test(query.meetingId))
        throw new BadRequestException();
      meetingId = query.meetingId;
    }

    let after: { recordedAt: string; id: string } | null = null;
    if (query.cursor !== undefined) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.length > 256 ||
        !/^[a-zA-Z0-9_-]+$/.test(query.cursor)
      )
        throw new BadRequestException();
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.from(query.cursor, 'base64url').toString('utf8'),
        );
      } catch {
        throw new BadRequestException();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new BadRequestException();
      const obj = parsed as Record<string, unknown>;
      if (
        Object.keys(obj).sort().join(',') !== 'id,recordedAt' ||
        typeof obj.id !== 'string' ||
        !UUID.test(obj.id) ||
        typeof obj.recordedAt !== 'string'
      )
        throw new BadRequestException();
      const dt = new Date(obj.recordedAt);
      if (Number.isNaN(dt.getTime()) || dt.toISOString() !== obj.recordedAt)
        throw new BadRequestException();
      after = { recordedAt: obj.recordedAt, id: obj.id };
    }

    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, [
            SystemRole.OWNER,
            SystemRole.MANAGER,
          ]);

          const rows = await tx.$queryRaw<
            {
              id: string;
              category: string;
              action: string;
              meetingId: string | null;
              actorId: string | null;
              targetId: string | null;
              recordedAt: Date;
            }[]
          >`
            WITH events AS (
              SELECT id, 'ASSIGNMENT'::text AS category, action::text AS action,
                meeting_id AS "meetingId", actor_id AS "actorId", target_user_id AS "targetId",
                created_at AS "recordedAt"
              FROM meeting_assignment_audit
              UNION ALL
              SELECT id, 'TRANSCRIPT_ACCESS'::text, ('transcript_access.' || lower(action))::text,
                meeting_id, actor_id, target_user_id, created_at
              FROM meeting_transcript_access_audit
              UNION ALL
              SELECT id, 'TRANSFER'::text, 'meeting.manager_transferred'::text,
                meeting_id, actor_id, new_admin_id, created_at
              FROM meeting_management_transfers
              UNION ALL
              SELECT a.id, 'CANCELLATION'::text, a.action,
                r.meeting_id, a.actor_id, a.request_id, a.created_at
              FROM cancellation_request_audit a
              JOIN cancellation_requests r ON r.id = a.request_id
              UNION ALL
              SELECT id, 'CAPTURE_CONSENT'::text, ('capture_consent.' || lower(action))::text,
                meeting_id, actor_id, consent_id, created_at
              FROM meeting_capture_consent_events
              UNION ALL
              SELECT id, 'SPEAKER_IDENTITY'::text, 'speaker.corrected'::text,
                meeting_id, actor_id, mapping_id, created_at
              FROM speaker_identity_correction_audit
            )
            SELECT id, category, action, "meetingId", "actorId", "targetId", "recordedAt"
            FROM events
            WHERE (${meetingId}::uuid IS NULL OR "meetingId" = ${meetingId}::uuid)
              AND (
                ${after ? new Date(after.recordedAt) : null}::timestamptz IS NULL
                OR "recordedAt" < ${after ? new Date(after.recordedAt) : null}::timestamptz
                OR (
                  "recordedAt" = ${after ? new Date(after.recordedAt) : null}::timestamptz
                  AND id < ${after ? after.id : null}::uuid
                )
              )
            ORDER BY "recordedAt" DESC, id DESC
            LIMIT ${limit + 1}
          `;

          const [live] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM auth_sessions
            WHERE id = ${actor.familyId}::uuid
              AND user_id = ${actor.id}::uuid
              AND token_version = ${actor.tokenVersion}
              AND revoked_at IS NULL
              AND expires_at > clock_timestamp()
          `;
          if (!live) throw new UnauthorizedException();

          const hasMore = rows.length > limit;
          const items = rows.slice(0, limit).map((r) =>
            Object.freeze({
              id: r.id,
              category: r.category,
              action: r.action,
              meetingId: r.meetingId,
              actorId: r.actorId,
              targetId: r.targetId,
              recordedAt: r.recordedAt.toISOString(),
            }),
          );
          const last = items.at(-1);
          const nextCursor =
            hasMore && last
              ? Buffer.from(
                  JSON.stringify({ recordedAt: last.recordedAt, id: last.id }),
                  'utf8',
                ).toString('base64url')
              : null;

          return Object.freeze({ items: Object.freeze(items), nextCursor });
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      )
        throw error;
      throw new ServiceUnavailableException('Audit events unavailable');
    }
  }
}
