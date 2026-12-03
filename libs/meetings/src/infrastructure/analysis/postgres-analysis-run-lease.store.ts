import { randomUUID } from 'node:crypto';
import type {
  AnalysisRunContractView,
  AnalysisRunRepository,
  RunClaimFacts,
  RunClaimRequest,
  RunClaimResult,
  RunExecutionContext,
  RunRepairPersistRequest,
  RunRepairResult,
} from '../../application/analysis-run.repository';

export interface AnalysisRunSqlClient {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<readonly unknown[]>;
  $executeRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<number>;
}

export interface AnalysisRunSqlRunner extends AnalysisRunSqlClient {
  $transaction<T>(
    work: (client: AnalysisRunSqlClient) => Promise<T>,
  ): Promise<T>;
}

const CORRUPT = 'analysis-run-postgres-row-invalid';
const INVALID_COMMAND = 'analysis-run-postgres-command-invalid';
const STATES = ['QUEUED', 'RUNNING', 'VALIDATED', 'NEEDS_REVIEW', 'FAILED'];

function uuid(value: unknown): void {
  if (
    typeof value !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
  ) {
    throw new Error(INVALID_COMMAND);
  }
}

function version(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function repairCount(value: unknown): value is number {
  return version(value) && value <= 3;
}

function command(context: RunExecutionContext): void {
  if (!context || typeof context !== 'object') throw new Error(INVALID_COMMAND);
  uuid(context.runId);
  uuid(context.attemptId);
}

function mutation(context: RunClaimRequest): void {
  command(context);
  if (!version(context.expectedVersion)) throw new Error(INVALID_COMMAND);
}

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(CORRUPT);
  return row as Record<string, unknown>;
}

function storedView(
  row: Record<string, unknown>,
  runId: string,
): AnalysisRunContractView {
  if (
    row.id !== runId ||
    typeof row.status !== 'string' ||
    !STATES.includes(row.status) ||
    !repairCount(row.repairCount)
  ) {
    throw new Error(CORRUPT);
  }
  return Object.freeze({
    id: runId,
    status: row.status as AnalysisRunContractView['status'],
    repairCount: row.repairCount,
  });
}

export class PostgresAnalysisRunLeaseStore implements Pick<
  AnalysisRunRepository,
  'getRunStateFacts' | 'claimQueuedRun' | 'persistRepairCall'
> {
  private readonly runner: AnalysisRunSqlRunner;
  private readonly leaseSeconds: number;

  constructor(options: {
    readonly runner: AnalysisRunSqlRunner;
    readonly leaseSeconds: number;
  }) {
    if (
      !options ||
      !options.runner ||
      typeof options.runner.$queryRaw !== 'function' ||
      typeof options.runner.$executeRaw !== 'function' ||
      typeof options.runner.$transaction !== 'function' ||
      !Number.isSafeInteger(options.leaseSeconds) ||
      options.leaseSeconds <= 0 ||
      options.leaseSeconds > 2_147_483_647
    ) {
      throw new Error('analysis-run-postgres-config-required');
    }
    this.runner = options.runner;
    this.leaseSeconds = options.leaseSeconds;
  }

  async getRunStateFacts(context: RunExecutionContext): Promise<RunClaimFacts> {
    command(context);
    const row = one(
      await this.runner.$queryRaw`
        SELECT id, state AS "status", repair_count AS "repairCount", version,
          (state = 'QUEUED' AND (attempt_id IS NULL OR leased_until <= clock_timestamp())) AS "claimEligible",
          (state = 'RUNNING' AND attempt_id = ${context.attemptId}::uuid AND leased_until > clock_timestamp()) AS "leaseCurrent"
        FROM analysis_runs WHERE id = ${context.runId}::uuid
      `,
    );
    if (!row) {
      return {
        runExists: false,
        status: null,
        repairCount: null,
        version: null,
        claimEligible: false,
        leaseCurrent: false,
      };
    }
    const run = storedView(row, context.runId);
    if (
      !version(row.version) ||
      typeof row.claimEligible !== 'boolean' ||
      typeof row.leaseCurrent !== 'boolean'
    ) {
      throw new Error(CORRUPT);
    }
    return {
      runExists: true,
      status: run.status,
      repairCount: run.repairCount,
      version: row.version,
      claimEligible: row.claimEligible,
      leaseCurrent: row.leaseCurrent,
    };
  }

  async claimQueuedRun(context: RunClaimRequest): Promise<RunClaimResult> {
    mutation(context);
    return this.runner.$transaction(async (client) => {
      if (!(await this.lock(client, context.runId))) {
        return { claimed: false, refusal: 'CLAIM_RACE_LOST', run: null };
      }
      const row = one(
        await client.$queryRaw`
          UPDATE analysis_runs
          SET state = 'RUNNING', attempt_id = ${context.attemptId}::uuid,
              leased_until = clock_timestamp() + ${this.leaseSeconds}::integer * INTERVAL '1 second',
              version = version + 1
          WHERE id = ${context.runId}::uuid AND state = 'QUEUED'
            AND version = ${context.expectedVersion}
            AND (attempt_id IS NULL OR leased_until <= clock_timestamp())
          RETURNING id, state AS "status", repair_count AS "repairCount", version
        `,
      );
      if (!row)
        return { claimed: false, refusal: 'CLAIM_RACE_LOST', run: null };
      const run = this.committedView(row, context);
      await this.audit(client, context, 'CLAIM_RUN', 'QUEUED');
      return { claimed: true, refusal: null, run, leaseAcquired: true };
    });
  }

  async persistRepairCall(
    context: RunRepairPersistRequest,
  ): Promise<RunRepairResult> {
    mutation(context);
    if (
      !repairCount(context.expectedRepairCount) ||
      !repairCount(context.repairCountAfter) ||
      context.repairCountAfter !== context.expectedRepairCount + 1
    ) {
      throw new Error(INVALID_COMMAND);
    }
    return this.runner.$transaction(async (client) => {
      if (!(await this.lock(client, context.runId))) {
        return { persisted: false, refusal: 'REPAIR_RACE_LOST', run: null };
      }
      const row = one(
        await client.$queryRaw`
          UPDATE analysis_runs
          SET repair_count = repair_count + 1, version = version + 1
          WHERE id = ${context.runId}::uuid AND state = 'RUNNING'
            AND attempt_id = ${context.attemptId}::uuid
            AND leased_until > clock_timestamp()
            AND version = ${context.expectedVersion}
            AND repair_count = ${context.expectedRepairCount} AND repair_count < 3
          RETURNING id, state AS "status", repair_count AS "repairCount", version
        `,
      );
      if (!row)
        return { persisted: false, refusal: 'REPAIR_RACE_LOST', run: null };
      const run = this.committedView(row, context);
      if (run.repairCount !== context.repairCountAfter)
        throw new Error(CORRUPT);
      await this.audit(client, context, 'RECORD_REPAIR', 'RUNNING');
      return { persisted: true, refusal: null, run };
    });
  }

  private committedView(
    row: Record<string, unknown>,
    context: RunClaimRequest,
  ): AnalysisRunContractView {
    const run = storedView(row, context.runId);
    if (run.status !== 'RUNNING' || row.version !== context.expectedVersion + 1)
      throw new Error(CORRUPT);
    return run;
  }

  private async lock(
    client: AnalysisRunSqlClient,
    runId: string,
  ): Promise<boolean> {
    const row = one(
      await client.$queryRaw`SELECT id FROM analysis_runs WHERE id = ${runId}::uuid FOR UPDATE`,
    );
    if (!row) return false;
    if (row.id !== runId) throw new Error(CORRUPT);
    return true;
  }

  private async audit(
    client: AnalysisRunSqlClient,
    context: RunClaimRequest,
    action: 'CLAIM_RUN' | 'RECORD_REPAIR',
    fromState: 'QUEUED' | 'RUNNING',
  ): Promise<void> {
    const count = await client.$executeRaw`
      INSERT INTO analysis_run_audit
        (id, run_id, command, from_state, to_state, version_before, version_after, attempt_id)
      VALUES
        (${randomUUID()}::uuid, ${context.runId}::uuid, ${action}, ${fromState}, 'RUNNING',
         ${context.expectedVersion}, ${context.expectedVersion + 1}, ${context.attemptId}::uuid)
    `;
    if (count !== 1) throw new Error('analysis-run-postgres-audit-required');
  }
}
