import { randomUUID } from 'node:crypto';
import type {
  RunSettleRequest,
  RunSettleResult,
} from '../../application/analysis-run.repository';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

export interface ProtectedSettlementIdentity {
  readonly runId: string;
  readonly attemptId: string;
  readonly expectedVersion: number;
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly transcriptRevision: number;
  readonly snapshotHash: string;
  readonly inputFingerprint: string;
}

export interface ProtectedSettlementEvidence {
  readonly segmentId: string;
  readonly quoteRef: string;
  readonly verified: boolean;
}

export interface ProtectedSettlementItem {
  readonly kind: string;
  readonly titleRef: string;
  readonly bodyRef: string;
  readonly schemaValidated: boolean;
  readonly evidence: readonly ProtectedSettlementEvidence[];
}

export interface ProtectedSettlementOutput extends ProtectedSettlementIdentity {
  readonly outcome: 'VALIDATED' | 'NEEDS_REVIEW';
  readonly schemaValidated: boolean;
  readonly repairPhaseConcluded: boolean;
  readonly items: readonly ProtectedSettlementItem[];
}

// Only a trusted local immutable protected-output store may implement this port.
// It must authenticate reference bindings, enforce the pinned schema and its
// item-kind enum, and verify exact-revision evidence;
// no provider calls, raw model data, or network I/O inside the SQL transaction.
export interface ProtectedSettlementResolver {
  resolve(
    client: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    identity: ProtectedSettlementIdentity,
  ): Promise<ProtectedSettlementOutput | null>;
}

const INVALID = 'analysis-settlement-invalid';
const UNAVAILABLE = 'analysis-settlement-output-unavailable';
const CORRUPT = 'analysis-settlement-persistence-corrupt';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KIND = /^[A-Z][A-Z0-9_]{0,63}$/;
const DIGEST = /^[a-f0-9]{64}$/;

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function row(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}

function validateOutput(
  output: ProtectedSettlementOutput | null,
  identity: ProtectedSettlementIdentity,
  outcome: ProtectedSettlementOutput['outcome'],
): ProtectedSettlementOutput {
  if (
    !output ||
    output.runId !== identity.runId ||
    output.attemptId !== identity.attemptId ||
    output.expectedVersion !== identity.expectedVersion ||
    output.meetingId !== identity.meetingId ||
    output.transcriptId !== identity.transcriptId ||
    output.transcriptRevision !== identity.transcriptRevision ||
    output.snapshotHash !== identity.snapshotHash ||
    output.inputFingerprint !== identity.inputFingerprint ||
    output.outcome !== outcome ||
    typeof output.schemaValidated !== 'boolean' ||
    typeof output.repairPhaseConcluded !== 'boolean' ||
    (outcome === 'VALIDATED' && !output.schemaValidated) ||
    (outcome === 'NEEDS_REVIEW' && !output.repairPhaseConcluded) ||
    !Array.isArray(output.items)
  )
    throw new Error(UNAVAILABLE);
  const items = output.items.map((item: ProtectedSettlementItem) => {
    if (
      !item ||
      typeof item.kind !== 'string' ||
      !KIND.test(item.kind) ||
      !isId(item.titleRef) ||
      !isId(item.bodyRef) ||
      typeof item.schemaValidated !== 'boolean' ||
      !Array.isArray(item.evidence)
    )
      throw new Error(UNAVAILABLE);
    const evidence = item.evidence.map((entry: ProtectedSettlementEvidence) => {
      if (
        !entry ||
        !isId(entry.segmentId) ||
        !isId(entry.quoteRef) ||
        typeof entry.verified !== 'boolean'
      )
        throw new Error(UNAVAILABLE);
      return Object.freeze({
        segmentId: entry.segmentId,
        quoteRef: entry.quoteRef,
        verified: entry.verified,
      });
    });
    if (
      new Set(
        evidence.map(
          (entry: ProtectedSettlementEvidence) =>
            entry.segmentId + ':' + entry.quoteRef,
        ),
      ).size !== evidence.length
    )
      throw new Error(UNAVAILABLE);
    if (
      outcome === 'VALIDATED' &&
      (!item.schemaValidated ||
        !evidence.length ||
        evidence.some((entry: ProtectedSettlementEvidence) => !entry.verified))
    )
      throw new Error(UNAVAILABLE);
    return Object.freeze({
      kind: item.kind,
      titleRef: item.titleRef,
      bodyRef: item.bodyRef,
      schemaValidated: item.schemaValidated,
      evidence: Object.freeze(evidence),
    });
  });
  return Object.freeze({
    ...identity,
    outcome,
    schemaValidated: output.schemaValidated,
    repairPhaseConcluded: output.repairPhaseConcluded,
    items: Object.freeze(items),
  });
}

const refused = (): RunSettleResult => ({
  settled: false,
  refusal: 'SETTLE_RACE_LOST',
  run: null,
});

export type SettledItemHook = (
  tx: AnalysisRunSqlClient,
  settled: Readonly<{
    itemId: string;
    runId: string;
    attemptId: string;
    expectedVersion: number;
    meetingId: string;
    kind: string;
    titleRef: string;
    itemVersion: number;
    title?: string;
  }>,
) => Promise<void>;

// This is a bounded success-settlement adapter, not an AnalysisRunRepository.
export class PostgresAnalysisSuccessSettlementStore {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly resolver: ProtectedSettlementResolver,
    private readonly onItemSettled?: SettledItemHook,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !resolver ||
      typeof resolver.resolve !== 'function'
    )
      throw new Error(INVALID);
  }

  async settleRun(request: RunSettleRequest): Promise<RunSettleResult> {
    if (
      !request ||
      !isId(request.runId) ||
      !isId(request.attemptId) ||
      !Number.isSafeInteger(request.expectedVersion) ||
      request.expectedVersion < 0 ||
      request.expectedVersion >= 2147483647 ||
      (request.outcome !== 'VALIDATED' && request.outcome !== 'NEEDS_REVIEW') ||
      request.failureReason !== undefined
    )
      throw new Error(INVALID);
    const { runId, attemptId, expectedVersion, outcome } = request;
    return this.runner.$transaction(async (client) => {
      const locked = row(
        await client.$queryRaw`
        SELECT id, meeting_id AS "meetingId", transcript_id AS "transcriptId",
          transcript_revision AS "transcriptRevision", transcript_snapshot_hash AS "snapshotHash",
          input_fingerprint AS "inputFingerprint"
        FROM analysis_runs WHERE id = ${runId}::uuid FOR UPDATE
      `,
      );
      if (!locked) return refused();
      if (
        locked.id !== runId ||
        !isId(locked.meetingId) ||
        !isId(locked.transcriptId) ||
        typeof locked.transcriptRevision !== 'number' ||
        !Number.isSafeInteger(locked.transcriptRevision) ||
        locked.transcriptRevision < 1 ||
        !isDigest(locked.snapshotHash) ||
        !isDigest(locked.inputFingerprint)
      )
        throw new Error(CORRUPT);
      const identity = Object.freeze({
        runId,
        attemptId,
        expectedVersion,
        meetingId: locked.meetingId,
        transcriptId: locked.transcriptId,
        transcriptRevision: locked.transcriptRevision,
        snapshotHash: locked.snapshotHash,
        inputFingerprint: locked.inputFingerprint,
      });
      const current = row(
        await client.$queryRaw`
        SELECT id FROM analysis_runs WHERE id = ${runId}::uuid
          AND state = 'RUNNING' AND attempt_id = ${attemptId}::uuid
          AND version = ${expectedVersion} AND leased_until > clock_timestamp()
      `,
      );
      if (!current) return refused();
      if (current.id !== runId) throw new Error(CORRUPT);
      const output = validateOutput(
        await this.resolver.resolve(
          {
            $queryRaw: (query, ...values) => client.$queryRaw(query, ...values),
          },
          identity,
        ),
        identity,
        outcome,
      );
      const settled = row(
        await client.$queryRaw`
        UPDATE analysis_runs SET state = ${outcome}, version = version + 1,
          attempt_id = NULL, leased_until = NULL
        WHERE id = ${runId}::uuid AND state = 'RUNNING'
          AND attempt_id = ${attemptId}::uuid AND version = ${expectedVersion}
          AND leased_until > clock_timestamp()
        RETURNING id, state AS "status", repair_count AS "repairCount", version
      `,
      );
      if (!settled) return refused();
      if (
        settled.id !== runId ||
        settled.status !== outcome ||
        settled.version !== expectedVersion + 1 ||
        typeof settled.repairCount !== 'number' ||
        !Number.isInteger(settled.repairCount) ||
        settled.repairCount < 0 ||
        settled.repairCount > 3
      )
        throw new Error(CORRUPT);
      for (const item of output.items)
        await this.insertItem(client, identity, item);
      await this.finish(client, identity, outcome);
      return {
        settled: true,
        refusal: null,
        run: Object.freeze({
          id: runId,
          status: outcome,
          repairCount: settled.repairCount,
        }),
      };
    });
  }

  private async insertItem(
    client: AnalysisRunSqlClient,
    identity: ProtectedSettlementIdentity,
    item: ProtectedSettlementItem,
  ): Promise<void> {
    const id = randomUUID();
    const { runId, meetingId, transcriptId } = identity;
    this.requireOne(
      await client.$executeRaw`
      INSERT INTO analysis_items (id, run_id, meeting_id, transcript_id, kind, title_encrypted_ref, body_encrypted_ref, schema_fields_validated, status)
      VALUES (${id}::uuid, ${runId}::uuid, ${meetingId}::uuid, ${transcriptId}::uuid, ${item.kind}, ${item.titleRef}, ${item.bodyRef}, ${item.schemaValidated}, 'PENDING')
    `,
    );
    for (const entry of item.evidence) {
      this.requireOne(
        await client.$executeRaw`
        INSERT INTO item_evidence (id, item_id, meeting_id, transcript_id, segment_id, quoted_text_encrypted_ref, verification_status)
        VALUES (${randomUUID()}::uuid, ${id}::uuid, ${meetingId}::uuid, ${transcriptId}::uuid, ${entry.segmentId}::uuid, ${entry.quoteRef}, ${entry.verified ? 'VERIFIED' : 'UNVERIFIED'})
      `,
      );
    }
    if (this.onItemSettled) {
      await this.onItemSettled(client, {
        itemId: id,
        runId,
        attemptId: identity.attemptId,
        expectedVersion: identity.expectedVersion,
        meetingId,
        kind: item.kind,
        titleRef: item.titleRef,
        itemVersion: 0,
      });
    }
  }

  private async finish(
    client: AnalysisRunSqlClient,
    identity: ProtectedSettlementIdentity,
    outcome: ProtectedSettlementOutput['outcome'],
  ): Promise<void> {
    const { runId, attemptId, expectedVersion, meetingId } = identity;
    this.requireOne(
      await client.$executeRaw`
      INSERT INTO analysis_run_audit (id, run_id, command, from_state, to_state, version_before, version_after, attempt_id)
      VALUES (${randomUUID()}::uuid, ${runId}::uuid, ${outcome === 'VALIDATED' ? 'SETTLE_VALIDATED' : 'SETTLE_NEEDS_REVIEW'}, 'RUNNING', ${outcome}, ${expectedVersion}, ${expectedVersion + 1}, ${attemptId}::uuid)
    `,
    );
    this.requireOne(
      await client.$executeRaw`
      INSERT INTO outbox_events (id, type, aggregate_type, aggregate_id, aggregate_version, event_version, payload)
      VALUES (${randomUUID()}::uuid, 'analysis.finished.v1', 'AnalysisRun', ${runId}::uuid, ${expectedVersion + 1}, 1, ${JSON.stringify({ analysisRunId: runId, meetingId })}::jsonb)
    `,
    );
  }

  private requireOne(count: number): void {
    if (count !== 1) throw new Error(CORRUPT);
  }
}
