import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ApproveRemainingPolicy,
  type BulkItemState,
  type BulkPreviewOutcome,
  type BulkConfirmOutcome,
} from '../../domain/approve-remaining.policy';
import type { ReviewAuthorityContext } from './postgres-review-authority.store';

export interface BulkApprovalFacts {
  readonly meetingKind: string;
  readonly meetingVersion: number;
  readonly authorized: boolean;
  readonly items: readonly BulkItemState[];
}
export interface BulkPreviewConfirmation {
  readonly token: string;
  readonly acceptedIds: readonly string[];
  readonly confirmPartial: boolean;
  readonly idempotencyKey: string;
}
const INVALID = 'bulk-preview-invalid';
const STALE = 'bulk-preview-stale';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const isArray = (value: unknown): boolean => Array.isArray(value);
const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// Local, authenticated preview token. No approval or persistence occurs here.
// Callers must obtain complete, purpose-authorized facts and database time
// inside the transaction that will persist confirmation and its receipt.
export class BulkApprovalPreview {
  private readonly policy = new ApproveRemainingPolicy();
  private readonly key: Buffer;
  constructor(
    key: Uint8Array,
    private readonly ttlMs: number,
  ) {
    if (
      !(key instanceof Uint8Array) ||
      key.length < 32 ||
      !version(ttlMs) ||
      ttlMs === 0
    )
      throw new Error(INVALID);
    this.key = Buffer.from(key);
  }

  issue(
    context: ReviewAuthorityContext,
    facts: BulkApprovalFacts,
    nowMs: number,
  ): Readonly<{
    token: string;
    preview: BulkPreviewOutcome;
    expiresAtMs: number;
  }> {
    const snapshot = this.snapshot(context, facts, nowMs);
    const expiresAtMs = nowMs + this.ttlMs;
    if (!version(expiresAtMs)) throw new Error(INVALID);
    const stamp = `${nowMs}.${expiresAtMs}`;
    return Object.freeze({
      token: `${stamp}.${this.sign(stamp, snapshot.canonical)}`,
      preview: snapshot.preview,
      expiresAtMs,
    });
  }

  confirm(
    context: ReviewAuthorityContext,
    facts: BulkApprovalFacts,
    nowMs: number,
    request: BulkPreviewConfirmation,
  ): BulkConfirmOutcome {
    if (
      !request ||
      typeof request.token !== 'string' ||
      !isArray(request.acceptedIds) ||
      !request.acceptedIds.every(isId) ||
      typeof request.confirmPartial !== 'boolean' ||
      typeof request.idempotencyKey !== 'string' ||
      !request.idempotencyKey.trim() ||
      request.idempotencyKey.length > 128
    )
      throw new Error(INVALID);
    const match = /^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.([0-9a-f]{64})$/.exec(
      request.token,
    );
    if (!match || typeof match[3] !== 'string') throw new Error(INVALID);
    const issued = Number(match[1]),
      expires = Number(match[2]);
    if (
      !version(issued) ||
      !version(expires) ||
      expires - issued !== this.ttlMs ||
      nowMs < issued ||
      nowMs >= expires
    )
      throw new Error(STALE);
    const snapshot = this.snapshot(context, facts, nowMs);
    const expected = this.sign(`${issued}.${expires}`, snapshot.canonical);
    if (
      !timingSafeEqual(
        Buffer.from(expected, 'hex'),
        Buffer.from(match[3], 'hex'),
      )
    )
      throw new Error(STALE);
    const preview = snapshot.preview;
    const decision = this.policy.confirm({
      command: 'CONFIRM_REMAINING',
      meetingKind: facts.meetingKind,
      approverAuthorizedAtWriteTime: true,
      expectedMeetingVersion: preview.meetingVersion,
      currentMeetingVersion: facts.meetingVersion,
      previewMeetingVersion: preview.meetingVersion,
      previewItems: snapshot.items,
      previewReadyItems: snapshot.items
        .filter((item) => preview.readyItemIds.includes(item.id))
        .map(({ id, itemVersion }) => ({ id, itemVersion })),
      items: snapshot.items,
      previewFingerprint: preview.fingerprint,
      confirmFingerprint: preview.fingerprint,
      acceptedIds: [...request.acceptedIds],
      confirmPartial: request.confirmPartial,
      idempotencyKeyProvided: true,
      generateExecution: false,
    });
    if (!decision.ok) throw new Error(`bulk-preview-${decision.reason}`);
    return decision;
  }

  private snapshot(
    context: ReviewAuthorityContext,
    facts: BulkApprovalFacts,
    nowMs: number,
  ) {
    if (
      !context ||
      ![context.actorId, context.familyId, context.meetingId].every(isId) ||
      !version(context.tokenVersion) ||
      !version(nowMs) ||
      !facts ||
      !version(facts.meetingVersion) ||
      !isArray(facts.items)
    )
      throw new Error(INVALID);
    if (facts.authorized !== true)
      throw new Error('bulk-preview-not-authorized');
    const items = facts.items
      .map((item) => {
        if (
          !item ||
          !isId(item.id) ||
          !version(item.itemVersion) ||
          typeof item.duplicatePending !== 'boolean' ||
          (item.contentFingerprint !== undefined &&
            !/^[a-f0-9]{64}$/.test(item.contentFingerprint))
        )
          throw new Error(INVALID);
        return {
          id: item.id,
          itemVersion: item.itemVersion,
          status: item.status,
          duplicatePending: item.duplicatePending,
          ...(item.contentFingerprint === undefined
            ? {}
            : { contentFingerprint: item.contentFingerprint }),
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const preview = this.policy.preview({
      command: 'PREVIEW_REMAINING',
      meetingKind: facts.meetingKind,
      currentMeetingVersion: facts.meetingVersion,
      approverAuthorizedAtWriteTime: true,
      items,
    });
    if (!preview.ok) throw new Error(`bulk-preview-${preview.reason}`);
    const canonical = JSON.stringify([
      'internal-bulk-v1',
      context.actorId,
      context.familyId,
      context.tokenVersion,
      context.meetingId,
      facts.meetingKind,
      facts.meetingVersion,
      items,
    ]);
    return { canonical, preview, items };
  }

  private sign(stamp: string, canonical: string): string {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([stamp, canonical]))
      .digest('hex');
  }
}
