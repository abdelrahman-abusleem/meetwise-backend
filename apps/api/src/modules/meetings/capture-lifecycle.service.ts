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
import { MeetingVisibilityPolicy } from '../../../../../libs/meetings/src/domain/meeting-visibility.policy';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const CONSENT_FIELDS = new Set([
  'action',
  'policyVersion',
  'jurisdiction',
  'disclosureMode',
  'reason',
]);
const STOP_FIELDS = new Set(['reason']);
const DISCLOSURE_MODES = new Set([
  'INVITE_AND_IN_MEETING_NOTICE',
  'EXPLICIT_HOST_AND_PARTICIPANT_NOTICE',
]);
const ROLES = [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER];

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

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
  readonly state: string;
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
  departmentActive: boolean;
}

@Injectable()
export class CaptureLifecycleService {
  private readonly visibility = new MeetingVisibilityPolicy();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async getStatus(
    actor: AuthenticatedUser,
    meetingIdRaw: string,
  ): Promise<CaptureStatusView> {
    const meetingId = this.normalizeUuid(meetingIdRaw);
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
    const meetingId = this.normalizeUuid(meetingIdRaw);
    if (
      typeof idempotencyKeyRaw !== 'string' ||
      !IDEMPOTENCY_KEY.test(idempotencyKeyRaw)
    )
      throw new BadRequestException('Valid Idempotency-Key is required');
    const parsed = this.parseConsentBody(body);
    const keyHash = digest(idempotencyKeyRaw);
    const payloadHash = digest([
      'meeting-capture-consent-v1',
      meetingId,
      parsed.action,
      parsed.policyVersion,
      parsed.jurisdiction,
      parsed.disclosureMode,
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
          );
          if (!scope.meeting.departmentActive)
            throw new ConflictException('Department is not active');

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

          let consentView: CaptureConsentView;
          if (parsed.action === 'GRANT') {
            if (scope.meeting.lifecycle !== 'SCHEDULED')
              throw new ConflictException(
                'Capture consent can only be granted while meeting is SCHEDULED',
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
                scheduleVersion: scope.meeting.scheduleVersion,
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
                  ${scope.meeting.scheduleVersion}::integer,
                  ${parsed.policyVersion}, ${parsed.jurisdiction},
                  ${parsed.disclosureMode}, 'GRANTED', 0, ${actor.id}::uuid
                )
                RETURNING attested_at AS "attestedAt"
              `;
              consentView = {
                id,
                meetingId,
                scheduleVersion: scope.meeting.scheduleVersion,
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
            // If capture is already in progress, preserve partial transcript
            // and enqueue durable capture stop command immediately.
            if (scope.meeting.lifecycle === 'IN_PROGRESS') {
              await this.preservePartialAndEnqueueStop(
                tx,
                meetingId,
                scope.meeting.version,
                actor.id,
                parsed.reason ?? 'Capture consent revoked',
              );
            }
            consentView = {
              id: existing.id,
              meetingId,
              scheduleVersion: scope.meeting.scheduleVersion,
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
              ${scope.meeting.scheduleVersion}::integer, ${parsed.action},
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
    const meetingId = this.normalizeUuid(meetingIdRaw);
    if (
      typeof idempotencyKeyRaw !== 'string' ||
      !IDEMPOTENCY_KEY.test(idempotencyKeyRaw)
    )
      throw new BadRequestException('Valid Idempotency-Key is required');
    const reason = this.parseStopReason(body);

    try {
      return await this.db.$transaction(
        async (tx) => {
          const scope = await this.authorizeScope(
            tx,
            actor,
            meetingId,
            'MANAGE',
          );
          if (!scope.meeting.departmentActive)
            throw new ConflictException('Department is not active');
          if (scope.meeting.lifecycle !== 'IN_PROGRESS')
            throw new ConflictException(
              'Capture stop requires an IN_PROGRESS meeting',
            );

          const stopResult = await this.preservePartialAndEnqueueStop(
            tx,
            meetingId,
            scope.meeting.version,
            actor.id,
            reason,
          );
          if (!stopResult)
            throw new ConflictException('No active capture session found');
          await this.assertSessionLive(tx, actor);
          return stopResult;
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

  private async preservePartialAndEnqueueStop(
    tx: Prisma.TransactionClient,
    meetingId: string,
    meetingVersion: number,
    actorId: string,
    reason: string,
  ): Promise<CaptureStopResultView | null> {
    const partialUpdated = await tx.$executeRaw`
      UPDATE transcripts
      SET state = 'PARTIAL', is_partial = true
      WHERE meeting_id = ${meetingId}::uuid AND state = 'RECEIVING'
    `;
    const [dispatch] = await tx.$queryRaw<
      {
        botSessionId: string;
        connectionId: string;
        nativeMeetingId: string;
        providerMeetingId: bigint | null;
      }[]
    >`
      SELECT bot_session_id AS "botSessionId", connection_id AS "connectionId",
        native_meeting_id AS "nativeMeetingId",
        provider_meeting_id AS "providerMeetingId"
      FROM vexa_capture_dispatches
      WHERE meeting_id = ${meetingId}::uuid
      ORDER BY claimed_at DESC, bot_session_id DESC
      LIMIT 1
      FOR SHARE
    `;
    if (!dispatch) return null;

    const [existing] = await tx.$queryRaw<{ id: string; state: string }[]>`
      SELECT id, state FROM vexa_capture_stop_commands
      WHERE bot_session_id = ${dispatch.botSessionId}::uuid
      FOR UPDATE
    `;
    if (existing) {
      return {
        meetingId,
        botSessionId: dispatch.botSessionId,
        stopCommandId: existing.id,
        state: existing.state,
        partialTranscriptPreserved: partialUpdated > 0,
      };
    }

    const stopCommandId = randomUUID();
    await tx.$executeRaw`
      INSERT INTO vexa_capture_stop_commands(
        id, bot_session_id, meeting_id, connection_id, native_meeting_id,
        provider_meeting_id, requested_by_id, reason, state
      )
      VALUES(
        ${stopCommandId}::uuid, ${dispatch.botSessionId}::uuid,
        ${meetingId}::uuid, ${dispatch.connectionId}::uuid,
        ${dispatch.nativeMeetingId}, ${dispatch.providerMeetingId}::bigint,
        ${actorId}::uuid, ${reason}, 'REQUESTED'
      )
    `;
    await tx.$executeRaw`
      INSERT INTO outbox_events(id, type, aggregate_type, aggregate_id, aggregate_version, event_version, payload)
      VALUES(
        ${randomUUID()}::uuid,
        'capture.stop_requested.v1',
        'Meeting',
        ${meetingId}::uuid,
        ${meetingVersion},
        1,
        ${JSON.stringify({
          meetingId,
          botSessionId: dispatch.botSessionId,
          stopCommandId,
        })}::jsonb
      )
    `;
    return {
      meetingId,
      botSessionId: dispatch.botSessionId,
      stopCommandId,
      state: 'REQUESTED',
      partialTranscriptPreserved: partialUpdated > 0,
    };
  }

  private async authorizeScope(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    meetingId: string,
    purpose: 'VIEW_METADATA' | 'MANAGE',
  ): Promise<Readonly<{ meeting: MeetingScopeRow; role: SystemRole }>> {
    await this.authority.assertActiveSystemActor(tx, actor, ROLES);
    const user = await tx.user.findUniqueOrThrow({
      where: { id: actor.id },
      select: { role: true, isActive: true },
    });
    const isWrite = purpose === 'MANAGE';
    const [meetingRow] = isWrite
      ? await tx.$queryRaw<Omit<MeetingScopeRow, 'departmentActive'>[]>`
          SELECT id, kind, department_id AS "departmentId", visibility,
            meeting_admin_id AS "meetingAdminId", lifecycle, version,
            schedule_version AS "scheduleVersion"
          FROM meetings WHERE id = ${meetingId}::uuid FOR UPDATE
        `
      : await tx.$queryRaw<Omit<MeetingScopeRow, 'departmentActive'>[]>`
          SELECT id, kind, department_id AS "departmentId", visibility,
            meeting_admin_id AS "meetingAdminId", lifecycle, version,
            schedule_version AS "scheduleVersion"
          FROM meetings WHERE id = ${meetingId}::uuid FOR SHARE
        `;
    if (!meetingRow) throw new NotFoundException();

    let departmentActive = true;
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
      departmentActive = dept?.status === 'ACTIVE';
    }
    const meeting: MeetingScopeRow = { ...meetingRow, departmentActive };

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

    const decision = this.visibility.evaluate(
      {
        systemRole: user.role,
        isActive: user.isActive,
        departmentMemberships:
          meeting.departmentId === null
            ? []
            : memberships.map((m) => ({
                departmentId: meeting.departmentId as string,
                role: m.role,
                status: 'ACTIVE',
              })),
        meetingAccess: access
          ? [
              {
                meetingId,
                role: access.role,
                canReadTranscript: access.canReadTranscript,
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
    if (!decision.allowed) throw new NotFoundException();

    if (purpose === 'MANAGE') {
      const isGlobal =
        user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;
      const isDeptAdmin = memberships.some((m) => m.role === 'ADMIN');
      const isActiveMember =
        meeting.departmentId === null || memberships.length > 0;
      const canManage =
        isGlobal ||
        (meeting.kind !== 'GENERAL' &&
          (isDeptAdmin ||
            (isActiveMember &&
              (meeting.meetingAdminId === actor.id ||
                access?.role === 'MEETING_ADMIN'))));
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

  private normalizeUuid(value: unknown): string {
    if (typeof value !== 'string')
      throw new BadRequestException('Invalid UUID');
    const normalized = value.trim().toLowerCase();
    if (!UUID.test(normalized)) throw new BadRequestException('Invalid UUID');
    return normalized;
  }

  private parseConsentBody(body: unknown): Readonly<{
    action: 'GRANT' | 'REVOKE';
    policyVersion: string;
    jurisdiction: string;
    disclosureMode: string;
    reason: string | null;
  }> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid capture consent payload');
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some((k) => !CONSENT_FIELDS.has(k)))
      throw new BadRequestException('Unexpected capture consent field');
    if (record.action !== 'GRANT' && record.action !== 'REVOKE')
      throw new BadRequestException('Invalid consent action');
    let reason: string | null = null;
    if (record.reason !== undefined && record.reason !== null) {
      if (
        typeof record.reason !== 'string' ||
        record.reason.trim() === '' ||
        record.reason.trim().length > 500 ||
        hasControlChar(record.reason)
      )
        throw new BadRequestException('Invalid consent reason');
      reason = record.reason.trim();
    }
    if (record.action === 'REVOKE') {
      if (!reason)
        throw new BadRequestException(
          'Revoking capture consent requires reason',
        );
      return Object.freeze({
        action: 'REVOKE' as const,
        policyVersion: '',
        jurisdiction: '',
        disclosureMode: '',
        reason,
      });
    }
    if (
      typeof record.policyVersion !== 'string' ||
      record.policyVersion.trim() === '' ||
      record.policyVersion.trim().length > 64 ||
      hasControlChar(record.policyVersion) ||
      typeof record.jurisdiction !== 'string' ||
      record.jurisdiction.trim() === '' ||
      record.jurisdiction.trim().length > 64 ||
      hasControlChar(record.jurisdiction) ||
      typeof record.disclosureMode !== 'string' ||
      !DISCLOSURE_MODES.has(record.disclosureMode)
    )
      throw new BadRequestException(
        'GRANT requires valid policyVersion, jurisdiction, and disclosureMode',
      );
    return Object.freeze({
      action: 'GRANT' as const,
      policyVersion: record.policyVersion.trim(),
      jurisdiction: record.jurisdiction.trim(),
      disclosureMode: record.disclosureMode,
      reason,
    });
  }

  private parseStopReason(body: unknown): string {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid capture stop payload');
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some((k) => !STOP_FIELDS.has(k)))
      throw new BadRequestException('Unexpected capture stop field');
    if (
      typeof record.reason !== 'string' ||
      record.reason.trim() === '' ||
      record.reason.trim().length > 1000 ||
      hasControlChar(record.reason)
    )
      throw new BadRequestException('Valid stop reason is required');
    return record.reason.trim();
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
}
