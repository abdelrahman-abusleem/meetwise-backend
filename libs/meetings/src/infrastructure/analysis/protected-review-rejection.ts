import { randomUUID } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import { PostgresReviewAuthorityStore } from './postgres-review-authority.store';
import { PostgresReviewRejectionStore } from './postgres-review-rejection.store';
import type {
  ReviewContentPolicy,
  ReviewItemContext,
} from './protected-review-content';
import {
  ReviewRejectionEnvelope,
  requireRejectionBinding,
} from './review-rejection-envelope';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface ProtectedRejectionCommand extends ReviewItemContext {
  readonly expectedVersion: number;
  readonly reason: string;
}
const DENIED = 'review-rejection-not-authorized';
const CONFLICT = 'review-rejection-conflict';
const INVALID = 'review-rejection-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(INVALID);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(INVALID);
  return row as Record<string, unknown>;
}

// No client-selected reason reference. Reason encryption, rejection and audit
// commit together. A replay must authenticate the existing reason and actor.
export class ProtectedReviewRejection {
  private readonly authority = new PostgresReviewAuthorityStore();

  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly envelope: ReviewRejectionEnvelope,
    private readonly policy: ReviewContentPolicy,
    private readonly maxReasonBytes: number,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof envelope?.seal !== 'function' ||
      typeof envelope.open !== 'function' ||
      typeof policy?.authorize !== 'function' ||
      !Number.isSafeInteger(maxReasonBytes) ||
      maxReasonBytes < 1 ||
      maxReasonBytes > 16384
    )
      throw new Error(INVALID);
  }

  async reject(input: ProtectedRejectionCommand) {
    if (
      !input ||
      ![input.itemId, input.actorId, input.meetingId, input.familyId].every(
        id,
      ) ||
      !Number.isInteger(input.expectedVersion) ||
      input.expectedVersion < 0 ||
      input.expectedVersion > 2147483647 ||
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      Buffer.byteLength(input.reason, 'utf8') > this.maxReasonBytes
    )
      throw new Error(INVALID);
    const command = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      meetingId: input.meetingId,
      itemId: input.itemId,
      expectedVersion: input.expectedVersion,
      reason: input.reason,
    });
    return this.runner.$transaction(async (tx) => {
      const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
      const allowed = async () => {
        const facts = await this.authority.lockFacts(read, command);
        return (
          !!facts &&
          facts.canReadTranscript &&
          (await this.policy.authorize(read, command, 'REJECT')) === true
        );
      };
      if (!(await allowed())) throw new Error(DENIED);
      const item = one(
        await tx.$queryRaw`
          SELECT id,status,item_version AS "version" FROM analysis_items
          WHERE id=${command.itemId}::uuid AND meeting_id=${command.meetingId}::uuid FOR UPDATE
        `,
      );
      if (!item) throw new Error(DENIED);
      if (item.id !== command.itemId) throw new Error(INVALID);
      if (item.version !== command.expectedVersion) throw new Error(CONFLICT);
      const prior = one(
        await tx.$queryRaw`
          SELECT r.id,r.actor_id AS "actorId",r.item_version AS "version",
            r.reason_ref AS "reasonRef",c.encrypted_reason AS "encryptedReason"
          FROM review_rejections r LEFT JOIN review_rejection_contents c ON c.rejection_id=r.id
          WHERE r.item_id=${command.itemId}::uuid FOR SHARE OF r
        `,
      );
      if (prior) {
        if (
          item.status !== 'REJECTED' ||
          !id(prior.id) ||
          !id(prior.reasonRef) ||
          prior.actorId !== command.actorId ||
          prior.version !== command.expectedVersion ||
          !prior.encryptedReason
        )
          throw new Error(CONFLICT);
        const original = this.envelope.open(prior.encryptedReason, {
          itemId: command.itemId,
          actorId: command.actorId,
          expectedVersion: command.expectedVersion,
          reasonRef: prior.reasonRef,
        });
        if (original !== command.reason) throw new Error(CONFLICT);
        if (!(await allowed())) throw new Error(DENIED);
        return Object.freeze({
          kind: 'REPLAYED' as const,
          rejectionId: prior.id,
        });
      }
      const binding = Object.freeze({
        itemId: command.itemId,
        actorId: command.actorId,
        expectedVersion: command.expectedVersion,
        reasonRef: randomUUID(),
      });
      requireRejectionBinding(binding);
      const ciphertext = this.envelope.seal(command.reason, binding);
      // The existing state-machine store runs on this same transaction, not
      // a nested independent transaction. No plaintext or cipher is logged.
      const scoped: AnalysisRunSqlRunner = {
        $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v),
        $executeRaw: (q, ...v) => tx.$executeRaw(q, ...v),
        $transaction: (work) => work(tx),
      };
      const store = new PostgresReviewRejectionStore(scoped, {
        authorize: () => allowed(),
        verifyReason: (_read, request) =>
          Promise.resolve(
            request.reasonRef === binding.reasonRef &&
              this.envelope.open(ciphertext, binding) === command.reason,
          ),
      });
      const result = await store.reject({
        actorId: command.actorId,
        familyId: command.familyId,
        tokenVersion: command.tokenVersion,
        meetingId: command.meetingId,
        itemId: command.itemId,
        expectedVersion: command.expectedVersion,
        reasonRef: binding.reasonRef,
      });
      if (result.kind !== 'REJECTED') throw new Error(CONFLICT);
      const written = await tx.$executeRaw`
        INSERT INTO review_rejection_contents(rejection_id,encrypted_reason)
        VALUES(${result.rejectionId}::uuid,${JSON.stringify(ciphertext)}::jsonb)
      `;
      if (written !== 1) throw new Error(INVALID);
      if (!(await allowed())) throw new Error(DENIED);
      return result;
    });
  }
}
