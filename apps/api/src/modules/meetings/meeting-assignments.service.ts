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
  MeetingAssignmentPolicy,
  type AssignerScope,
} from '../../../../../libs/meetings/src/domain/meeting-assignment.policy';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export type AssignmentRole = 'APPROVER' | 'REVIEWER';

export interface AssignmentAccepted {
  readonly operationId: string;
  readonly status: string;
}

interface MeetingFacts {
  id: string;
  kind: string;
  departmentId: string | null;
  visibility: string;
  meetingAdminId: string;
  lifecycle: string;
}

/**
 * Meeting-scoped reviewer/approver assignment (MW-044). The decision policy is
 * the single authority for scope and eligibility; this service gathers the
 * facts it needs and persists the grant in `meeting_access`.
 *
 * - OWNER / system MANAGER assign with GLOBAL scope.
 * - The meeting department's ADMIN assigns with DEPARTMENT scope.
 * - A delegated MEETING_ADMIN assigns REVIEWER only, within this meeting.
 * - GENERAL meetings only accept GLOBAL assigners.
 * - An APPROVER target must be an active member of the meeting department with
 *   `canApproveMeetings` eligibility; a REVIEWER target must be an active
 *   department member or a global role. No transcript read grant is implied
 *   (MW-025).
 */
@Injectable()
export class MeetingAssignmentsService {
  private readonly policy = new MeetingAssignmentPolicy();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async assign(
    actor: AuthenticatedUser,
    meetingId: string,
    role: AssignmentRole,
    body: unknown,
  ): Promise<AssignmentAccepted> {
    return this.apply(actor, meetingId, role, body);
  }

  async revoke(
    actor: AuthenticatedUser,
    meetingId: string,
    role: AssignmentRole,
    targetUserId: string,
    key: unknown,
  ): Promise<AssignmentAccepted> {
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(key))
      throw new BadRequestException('Idempotency-Key is required');
    return this.apply(actor, meetingId, role, { userId: targetUserId }, key);
  }

  private async apply(
    actor: AuthenticatedUser,
    meetingId: string,
    role: AssignmentRole,
    body: unknown,
    revokeKey?: string,
  ): Promise<AssignmentAccepted> {
    if (!UUID.test(meetingId)) throw new BadRequestException();
    const targetUserId = this.parseBody(body);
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
            select: { role: true, isActive: true },
          });
          const meeting = (
            await tx.$queryRaw<MeetingFacts[]>`
              SELECT id,kind,department_id AS "departmentId",visibility,
                meeting_admin_id AS "meetingAdminId",lifecycle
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
          const membership =
            meeting.departmentId === null
              ? null
              : ((
                  await tx.$queryRaw<
                    { role: string; canApproveMeetings: boolean }[]
                  >`
                    SELECT role,can_approve_meetings AS "canApproveMeetings"
                    FROM department_memberships
                    WHERE department_id=${meeting.departmentId}::uuid
                      AND user_id=${actor.id}::uuid AND revoked_at IS NULL
                  `
                )[0] ?? null);
          const access = (
            await tx.$queryRaw<{ role: string }[]>`
              SELECT role FROM meeting_access
              WHERE meeting_id=${meetingId}::uuid AND user_id=${actor.id}::uuid
            `
          )[0];
          const visible =
            meeting.visibility === 'COMPANY' ||
            (meeting.visibility === 'DEPARTMENT' && membership !== null) ||
            user.role === SystemRole.OWNER ||
            user.role === SystemRole.MANAGER ||
            access !== undefined ||
            membership?.role === 'ADMIN';
          if (!visible) throw new NotFoundException();
          const scope = this.assignerScope(
            user.role,
            membership,
            meeting,
            actor,
          );
          if (scope === null)
            throw new ForbiddenException(
              'Assignment requires department administration or delegated meeting management',
            );

          if (revokeKey !== undefined) {
            const decision = this.policy.decide({
              command: 'REVOKE',
              role,
              meetingId,
              meetingKind: meeting.kind,
              assignerUserId: actor.id,
              assignerScope: scope,
              assignmentId: targetUserId,
              ...(scope === 'MEETING_DELEGATED'
                ? { meetingScopeDelegationVerified: true as const }
                : {}),
            });
            if (!decision.ok) this.rejectAssignment(decision);
            return this.persistRevocation(
              tx,
              actor,
              meetingId,
              targetUserId,
              role,
              revokeKey,
            );
          }

          if (meeting.lifecycle === 'CANCELLED')
            throw new ConflictException(
              'Cannot assign roles on a cancelled meeting',
            );
          if (meeting.departmentId !== null && departmentStatus !== 'ACTIVE')
            throw new ConflictException(
              'Cannot assign roles while department is not active',
            );

          const target = (
            await tx.$queryRaw<
              { id: string; role: string; isActive: boolean }[]
            >`
              SELECT id,role,is_active AS "isActive"
              FROM users WHERE id=${targetUserId}::uuid
            `
          )[0];
          if (!target || target.isActive !== true)
            throw new UnprocessableEntityException(
              'Target user is not eligible',
            );
          const targetMembership =
            meeting.departmentId === null
              ? null
              : ((
                  await tx.$queryRaw<
                    { canApproveMeetings: boolean; role: string }[]
                  >`
                    SELECT can_approve_meetings AS "canApproveMeetings",role
                    FROM department_memberships
                    WHERE department_id=${meeting.departmentId}::uuid
                      AND user_id=${targetUserId}::uuid AND revoked_at IS NULL
                  `
                )[0] ?? null);
          const globalTarget =
            target.role === SystemRole.OWNER ||
            target.role === SystemRole.MANAGER;
          const eligible =
            meeting.kind === 'GENERAL'
              ? true
              : role === 'APPROVER'
                ? targetMembership?.canApproveMeetings === true
                : targetMembership !== null || globalTarget;
          const decision = this.policy.decide({
            command: 'ASSIGN',
            role,
            meetingId,
            meetingKind: meeting.kind,
            assignerUserId: actor.id,
            assignerScope: scope,
            ...(scope === 'MEETING_DELEGATED'
              ? { meetingScopeDelegationVerified: true as const }
              : {}),
            userIds: [targetUserId],
            eligibleUserIds: eligible ? [targetUserId] : [],
          });
          if (decision.ok !== true) this.rejectAssignment(decision);
          if (decision.k !== 'ASSIGN')
            throw new ForbiddenException('Assignment is not authorized');

          const existing = (
            await tx.$queryRaw<{ role: string }[]>`
              SELECT role FROM meeting_access
              WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid
              FOR UPDATE
            `
          )[0];
          if (existing && existing.role !== role && existing.role !== 'VIEWER')
            throw new ConflictException(
              'The target already holds a different meeting access role',
            );
          if (existing?.role === 'VIEWER') {
            await tx.$executeRaw`UPDATE meeting_access SET role=${role}
              WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid AND role='VIEWER'`;
            await tx.$executeRaw`
              INSERT INTO meeting_assignment_audit(id,meeting_id,actor_id,target_user_id,role)
              VALUES(${randomUUID()}::uuid,${meetingId}::uuid,${actor.id}::uuid,${targetUserId}::uuid,${role})`;
          } else if (!existing) {
            // ON CONFLICT keeps concurrent grants of the same role idempotent.
            // The audit row is written only for the transaction that actually
            // durably grants access.
            const granted = await tx.$queryRaw<{ id: string }[]>`
              INSERT INTO meeting_access(meeting_id,user_id,role)
              VALUES(${meetingId}::uuid,${targetUserId}::uuid,${role})
              ON CONFLICT (meeting_id,user_id) DO NOTHING
              RETURNING user_id AS id
            `;
            if (granted.length > 0) {
              await tx.$executeRaw`
                INSERT INTO meeting_assignment_audit(id,meeting_id,actor_id,target_user_id,role)
                VALUES(${randomUUID()}::uuid,${meetingId}::uuid,${actor.id}::uuid,${targetUserId}::uuid,${role})
              `;
            } else {
              // A concurrent transaction granted access between the locked
              // lookup and the insert. Never acknowledge a different role.
              const raced = (
                await tx.$queryRaw<{ role: string }[]>`
                  SELECT role FROM meeting_access
                  WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid
                `
              )[0];
              if (raced && raced.role !== role)
                throw new ConflictException(
                  'The target already holds a different meeting access role',
                );
            }
          }
          // Idempotent by the composite meeting_access key: re-assigning the
          // same role acknowledges the existing grant without a second row.
          await this.assertSessionLive(tx, actor);
          return { operationId: targetUserId, status: 'ASSIGNED' };
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  private async persistRevocation(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    meetingId: string,
    targetUserId: string,
    role: AssignmentRole,
    key: string,
  ): Promise<AssignmentAccepted> {
    const digest = (value: string) =>
      createHash('sha256').update(value).digest('hex');
    const keyHash = digest(key),
      payloadHash = digest(JSON.stringify([meetingId, targetUserId, role]));
    const prior = (
      await tx.$queryRaw<{ payloadHash: string }[]>`
      SELECT payload_hash AS "payloadHash" FROM meeting_assignment_revocations
      WHERE actor_id=${actor.id}::uuid AND key_hash=${keyHash}`
    )[0];
    if (prior) {
      if (prior.payloadHash !== payloadHash)
        throw new ConflictException('Idempotency key payload conflict');
      await this.assertSessionLive(tx, actor);
      return { operationId: targetUserId, status: 'REVOKED' };
    }
    const target = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM users WHERE id=${targetUserId}::uuid`;
    if (target.length !== 1)
      throw new UnprocessableEntityException('Target user does not exist');
    const existing = (
      await tx.$queryRaw<{ role: string; canRead: boolean }[]>`
      SELECT role,can_read_transcript AS "canRead" FROM meeting_access
      WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid FOR UPDATE`
    )[0];
    if (existing && existing.role !== role && existing.role !== 'VIEWER')
      throw new ConflictException('Target holds a different meeting role');
    if (existing?.role === role) {
      if (existing.canRead) {
        await tx.$executeRaw`UPDATE meeting_access SET role='VIEWER'
          WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid AND role=${role}`;
      } else {
        await tx.$executeRaw`DELETE FROM meeting_access
          WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid AND role=${role}`;
      }
      await tx.$executeRaw`
        INSERT INTO meeting_assignment_audit(id,meeting_id,actor_id,target_user_id,role,action)
        VALUES(${randomUUID()}::uuid,${meetingId}::uuid,${actor.id}::uuid,${targetUserId}::uuid,${role},'meeting.assignment.revoked.v1')`;
    }
    // Persist even an absent grant, so replay cannot revoke a subsequent regrant.
    await tx.$executeRaw`
      INSERT INTO meeting_assignment_revocations(actor_id,key_hash,payload_hash,meeting_id,target_user_id,role)
      VALUES(${actor.id}::uuid,${keyHash},${payloadHash},${meetingId}::uuid,${targetUserId}::uuid,${role})`;
    await this.assertSessionLive(tx, actor);
    return { operationId: targetUserId, status: 'REVOKED' };
  }

  private async assertSessionLive(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
  ) {
    const row = await tx.authSession.findUnique({
      where: { id: actor.familyId },
      select: { expiresAt: true },
    });
    if (!row || row.expiresAt.getTime() <= Date.now())
      throw new UnauthorizedException('Invalid session');
  }

  private parseBody(body: unknown): string {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid assignment request');
    const value = (body as Record<string, unknown>).userId;
    if (
      Object.keys(body).join(',') !== 'userId' ||
      typeof value !== 'string' ||
      !UUID.test(value)
    )
      throw new BadRequestException('A valid target userId is required');
    return value;
  }

  private assignerScope(
    systemRole: SystemRole,
    membership: Readonly<{ role: string }> | null,
    meeting: MeetingFacts,
    actor: AuthenticatedUser,
  ): AssignerScope | null {
    if (systemRole === SystemRole.OWNER || systemRole === SystemRole.MANAGER)
      return 'GLOBAL';
    if (membership?.role === 'ADMIN' && meeting.departmentId !== null)
      return 'DEPARTMENT';
    if (meeting.meetingAdminId === actor.id) return 'MEETING_DELEGATED';
    return null;
  }

  private rejectAssignment(decision: {
    reason: string;
    preventEnumeration: boolean;
  }): never {
    if (
      decision.reason === 'ASSIGNER_NOT_AUTHORIZED' ||
      decision.reason === 'GENERAL_ASSIGNER_NOT_AUTHORIZED'
    )
      throw new ForbiddenException('Assignment is not authorized');
    if (decision.reason === 'TARGET_NOT_ELIGIBLE')
      throw new UnprocessableEntityException('Target user is not eligible');
    // Remaining reasons mean the facts assembled here are incomplete, which is
    // a server defect rather than a client error.
    throw new Error('meeting-assignment-facts-incomplete');
  }

  private mapFailure(error: unknown): unknown {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException ||
      error instanceof ConflictException ||
      error instanceof BadRequestException ||
      error instanceof UnprocessableEntityException ||
      error instanceof UnauthorizedException
    )
      return error;
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'].includes(
        error.code,
      )
    )
      return new ServiceUnavailableException('Meeting service is unavailable');
    return error;
  }
}
