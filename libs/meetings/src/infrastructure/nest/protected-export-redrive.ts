import type { Queue } from 'bullmq';
import type { ExportDownloadSqlClient } from '../export/postgres-export-download.store';
import { PROTECTED_TRANSCRIPT_EXPORT_JOB } from '../export/protected-transcript-export-dispatcher';

export type ProtectedExportRedriveResult = 'OFFERED' | 'NOT_ELIGIBLE';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Explicit internal recovery turn only. No HTTP route or automatic retry.
// The worker still rechecks current authority and atomically claims the
// durable request before performing any external storage effects.
export class ProtectedExportRedrive {
  constructor(
    private readonly read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    private readonly queue: Pick<Queue<unknown>, 'getJob'>,
  ) {
    if (
      !read ||
      typeof read.$queryRaw !== 'function' ||
      !queue ||
      typeof queue.getJob !== 'function'
    )
      throw new Error('protected-export-redrive-config-invalid');
  }

  async redriveDeferred(
    exportId: string,
  ): Promise<ProtectedExportRedriveResult> {
    if (typeof exportId !== 'string' || !UUID.test(exportId))
      throw new Error('protected-export-redrive-invalid');
    const jobId = 'protected-export-' + exportId;
    const rows = await this.read.$queryRaw`
      SELECT e.id FROM export_requests e
      JOIN transcript_export_pins p ON p.export_id=e.id
        AND p.meeting_id=e.meeting_id AND p.requester_id=e.requester_id
      WHERE e.id=${exportId}::uuid AND e.kind='TRANSCRIPT'
        AND e.format IN ('JSON','CSV') AND e.status='QUEUED'
        AND NOT EXISTS (SELECT 1 FROM export_execution_attempts a
          WHERE a.export_id=e.id)
    `;
    if (!rows.length) return 'NOT_ELIGIBLE';
    if (
      rows.length !== 1 ||
      !rows[0] ||
      typeof rows[0] !== 'object' ||
      Reflect.get(rows[0], 'id') !== exportId
    )
      throw new Error('protected-export-redrive-state-corrupt');
    try {
      const job = await this.queue.getJob(jobId);
      if (
        !job ||
        job.id !== jobId ||
        job.name !== PROTECTED_TRANSCRIPT_EXPORT_JOB ||
        job.failedReason !== 'protected-export-deferred' ||
        !job.data ||
        typeof job.data !== 'object' ||
        Array.isArray(job.data) ||
        Object.keys(job.data).length !== 1 ||
        Object.getOwnPropertyDescriptor(job.data, 'exportId')?.value !==
          exportId ||
        (await job.getState()) !== 'failed'
      )
        return 'NOT_ELIGIBLE';
      await job.retry('failed');
      return 'OFFERED';
    } catch {
      // A concurrent retry or uncertain Redis effect is not a success.
      throw new Error('protected-export-redrive-unavailable');
    }
  }
}
