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
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import { createHash, randomUUID } from 'node:crypto';
import { MeetingVisibilityPolicy } from '../../../../../libs/meetings/src/domain/meeting-visibility.policy';
import {
  SpeakerIdentityPolicy,
  type MeetingParticipantFacts,
  type SpeakerIdentityStatus,
  type SpeakerResolutionMethod,
  type SpeakerTrust,
} from '../../../../../libs/meetings/src/domain/speaker-identity.policy';
import {
  PostgresSpeakerIdentityRepository,
  type MeetingParticipantRecord,
  type SpeakerMappingRecord,
} from '../../../../../libs/meetings/src/infrastructure/speaker/postgres-speaker-identity.repository';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';
import {
  encodeSpeakerCursor,
  isUniqueViolation,
  normalizeUuid,
  parseCorrectionBody,
  parseIfMatchVersion,
  parseListQuery,
  parseOptionalIdempotencyKey,
  parseParticipantBody,
  parseRequiredIdempotencyKey,
} from './speaker-identity.parser';

const ROLES = [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER];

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

export interface MeetingParticipantPage {
  readonly items: readonly MeetingParticipantView[];
  readonly nextCursor: string | null;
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

export interface SpeakerIdentityMappingPage {
  readonly items: readonly SpeakerIdentityMappingView[];
  readonly nextCursor: string | null;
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

@Injectable()
export class SpeakerIdentityService {
  private readonly policy = new SpeakerIdentityPolicy();
  private readonly visibility = new MeetingVisibilityPolicy();
  private readonly repo = new PostgresSpeakerIdentityRepository();

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async listParticipants(
    actor: AuthenticatedUser,
    meetingId: string,
    limitRaw?: unknown,
    cursorRaw?: unknown,
  ): Promise<MeetingParticipantPage> {
    const normalizedMeetingId = normalizeUuid(meetingId, 'Invalid meetingId');
    const query = parseListQuery(limitRaw, cursorRaw);
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authorizeScope(
            tx,
            actor,
            normalizedMeetingId,
            'VIEW_METADATA',
          );
          const rows = await this.repo.listParticipantsPage(
            tx,
            normalizedMeetingId,
            query.limit,
            query.cursor,
          );
          await this.assertSessionLive(tx, actor);
          const hasMore = rows.length > query.limit;
          const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          return {
            items: pageRows.map((row) => this.participantView(row)),
            nextCursor:
              hasMore && last
                ? encodeSpeakerCursor(last.createdAt, last.id)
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
      throw this.mapFailure(error, 'READ');
    }
  }

  async addParticipant(
    actor: AuthenticatedUser,
    meetingId: string,
    body: unknown,
    idempotencyKeyRaw?: unknown,
  ): Promise<MeetingParticipantView> {
    const normalizedMeetingId = normalizeUuid(meetingId, 'Invalid meetingId');
    const input = parseParticipantBody(body);
    const idempotencyKey = parseOptionalIdempotencyKey(idempotencyKeyRaw);
    const keyHash = idempotencyKey ? digest(idempotencyKey) : null;
    const payloadHash = idempotencyKey
      ? digest([
          'meeting-participant-v1',
          normalizedMeetingId,
          input.internal,
          input.userId,
          input.displayName,
          input.email,
          input.providerParticipantId,
        ])
      : null;

    try {
      return await this.db.$transaction(
        async (tx) => {
          const preObservedUserIds = await this.repo.findParticipantUserIds(
            tx,
            normalizedMeetingId,
          );
          const extraUserIds =
            input.internal && input.userId
              ? [...preObservedUserIds, input.userId]
              : preObservedUserIds;
          const scope = await this.authorizeScope(
            tx,
            actor,
            normalizedMeetingId,
            'MANAGE',
            extraUserIds,
          );
          if (!scope.meeting.departmentActive)
            throw new ConflictException('Department is not active');
          if (scope.meeting.lifecycle === 'CANCELLED')
            throw new ConflictException('Meeting is cancelled');

          if (keyHash && payloadHash) {
            const receipt = await this.repo.findParticipantRequestByActorKey(
              tx,
              actor.id,
              keyHash,
            );
            if (receipt) {
              if (
                receipt.meetingId !== normalizedMeetingId ||
                receipt.payloadHash !== payloadHash
              )
                throw new ConflictException(
                  'Idempotency-Key already used for another participant request',
                );
              await this.assertSessionLive(tx, actor);
              return receipt.response as unknown as MeetingParticipantView;
            }
          }

          let displayName = input.displayName;
          let email = input.email;
          if (input.internal && input.userId) {
            const resolved = await this.resolveEligibleInternalUser(
              tx,
              scope,
              normalizedMeetingId,
              input.userId,
              input.email,
            );
            if (!displayName) displayName = resolved.name;
            email = resolved.email;
          }
          if (!displayName)
            throw new BadRequestException('displayName is required');

          const id = randomUUID();
          const speakerTrust: SpeakerTrust = input.internal
            ? 'INTERNAL'
            : 'EXTERNAL';
          const createdAt = await this.repo.insertParticipant(tx, {
            id,
            meetingId: normalizedMeetingId,
            userId: input.userId,
            internal: input.internal,
            displayName,
            email,
            providerParticipantId: input.providerParticipantId,
            speakerTrust,
            createdById: actor.id,
          });
          await this.repo.refreshAutomaticMappings(tx, normalizedMeetingId);

          const response: MeetingParticipantView = {
            id,
            meetingId: normalizedMeetingId,
            internal: input.internal,
            userId: input.userId,
            displayName,
            email,
            providerParticipantId: input.providerParticipantId,
            speakerTrust,
            createdAt: createdAt.toISOString(),
          };
          if (keyHash && payloadHash) {
            await this.repo.insertParticipantRequest(tx, {
              id: randomUUID(),
              meetingId: normalizedMeetingId,
              participantId: id,
              actorId: actor.id,
              keyHash,
              payloadHash,
              response: response as unknown as Record<string, unknown>,
            });
          }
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
      throw this.mapFailure(error, 'ADD_PARTICIPANT');
    }
  }

  async listSpeakers(
    actor: AuthenticatedUser,
    meetingId: string,
    limitRaw?: unknown,
    cursorRaw?: unknown,
  ): Promise<SpeakerIdentityMappingPage> {
    const normalizedMeetingId = normalizeUuid(meetingId, 'Invalid meetingId');
    const query = parseListQuery(limitRaw, cursorRaw);
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authorizeScope(
            tx,
            actor,
            normalizedMeetingId,
            'READ_TRANSCRIPT',
          );
          const rows = await this.repo.listSpeakersPage(
            tx,
            normalizedMeetingId,
            query.limit,
            query.cursor,
          );
          await this.assertSessionLive(tx, actor);
          const hasMore = rows.length > query.limit;
          const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          return {
            items: pageRows.map((row) => this.mappingView(row)),
            nextCursor:
              hasMore && last
                ? encodeSpeakerCursor(last.createdAt, last.id)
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
      throw this.mapFailure(error, 'READ');
    }
  }

  async correctSpeaker(
    actor: AuthenticatedUser,
    meetingId: string,
    mappingId: string,
    body: unknown,
    idempotencyKeyRaw: unknown,
    ifMatchRaw: unknown,
  ): Promise<SpeakerIdentityMappingView> {
    const normalizedMeetingId = normalizeUuid(meetingId, 'Invalid meetingId');
    const normalizedMappingId = normalizeUuid(mappingId, 'Invalid mappingId');
    const idempotencyKey = parseRequiredIdempotencyKey(idempotencyKeyRaw);
    const expectedVersion = parseIfMatchVersion(ifMatchRaw);
    const command = parseCorrectionBody(body);
    const keyHash = digest(idempotencyKey);
    const payloadHash = digest([
      'speaker-correction-v1',
      normalizedMeetingId,
      normalizedMappingId,
      expectedVersion,
      command.action,
      command.action === 'VERIFY_PARTICIPANT' ? command.participantId : null,
      command.reason ?? null,
    ]);

    try {
      return await this.db.$transaction(
        async (tx) => {
          let preObservedUserId: string | null = null;
          if (command.action === 'VERIFY_PARTICIPANT') {
            const pre = await this.repo.findParticipantById(
              tx,
              normalizedMeetingId,
              command.participantId,
              false,
            );
            preObservedUserId = pre?.userId ?? null;
          }
          const scope = await this.authorizeScope(
            tx,
            actor,
            normalizedMeetingId,
            'CORRECT_SPEAKER',
            preObservedUserId ? [preObservedUserId] : [],
          );
          if (!scope.meeting.departmentActive)
            throw new ConflictException('Department is not active');
          if (scope.meeting.lifecycle === 'CANCELLED')
            throw new ConflictException('Meeting is cancelled');

          const locked = await this.repo.findMappingForUpdate(
            tx,
            normalizedMeetingId,
            normalizedMappingId,
          );
          if (!locked) throw new NotFoundException();

          const receipt = await this.repo.findCorrectionReceiptByActorKey(
            tx,
            actor.id,
            keyHash,
          );
          if (receipt) {
            if (
              receipt.meetingId !== normalizedMeetingId ||
              receipt.mappingId !== normalizedMappingId ||
              receipt.payloadHash !== payloadHash
            )
              throw new ConflictException(
                'Idempotency-Key already used for another speaker correction',
              );
            await this.assertSessionLive(tx, actor);
            if (
              !receipt.response ||
              typeof receipt.response.id !== 'string' ||
              !receipt.response.id.trim()
            )
              throw new ConflictException(
                'Legacy correction receipt cannot be replayed',
              );
            return receipt.response as unknown as SpeakerIdentityMappingView;
          }

          if (locked.version !== expectedVersion)
            throw new PreconditionFailedException(
              'Stale speaker mapping version',
            );

          let participant: MeetingParticipantFacts | null = null;
          if (command.action === 'VERIFY_PARTICIPANT') {
            participant = await this.repo.findParticipantById(
              tx,
              normalizedMeetingId,
              command.participantId,
              true,
            );
            if (participant && participant.userId !== preObservedUserId)
              throw new ConflictException(
                'Participant state changed concurrently; retry request',
              );
          }

          const decision = this.policy.evaluateCorrection(
            normalizedMeetingId,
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

          const updated = await this.repo.applyCorrection(tx, {
            mappingId: normalizedMappingId,
            meetingId: normalizedMeetingId,
            expectedVersion,
            nextVersion,
            participantId: decision.participantId,
            userId: decision.userId,
            identityStatus: decision.identityStatus,
            resolutionMethod: decision.resolutionMethod,
            confidence: decision.confidence,
            evidence: nextEvidence,
            verifiedById,
            verifiedAt,
          });
          if (updated !== 1)
            throw new ConflictException('Speaker mapping version changed');

          const responseView = this.mappingView({
            ...locked,
            participantId: decision.participantId,
            participantDisplayName: participant?.displayName ?? null,
            speakerTrust:
              decision.identityStatus === 'VERIFIED'
                ? (participant?.speakerTrust ?? null)
                : null,
            userId: decision.userId,
            identityStatus: decision.identityStatus,
            resolutionMethod: decision.resolutionMethod,
            confidence: decision.confidence,
            evidence: nextEvidence,
            verifiedById,
            verifiedAt,
            version: nextVersion,
          });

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
          await this.repo.insertCorrectionAudit(tx, {
            id: randomUUID(),
            mappingId: normalizedMappingId,
            meetingId: normalizedMeetingId,
            actorId: actor.id,
            keyHash,
            payloadHash,
            versionBefore: locked.version,
            versionAfter: nextVersion,
            previousState,
            nextState,
            response: responseView as unknown as Record<string, unknown>,
            reason: command.reason ?? null,
          });
          await this.assertSessionLive(tx, actor);

          return responseView;
        },
        {
          timeout: 10000,
          maxWait: 5000,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        },
      );
    } catch (error) {
      throw this.mapFailure(error, 'CORRECT_SPEAKER');
    }
  }

  private async resolveEligibleInternalUser(
    tx: Prisma.TransactionClient,
    scope: Readonly<{ meeting: MeetingScopeRow; role: SystemRole }>,
    meetingId: string,
    targetUserId: string,
    suppliedEmail: string | null,
  ): Promise<Readonly<{ name: string; email: string }>> {
    const [target] = await tx.$queryRaw<
      {
        id: string;
        name: string;
        email: string;
        role: SystemRole;
        isActive: boolean;
        mustChangePassword: boolean;
      }[]
    >`
      SELECT id, name, email, role, is_active AS "isActive",
        must_change_password AS "mustChangePassword"
      FROM users
      WHERE id = ${targetUserId}::uuid
    `;
    if (!target || !target.isActive || target.mustChangePassword)
      throw new UnprocessableEntityException(
        'Target participant is not eligible',
      );

    if (scope.meeting.departmentId !== null) {
      const targetMemberships = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM department_memberships
        WHERE department_id = ${scope.meeting.departmentId}::uuid
          AND user_id = ${targetUserId}::uuid
          AND revoked_at IS NULL
        FOR SHARE
      `;
      const targetAccess = await tx.$queryRaw<{ meetingId: string }[]>`
        SELECT meeting_id AS "meetingId" FROM meeting_access
        WHERE meeting_id = ${meetingId}::uuid AND user_id = ${targetUserId}::uuid
        FOR SHARE
      `;
      const actorIsGlobal =
        scope.role === SystemRole.OWNER || scope.role === SystemRole.MANAGER;
      const targetIsGlobal =
        target.role === SystemRole.OWNER || target.role === SystemRole.MANAGER;
      const eligible =
        targetMemberships.length > 0 ||
        (targetIsGlobal && (actorIsGlobal || targetAccess.length > 0));
      if (!eligible)
        throw new UnprocessableEntityException(
          'Target participant is not eligible',
        );
    }

    const canonicalEmail = target.email.trim().toLowerCase();
    if (suppliedEmail !== null && suppliedEmail !== canonicalEmail)
      throw new UnprocessableEntityException(
        'Internal participant email must match user account email',
      );

    return Object.freeze({
      name: target.name.trim(),
      email: canonicalEmail,
    });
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
      select: { role: true, isActive: true },
    });

    const isWrite = purpose === 'MANAGE' || purpose === 'CORRECT_SPEAKER';
    const [meetingRow] = isWrite
      ? await tx.$queryRaw<Omit<MeetingScopeRow, 'departmentActive'>[]>`
          SELECT id, kind, department_id AS "departmentId", visibility,
            meeting_admin_id AS "meetingAdminId", lifecycle
          FROM meetings
          WHERE id = ${meetingId}::uuid
          FOR UPDATE
        `
      : await tx.$queryRaw<Omit<MeetingScopeRow, 'departmentActive'>[]>`
          SELECT id, kind, department_id AS "departmentId", visibility,
            meeting_admin_id AS "meetingAdminId", lifecycle
          FROM meetings
          WHERE id = ${meetingId}::uuid
          FOR SHARE
        `;
    if (!meetingRow) throw new NotFoundException();

    let departmentActive = true;
    if (meetingRow.departmentId !== null) {
      const [dept] = isWrite
        ? await tx.$queryRaw<{ status: string }[]>`
            SELECT status FROM departments
            WHERE id = ${meetingRow.departmentId}::uuid
            FOR SHARE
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

    const isGlobal =
      user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;
    const isDeptAdmin = memberships.some((m) => m.role === 'ADMIN');
    const isActiveMember =
      meeting.departmentId === null || memberships.length > 0;
    // Ignore stale meeting_access rows for revoked non-global department members.
    const effectiveAccess =
      meeting.departmentId === null || isGlobal || memberships.length > 0
        ? access
        : undefined;

    const visibilityDecision = this.visibility.evaluate(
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
    if (!visibilityDecision.allowed) throw new NotFoundException();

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
                effectiveAccess?.role === 'MEETING_ADMIN'))));
      if (!canManage)
        throw new ForbiddenException(
          'Managing meeting participants requires meeting management authority',
        );
      return { meeting, role: user.role };
    }

    // MW-025: Reading or correcting transcript speaker mappings requires explicit
    // current can_read_transcript=true plus active department membership or global
    // system role when assigned. Administrative status alone NEVER grants access.
    const hasTranscriptGrant =
      Boolean(effectiveAccess?.canReadTranscript) &&
      (meeting.departmentId === null || isActiveMember || isGlobal);
    if (!hasTranscriptGrant) throw new NotFoundException();

    if (purpose === 'CORRECT_SPEAKER') {
      const canCorrect =
        effectiveAccess?.role === 'REVIEWER' ||
        effectiveAccess?.role === 'APPROVER' ||
        effectiveAccess?.role === 'MEETING_ADMIN' ||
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

  private participantView(
    row: MeetingParticipantRecord,
  ): MeetingParticipantView {
    return {
      id: row.id,
      meetingId: row.meetingId,
      internal: row.internal,
      userId: row.userId,
      displayName: row.displayName,
      email: row.email,
      providerParticipantId: row.providerParticipantId,
      speakerTrust: row.speakerTrust,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private mappingView(row: SpeakerMappingRecord): SpeakerIdentityMappingView {
    return {
      id: row.id,
      meetingId: row.meetingId,
      speakerExternalId: row.speakerExternalId,
      speakerLabel: row.speakerLabel,
      participantId: row.participantId,
      participantDisplayName: row.participantDisplayName,
      speakerTrust: row.identityStatus === 'VERIFIED' ? row.speakerTrust : null,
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

  private mapFailure(
    error: unknown,
    operation: 'READ' | 'ADD_PARTICIPANT' | 'CORRECT_SPEAKER',
  ): unknown {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException ||
      error instanceof ConflictException ||
      error instanceof BadRequestException ||
      error instanceof PreconditionFailedException ||
      error instanceof UnauthorizedException ||
      error instanceof UnprocessableEntityException
    )
      return error;
    if (isUniqueViolation(error)) {
      if (operation === 'CORRECT_SPEAKER')
        return new ConflictException(
          'Idempotency-Key already used for another speaker correction',
        );
      return new ConflictException(
        'Participant identity or idempotency key already exists',
      );
    }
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
