import { createHmac } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import type {
  ProtectedSettlementIdentity,
  ProtectedSettlementResolver,
} from './postgres-analysis-success-settlement.store';
import type { PostgresAnalysisOutputContentStore } from './postgres-analysis-output-content.store';
import {
  PostgresReviewAuthorityStore,
  type ReviewAuthorityContext,
} from './postgres-review-authority.store';
import type { InternalApprovalAdmission } from './postgres-internal-approval.store';
import type { ExternalCreateApprovalAdmission } from './postgres-external-create-approval.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface ReviewItemContext extends ReviewAuthorityContext {
  readonly itemId: string;
}
type ApprovalCommand =
  | Parameters<InternalApprovalAdmission['authorize']>[1]
  | Parameters<ExternalCreateApprovalAdmission['authorize']>[1];

export interface ReviewContentPolicy {
  authorize(
    read: Read,
    context: ReviewItemContext,
    purpose: 'READ' | 'APPROVE' | 'REJECT',
  ): Promise<boolean>;
  duplicateComplete(read: Read, command: ApprovalCommand): Promise<boolean>;
}
const INVALID = 'protected-review-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && HASH.test(value);
const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(INVALID);
  return value as Record<string, unknown>;
}
function one(rows: readonly unknown[]) {
  if (rows.length > 1) throw new Error(INVALID);
  return rows.length ? record(rows[0]) : null;
}
type Original = Readonly<{
  itemId: string;
  runId: string;
  version: number;
  kind: string;
  status: string;
  titleRef: string;
  bodyRef: string;
  title: string;
  body: string;
  evidence: readonly Readonly<{
    segmentId: string;
    quote: string;
    quoteRef: string;
  }>[];
  fingerprint: string;
}>;

// Reads only original settled output. Review edits require their own
// authenticated revision resolver; they must not fall back to old plaintext.
export class ProtectedReviewContent {
  private readonly key: Buffer;

  constructor(
    private readonly content: Pick<PostgresAnalysisOutputContentStore, 'open'>,
    private readonly resolver: ProtectedSettlementResolver,
    commitmentKey: Buffer,
  ) {
    if (
      typeof content?.open !== 'function' ||
      typeof resolver?.resolve !== 'function' ||
      !Buffer.isBuffer(commitmentKey) ||
      commitmentKey.length !== 32
    )
      throw new Error(INVALID);
    this.key = Buffer.from(commitmentKey);
  }

  async load(
    read: Read,
    meetingId: string,
    itemId: string,
  ): Promise<Original | null> {
    if (!id(meetingId) || !id(itemId)) return null;
    const item = one(
      await read.$queryRaw`
        SELECT i.id,i.run_id AS "runId",i.item_version AS "itemVersion",i.kind,i.status,
          i.title_encrypted_ref AS "titleRef",i.body_encrypted_ref AS "bodyRef",
          r.transcript_id AS "transcriptId",r.transcript_revision AS "transcriptRevision",
          r.transcript_snapshot_hash AS "snapshotHash",r.input_fingerprint AS "inputFingerprint",
          r.state AS "runState",a.attempt_id AS "attemptId",a.version_before AS "expectedVersion"
        FROM analysis_items i JOIN analysis_runs r ON r.id=i.run_id
        JOIN analysis_run_audit a ON a.run_id=r.id AND a.version_after=r.version
        WHERE i.id=${itemId}::uuid AND i.meeting_id=${meetingId}::uuid
          AND i.item_version=0 AND i.schema_fields_validated
          AND r.state IN ('VALIDATED','NEEDS_REVIEW')
          AND a.command IN ('SETTLE_VALIDATED','SETTLE_NEEDS_REVIEW')
        FOR SHARE OF i,r,a
      `,
    );
    if (!item) return null;
    if (
      item.id !== itemId ||
      item.itemVersion !== 0 ||
      !id(item.runId) ||
      !id(item.attemptId) ||
      !id(item.transcriptId) ||
      !id(item.titleRef) ||
      !id(item.bodyRef) ||
      !version(item.expectedVersion) ||
      !version(item.transcriptRevision) ||
      !digest(item.snapshotHash) ||
      !digest(item.inputFingerprint) ||
      typeof item.kind !== 'string' ||
      typeof item.status !== 'string'
    )
      throw new Error(INVALID);
    const identity: ProtectedSettlementIdentity = Object.freeze({
      runId: item.runId,
      attemptId: item.attemptId,
      expectedVersion: item.expectedVersion,
      meetingId,
      transcriptId: item.transcriptId,
      transcriptRevision: item.transcriptRevision,
      snapshotHash: item.snapshotHash,
      inputFingerprint: item.inputFingerprint,
    });
    const result = await this.resolver.resolve(read, identity);
    if (!result || result.outcome !== item.runState) return null;
    const matched = result.items.filter(
      (entry) =>
        entry.kind === item.kind &&
        entry.titleRef === item.titleRef &&
        entry.bodyRef === item.bodyRef &&
        entry.schemaValidated,
    );
    const original = matched[0];
    if (matched.length !== 1 || !original) return null;
    const evidenceRows = await read.$queryRaw`
      SELECT segment_id AS "segmentId",quoted_text_encrypted_ref AS "quoteRef",
        verification_status AS status
      FROM item_evidence WHERE item_id=${itemId}::uuid ORDER BY id FOR SHARE
    `;
    if (
      !evidenceRows.length ||
      evidenceRows.length !== original.evidence.length
    )
      return null;
    const open = (contentRef: string, purpose: 'TITLE' | 'BODY' | 'QUOTE') =>
      this.content.open(read, { ...identity, contentRef, purpose });
    const title = await open(item.titleRef, 'TITLE');
    const body = await open(item.bodyRef, 'BODY');
    if (!title || !body) return null;
    const evidence: { segmentId: string; quote: string; quoteRef: string }[] =
      [];
    const seen = new Set<string>();
    for (const raw of evidenceRows) {
      const row = record(raw);
      if (
        !id(row.segmentId) ||
        !id(row.quoteRef) ||
        row.status !== 'VERIFIED' ||
        seen.has(row.quoteRef) ||
        !original.evidence.some(
          (entry) =>
            entry.segmentId === row.segmentId &&
            entry.quoteRef === row.quoteRef &&
            entry.verified,
        )
      )
        return null;
      const quote = await open(row.quoteRef, 'QUOTE');
      if (!quote) return null;
      seen.add(row.quoteRef);
      evidence.push({
        segmentId: row.segmentId,
        quote,
        quoteRef: row.quoteRef,
      });
    }
    evidence.sort((left, right) => left.quoteRef.localeCompare(right.quoteRef));
    const fingerprint = createHmac('sha256', this.key)
      .update(
        JSON.stringify([
          'meetwise-approved-original-v1',
          meetingId,
          itemId,
          identity,
          item.kind,
          item.titleRef,
          item.bodyRef,
          title,
          body,
          evidence,
        ]),
      )
      .digest('hex');
    return Object.freeze({
      itemId,
      runId: item.runId,
      version: 0,
      kind: item.kind,
      status: item.status,
      titleRef: item.titleRef,
      bodyRef: item.bodyRef,
      title,
      body,
      evidence: Object.freeze(evidence.map((entry) => Object.freeze(entry))),
      fingerprint,
    });
  }
}

export class ProtectedReviewService {
  private readonly authority = new PostgresReviewAuthorityStore();

  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly content: ProtectedReviewContent,
    private readonly policy: ReviewContentPolicy,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof content?.load !== 'function' ||
      typeof policy?.authorize !== 'function' ||
      typeof policy.duplicateComplete !== 'function'
    )
      throw new Error(INVALID);
  }

  private async allowed(
    read: Read,
    context: ReviewItemContext,
    purpose: 'READ' | 'APPROVE',
  ) {
    if (!id(context.itemId)) return false;
    const facts = await this.authority.lockFacts(read, context);
    return (
      !!facts &&
      facts.canReadTranscript &&
      (purpose === 'READ' || facts.role === 'APPROVER') &&
      (await this.policy.authorize(read, context, purpose)) === true
    );
  }

  async read(context: ReviewItemContext) {
    return this.runner.$transaction(async (tx) => {
      const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
      if (!(await this.allowed(read, context, 'READ'))) return null;
      const item = await this.content.load(
        read,
        context.meetingId,
        context.itemId,
      );
      if (!item || !(await this.allowed(read, context, 'READ'))) return null;
      return {
        id: item.itemId,
        version: item.version,
        kind: item.kind,
        status: item.status,
        title: item.title,
        body: item.body,
        evidence: item.evidence.map(({ segmentId, quote }) => ({
          segmentId,
          quote,
        })),
      };
    });
  }

  admission(): InternalApprovalAdmission & ExternalCreateApprovalAdmission {
    return {
      authorize: (read: Read, command: ApprovalCommand) =>
        this.allowed(read, command, 'APPROVE'),
      snapshot: async (
        read: Read,
        command: ApprovalCommand,
        item: Parameters<InternalApprovalAdmission['snapshot']>[2],
      ) => {
        const original = await this.content.load(
          read,
          command.meetingId,
          command.itemId,
        );
        if (
          !original ||
          original.status !== 'PENDING' ||
          original.version !== item.version ||
          original.runId !== item.runId ||
          original.titleRef !== item.titleRef ||
          original.bodyRef !== item.bodyRef ||
          !(await this.allowed(read, command, 'APPROVE'))
        )
          return null;
        const duplicateDecisionComplete =
          (await this.policy.duplicateComplete(read, command)) === true;
        if (!(await this.allowed(read, command, 'APPROVE'))) return null;
        return {
          bodyRef: original.bodyRef,
          fingerprint: original.fingerprint,
          duplicateDecisionComplete,
        };
      },
    };
  }
}
