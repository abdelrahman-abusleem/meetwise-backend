import { BadRequestException } from '@nestjs/common';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const DISCLOSURE_MODES = new Set([
  'INVITE_AND_IN_MEETING_NOTICE',
  'EXPLICIT_HOST_AND_PARTICIPANT_NOTICE',
]);
const CONSENT_FIELDS = new Set([
  'action',
  'policyVersion',
  'jurisdiction',
  'disclosureMode',
  'reason',
]);
const STOP_FIELDS = new Set(['reason']);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0 && code <= 31) || code === 127) return true;
  }
  return false;
}

export function normalizeCaptureUuid(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('Invalid UUID');
  const normalized = value.trim().toLowerCase();
  if (!UUID.test(normalized)) throw new BadRequestException('Invalid UUID');
  return normalized;
}

export function parseCaptureIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw)) {
    throw new BadRequestException('Valid Idempotency-Key is required');
  }
  return raw;
}

export type ParsedConsentCommand =
  | Readonly<{
      action: 'GRANT';
      policyVersion: string;
      jurisdiction: string;
      disclosureMode: string;
      reason: string | null;
    }>
  | Readonly<{
      action: 'REVOKE';
      reason: string;
    }>;

export function parseConsentBody(body: unknown): ParsedConsentCommand {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Invalid capture consent payload');
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((k) => !CONSENT_FIELDS.has(k))) {
    throw new BadRequestException('Unexpected capture consent field');
  }
  if (record.action !== 'GRANT' && record.action !== 'REVOKE') {
    throw new BadRequestException('Invalid consent action');
  }
  let reason: string | null = null;
  if (record.reason !== undefined && record.reason !== null) {
    if (
      typeof record.reason !== 'string' ||
      record.reason.trim() === '' ||
      record.reason.trim().length > 500 ||
      hasControlChar(record.reason)
    ) {
      throw new BadRequestException('Invalid consent reason');
    }
    reason = record.reason.trim();
  }
  if (record.action === 'REVOKE') {
    // Reject unexpected GRANT-only fields on REVOKE so divergent payloads
    // never silently bypass validation or collide on payloadHash (P1-3).
    if (
      record.policyVersion !== undefined ||
      record.jurisdiction !== undefined ||
      record.disclosureMode !== undefined
    ) {
      throw new BadRequestException(
        'policyVersion, jurisdiction, and disclosureMode are not allowed on REVOKE',
      );
    }
    if (!reason) {
      throw new BadRequestException('Revoking capture consent requires reason');
    }
    return Object.freeze({ action: 'REVOKE' as const, reason });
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
  ) {
    throw new BadRequestException(
      'GRANT requires valid policyVersion, jurisdiction, and disclosureMode',
    );
  }
  return Object.freeze({
    action: 'GRANT' as const,
    policyVersion: record.policyVersion.trim(),
    jurisdiction: record.jurisdiction.trim(),
    disclosureMode: record.disclosureMode,
    reason,
  });
}

export function parseStopReason(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Invalid capture stop payload');
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((k) => !STOP_FIELDS.has(k))) {
    throw new BadRequestException('Unexpected capture stop field');
  }
  if (
    typeof record.reason !== 'string' ||
    record.reason.trim() === '' ||
    record.reason.trim().length > 1000 ||
    hasControlChar(record.reason)
  ) {
    throw new BadRequestException('Valid stop reason is required');
  }
  return record.reason.trim();
}
