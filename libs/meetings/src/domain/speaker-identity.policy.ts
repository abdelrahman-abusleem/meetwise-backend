import { createHash } from 'node:crypto';

export type SpeakerTrust = 'INTERNAL' | 'EXTERNAL';

export type SpeakerKeyKind = 'PROVIDER' | 'LABEL';

export type SpeakerIdentityStatus =
  'UNRESOLVED' | 'SUGGESTED' | 'AMBIGUOUS' | 'VERIFIED';

export type SpeakerResolutionMethod =
  | 'NONE'
  | 'PROVIDER_ID'
  | 'VERIFIED_EMAIL'
  | 'NAME_SUGGESTION'
  | 'HUMAN_VERIFIED';

export interface MeetingParticipantFacts {
  readonly id: string;
  readonly meetingId: string;
  readonly internal: boolean;
  readonly userId: string | null;
  readonly displayName: string;
  readonly email: string | null;
  readonly providerParticipantId: string | null;
  readonly speakerTrust: SpeakerTrust;
}

export interface ObservedSpeakerInput {
  readonly speakerExternalId?: string | null;
  readonly speakerLabel?: string | null;
  readonly verifiedEmail?: string | null;
}

export interface DerivedSpeakerKey {
  readonly speakerExternalId: string;
  readonly speakerKeyKind: SpeakerKeyKind;
  readonly speakerLabel: string | null;
}

export interface SpeakerResolutionDecision {
  readonly speakerExternalId: string;
  readonly speakerKeyKind: SpeakerKeyKind;
  readonly speakerLabel: string | null;
  readonly participantId: string | null;
  readonly userId: string | null;
  readonly identityStatus: SpeakerIdentityStatus;
  readonly resolutionMethod: SpeakerResolutionMethod;
  readonly confidence: number;
  readonly matchedBy:
    'PROVIDER_ID' | 'VERIFIED_EMAIL' | 'NAME_SUGGESTION' | 'NONE';
  readonly candidateCount: number;
}

export type SpeakerCorrectionCommand =
  | Readonly<{
      action: 'VERIFY_PARTICIPANT';
      participantId: string;
      reason?: string | null;
    }>
  | Readonly<{
      action: 'MARK_UNRESOLVED';
      reason?: string | null;
    }>;

export type SpeakerCorrectionOutcome =
  | Readonly<{
      ok: true;
      identityStatus: 'VERIFIED' | 'UNRESOLVED';
      resolutionMethod: 'HUMAN_VERIFIED' | 'NONE';
      humanOverride: true;
      participantId: string | null;
      userId: string | null;
      confidence: number;
    }>
  | Readonly<{
      ok: false;
      reason:
        | 'INVALID_COMMAND'
        | 'PARTICIPANT_NOT_FOUND'
        | 'PARTICIPANT_MEETING_MISMATCH'
        | 'INTERNAL_PARTICIPANT_USER_MISSING';
    }>;

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    out += value[i];
  }
  return out;
}

function normalizeText(value: string): string {
  return stripControlChars(value).trim().replace(/\s+/g, ' ').toLowerCase();
}

export function deriveSpeakerExternalKey(
  input: ObservedSpeakerInput,
): DerivedSpeakerKey | null {
  const rawExternalId =
    typeof input.speakerExternalId === 'string'
      ? stripControlChars(input.speakerExternalId).trim()
      : '';
  const rawLabel =
    typeof input.speakerLabel === 'string'
      ? stripControlChars(input.speakerLabel).trim()
      : '';
  if (!rawExternalId && !rawLabel) return null;
  const speakerLabel = rawLabel ? rawLabel.slice(0, 256) : null;
  if (rawExternalId) {
    return Object.freeze({
      speakerExternalId: rawExternalId.slice(0, 256),
      speakerKeyKind: 'PROVIDER' as const,
      speakerLabel,
    });
  }
  const digest = createHash('sha256')
    .update(normalizeText(rawLabel))
    .digest('hex')
    .slice(0, 32);
  return Object.freeze({
    speakerExternalId: `label:${digest}`,
    speakerKeyKind: 'LABEL' as const,
    speakerLabel,
  });
}

/**
 * MW-017 (Master MW-015) Speaker Identity Policy.
 *
 * Strict identity separation:
 *   TranscriptSpeaker != MeetingParticipant != InternalUser != ExternalAccount.
 *
 * Automatic VERIFIED resolution is permitted ONLY on a unique trusted
 * providerParticipantId or unique verifiedEmail match. A display-name match
 * produces SUGGESTED (with userId = null) or AMBIGUOUS when multiple
 * participants match, and never fabricates a userId.
 */
export class SpeakerIdentityPolicy {
  resolveObserved(
    observed: ObservedSpeakerInput,
    participants: readonly MeetingParticipantFacts[],
  ): SpeakerResolutionDecision | null {
    const derived = deriveSpeakerExternalKey(observed);
    if (!derived) return null;

    if (derived.speakerKeyKind === 'PROVIDER') {
      const byProvider = participants.filter(
        (p) =>
          p.providerParticipantId !== null &&
          p.providerParticipantId === derived.speakerExternalId,
      );
      const [match] = byProvider;
      if (byProvider.length === 1 && match) {
        return Object.freeze({
          ...derived,
          participantId: match.id,
          userId: match.internal ? match.userId : null,
          identityStatus: 'VERIFIED',
          resolutionMethod: 'PROVIDER_ID',
          confidence: 1.0,
          matchedBy: 'PROVIDER_ID',
          candidateCount: 1,
        });
      }
      if (byProvider.length > 1) {
        return Object.freeze({
          ...derived,
          participantId: null,
          userId: null,
          identityStatus: 'AMBIGUOUS',
          resolutionMethod: 'NONE',
          confidence: 0,
          matchedBy: 'NONE',
          candidateCount: byProvider.length,
        });
      }
    }

    const verifiedEmail =
      typeof observed.verifiedEmail === 'string'
        ? stripControlChars(observed.verifiedEmail).trim().toLowerCase()
        : '';
    if (verifiedEmail) {
      const byEmail = participants.filter(
        (p) => p.email !== null && p.email.toLowerCase() === verifiedEmail,
      );
      const [match] = byEmail;
      if (byEmail.length === 1 && match) {
        return Object.freeze({
          ...derived,
          participantId: match.id,
          userId: match.internal ? match.userId : null,
          identityStatus: 'VERIFIED',
          resolutionMethod: 'VERIFIED_EMAIL',
          confidence: 0.98,
          matchedBy: 'VERIFIED_EMAIL',
          candidateCount: 1,
        });
      }
      if (byEmail.length > 1) {
        return Object.freeze({
          ...derived,
          participantId: null,
          userId: null,
          identityStatus: 'AMBIGUOUS',
          resolutionMethod: 'NONE',
          confidence: 0,
          matchedBy: 'NONE',
          candidateCount: byEmail.length,
        });
      }
    }

    if (derived.speakerLabel) {
      const targetName = normalizeText(derived.speakerLabel);
      const byName = participants.filter(
        (p) => normalizeText(p.displayName) === targetName,
      );
      const [suggestion] = byName;
      if (byName.length === 1 && suggestion) {
        // Display name alone may suggest a participant, NEVER verify or bind userId.
        return Object.freeze({
          ...derived,
          participantId: suggestion.id,
          userId: null,
          identityStatus: 'SUGGESTED',
          resolutionMethod: 'NAME_SUGGESTION',
          confidence: 0.6,
          matchedBy: 'NAME_SUGGESTION',
          candidateCount: 1,
        });
      }
      if (byName.length > 1) {
        return Object.freeze({
          ...derived,
          participantId: null,
          userId: null,
          identityStatus: 'AMBIGUOUS',
          resolutionMethod: 'NONE',
          confidence: 0,
          matchedBy: 'NONE',
          candidateCount: byName.length,
        });
      }
    }

    return Object.freeze({
      ...derived,
      participantId: null,
      userId: null,
      identityStatus: 'UNRESOLVED',
      resolutionMethod: 'NONE',
      confidence: 0,
      matchedBy: 'NONE',
      candidateCount: 0,
    });
  }

  evaluateCorrection(
    meetingId: string,
    command: SpeakerCorrectionCommand,
    participant: MeetingParticipantFacts | null,
  ): SpeakerCorrectionOutcome {
    if (!command || typeof command !== 'object') {
      return Object.freeze({ ok: false, reason: 'INVALID_COMMAND' });
    }
    if (command.action === 'MARK_UNRESOLVED') {
      return Object.freeze({
        ok: true,
        identityStatus: 'UNRESOLVED',
        resolutionMethod: 'NONE',
        humanOverride: true,
        participantId: null,
        userId: null,
        confidence: 0,
      });
    }
    if (command.action !== 'VERIFY_PARTICIPANT') {
      return Object.freeze({ ok: false, reason: 'INVALID_COMMAND' });
    }
    if (!participant) {
      return Object.freeze({ ok: false, reason: 'PARTICIPANT_NOT_FOUND' });
    }
    if (participant.meetingId !== meetingId) {
      return Object.freeze({
        ok: false,
        reason: 'PARTICIPANT_MEETING_MISMATCH',
      });
    }
    if (participant.internal && !participant.userId) {
      return Object.freeze({
        ok: false,
        reason: 'INTERNAL_PARTICIPANT_USER_MISSING',
      });
    }
    return Object.freeze({
      ok: true,
      identityStatus: 'VERIFIED',
      resolutionMethod: 'HUMAN_VERIFIED',
      humanOverride: true,
      participantId: participant.id,
      userId: participant.internal ? participant.userId : null,
      confidence: 1.0,
    });
  }
}
