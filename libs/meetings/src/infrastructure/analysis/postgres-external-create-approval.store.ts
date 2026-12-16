import { randomUUID } from 'node:crypto';
import { AnalysisReviewPolicy } from '../../domain/analysis-review.policy';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import { PostgresReviewAuthorityStore } from './postgres-review-authority.store';

export interface ExternalCreateApprovalCommand {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly meetingId: string;
  readonly itemId: string;
  readonly expectedVersion: number;
  readonly requestHash: string;
  readonly requestDigest: string;
  readonly choice: 'CREATE_NEW';
  readonly routeId: string;
}
interface ApprovalItem {
  readonly itemId: string;
  readonly meetingId: string;
  readonly runId: string;
  readonly version: number;
  readonly titleRef: string;
  readonly bodyRef: string;
}
// Trusted local admission must lock/revalidate the session, explicit assigned
// approver and content access, then verify the pinned item/evidence/duplicate
// decision and immutable encrypted snapshot. No remote I/O in this transaction.
export interface ExternalCreateApprovalAdmission {
  authorize(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    command: ExternalCreateApprovalCommand,
  ): Promise<boolean>;
  snapshot(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    command: ExternalCreateApprovalCommand,
    item: ApprovalItem,
  ): Promise<{
    readonly bodyRef: string;
    readonly fingerprint: string;
    readonly duplicateDecisionComplete: boolean;
  } | null>;
}
export type ExternalCreateApprovalResult = Readonly<{
  kind: 'APPROVED' | 'REPLAYED';
  approvalId: string;
  snapshotId: string;
  executionId: string;
}>;
const INVALID = 'external-create-approval-invalid';
const CORRUPT = 'external-create-approval-corrupt';
const DENIED = 'external-create-approval-not-authorized';
const CONFLICT = 'external-create-approval-conflict';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const id = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const digest = (v: unknown): v is string =>
  typeof v === 'string' && DIGEST.test(v);
const version = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const r: unknown = rows[0];
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(CORRUPT);
  return r as Record<string, unknown>;
}
function written(count: number): void {
  if (count !== 1) throw new Error(CORRUPT);
}
function isUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const obj = error as Record<string, unknown>;
  if (obj.code === '23505' || obj.code === 'P2002') return true;
  const meta = obj.meta as Record<string, unknown> | undefined;
  if (meta?.code === '23505') return true;
  const cause = meta?.driverAdapterError as
    { cause?: { originalCode?: unknown } } | undefined;
  return cause?.cause?.originalCode === '23505';
}

// Explicit CREATE_NEW approval, immutable snapshot and durable execution intent.
// No provider contact. The local admission must authenticate content and
// current routing authority; the provider worker may not trust the model.
export class PostgresExternalCreateApprovalStore {
  private readonly policy = new AnalysisReviewPolicy();
  private readonly authority = new PostgresReviewAuthorityStore();
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly admission: ExternalCreateApprovalAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.authorize !== 'function' ||
      typeof admission.snapshot !== 'function'
    )
      throw new Error(INVALID);
  }

  async approve(
    input: ExternalCreateApprovalCommand,
  ): Promise<ExternalCreateApprovalResult> {
    if (
      !input ||
      ![
        input.actorId,
        input.familyId,
        input.meetingId,
        input.itemId,
        input.routeId,
      ].every(id) ||
      !version(input.tokenVersion) ||
      !version(input.expectedVersion) ||
      !digest(input.requestHash) ||
      !digest(input.requestDigest) ||
      input.choice !== 'CREATE_NEW'
    )
      throw new Error(INVALID);
    const command = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      meetingId: input.meetingId,
      itemId: input.itemId,
      expectedVersion: input.expectedVersion,
      requestHash: input.requestHash,
      requestDigest: input.requestDigest,
      choice: input.choice,
      routeId: input.routeId,
    });
    return this.runner
      .$transaction(async (tx) => {
        const read = {
          $queryRaw: (q: TemplateStringsArray, ...v: readonly unknown[]) =>
            tx.$queryRaw(q, ...v),
        };
        const facts = await this.authority.lockFacts(read, command);
        if (
          !facts ||
          facts.role !== 'APPROVER' ||
          !facts.canReadTranscript ||
          facts.meetingKind !== 'TECH' ||
          !facts.departmentId ||
          (await this.admission.authorize(read, command)) !== true
        )
          throw new Error(DENIED);
        const current = one(
          await tx.$queryRaw`
        SELECT id, meeting_id AS "meetingId", run_id AS "runId", item_version AS "version",
          status, title_encrypted_ref AS "titleRef", body_encrypted_ref AS "bodyRef", schema_fields_validated AS "validated"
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
          !id(current.bodyRef) ||
          typeof current.validated !== 'boolean'
        )
          throw new Error(CORRUPT);
        const replay = one(
          await tx.$queryRaw`
        SELECT a.id AS "approvalId", s.id AS "snapshotId", a.approved_item_version AS "version", a.request_digest AS "digest", a.duplicate_decision AS "choice", e.id AS "executionId", e.route_id AS "routeId"
        FROM approval_decisions a LEFT JOIN approved_payload_snapshots s ON s.approval_decision_id=a.id
        LEFT JOIN executions e ON e.approved_snapshot_id=s.id
        WHERE a.item_id=${command.itemId}::uuid AND a.approver_id=${command.actorId}::uuid AND a.request_hash=${command.requestHash}
      `,
        );
        if (replay) {
          if (
            !id(replay.approvalId) ||
            !id(replay.snapshotId) ||
            current.status !== 'APPROVED'
          )
            throw new Error(CORRUPT);
          if (
            replay.choice !== 'CREATE_NEW' ||
            replay.routeId !== command.routeId ||
            replay.version !== command.expectedVersion ||
            replay.digest !== command.requestDigest
          )
            throw new Error(CONFLICT);
          if (!id(replay.executionId)) throw new Error(CORRUPT);
          return Object.freeze({
            kind: 'REPLAYED',
            approvalId: replay.approvalId,
            snapshotId: replay.snapshotId,
            executionId: replay.executionId,
          });
        }
        const actorCollision = one(
          await tx.$queryRaw`
          SELECT item_id AS "itemId" FROM approval_decisions
          WHERE approver_id=${command.actorId}::uuid AND request_hash=${command.requestHash}
          LIMIT 1
        `,
        );
        if (actorCollision) throw new Error(CONFLICT);
        if (
          current.status !== 'PENDING' ||
          current.version !== command.expectedVersion ||
          current.validated !== true
        )
          throw new Error(CONFLICT);
        const route = one(
          await tx.$queryRaw`
          SELECT r.connection_id AS "connectionId",r.destination,r.target_key AS "targetKey"
          FROM external_execution_routes r JOIN departments d ON d.id=r.department_id
          WHERE r.id=${command.routeId}::uuid AND r.department_id=${facts.departmentId}::uuid
            AND r.enabled AND d.status='ACTIVE' FOR SHARE OF r,d
        `,
        );
        if (
          !route ||
          !id(route.connectionId) ||
          (route.destination !== 'github' && route.destination !== 'jira') ||
          typeof route.targetKey !== 'string' ||
          !route.targetKey.trim()
        )
          throw new Error(DENIED);
        const evidence = await tx.$queryRaw`
        SELECT id, verification_status AS "status" FROM item_evidence
        WHERE item_id=${command.itemId}::uuid ORDER BY id FOR UPDATE
      `;
        if (
          !Array.isArray(evidence) ||
          evidence.length === 0 ||
          !evidence.every((value) => {
            const entry = one([value]);
            return (
              entry !== null && id(entry.id) && entry.status === 'VERIFIED'
            );
          })
        )
          throw new Error('external-create-approval-evidence-invalid');
        const item = Object.freeze({
          itemId: command.itemId,
          meetingId: command.meetingId,
          runId: current.runId,
          version: current.version,
          titleRef: current.titleRef,
          bodyRef: current.bodyRef,
        });
        const snapshot = await this.admission.snapshot(read, command, item);
        if (!snapshot || !id(snapshot.bodyRef) || !digest(snapshot.fingerprint))
          throw new Error('external-create-approval-snapshot-unverified');
        const decision = this.policy.evaluate({
          command: 'APPROVE_ITEM',
          itemStatus: 'PENDING',
          approverAuthorizedAtWriteTime: true,
          currentItemVersion: current.version,
          expectedItemVersion: command.expectedVersion,
          schemaFieldsValidated: true,
          evidenceValid: true,
          duplicateDecision:
            snapshot.duplicateDecisionComplete === true
              ? 'COMPLETED'
              : 'PENDING',
          generateExecution: true,
          meetingKind: facts.meetingKind,
        });
        if (!decision.ok)
          throw new Error('external-create-approval-policy-refused');
        let reviewerId: string | null = null;
        if (current.version > 0) {
          const revision = one(
            await tx.$queryRaw`SELECT editor_id AS "editorId" FROM review_revisions WHERE item_id=${command.itemId}::uuid AND version=${current.version}`,
          );
          if (!id(revision?.editorId)) throw new Error(CORRUPT);
          reviewerId = revision.editorId;
        }
        const approvalId = randomUUID(),
          snapshotId = randomUUID(),
          executionId = randomUUID();
        written(
          await tx.$executeRaw`
        INSERT INTO approval_decisions(id,item_id,approved_item_version,reviewer_id,approver_id,decision,duplicate_decision,request_hash,request_digest)
        VALUES(${approvalId}::uuid,${command.itemId}::uuid,${current.version},${reviewerId}::uuid,${command.actorId}::uuid,'APPROVED','CREATE_NEW',${command.requestHash},${command.requestDigest})
      `,
        );
        written(
          await tx.$executeRaw`
        INSERT INTO approved_payload_snapshots(id,approval_decision_id,item_id,approved_revision,body_encrypted_ref,fingerprint)
        VALUES(${snapshotId}::uuid,${approvalId}::uuid,${command.itemId}::uuid,${current.version},${snapshot.bodyRef}::uuid,${snapshot.fingerprint})
      `,
        );
        written(
          await tx.$executeRaw`
        UPDATE analysis_items SET status='APPROVED' WHERE id=${command.itemId}::uuid AND meeting_id=${command.meetingId}::uuid AND item_version=${current.version} AND status='PENDING' AND schema_fields_validated
      `,
        );
        written(
          await tx.$executeRaw`
        INSERT INTO executions(id,approved_snapshot_id,analysis_item_id,approved_revision,route_id,connection_id,destination,target_key,operation)
        VALUES(${executionId}::uuid,${snapshotId}::uuid,${command.itemId}::uuid,${current.version},${command.routeId}::uuid,${route.connectionId}::uuid,${route.destination},${route.targetKey},'CREATE')
      `,
        );
        written(
          await tx.$executeRaw`
        INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,event_version,payload)
        VALUES(${randomUUID()}::uuid,'execution.requested.v1','Execution',${executionId}::uuid,0,1,${JSON.stringify({ executionId })}::jsonb)
      `,
        );
        return Object.freeze({
          kind: 'APPROVED',
          approvalId,
          snapshotId,
          executionId,
        });
      })
      .catch((error: unknown) => {
        if (isUniqueConflict(error)) throw new Error(CONFLICT);
        throw error;
      });
  }
}
