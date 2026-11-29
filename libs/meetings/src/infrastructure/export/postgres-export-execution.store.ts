import type {
  ExportKind,
  ExportFormat,
} from '../../application/export-request.repository';
import { ExportRequestPolicy } from '../../domain/export-request.policy';
import type {
  ExportDownloadSqlClient,
  ExportDownloadSqlRunner,
  VerifiedExportArtifact,
} from './postgres-export-download.store';

export interface ExportExecutionIdentity {
  readonly exportId: string;
  readonly attemptId: string;
}

export interface ExportExecutionContext extends ExportExecutionIdentity {
  readonly meetingId: string;
  readonly requesterId: string;
  readonly kind: ExportKind;
  readonly format: ExportFormat;
}

export interface ExportExecutionSource {
  readonly fingerprint: string;
  readonly sourceItems: readonly { id: string; status: string }[];
}

// A local trusted admission implementation must lock current authorization
// and exact pinned source records; fingerprint must cover the rendered source.
// No provider, file or network I/O is allowed within this transaction.
export interface ExportExecutionAdmission {
  readCurrentSource(
    read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    context: ExportExecutionContext,
  ): Promise<ExportExecutionSource | null>;
}

export interface ExportExecutionClaim extends ExportExecutionContext {
  readonly sourceFingerprint: string;
}

export interface ExportReadyCommand extends ExportExecutionIdentity {
  readonly sourceFingerprint: string;
  // Produced by the trusted artifact writer, never accepted from an HTTP DTO.
  readonly artifact: VerifiedExportArtifact;
  // Explicit approved expiry, not a generated default duration.
  readonly expiresAt: string;
}

const INVALID = 'export-execution-invalid';
const CORRUPT = 'export-execution-corrupt';
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const size = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[1-9]\d{0,18}$/.test(value) &&
  BigInt(value) <= 9223372036854775807n;
const mime: Readonly<Record<ExportFormat, string>> = Object.freeze({
  JSON: 'application/json',
  CSV: 'text/csv',
  PDF: 'application/pdf',
});
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}

function identity(input: ExportExecutionIdentity): ExportExecutionIdentity {
  if (!input || !id(input.exportId) || !id(input.attemptId))
    throw new Error(INVALID);
  return Object.freeze({
    exportId: input.exportId,
    attemptId: input.attemptId,
  });
}

type LockedExport = {
  context: ExportExecutionContext;
  meetingKind: string;
  status: string;
  idempotencyKeyProvided: boolean;
};

// Bounded execution adapter, not a full ExportRequestRepository. Expired
// attempts require explicit reconciliation; they are never reclaimed here.
export class PostgresExportExecutionStore {
  private readonly policy = new ExportRequestPolicy();

  constructor(
    private readonly runner: ExportDownloadSqlRunner,
    private readonly admission: ExportExecutionAdmission,
    private readonly leaseSeconds: number,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.readCurrentSource !== 'function' ||
      !Number.isSafeInteger(leaseSeconds) ||
      leaseSeconds <= 0 ||
      leaseSeconds > 2147483647
    )
      throw new Error(INVALID);
  }

  async claim(
    input: ExportExecutionIdentity,
  ): Promise<ExportExecutionClaim | null> {
    const command = identity(input);
    return this.runner.$transaction(async (tx) => {
      const locked = await this.lock(tx, command);
      if (!locked || locked.status !== 'QUEUED') return null;
      const source = await this.source(tx, locked);
      if (!source) return null;
      const count = await tx.$executeRaw`
        INSERT INTO export_execution_attempts(export_id,attempt_id,source_fingerprint,leased_until)
        VALUES(${command.exportId}::uuid,${command.attemptId}::uuid,${source},clock_timestamp()+${this.leaseSeconds}::integer*INTERVAL '1 second')
      `;
      if (count !== 1) throw new Error(CORRUPT);
      const changed = await tx.$executeRaw`
        UPDATE export_requests SET status='RUNNING'
        WHERE id=${command.exportId}::uuid AND status='QUEUED'
      `;
      if (changed !== 1) throw new Error(CORRUPT);
      return Object.freeze({ ...locked.context, sourceFingerprint: source });
    });
  }

  async ready(input: ExportReadyCommand): Promise<boolean> {
    const command = identity(input);
    if (
      !digest(input.sourceFingerprint) ||
      !input.artifact ||
      !size(input.artifact.byteSize) ||
      !digest(input.artifact.contentSha256) ||
      typeof input.expiresAt !== 'string'
    )
      throw new Error(INVALID);
    const expires = new Date(input.expiresAt);
    if (
      !Number.isFinite(expires.getTime()) ||
      expires.toISOString() !== input.expiresAt
    )
      throw new Error(INVALID);
    const packet = Object.freeze({
      sourceFingerprint: input.sourceFingerprint,
      byteSize: input.artifact.byteSize,
      contentSha256: input.artifact.contentSha256,
      expiresAt: input.expiresAt,
    });
    return this.runner.$transaction(async (tx) => {
      const locked = await this.lock(tx, command);
      if (!locked || locked.status !== 'RUNNING') return false;
      const attempt = await this.current(tx, command);
      if (!attempt || attempt !== packet.sourceFingerprint) return false;
      if ((await this.source(tx, locked)) !== attempt) return false;
      const count = await tx.$executeRaw`
        UPDATE export_requests SET status='READY',storage_key=${command.exportId},
          content_type=${mime[locked.context.format]},byte_size=${packet.byteSize}::bigint,
          content_sha256=${packet.contentSha256},expires_at=${packet.expiresAt}::timestamptz
        WHERE id=${command.exportId}::uuid AND status='RUNNING'
          AND ${packet.expiresAt}::timestamptz>clock_timestamp()
          AND EXISTS (SELECT 1 FROM export_execution_attempts a WHERE a.export_id=export_requests.id
            AND a.attempt_id=${command.attemptId}::uuid AND a.source_fingerprint=${attempt}
            AND a.leased_until>clock_timestamp())
      `;
      if (count !== 0 && count !== 1) throw new Error(CORRUPT);
      return count === 1;
    });
  }

  // Only the current attempt may report a known failure. An unknown artifact
  // effect is not a known failure and must be reconciled separately.
  async failKnown(input: ExportExecutionIdentity): Promise<boolean> {
    const command = identity(input);
    return this.runner.$transaction(async (tx) => {
      const locked = await this.lock(tx, command);
      if (!locked || locked.status !== 'RUNNING') return false;
      if (!(await this.current(tx, command))) return false;
      const count = await tx.$executeRaw`
        UPDATE export_requests SET status='FAILED'
        WHERE id=${command.exportId}::uuid AND status='RUNNING'
          AND EXISTS (SELECT 1 FROM export_execution_attempts a WHERE a.export_id=export_requests.id
            AND a.attempt_id=${command.attemptId}::uuid AND a.leased_until>clock_timestamp())
      `;
      if (count !== 0 && count !== 1) throw new Error(CORRUPT);
      return count === 1;
    });
  }

  private async lock(
    tx: ExportDownloadSqlClient,
    input: ExportExecutionIdentity,
  ): Promise<LockedExport | null> {
    const link = one(
      await tx.$queryRaw`SELECT meeting_id AS "meetingId",requester_id AS "requesterId" FROM export_requests WHERE id=${input.exportId}::uuid`,
    );
    if (!link) return null;
    if (!id(link.meetingId) || !id(link.requesterId)) throw new Error(CORRUPT);
    // User -> meeting -> export is the download store's lock order.
    const user = one(
      await tx.$queryRaw`SELECT id FROM users WHERE id=${link.requesterId}::uuid AND is_active AND NOT must_change_password FOR UPDATE`,
    );
    if (!user) return null;
    const meeting = one(
      await tx.$queryRaw`SELECT id,kind FROM meetings WHERE id=${link.meetingId}::uuid FOR UPDATE`,
    );
    if (!meeting || meeting.id !== link.meetingId) throw new Error(CORRUPT);
    if (meeting.kind !== 'TECH' && meeting.kind !== 'SALES') return null;
    const stored = one(
      await tx.$queryRaw`SELECT id,kind,format,status,idempotency_key AS "idempotencyKey" FROM export_requests WHERE id=${input.exportId}::uuid AND meeting_id=${link.meetingId}::uuid AND requester_id=${link.requesterId}::uuid FOR UPDATE`,
    );
    if (!stored) return null;
    if (
      stored.id !== input.exportId ||
      (stored.kind !== 'SUMMARY' &&
        stored.kind !== 'TRANSCRIPT' &&
        stored.kind !== 'ANALYSIS') ||
      (stored.format !== 'JSON' &&
        stored.format !== 'CSV' &&
        stored.format !== 'PDF') ||
      typeof stored.status !== 'string' ||
      typeof stored.idempotencyKey !== 'string'
    )
      throw new Error(CORRUPT);
    return {
      context: Object.freeze({
        ...input,
        meetingId: link.meetingId,
        requesterId: link.requesterId,
        kind: stored.kind,
        format: stored.format,
      }),
      meetingKind: meeting.kind,
      status: stored.status,
      idempotencyKeyProvided: stored.idempotencyKey.trim() !== '',
    };
  }

  private async source(
    tx: ExportDownloadSqlClient,
    locked: LockedExport,
  ): Promise<string | null> {
    const current = await this.admission.readCurrentSource(
      { $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values) },
      locked.context,
    );
    if (!current) return null;
    if (!digest(current.fingerprint) || !Array.isArray(current.sourceItems))
      throw new Error(CORRUPT);
    const sourceItems: ExportExecutionSource['sourceItems'] =
      current.sourceItems;
    const result = this.policy.evaluate({
      command: 'WORKER_EXPORT_GATE',
      surface: 'WORKER',
      kind: locked.context.kind,
      meetingKind: locked.meetingKind,
      exporterAuthorized: true,
      idempotencyKeyProvided: locked.idempotencyKeyProvided,
      sourceItems: [...sourceItems],
    });
    return result.ok ? current.fingerprint : null;
  }

  private async current(
    tx: ExportDownloadSqlClient,
    input: ExportExecutionIdentity,
  ): Promise<string | null> {
    const row = one(
      await tx.$queryRaw`SELECT source_fingerprint AS "sourceFingerprint" FROM export_execution_attempts WHERE export_id=${input.exportId}::uuid AND attempt_id=${input.attemptId}::uuid AND leased_until>clock_timestamp() FOR SHARE`,
    );
    if (!row) return null;
    if (!digest(row.sourceFingerprint)) throw new Error(CORRUPT);
    return row.sourceFingerprint;
  }
}
