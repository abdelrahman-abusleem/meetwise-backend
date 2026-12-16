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
import { createHash } from 'node:crypto';
import { CancellationRequestPolicy } from '../../../../../libs/meetings/src/domain/cancellation-request.policy';
import { ManagementTransferPolicy } from '../../../../../libs/meetings/src/domain/management-transfer.policy';
import { MeetingLifecyclePolicy } from '../../../../../libs/meetings/src/domain/meeting-lifecycle.policy';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';
import { CancellationDecisionDto } from './cancellation-decision.dto';
import { CancellationDecisionStore } from './cancellation-decision.store';

@Injectable()
export class CancellationDecisionService {
  private readonly requests = new CancellationRequestPolicy();
  private readonly lifecycle = new MeetingLifecyclePolicy();
  private readonly transfers = new ManagementTransferPolicy();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
    private readonly store: CancellationDecisionStore,
  ) {}

  async decide(
    actor: AuthenticatedUser,
    id: string,
    input: CancellationDecisionDto,
    key: unknown,
    ifMatch: unknown,
  ) {
    if (
      typeof key !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(key) ||
      typeof ifMatch !== 'string' ||
      !/^"(0|[1-9]\d{0,9})"$/.test(ifMatch)
    )
      throw new BadRequestException(
        'Valid Idempotency-Key and quoted If-Match are required',
      );
    const expectedVersion = Number(ifMatch.slice(1, -1));
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion >= 2147483647)
      throw new BadRequestException('Invalid request version');
    const reason = input.reason?.trim() ?? null;
    const newMeetingAdminId = input.newMeetingAdminId?.toLowerCase() ?? null;

    if (input.decision !== 'REASSIGN' && newMeetingAdminId !== null)
      throw new UnprocessableEntityException(
        'newMeetingAdminId is only valid for REASSIGN decisions',
      );
    if (input.decision === 'REASSIGN' && newMeetingAdminId === null)
      throw new UnprocessableEntityException(
        'REASSIGN requires a valid newMeetingAdminId',
      );

    const digest = (value: string) =>
      createHash('sha256').update(value).digest('hex');
    const identity = {
      keyHash: digest(key),
      payloadHash: digest(
        JSON.stringify({
          id,
          expectedVersion,
          decision: input.decision,
          reason,
          newMeetingAdminId,
        }),
      ),
    };
    try {
      return await this.db.$transaction(
        async (tx) => {
          const located = await this.store.locate(tx, id);
          let preObservedAdminId: string | null = null;
          if (located && input.decision === 'REASSIGN') {
            const pre = (
              await tx.$queryRaw<{ meetingAdminId: string }[]>`
                SELECT meeting_admin_id AS "meetingAdminId"
                FROM meetings WHERE id = ${located.meetingId}::uuid
              `
            )[0];
            preObservedAdminId = pre?.meetingAdminId ?? null;
          }
          const extraUserIds =
            input.decision === 'REASSIGN' && newMeetingAdminId
              ? [
                  newMeetingAdminId,
                  ...(preObservedAdminId ? [preObservedAdminId] : []),
                ]
              : [];

          await this.authority.assertActiveSystemActor(
            tx,
            actor,
            [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER],
            extraUserIds,
          );
          const user = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true },
          });
          if (!located) throw new NotFoundException();
          const meeting = (
            await tx.$queryRaw<
              {
                id: string;
                kind: string;
                departmentId: string | null;
                meetingAdminId: string;
                lifecycle: string;
                version: number;
                scheduleVersion: number;
              }[]
            >`
              SELECT id, kind, department_id AS "departmentId",
                meeting_admin_id AS "meetingAdminId", lifecycle, version,
                schedule_version AS "scheduleVersion"
              FROM meetings WHERE id=${located.meetingId}::uuid FOR UPDATE
            `
          )[0];
          if (!meeting) throw new NotFoundException();

          let departmentActive = true;
          if (meeting.departmentId !== null) {
            const dept = (
              await tx.$queryRaw<{ status: string }[]>`
                SELECT status FROM departments
                WHERE id = ${meeting.departmentId}::uuid FOR SHARE
              `
            )[0];
            departmentActive = dept?.status === 'ACTIVE';
          }

          const membership =
            meeting.departmentId === null
              ? []
              : await tx.$queryRaw<{ role: string }[]>`
                  SELECT role FROM department_memberships
                  WHERE department_id=${meeting.departmentId}::uuid
                    AND user_id=${actor.id}::uuid AND revoked_at IS NULL FOR SHARE
                `;
          const isGlobal =
            user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;
          const isDeptAdmin =
            meeting.kind !== 'GENERAL' &&
            membership.some((row) => row.role === 'ADMIN');
          const authorized = isGlobal || isDeptAdmin;
          if (!authorized) throw new NotFoundException();
          if (!departmentActive)
            throw new ConflictException('Department is not active');

          const current = await this.store.current(tx, id, meeting.id);
          if (!current) throw new NotFoundException();
          await this.assertSessionLive(tx, actor);

          const prior = await this.store.receipt(
            tx,
            actor.id,
            identity.keyHash,
          );
          if (prior) {
            if (prior.payloadHash !== identity.payloadHash)
              throw new ConflictException('Idempotency key payload conflict');
            await this.assertSessionLive(tx, actor);
            return prior.response;
          }

          if (input.decision === 'REASSIGN' && newMeetingAdminId) {
            if (current.status !== 'REQUESTED')
              throw new ConflictException(
                'Cancellation request is not decidable',
              );
            if (current.version !== expectedVersion)
              throw new PreconditionFailedException(
                'Cancellation request version changed',
              );
            if (
              meeting.lifecycle === 'ENDED' ||
              meeting.lifecycle === 'CANCELLED'
            )
              throw new ConflictException('Meeting is already terminal');
            if (
              preObservedAdminId !== null &&
              meeting.meetingAdminId !== preObservedAdminId
            )
              throw new ConflictException(
                'Meeting management changed; retry the request',
              );
            const effectiveReason = reason || current.reason;
            if (!effectiveReason)
              throw new UnprocessableEntityException(
                'A reassignment reason is required',
              );
            const target = (
              await tx.$queryRaw<
                {
                  role: string;
                  isActive: boolean;
                  mustChangePassword: boolean;
                }[]
              >`
                SELECT role, is_active AS "isActive",
                  must_change_password AS "mustChangePassword"
                FROM users WHERE id = ${newMeetingAdminId}::uuid
              `
            )[0];
            const targetMemberships =
              meeting.departmentId === null
                ? []
                : await tx.$queryRaw<
                    { role: string; canManageMeetings: boolean }[]
                  >`
                    SELECT role, can_manage_meetings AS "canManageMeetings"
                    FROM department_memberships
                    WHERE department_id = ${meeting.departmentId}::uuid
                      AND user_id = ${newMeetingAdminId}::uuid
                      AND revoked_at IS NULL
                    FOR SHARE
                  `;
            const targetMembership = targetMemberships[0];
            const targetGlobal =
              target?.role === SystemRole.OWNER ||
              target?.role === SystemRole.MANAGER;
            const targetEligible =
              target?.isActive === true &&
              target.mustChangePassword === false &&
              (targetGlobal ||
                (meeting.kind !== 'GENERAL' &&
                  (targetMembership?.role === 'ADMIN' ||
                    targetMembership?.canManageMeetings === true)));
            const transferDecision = this.transfers.initiateTransfer({
              meetingId: meeting.id,
              meetingKind: meeting.kind,
              meetingLifecycle: meeting.lifecycle,
              expectedMeetingVersion: meeting.version,
              currentMeetingVersion: meeting.version,
              oldMeetingAdminId: meeting.meetingAdminId,
              newManagerUserId: newMeetingAdminId,
              reason: effectiveReason,
              transfererAuthorized: authorized,
              transfererDeptMatches: !isGlobal && isDeptAdmin,
              targetEligible,
            });
            if (!transferDecision.ok) {
              if (
                transferDecision.reason === 'TARGET_NOT_ELIGIBLE' ||
                newMeetingAdminId === meeting.meetingAdminId
              )
                throw new UnprocessableEntityException(
                  'Target user is not eligible',
                );
              throw new ConflictException('Meeting cannot be reassigned');
            }
            const result = await this.store.persistReassign(
              tx,
              current,
              actor.id,
              newMeetingAdminId,
              effectiveReason,
              identity,
              digest('cancel-reassign-v1:' + key),
              meeting,
            );
            await this.assertSessionLive(tx, actor);
            return result;
          }

          const decision = this.requests.evaluate({
            command:
              input.decision === 'APPROVE'
                ? 'APPROVE_REQUEST'
                : 'REJECT_REQUEST',
            currentState: current.status,
            meetingLifecycle: meeting.lifecycle,
            actorAuthorized: true,
            expectedRequestVersion: expectedVersion,
            currentRequestVersion: current.version,
            reason: reason ?? undefined,
          });
          if (!decision.ok) {
            if (decision.reason === 'REQUEST_VERSION_MISMATCH')
              throw new PreconditionFailedException(
                'Cancellation request version changed',
              );
            if (decision.reason === 'REJECTION_REASON_REQUIRED')
              throw new UnprocessableEntityException(
                'A rejection reason is required',
              );
            throw new ConflictException(
              'Cancellation request is not decidable',
            );
          }
          let targetLifecycle: 'CANCELLED' | 'ENDED' | undefined;
          if (
            decision.cancelsBeforeStart ||
            decision.appliesMw43StopSemantics
          ) {
            const transition = this.lifecycle.evaluate({
              command: 'ADMIN_CANCEL',
              authorized: true,
              currentLifecycle: meeting.lifecycle,
              currentScheduleVersion: meeting.scheduleVersion,
              reason: reason || current.reason,
            });
            if (
              !transition.ok ||
              (transition.to !== 'CANCELLED' && transition.to !== 'ENDED')
            )
              throw new ConflictException('Meeting is not cancellable');
            targetLifecycle = transition.to;
          }
          const result = await this.store.persist(
            tx,
            current,
            actor.id,
            input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
            reason || current.reason,
            identity,
            meeting,
            decision.appliesMw43StopSemantics,
            targetLifecycle,
          );
          await this.assertSessionLive(tx, actor);
          return result;
        },
        {
          timeout: 10000,
          maxWait: 5000,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        },
      );
    } catch (error) {
      if (this.isUniqueConflict(error)) {
        throw new ConflictException('Idempotency key conflict');
      }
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
        throw new ServiceUnavailableException(
          'Cancellation decisions are unavailable',
        );
      throw error;
    }
  }

  private isUniqueConflict(error: unknown): boolean {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    )
      return true;
    const obj = error as Record<string, unknown> | null;
    if (obj?.code === '23505') return true;
    const meta = obj?.meta as Record<string, unknown> | undefined;
    const cause = meta?.driverAdapterError as
      { cause?: { originalCode?: unknown } } | undefined;
    return cause?.cause?.originalCode === '23505';
  }

  private async assertSessionLive(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
  ) {
    const live = await tx.$queryRaw<{ id: string; expiresAt: Date }[]>`
      SELECT id, expires_at AS "expiresAt" FROM auth_sessions
      WHERE id = ${actor.familyId}::uuid
        AND user_id = ${actor.id}::uuid
        AND token_version = ${actor.tokenVersion}
        AND revoked_at IS NULL
        AND expires_at > clock_timestamp()
    `;
    if (live.length !== 1 || live[0].expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException('Invalid session');
    }
  }
}
