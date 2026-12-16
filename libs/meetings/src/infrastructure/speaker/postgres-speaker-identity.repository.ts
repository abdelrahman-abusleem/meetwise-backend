import { randomUUID } from 'node:crypto';
import {
  deriveSpeakerExternalKey,
  SpeakerIdentityPolicy,
  type MeetingParticipantFacts,
  type ObservedSpeakerInput,
  type SpeakerIdentityStatus,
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

interface ParticipantRow {
  id: string;
  meetingId: string;
  internal: boolean;
  userId: string | null;
  displayName: string;
  email: string | null;
  providerParticipantId: string | null;
  speakerTrust: SpeakerTrust;
}

interface ExistingMappingRow {
  id: string;
  resolutionMethod: SpeakerResolutionMethod;
  evidence: Record<string, unknown> | null;
  speakerLabel: string | null;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error('speaker-identity-corrupt');
  return value as T[];
}

export class PostgresSpeakerIdentityRepository {
  private readonly policy = new SpeakerIdentityPolicy();

  async loadParticipants(
    read: SpeakerSqlReader,
    meetingId: string,
  ): Promise<readonly MeetingParticipantFacts[]> {
    const rows = asRows<ParticipantRow>(
      await read.$queryRaw`
        SELECT id, meeting_id AS "meetingId", internal, user_id AS "userId",
          display_name AS "displayName", email, provider_participant_id AS "providerParticipantId",
          speaker_trust AS "speakerTrust"
        FROM meeting_participants
        WHERE meeting_id = ${meetingId}::uuid
        ORDER BY created_at, id
      `,
    );
    return rows.map((row) => Object.freeze({ ...row }));
  }

  /**
   * Called inside the transcript ingestion transaction when a segment arrives.
   * Preserves raw transcript_segments immutability by recording provenance in
   * transcript_segment_speakers and never overwriting HUMAN_VERIFIED mappings.
   */
  async recordObservedSegmentSpeaker(
    tx: SpeakerSqlClient,
    meetingId: string,
    segmentId: string,
    observed: ObservedSpeakerInput,
  ): Promise<string | null> {
    if (!UUID.test(meetingId) || !UUID.test(segmentId)) return null;
    if (!deriveSpeakerExternalKey(observed)) return null;
    const participants = await this.loadParticipants(tx, meetingId);
    const decision = this.policy.resolveObserved(observed, participants);
    if (!decision) return null;

    const existingRows = asRows<ExistingMappingRow>(
      await tx.$queryRaw`
        SELECT id, resolution_method AS "resolutionMethod", evidence, speaker_label AS "speakerLabel"
        FROM speaker_identity_mappings
        WHERE meeting_id = ${meetingId}::uuid
          AND speaker_external_id = ${decision.speakerExternalId}
        FOR UPDATE
      `,
    );
    const existing = existingRows[0];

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
          id, meeting_id, speaker_external_id, speaker_label,
          participant_id, user_id, identity_status, resolution_method,
          confidence, evidence
        )
        VALUES(
          ${mappingId}::uuid,
          ${meetingId}::uuid,
          ${decision.speakerExternalId},
          ${decision.speakerLabel},
          ${decision.participantId}::uuid,
          ${decision.userId}::uuid,
          ${decision.identityStatus},
          ${decision.resolutionMethod},
          ${decision.confidence},
          ${JSON.stringify(evidence)}::jsonb
        )
      `;
    } else {
      mappingId = existing.id;
      const priorEvidence =
        existing.evidence && typeof existing.evidence === 'object'
          ? existing.evidence
          : {};
      const priorCount =
        typeof priorEvidence.observedSegmentCount === 'number' &&
        Number.isSafeInteger(priorEvidence.observedSegmentCount) &&
        priorEvidence.observedSegmentCount >= 0
          ? priorEvidence.observedSegmentCount
          : 0;
      const nextCount = priorCount + 1;
      const preservedLabel = existing.speakerLabel ?? decision.speakerLabel;
      if (existing.resolutionMethod === 'HUMAN_VERIFIED') {
        const mergedEvidence = {
          ...priorEvidence,
          observedSegmentCount: nextCount,
        };
        await tx.$executeRaw`
          UPDATE speaker_identity_mappings
          SET speaker_label = ${preservedLabel},
            evidence = ${JSON.stringify(mergedEvidence)}::jsonb,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ${mappingId}::uuid
        `;
      } else {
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
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ${mappingId}::uuid
        `;
      }
    }

    await tx.$executeRaw`
      INSERT INTO transcript_segment_speakers(segment_id, meeting_id, mapping_id)
      VALUES(${segmentId}::uuid, ${meetingId}::uuid, ${mappingId}::uuid)
      ON CONFLICT(segment_id) DO NOTHING
    `;
    return mappingId;
  }

  /**
   * Re-evaluates automatic speaker resolution for non-human-verified mappings
   * when new meeting participants are registered. Never overwrites HUMAN_VERIFIED.
   */
  async refreshAutomaticMappings(
    tx: SpeakerSqlClient,
    meetingId: string,
  ): Promise<void> {
    const participants = await this.loadParticipants(tx, meetingId);
    const mappings = asRows<{
      id: string;
      speakerExternalId: string;
      speakerLabel: string | null;
      evidence: Record<string, unknown> | null;
    }>(
      await tx.$queryRaw`
        SELECT id, speaker_external_id AS "speakerExternalId",
          speaker_label AS "speakerLabel", evidence
        FROM speaker_identity_mappings
        WHERE meeting_id = ${meetingId}::uuid
          AND resolution_method <> 'HUMAN_VERIFIED'
        ORDER BY id
        FOR UPDATE
      `,
    );
    for (const mapping of mappings) {
      const isDerivedLabel = mapping.speakerExternalId.startsWith('label:');
      const decision = this.policy.resolveObserved(
        {
          speakerExternalId: isDerivedLabel ? null : mapping.speakerExternalId,
          speakerLabel: mapping.speakerLabel,
        },
        participants,
      );
      if (!decision) continue;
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
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${mapping.id}::uuid
      `;
    }
  }

  /**
   * Read-only speaker identity resolution lookup for evidence segments.
   * Returns a map from segmentId to live speaker resolution metadata.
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
          p.speaker_trust AS "speakerTrust",
          m.participant_id AS "participantId",
          p.display_name AS "displayName",
          m.user_id AS "userId"
        FROM transcript_segment_speakers l
        JOIN speaker_identity_mappings m ON m.id = l.mapping_id
        LEFT JOIN meeting_participants p ON p.id = m.participant_id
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
