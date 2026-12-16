import { BadRequestException } from '@nestjs/common';
import {
  validateDuplicateDecisionInput,
  type DuplicateChoice,
  type DuplicateSource,
} from '../../../../../libs/meetings/src/domain/duplicate-detection.policy';

const DECISION_FIELDS = new Set([
  'choice',
  'candidateRef',
  'source',
  'externalUrl',
  'reason',
]);
const LINK_APPROVE_FIELDS = new Set([
  'choice',
  'expectedVersion',
  'candidateRef',
  'source',
  'externalUrl',
  'reason',
]);

export interface ParsedDuplicateDecisionBody {
  readonly choice: DuplicateChoice;
  readonly candidateRef: string | null;
  readonly source: DuplicateSource;
  readonly externalUrl: string | null;
  readonly reason: string | null;
}

export interface ParsedLinkExistingApprovalBody {
  readonly expectedVersion: number;
  readonly candidateRef: string;
  readonly source: DuplicateSource;
  readonly externalUrl: string | null;
  readonly reason: string | null;
}

function parseOptionalStringField(
  record: Record<string, unknown>,
  field: string,
): string | null {
  if (!Object.prototype.hasOwnProperty.call(record, field)) return null;
  const val = record[field];
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string') throw new BadRequestException();
  return val;
}

function parseOptionalSource(
  record: Record<string, unknown>,
): DuplicateSource | null {
  if (!Object.prototype.hasOwnProperty.call(record, 'source')) return null;
  const val = record.source;
  if (val === undefined || val === null) return null;
  if (
    val !== 'INTERNAL' &&
    val !== 'EXTERNAL_JIRA' &&
    val !== 'EXTERNAL_GITHUB'
  )
    throw new BadRequestException();
  return val;
}

export function parseDuplicateDecisionBody(
  body: unknown,
): ParsedDuplicateDecisionBody {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException();
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((k) => !DECISION_FIELDS.has(k)))
    throw new BadRequestException();
  if (
    record.choice !== 'LINK_EXISTING' &&
    record.choice !== 'CREATE_NEW' &&
    record.choice !== 'KEEP_INTERNAL'
  )
    throw new BadRequestException();
  const validated = validateDuplicateDecisionInput({
    choice: record.choice,
    candidateRef: parseOptionalStringField(record, 'candidateRef'),
    source: parseOptionalSource(record),
    externalUrl: parseOptionalStringField(record, 'externalUrl'),
    reason: parseOptionalStringField(record, 'reason'),
  });
  if (!validated.ok) throw new BadRequestException();
  return Object.freeze({
    choice: validated.choice,
    candidateRef: validated.candidateRef,
    source: validated.source,
    externalUrl: validated.externalUrl,
    reason: validated.reason,
  });
}

export function parseLinkExistingApprovalBody(
  input: Record<string, unknown>,
  expectedVersion: number,
): ParsedLinkExistingApprovalBody {
  if (Object.keys(input).some((k) => !LINK_APPROVE_FIELDS.has(k)))
    throw new BadRequestException();
  const validated = validateDuplicateDecisionInput({
    choice: 'LINK_EXISTING',
    candidateRef: parseOptionalStringField(input, 'candidateRef'),
    source: parseOptionalSource(input),
    externalUrl: parseOptionalStringField(input, 'externalUrl'),
    reason: parseOptionalStringField(input, 'reason'),
  });
  if (!validated.ok || !validated.candidateRef) throw new BadRequestException();
  return Object.freeze({
    expectedVersion,
    candidateRef: validated.candidateRef,
    source: validated.source,
    externalUrl: validated.externalUrl,
    reason: validated.reason,
  });
}
