import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService, SystemRole } from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';
import { MeetingVisibilityPolicy } from '../../../../../libs/meetings/src/domain/meeting-visibility.policy';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IF_MATCH = /^"(0|[1-9]\d{0,9})"$/;
const ALLOWED_FIELDS = new Set(['title', 'visibility']);
const VISIBILITIES = new Set(['PRIVATE', 'DEPARTMENT', 'COMPANY']);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface MeetingPatchResult {
  readonly id: string;
  readonly kind: string;
  readonly departmentId: string | null;
  readonly visibility: string;
  readonly title: string;
  readonly lifecycle: string;
  readonly version: number;
  readonly scheduleVersion: number;
}

/**
 * Canonical PATCH /meetings/:meetingId metadata update (title / visibility).
 * Enforces optimistic concurrency (If-Match), active department, non-terminal
 * lifecycle, visibility constraints per meeting kind, and management scope.
 */
@Injectable()
export class MeetingUpdateService {
  private readonly visibilityPolicy = new MeetingVisibilityPolicy();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async patch(
    actor: AuthenticatedUser,
    meetingId: string,
    body: unknown,
    ifMatchRaw: unknown,
  ): Promise<MeetingPatchResult> {
    if (!UUID.test(meetingId)) throw new BadRequestException();
    if (typeof ifMatchRaw !== 'string' || !IF_MATCH.test(ifMatchRaw))
      throw new BadRequestException('Quoted If-Match version is required');
    const expectedVersion = Number(ifMatchRaw.slice(1, -1));
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion > 2147483647)
      throw new BadRequestException();

    const parsed = this.parseBody(body);

    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, [
            SystemRole.OWNER,
            SystemRole.MANAGER,
            SystemRole.MEMBER,
          ]);
          const user = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true, isActive: true },
          });
          const [meeting] = await tx.$queryRaw<
            {
              id: string;
              kind: string;
              departmentId: string | null;
              visibility: string;
              title: string;
              meetingAdminId: string;
              lifecycle: string;
              version: number;
              scheduleVersion: number;
            }[]
          >`
            SELECT id, kind, department_id AS "departmentId", visibility, title,
              meeting_admin_id AS "meetingAdminId", lifecycle, version,
              schedule_version AS "scheduleVersion"
            FROM meetings WHERE id = ${meetingId}::uuid FOR UPDATE
          `;
          if (!meeting) throw new NotFoundException();

          let departmentStatus: string | null = null;
          if (meeting.departmentId !== null) {
            const [dept] = await tx.$queryRaw<{ status: string }[]>`
              SELECT status FROM departments
              WHERE id = ${meeting.departmentId}::uuid FOR SHARE
            `;
            if (!dept) throw new NotFoundException();
            departmentStatus = dept.status;
          }

          const memberships =
            meeting.departmentId === null
              ? []
              : await tx.$queryRaw<{ role: string }[]>`
                  SELECT role FROM department_memberships
                  WHERE department_id = ${meeting.departmentId}::uuid
                    AND user_id = ${actor.id}::uuid
                    AND revoked_at IS NULL
                  FOR SHARE
                `;
          const [access] = await tx.$queryRaw<
            { role: string; canReadTranscript: boolean }[]
          >`
            SELECT role, can_read_transcript AS "canReadTranscript"
            FROM meeting_access
            WHERE meeting_id = ${meetingId}::uuid AND user_id = ${actor.id}::uuid
            FOR SHARE
          `;

          const isGlobal =
            user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;
          const effectiveAccess =
            meeting.departmentId !== null &&
            !isGlobal &&
            memberships.length === 0
              ? undefined
              : access;

          const vis = this.visibilityPolicy.evaluate(
            {
              systemRole: user.role,
              isActive: user.isActive,
              departmentMemberships:
                meeting.departmentId === null || departmentStatus === null
                  ? []
                  : memberships.map((m) => ({
                      departmentId: meeting.departmentId as string,
                      role: m.role,
                      status: departmentStatus,
                    })),
              meetingAccess: effectiveAccess
                ? [
                    {
                      meetingId,
                      role: effectiveAccess.role,
                      canReadTranscript: effectiveAccess.canReadTranscript,
                    },
                  ]
                : [],
            },
            {
              id: meeting.id,
              kind: meeting.kind,
              departmentId: meeting.departmentId,
              visibility: meeting.visibility,
            },
            'VIEW_METADATA',
          );
          if (!vis.allowed) throw new NotFoundException();

          const isDeptAdmin = memberships.some((m) => m.role === 'ADMIN');
          const isActiveMember =
            meeting.departmentId === null || memberships.length > 0;
          const canManage =
            isGlobal ||
            (meeting.kind !== 'GENERAL' &&
              (isDeptAdmin ||
                (isActiveMember && meeting.meetingAdminId === actor.id)));
          if (!canManage)
            throw new ForbiddenException(
              'Updating meeting metadata requires management authority',
            );

          if (meeting.departmentId !== null && departmentStatus !== 'ACTIVE')
            throw new ConflictException('Department is not active');
          if (
            meeting.lifecycle === 'CANCELLED' ||
            meeting.lifecycle === 'ENDED'
          )
            throw new ConflictException('Terminal meeting cannot be updated');
          if (meeting.version !== expectedVersion)
            throw new PreconditionFailedException('Meeting version changed');

          const nextTitle = parsed.title ?? meeting.title;
          const nextVisibility = parsed.visibility ?? meeting.visibility;

          // Enforce visibility-per-kind invariant (GENERAL: PRIVATE|COMPANY, TECH/SALES: PRIVATE|DEPARTMENT).
          if (meeting.kind === 'GENERAL' && nextVisibility === 'DEPARTMENT')
            throw new UnprocessableEntityException(
              'GENERAL meetings cannot have DEPARTMENT visibility',
            );
          if (meeting.kind !== 'GENERAL' && nextVisibility === 'COMPANY')
            throw new UnprocessableEntityException(
              'Department meetings cannot have COMPANY visibility',
            );

          const nextVersion = meeting.version + 1;
          const updated = await tx.$executeRaw`
            UPDATE meetings
            SET title = ${nextTitle},
              visibility = ${nextVisibility},
              version = ${nextVersion}
            WHERE id = ${meetingId}::uuid AND version = ${expectedVersion}
          `;
          if (updated !== 1)
            throw new PreconditionFailedException('Meeting version changed');

          const [live] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM auth_sessions
            WHERE id = ${actor.familyId}::uuid
              AND user_id = ${actor.id}::uuid
              AND token_version = ${actor.tokenVersion}
              AND revoked_at IS NULL
              AND expires_at > clock_timestamp()
          `;
          if (!live) throw new UnauthorizedException();

          return Object.freeze({
            id: meeting.id,
            kind: meeting.kind,
            departmentId: meeting.departmentId,
            visibility: nextVisibility,
            title: nextTitle,
            lifecycle: meeting.lifecycle,
            version: nextVersion,
            scheduleVersion: meeting.scheduleVersion,
          });
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof ForbiddenException ||
        error instanceof NotFoundException ||
        error instanceof PreconditionFailedException ||
        error instanceof UnauthorizedException ||
        error instanceof UnprocessableEntityException
      )
        throw error;
      throw new ServiceUnavailableException('Meeting update unavailable');
    }
  }

  private parseBody(
    body: unknown,
  ): Readonly<{ title?: string; visibility?: string }> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException();
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0 || keys.some((k) => !ALLOWED_FIELDS.has(k)))
      throw new BadRequestException();
    let title: string | undefined;
    if (record.title !== undefined) {
      if (typeof record.title !== 'string' || hasControlChar(record.title))
        throw new BadRequestException();
      const trimmed = record.title.trim();
      if (!trimmed || trimmed.length > 200) throw new BadRequestException();
      title = trimmed;
    }
    let visibility: string | undefined;
    if (record.visibility !== undefined) {
      if (
        typeof record.visibility !== 'string' ||
        !VISIBILITIES.has(record.visibility)
      )
        throw new BadRequestException();
      visibility = record.visibility;
    }
    return { title, visibility };
  }
}
