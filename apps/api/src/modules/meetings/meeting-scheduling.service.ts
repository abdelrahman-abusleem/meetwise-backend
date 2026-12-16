import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import { createHash, randomUUID } from 'node:crypto';
import { MeetingLifecyclePolicy } from '../../../../../libs/meetings/src/domain/meeting-lifecycle.policy';
import { MeetingVisibilityPolicy } from '../../../../../libs/meetings/src/domain/meeting-visibility.policy';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

type ScheduleCommand = 'SCHEDULE' | 'RESCHEDULE';
interface ScheduleRow {
  id: string;
  kind: string;
  departmentId: string | null;
  visibility: string;
  createdById: string;
  meetingAdminId: string;
  lifecycle: string;
  version: number;
  scheduleVersion: number;
}
interface ScheduleReceipt {
  meetingId: string;
  version: number;
  scheduleVersion: number;
  scheduledAt: Date;
  payloadHash: string;
}
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const version = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value < 2147483647;
function instant(value: unknown): Date | null {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)
  )
    return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  return date.toISOString() === canonical ? date : null;
}
function view(row: Omit<ScheduleReceipt, 'payloadHash'>) {
  return {
    meetingId: row.meetingId,
    lifecycle: 'SCHEDULED',
    version: row.version,
    scheduleVersion: row.scheduleVersion,
    scheduledAtUtc: row.scheduledAt.toISOString(),
  };
}

@Injectable()
export class MeetingSchedulingService {
  private readonly lifecycle = new MeetingLifecyclePolicy();
  private readonly visibility = new MeetingVisibilityPolicy();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async apply(
    actor: AuthenticatedUser,
    meetingId: string,
    body: unknown,
    key: unknown,
  ) {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof key !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(key)
    )
      throw new BadRequestException();
    const input = body as Record<string, unknown>;
    const scheduledAt = instant(input.scheduledAtUtc);
    if (
      Object.keys(input).sort().join(',') !==
        'command,expectedScheduleVersion,expectedVersion,meetUrl,scheduledAtUtc' ||
      (input.command !== 'SCHEDULE' && input.command !== 'RESCHEDULE') ||
      !version(input.expectedVersion) ||
      !version(input.expectedScheduleVersion) ||
      !scheduledAt ||
      typeof input.meetUrl !== 'string' ||
      !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(
        input.meetUrl,
      )
    )
      throw new BadRequestException('Invalid meeting schedule');
    const command: ScheduleCommand = input.command;
    const expectedVersion = input.expectedVersion;
    const expectedScheduleVersion = input.expectedScheduleVersion;
    const meetUrl = input.meetUrl;
    const keyHash = hash(key);
    const payloadHash = hash(
      JSON.stringify([
        'meeting-schedule-v1',
        meetingId,
        command,
        expectedVersion,
        expectedScheduleVersion,
        scheduledAt.toISOString(),
        meetUrl,
      ]),
    );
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
          const meeting = (
            await tx.$queryRaw<ScheduleRow[]>`
              SELECT id,kind,department_id AS "departmentId",visibility,created_by_id AS "createdById",
                meeting_admin_id AS "meetingAdminId",lifecycle,version,schedule_version AS "scheduleVersion"
              FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE
            `
          )[0];
          if (!meeting) throw new NotFoundException();
          if (meeting.departmentId !== null) {
            const department = await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM departments WHERE id=${meeting.departmentId}::uuid AND kind::text=${meeting.kind}
                AND status='ACTIVE' FOR SHARE
            `;
            if (department.length !== 1) throw new NotFoundException();
          }
          const memberships =
            meeting.departmentId === null
              ? []
              : await tx.$queryRaw<{ departmentId: string; role: string }[]>`
                SELECT department_id AS "departmentId",role FROM department_memberships
                WHERE department_id=${meeting.departmentId}::uuid AND user_id=${actor.id}::uuid
                  AND revoked_at IS NULL FOR SHARE
              `;
          const access = await tx.$queryRaw<
            { meetingId: string; role: string; canReadTranscript: boolean }[]
          >`
            SELECT meeting_id AS "meetingId",role,can_read_transcript AS "canReadTranscript"
            FROM meeting_access WHERE meeting_id=${meetingId}::uuid AND user_id=${actor.id}::uuid FOR SHARE
          `;
          const visible = this.visibility.evaluate(
            {
              systemRole: user.role,
              isActive: user.isActive,
              departmentMemberships: memberships.map((row) => ({
                ...row,
                status: 'ACTIVE',
              })),
              meetingAccess: access,
            },
            meeting,
            'VIEW_METADATA',
          );
          const authorized =
            user.role === SystemRole.OWNER ||
            user.role === SystemRole.MANAGER ||
            meeting.meetingAdminId === actor.id ||
            access.some((row) => row.role === 'MEETING_ADMIN') ||
            memberships.some((row) => row.role === 'ADMIN');
          if (!visible.allowed || !authorized) throw new NotFoundException();
          const assertSession = async () => {
            const family = await tx.authSession.findUnique({
              where: { id: actor.familyId },
              select: { expiresAt: true },
            });
            if (!family || family.expiresAt.getTime() <= Date.now())
              throw new UnauthorizedException('Invalid session');
          };
          await assertSession();
          const prior = (
            await tx.$queryRaw<ScheduleReceipt[]>`
              SELECT meeting_id AS "meetingId",version,schedule_version AS "scheduleVersion",
                scheduled_at AS "scheduledAt",payload_hash AS "payloadHash"
              FROM meeting_schedule_revisions WHERE actor_id=${actor.id}::uuid AND key_hash=${keyHash}
            `
          )[0];
          if (prior) {
            if (
              prior.meetingId !== meetingId ||
              prior.payloadHash !== payloadHash
            )
              throw new ConflictException('Idempotency key payload conflict');
            await assertSession();
            return view(prior);
          }
          if (
            meeting.version !== expectedVersion ||
            meeting.scheduleVersion !== expectedScheduleVersion
          )
            throw new ConflictException('Meeting schedule version changed');
          const transition = this.lifecycle.evaluate({
            command,
            currentLifecycle: meeting.lifecycle,
            currentScheduleVersion: meeting.scheduleVersion,
            authorized,
          });
          if (!transition.ok || transition.to !== 'SCHEDULED')
            throw new ConflictException('Meeting is not schedulable');
          const calendarBinding = await tx.$queryRaw<{ meetingId: string }[]>`
            SELECT meeting_id AS "meetingId" FROM calendar_bindings
            WHERE meeting_id=${meetingId}::uuid
          `;
          if (calendarBinding.length)
            throw new ConflictException(
              'Unlink the calendar occurrence to reschedule manually',
            );
          // A provider request may already have reached the network. A new
          // schedule must not silently abandon an unresolved capture.
          const capture = await tx.$queryRaw<{ id: string }[]>`
            SELECT bot_session_id AS id FROM vexa_capture_dispatches
            WHERE meeting_id=${meetingId}::uuid LIMIT 1 FOR SHARE
          `;
          if (capture.length)
            throw new ConflictException('Capture coordination required');
          const nextVersion = meeting.version + 1;
          const nextScheduleVersion = meeting.scheduleVersion + 1;
          const changed = await tx.$executeRaw`
            UPDATE meetings SET lifecycle='SCHEDULED',version=${nextVersion},
              schedule_version=${nextScheduleVersion},scheduled_at=${scheduledAt},join_url=${meetUrl},time_zone='UTC'
            WHERE id=${meetingId}::uuid AND version=${expectedVersion}
              AND schedule_version=${expectedScheduleVersion} AND lifecycle=${meeting.lifecycle}
          `;
          if (changed !== 1)
            throw new ConflictException('Meeting schedule version changed');
          await tx.$executeRaw`
            INSERT INTO meeting_schedule_revisions(id,meeting_id,actor_id,command,version,schedule_version,scheduled_at,key_hash,payload_hash)
            VALUES(${randomUUID()}::uuid,${meetingId}::uuid,${actor.id}::uuid,${command},${nextVersion},${nextScheduleVersion},${scheduledAt},${keyHash},${payloadHash})
          `;
          const type =
            command === 'SCHEDULE'
              ? 'meeting.scheduled.v1'
              : 'meeting.rescheduled.v1';
          await tx.$executeRaw`
            INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload)
            VALUES(${randomUUID()}::uuid,${type},${meetingId}::uuid,${nextVersion},
              ${JSON.stringify({ meetingId, scheduleVersion: nextScheduleVersion })}::jsonb)
          `;
          await assertSession();
          return view({
            meetingId,
            version: nextVersion,
            scheduleVersion: nextScheduleVersion,
            scheduledAt,
          });
        },
        { timeout: 10000, maxWait: 5000, isolationLevel: 'ReadCommitted' },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        [
          'P1001',
          'P1002',
          'P1008',
          'P1017',
          'P2024',
          'P2028',
          'P2034',
        ].includes(error.code)
      )
        throw new ServiceUnavailableException('Meeting schedule unavailable');
      throw error;
    }
  }
}
