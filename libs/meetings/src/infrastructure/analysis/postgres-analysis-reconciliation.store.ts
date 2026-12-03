import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';

export interface StaleAnalysisAttempt {
  readonly runId: string;
  readonly attemptId: string;
  readonly version: number;
  readonly repairCount: number;
  readonly leasedUntil: string;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const INVALID = 'analysis-reconciliation-invalid';
const CORRUPT = 'analysis-reconciliation-corrupt';

// Expired leases prove loss of ownership, not the outcome of a model call.
// Inventory only: no reclaim, provider invocation, or data disclosure.
export class PostgresAnalysisReconciliationStore {
  constructor(private readonly read: Pick<AnalysisRunSqlClient, '$queryRaw'>) {
    if (!read || typeof read.$queryRaw !== 'function') throw new Error(INVALID);
  }

  async listStale(
    limit: number,
    afterRunId: string | null = null,
  ): Promise<
    Readonly<{
      items: readonly StaleAnalysisAttempt[];
      next: string | null;
    }>
  > {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (afterRunId !== null && !id(afterRunId))
    )
      throw new Error(INVALID);
    const rows = await this.read.$queryRaw`
      SELECT id AS "runId",attempt_id AS "attemptId",version,
        repair_count AS "repairCount",leased_until AS "leasedUntil"
      FROM analysis_runs WHERE state='RUNNING'
        AND leased_until<=statement_timestamp()
        AND (${afterRunId}::uuid IS NULL OR id>${afterRunId}::uuid)
      ORDER BY id LIMIT ${limit}::integer
    `;
    if (!Array.isArray(rows) || rows.length > limit) throw new Error(CORRUPT);
    let previous = afterRunId;
    const items = rows.map((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(CORRUPT);
      const row = raw as Record<string, unknown>;
      if (
        !id(row.runId) ||
        (previous !== null && row.runId <= previous) ||
        !id(row.attemptId) ||
        typeof row.version !== 'number' ||
        !Number.isSafeInteger(row.version) ||
        row.version < 0 ||
        typeof row.repairCount !== 'number' ||
        !Number.isSafeInteger(row.repairCount) ||
        row.repairCount < 0 ||
        row.repairCount > 3 ||
        !(row.leasedUntil instanceof Date) ||
        !Number.isFinite(row.leasedUntil.getTime())
      )
        throw new Error(CORRUPT);
      previous = row.runId;
      return Object.freeze({
        runId: row.runId,
        attemptId: row.attemptId,
        version: row.version,
        repairCount: row.repairCount,
        leasedUntil: row.leasedUntil.toISOString(),
      });
    });
    return Object.freeze({
      items: Object.freeze(items),
      next: items.length === limit ? previous : null,
    });
  }
}
