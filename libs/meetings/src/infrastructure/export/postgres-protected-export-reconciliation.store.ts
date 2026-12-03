import type { ExportDownloadSqlClient } from './postgres-export-download.store';

export interface StaleProtectedExport {
  readonly exportId: string;
  readonly attemptId: string;
  readonly leasedUntil: string;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[0-9a-f]{12}$/;
const INVALID = 'protected-export-reconciliation-invalid';
const CORRUPT = 'protected-export-reconciliation-corrupt';

// Internal read-only inventory, not an authorization or retry command.
// A stale lease does not prove that an external storage effect failed.
export class PostgresProtectedExportReconciliationStore {
  constructor(
    private readonly read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
  ) {
    if (!read || typeof read.$queryRaw !== 'function')
      throw new Error(INVALID);
  }

  async listStale(
    limit: number,
    afterExportId: string | null = null,
  ): Promise<
    Readonly<{
      items: readonly StaleProtectedExport[];
      next: string | null;
    }>
  > {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (afterExportId !== null &&
        (typeof afterExportId !== 'string' || !UUID.test(afterExportId)))
    )
      throw new Error(INVALID);
    const rows = await this.read.$queryRaw`
      SELECT e.id AS "exportId",a.attempt_id AS "attemptId",
        a.leased_until AS "leasedUntil"
      FROM export_requests e
      JOIN transcript_export_pins p ON p.export_id=e.id
        AND p.meeting_id=e.meeting_id AND p.requester_id=e.requester_id
      JOIN export_execution_attempts a ON a.export_id=e.id
      WHERE e.kind='TRANSCRIPT' AND e.format IN ('JSON','CSV')
        AND e.status='RUNNING' AND a.leased_until<=statement_timestamp()
        AND (${afterExportId}::uuid IS NULL OR e.id>${afterExportId}::uuid)
      ORDER BY e.id LIMIT ${limit}::integer
    `;
    if (!Array.isArray(rows) || rows.length > limit)
      throw new Error(CORRUPT);
    let previous = afterExportId;
    const items = rows.map((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(CORRUPT);
      const row = raw as Record<string, unknown>;
      if (
        typeof row.exportId !== 'string' ||
        !UUID.test(row.exportId) ||
        (previous !== null && row.exportId <= previous) ||
        typeof row.attemptId !== 'string' ||
        !UUID.test(row.attemptId) ||
        !(row.leasedUntil instanceof Date) ||
        !Number.isFinite(row.leasedUntil.getTime())
      )
        throw new Error(CORRUPT);
      previous = row.exportId;
      return Object.freeze({
        exportId: row.exportId,
        attemptId: row.attemptId,
        leasedUntil: row.leasedUntil.toISOString(),
      });
    });
    return Object.freeze({
      items: Object.freeze(items),
      next: items.length === limit ? previous : null,
    });
  }
}
