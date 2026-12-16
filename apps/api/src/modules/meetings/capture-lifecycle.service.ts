import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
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
import {
  normalizeCaptureUuid,
  parseCaptureIdempotencyKey,
  parseConsentBody,
  parseStopReason,
} from './capture-lifecycle.parser';
import { enqueueCaptureStopAndPreservePartial } from './capture-stop-mutation';
import { assertNoVexaDispatch } from './vexa-dispatch-guard';

const ROLES = [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER];

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export interface CaptureConsentView {
  readonly id: string;
  readonly meetingId: string;
  readonly scheduleVersion: number;
  readonly status: 'GRANTED' | 'REVOKED';
  readonly policyVersion: string;
  readonly jurisdiction: string;
  readonly disclosureMode: string;
  readonly version: number;
  readonly attestedById: string;
  readonly attestedAt: string;
  readonly revokedById: string | null;
  readonly revokedAt: string | null;
}

export interface CaptureStatusView {
  readonly meetingId: string;
  readonly lifecycle: string;
  readonly scheduleVersion: number;
  readonly consent: CaptureConsentView | null;
  readonly latestDispatch: Readonly<{
    botSessionId: string;
    scheduleVersion: number;
    state: string;
    observation: string | null;
    claimedAt: string;
    settledAt: string | null;
    stopCommand: Readonly<{
      id: string;
      state: string;
      attemptCount: number;
      requestedAt: string;
      settledAt: string | null;
    }> | null;
    reconciliation: Readonly<{
      id: string;
      outcome: string;
      reconciledBy: string;
      reconciledAt: string;
    }> | null;
  }> | null;
}

export interface CaptureStopResultView {
  readonly meetingId: string;
  readonly botSessionId: string;
  readonly stopCommandId: string;
  readonly state: 'REQUESTED' | 'STOPPED' | 'FAILED' | 'UNKNOWN';
  readonly partialTranscriptPreserved: boolean;
}

interface MeetingScopeRow {
  id: string;
  kind: string;
  departmentId: string | null;
  visibility: string;
  meetingAdminId: string;
  lifecycle: string;
  version: number;
  scheduleVersion: number;
  departmentStatus: string | null;
}

@Injectable()
export class CaptureLifecycleService {
  private readonly visibility = new MeetingVisibilityPolicy();
  private readonly lifecycle = new MeetingLifecyclePolicy();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async getStatus(
    actor: AuthenticatedUser,
    meetingIdRaw: string,
  ): Promise<CaptureStatusView> {
    const meetingId = normalizeCaptureUuid(meetingIdRaw);
    try {
      return await this.db.$transaction(
        async (tx) => {
          const scope = await this.authorizeScope(
            tx,
            actor,
            meetingId,
            'VIEW_METADATA',
          );
          const [consentRow] = await tx.$queryRaw<
            {
              id: string;
              meetingId: string;
              scheduleVersion: number;
              status: 'GRANTED' | 'REVOKED';
              policyVersion: string;
              jurisdiction: string;
              disclosureMode: string;
              version: number;
              attestedById: string;
              attestedAt: Date;
              revokedById: string | null;
              revokedAt: Date | null;
            }[]
          >`
            SELECT id, meeting_id AS "meetingId",
              schedule_version AS "scheduleVersion", status,
              policy_version AS "policyVersion", jurisdiction,
              disclosure_mode AS "disclosureMode", version,
              attested_by_id AS "attestedById", attested_at AS "attestedAt",
              revoked_by_id AS "revokedById", revoked_at AS "revokedAt"
            FROM meeting_capture_consents
            WHERE meeting_id = ${meetingId}::uuid
              AND schedule_version = ${scope.meeting.scheduleVersion}::integer
          `;

          const [dispatch] = await tx.$queryRaw<
            {
              botSessionId: string;
              scheduleVersion: number;
              state: string;
              observation: string | null;
              claimedAt: Date;
              settledAt: Date | null;
            }[]
          >`
            SELECT bot_session_id AS "botSessionId",
              schedule_version AS "scheduleVersion", state, observation,
              claimed_at AS "claimedAt", settled_at AS "settledAt"
            FROM vexa_capture_dispatches
            WHERE meeting_id = ${meetingId}::uuid
            ORDER BY claimed_at DESC, bot_session_id DESC
            LIMIT 1
          `;

          let stopCommand: NonNullable<
            CaptureStatusView['latestDispatch']
          >['stopCommand'] = null;
          let reconciliation: NonNullable<
            CaptureStatusView['latestDispatch']
          >['reconciliation'] = null;
          if (dispatch) {
            const [stopRow] = await tx.$queryRaw<
              {
                id: string;
                state: string;
                attemptCount: number;
                requestedAt: Date;
                settledAt: Date | null;
              }[]
            >`
              SELECT id, state, attempt_count AS "attemptCount",
                requested_at AS "requestedAt", settled_at AS "settledAt"
              FROM vexa_capture_stop_commands
              WHERE bot_session_id = ${dispatch.botSessionId}::uuid
            `;
            if (stopRow) {
              stopCommand = {
                id: stopRow.id,
                state: stopRow.state,
                attemptCount: stopRow.attemptCount,
                requestedAt: stopRow.requestedAt.toISOString(),
                settledAt: stopRow.settledAt
                  ? stopRow.settledAt.toISOString()
                  : null,
              };
            }
            const [recRow] = await tx.$queryRaw<
              {
                id: string;
                outcome: string;
                reconciledBy: string;
                reconciledAt: Date;
              }[]
            >`
              SELECT id, outcome, reconciled_by AS "reconciledBy",
                reconciled_at AS "reconciledAt"
              FROM vexa_capture_reconciliations
              WHERE bot_session_id = ${dispatch.botSessionId}::uuid
            `;
            if (recRow) {
              reconciliation = {
                id: recRow.id,
                outcome: recRow.outcome,
                reconciledBy: recRow.reconciledBy,
                reconciledAt: recRow.reconciledAt.toISOString(),
              };
            }
          }

          await this.assertSessionLive(tx, actor);
          return {
            meetingId,
            lifecycle: scope.meeting.lifecycle,
            scheduleVersion: scope.meeting.scheduleVersion,
            consent: consentRow
              ? {
                  id: consentRow.id,
                  meetingId: consentRow.meetingId,
                  scheduleVersion: consentRow.scheduleVersion,
                  status: consentRow.status,
                  policyVersion: consentRow.policyVersion,
                  jurisdiction: consentRow.jurisdiction,
                  disclosureMode: consentRow.disclosureMode,
                  version: consentRow.version,
                  attestedById: consentRow.attestedById,
                  attestedAt: consentRow.attestedAt.toISOString(),
                  revokedById: consentRow.revokedById,
                  revokedAt: consentRow.revokedAt
                    ? consentRow.revokedAt.toISOString()
                    : null,
                }
              : null,
            latestDispatch: dispatch
              ? {
                  botSessionId: dispatch.botSessionId,
                  scheduleVersion: dispatch.scheduleVersion,
                  state: dispatch.state,
                  observation: dispatch.observation,
                  claimedAt: dispatch.claimedAt.toISOString(),
                  settledAt: dispatch.settledAt
                    ? dispatch.settledAt.toISOString()
                    : null,
                  stopCommand,
                  reconciliation,
                }
              : null,
          };
        },
        {
          timeout: 10000,
          maxWait: 5000,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  async recordConsent(
    actor: AuthenticatedUser,
    meetingIdRaw: string,
    body: unknown,
    idempotencyKeyRaw: unknown,
  ): Promise<CaptureConsentView> {
    const meetingId = normalizeCaptureUuid(meetingIdRaw);
    const idempotencyKey = parseCaptureIdempotencyKey(idempotencyKeyRaw);
    const parsed = parseConsentBody(body);
    const keyHash = digest(idempotencyKey);
    const payloadHash =
      parsed.action === 'GRANT'
        ? digest([
            'meeting-capture-consent-v1',
            meetingId,
            parsed.action,
            parsed.policyVersion,
            parsed.jurisdiction,
            parsed.disclosureMode,
            parsed.reason,
          ])
        : digest([
            'meeting-capture-consent-v1',
            meetingId,
            parsed.action,
            parsed.reason,
          ]);

    try {
      return await this.db.$transaction(
        async (tx) => {
          const scope = await this.authorizeScope(
            tx,
            actor,
            meetingId,
            'MANAGE',
            parsed.action === 'REVOKE',
          );

          const [receipt] = await tx.$queryRaw<
            {
              meetingId: string;
              payloadHash: string;
              response: CaptureConsentView;
            }[]
          >`
            SELECT meeting_id AS "meetingId", payload_hash AS "payloadHash", response
            FROM meeting_capture_consent_events
            WHERE actor_id = ${actor.id}::uuid AND key_hash = ${keyHash}
          `;
          if (receipt) {
            if (
              receipt.meetingId !== meetingId ||
              receipt.payloadHash !== payloadHash
            )
              throw new ConflictException(
                'Idempotency-Key already used for another consent action',
              );
            await this.assertSessionLive(tx, actor);
            return receipt.response;
          }

          if (
            scope.meeting.lifecycle === 'CANCELLED' ||
            scope.meeting.lifecycle === 'ENDED'
          )
            throw new ConflictException('Meeting is already terminal');
          if (scope.meeting.scheduleVersion < 1)
            throw new ConflictException(
              'Meeting must be scheduled before recording capture consent',
            );

          const [existing] = await tx.$queryRaw<
            {
              id: string;
              status: 'GRANTED' | 'REVOKED';
              policyVersion: string;
              jurisdiction: string;
              disclosureMode: string;
              version: number;
              attestedById: string;
              attestedAt: Date;
            }[]
          >`
            SELECT id, status, policy_version AS "policyVersion", jurisdiction,
              disclosure_mode AS "disclosureMode", version,
              attested_by_id AS "attestedById", attested_at AS "attestedAt"
            FROM meeting_capture_consents
            WHERE meeting_id = ${meetingId}::uuid
              AND schedule_version = ${scope.meeting.scheduleVersion}::integer
            FOR UPDATE
          `;

          const scheduleVersion = scope.meeting.scheduleVersion;
          let consentView: CaptureConsentView;

          if (parsed.action === 'GRANT') {
            if (
              scope.meeting.departmentId !== null &&
              scope.meeting.departmentStatus !== 'ACTIVE'
            )
              throw new ConflictException('Department is not active');
            if (scope.meeting.lifecycle !== 'SCHEDULED')
              throw new ConflictException(
                'Capture consent can only be granted while meeting is SCHEDULED',
              );
            // P1-3: Never overwrite consent after a Vexa capture dispatch exists
            // for this meeting generation.
            await assertNoVexaDispatch(tx, meetingId);
            const [existingStop] = await tx.$queryRaw<{ id: string }[]>`
              SELECT sc.id
              FROM vexa_capture_stop_commands sc
              JOIN vexa_capture_dispatches d
                ON d.bot_session_id = sc.bot_session_id
              WHERE d.meeting_id = ${meetingId}::uuid
                AND d.schedule_version = ${scheduleVersion}::integer
              LIMIT 1
            `;
            if (existingStop)
              throw new ConflictException(
                'Capture has already been stopped for this schedule generation',
              );

            if (existing) {
              const nextVersion = existing.version + 1;
              const [updated] = await tx.$queryRaw<{ attestedAt: Date }[]>`
                UPDATE meeting_capture_consents
                SET status = 'GRANTED',
                  policy_version = ${parsed.policyVersion},
                  jurisdiction = ${parsed.jurisdiction},
                  disclosure_mode = ${parsed.disclosureMode},
                  attested_by_id = ${actor.id}::uuid,
                  attested_at = CURRENT_TIMESTAMP,
                  revoked_by_id = NULL,
                  revoked_at = NULL,
                  version = ${nextVersion},
                  updated_at = CURRENT_TIMESTAMP
                WHERE id = ${existing.id}::uuid
                RETURNING attested_at AS "attestedAt"
              `;
              consentView = {
                id: existing.id,
                meetingId,
                scheduleVersion,
                status: 'GRANTED',
                policyVersion: parsed.policyVersion,
                jurisdiction: parsed.jurisdiction,
                disclosureMode: parsed.disclosureMode,
                version: nextVersion,
                attestedById: actor.id,
                attestedAt: (updated?.attestedAt ?? new Date()).toISOString(),
                revokedById: null,
                revokedAt: null,
              };
            } else {
              const id = randomUUID();
              const [inserted] = await tx.$queryRaw<{ attestedAt: Date }[]>`
                INSERT INTO meeting_capture_consents(
                  id, meeting_id, schedule_version, policy_version,
                  jurisdiction, disclosure_mode, status, version, attested_by_id
                )
                VALUES(
                  ${id}::uuid, ${meetingId}::uuid,
                  ${scheduleVersion}::integer,
                  ${parsed.policyVersion}, ${parsed.jurisdiction},
                  ${parsed.disclosureMode}, 'GRANTED', 0, ${actor.id}::uuid
                )
                RETURNING attested_at AS "attestedAt"
              `;
              consentView = {
                id,
                meetingId,
                scheduleVersion,
                status: 'GRANTED',
                policyVersion: parsed.policyVersion,
                jurisdiction: parsed.jurisdiction,
                disclosureMode: parsed.disclosureMode,
                version: 0,
                attestedById: actor.id,
                attestedAt: (inserted?.attestedAt ?? new Date()).toISOString(),
                revokedById: null,
                revokedAt: null,
              };
            }
          } else {
            if (!existing || existing.status !== 'GRANTED')
              throw new ConflictException(
                'No active capture consent to revoke',
              );
            const nextVersion = existing.version + 1;
            const [updated] = await tx.$queryRaw<{ revokedAt: Date }[]>`
              UPDATE meeting_capture_consents
              SET status = 'REVOKED',
                revoked_by_id = ${actor.id}::uuid,
                revoked_at = CURRENT_TIMESTAMP,
                version = ${nextVersion},
                updated_at = CURRENT_TIMESTAMP
              WHERE id = ${existing.id}::uuid
              RETURNING revoked_at AS "revokedAt"
            `;

            // P0-1 / P0-2: Whenever a dispatch already exists (whether SCHEDULED
            // mid-flight DISPATCHING/BOUND/UNKNOWN OR IN_PROGRESS), enqueue a
            // durable stop command and preserve partial transcripts. When
            // IN_PROGRESS, also transition IN_PROGRESS -> ENDED via ADMIN_STOP
            // and bump schedule_version so queued transcript ingest is fenced.
            let nextMeetingVersion = scope.meeting.version;
            if (scope.meeting.lifecycle === 'IN_PROGRESS') {
              const transition = this.lifecycle.evaluate({
                command: 'ADMIN_STOP',
                authorized: true,
                currentLifecycle: scope.meeting.lifecycle,
                currentScheduleVersion: scheduleVersion,
                reason: parsed.reason,
              });
              if (!transition.ok || transition.to !== 'ENDED')
                throw new ConflictException(
                  'Meeting capture cannot be stopped',
                );
              const moved = await tx.$executeRaw`
                UPDATE meetings
                SET lifecycle = 'ENDED',
                  version = version + 1,
                  schedule_version = schedule_version + 1
                WHERE id = ${meetingId}::uuid
                  AND version = ${scope.meeting.version}
                  AND schedule_version = ${scheduleVersion}
                  AND lifecycle = 'IN_PROGRESS'
              `;
              if (moved !== 1)
                throw new ConflictException('Meeting version changed');
              nextMeetingVersion = scope.meeting.version + 1;
            }
            if (
              scope.meeting.lifecycle === 'SCHEDULED' ||
              scope.meeting.lifecycle === 'IN_PROGRESS'
            ) {
              await enqueueCaptureStopAndPreservePartial(tx, {
                meetingId,
                scheduleVersion,
                outboxAggregateVersion: nextMeetingVersion,
                actorId: actor.id,
                reason: parsed.reason,
                emitOutbox: true,
              });
            }

            consentView = {
              id: existing.id,
              meetingId,
              scheduleVersion,
              status: 'REVOKED',
              policyVersion: existing.policyVersion,
              jurisdiction: existing.jurisdiction,
              disclosureMode: existing.disclosureMode,
              version: nextVersion,
              attestedById: existing.attestedById,
              attestedAt: existing.attestedAt.toISOString(),
              revokedById: actor.id,
              revokedAt: (updated?.revokedAt ?? new Date()).toISOString(),
            };
          }

          await tx.$executeRaw`
            INSERT INTO meeting_capture_consent_events(
              id, consent_id, meeting_id, schedule_version, action, actor_id,
              key_hash, payload_hash, policy_version, jurisdiction,
              disclosure_mode, reason, response
            )
            VALUES(
              ${randomUUID()}::uuid, ${consentView.id}::uuid, ${meetingId}::uuid,
              ${scheduleVersion}::integer, ${parsed.action},
              ${actor.id}::uuid, ${keyHash}, ${payloadHash},
              ${consentView.policyVersion}, ${consentView.jurisdiction},
              ${consentView.disclosureMode}, ${parsed.reason},
              ${JSON.stringify(consentView)}::jsonb
            )
          `;
          await this.assertSessionLive(tx, actor);
          return consentView;
        },
        {
          timeout: 10000,
          maxWait: 5000,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  async requestStop(
    actor: AuthenticatedUser,
    meetingIdRaw: string,
    body: unknown,
    idempotencyKeyRaw: unknown,
  ): Promise<CaptureStopResultView> {
    const meetingId = normalizeCaptureUuid(meetingIdRaw);
    const idempotencyKey = parseCaptureIdempotencyKey(idempotencyKeyRaw);
    const reason = parseStopReason(body);
    const keyHash = digest(idempotencyKey);
    const payloadHash = digest(['meeting-capture-stop-v1', meetingId, reason]);

    try {
      return await this.db.$transaction(
        async (tx) => {
          const scope = await this.authorizeScope(
            tx,
            actor,
            meetingId,
            'MANAGE',
            true,
          );

          // P0-2 / P1-2: Enforce immutable actor-scoped Idempotency-Key receipt
          // and allow stopping active capture even if the department was disabled!
          const [receipt] = await tx.$queryRaw<
            {
              meetingId: string;
              payloadHash: string;
              response: CaptureStopResultView;
            }[]
          >`
            SELECT meeting_id AS "meetingId", payload_hash AS "payloadHash", response
            FROM vexa_capture_stop_receipts
            WHERE actor_id = ${actor.id}::uuid AND key_hash = ${keyHash}
          `;
          if (receipt) {
            if (
              receipt.meetingId !== meetingId ||
              receipt.payloadHash !== payloadHash
            )
              throw new ConflictException(
                'Idempotency-Key already used for another capture stop request',
              );
            await this.assertSessionLive(tx, actor);
            return receipt.response;
          }

          const transition = this.lifecycle.evaluate({
            command: 'ADMIN_STOP',
            authorized: true,
            currentLifecycle: scope.meeting.lifecycle,
            currentScheduleVersion: scope.meeting.scheduleVersion,
            reason,
          });
          if (!transition.ok || transition.to !== 'ENDED')
            throw new ConflictException(
              'Capture stop requires an IN_PROGRESS meeting',
            );

          const priorScheduleVersion = scope.meeting.scheduleVersion;
          const nextMeetingVersion = scope.meeting.version + 1;
          const moved = await tx.$executeRaw`
            UPDATE meetings
            SET lifecycle = 'ENDED',
              version = version + 1,
              schedule_version = schedule_version + 1
            WHERE id = ${meetingId}::uuid
              AND version = ${scope.meeting.version}
              AND schedule_version = ${priorScheduleVersion}
              AND lifecycle = 'IN_PROGRESS'
          `;
          if (moved !== 1)
            throw new ConflictException('Meeting version changed');

          const stopResult = await enqueueCaptureStopAndPreservePartial(tx, {
            meetingId,
            scheduleVersion: priorScheduleVersion,
            outboxAggregateVersion: nextMeetingVersion,
            actorId: actor.id,
            reason,
            emitOutbox: true,
          });
          if (!stopResult)
            throw new ConflictException('No active capture session found');

          const response: CaptureStopResultView = Object.freeze({
            meetingId: stopResult.meetingId,
            botSessionId: stopResult.botSessionId,
            stopCommandId: stopResult.stopCommandId,
            state: stopResult.state,
            partialTranscriptPreserved: stopResult.partialTranscriptPreserved,
          });

          await tx.$executeRaw`
            INSERT INTO vexa_capture_stop_receipts(
              actor_id, key_hash, payload_hash, meeting_id, stop_command_id, response
            )
            VALUES(
              ${actor.id}::uuid, ${keyHash}, ${payloadHash}, ${meetingId}::uuid,
              ${stopResult.stopCommandId}::uuid, ${JSON.stringify(response)}::jsonb
            )
          `;

          await this.assertSessionLive(tx, actor);
          return response;
        },
        {
          timeout: 10000,
          maxWait: 5000,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  private async authorizeScope(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    meetingId: string,
    purpose: 'VIEW_METADATA' | 'MANAGE',
    allowDisabledDepartment = false,
  ): Promise<Readonly<{ meeting: MeetingScopeRow; role: SystemRole }>> {
    await this.authority.assertActiveSystemActor(tx, actor, ROLES);
    const user = await tx.user.findUniqueOrThrow({
      where: { id: actor.id },
      select: { role: true, isActive: true },
    });
    const isWrite = purpose === 'MANAGE';
    const [meetingRow] = isWrite
      ? await tx.$queryRaw<Omit<MeetingScopeRow, 'departmentStatus'>[]>`
          SELECT id, kind, department_id AS "departmentId", visibility,
            meeting_admin_id AS "meetingAdminId", lifecycle, version,
            schedule_version AS "scheduleVersion"
          FROM meetings WHERE id = ${meetingId}::uuid FOR UPDATE
        `
      : await tx.$queryRaw<Omit<MeetingScopeRow, 'departmentStatus'>[]>`
          SELECT id, kind, department_id AS "departmentId", visibility,
            meeting_admin_id AS "meetingAdminId", lifecycle, version,
            schedule_version AS "scheduleVersion"
          FROM meetings WHERE id = ${meetingId}::uuid FOR SHARE
        `;
    if (!meetingRow) throw new NotFoundException();

    let departmentStatus: string | null = null;
    if (meetingRow.departmentId !== null) {
      const [dept] = isWrite
        ? await tx.$queryRaw<{ status: string }[]>`
            SELECT status FROM departments
            WHERE id = ${meetingRow.departmentId}::uuid FOR SHARE
          `
        : await tx.$queryRaw<{ status: string }[]>`
            SELECT status FROM departments
            WHERE id = ${meetingRow.departmentId}::uuid
          `;
      if (!dept) throw new NotFoundException();
      departmentStatus = dept.status;
    }
    const meeting: MeetingScopeRow = { ...meetingRow, departmentStatus };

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
    // Ignore stale meeting_access for revoked non-global department members.
    const effectiveAccess =
      meeting.departmentId !== null && !isGlobal && memberships.length === 0
        ? undefined
        : access;

    const isDeptAdmin = memberships.some((m) => m.role === 'ADMIN');
    const decision = this.visibility.evaluate(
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
    // P1-7: For REVOKE and requestStop (allowDisabledDepartment=true), an active
    // department ADMIN without an explicit meeting_access row must still be able
    // to stop active capture or revoke consent even after the department is DISABLED.
    if (
      !decision.allowed &&
      !(allowDisabledDepartment && meeting.kind !== 'GENERAL' && isDeptAdmin)
    )
      throw new NotFoundException();

    if (purpose === 'MANAGE') {
      const isActiveMember =
        meeting.departmentId === null || memberships.length > 0;
      const canManage =
        isGlobal ||
        (meeting.kind !== 'GENERAL' &&
          (isDeptAdmin ||
            (isActiveMember && meeting.meetingAdminId === actor.id)));
      if (!canManage)
        throw new ForbiddenException(
          'Managing meeting capture requires meeting management authority',
        );
    }

    return { meeting, role: user.role };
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

  private mapFailure(error: unknown): unknown {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException ||
      error instanceof ConflictException ||
      error instanceof BadRequestException ||
      error instanceof UnauthorizedException
    )
      return error;
    if (this.isUniqueConflict(error))
      return new ConflictException('Idempotency key conflict');
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'].includes(
        error.code,
      )
    )
      return new ServiceUnavailableException(
        'Capture lifecycle service is unavailable',
      );
    return error;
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
}
