import { randomUUID } from 'node:crypto';
import { AnalysisReviewPolicy } from '../../domain/analysis-review.policy';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

export interface ReviewEditCommand {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly meetingId: string;
  readonly itemId: string;
  readonly expectedVersion: number;
  readonly patchRef: string;
}
interface ReviewEditIdentity {
  readonly itemId: string;
  readonly meetingId: string;
  readonly runId: string;
  readonly version: number;
  readonly titleRef: string;
  readonly bodyRef: string;
}
// Local trusted ports must revalidate and lock the session, reviewer grant and
// content rights; resolve the immutable patch and snapshot for this exact item
// version and validate revised fields against its pinned schema and evidence.
// The edit does not change evidence or upgrade its verification status.
export interface ReviewEditAdmission {
  authorize(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    command: ReviewEditCommand,
  ): Promise<boolean>;
  resolve(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    command: ReviewEditCommand,
    item: ReviewEditIdentity,
  ): Promise<{
    readonly titleRef: string;
    readonly bodyRef: string;
    readonly snapshotRef: string;
    readonly schemaFieldsValidated: boolean;
  } | null>;
}
export type ReviewEditResult = Readonly<{
  itemId: string;
  version: number;
  revisionId: string;
}>;
const INVALID = 'review-edit-invalid';
const DENIED = 'review-edit-not-authorized';
const CONFLICT = 'review-edit-conflict';
const CORRUPT = 'review-edit-corrupt';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const id = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const version = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const r: unknown = rows[0];
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(CORRUPT);
  return r as Record<string, unknown>;
}

// Pending/needs-edits revisions only. Post-approval corrections require a
// separate new-approval-revision workflow; never overwrite an approved item.
export class PostgresReviewRevisionStore {
  private readonly policy = new AnalysisReviewPolicy();
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly admission: ReviewEditAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.authorize !== 'function' ||
      typeof admission.resolve !== 'function'
    )
      throw new Error(INVALID);
  }

  async edit(input: ReviewEditCommand): Promise<ReviewEditResult> {
    if (
      !input ||
      ![
        input.actorId,
        input.familyId,
        input.meetingId,
        input.itemId,
        input.patchRef,
      ].every(id) ||
      !version(input.tokenVersion) ||
      !version(input.expectedVersion) ||
      input.expectedVersion === 2147483647
    )
      throw new Error(INVALID);
    const command = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      meetingId: input.meetingId,
      itemId: input.itemId,
      expectedVersion: input.expectedVersion,
      patchRef: input.patchRef,
    });
    return this.runner.$transaction(async (tx) => {
      const read = {
        $queryRaw: (q: TemplateStringsArray, ...v: readonly unknown[]) =>
          tx.$queryRaw(q, ...v),
      };
      if ((await this.admission.authorize(read, command)) !== true)
        throw new Error(DENIED);
      const current = one(
        await tx.$queryRaw`
        SELECT id, meeting_id AS "meetingId", run_id AS "runId", item_version AS "version", status,
          title_encrypted_ref AS "titleRef", body_encrypted_ref AS "bodyRef"
        FROM analysis_items WHERE id=${command.itemId}::uuid AND meeting_id=${command.meetingId}::uuid FOR UPDATE
      `,
      );
      if (!current) throw new Error(DENIED);
      if (
        current.id !== command.itemId ||
        current.meetingId !== command.meetingId ||
        !id(current.runId) ||
        !version(current.version) ||
        !id(current.titleRef) ||
        !id(current.bodyRef)
      )
        throw new Error(CORRUPT);
      if (current.status !== 'PENDING' && current.status !== 'NEEDS_EDITS')
        throw new Error(CONFLICT);
      const decision = this.policy.evaluate({
        command: 'REVIEW_EDIT',
        itemStatus: current.status,
        reviewerAuthorized: true,
        accessVerified: true,
        currentItemVersion: current.version,
        expectedItemVersion: command.expectedVersion,
        reviewRevisionRecorded: true,
      });
      if (!decision.ok || !decision.itemVersionBumped)
        throw new Error(CONFLICT);
      // Keep the exact evidence set stable while the trusted resolver verifies it.
      await tx.$queryRaw`SELECT id FROM item_evidence WHERE item_id=${command.itemId}::uuid ORDER BY id FOR UPDATE`;
      const item = Object.freeze({
        itemId: command.itemId,
        meetingId: command.meetingId,
        runId: current.runId,
        version: current.version,
        titleRef: current.titleRef,
        bodyRef: current.bodyRef,
      });
      const resolved = await this.admission.resolve(read, command, item);
      if (
        !resolved ||
        !id(resolved.titleRef) ||
        !id(resolved.bodyRef) ||
        !id(resolved.snapshotRef) ||
        typeof resolved.schemaFieldsValidated !== 'boolean'
      )
        throw new Error('review-edit-snapshot-unverified');
      const next = current.version + 1,
        revisionId = randomUUID();
      const count = await tx.$executeRaw`
        INSERT INTO review_revisions(id,item_id,version,editor_id,snapshot_ref)
        VALUES(${revisionId}::uuid,${command.itemId}::uuid,${next},${command.actorId}::uuid,${resolved.snapshotRef}::uuid)
      `;
      if (count !== 1) throw new Error(CORRUPT);
      const updated = await tx.$executeRaw`
        UPDATE analysis_items SET item_version=${next},title_encrypted_ref=${resolved.titleRef},body_encrypted_ref=${resolved.bodyRef},schema_fields_validated=${resolved.schemaFieldsValidated}
        WHERE id=${command.itemId}::uuid AND meeting_id=${command.meetingId}::uuid AND item_version=${current.version} AND status=${current.status}
      `;
      if (updated !== 1) throw new Error(CORRUPT);
      return Object.freeze({
        itemId: command.itemId,
        version: next,
        revisionId,
      });
    });
  }
}
