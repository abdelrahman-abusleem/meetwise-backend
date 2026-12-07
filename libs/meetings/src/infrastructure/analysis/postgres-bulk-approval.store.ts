import { createHash, randomUUID } from 'node:crypto';
import type { BulkItemState } from '../../domain/approve-remaining.policy';
import {
  BulkApprovalPreview,
  type BulkApprovalFacts,
  type BulkPreviewConfirmation,
} from './bulk-approval-preview';
import {
  PostgresInternalApprovalStore,
  type InternalApprovalAdmission,
} from './postgres-internal-approval.store';
import {
  PostgresReviewAuthorityStore,
  type ReviewAuthorityContext,
} from './postgres-review-authority.store';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
// Trusted local binding, not client input. It must enforce the current purpose,
// eligibility, protected content scope and duplicate/evidence readiness, and
// lock the complete eligible source set (including exclusion candidates).
export interface BulkApprovalAdmission extends InternalApprovalAdmission {
  loadLockedItems(
    read: Read,
    context: ReviewAuthorityContext,
  ): Promise<readonly BulkItemState[] | null>;
}
export interface BulkApprovalReceipt {
  readonly requestId: string;
  readonly approvedItemIds: readonly string[];
  readonly alreadyApprovedItemIds: readonly string[];
  readonly excluded: readonly Readonly<{
    id: string;
    reason: 'ALREADY_APPROVED' | 'NOT_READY' | 'DUPLICATE_PENDING';
  }>[];
  readonly executionIds: readonly string[];
}
const INVALID = 'bulk-approval-invalid';
const DENIED = 'bulk-approval-not-authorized';
const CONFLICT = 'bulk-approval-conflict';
const CORRUPT = 'bulk-approval-corrupt';
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const hash = (v: string): string =>
  createHash('sha256').update(v).digest('hex');
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const r: unknown = rows[0];
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(CORRUPT);
  return r as Record<string, unknown>;
}
function ids(value: unknown, scope: ReadonlySet<string>): readonly string[] {
  if (!Array.isArray(value)) throw new Error(CORRUPT);
  const result: string[] = [];
  for (const entry of value as unknown[]) {
    if (!id(entry) || !scope.has(entry) || result.includes(entry))
      throw new Error(CORRUPT);
    result.push(entry);
  }
  return Object.freeze(result);
}
function receipt(
  value: unknown,
  scope: ReadonlySet<string>,
): BulkApprovalReceipt {
  const r = one([value]);
  if (
    !r ||
    !id(r.requestId) ||
    Object.keys(r).sort().join(',') !==
      'alreadyApprovedItemIds,approvedItemIds,excluded,executionIds,requestId' ||
    !Array.isArray(r.excluded) ||
    !Array.isArray(r.executionIds) ||
    r.executionIds.length !== 0
  )
    throw new Error(CORRUPT);
  const approvedItemIds = ids(r.approvedItemIds, scope),
    alreadyApprovedItemIds = ids(r.alreadyApprovedItemIds, scope);
  const excluded = Object.freeze(
    r.excluded.map((v: unknown) => {
      const item = one([v]);
      if (
        !item ||
        Object.keys(item).sort().join(',') !== 'id,reason' ||
        !id(item.id) ||
        !scope.has(item.id) ||
        (item.reason !== 'NOT_READY' &&
          item.reason !== 'DUPLICATE_PENDING' &&
          item.reason !== 'ALREADY_APPROVED')
      )
        throw new Error(CORRUPT);
      return Object.freeze({ id: item.id, reason: item.reason });
    }),
  );
  const seen = [
    ...approvedItemIds,
    ...alreadyApprovedItemIds,
    ...excluded.map((x) => x.id),
  ];
  if (new Set(seen).size !== seen.length) throw new Error(CORRUPT);
  return Object.freeze({
    requestId: r.requestId,
    approvedItemIds,
    alreadyApprovedItemIds,
    excluded,
    executionIds: Object.freeze([]),
  });
}

// Internal-only candidate; execution rows, HTTP and concrete content admission
// remain separate. The batch and its receipt use one transaction, never nested.
export class PostgresBulkApprovalStore {
  private readonly authority = new PostgresReviewAuthorityStore();
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly previewer: BulkApprovalPreview,
    private readonly admission: BulkApprovalAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !previewer ||
      typeof previewer.issue !== 'function' ||
      typeof previewer.confirm !== 'function' ||
      !admission ||
      typeof admission.loadLockedItems !== 'function' ||
      typeof admission.authorize !== 'function' ||
      typeof admission.snapshot !== 'function'
    )
      throw new Error(INVALID);
  }
  async preview(context: ReviewAuthorityContext) {
    const actor = this.actor(context);
    return this.runner.$transaction(async (tx) => {
      const facts = await this.facts(tx, actor);
      return this.previewer.issue(actor, facts, await this.now(tx));
    });
  }
  async confirm(
    context: ReviewAuthorityContext,
    input: BulkPreviewConfirmation,
  ): Promise<BulkApprovalReceipt> {
    const actor = this.actor(context);
    if (
      !input ||
      typeof input.token !== 'string' ||
      input.token.length > 100 ||
      !Array.isArray(input.acceptedIds) ||
      !input.acceptedIds.every(id) ||
      new Set(input.acceptedIds).size !== input.acceptedIds.length ||
      typeof input.confirmPartial !== 'boolean' ||
      typeof input.idempotencyKey !== 'string' ||
      !input.idempotencyKey.trim() ||
      input.idempotencyKey.length > 128
    )
      throw new Error(INVALID);
    const request = Object.freeze({
      token: input.token,
      acceptedIds: Object.freeze([...input.acceptedIds].sort()),
      confirmPartial: input.confirmPartial,
      idempotencyKey: input.idempotencyKey,
    });
    const key = hash(
      JSON.stringify([
        'bulk-approval-v1',
        actor.meetingId,
        actor.actorId,
        request.idempotencyKey,
      ]),
    );
    const digest = hash(
      JSON.stringify([
        actor.familyId,
        actor.tokenVersion,
        request.token,
        request.acceptedIds,
        request.confirmPartial,
      ]),
    );
    return this.runner.$transaction(async (tx) => {
      const facts = await this.facts(tx, actor);
      const scope = new Set(facts.items.map((x) => x.id));
      const existing = one(
        await tx.$queryRaw`SELECT id,request_digest AS digest,result FROM bulk_approval_receipts WHERE meeting_id=${actor.meetingId}::uuid AND actor_id=${actor.actorId}::uuid AND request_hash=${key} FOR UPDATE`,
      );
      if (existing) {
        if (existing.digest !== digest) throw new Error(CONFLICT);
        const result = receipt(existing.result, scope);
        if (result.requestId !== existing.id) throw new Error(CORRUPT);
        return result;
      }
      const plan = this.previewer.confirm(
        actor,
        facts,
        await this.now(tx),
        request,
      );
      const single = new PostgresInternalApprovalStore(
        {
          $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v),
          $executeRaw: (q, ...v) => tx.$executeRaw(q, ...v),
          $transaction: (work) => work(tx),
        },
        this.admission,
      );
      for (const itemId of [...plan.approvedItemIds].sort()) {
        const item = facts.items.find((x) => x.id === itemId);
        if (!item) throw new Error(CORRUPT);
        const result = await single.approve({
          ...actor,
          itemId,
          expectedVersion: item.itemVersion,
          choice: 'KEEP_INTERNAL',
          requestHash: hash(JSON.stringify([key, itemId])),
          requestDigest: hash(
            JSON.stringify([digest, itemId, item.itemVersion]),
          ),
        });
        if (result.kind !== 'APPROVED') throw new Error(CONFLICT);
      }
      // Expiry may occur during admission/snapshot checks; abort the entire batch.
      this.previewer.confirm(actor, facts, await this.now(tx), request);
      if ((await this.authority.lockFacts(tx, actor))?.role !== 'APPROVER')
        throw new Error(DENIED);
      const result = receipt(
        {
          requestId: randomUUID(),
          approvedItemIds: plan.approvedItemIds,
          alreadyApprovedItemIds: plan.alreadyApprovedItemIds,
          excluded: plan.excluded,
          executionIds: [],
        },
        scope,
      );
      const count =
        await tx.$executeRaw`INSERT INTO bulk_approval_receipts(id,meeting_id,actor_id,request_hash,request_digest,result) VALUES(${result.requestId}::uuid,${actor.meetingId}::uuid,${actor.actorId}::uuid,${key},${digest},${JSON.stringify(result)}::jsonb)`;
      if (count !== 1) throw new Error(CORRUPT);
      return result;
    });
  }
  private actor(context: ReviewAuthorityContext): ReviewAuthorityContext {
    if (
      !context ||
      ![context.actorId, context.familyId, context.meetingId].every(id) ||
      !Number.isSafeInteger(context.tokenVersion) ||
      context.tokenVersion < 0
    )
      throw new Error(INVALID);
    return Object.freeze({
      actorId: context.actorId,
      familyId: context.familyId,
      meetingId: context.meetingId,
      tokenVersion: context.tokenVersion,
    });
  }
  private async facts(
    tx: AnalysisRunSqlClient,
    context: ReviewAuthorityContext,
  ): Promise<BulkApprovalFacts> {
    const authority = await this.authority.lockFacts(tx, context);
    if (authority?.role !== 'APPROVER') throw new Error(DENIED);
    const meeting = one(
      await tx.$queryRaw`SELECT id,version FROM meetings WHERE id=${context.meetingId}::uuid FOR UPDATE`,
    );
    if (
      !meeting ||
      meeting.id !== context.meetingId ||
      typeof meeting.version !== 'number' ||
      !Number.isSafeInteger(meeting.version) ||
      meeting.version < 0
    )
      throw new Error(CORRUPT);
    const selected = await this.admission.loadLockedItems(
      { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) },
      context,
    );
    if (!selected) throw new Error(DENIED);
    const items: BulkItemState[] = [];
    const seen = new Set<string>();
    for (const candidate of [...selected].sort((a, b) =>
      a.id.localeCompare(b.id),
    )) {
      if (
        !candidate ||
        !id(candidate.id) ||
        seen.has(candidate.id) ||
        typeof candidate.duplicatePending !== 'boolean' ||
        (candidate.contentFingerprint !== undefined &&
          !/^[a-f0-9]{64}$/.test(candidate.contentFingerprint))
      )
        throw new Error(CORRUPT);
      seen.add(candidate.id);
      const stored = one(
        await tx.$queryRaw`SELECT id,status,item_version AS version,schema_fields_validated AS validated FROM analysis_items WHERE id=${candidate.id}::uuid AND meeting_id=${context.meetingId}::uuid FOR UPDATE`,
      );
      if (
        !stored ||
        stored.id !== candidate.id ||
        stored.version !== candidate.itemVersion ||
        !['PENDING', 'NEEDS_EDITS', 'REJECTED', 'APPROVED'].includes(
          stored.status as string,
        ) ||
        typeof stored.validated !== 'boolean' ||
        (stored.status !== candidate.status &&
          !(stored.status === 'PENDING' && candidate.status === 'NEEDS_EDITS'))
      )
        throw new Error(CORRUPT);
      let status = candidate.status;
      if (status === 'PENDING') {
        const evidence =
          await tx.$queryRaw`SELECT id,verification_status AS status FROM item_evidence WHERE item_id=${candidate.id}::uuid ORDER BY id FOR UPDATE`;
        if (
          !stored.validated ||
          !evidence.length ||
          !evidence.every((v) => one([v])?.status === 'VERIFIED')
        )
          status = 'NEEDS_EDITS';
      }
      items.push(
        Object.freeze({
          id: candidate.id,
          itemVersion: candidate.itemVersion,
          status,
          duplicatePending: candidate.duplicatePending,
          ...(candidate.contentFingerprint === undefined
            ? {}
            : { contentFingerprint: candidate.contentFingerprint }),
        }),
      );
    }
    // Recheck session after potentially blocking source locks, including replay.
    if ((await this.authority.lockFacts(tx, context))?.role !== 'APPROVER')
      throw new Error(DENIED);
    return {
      meetingKind: authority.meetingKind,
      meetingVersion: meeting.version,
      authorized: true,
      items,
    };
  }
  private async now(tx: AnalysisRunSqlClient): Promise<number> {
    const clock = one(
      await tx.$queryRaw`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::text AS ms`,
    );
    if (!clock || typeof clock.ms !== 'string' || !/^\d+$/.test(clock.ms))
      throw new Error(CORRUPT);
    const value = Number(clock.ms);
    if (!Number.isSafeInteger(value)) throw new Error(CORRUPT);
    return value;
  }
}
