import type { BulkItemState } from '../../domain/approve-remaining.policy';
import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';
import type { BulkApprovalAdmission } from './postgres-bulk-approval.store';
import type { InternalApprovalAdmission } from './postgres-internal-approval.store';
import type {
  ProtectedReviewContent,
  ReviewContentPolicy,
  ReviewItemContext,
} from './protected-review-content';
import {
  PostgresReviewAuthorityStore,
  type ReviewAuthorityContext,
} from './postgres-review-authority.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface BulkReviewScope {
  authorize(read: Read, actor: ReviewAuthorityContext): Promise<boolean>;
  duplicateReady(
    read: Read,
    item: ReviewItemContext & { readonly expectedVersion: number },
  ): Promise<boolean>;
}
export const MAX_BULK_REVIEW_ITEMS = 100;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const INVALID = 'protected-bulk-approval-invalid';

// All rows in the meeting are locked before selecting the ready subset.
// The existing single-approval admission is still used during confirmation.
export function protectedBulkAdmission(
  content: ProtectedReviewContent,
  single: InternalApprovalAdmission,
  policy: ReviewContentPolicy,
  scope: BulkReviewScope,
): BulkApprovalAdmission {
  if (
    typeof content?.load !== 'function' ||
    typeof single?.authorize !== 'function' ||
    typeof single.snapshot !== 'function' ||
    typeof policy?.authorize !== 'function' ||
    typeof scope?.authorize !== 'function' ||
    typeof scope.duplicateReady !== 'function'
  )
    throw new Error(INVALID);
  const authority = new PostgresReviewAuthorityStore();
  const allowed = async (read: Read, actor: ReviewAuthorityContext) => {
    const facts = await authority.lockFacts(read, actor);
    return (
      facts?.role === 'APPROVER' &&
      facts.canReadTranscript &&
      (await scope.authorize(read, actor)) === true
    );
  };
  return {
    authorize: single.authorize.bind(single),
    snapshot: single.snapshot.bind(single),
    async loadLockedItems(read, actor) {
      if (!(await allowed(read, actor))) return null;
      const rows = await read.$queryRaw`
        SELECT id,status,item_version AS version,schema_fields_validated AS validated
        FROM analysis_items WHERE meeting_id=${actor.meetingId}::uuid
        ORDER BY id LIMIT ${MAX_BULK_REVIEW_ITEMS + 1} FOR UPDATE
      `;
      if (rows.length > MAX_BULK_REVIEW_ITEMS)
        throw new Error('bulk-approval-scope-too-large');
      const items: BulkItemState[] = [];
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new Error(INVALID);
        const row = raw as Record<string, unknown>;
        if (
          !id(row.id) ||
          typeof row.status !== 'string' ||
          !['PENDING', 'APPROVED', 'REJECTED', 'NEEDS_EDITS'].includes(
            row.status,
          ) ||
          typeof row.version !== 'number' ||
          !Number.isSafeInteger(row.version) ||
          row.version < 0 ||
          typeof row.validated !== 'boolean'
        )
          throw new Error(INVALID);
        const context = { ...actor, itemId: row.id };
        // Never return an identifier for an item outside current access.
        if ((await policy.authorize(read, context, 'APPROVE')) !== true)
          return null;
        let status = row.status;
        let duplicatePending = false;
        let contentFingerprint: string | undefined;
        if (status === 'PENDING') {
          const resolved = row.validated
            ? await content.load(read, actor.meetingId, row.id)
            : null;
          if (!resolved) {
            status = 'NEEDS_EDITS';
          } else {
            if (
              resolved.itemId !== row.id ||
              resolved.version !== row.version ||
              resolved.status !== row.status
            )
              throw new Error(INVALID);
            contentFingerprint = resolved.fingerprint;
            duplicatePending =
              (await scope.duplicateReady(read, {
                ...context,
                expectedVersion: row.version,
              })) !== true;
          }
        }
        items.push({
          id: row.id,
          status,
          itemVersion: row.version,
          duplicatePending,
          ...(contentFingerprint === undefined ? {} : { contentFingerprint }),
        });
      }
      if (!(await allowed(read, actor))) return null;
      return items;
    },
  };
}
