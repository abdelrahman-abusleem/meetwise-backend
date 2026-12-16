'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SpeakerIdentityPolicy,
  deriveSpeakerExternalKey,
} = require('../../src/domain/speaker-identity.policy.ts');

const policy = new SpeakerIdentityPolicy();
const meetingId = '11111111-1111-1111-1111-111111111111';
const otherMeetingId = '22222222-2222-2222-2222-222222222222';
const aliceUserId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const aliceParticipant = {
  id: '33333333-3333-3333-3333-333333333333',
  meetingId,
  internal: true,
  userId: aliceUserId,
  displayName: 'Alice Engineer',
  email: 'alice@company.example',
  providerParticipantId: 'meet-user-101',
  speakerTrust: 'INTERNAL',
};
const guestParticipant = {
  id: '44444444-4444-4444-4444-444444444444',
  meetingId,
  internal: false,
  userId: null,
  displayName: 'Omar Prospect',
  email: 'omar@client.example',
  providerParticipantId: 'meet-guest-202',
  speakerTrust: 'EXTERNAL',
};

test('derives deterministic external key from provider ID or normalized label', () => {
  assert.equal(deriveSpeakerExternalKey({}), null);
  assert.deepEqual(
    deriveSpeakerExternalKey({
      speakerExternalId: '  spk-1 ',
      speakerLabel: 'Alice',
    }),
    { speakerExternalId: 'spk-1', speakerLabel: 'Alice' },
  );
  const a = deriveSpeakerExternalKey({ speakerLabel: '  Alice   Engineer ' });
  const b = deriveSpeakerExternalKey({ speakerLabel: 'alice engineer' });
  assert.equal(a.speakerExternalId, b.speakerExternalId);
  assert.match(a.speakerExternalId, /^label:[a-f0-9]{32}$/);
  assert.equal(a.speakerLabel, 'Alice   Engineer');
});

test('auto-verifies ONLY on unique provider ID or verified email; never fabricates userId for external guests', () => {
  const byProvider = policy.resolveObserved(
    { speakerExternalId: 'meet-user-101', speakerLabel: 'Unknown Label' },
    [aliceParticipant, guestParticipant],
  );
  assert.equal(byProvider.identityStatus, 'VERIFIED');
  assert.equal(byProvider.resolutionMethod, 'PROVIDER_ID');
  assert.equal(byProvider.participantId, aliceParticipant.id);
  assert.equal(byProvider.userId, aliceUserId);
  assert.equal(byProvider.confidence, 1.0);

  const guestMatch = policy.resolveObserved(
    { speakerExternalId: 'meet-guest-202', speakerLabel: 'Omar' },
    [aliceParticipant, guestParticipant],
  );
  assert.equal(guestMatch.identityStatus, 'VERIFIED');
  assert.equal(guestMatch.participantId, guestParticipant.id);
  assert.equal(guestMatch.userId, null);

  const byEmail = policy.resolveObserved(
    {
      speakerExternalId: 'spk-unseen',
      speakerLabel: 'Alice',
      verifiedEmail: 'ALICE@COMPANY.EXAMPLE',
    },
    [aliceParticipant],
  );
  assert.equal(byEmail.identityStatus, 'VERIFIED');
  assert.equal(byEmail.resolutionMethod, 'VERIFIED_EMAIL');
  assert.equal(byEmail.userId, aliceUserId);
});

test('display name alone produces SUGGESTED without binding userId, and multiple name matches produce AMBIGUOUS', () => {
  const suggested = policy.resolveObserved(
    { speakerLabel: '  alice engineer ' },
    [aliceParticipant, guestParticipant],
  );
  assert.equal(suggested.identityStatus, 'SUGGESTED');
  assert.equal(suggested.resolutionMethod, 'NAME_SUGGESTION');
  assert.equal(suggested.participantId, aliceParticipant.id);
  assert.equal(suggested.userId, null);
  assert.equal(suggested.confidence, 0.6);

  const secondAlice = {
    ...aliceParticipant,
    id: '55555555-5555-5555-5555-555555555555',
    providerParticipantId: 'meet-user-102',
    email: 'alice2@company.example',
  };
  const ambiguous = policy.resolveObserved(
    { speakerLabel: 'Alice Engineer' },
    [aliceParticipant, secondAlice],
  );
  assert.equal(ambiguous.identityStatus, 'AMBIGUOUS');
  assert.equal(ambiguous.resolutionMethod, 'NONE');
  assert.equal(ambiguous.participantId, null);
  assert.equal(ambiguous.userId, null);
  assert.equal(ambiguous.candidateCount, 2);

  const unknown = policy.resolveObserved(
    { speakerLabel: 'Non-Attendee Mentioned' },
    [aliceParticipant],
  );
  assert.equal(unknown.identityStatus, 'UNRESOLVED');
  assert.equal(unknown.participantId, null);
  assert.equal(unknown.userId, null);
});

test('human correction verifies same-meeting participant, clears on MARK_UNRESOLVED, and rejects cross-meeting links', () => {
  const verifiedInternal = policy.evaluateCorrection(
    meetingId,
    { action: 'VERIFY_PARTICIPANT', participantId: aliceParticipant.id },
    aliceParticipant,
  );
  assert.deepEqual(verifiedInternal, {
    ok: true,
    identityStatus: 'VERIFIED',
    resolutionMethod: 'HUMAN_VERIFIED',
    participantId: aliceParticipant.id,
    userId: aliceUserId,
    confidence: 1.0,
  });

  const verifiedExternal = policy.evaluateCorrection(
    meetingId,
    { action: 'VERIFY_PARTICIPANT', participantId: guestParticipant.id },
    guestParticipant,
  );
  assert.deepEqual(verifiedExternal, {
    ok: true,
    identityStatus: 'VERIFIED',
    resolutionMethod: 'HUMAN_VERIFIED',
    participantId: guestParticipant.id,
    userId: null,
    confidence: 1.0,
  });

  const cleared = policy.evaluateCorrection(
    meetingId,
    { action: 'MARK_UNRESOLVED', reason: 'Wrong speaker attribution' },
    null,
  );
  assert.deepEqual(cleared, {
    ok: true,
    identityStatus: 'UNRESOLVED',
    resolutionMethod: 'NONE',
    participantId: null,
    userId: null,
    confidence: 0,
  });

  assert.deepEqual(
    policy.evaluateCorrection(
      meetingId,
      { action: 'VERIFY_PARTICIPANT', participantId: aliceParticipant.id },
      { ...aliceParticipant, meetingId: otherMeetingId },
    ),
    { ok: false, reason: 'PARTICIPANT_MEETING_MISMATCH' },
  );
  assert.deepEqual(
    policy.evaluateCorrection(
      meetingId,
      { action: 'VERIFY_PARTICIPANT', participantId: 'missing' },
      null,
    ),
    { ok: false, reason: 'PARTICIPANT_NOT_FOUND' },
  );
});
