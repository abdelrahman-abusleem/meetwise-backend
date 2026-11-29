import type { ExportDownloadSqlRunner } from './postgres-export-download.store';

export type ExportExpiryResult = 'EXPIRED' | 'NOT_DUE_OR_MISSING';

// Explicit internal maintenance command. Uses only a previously persisted,
// approved expiry; does not choose durations, delete objects or start timers.
export class PostgresExportExpiryStore {
  constructor(private readonly runner: ExportDownloadSqlRunner) {
    if (!runner || typeof runner.$transaction !== 'function')
      throw new Error('export-expiry-runner-required');
  }

  async expireIfDue(exportId: string): Promise<ExportExpiryResult> {
    if (
      typeof exportId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(exportId)
    )
      throw new Error('export-expiry-identity-invalid');
    return this.runner.$transaction(async (tx) => {
      // The request's existing trigger obtains a meeting lock. Acquire that
      // lock before the export lock, matching the download authorization path.
      await tx.$queryRaw`SELECT m.id FROM meetings m JOIN export_requests e ON e.meeting_id=m.id WHERE e.id=${exportId}::uuid FOR UPDATE OF m`;
      await tx.$queryRaw`SELECT id FROM export_requests WHERE id=${exportId}::uuid FOR UPDATE`;
      const count =
        await tx.$executeRaw`UPDATE export_requests SET status='EXPIRED'
        WHERE id=${exportId}::uuid AND status='READY' AND expires_at<=clock_timestamp()`;
      if (count === 0) return 'NOT_DUE_OR_MISSING';
      if (count !== 1) throw new Error('export-expiry-write-corrupt');
      return 'EXPIRED';
    });
  }
}
