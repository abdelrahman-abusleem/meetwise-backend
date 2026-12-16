'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeDuplicateTitle,
  computeTitleFingerprints,
  validateDuplicateDecisionInput,
} = require('../../src/domain/duplicate-detection.policy.ts');

const keyA = Buffer.alloc(32, 0x11);
const keyB = Buffer.alloc(32, 0x22);

test('normalizes English, Arabic (diacritics/tatweel), and mixed technical titles deterministically', () => {
  assert.equal(
    normalizeDuplicateTitle('  Fix Auth-Session!!  Token Refresh '),
    'fix auth session token refresh',
  );
  assert.equal(
    normalizeDuplicateTitle('تَحديث  واجهة  API ـ لمراجعة الصلاحيات!'),
    normalizeDuplicateTitle('تحديث واجهة api لمراجعة الصلاحيات'),
  );
});

test('computes keyed HMAC-SHA256 exact and normalized fingerprints with zero plaintext', () => {
  const title1 = 'Fix OAuth Callback: PKCE Verifier!';
  const title2 = 'fix oauth callback pkce verifier';
  const fp1 = computeTitleFingerprints(title1, keyA);
  const fp2 = computeTitleFingerprints(title2, keyA);
  const fpOtherKey = computeTitleFingerprints(title1, keyB);

  assert.match(fp1.exactFingerprint, /^[a-f0-9]{64}$/);
  assert.match(fp1.normalizedFingerprint, /^[a-f0-9]{64}$/);
  assert.notEqual(fp1.exactFingerprint, fp2.exactFingerprint);
  assert.equal(fp1.normalizedFingerprint, fp2.normalizedFingerprint);
  assert.notEqual(fp1.normalizedFingerprint, fpOtherKey.normalizedFingerprint);
  assert.throws(() => computeTitleFingerprints(title1, Buffer.alloc(16)), /key-invalid/);
});

test('validates duplicate decision inputs strictly (WARN & CONFIRM / LINK_EXISTING)', () => {
  assert.deepEqual(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'https://company.atlassian.net/browse/PROJ-42',
      reason: 'Matches open sprint ticket',
    }),
    {
      ok: true,
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'https://company.atlassian.net/browse/PROJ-42',
      reason: 'Matches open sprint ticket',
    },
  );

  assert.equal(
    validateDuplicateDecisionInput({ choice: 'LINK_EXISTING' }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: '11111111-1111-4111-8111-111111111111',
      source: 'INTERNAL',
      externalUrl: 'https://example.invalid/item/1',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'http://insecure.example/PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'https://user:pass@company.atlassian.net/browse/PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'CREATE_NEW',
      reason: 'Distinct scope',
    }).ok,
    true,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'KEEP_INTERNAL',
      externalUrl: 'https://example.invalid/nope',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'CREATE_NEW',
      candidateRef: 'PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'KEEP_INTERNAL',
      source: 'EXTERNAL_JIRA',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'https://127.0.0.1/browse/PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'https://localhost/browse/PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl: 'https://evil.example/browse/PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'org/repo#42',
      source: 'EXTERNAL_GITHUB',
      externalUrl: 'https://github.com/org/repo/issues/42',
    }).ok,
    true,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'org/repo#42',
      source: 'EXTERNAL_GITHUB',
      externalUrl: 'https://company.atlassian.net/browse/PROJ-42',
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: 'PROJ-42',
      source: 'EXTERNAL_JIRA',
      externalUrl:
        'https://company.atlassian.net/browse/' + 'ت'.repeat(400),
    }).ok,
    false,
  );
  assert.equal(
    validateDuplicateDecisionInput({
      choice: 'CREATE_NEW',
      reason: 'bad\u0000reason',
    }).ok,
    false,
  );
});
