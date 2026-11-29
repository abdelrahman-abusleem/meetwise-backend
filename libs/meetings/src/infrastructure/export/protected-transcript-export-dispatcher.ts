import type { ExportDownloadSqlClient } from './postgres-export-download.store';

export const PROTECTED_TRANSCRIPT_EXPORT_QUEUE = 'protected-transcript-export';
export const PROTECTED_TRANSCRIPT_EXPORT_JOB = 'generate.v1';

export interface ProtectedExportWakeupQueue {
  add(
    name: string,
    data: { exportId: string },
    options: {
      jobId: string;
      attempts: number;
      removeOnComplete: false;
      removeOnFail: false;
    },
  ): Promise<unknown>;
}
export interface ProtectedExportDispatchCursor {
  readonly createdAt: Date;
  readonly exportId: string;
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVALID = 'protected-export-dispatch-invalid';

// The committed request is the durable work inventory. Redis is a wake-up
// mechanism only. Failed jobs remain available for explicit reconciliation;
// offering an existing job does not mean that work was processed.
export class ProtectedTranscriptExportDispatcher {
  constructor(
    private readonly read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    private readonly queue: ProtectedExportWakeupQueue,
  ) {
    if (
      !read ||
      typeof read.$queryRaw !== 'function' ||
      !queue ||
      typeof queue.add !== 'function'
    )
      throw new Error(INVALID);
  }

  async dispatchPage(
    limit: number,
    cursor: ProtectedExportDispatchCursor | null = null,
  ): Promise<
    Readonly<{
      offered: number;
      next: ProtectedExportDispatchCursor | null;
    }>
  > {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (cursor !== null &&
        (!(cursor.createdAt instanceof Date) ||
          !Number.isFinite(cursor.createdAt.getTime()) ||
          !UUID.test(cursor.exportId)))
    )
      throw new Error(INVALID);
    const rows = await this.read.$queryRaw`
      SELECT e.id,e.created_at AS "createdAt"
      FROM export_requests e
      JOIN transcript_export_pins p ON p.export_id=e.id
        AND p.meeting_id=e.meeting_id AND p.requester_id=e.requester_id
      WHERE e.kind='TRANSCRIPT' AND e.status='QUEUED'
        AND e.format IN ('JSON','CSV')
        AND NOT EXISTS (SELECT 1 FROM export_execution_attempts a WHERE a.export_id=e.id)
        AND (${cursor === null} OR (e.created_at,e.id)>(
          ${cursor?.createdAt ?? new Date(0)},${cursor?.exportId ?? '00000000-0000-0000-0000-000000000000'}::uuid))
      ORDER BY e.created_at,e.id LIMIT ${limit}::integer
    `;
    if (rows.length > limit) throw new Error(INVALID);
    const page = rows.map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(INVALID);
      const row = raw as Record<string, unknown>;
      if (
        typeof row.id !== 'string' ||
        !UUID.test(row.id) ||
        !(row.createdAt instanceof Date) ||
        !Number.isFinite(row.createdAt.getTime())
      )
        throw new Error(INVALID);
      return { exportId: row.id, createdAt: new Date(row.createdAt) };
    });
    // All database reads finish before the first external queue effect.
    for (const row of page) {
      try {
        await this.queue.add(
          PROTECTED_TRANSCRIPT_EXPORT_JOB,
          { exportId: row.exportId },
          {
            jobId: 'protected-export-' + row.exportId,
            attempts: 1,
            removeOnComplete: false,
            removeOnFail: false,
          },
        );
      } catch {
        throw new Error('protected-export-dispatch-unavailable');
      }
    }
    return Object.freeze({
      offered: page.length,
      next: page.length === limit ? (page.at(-1) ?? null) : null,
    });
  }
}
