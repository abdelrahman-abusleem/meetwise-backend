import { randomUUID } from 'node:crypto';
import {
  deriveSpeakerExternalKey,
  SpeakerIdentityPolicy,
  type MeetingParticipantFacts,
  type ObservedSpeakerInput,
  type SpeakerIdentityStatus,
  type SpeakerKeyKind,
  type SpeakerResolutionMethod,
  type SpeakerTrust,
} from '../../domain/speaker-identity.policy';

export interface SpeakerSqlReader {
  $queryRaw(
    parts: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<unknown>;
}

export interface SpeakerSqlClient extends SpeakerSqlReader {
  $executeRaw(
    parts: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<unknown>;
}

export interface EvidenceSpeakerView {
  readonly mappingId: string;
  readonly speakerExternalId: string;
  readonly speakerLabel: string | null;
  readonly identityStatus: SpeakerIdentityStatus;
  readonly resolutionMethod: SpeakerResolutionMethod;
  readonly confidence: number;
  readonly speakerTrust: SpeakerTrust | null;
  readonly participantId: string | null;
  readonly displayName: string | null;
  readonly userId: string | null;
}

export interface MeetingParticipantRecord extends MeetingParticipantFacts {
  readonly createdAt: Date;
}

export interface SpeakerMappingRecord {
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
  readonly evidence: Record<string, unknown> | null;
  readonly verifiedById: string | null;
  readonly verifiedAt: Date | null;
  readonly version: number;
  readonly createdAt: Date;
}

export interface SpeakerCursor {
  readonly createdAt: Date;
  readonly id: string;
}

export interface ParticipantRequestReceipt {
  readonly meetingId: string;
  readonly payloadHash: string;
  readonly response: Record<string, unknown>;
}

export interface SpeakerCorrectionReceipt {
  readonly meetingId: string;
  readonly mappingId: string;
  readonly payloadHash: string;
  readonly response: Record<string, unknown>;
}

interface ExistingMappingRow {
  id: string;
  speakerKeyKind: SpeakerKeyKind;
  speakerLabel: string | null;
  participantId: string | null;
  userId: string | null;
  identityStatus: SpeakerIdentityStatus;
  resolutionMethod: SpeakerResolutionMethod;
  humanOverride: boolean;
  confidence: number;
  evidence: Record<string, unknown> | null;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error('speaker-identity-corrupt');
  return value as T[];
}

function observedCount(evidence: Record<string, unknown>): number {
  const value = evidence.observedSegmentCount;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

export class PostgresSpeakerIdentityRepository {
  private readonly policy = new SpeakerIdentityPolicy();

  async loadParticipants(
    read: SpeakerSqlReader,
    meetingId: string,
  ): Promise<readonly MeetingParticipantFacts[]> {
    const rows = asRows<MeetingParticipantFacts>(
      await read.$queryRaw`
        SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
          display_name AS "displayName", email,
          provider_participant_id AS "providerParticipantId",
          speaker_trust AS "speakerTrust"
        FROM meeting_participants
        WHERE meeting_id = ${meetingId}::uuid
        ORDER BY created_at, id
      `,
    );
    return rows.map((row) => Object.freeze({ ...row }));
  }

  async findParticipantUserIds(
    read: SpeakerSqlReader,
    meetingId: string,
  ): Promise<readonly string[]> {
    const rows = asRows<{ userId: string }>(
      await read.$queryRaw`
        SELECT DISTINCT user_id AS "userId"
        FROM meeting_participants
        WHERE meeting_id = ${meetingId}::uuid AND user_id IS NOT NULL
        ORDER BY user_id
      `,
    );
    return rows.map((row) => row.userId);
  }

  async findParticipantById(
    read: SpeakerSqlReader,
    meetingId: string,
    participantId: string,
    lockShare = false,
  ): Promise<MeetingParticipantFacts | null> {
    const rows = lockShare
      ? asRows<MeetingParticipantFacts>(
          await read.$queryRaw`
            SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
              display_name AS "displayName", email,
              provider_participant_id AS "providerParticipantId",
              speaker_trust AS "speakerTrust"
            FROM meeting_participants
            WHERE id = ${participantId}::uuid AND meeting_id = ${meetingId}::uuid
            FOR SHARE
          `,
        )
      : asRows<MeetingParticipantFacts>(
          await read.$queryRaw`
            SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
              display_name AS "displayName", email,
              provider_participant_id AS "providerParticipantId",
              speaker_trust AS "speakerTrust"
            FROM meeting_participants
            WHERE id = ${participantId}::uuid AND meeting_id = ${meetingId}::uuid
          `,
        );
    const [row] = rows;
    return row ? Object.freeze({ ...row }) : null;
  }

  async listParticipantsPage(
    read: SpeakerSqlReader,
    meetingId: string,
    limit: number,
    cursor: SpeakerCursor | null,
  ): Promise<readonly MeetingParticipantRecord[]> {
    const pageLimit = limit + 1;
    const rows = cursor
      ? asRows<MeetingParticipantRecord>(
          await read.$queryRaw`
            SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
              display_name AS "displayName", email,
              provider_participant_id AS "providerParticipantId",
              speaker_trust AS "speakerTrust", created_at AS "createdAt"
            FROM meeting_participants
            WHERE meeting_id = ${meetingId}::uuid
              AND (created_at, id) > (${cursor.createdAt}, ${cursor.id}::uuid)
            ORDER BY created_at, id
            LIMIT ${pageLimit}
          `,
        )
      : asRows<MeetingParticipantRecord>(
          await read.$queryRaw`
            SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
              display_name AS "displayName", email,
              provider_participant_id AS "providerParticipantId",
              speaker_trust AS "speakerTrust", created_at AS "createdAt"
            FROM meeting_participants
            WHERE meeting_id = ${meetingId}::uuid
            ORDER BY created_at, id
            LIMIT ${pageLimit}
          `,
        );
    return rows;
  }

  async findParticipantRequestByActorKey(
    read: SpeakerSqlReader,
    actorId: string,
    keyHash: string,
  ): Promise<ParticipantRequestReceipt | null> {
    const rows = asRows<ParticipantRequestReceipt>(
      await read.$queryRaw`
        SELECT meeting_id AS "meetingId", payload_hash AS "payloadHash", response
        FROM meeting_participant_requests
        WHERE actor_id = ${actorId}::uuid AND key_hash = ${keyHash}
      `,
    );
    return rows[0] ?? null;
  }

  async insertParticipant(
    tx: SpeakerSqlClient,
    input: Readonly<{
      id: string;
      meetingId: string;
      userId: string | null;
      internal: boolean;
      displayName: string;
      email: string | null;
      providerParticipantId: string | null;
      speakerTrust: SpeakerTrust;
      createdById: string;
    }>,
  ): Promise<Date> {
    const rows = asRows<{ createdAt: Date }>(
      await tx.$queryRaw`
        INSERT INTO meeting_participants(
          id, meeting_id, user_id, internal, display_name, email,
          provider_participant_id, speaker_trust, created_by_id
        )
        VALUES(
          ${input.id}::uuid, ${input.meetingId}::uuid, ${input.userId}::uuid,
          ${input.internal}, ${input.displayName}, ${input.email},
          ${input.providerParticipantId}, ${input.speakerTrust}, ${input.createdById}::uuid
        )
        RETURNING created_at AS "createdAt"
      `,
    );
    return rows[0]?.createdAt ?? new Date();
  }

  async insertParticipantRequest(
    tx: SpeakerSqlClient,
    input: Readonly<{
      id: string;
      meetingId: string;
      participantId: string;
      actorId: string;
      keyHash: string;
      payloadHash: string;
      response: Record<string, unknown>;
    }>,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO meeting_participant_requests(
        id, meeting_id, participant_id, actor_id, key_hash, payload_hash, response
      )
      VALUES(
        ${input.id}::uuid, ${input.meetingId}::uuid, ${input.participantId}::uuid,
        ${input.actorId}::uuid, ${input.keyHash}, ${input.payloadHash},
        ${JSON.stringify(input.response)}::jsonb
      )
    `;
  }

  async listSpeakersPage(
    read: SpeakerSqlReader,
    meetingId: string,
    limit: number,
    cursor: SpeakerCursor | null,
  ): Promise<readonly SpeakerMappingRecord[]> {
    const pageLimit = limit + 1;
    const rows = cursor
      ? asRows<SpeakerMappingRecord>(
          await read.$queryRaw`
            SELECT m.id, m.meeting_id AS "meetingId",
              m.speaker_external_id AS "speakerExternalId",
              m.speaker_label AS "speakerLabel",
              m.participant_id AS "participantId",
              p.display_name AS "participantDisplayName",
              CASE WHEN m.identity_status = 'VERIFIED' THEN p.speaker_trust ELSE NULL END AS "speakerTrust",
              m.user_id AS "userId",
              m.identity_status AS "identityStatus",
              m.resolution_method AS "resolutionMethod",
              m.confidence,
              m.evidence,
              m.verified_by_id AS "verifiedById",
              m.verified_at AS "verifiedAt",
              m.version,
              m.created_at AS "createdAt"
            FROM speaker_identity_mappings m
            LEFT JOIN meeting_participants p
              ON p.id = m.participant_id AND p.meeting_id = m.meeting_id
            WHERE m.meeting_id = ${meetingId}::uuid
              AND (m.created_at, m.id) > (${cursor.createdAt}, ${cursor.id}::uuid)
            ORDER BY m.created_at, m.id
            LIMIT ${pageLimit}
          `,
        )
      : asRows<SpeakerMappingRecord>(
          await read.$queryRaw`
            SELECT m.id, m.meeting_id AS "meetingId",
              m.speaker_external_id AS "speakerExternalId",
              m.speaker_label AS "speakerLabel",
              m.participant_id AS "participantId",
              p.display_name AS "participantDisplayName",
              CASE WHEN m.identity_status = 'VERIFIED' THEN p.speaker_trust ELSE NULL END AS "speakerTrust",
              m.user_id AS "userId",
              m.identity_status AS "identityStatus",
              m.resolution_method AS "resolutionMethod",
              m.confidence,
              m.evidence,
              m.verified_by_id AS "verifiedById",
              m.verified_at AS "verifiedAt",
              m.version,
              m.created_at AS "createdAt"
            FROM speaker_identity_mappings m
            LEFT JOIN meeting_participants p
              ON p.id = m.participant_id AND p.meeting_id = m.meeting_id
            WHERE m.meeting_id = ${meetingId}::uuid
            ORDER BY m.created_at, m.id
            LIMIT ${pageLimit}
          `,
        );
    return rows;
  }

  async findMappingForUpdate(
    read: SpeakerSqlReader,
    meetingId: string,
    mappingId: string,
  ): Promise<SpeakerMappingRecord | null> {
    const rows = asRows<SpeakerMappingRecord>(
      await read.$queryRaw`
        SELECT m.id, m.meeting_id AS "meetingId",
          m.speaker_external_id AS "speakerExternalId",
          m.speaker_label AS "speakerLabel",
          m.participant_id AS "participantId",
          p.display_name AS "participantDisplayName",
          CASE WHEN m.identity_status = 'VERIFIED' THEN p.speaker_trust ELSE NULL END AS "speakerTrust",
          m.user_id AS "userId",
          m.identity_status AS "identityStatus",
          m.resolution_method AS "resolutionMethod",
          m.confidence,
          m.evidence,
          m.verified_by_id AS "verifiedById",
          m.verified_at AS "verifiedAt",
          m.version,
          m.created_at AS "createdAt"
        FROM speaker_identity_mappings m
        LEFT JOIN meeting_participants p
          ON p.id = m.participant_id AND p.meeting_id = m.meeting_id
        WHERE m.id = ${mappingId}::uuid AND m.meeting_id = ${meetingId}::uuid
        FOR UPDATE OF m
      `,
    );
    return rows[0] ?? null;
  }

  async findCorrectionReceiptByActorKey(
    read: SpeakerSqlReader,
    actorId: string,
    keyHash: string,
  ): Promise<SpeakerCorrectionReceipt | null> {
    const rows = asRows<SpeakerCorrectionReceipt>(
      await read.$queryRaw`
        SELECT meeting_id AS "meetingId", mapping_id AS "mappingId",
          payload_hash AS "payloadHash", response
        FROM speaker_identity_correction_audit
        WHERE actor_id = ${actorId}::uuid AND key_hash = ${keyHash}
      `,
    );
    return rows[0] ?? null;
  }

  async applyCorrection(
    tx: SpeakerSqlClient,
    input: Readonly<{
      mappingId: string;
      meetingId: string;
      expectedVersion: number;
      nextVersion: number;
      participantId: string | null;
      userId: string | null;
      identityStatus: SpeakerIdentityStatus;
      resolutionMethod: SpeakerResolutionMethod;
      confidence: number;
      evidence: Record<string, unknown>;
      verifiedById: string | null;
      verifiedAt: Date | null;
    }>,
  ): Promise<number> {
    const updated = await tx.$executeRaw`
      UPDATE speaker_identity_mappings
      SET participant_id = ${input.participantId}::uuid,
        user_id = ${input.userId}::uuid,
        identity_status = ${input.identityStatus},
        resolution_method = ${input.resolutionMethod},
        human_override = TRUE,
        confidence = ${input.confidence},
        evidence = ${JSON.stringify(input.evidence)}::jsonb,
        verified_by_id = ${input.verifiedById}::uuid,
        verified_at = ${input.verifiedAt},
        version = ${input.nextVersion},
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${input.mappingId}::uuid
        AND meeting_id = ${input.meetingId}::uuid
        AND version = ${input.expectedVersion}
    `;
    return typeof updated === 'number' ? updated : 0;
  }

  async insertCorrectionAudit(
    tx: SpeakerSqlClient,
    input: Readonly<{
      id: string;
      mappingId: string;
      meetingId: string;
      actorId: string;
      keyHash: string;
      payloadHash: string;
      versionBefore: number;
      versionAfter: number;
      previousState: Record<string, unknown>;
      nextState: Record<string, unknown>;
      response: Record<string, unknown>;
      reason: string | null;
    }>,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO speaker_identity_correction_audit(
        id, mapping_id, meeting_id, actor_id, key_hash, payload_hash,
        version_before, version_after, previous_state, next_state, response, reason
      )
      VALUES(
        ${input.id}::uuid, ${input.mappingId}::uuid, ${input.meetingId}::uuid,
        ${input.actorId}::uuid, ${input.keyHash}, ${input.payloadHash},
        ${input.versionBefore}, ${input.versionAfter},
        ${JSON.stringify(input.previousState)}::jsonb,
        ${JSON.stringify(input.nextState)}::jsonb,
        ${JSON.stringify(input.response)}::jsonb,
        ${input.reason}
      )
    `;
  }

  /**
   * Called inside the transcript ingestion transaction when a segment arrives.
   * Preserves raw transcript_segments immutability, protects human overrides
   * (both VERIFY_PARTICIPANT and MARK_UNRESOLVED) and trusted automatic
   * verifications (PROVIDER_ID / VERIFIED_EMAIL) from silent overwrite/downgrade,
   * and increments version whenever automatic resolution changes.
   */
  async recordObservedSegmentSpeaker(
    tx: SpeakerSqlClient,
    meetingId: string,
    segmentId: string,
    observed: ObservedSpeakerInput,
  ): Promise<string | null> {
    if (!UUID.test(meetingId) || !UUID.test(segmentId)) return null;
    const derived = deriveSpeakerExternalKey(observed);
    if (!derived) return null;

    const existingRows = asRows<ExistingMappingRow>(
      await tx.$queryRaw`
        SELECT id, speaker_key_kind AS "speakerKeyKind",
          speaker_label AS "speakerLabel",
          participant_id AS "participantId",
          user_id AS "userId",
          identity_status AS "identityStatus",
          resolution_method AS "resolutionMethod",
          human_override AS "humanOverride",
          confidence, evidence
        FROM speaker_identity_mappings
        WHERE meeting_id = ${meetingId}::uuid
          AND speaker_external_id = ${derived.speakerExternalId}
        FOR UPDATE
      `,
    );
    const existing = existingRows[0];
    const participants = await this.loadParticipants(tx, meetingId);
    const effectiveLabel = existing?.speakerLabel ?? derived.speakerLabel;
    const decision = this.policy.resolveObserved(
      {
        speakerExternalId:
          derived.speakerKeyKind === 'PROVIDER'
            ? derived.speakerExternalId
            : null,
        speakerLabel: effectiveLabel,
        verifiedEmail: observed.verifiedEmail ?? null,
      },
      participants,
    );
    if (!decision) return null;

    let mappingId: string;
    if (!existing) {
      mappingId = randomUUID();
      const evidence = {
        matchedBy: decision.matchedBy,
        candidateCount: decision.candidateCount,
        observedSegmentCount: 1,
        firstSegmentId: segmentId,
      };
      await tx.$executeRaw`
        INSERT INTO speaker_identity_mappings(
          id, meeting_id, speaker_external_id, speaker_key_kind, speaker_label,
          participant_id, user_id, identity_status, resolution_method,
          human_override, confidence, evidence
        )
        VALUES(
          ${mappingId}::uuid,
          ${meetingId}::uuid,
          ${decision.speakerExternalId},
          ${decision.speakerKeyKind},
          ${decision.speakerLabel},
          ${decision.participantId}::uuid,
          ${decision.userId}::uuid,
          ${decision.identityStatus},
          ${decision.resolutionMethod},
          FALSE,
          ${decision.confidence},
          ${JSON.stringify(evidence)}::jsonb
        )
      `;
      await tx.$executeRaw`
        INSERT INTO transcript_segment_speakers(segment_id, meeting_id, mapping_id)
        VALUES(${segmentId}::uuid, ${meetingId}::uuid, ${mappingId}::uuid)
        ON CONFLICT(segment_id) DO NOTHING
      `;
      return mappingId;
    }

    mappingId = existing.id;
    const linkRows = asRows<{ segmentId: string }>(
      await tx.$queryRaw`
        INSERT INTO transcript_segment_speakers(segment_id, meeting_id, mapping_id)
        VALUES(${segmentId}::uuid, ${meetingId}::uuid, ${mappingId}::uuid)
        ON CONFLICT(segment_id) DO NOTHING
        RETURNING segment_id AS "segmentId"
      `,
    );
    const isNewSegmentLink = linkRows.length === 1;
    const priorEvidence =
      existing.evidence && typeof existing.evidence === 'object'
        ? existing.evidence
        : {};
    const nextCount = observedCount(priorEvidence) + (isNewSegmentLink ? 1 : 0);
    const preservedLabel = existing.speakerLabel ?? decision.speakerLabel;
    const labelChanged =
      existing.speakerLabel === null && preservedLabel !== null;

    const preserveResolution =
      existing.humanOverride ||
      existing.resolutionMethod === 'HUMAN_VERIFIED' ||
      existing.resolutionMethod === 'PROVIDER_ID' ||
      existing.resolutionMethod === 'VERIFIED_EMAIL';

    if (preserveResolution) {
      if (isNewSegmentLink || labelChanged) {
        const mergedEvidence = {
          ...priorEvidence,
          observedSegmentCount: nextCount,
        };
        await tx.$executeRaw`
          UPDATE speaker_identity_mappings
          SET speaker_label = ${preservedLabel},
            evidence = ${JSON.stringify(mergedEvidence)}::jsonb,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ${mappingId}::uuid AND meeting_id = ${meetingId}::uuid
        `;
      }
      return mappingId;
    }

    const resolutionChanged =
      existing.participantId !== decision.participantId ||
      existing.userId !== decision.userId ||
      existing.identityStatus !== decision.identityStatus ||
      existing.resolutionMethod !== decision.resolutionMethod ||
      existing.confidence !== decision.confidence;

    if (resolutionChanged) {
      const nextEvidence = {
        ...priorEvidence,
        matchedBy: decision.matchedBy,
        candidateCount: decision.candidateCount,
        observedSegmentCount: nextCount,
        firstSegmentId:
          typeof priorEvidence.firstSegmentId === 'string'
            ? priorEvidence.firstSegmentId
            : segmentId,
      };
      await tx.$executeRaw`
        UPDATE speaker_identity_mappings
        SET speaker_label = ${preservedLabel},
          participant_id = ${decision.participantId}::uuid,
          user_id = ${decision.userId}::uuid,
          identity_status = ${decision.identityStatus},
          resolution_method = ${decision.resolutionMethod},
          confidence = ${decision.confidence},
          evidence = ${JSON.stringify(nextEvidence)}::jsonb,
          version = version + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${mappingId}::uuid AND meeting_id = ${meetingId}::uuid
      `;
    } else if (isNewSegmentLink || labelChanged) {
      const mergedEvidence = {
        ...priorEvidence,
        observedSegmentCount: nextCount,
      };
      await tx.$executeRaw`
        UPDATE speaker_identity_mappings
        SET speaker_label = ${preservedLabel},
          evidence = ${JSON.stringify(mergedEvidence)}::jsonb,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${mappingId}::uuid AND meeting_id = ${meetingId}::uuid
      `;
    }

    return mappingId;
  }

  /**
   * Re-evaluates automatic speaker resolution when new meeting participants are
   * registered. Never overwrites human overrides (VERIFY_PARTICIPANT or
   * MARK_UNRESOLVED) or VERIFIED_EMAIL mappings, skips no-op updates, and
   * increments version on every actual resolution transition.
   */
  async refreshAutomaticMappings(
    tx: SpeakerSqlClient,
    meetingId: string,
  ): Promise<void> {
    const participants = await this.loadParticipants(tx, meetingId);
    const mappings = asRows<{
      id: string;
      speakerExternalId: string;
      speakerKeyKind: SpeakerKeyKind;
      speakerLabel: string | null;
      participantId: string | null;
      userId: string | null;
      identityStatus: SpeakerIdentityStatus;
      resolutionMethod: SpeakerResolutionMethod;
      confidence: number;
      evidence: Record<string, unknown> | null;
    }>(
      await tx.$queryRaw`
        SELECT id, speaker_external_id AS "speakerExternalId",
          speaker_key_kind AS "speakerKeyKind",
          speaker_label AS "speakerLabel",
          participant_id AS "participantId",
          user_id AS "userId",
          identity_status AS "identityStatus",
          resolution_method AS "resolutionMethod",
          confidence, evidence
        FROM speaker_identity_mappings
        WHERE meeting_id = ${meetingId}::uuid
          AND human_override = FALSE
          AND resolution_method NOT IN ('HUMAN_VERIFIED', 'VERIFIED_EMAIL')
        ORDER BY id
        FOR UPDATE
      `,
    );
    for (const mapping of mappings) {
      const decision = this.policy.resolveObserved(
        {
          speakerExternalId:
            mapping.speakerKeyKind === 'LABEL'
              ? null
              : mapping.speakerExternalId,
          speakerLabel: mapping.speakerLabel,
        },
        participants,
      );
      if (!decision) continue;
      const resolutionChanged =
        mapping.participantId !== decision.participantId ||
        mapping.userId !== decision.userId ||
        mapping.identityStatus !== decision.identityStatus ||
        mapping.resolutionMethod !== decision.resolutionMethod ||
        mapping.confidence !== decision.confidence;
      if (!resolutionChanged) continue;
      const prior =
        mapping.evidence && typeof mapping.evidence === 'object'
          ? mapping.evidence
          : {};
      const nextEvidence = {
        ...prior,
        matchedBy: decision.matchedBy,
        candidateCount: decision.candidateCount,
      };
      await tx.$executeRaw`
        UPDATE speaker_identity_mappings
        SET participant_id = ${decision.participantId}::uuid,
          user_id = ${decision.userId}::uuid,
          identity_status = ${decision.identityStatus},
          resolution_method = ${decision.resolutionMethod},
          confidence = ${decision.confidence},
          evidence = ${JSON.stringify(nextEvidence)}::jsonb,
          version = version + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${mapping.id}::uuid AND meeting_id = ${meetingId}::uuid
      `;
    }
  }

  /**
   * Read-only speaker identity resolution lookup for evidence segments.
   * Projects speakerTrust ONLY when identity_status = 'VERIFIED' so untrusted
   * display-name suggestions never spoof INTERNAL speaker trust.
   */
  async loadEvidenceSpeakers(
    read: SpeakerSqlReader,
    meetingId: string,
    segmentIds: readonly string[],
  ): Promise<ReadonlyMap<string, EvidenceSpeakerView>> {
    const result = new Map<string, EvidenceSpeakerView>();
    if (!UUID.test(meetingId) || !segmentIds.length) return result;
    const validIds = [...new Set(segmentIds.filter((s) => UUID.test(s)))];
    if (!validIds.length) return result;
    const rows = asRows<{
      segmentId: string;
      mappingId: string;
      speakerExternalId: string;
      speakerLabel: string | null;
      identityStatus: SpeakerIdentityStatus;
      resolutionMethod: SpeakerResolutionMethod;
      confidence: number;
      speakerTrust: SpeakerTrust | null;
      participantId: string | null;
      displayName: string | null;
      userId: string | null;
    }>(
      await read.$queryRaw`
        SELECT l.segment_id AS "segmentId",
          m.id AS "mappingId",
          m.speaker_external_id AS "speakerExternalId",
          m.speaker_label AS "speakerLabel",
          m.identity_status AS "identityStatus",
          m.resolution_method AS "resolutionMethod",
          m.confidence,
          CASE WHEN m.identity_status = 'VERIFIED' THEN p.speaker_trust ELSE NULL END AS "speakerTrust",
          m.participant_id AS "participantId",
          p.display_name AS "displayName",
          m.user_id AS "userId"
        FROM transcript_segment_speakers l
        JOIN speaker_identity_mappings m
          ON m.id = l.mapping_id AND m.meeting_id = l.meeting_id
        LEFT JOIN meeting_participants p
          ON p.id = m.participant_id AND p.meeting_id = m.meeting_id
        WHERE l.meeting_id = ${meetingId}::uuid
          AND l.segment_id = ANY(${validIds}::uuid[])
      `,
    );
    for (const row of rows) {
      result.set(
        row.segmentId,
        Object.freeze({
          mappingId: row.mappingId,
          speakerExternalId: row.speakerExternalId,
          speakerLabel: row.speakerLabel,
          identityStatus: row.identityStatus,
          resolutionMethod: row.resolutionMethod,
          confidence: row.confidence,
          speakerTrust: row.speakerTrust,
          participantId: row.participantId,
          displayName: row.displayName,
          userId: row.userId,
        }),
      );
    }
    return result;
  }
}
