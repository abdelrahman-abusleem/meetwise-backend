import { randomUUID } from 'node:crypto';
import { AnalysisReviewPolicy } from '../../domain/analysis-review.policy';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

export interface ReviewRejectionCommand {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly meetingId: string;
  readonly itemId: string;
  readonly expectedVersion: number;
  readonly reasonRef: string;
}
type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
// Implementations must lock and revalidate session, reviewer/approver assignment
// and content access, and authenticate the reason reference against this command.
export interface ReviewRejectionAdmission {
  authorize(read: Read, command: ReviewRejectionCommand): Promise<boolean>;
  verifyReason(read: Read, command: ReviewRejectionCommand): Promise<boolean>;
}
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const version = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 2147483647;
const corrupt = 'review-rejection-corrupt';
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(corrupt);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(corrupt);
  return row as Record<string, unknown>;
}
export class PostgresReviewRejectionStore {
  private readonly policy = new AnalysisReviewPolicy();
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly admission: ReviewRejectionAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.authorize !== 'function' ||
      typeof admission.verifyReason !== 'function'
    )
      throw new Error('review-rejection-invalid');
  }
  async reject(
    input: ReviewRejectionCommand,
  ): Promise<Readonly<{ kind: 'REJECTED' | 'REPLAYED'; rejectionId: string }>> {
    if (
      !input ||
      ![
        input.actorId,
        input.familyId,
        input.meetingId,
        input.itemId,
        input.reasonRef,
      ].every(uuid) ||
      !version(input.tokenVersion) ||
      !version(input.expectedVersion)
    )
      throw new Error('review-rejection-invalid');
    const command = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      meetingId: input.meetingId,
      itemId: input.itemId,
      expectedVersion: input.expectedVersion,
      reasonRef: input.reasonRef,
    });
    return this.runner.$transaction(async (tx) => {
      const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
      if ((await this.admission.authorize(read, command)) !== true)
        throw new Error('review-rejection-not-authorized');
      const item = one(
        await tx.$queryRaw`SELECT id,meeting_id AS "meetingId",item_version AS "version",status FROM analysis_items WHERE id=${command.itemId}::uuid AND meeting_id=${command.meetingId}::uuid FOR UPDATE`,
      );
      if (!item) throw new Error('review-rejection-not-authorized');
      if (
        item.id !== command.itemId ||
        item.meetingId !== command.meetingId ||
        !version(item.version) ||
        typeof item.status !== 'string'
      )
        throw new Error(corrupt);
      if (item.status === 'REJECTED') {
        const prior = one(
          await tx.$queryRaw`SELECT id,actor_id AS "actorId",item_version AS "version",reason_ref AS "reasonRef" FROM review_rejections WHERE item_id=${command.itemId}::uuid`,
        );
        if (!prior || !uuid(prior.id) || prior.version !== item.version)
          throw new Error(corrupt);
        if (
          prior.actorId !== command.actorId ||
          prior.version !== command.expectedVersion ||
          prior.reasonRef !== command.reasonRef
        )
          throw new Error('review-rejection-conflict');
        return Object.freeze({
          kind: 'REPLAYED' as const,
          rejectionId: prior.id,
        });
      }
      const decision = this.policy.evaluate({
        command: 'REJECT_ITEM',
        itemStatus: item.status,
        reviewerAuthorized: true,
        accessVerified: true,
        currentItemVersion: item.version,
        expectedItemVersion: command.expectedVersion,
        rejectReason: command.reasonRef,
      });
      if (!decision.ok || !decision.auditReasonRecorded)
        throw new Error('review-rejection-conflict');
      if ((await this.admission.verifyReason(read, command)) !== true)
        throw new Error('review-rejection-reason-unverified');
      const rejectionId = randomUUID();
      const recorded =
        await tx.$executeRaw`INSERT INTO review_rejections(id,item_id,item_version,actor_id,reason_ref) VALUES(${rejectionId}::uuid,${command.itemId}::uuid,${command.expectedVersion},${command.actorId}::uuid,${command.reasonRef}::uuid)`;
      if (recorded !== 1) throw new Error(corrupt);
      const updated =
        await tx.$executeRaw`UPDATE analysis_items SET status='REJECTED' WHERE id=${command.itemId}::uuid AND meeting_id=${command.meetingId}::uuid AND item_version=${command.expectedVersion} AND status=${item.status}`;
      if (updated !== 1) throw new Error(corrupt);
      return Object.freeze({ kind: 'REJECTED' as const, rejectionId });
    });
  }
}
