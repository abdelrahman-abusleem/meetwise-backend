import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import { createHash, randomUUID } from 'node:crypto';
import {
  SpeakerIdentityPolicy,
  type MeetingParticipantFacts,
  type SpeakerCorrectionCommand,
  type SpeakerIdentityStatus,
  type SpeakerResolutionMethod,
  type SpeakerTrust,
} from '../../../../../libs/meetings/src/domain/speaker-identity.policy';
import { PostgresSpeakerIdentityRepository } from '../../../../../libs/meetings/src/infrastructure/speaker/postgres-speaker-identity.repository';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const IF_MATCH = /^"(0|[1-9]\d{0,9})"$/;
const PARTICIPANT_FIELDS = new Set([
  'internal',
  'userId',
  'displayName',
  'email',
  'providerParticipantId',
]);
const CORRECTION_FIELDS = new Set(['action', 'participantId', 'reason']);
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

export interface MeetingParticipantView {
  readonly id: string;
  readonly meetingId: string;
  readonly internal: boolean;
  readonly userId: string | null;
  readonly displayName: string;
  readonly email: string | null;
  readonly providerParticipantId: string | null;
  readonly speakerTrust: SpeakerTrust;
  readonly createdAt: string;
}

export interface SpeakerIdentityMappingView {
  readonly id: string;
  readonly meetingId: string;
  readonly speakerExternalId: string;
  readonly speakerLabel: string | null;
  readonly participantId: string | null;
  readonly participantDisplayName: string | null;
  readonly speakerTrust: SpeakerTrust | null;
  readonly userId: string | null;
  readonly identityStatus: SpeakerIdentityStatus;
  readonly resolutionMethod: SpeakerResolutionMethod;
  readonly confidence: number;
  readonly evidence: Record<string, unknown>;
  readonly verifiedById: string | null;
  readonly verifiedAt: string | null;
  readonly version: number;
}

interface MeetingScopeRow {
  id: string;
  kind: string;
  departmentId: string | null;
  visibility: string;
  meetingAdminId: string;
  lifecycle: string;
  departmentActive: boolean;
}

interface SpeakerMappingRow {
  id: string;
  meetingId: string;
  speakerExternalId: string;
  speakerLabel: string | null;
  participantId: string | null;
  participantDisplayName: string | null;
  speakerTrust: SpeakerTrust | null;
  userId: string | null;
  identityStatus: SpeakerIdentityStatus;
  resolutionMethod: SpeakerResolutionMethod;
  confidence: number;
  evidence: Record<string, unknown> | null;
  verifiedById: string | null;
  verifiedAt: Date | null;
  version: number;
}

@Injectable()
export class SpeakerIdentityService {
  private readonly policy = new SpeakerIdentityPolicy();
  private readonly repo = new PostgresSpeakerIdentityRepository();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async listParticipants(
    actor: AuthenticatedUser,
    meetingId: string,
  ): Promise<Readonly<{ items: readonly MeetingParticipantView[] }>> {
    if (!UUID.test(meetingId)) throw new BadRequestException();
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authorizeScope(tx, actor, meetingId, 'VIEW_METADATA');
          const rows = await tx.$queryRaw<
            {
              id: string;
              meetingId: string;
              internal: boolean;
              userId: string | null;
              displayName: string;
              email: string | null;
              providerParticipantId: string | null;
              speakerTrust: SpeakerTrust;
              createdAt: Date;
            }[]
          >`
            SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
              display_name AS "displayName", email, provider_participant_id AS "providerParticipantId",
              speaker_trust AS "speakerTrust", created_at AS "createdAt"
            FROM meeting_participants
            WHERE meeting_id = ${meetingId}::uuid
            ORDER BY created_at, id
          `;
          await this.assertSessionLive(tx, actor);
          return {
            items: rows.map((row) => ({
              id: row.id,
              meetingId: row.meetingId,
              internal: row.internal,
              userId: row.userId,
              displayName: row.displayName,
              email: row.email,
              providerParticipantId: row.providerParticipantId,
              speakerTrust: row.speakerTrust,
              createdAt: row.createdAt.toISOString(),
            })),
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

  async addParticipant(
    actor: AuthenticatedUser,
    meetingId: string,
    body: unknown,
  ): Promise<MeetingParticipantView> {
    if (!UUID.test(meetingId)) throw new BadRequestException();
    const input = this.parseParticipantBody(body);
    try {
      return await this.db.$transaction(
        async (tx) => {
          const scope = await this.authorizeScope(
            tx,
            actor,
            meetingId,
            'MANAGE',
            input.internal && input.userId ? [input.userId] : [],
          );
          if (!scope.meeting.departmentActive)
            throw new ConflictException('Department is not active');
          if (scope.meeting.lifecycle === 'CANCELLED')
            throw new ConflictException('Meeting is cancelled');
          let displayName = input.displayName;
          let email = input.email;
          if (input.internal && input.userId) {
            const [target] = await tx.$queryRaw<
              { id: string; name: string; email: string; isActive: boolean }[]
            >`
              SELECT id, name, email, is_active AS "isActive"
              FROM users WHERE id = ${input.userId}::uuid
            `;
            if (!target || !target.isActive)
              throw new NotFoundException('Participant user not found');
            if (!displayName) displayName = target.name.trim();
            if (!email) email = target.email.trim().toLowerCase();
          }
          if (!displayName)
            throw new BadRequestException('displayName is required');
          const id = randomUUID();
          const speakerTrust: SpeakerTrust = input.internal
            ? 'INTERNAL'
            : 'EXTERNAL';
          const [inserted] = await tx.$queryRaw<{ createdAt: Date }[]>`
            INSERT INTO meeting_participants(
              id, meeting_id, user_id, internal, display_name, email,
              provider_participant_id, speaker_trust, created_by_id
            )
            VALUES(
              ${id}::uuid, ${meetingId}::uuid, ${input.userId}::uuid,
              ${input.internal}, ${displayName}, ${email},
              ${input.providerParticipantId}, ${speakerTrust}, ${actor.id}::uuid
            )
            RETURNING created_at AS "createdAt"
          `;
          await this.repo.refreshAutomaticMappings(tx, meetingId);
          await this.assertSessionLive(tx, actor);
          return {
            id,
            meetingId,
            internal: input.internal,
            userId: input.userId,
            displayName,
            email,
            providerParticipantId: input.providerParticipantId,
            speakerTrust,
            createdAt: (inserted?.createdAt ?? new Date()).toISOString(),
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

  async listSpeakers(
    actor: AuthenticatedUser,
    meetingId: string,
  ): Promise<Readonly<{ items: readonly SpeakerIdentityMappingView[] }>> {
    if (!UUID.test(meetingId)) throw new BadRequestException();
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authorizeScope(tx, actor, meetingId, 'READ_TRANSCRIPT');
          const rows = await tx.$queryRaw<SpeakerMappingRow[]>`
            SELECT m.id, m.meeting_id AS "meetingId",
              m.speaker_external_id AS "speakerExternalId",
              m.speaker_label AS "speakerLabel",
              m.participant_id AS "participantId",
              p.display_name AS "participantDisplayName",
              p.speaker_trust AS "speakerTrust",
              m.user_id AS "userId",
              m.identity_status AS "identityStatus",
              m.resolution_method AS "resolutionMethod",
              m.confidence,
              m.evidence,
              m.verified_by_id AS "verifiedById",
              m.verified_at AS "verifiedAt",
              m.version
            FROM speaker_identity_mappings m
            LEFT JOIN meeting_participants p ON p.id = m.participant_id
            WHERE m.meeting_id = ${meetingId}::uuid
            ORDER BY m.created_at, m.id
          `;
          await this.assertSessionLive(tx, actor);
          return { items: rows.map((row) => this.mappingView(row)) };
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

  async correctSpeaker(
    actor: AuthenticatedUser,
    meetingId: string,
    mappingId: string,
    body: unknown,
    idempotencyKey: unknown,
    ifMatch: unknown,
  ): Promise<SpeakerIdentityMappingView> {
    if (!UUID.test(meetingId) || !UUID.test(mappingId))
      throw new BadRequestException();
    if (
      typeof idempotencyKey !== 'string' ||
      !IDEMPOTENCY_KEY.test(idempotencyKey) ||
      typeof ifMatch !== 'string' ||
      !IF_MATCH.test(ifMatch)
    )
      throw new BadRequestException(
        'Valid Idempotency-Key and quoted If-Match are required',
      );
    const expectedVersion = Number(ifMatch.slice(1, -1));
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion > 2147483647)
      throw new BadRequestException('Invalid speaker mapping version');
    const command = this.parseCorrectionBody(body);
    const keyHash = digest(idempotencyKey);
    const payloadHash = digest([
      'speaker-correction-v1',
      meetingId,
      mappingId,
      expectedVersion,
      command.action,
      command.action === 'VERIFY_PARTICIPANT' ? command.participantId : null,
      command.reason ?? null,
    ]);

    try {
      return await this.db.$transaction(
        async (tx) => {
          const scope = await this.authorizeScope(
            tx,
            actor,
            meetingId,
            'CORRECT_SPEAKER',
          );
          if (!scope.meeting.departmentActive)
            throw new ConflictException('Department is not active');
          const [locked] = await tx.$queryRaw<SpeakerMappingRow[]>`
            SELECT m.id, m.meeting_id AS "meetingId",
              m.speaker_external_id AS "speakerExternalId",
              m.speaker_label AS "speakerLabel",
              m.participant_id AS "participantId",
              p.display_name AS "participantDisplayName",
              p.speaker_trust AS "speakerTrust",
              m.user_id AS "userId",
              m.identity_status AS "identityStatus",
              m.resolution_method AS "resolutionMethod",
              m.confidence,
              m.evidence,
              m.verified_by_id AS "verifiedById",
              m.verified_at AS "verifiedAt",
              m.version
            FROM speaker_identity_mappings m
            LEFT JOIN meeting_participants p ON p.id = m.participant_id
            WHERE m.id = ${mappingId}::uuid AND m.meeting_id = ${meetingId}::uuid
            FOR UPDATE OF m
          `;
          if (!locked) throw new NotFoundException();

          const [receipt] = await tx.$queryRaw<
            { payloadHash: string; nextState: Record<string, unknown> }[]
          >`
            SELECT payload_hash AS "payloadHash", next_state AS "nextState"
            FROM speaker_identity_correction_audit
            WHERE mapping_id = ${mappingId}::uuid
              AND actor_id = ${actor.id}::uuid
              AND key_hash = ${keyHash}
          `;
          if (receipt) {
            if (receipt.payloadHash !== payloadHash)
              throw new ConflictException(
                'Idempotency-Key already used for another speaker correction',
              );
            await this.assertSessionLive(tx, actor);
            return this.mappingView(locked);
          }

          if (locked.version !== expectedVersion)
            throw new PreconditionFailedException(
              'Stale speaker mapping version',
            );

          let participant: MeetingParticipantFacts | null = null;
          if (command.action === 'VERIFY_PARTICIPANT') {
            const [row] = await tx.$queryRaw<MeetingParticipantFacts[]>`
              SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
                display_name AS "displayName", email,
                provider_participant_id AS "providerParticipantId",
                speaker_trust AS "speakerTrust"
              FROM meeting_participants
              WHERE id = ${command.participantId}::uuid
                AND meeting_id = ${meetingId}::uuid
              FOR SHARE
            `;
            participant = row ?? null;
          }

          const decision = this.policy.evaluateCorrection(
            meetingId,
            command,
            participant,
          );
          if (!decision.ok) {
            if (decision.reason === 'PARTICIPANT_NOT_FOUND')
              throw new NotFoundException('Participant not found');
            throw new BadRequestException('Invalid speaker correction');
          }

          const nextVersion = locked.version + 1;
          const verifiedById =
            decision.resolutionMethod === 'HUMAN_VERIFIED' ? actor.id : null;
          const verifiedAt =
            decision.resolutionMethod === 'HUMAN_VERIFIED' ? new Date() : null;
          const priorEvidence =
            locked.evidence && typeof locked.evidence === 'object'
              ? locked.evidence
              : {};
          const nextEvidence = {
            ...priorEvidence,
            matchedBy:
              decision.resolutionMethod === 'HUMAN_VERIFIED'
                ? 'HUMAN_VERIFIED'
                : 'NONE',
          };

          const updated = await tx.$executeRaw`
            UPDATE speaker_identity_mappings
            SET participant_id = ${decision.participantId}::uuid,
              user_id = ${decision.userId}::uuid,
              identity_status = ${decision.identityStatus},
              resolution_method = ${decision.resolutionMethod},
              confidence = ${decision.confidence},
              evidence = ${JSON.stringify(nextEvidence)}::jsonb,
              verified_by_id = ${verifiedById}::uuid,
              verified_at = ${verifiedAt},
              version = ${nextVersion},
              updated_at = CURRENT_TIMESTAMP
            WHERE id = ${mappingId}::uuid
              AND meeting_id = ${meetingId}::uuid
              AND version = ${expectedVersion}
          `;
          if (updated !== 1)
            throw new ConflictException('Speaker mapping version changed');

          const previousState = {
            participantId: locked.participantId,
            userId: locked.userId,
            identityStatus: locked.identityStatus,
            resolutionMethod: locked.resolutionMethod,
            confidence: locked.confidence,
            version: locked.version,
          };
          const nextState = {
            participantId: decision.participantId,
            userId: decision.userId,
            identityStatus: decision.identityStatus,
            resolutionMethod: decision.resolutionMethod,
            confidence: decision.confidence,
            version: nextVersion,
          };
          await tx.$executeRaw`
            INSERT INTO speaker_identity_correction_audit(
              id, mapping_id, meeting_id, actor_id, key_hash, payload_hash,
              version_before, version_after, previous_state, next_state, reason
            )
            VALUES(
              ${randomUUID()}::uuid, ${mappingId}::uuid, ${meetingId}::uuid,
              ${actor.id}::uuid, ${keyHash}, ${payloadHash},
              ${locked.version}, ${nextVersion},
              ${JSON.stringify(previousState)}::jsonb,
              ${JSON.stringify(nextState)}::jsonb,
              ${command.reason ?? null}
            )
          `;
          await this.assertSessionLive(tx, actor);

          return this.mappingView({
            ...locked,
            participantId: decision.participantId,
            participantDisplayName: participant?.displayName ?? null,
            speakerTrust: participant?.speakerTrust ?? null,
            userId: decision.userId,
            identityStatus: decision.identityStatus,
            resolutionMethod: decision.resolutionMethod,
            confidence: decision.confidence,
            evidence: nextEvidence,
            verifiedById,
            verifiedAt,
            version: nextVersion,
          });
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
    purpose: 'VIEW_METADATA' | 'MANAGE' | 'READ_TRANSCRIPT' | 'CORRECT_SPEAKER',
    extraUserIds: readonly string[] = [],
  ): Promise<Readonly<{ meeting: MeetingScopeRow; role: SystemRole }>> {
    await this.authority.assertActiveSystemActor(
      tx,
      actor,
      ROLES,
      extraUserIds,
    );
    const user = await tx.user.findUniqueOrThrow({
      where: { id: actor.id },
      select: { role: true },
    });
    const [meeting] = await tx.$queryRaw<MeetingScopeRow[]>`
      SELECT m.id, m.kind, m.department_id AS "departmentId", m.visibility,
        m.meeting_admin_id AS "meetingAdminId", m.lifecycle,
        COALESCE(d.status = 'ACTIVE', true) AS "departmentActive"
      FROM meetings m
      LEFT JOIN departments d ON d.id = m.department_id
      WHERE m.id = ${meetingId}::uuid
      FOR UPDATE OF m
    `;
    if (!meeting) throw new NotFoundException();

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
    const isDeptAdmin = memberships.some((m) => m.role === 'ADMIN');
    const isActiveMember =
      meeting.departmentId === null || memberships.length > 0;
    const visible =
      isGlobal ||
      meeting.visibility === 'COMPANY' ||
      (isActiveMember &&
        (meeting.visibility === 'DEPARTMENT' ||
          Boolean(access) ||
          isDeptAdmin));
    if (!visible) throw new NotFoundException();

    if (purpose === 'VIEW_METADATA') {
      return { meeting, role: user.role };
    }
    if (purpose === 'MANAGE') {
      const canManage =
        isGlobal ||
        (meeting.kind !== 'GENERAL' &&
          (isDeptAdmin ||
            (isActiveMember &&
              (meeting.meetingAdminId === actor.id ||
                access?.role === 'MEETING_ADMIN'))));
      if (!canManage)
        throw new ForbiddenException(
          'Managing meeting participants requires meeting management authority',
        );
      return { meeting, role: user.role };
    }

    // MW-025: Reading or correcting transcript speaker mappings requires explicit
    // current can_read_transcript=true plus active department membership (when scoped).
    // Administrative status alone NEVER grants private transcript/speaker access.
    const hasTranscriptGrant =
      Boolean(access?.canReadTranscript) &&
      (meeting.departmentId === null || isActiveMember);
    if (!hasTranscriptGrant) throw new NotFoundException();

    if (purpose === 'CORRECT_SPEAKER') {
      const canCorrect =
        access?.role === 'REVIEWER' ||
        access?.role === 'APPROVER' ||
        access?.role === 'MEETING_ADMIN' ||
        meeting.meetingAdminId === actor.id ||
        isGlobal ||
        (meeting.kind !== 'GENERAL' && isDeptAdmin);
      if (!canCorrect)
        throw new ForbiddenException(
          'Correcting speaker identity requires reviewer, approver, or manager authority with transcript access',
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

  private parseParticipantBody(body: unknown): {
    internal: boolean;
    userId: string | null;
    displayName: string;
    email: string | null;
    providerParticipantId: string | null;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid participant payload');
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some((k) => !PARTICIPANT_FIELDS.has(k)))
      throw new BadRequestException('Unexpected participant field');
    if (typeof record.internal !== 'boolean')
      throw new BadRequestException('internal boolean is required');
    const internal = record.internal;
    let userId: string | null = null;
    if (internal) {
      if (typeof record.userId !== 'string' || !UUID.test(record.userId))
        throw new BadRequestException(
          'Internal participant requires a valid userId',
        );
      userId = record.userId;
    } else if (record.userId !== undefined && record.userId !== null) {
      throw new BadRequestException(
        'External participant must not specify userId',
      );
    }
    let displayName = '';
    if (record.displayName !== undefined) {
      if (
        typeof record.displayName !== 'string' ||
        record.displayName.trim() === '' ||
        record.displayName.trim().length > 200 ||
        hasControlChar(record.displayName)
      )
        throw new BadRequestException('Invalid displayName');
      displayName = record.displayName.trim();
    } else if (!internal) {
      throw new BadRequestException(
        'External participant requires displayName',
      );
    }
    let email: string | null = null;
    if (record.email !== undefined && record.email !== null) {
      if (
        typeof record.email !== 'string' ||
        record.email.trim() === '' ||
        record.email.trim().length > 320 ||
        hasControlChar(record.email) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email.trim())
      )
        throw new BadRequestException('Invalid participant email');
      email = record.email.trim().toLowerCase();
    }
    let providerParticipantId: string | null = null;
    if (
      record.providerParticipantId !== undefined &&
      record.providerParticipantId !== null
    ) {
      if (
        typeof record.providerParticipantId !== 'string' ||
        record.providerParticipantId.trim() === '' ||
        record.providerParticipantId.trim().length > 256 ||
        hasControlChar(record.providerParticipantId)
      )
        throw new BadRequestException('Invalid providerParticipantId');
      providerParticipantId = record.providerParticipantId.trim();
    }
    return { internal, userId, displayName, email, providerParticipantId };
  }

  private parseCorrectionBody(body: unknown): SpeakerCorrectionCommand {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid speaker correction payload');
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some((k) => !CORRECTION_FIELDS.has(k)))
      throw new BadRequestException('Unexpected speaker correction field');
    let reason: string | null = null;
    if (record.reason !== undefined && record.reason !== null) {
      if (
        typeof record.reason !== 'string' ||
        record.reason.trim() === '' ||
        record.reason.trim().length > 256 ||
        hasControlChar(record.reason)
      )
        throw new BadRequestException('Invalid correction reason');
      reason = record.reason.trim();
    }
    if (record.action === 'MARK_UNRESOLVED') {
      if (record.participantId !== undefined && record.participantId !== null)
        throw new BadRequestException(
          'MARK_UNRESOLVED must not supply participantId',
        );
      return { action: 'MARK_UNRESOLVED', reason };
    }
    if (record.action === 'VERIFY_PARTICIPANT') {
      if (
        typeof record.participantId !== 'string' ||
        !UUID.test(record.participantId)
      )
        throw new BadRequestException(
          'VERIFY_PARTICIPANT requires a valid participantId',
        );
      return {
        action: 'VERIFY_PARTICIPANT',
        participantId: record.participantId,
        reason,
      };
    }
    throw new BadRequestException('Unsupported speaker correction action');
  }

  private mappingView(row: SpeakerMappingRow): SpeakerIdentityMappingView {
    return {
      id: row.id,
      meetingId: row.meetingId,
      speakerExternalId: row.speakerExternalId,
      speakerLabel: row.speakerLabel,
      participantId: row.participantId,
      participantDisplayName: row.participantDisplayName,
      speakerTrust: row.speakerTrust,
      userId: row.userId,
      identityStatus: row.identityStatus,
      resolutionMethod: row.resolutionMethod,
      confidence: row.confidence,
      evidence:
        row.evidence && typeof row.evidence === 'object' ? row.evidence : {},
      verifiedById: row.verifiedById,
      verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
      version: row.version,
    };
  }

  private mapFailure(error: unknown): unknown {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException ||
      error instanceof ConflictException ||
      error instanceof BadRequestException ||
      error instanceof PreconditionFailedException ||
      error instanceof UnauthorizedException
    )
      return error;
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2010' &&
      error.meta?.code === '23505'
    )
      return new ConflictException('Participant identity already registered');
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
