import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export interface TranscriptAccessDecisionView {
  readonly operationId: string;
  readonly meetingId: string;
  readonly userId: string;
  readonly canReadTranscript: boolean;
  readonly status: 'GRANTED' | 'REVOKED';
}

interface MeetingRow {
  id: string;
  kind: string;
  departmentId: string | null;
  visibility: string;
  lifecycle: string;
}

/**
 * Explicit audited transcript-access opt-in / revocation service (MW-025).
 *
 * - Never implied by system role, department admin, meeting admin, reviewer,
 *   or approver assignment.
 * - GRANT/REVOKE authority:
 *   - GENERAL meetings: system OWNER / MANAGER only.
 *   - TECH / SALES meetings: system OWNER / MANAGER, or current active
 *     department ADMIN (with ACTIVE department required for GRANT).
 * - GRANT on TECH / SALES requires an active target user who is either an
 *   active member of the meeting's department or a global OWNER / MANAGER.
 * - REVOKE is allowed even if the meeting is CANCELLED or the department is
 *   DISABLED, preserving any non-VIEWER role while clearing can_read_transcript.
 */
@Injectable()
export class MeetingTranscriptAccessService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async grant(
    actor: AuthenticatedUser,
    meetingId: string,
    body: unknown,
    key: unknown,
  ): Promise<TranscriptAccessDecisionView> {
    const parsed = this.parseGrantBody(body);
    const idempotencyKey = this.parseIdempotencyKey(key);
    return this.execute(
      actor,
      meetingId,
      parsed.userId,
      'GRANT',
      parsed.reason,
      idempotencyKey,
    );
  }

  async revoke(
    actor: AuthenticatedUser,
    meetingId: string,
    targetUserId: string,
    key: unknown,
  ): Promise<TranscriptAccessDecisionView> {
    if (!UUID.test(targetUserId)) throw new BadRequestException();
    const idempotencyKey = this.parseIdempotencyKey(key);
    return this.execute(
      actor,
      meetingId,
      targetUserId,
      'REVOKE',
      null,
      idempotencyKey,
    );
  }

  private async execute(
    actor: AuthenticatedUser,
    meetingId: string,
    targetUserId: string,
    action: 'GRANT' | 'REVOKE',
    reason: string | null,
    idempotencyKey: string,
  ): Promise<TranscriptAccessDecisionView> {
    if (!UUID.test(meetingId)) throw new BadRequestException();
    const keyHash = createHash('sha256').update(idempotencyKey).digest('hex');
    const payloadHash = digest([
      'meetwise-transcript-access-v1',
      meetingId,
      targetUserId,
      action,
      reason,
    ]);

    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(
            tx,
            actor,
            [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER],
            targetUserId,
          );

          const user = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true },
          });
          const globalActor =
            user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;

          const meeting = (
            await tx.$queryRaw<MeetingRow[]>`
              SELECT id, kind, department_id AS "departmentId", visibility, lifecycle
              FROM meetings
              WHERE id = ${meetingId}::uuid
              FOR UPDATE
            `
          )[0];
          if (!meeting) throw new NotFoundException();

          let departmentStatus: string | null = null;
          let actorMembershipRole: string | null = null;
          let targetInDepartment = false;

          if (meeting.departmentId !== null) {
            const dept = (
              await tx.$queryRaw<{ status: string }[]>`
                SELECT status FROM departments
                WHERE id = ${meeting.departmentId}::uuid
                FOR SHARE
              `
            )[0];
            if (!dept) throw new NotFoundException();
            departmentStatus = dept.status;

            const memberships = await tx.$queryRaw<
              { userId: string; role: string }[]
            >`
              SELECT user_id AS "userId", role
              FROM department_memberships
              WHERE department_id = ${meeting.departmentId}::uuid
                AND user_id IN (${actor.id}::uuid, ${targetUserId}::uuid)
                AND revoked_at IS NULL
              ORDER BY user_id ASC
              FOR SHARE
            `;
            for (const row of memberships) {
              if (row.userId === actor.id) actorMembershipRole = row.role;
              if (row.userId === targetUserId) targetInDepartment = true;
            }
          }

          const lockedAccess = await tx.$queryRaw<
            { userId: string; role: string }[]
          >`
            SELECT user_id AS "userId", role
            FROM meeting_access
            WHERE meeting_id = ${meetingId}::uuid
              AND user_id IN (${actor.id}::uuid, ${targetUserId}::uuid)
            ORDER BY user_id ASC
            FOR UPDATE
          `;
          const actorAccess = lockedAccess.find(
            (row) => row.userId === actor.id,
          );
          const targetAccess = lockedAccess.find(
            (row) => row.userId === targetUserId,
          );

          const effectiveActorAccess =
            meeting.departmentId !== null &&
            !globalActor &&
            actorMembershipRole === null
              ? undefined
              : actorAccess;

          const visible =
            meeting.visibility === 'COMPANY' ||
            (meeting.visibility === 'DEPARTMENT' &&
              actorMembershipRole !== null &&
              departmentStatus === 'ACTIVE') ||
            globalActor ||
            effectiveActorAccess !== undefined ||
            actorMembershipRole === 'ADMIN';
          if (!visible) throw new NotFoundException();

          const authorized =
            globalActor ||
            (meeting.kind !== 'GENERAL' && actorMembershipRole === 'ADMIN');
          if (!authorized) {
            throw new ForbiddenException(
              'Explicit transcript access requires global or department administration',
            );
          }

          const prior = (
            await tx.$queryRaw<
              {
                payloadHash: string;
                response: TranscriptAccessDecisionView;
              }[]
            >`
              SELECT payload_hash AS "payloadHash", response
              FROM meeting_transcript_access_audit
              WHERE actor_id = ${actor.id}::uuid AND key_hash = ${keyHash}
            `
          )[0];
          if (prior) {
            if (prior.payloadHash !== payloadHash) {
              throw new ConflictException('Idempotency key payload conflict');
            }
            await this.assertSessionLive(tx, actor);
            return prior.response;
          }

          if (action === 'GRANT') {
            if (meeting.lifecycle === 'CANCELLED') {
              throw new ConflictException(
                'Cannot grant transcript access on a cancelled meeting',
              );
            }
            if (
              meeting.departmentId !== null &&
              departmentStatus !== 'ACTIVE'
            ) {
              throw new ConflictException(
                'Cannot grant transcript access while department is not active',
              );
            }
            const target = (
              await tx.$queryRaw<{ role: string; isActive: boolean }[]>`
                SELECT role, is_active AS "isActive"
                FROM users WHERE id = ${targetUserId}::uuid
              `
            )[0];
            const targetGlobal =
              target?.role === SystemRole.OWNER ||
              target?.role === SystemRole.MANAGER;
            const targetEligible =
              target?.isActive === true &&
              (meeting.kind === 'GENERAL' ||
                targetGlobal ||
                targetInDepartment);
            if (!targetEligible) {
              throw new UnprocessableEntityException(
                'Target user is not eligible for transcript access on this meeting',
              );
            }

            if (targetAccess) {
              await tx.$executeRaw`
                UPDATE meeting_access
                SET can_read_transcript = true
                WHERE meeting_id = ${meetingId}::uuid
                  AND user_id = ${targetUserId}::uuid
              `;
            } else {
              await tx.$executeRaw`
                INSERT INTO meeting_access(meeting_id, user_id, role, can_read_transcript)
                VALUES(${meetingId}::uuid, ${targetUserId}::uuid, 'VIEWER', true)
              `;
            }
          } else {
            const [existingTargetUser] = await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM users WHERE id = ${targetUserId}::uuid
            `;
            if (!existingTargetUser) {
              throw new UnprocessableEntityException(
                'Target user does not exist',
              );
            }
            if (targetAccess?.role === 'VIEWER') {
              await tx.$executeRaw`
                DELETE FROM meeting_access
                WHERE meeting_id = ${meetingId}::uuid
                  AND user_id = ${targetUserId}::uuid
                  AND role = 'VIEWER'
              `;
            } else if (targetAccess) {
              await tx.$executeRaw`
                UPDATE meeting_access
                SET can_read_transcript = false
                WHERE meeting_id = ${meetingId}::uuid
                  AND user_id = ${targetUserId}::uuid
              `;
            }
          }

          const operationId = randomUUID();
          const response: TranscriptAccessDecisionView = Object.freeze({
            operationId,
            meetingId,
            userId: targetUserId,
            canReadTranscript: action === 'GRANT',
            status: action === 'GRANT' ? 'GRANTED' : 'REVOKED',
          });

          await tx.$executeRaw`
            INSERT INTO meeting_transcript_access_audit(
              id, meeting_id, actor_id, target_user_id, action, reason,
              key_hash, payload_hash, response
            )
            VALUES(
              ${operationId}::uuid, ${meetingId}::uuid, ${actor.id}::uuid,
              ${targetUserId}::uuid, ${action}, ${reason},
              ${keyHash}, ${payloadHash}, ${JSON.stringify(response)}::jsonb
            )
          `;

          await this.assertSessionLive(tx, actor);
          return response;
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof ForbiddenException ||
        error instanceof NotFoundException ||
        error instanceof UnauthorizedException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (this.isUniqueConflict(error)) {
        throw new ConflictException('Idempotency key conflict');
      }
      throw new ServiceUnavailableException(
        'Transcript access service unavailable',
      );
    }
  }

  private async assertSessionLive(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
  ): Promise<void> {
    const live = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM auth_sessions
      WHERE id = ${actor.familyId}::uuid
        AND user_id = ${actor.id}::uuid
        AND token_version = ${actor.tokenVersion}
        AND revoked_at IS NULL
        AND expires_at > clock_timestamp()
    `;
    if (live.length !== 1) throw new UnauthorizedException();
  }

  private parseIdempotencyKey(key: unknown): string {
    if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) {
      throw new BadRequestException('Idempotency-Key is required');
    }
    return key;
  }

  private parseGrantBody(body: unknown): {
    userId: string;
    reason: string | null;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException();
    }
    const input = body as Record<string, unknown>;
    const allowed = new Set(['userId', 'reason']);
    if (Object.keys(input).some((k) => !allowed.has(k))) {
      throw new BadRequestException();
    }
    if (typeof input.userId !== 'string' || !UUID.test(input.userId)) {
      throw new BadRequestException();
    }
    let reason: string | null = null;
    if (input.reason !== undefined && input.reason !== null) {
      if (
        typeof input.reason !== 'string' ||
        CONTROL_CHARS.test(input.reason)
      ) {
        throw new BadRequestException();
      }
      const trimmed = input.reason.trim();
      if (!trimmed || trimmed.length > 256) throw new BadRequestException();
      reason = trimmed;
    }
    return { userId: input.userId, reason };
  }

  private isUniqueConflict(error: unknown): boolean {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return true;
    }
    const obj = error as Record<string, unknown> | null;
    if (obj?.code === '23505') return true;
    const meta = obj?.meta as Record<string, unknown> | undefined;
    const cause = meta?.driverAdapterError as
      { cause?: { originalCode?: unknown } } | undefined;
    return cause?.cause?.originalCode === '23505';
  }
}
