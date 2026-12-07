import { randomUUID } from 'node:crypto';
import type {
  ExportFormat,
  ExportJobContractView,
  ExportStatus,
} from '../../application/export-request.repository';
import type { ProtectedExportPurpose } from './protected-export-core';
import type { ExportExecutionContext } from './postgres-export-execution.store';
import type {
  ExportDownloadIdentity,
  ExportDownloadSqlClient,
  ExportDownloadSqlRunner,
} from './postgres-export-download.store';
import type { PinnedTranscriptIdentity } from './postgres-transcript-export-snapshot';
import type {
  AuthorizedTranscriptPin,
  TranscriptExportAdmission,
} from './transcript-protected-export-source';

type Read = Pick<ExportDownloadSqlClient, '$queryRaw'>;
export interface TranscriptExportRequest {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly pin: PinnedTranscriptIdentity;
  readonly format: ExportFormat;
  readonly idempotencyKey: string;
}

export interface TranscriptPurposeAuthority {
  // Must authorize this exact revision and purpose under the supplied locks.
  // Request/session checks alone are not a content grant.
  authorize(
    read: Read,
    pin: PinnedTranscriptIdentity,
    requesterId: string,
    purpose: 'REQUEST' | 'METADATA' | ProtectedExportPurpose,
    actor?: ExportDownloadIdentity,
  ): Promise<boolean>;
}

const INVALID = 'transcript-export-request-invalid';
const CORRUPT = 'transcript-export-request-corrupt';
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const hash = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(CORRUPT);
  return row as Record<string, unknown>;
}

function samePin(a: PinnedTranscriptIdentity, b: PinnedTranscriptIdentity) {
  return (
    a.meetingId === b.meetingId &&
    a.transcriptId === b.transcriptId &&
    a.revision === b.revision &&
    a.snapshotHash === b.snapshotHash
  );
}

// Opt-in request adapter. No queue acknowledgement or default expiry.
// Current content-purpose authority is mandatory on every replay/read.
export class PostgresTranscriptExportRequests implements TranscriptExportAdmission {
  constructor(
    private readonly runner: ExportDownloadSqlRunner,
    private readonly authority: TranscriptPurposeAuthority,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !authority ||
      typeof authority.authorize !== 'function'
    )
      throw new Error(INVALID);
  }

  async create(
    input: TranscriptExportRequest,
  ): Promise<Readonly<{ exportId: string; created: boolean }> | null> {
    if (
      !input ||
      !id(input.actorId) ||
      !id(input.familyId) ||
      !Number.isSafeInteger(input.tokenVersion) ||
      input.tokenVersion < 0 ||
      input.tokenVersion > 2147483647 ||
      !input.pin ||
      !id(input.pin.meetingId) ||
      !id(input.pin.transcriptId) ||
      !Number.isSafeInteger(input.pin.revision) ||
      input.pin.revision <= 0 ||
      input.pin.revision > 2147483647 ||
      !hash(input.pin.snapshotHash) ||
      (input.format !== 'JSON' && input.format !== 'CSV') ||
      typeof input.idempotencyKey !== 'string' ||
      !input.idempotencyKey.trim() ||
      input.idempotencyKey.length > 128
    )
      throw new Error(INVALID);
    const request = Object.freeze({
      ...input,
      pin: Object.freeze({ ...input.pin }),
    });
    return this.runner.$transaction(async (tx) => {
      const session = one(
        await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${request.familyId}::uuid AND user_id=${request.actorId}::uuid AND token_version=${request.tokenVersion} AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`,
      );
      if (!session) return null;
      const user = one(
        await tx.$queryRaw`SELECT id FROM users WHERE id=${request.actorId}::uuid AND is_active AND NOT must_change_password AND token_version=${request.tokenVersion} FOR UPDATE`,
      );
      if (!user) return null;
      const meetingKind = await this.scope(tx, request.pin, request.actorId);
      if (!meetingKind) return null;
      const existing = one(
        await tx.$queryRaw`SELECT id,kind,format FROM export_requests WHERE meeting_id=${request.pin.meetingId}::uuid AND requester_id=${request.actorId}::uuid AND idempotency_key=${request.idempotencyKey} FOR UPDATE`,
      );
      const exportId = existing ? existing.id : randomUUID();
      if (!id(exportId)) throw new Error(CORRUPT);
      const actor = Object.freeze({
        actorId: request.actorId,
        familyId: request.familyId,
        tokenVersion: request.tokenVersion,
        exportId,
      });
      const pin = request.pin;
      const head = one(
        await tx.$queryRaw`SELECT id FROM transcripts WHERE id=${pin.transcriptId}::uuid AND meeting_id=${pin.meetingId}::uuid AND revision=${pin.revision} AND snapshot_hash=${pin.snapshotHash} AND state='COMPLETE' AND NOT is_partial FOR SHARE`,
      );
      if (!head) return null;
      if (
        (await this.authority.authorize(
          this.readOnly(tx),
          pin,
          request.actorId,
          'REQUEST',
          actor,
        )) !== true
      )
        return null;
      const stillActive = one(
        await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${actor.familyId}::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp()`,
      );
      if (!stillActive) return null;
      if (existing) {
        if (
          existing.kind !== 'TRANSCRIPT' ||
          existing.format !== request.format
        )
          return null;
        const stored = await this.pin(
          tx,
          exportId,
          pin.meetingId,
          actor.actorId,
        );
        return stored && samePin(stored, pin)
          ? Object.freeze({ exportId, created: false })
          : null;
      }
      const created = await tx.$executeRaw`
        INSERT INTO export_requests(id,meeting_id,requester_id,idempotency_key,kind,format)
        VALUES(${exportId}::uuid,${pin.meetingId}::uuid,${actor.actorId}::uuid,${request.idempotencyKey},'TRANSCRIPT',${request.format})
      `;
      if (created !== 1) throw new Error(CORRUPT);
      const pinned = await tx.$executeRaw`
        INSERT INTO transcript_export_pins(export_id,meeting_id,requester_id,transcript_id,revision,snapshot_hash)
        VALUES(${exportId}::uuid,${pin.meetingId}::uuid,${actor.actorId}::uuid,${pin.transcriptId}::uuid,${pin.revision},${pin.snapshotHash})
      `;
      if (pinned !== 1) throw new Error(CORRUPT);
      return Object.freeze({ exportId, created: true });
    });
  }

  async metadata(
    input: ExportDownloadIdentity,
  ): Promise<ExportJobContractView | null> {
    if (
      !input ||
      !id(input.actorId) ||
      !id(input.familyId) ||
      !id(input.exportId) ||
      !Number.isSafeInteger(input.tokenVersion) ||
      input.tokenVersion < 0 ||
      input.tokenVersion > 2147483647
    )
      throw new Error(INVALID);
    const actor = Object.freeze({ ...input });
    return this.runner.$transaction(async (tx) => {
      const session = one(
        await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${actor.familyId}::uuid AND user_id=${actor.actorId}::uuid AND token_version=${actor.tokenVersion} AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`,
      );
      if (!session) return null;
      const user = one(
        await tx.$queryRaw`SELECT id FROM users WHERE id=${actor.actorId}::uuid AND is_active AND NOT must_change_password AND token_version=${actor.tokenVersion} FOR UPDATE`,
      );
      if (!user) return null;
      const link = one(
        await tx.$queryRaw`SELECT meeting_id AS "meetingId" FROM export_requests WHERE id=${actor.exportId}::uuid AND requester_id=${actor.actorId}::uuid AND kind='TRANSCRIPT'`,
      );
      if (!link) return null;
      if (!id(link.meetingId)) throw new Error(CORRUPT);
      const meetingId = link.meetingId;
      if (!(await this.scope(tx, { meetingId }, actor.actorId))) return null;
      const stored = one(
        await tx.$queryRaw`SELECT status,expires_at AS "expiresAt" FROM export_requests WHERE id=${actor.exportId}::uuid AND meeting_id=${meetingId}::uuid AND requester_id=${actor.actorId}::uuid AND kind='TRANSCRIPT' FOR SHARE`,
      );
      if (!stored) return null;
      const pin = await this.pin(tx, actor.exportId, meetingId, actor.actorId);
      if (!pin) return null;
      if (
        (await this.authority.authorize(
          this.readOnly(tx),
          pin,
          actor.actorId,
          'METADATA',
          actor,
        )) !== true
      )
        return null;
      const active = one(
        await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${actor.familyId}::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp()`,
      );
      if (!active) return null;
      if (
        typeof stored.status !== 'string' ||
        !['QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED'].includes(
          stored.status,
        ) ||
        (stored.expiresAt !== null &&
          (!(stored.expiresAt instanceof Date) ||
            !Number.isFinite(stored.expiresAt.getTime())))
      )
        throw new Error(CORRUPT);
      return Object.freeze({
        id: actor.exportId,
        status: stored.status as ExportStatus,
        expiresAt: stored.expiresAt?.toISOString() ?? null,
      });
    });
  }

  async resolve(
    read: Read,
    context: ExportExecutionContext,
    purpose: ProtectedExportPurpose,
    actor?: ExportDownloadIdentity,
  ): Promise<AuthorizedTranscriptPin | null> {
    if (
      context.kind !== 'TRANSCRIPT' ||
      (purpose !== 'GENERATE' && purpose !== 'DOWNLOAD') ||
      (purpose === 'DOWNLOAD' &&
        (!actor ||
          actor.exportId !== context.exportId ||
          actor.actorId !== context.requesterId))
    )
      return null;
    const kind = await this.scope(read, context, context.requesterId);
    if (!kind) return null;
    const pin = await this.pin(
      read,
      context.exportId,
      context.meetingId,
      context.requesterId,
    );
    if (!pin) return null;
    if (
      (await this.authority.authorize(
        this.readOnly(read),
        pin,
        context.requesterId,
        purpose,
        actor,
      )) !== true
    )
      return null;
    return Object.freeze({ ...pin, meetingKind: kind });
  }

  private readOnly(tx: Read): Read {
    return { $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values) };
  }

  private async scope(
    tx: Read,
    input: { readonly meetingId: string },
    actorId: string,
  ): Promise<'TECH' | 'SALES' | null> {
    const meeting = one(
      await tx.$queryRaw`SELECT kind,department_id AS "departmentId",visibility FROM meetings WHERE id=${input.meetingId}::uuid FOR UPDATE`,
    );
    if (
      !meeting ||
      (meeting.kind !== 'TECH' && meeting.kind !== 'SALES') ||
      !id(meeting.departmentId) ||
      (meeting.visibility !== 'PRIVATE' && meeting.visibility !== 'DEPARTMENT')
    )
      return null;
    const department = one(
      await tx.$queryRaw`SELECT id FROM departments WHERE id=${meeting.departmentId}::uuid AND kind=${meeting.kind}::"DepartmentKind" AND status='ACTIVE' FOR SHARE`,
    );
    if (!department) return null;
    if (department.id !== meeting.departmentId) throw new Error(CORRUPT);
    const membership = one(
      await tx.$queryRaw`SELECT id FROM department_memberships WHERE department_id=${meeting.departmentId}::uuid AND user_id=${actorId}::uuid AND revoked_at IS NULL FOR UPDATE`,
    );
    if (!membership) return null;
    const access = one(
      await tx.$queryRaw`SELECT user_id FROM meeting_access WHERE meeting_id=${input.meetingId}::uuid AND user_id=${actorId}::uuid AND can_read_transcript FOR UPDATE`,
    );
    return access ? meeting.kind : null;
  }

  private async pin(
    tx: Read,
    exportId: string,
    meetingId: string,
    requesterId: string,
  ): Promise<PinnedTranscriptIdentity | null> {
    const row = one(
      await tx.$queryRaw`SELECT transcript_id AS "transcriptId",revision,snapshot_hash AS "snapshotHash" FROM transcript_export_pins WHERE export_id=${exportId}::uuid AND meeting_id=${meetingId}::uuid AND requester_id=${requesterId}::uuid FOR SHARE`,
    );
    if (!row) return null;
    if (
      !id(row.transcriptId) ||
      typeof row.revision !== 'number' ||
      !Number.isSafeInteger(row.revision) ||
      row.revision <= 0 ||
      !hash(row.snapshotHash)
    )
      throw new Error(CORRUPT);
    return Object.freeze({
      meetingId,
      transcriptId: row.transcriptId,
      revision: row.revision,
      snapshotHash: row.snapshotHash,
    });
  }
}
