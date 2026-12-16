import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

export type DuplicateSource = 'INTERNAL' | 'EXTERNAL_JIRA' | 'EXTERNAL_GITHUB';
export type DuplicateMatchKind = 'EXACT' | 'NORMALIZED' | 'EXTERNAL_EXACT';
export type DuplicateChoice = 'LINK_EXISTING' | 'CREATE_NEW' | 'KEEP_INTERNAL';

export interface TitleFingerprints {
  readonly exactFingerprint: string;
  readonly normalizedFingerprint: string;
}

export interface DuplicateDecisionInput {
  readonly choice: DuplicateChoice;
  readonly candidateRef?: string | null;
  readonly source?: DuplicateSource | null;
  readonly externalUrl?: string | null;
  readonly reason?: string | null;
}

export type DuplicateDecisionValidation =
  | Readonly<{
      ok: true;
      choice: DuplicateChoice;
      candidateRef: string | null;
      source: DuplicateSource;
      externalUrl: string | null;
      reason: string | null;
    }>
  | Readonly<{ ok: false; reason: string }>;

const JIRA_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripArabicDiacritics(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 0x0640 ||
      (code >= 0x064b && code <= 0x065f) ||
      code === 0x0670
    ) {
      continue;
    }
    out += value[i];
  }
  return out;
}

function isAllowedExternalHost(
  hostname: string,
  source: DuplicateSource,
): boolean {
  const host = hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isIP(host) !== 0 ||
    isIP(host.replace(/^\[|\]$/g, '')) !== 0
  ) {
    return false;
  }
  if (source === 'EXTERNAL_GITHUB') return host === 'github.com';
  if (source === 'EXTERNAL_JIRA') return JIRA_HOST.test(host);
  return false;
}

/**
 * Normalizes a title for exact/normalized duplicate detection (MW-021 approved
 * start policy; no unverified arbitrary fuzzy threshold). Preserves Arabic and
 * Latin letters and digits while collapsing case, punctuation, Arabic tatweel/
 * diacritics, and whitespace.
 */
export function normalizeDuplicateTitle(title: string): string {
  return stripArabicDiacritics(title.normalize('NFKC'))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function computeTitleFingerprints(
  title: string,
  commitmentKey: Uint8Array,
): TitleFingerprints {
  if (
    !(commitmentKey instanceof Uint8Array) ||
    commitmentKey.byteLength !== 32
  ) {
    throw new Error('duplicate-detection-key-invalid');
  }
  const key = Buffer.from(commitmentKey);
  const trimmed = title.trim();
  const normalized = normalizeDuplicateTitle(trimmed) || trimmed.toLowerCase();
  const exactFingerprint = createHmac('sha256', key)
    .update('meetwise-dup-exact-v1:' + trimmed)
    .digest('hex');
  const normalizedFingerprint = createHmac('sha256', key)
    .update('meetwise-dup-norm-v1:' + normalized)
    .digest('hex');
  return Object.freeze({ exactFingerprint, normalizedFingerprint });
}

export function validateDuplicateDecisionInput(
  input: DuplicateDecisionInput,
): DuplicateDecisionValidation {
  if (!input || typeof input !== 'object') {
    return Object.freeze({ ok: false, reason: 'INVALID_REQUEST' });
  }
  if (
    input.choice !== 'LINK_EXISTING' &&
    input.choice !== 'CREATE_NEW' &&
    input.choice !== 'KEEP_INTERNAL'
  ) {
    return Object.freeze({ ok: false, reason: 'INVALID_CHOICE' });
  }
  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    if (
      typeof input.reason !== 'string' ||
      input.reason.trim() === '' ||
      input.reason.trim().length > 256 ||
      hasControlChar(input.reason)
    ) {
      return Object.freeze({ ok: false, reason: 'INVALID_REASON' });
    }
    reason = input.reason.trim();
  }
  const source: DuplicateSource =
    input.source === 'EXTERNAL_JIRA' || input.source === 'EXTERNAL_GITHUB'
      ? input.source
      : 'INTERNAL';
  if (
    input.source !== undefined &&
    input.source !== null &&
    input.source !== 'INTERNAL' &&
    input.source !== 'EXTERNAL_JIRA' &&
    input.source !== 'EXTERNAL_GITHUB'
  ) {
    return Object.freeze({ ok: false, reason: 'INVALID_SOURCE' });
  }
  let candidateRef: string | null = null;
  if (input.candidateRef !== undefined && input.candidateRef !== null) {
    if (
      typeof input.candidateRef !== 'string' ||
      input.candidateRef.trim() === '' ||
      input.candidateRef !== input.candidateRef.trim() ||
      input.candidateRef.length > 512 ||
      hasControlChar(input.candidateRef)
    ) {
      return Object.freeze({ ok: false, reason: 'INVALID_CANDIDATE_REF' });
    }
    candidateRef = input.candidateRef;
  }
  let externalUrl: string | null = null;
  if (input.externalUrl !== undefined && input.externalUrl !== null) {
    if (
      typeof input.externalUrl !== 'string' ||
      !input.externalUrl.startsWith('https://') ||
      input.externalUrl.length > 2048 ||
      hasControlChar(input.externalUrl) ||
      /\s/.test(input.externalUrl)
    ) {
      return Object.freeze({ ok: false, reason: 'INVALID_EXTERNAL_URL' });
    }
    try {
      const parsed = new URL(input.externalUrl);
      if (
        parsed.protocol !== 'https:' ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.port !== '' ||
        parsed.search !== '' ||
        parsed.hash !== '' ||
        parsed.href.length > 2048 ||
        !isAllowedExternalHost(parsed.hostname, source)
      ) {
        return Object.freeze({ ok: false, reason: 'INVALID_EXTERNAL_URL' });
      }
      externalUrl = parsed.href;
    } catch {
      return Object.freeze({ ok: false, reason: 'INVALID_EXTERNAL_URL' });
    }
  }
  if (input.choice === 'LINK_EXISTING') {
    if (!candidateRef) {
      return Object.freeze({ ok: false, reason: 'CANDIDATE_REF_REQUIRED' });
    }
    if (source === 'INTERNAL' && externalUrl !== null) {
      return Object.freeze({ ok: false, reason: 'EXTERNAL_URL_UNEXPECTED' });
    }
  } else {
    if (candidateRef !== null) {
      return Object.freeze({ ok: false, reason: 'CANDIDATE_REF_UNEXPECTED' });
    }
    if (externalUrl !== null) {
      return Object.freeze({ ok: false, reason: 'EXTERNAL_URL_UNEXPECTED' });
    }
    if (source !== 'INTERNAL') {
      return Object.freeze({ ok: false, reason: 'SOURCE_UNEXPECTED' });
    }
  }
  return Object.freeze({
    ok: true,
    choice: input.choice,
    candidateRef,
    source,
    externalUrl,
    reason,
  });
}
