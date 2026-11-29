import { randomUUID } from 'node:crypto';
import type {
  RunSettleRequest,
  RunSettleResult,
} from '../../application/analysis-run.repository';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

export interface ProtectedFailureIdentity {
  readonly runId: string;
  readonly attemptId: string;
  readonly expectedVersion: number;
  readonly reasonRef: string;
}

// The trusted local protected-content adapter must authenticate the immutable
// encrypted reference and its run/attempt/version binding. No remote I/O.
export interface ProtectedFailureVerifier {
  verify(
    client: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    identity: ProtectedFailureIdentity,
  ): Promise<boolean>;
}

const INVALID = 'analysis-failure-settlement-invalid';
const CORRUPT = 'analysis-failure-settlement-corrupt';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function isId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}
const refused = (): RunSettleResult => ({
  settled: false,
  refusal: 'SETTLE_RACE_LOST',
  run: null,
});

// Bounded FAILED settlement only; not a complete AnalysisRunRepository.
export class PostgresAnalysisFailureSettlementStore {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly verifier: ProtectedFailureVerifier,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !verifier ||
      typeof verifier.verify !== 'function'
    )
      throw new Error(INVALID);
  }

  async settleRun(request: RunSettleRequest): Promise<RunSettleResult> {
    if (
      !request ||
      request.outcome !== 'FAILED' ||
      !isId(request.runId) ||
      !isId(request.attemptId) ||
      !Number.isSafeInteger(request.expectedVersion) ||
      request.expectedVersion < 0 ||
      request.expectedVersion >= 2147483647 ||
      !isId(request.failureReason)
    )
      throw new Error(INVALID);
    const {
      runId,
      attemptId,
      expectedVersion,
      failureReason: reasonRef,
    } = request;
    const identity = Object.freeze({
      runId,
      attemptId,
      expectedVersion,
      reasonRef,
    });
    return this.runner.$transaction(async (client) => {
      const locked = one(
        await client.$queryRaw`
        SELECT id FROM analysis_runs WHERE id = ${runId}::uuid FOR UPDATE
      `,
      );
      if (!locked) return refused();
      if (locked.id !== runId) throw new Error(CORRUPT);
      const current = one(
        await client.$queryRaw`
        SELECT id FROM analysis_runs WHERE id = ${runId}::uuid
          AND state = 'RUNNING' AND attempt_id = ${attemptId}::uuid
          AND version = ${expectedVersion} AND leased_until > clock_timestamp()
      `,
      );
      if (!current) return refused();
      if (current.id !== runId) throw new Error(CORRUPT);
      if (
        (await this.verifier.verify(
          {
            $queryRaw: (query, ...values) => client.$queryRaw(query, ...values),
          },
          identity,
        )) !== true
      )
        throw new Error('analysis-failure-reference-unverified');
      const settled = one(
        await client.$queryRaw`
        UPDATE analysis_runs SET state = 'FAILED', version = version + 1,
          attempt_id = NULL, leased_until = NULL, failure_reason_encrypted_ref = ${reasonRef}
        WHERE id = ${runId}::uuid AND state = 'RUNNING'
          AND attempt_id = ${attemptId}::uuid AND version = ${expectedVersion}
          AND leased_until > clock_timestamp()
        RETURNING id, state AS "status", repair_count AS "repairCount", version
      `,
      );
      if (!settled) return refused();
      if (
        settled.id !== runId ||
        settled.status !== 'FAILED' ||
        settled.version !== expectedVersion + 1 ||
        typeof settled.repairCount !== 'number' ||
        !Number.isInteger(settled.repairCount) ||
        settled.repairCount < 0 ||
        settled.repairCount > 3
      )
        throw new Error(CORRUPT);
      const count = await client.$executeRaw`
        INSERT INTO analysis_run_audit (id, run_id, command, from_state, to_state, version_before, version_after, attempt_id)
        VALUES (${randomUUID()}::uuid, ${runId}::uuid, 'SETTLE_FAILED', 'RUNNING', 'FAILED', ${expectedVersion}, ${expectedVersion + 1}, ${attemptId}::uuid)
      `;
      if (count !== 1) throw new Error(CORRUPT);
      // analysis.finished.v1 is defined for VALIDATED / NEEDS_REVIEW only.
      return {
        settled: true,
        refusal: null,
        run: Object.freeze({
          id: runId,
          status: 'FAILED',
          repairCount: settled.repairCount,
        }),
      };
    });
  }
}
