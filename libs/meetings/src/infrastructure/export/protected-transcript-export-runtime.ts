import { randomUUID } from 'node:crypto';
import type { TranscriptEnvelope } from '../transcript-envelope';
import {
  composeProtectedExportCore,
  type ProtectedExportCoreConfig,
} from './protected-export-core';
import {
  PostgresTranscriptExportRequests,
  type TranscriptPurposeAuthority,
} from './postgres-transcript-export-requests';
import { PostgresTranscriptExportSnapshot } from './postgres-transcript-export-snapshot';
import { PostgresProtectedExportReconciliationStore } from './postgres-protected-export-reconciliation.store';
import { TranscriptProtectedExportSource } from './transcript-protected-export-source';

export interface TranscriptExportExpiryAuthority {
  // Server-side approved expiry for this request, not a queue payload field.
  expiresAt(exportId: string): Promise<string | null>;
}
export interface ProtectedTranscriptExportRuntimeConfig extends Omit<
  ProtectedExportCoreConfig,
  'source'
> {
  readonly authority: TranscriptPurposeAuthority;
  readonly transcriptEncryption: Pick<TranscriptEnvelope, 'open'>;
  readonly maxTranscriptBytes: number;
  readonly expiry: TranscriptExportExpiryAuthority;
}
export type ProtectedTranscriptWorkerVerdict =
  'ACK' | 'DEFER' | 'RECONCILIATION_REQUIRED' | 'REFUSED';

type Observed = 'QUEUED' | 'RUNNING' | 'STALE' | 'SETTLED' | 'UNAVAILABLE';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Queue-independent runtime. An actual queue consumer must preserve these
// verdicts, not acknowledge DEFER or unknown storage effects as success.
export function composeProtectedTranscriptExportRuntime(
  config: ProtectedTranscriptExportRuntimeConfig,
) {
  if (!config?.expiry || typeof config.expiry.expiresAt !== 'function')
    throw new Error('transcript-export-expiry-authority-required');
  const requests = new PostgresTranscriptExportRequests(
    config.runner,
    config.authority,
  );
  const reader = new PostgresTranscriptExportSnapshot(
    config.transcriptEncryption,
    config.maxTranscriptBytes,
  );
  const core = composeProtectedExportCore({
    ...config,
    source: new TranscriptProtectedExportSource(requests, reader),
  });

  async function observe(exportId: string): Promise<Observed> {
    const rows = await config.runner.$queryRaw`
      SELECT e.status,e.format,a.attempt_id AS "attemptId",
        a.leased_until>clock_timestamp() AS "leaseActive"
      FROM export_requests e
      JOIN transcript_export_pins p ON p.export_id=e.id
        AND p.meeting_id=e.meeting_id AND p.requester_id=e.requester_id
      LEFT JOIN export_execution_attempts a ON a.export_id=e.id
      WHERE e.id=${exportId}::uuid AND e.kind='TRANSCRIPT'
    `;
    if (!rows.length) return 'UNAVAILABLE';
    if (rows.length !== 1)
      throw new Error('transcript-export-runtime-state-corrupt');
    const raw: unknown = rows[0];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('transcript-export-runtime-state-corrupt');
    const row = raw as Record<string, unknown>;
    // The currently composed renderer only supports JSON and CSV.
    if (row.format !== 'JSON' && row.format !== 'CSV') return 'UNAVAILABLE';
    if (row.status === 'QUEUED' && row.attemptId === null) return 'QUEUED';
    if (typeof row.attemptId !== 'string' || !UUID.test(row.attemptId))
      throw new Error('transcript-export-runtime-state-corrupt');
    if (row.status === 'RUNNING') {
      if (typeof row.leaseActive !== 'boolean')
        throw new Error('transcript-export-runtime-state-corrupt');
      return row.leaseActive ? 'RUNNING' : 'STALE';
    }
    if (['READY', 'FAILED', 'EXPIRED'].includes(String(row.status)))
      return 'SETTLED';
    throw new Error('transcript-export-runtime-state-corrupt');
  }

  async function runTurn(
    payload: unknown,
  ): Promise<ProtectedTranscriptWorkerVerdict> {
    if (
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      Object.keys(payload).length !== 1
    )
      return 'REFUSED';
    const exportId: unknown = Object.getOwnPropertyDescriptor(
      payload,
      'exportId',
    )?.value;
    if (typeof exportId !== 'string' || !UUID.test(exportId)) return 'REFUSED';
    const state = await observe(exportId);
    if (state === 'UNAVAILABLE') return 'REFUSED';
    if (state === 'SETTLED') return 'ACK';
    if (state === 'RUNNING') return 'DEFER';
    if (state === 'STALE') return 'RECONCILIATION_REQUIRED';
    const expiresAt = await config.expiry.expiresAt(exportId);
    if (expiresAt === null) return 'DEFER';
    const expiry = new Date(expiresAt);
    if (
      !Number.isFinite(expiry.getTime()) ||
      expiry.toISOString() !== expiresAt
    )
      throw new Error('transcript-export-runtime-expiry-invalid');
    if (expiry.getTime() <= Date.now()) return 'DEFER';
    const result = await core.generation.execute({
      exportId,
      attemptId: randomUUID(),
      expiresAt,
    });
    const after = await observe(exportId);
    if (after === 'SETTLED') return 'ACK';
    if (result === 'RECONCILIATION_REQUIRED' || after === 'STALE')
      return 'RECONCILIATION_REQUIRED';
    if (result === 'READY' || result === 'FAILED')
      throw new Error('transcript-export-runtime-state-corrupt');
    return 'DEFER';
  }

  return Object.freeze({
    requests,
    delivery: core.delivery,
    reconciliation: new PostgresProtectedExportReconciliationStore(
      config.runner,
    ),
    runTurn,
  });
}
