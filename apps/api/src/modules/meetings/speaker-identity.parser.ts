import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@meetwise/infrastructure/database';
import type { SpeakerCorrectionCommand } from '../../../../../libs/meetings/src/domain/speaker-identity.policy';
import type { SpeakerCursor } from '../../../../../libs/meetings/src/infrastructure/speaker/postgres-speaker-identity.repository';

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
const CURSOR_FIELDS = new Set(['createdAt', 'id']);
const MAX_VERSION = 2147483647;

export interface ParsedParticipantInput {
  readonly internal: boolean;
  readonly userId: string | null;
  readonly displayName: string;
  readonly email: string | null;
  readonly providerParticipantId: string | null;
}

export interface ParsedListQuery {
  readonly limit: number;
  readonly cursor: SpeakerCursor | null;
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeUuid(
  value: unknown,
  message = 'Invalid UUID',
): string {
  if (typeof value !== 'string') throw new BadRequestException(message);
  const normalized = value.trim().toLowerCase();
  if (!UUID.test(normalized)) throw new BadRequestException(message);
  return normalized;
}

export function parseOptionalIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw))
    throw new BadRequestException('Invalid Idempotency-Key header');
  return raw;
}

export function parseRequiredIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY.test(raw))
    throw new BadRequestException(
      'Valid Idempotency-Key and quoted If-Match are required',
    );
  return raw;
}

export function parseIfMatchVersion(raw: unknown): number {
  if (typeof raw !== 'string' || !IF_MATCH.test(raw))
    throw new BadRequestException(
      'Valid Idempotency-Key and quoted If-Match are required',
    );
  const expectedVersion = Number(raw.slice(1, -1));
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion >= MAX_VERSION
  )
    throw new BadRequestException('Invalid speaker mapping version');
  return expectedVersion;
}

export function parseParticipantBody(body: unknown): ParsedParticipantInput {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException('Invalid participant payload');
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!PARTICIPANT_FIELDS.has(key))
      throw new BadRequestException('Unexpected participant field');
  }
  const has = (key: string) =>
    Object.prototype.hasOwnProperty.call(record, key);
  if (!has('internal') || typeof record.internal !== 'boolean')
    throw new BadRequestException('internal boolean is required');
  const internal = record.internal;

  let userId: string | null = null;
  if (internal) {
    if (!has('userId'))
      throw new BadRequestException(
        'Internal participant requires a valid userId',
      );
    userId = normalizeUuid(
      record.userId,
      'Internal participant requires a valid userId',
    );
  } else if (
    has('userId') &&
    record.userId !== undefined &&
    record.userId !== null
  ) {
    throw new BadRequestException(
      'External participant must not specify userId',
    );
  }

  let displayName = '';
  if (has('displayName') && record.displayName !== undefined) {
    if (
      typeof record.displayName !== 'string' ||
      record.displayName.trim() === '' ||
      record.displayName.trim().length > 200 ||
      hasControlChar(record.displayName)
    )
      throw new BadRequestException('Invalid displayName');
    displayName = record.displayName.trim();
  } else if (!internal) {
    throw new BadRequestException('External participant requires displayName');
  }

  let email: string | null = null;
  if (has('email') && record.email !== undefined && record.email !== null) {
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
    has('providerParticipantId') &&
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

  return Object.freeze({
    internal,
    userId,
    displayName,
    email,
    providerParticipantId,
  });
}

export function parseCorrectionBody(body: unknown): SpeakerCorrectionCommand {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException('Invalid speaker correction payload');
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CORRECTION_FIELDS.has(key))
      throw new BadRequestException('Unexpected speaker correction field');
  }
  const has = (key: string) =>
    Object.prototype.hasOwnProperty.call(record, key);

  let reason: string | null = null;
  if (has('reason') && record.reason !== undefined && record.reason !== null) {
    if (
      typeof record.reason !== 'string' ||
      record.reason.trim() === '' ||
      record.reason.trim().length > 256 ||
      hasControlChar(record.reason)
    )
      throw new BadRequestException('Invalid correction reason');
    reason = record.reason.trim();
  }

  if (has('action') && record.action === 'MARK_UNRESOLVED') {
    if (
      has('participantId') &&
      record.participantId !== undefined &&
      record.participantId !== null
    )
      throw new BadRequestException(
        'MARK_UNRESOLVED must not supply participantId',
      );
    return Object.freeze({ action: 'MARK_UNRESOLVED', reason });
  }

  if (has('action') && record.action === 'VERIFY_PARTICIPANT') {
    if (!has('participantId'))
      throw new BadRequestException(
        'VERIFY_PARTICIPANT requires a valid participantId',
      );
    const participantId = normalizeUuid(
      record.participantId,
      'VERIFY_PARTICIPANT requires a valid participantId',
    );
    return Object.freeze({
      action: 'VERIFY_PARTICIPANT',
      participantId,
      reason,
    });
  }

  throw new BadRequestException('Unsupported speaker correction action');
}

export function parseListQuery(
  limitRaw?: unknown,
  cursorRaw?: unknown,
): ParsedListQuery {
  let limit = 50;
  if (limitRaw !== undefined && limitRaw !== null && limitRaw !== '') {
    if (typeof limitRaw === 'number') {
      if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100)
        throw new BadRequestException('Invalid pagination limit');
      limit = limitRaw;
    } else if (typeof limitRaw === 'string') {
      if (!/^[1-9]\d{0,2}$/.test(limitRaw.trim()))
        throw new BadRequestException('Invalid pagination limit');
      const parsed = Number(limitRaw.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100)
        throw new BadRequestException('Invalid pagination limit');
      limit = parsed;
    } else {
      throw new BadRequestException('Invalid pagination limit');
    }
  }

  let cursor: SpeakerCursor | null = null;
  if (cursorRaw !== undefined && cursorRaw !== null && cursorRaw !== '') {
    if (
      typeof cursorRaw !== 'string' ||
      cursorRaw.length > 256 ||
      !/^[A-Za-z0-9_-]+$/.test(cursorRaw)
    )
      throw new BadRequestException('Invalid pagination cursor');
    try {
      const decoded: unknown = JSON.parse(
        Buffer.from(cursorRaw, 'base64url').toString('utf8'),
      );
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
        throw new Error('bad-cursor');
      const obj = decoded as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        if (!CURSOR_FIELDS.has(key)) throw new Error('bad-cursor');
      }
      if (typeof obj.createdAt !== 'string' || typeof obj.id !== 'string')
        throw new Error('bad-cursor');
      const createdAt = new Date(obj.createdAt);
      if (
        Number.isNaN(createdAt.getTime()) ||
        createdAt.toISOString() !== obj.createdAt
      )
        throw new Error('bad-cursor');
      const id = normalizeUuid(obj.id, 'Invalid pagination cursor');
      cursor = Object.freeze({ createdAt, id });
    } catch {
      throw new BadRequestException('Invalid pagination cursor');
    }
  }

  return Object.freeze({ limit, cursor });
}

export function encodeSpeakerCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

export function isUniqueViolation(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') return true;
    const meta = error.meta;
    if (meta?.code === '23505') return true;
    const adapter = meta?.driverAdapterError as
      { cause?: { originalCode?: unknown } } | undefined;
    if (adapter?.cause?.originalCode === '23505') return true;
  }
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (code === '23505') return true;
  }
  return false;
}
