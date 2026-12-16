import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import { ManagementTransferPolicy } from '../../../../../libs/meetings/src/domain/management-transfer.policy';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';
import { unlinkMeetingCalendarBinding } from '../../../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
interface MeetingFacts {
  id: string;
  kind: string;
  departmentId: string | null;
  meetingAdminId: string;
  lifecycle: string;
  version: number;
}
export interface TransferView {
  id: string;
  meetingId: string;
  meetingAdminId: string;
  version: number;
}

@Injectable()
export class MeetingTransfersService {
  private readonly policy = new ManagementTransferPolicy();
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async transfer(
    actor: AuthenticatedUser,
    meetingId: string,
    body: unknown,
    versionHeader: unknown,
    key: unknown,
  ): Promise<TransferView> {
    const command = this.parse(meetingId, body, versionHeader, key);
    const keyHash = digest(command.key);
    const payloadHash = digest(
      JSON.stringify([
        meetingId,
        command.targetId,
        command.reason,
        command.version,
      ]),
    );
    try {
      return await this.db.$transaction(
        async (tx) => {
          const observed = (
            await tx.$queryRaw<{ meetingAdminId: string }[]>`
            SELECT meeting_admin_id AS "meetingAdminId" FROM meetings WHERE id=${meetingId}::uuid`
          )[0];
          // Same user locks as account/membership changes and approval writes.
          await this.authority.assertActiveSystemActor(
            tx,
            actor,
            [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER],
            [command.targetId, ...(observed ? [observed.meetingAdminId] : [])],
          );
          const user = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true },
          });
          const meeting = (
            await tx.$queryRaw<MeetingFacts[]>`
          SELECT id,kind,department_id AS "departmentId",meeting_admin_id AS "meetingAdminId",lifecycle,version
          FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE
        `
          )[0];
          if (!meeting) throw new NotFoundException();
          const departmentStatus =
            meeting.departmentId === null
              ? null
              : ((
                  await tx.$queryRaw<{ status: string }[]>`
                    SELECT status FROM departments
                    WHERE id=${meeting.departmentId}::uuid
                    FOR SHARE
                  `
                )[0]?.status ?? null);
          if (meeting.departmentId !== null && departmentStatus === null)
            throw new NotFoundException();
          const memberships =
            meeting.departmentId === null
              ? []
              : await tx.$queryRaw<
                  {
                    userId: string;
                    role: string;
                    canManageMeetings: boolean;
                  }[]
                >`
          SELECT user_id AS "userId",role,can_manage_meetings AS "canManageMeetings"
          FROM department_memberships WHERE department_id=${meeting.departmentId}::uuid
            AND user_id IN (${actor.id}::uuid,${command.targetId}::uuid) AND revoked_at IS NULL FOR SHARE
        `;
          const global =
            user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;
          const departmentAdmin =
            meeting.kind !== 'GENERAL' &&
            memberships.some(
              (row) => row.userId === actor.id && row.role === 'ADMIN',
            );
          // Transfer is metadata administration, never a grant of private content.
          if (!global && !departmentAdmin) throw new NotFoundException();
          const prior = (
            await tx.$queryRaw<
              { payloadHash: string; response: TransferView }[]
            >`
          SELECT payload_hash AS "payloadHash",response FROM meeting_management_transfers
          WHERE actor_id=${actor.id}::uuid AND key_hash=${keyHash}
        `
          )[0];
          if (prior) {
            if (prior.payloadHash !== payloadHash)
              throw new ConflictException('Idempotency key payload conflict');
            await this.assertSession(tx, actor);
            return prior.response;
          }
          if (meeting.version !== command.version)
            throw new PreconditionFailedException('Meeting version changed');
          if (meeting.departmentId !== null && departmentStatus !== 'ACTIVE')
            throw new ConflictException(
              'Cannot transfer meeting while department is not active',
            );
          // Never acquire an unanticipated user FK lock after the meeting lock.
          if (meeting.meetingAdminId !== observed?.meetingAdminId)
            throw new ConflictException(
              'Meeting management changed; retry the request',
            );
          const target = (
            await tx.$queryRaw<{ role: string; isActive: boolean }[]>`
          SELECT role,is_active AS "isActive" FROM users WHERE id=${command.targetId}::uuid
        `
          )[0];
          const targetMembership = memberships.find(
            (row) => row.userId === command.targetId,
          );
          const targetGlobal =
            target?.role === 'OWNER' || target?.role === 'MANAGER';
          const targetEligible =
            target?.isActive === true &&
            (targetGlobal ||
              (meeting.kind !== 'GENERAL' &&
                (targetMembership?.role === 'ADMIN' ||
                  targetMembership?.canManageMeetings === true)));
          const decision = this.policy.initiateTransfer({
            meetingId,
            meetingKind: meeting.kind,
            meetingLifecycle: meeting.lifecycle,
            expectedMeetingVersion: command.version,
            currentMeetingVersion: meeting.version,
            oldMeetingAdminId: meeting.meetingAdminId,
            newManagerUserId: command.targetId,
            reason: command.reason,
            transfererAuthorized: global || departmentAdmin,
            transfererDeptMatches: !global && departmentAdmin,
            targetEligible,
          });
          if (!decision.ok) {
            if (
              decision.reason === 'TARGET_NOT_ELIGIBLE' ||
              command.targetId === meeting.meetingAdminId
            )
              throw new UnprocessableEntityException(
                'Target user is not eligible',
              );
            throw new ConflictException('Meeting cannot be transferred');
          }
          const existing = (
            await tx.$queryRaw<{ role: string }[]>`
          SELECT role FROM meeting_access WHERE meeting_id=${meetingId}::uuid AND user_id=${command.targetId}::uuid FOR UPDATE
        `
          )[0];
          // A single-role schema cannot silently replace review/approval authority.
          if (
            existing &&
            existing.role !== 'MEETING_ADMIN' &&
            existing.role !== 'VIEWER'
          )
            throw new ConflictException(
              'Revoke the target existing meeting role before transfer',
            );
          await tx.$executeRaw`
          INSERT INTO meeting_access(meeting_id,user_id,role) VALUES(${meetingId}::uuid,${command.targetId}::uuid,'MEETING_ADMIN')
          ON CONFLICT (meeting_id,user_id) DO NOTHING
        `;
          if (existing?.role === 'VIEWER') {
            await tx.$executeRaw`UPDATE meeting_access SET role='MEETING_ADMIN'
              WHERE meeting_id=${meetingId}::uuid AND user_id=${command.targetId}::uuid AND role='VIEWER'`;
          }
          const changed = await tx.$executeRaw`
          UPDATE meetings SET meeting_admin_id=${command.targetId}::uuid,version=version+1
          WHERE id=${meetingId}::uuid AND version=${command.version}
        `;
          if (changed !== 1)
            throw new PreconditionFailedException('Meeting version changed');
          // Preserve an independently granted transcript permission without keeping
          // the former administrator's management/review/approval authority.
          await tx.$executeRaw`
          UPDATE meeting_access SET role='VIEWER' WHERE meeting_id=${meetingId}::uuid
            AND user_id=${meeting.meetingAdminId}::uuid AND role='MEETING_ADMIN' AND can_read_transcript=true
        `;
          await tx.$executeRaw`
          DELETE FROM meeting_access WHERE meeting_id=${meetingId}::uuid
            AND user_id=${meeting.meetingAdminId}::uuid AND role='MEETING_ADMIN' AND can_read_transcript=false
        `;
          const unlinked = await unlinkMeetingCalendarBinding(tx, meetingId);
          if (unlinked.length > 0) {
            await tx.$executeRaw`
              INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at)
              VALUES(${randomUUID()},${command.targetId}::uuid,'calendar.binding_lost.v1',${meetingId},
                'Calendar link removed after management transfer; the schedule was kept','UNREAD',now())
            `;
          }
          const id = randomUUID();
          const response = {
            id,
            meetingId,
            meetingAdminId: command.targetId,
            version: meeting.version + 1,
          };
          await tx.$executeRaw`
          INSERT INTO meeting_management_transfers(id,meeting_id,actor_id,old_admin_id,new_admin_id,reason,consumed_version,key_hash,payload_hash,response)
          VALUES(${id}::uuid,${meetingId}::uuid,${actor.id}::uuid,${meeting.meetingAdminId}::uuid,${command.targetId}::uuid,
            ${command.reason},${meeting.version},${keyHash},${payloadHash},${JSON.stringify(response)}::jsonb)
        `;
          await tx.$executeRaw`
          INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload)
          VALUES(${randomUUID()}::uuid,'meeting.manager_transferred.v1',${meetingId}::uuid,${response.version},
            ${JSON.stringify({ meetingId, transferId: id })}::jsonb)
        `;
          for (const recipientId of [
            meeting.meetingAdminId,
            command.targetId,
          ]) {
            await tx.$executeRaw`
            INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at)
            VALUES(${randomUUID()},${recipientId}::uuid,'meeting.manager_transferred.v1',${meetingId},'Meeting management changed','UNREAD',CURRENT_TIMESTAMP)
          `;
          }
          await this.assertSession(tx, actor);
          return response;
        },
        { timeout: 10000, maxWait: 5000 },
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
        throw new ServiceUnavailableException('Meeting transfer unavailable');
      throw error;
    }
  }

  private parse(
    meetingId: string,
    body: unknown,
    version: unknown,
    key: unknown,
  ) {
    if (
      !UUID.test(meetingId) ||
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    )
      throw new BadRequestException('Invalid transfer request');
    const input = body as Record<string, unknown>;
    if (
      Object.keys(input).sort().join(',') !== 'newMeetingAdminId,reason' ||
      typeof input.newMeetingAdminId !== 'string' ||
      !UUID.test(input.newMeetingAdminId) ||
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      input.reason.length > 1000 ||
      typeof version !== 'string' ||
      !/^"(0|[1-9][0-9]*)"$/.test(version) ||
      Number(version.slice(1, -1)) >= 2147483647 ||
      typeof key !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(key)
    )
      throw new BadRequestException('Invalid transfer request');
    return {
      targetId: input.newMeetingAdminId,
      reason: input.reason,
      version: Number(version.slice(1, -1)),
      key,
    };
  }

  private async assertSession(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
  ) {
    const session = await tx.authSession.findUnique({
      where: { id: actor.familyId },
      select: { expiresAt: true },
    });
    if (!session || session.expiresAt.getTime() <= Date.now())
      throw new UnauthorizedException('Invalid session');
  }
}
