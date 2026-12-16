import { randomUUID } from 'node:crypto';
import type { RunClaimRequest } from '../../application/analysis-run.repository';
import type { AnalysisFailureEnvelope } from './analysis-failure-envelope';
import {
  PostgresAnalysisRunLeaseStore,
  type AnalysisRunSqlClient,
  type AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import {
  PostgresAnalysisSuccessSettlementStore,
  type ProtectedSettlementIdentity,
  type ProtectedSettlementResolver,
  type SettledItemHook,
} from './postgres-analysis-success-settlement.store';
import { PostgresProtectedFailureCompletion } from './postgres-protected-failure-completion';

export interface AnalysisExecutionIdentity extends ProtectedSettlementIdentity {
  readonly templateVersion: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly modelId: string;
  readonly analysisLanguage: string;
  readonly repairCount: number;
}

export interface AnalysisExecutionAdmission {
  // Local authorization and protected source preparation under the current
  // database transaction. No network I/O. Recheck the grant for every call.
  prepare(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    identity: AnalysisExecutionIdentity,
  ): Promise<Readonly<{ input: unknown }> | null>;
}

export interface AnalysisModelPort {
  // Invoked only after the claim/repair transaction commits. No implicit
  // provider retry; the adapter is responsible for bounded request time.
  invoke(
    identity: AnalysisExecutionIdentity,
    input: unknown,
    previousResponse: unknown,
  ): Promise<unknown>;
}

export interface AnalysisOutputAdmission extends ProtectedSettlementResolver {
  // Trusted local schema/evidence validation and immutable protected staging.
  // At repairCount=3, retain valid items via NEEDS_REVIEW or report FAILED.
  stage(
    identity: AnalysisExecutionIdentity,
    response: unknown,
  ): Promise<'VALIDATED' | 'NEEDS_REVIEW' | 'REPAIR' | 'FAILED'>;
}

export interface AnalysisExecutionBindings {
  readonly chunked?: Readonly<{
    runTurn(runId: string): Promise<AnalysisTurnVerdict>;
  }>;
  readonly runner: AnalysisRunSqlRunner;
  readonly leaseSeconds: number;
  readonly admission: AnalysisExecutionAdmission;
  readonly model: AnalysisModelPort;
  readonly output: AnalysisOutputAdmission;
  readonly failureEnvelope: AnalysisFailureEnvelope;
  readonly onItemSettled?: SettledItemHook;
}

export type AnalysisTurnVerdict =
  'ACK' | 'DEFER' | 'RECONCILIATION_REQUIRED' | 'REFUSED';

const INVALID = 'analysis-execution-config-invalid';
const CORRUPT = 'analysis-execution-row-invalid';
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const hash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const version = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value < 2147483647;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}

// One bounded run turn. SQL owns state, attempts and the repair budget.
// Queue redelivery cannot start another model call for a running/settled run.
export class AnalysisExecutionRuntime {
  private readonly lease: PostgresAnalysisRunLeaseStore;
  private readonly success: PostgresAnalysisSuccessSettlementStore;
  private readonly failure: PostgresProtectedFailureCompletion;

  constructor(private readonly bindings: AnalysisExecutionBindings) {
    if (
      !bindings ||
      typeof bindings.admission?.prepare !== 'function' ||
      typeof bindings.model?.invoke !== 'function' ||
      typeof bindings.output?.stage !== 'function' ||
      typeof bindings.output.resolve !== 'function' ||
      typeof bindings.failureEnvelope?.seal !== 'function' ||
      typeof bindings.failureEnvelope.open !== 'function'
    )
      throw new Error(INVALID);
    this.lease = new PostgresAnalysisRunLeaseStore({
      runner: bindings.runner,
      leaseSeconds: bindings.leaseSeconds,
    });
    this.success = new PostgresAnalysisSuccessSettlementStore(
      bindings.runner,
      bindings.output,
      bindings.onItemSettled,
    );
    this.failure = new PostgresProtectedFailureCompletion(
      bindings.runner,
      bindings.failureEnvelope,
    );
  }

  async runTurn(runId: string): Promise<AnalysisTurnVerdict> {
    if (this.bindings.chunked) return this.bindings.chunked.runTurn(runId);
    if (!uuid(runId)) return 'REFUSED';
    const observed = await this.observe(runId);
    if (observed !== 'QUEUED') return observed;
    const attemptId = randomUUID();
    const facts = await this.lease.getRunStateFacts({ runId, attemptId });
    if (!facts.claimEligible || !version(facts.version))
      return this.afterRace(runId);
    let command = Object.freeze({
      runId,
      attemptId,
      expectedVersion: facts.version,
    });
    const claimed = await this.lease.claimQueuedRun(command);
    if (!claimed.claimed) return this.afterRace(runId);
    command = Object.freeze({
      ...command,
      expectedVersion: command.expectedVersion + 1,
    });
    let repairCount = claimed.run.repairCount;
    let previousResponse: unknown;
    while (true) {
      // Never retry a model call if the lease or binding has been lost.
      const prepared = await this.prepare(command, repairCount);
      if (!prepared) return 'RECONCILIATION_REQUIRED';
      if (!prepared.admitted)
        return this.fail(command, 'analysis-source-not-authorized');
      let response: unknown;
      try {
        response = await this.bindings.model.invoke(
          prepared.identity,
          prepared.input,
          previousResponse,
        );
      } catch {
        return this.fail(command, 'analysis-model-call-failed');
      }
      const current = await this.lease.getRunStateFacts(command);
      if (!current.leaseCurrent || current.version !== command.expectedVersion)
        return 'RECONCILIATION_REQUIRED';
      const outcome = await this.bindings.output.stage(
        prepared.identity,
        response,
      );
      if (outcome === 'FAILED')
        return this.fail(command, 'analysis-output-invalid');
      if (outcome === 'VALIDATED' || outcome === 'NEEDS_REVIEW') {
        const settled = await this.success.settleRun({ ...command, outcome });
        return settled.settled ? 'ACK' : 'RECONCILIATION_REQUIRED';
      }
      if (outcome !== 'REPAIR' || repairCount >= 3)
        return 'RECONCILIATION_REQUIRED';
      const recorded = await this.lease.persistRepairCall({
        ...command,
        expectedRepairCount: repairCount,
        repairCountAfter: repairCount + 1,
      });
      if (!recorded.persisted) return 'RECONCILIATION_REQUIRED';
      repairCount = recorded.run.repairCount;
      command = Object.freeze({
        ...command,
        expectedVersion: command.expectedVersion + 1,
      });
      previousResponse = response;
    }
  }

  private async afterRace(runId: string): Promise<AnalysisTurnVerdict> {
    const observed = await this.observe(runId);
    return observed === 'QUEUED' ? 'DEFER' : observed;
  }

  private async observe(
    runId: string,
  ): Promise<AnalysisTurnVerdict | 'QUEUED'> {
    const row = one(
      await this.bindings.runner.$queryRaw`
        SELECT r.state, r.leased_until>clock_timestamp() AS "active",
          EXISTS (SELECT 1 FROM outbox_events e WHERE e.aggregate_id=r.id
            AND e.aggregate_type='AnalysisRun' AND e.type='analysis.requested.v1'
            AND e.event_version=1) AS "requested"
        FROM analysis_runs r WHERE r.id=${runId}::uuid
      `,
    );
    if (!row) return 'REFUSED';
    switch (row.state) {
      case 'QUEUED':
        return row.requested === true ? 'QUEUED' : 'REFUSED';
      case 'RUNNING':
        return row.active === true ? 'DEFER' : 'RECONCILIATION_REQUIRED';
      case 'VALIDATED':
      case 'NEEDS_REVIEW':
      case 'FAILED':
        return 'ACK';
      default:
        throw new Error(CORRUPT);
    }
  }

  private async prepare(command: RunClaimRequest, repairCount: number) {
    return this.bindings.runner.$transaction(async (tx) => {
      const row = one(
        await tx.$queryRaw`
          SELECT meeting_id AS "meetingId",transcript_id AS "transcriptId",
            transcript_revision AS "transcriptRevision",
            transcript_snapshot_hash AS "snapshotHash",
            input_fingerprint AS "inputFingerprint",
            template_version AS "templateVersion",prompt_version AS "promptVersion",
            schema_version AS "schemaVersion",model_id AS "modelId",
            analysis_language AS "analysisLanguage"
          FROM analysis_runs WHERE id=${command.runId}::uuid
            AND state='RUNNING' AND attempt_id=${command.attemptId}::uuid
            AND version=${command.expectedVersion}
            AND repair_count=${repairCount} AND leased_until>clock_timestamp()
          FOR SHARE
        `,
      );
      if (!row) return null;
      if (
        !uuid(row.meetingId) ||
        !uuid(row.transcriptId) ||
        !version(row.transcriptRevision) ||
        row.transcriptRevision < 1 ||
        !hash(row.snapshotHash) ||
        !hash(row.inputFingerprint) ||
        !text(row.templateVersion) ||
        !text(row.promptVersion) ||
        !text(row.schemaVersion) ||
        !text(row.modelId) ||
        !text(row.analysisLanguage)
      )
        throw new Error(CORRUPT);
      const identity: AnalysisExecutionIdentity = Object.freeze({
        ...command,
        repairCount,
        meetingId: row.meetingId,
        transcriptId: row.transcriptId,
        transcriptRevision: row.transcriptRevision,
        snapshotHash: row.snapshotHash,
        inputFingerprint: row.inputFingerprint,
        templateVersion: row.templateVersion,
        promptVersion: row.promptVersion,
        schemaVersion: row.schemaVersion,
        modelId: row.modelId,
        analysisLanguage: row.analysisLanguage,
      });
      const input = await this.bindings.admission.prepare(
        {
          $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values),
        },
        identity,
      );
      const stillCurrent = one(
        await tx.$queryRaw`
          SELECT id FROM analysis_runs WHERE id=${command.runId}::uuid
            AND leased_until>clock_timestamp()
        `,
      );
      if (!stillCurrent) return null;
      return input
        ? { admitted: true as const, identity, input: input.input }
        : { admitted: false as const };
    });
  }

  private async fail(
    command: RunClaimRequest,
    reason: string,
  ): Promise<AnalysisTurnVerdict> {
    const result = await this.failure.complete(command, reason);
    return result.settled ? 'ACK' : 'RECONCILIATION_REQUIRED';
  }
}
