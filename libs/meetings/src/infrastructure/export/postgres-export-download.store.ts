import { randomUUID } from 'node:crypto';
import type {
  ExportKind,
  ExportFormat,
} from '../../application/export-request.repository';
import type { ExportExecutionClaim } from './postgres-export-execution.store';

export interface ExportDownloadSqlClient {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<readonly unknown[]>;
  $executeRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<number>;
}
export interface ExportDownloadSqlRunner extends ExportDownloadSqlClient {
  $transaction<T>(
    work: (client: ExportDownloadSqlClient) => Promise<T>,
  ): Promise<T>;
}
export interface ExportDownloadIdentity {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly exportId: string;
}
export interface VerifiedExportArtifact {
  // Obtained from verified local bytes by the trusted delivery adapter, not HTTP input.
  readonly byteSize: string;
  readonly contentSha256: string;
}
export interface ExportDownloadSourceFacts extends VerifiedExportArtifact {
  readonly exportId: string;
  readonly meetingId: string;
  readonly departmentId: string;
  readonly meetingKind: 'TECH' | 'SALES';
  readonly visibility: 'PRIVATE' | 'DEPARTMENT';
  readonly kind: ExportKind;
  readonly format: ExportFormat;
  readonly contentType: string;
  readonly storageRef: string;
  readonly canReadTranscript: boolean;
  readonly expiresAt: string;
  readonly execution?: ExportExecutionClaim;
}
// Required local binding: verify the exact pinned source and current purpose
// ACL, locking authorization/source records in the SAME transaction. No I/O.
export interface ExportDownloadAdmission {
  verifyCurrentSource(
    read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    actor: ExportDownloadIdentity,
    artifact: ExportDownloadSourceFacts,
  ): Promise<boolean>;
}
export type AuditedExportDownload = Readonly<{
  auditId: string;
  exportId: string;
  kind: ExportKind;
  format: ExportFormat;
  storageRef: string;
  byteSize: string;
  contentSha256: string;
  contentType: string;
  expiresAt: string;
}>;
const CORRUPT = 'export-download-corrupt';
const INVALID = 'export-download-invalid';
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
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
const kind = (value: unknown): value is ExportKind =>
  value === 'SUMMARY' || value === 'TRANSCRIPT' || value === 'ANALYSIS';
const format = (value: unknown): value is ExportFormat =>
  value === 'JSON' || value === 'CSV' || value === 'PDF';

// Bounded local-store candidate for current department-member creators only.
// Does not deliver bytes, implement global exceptions or choose an expiry.
export class PostgresExportDownloadStore {
  constructor(
    private readonly runner: ExportDownloadSqlRunner,
    private readonly admission: ExportDownloadAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.verifyCurrentSource !== 'function'
    )
      throw new Error(INVALID);
  }
  async authorizeAndAudit(
    input: ExportDownloadIdentity,
    verified: VerifiedExportArtifact,
    expectedExecution?: ExportExecutionClaim,
  ): Promise<AuditedExportDownload | null> {
    if (
      !verified ||
      !size(verified.byteSize) ||
      !digest(verified.contentSha256)
    )
      throw new Error(INVALID);
    const actor = this.actor(input);
    const artifact = Object.freeze({
      byteSize: verified.byteSize,
      contentSha256: verified.contentSha256,
    });
    const expected = expectedExecution
      ? Object.freeze({ ...expectedExecution })
      : undefined;
    return this.runner.$transaction(async (tx) => {
      const facts = await this.authorize(
        tx,
        actor,
        expected !== undefined,
        artifact,
      );
      if (
        !facts ||
        facts.byteSize !== artifact.byteSize ||
        facts.contentSha256 !== artifact.contentSha256 ||
        (expected &&
          (!facts.execution || !this.sameExecution(facts.execution, expected)))
      )
        return null;
      const meetingId = facts.meetingId;
      const auditId = randomUUID();
      const count =
        await tx.$executeRaw`INSERT INTO export_download_audit(id,export_id,meeting_id,requester_id)
        SELECT ${auditId}::uuid,e.id,e.meeting_id,e.requester_id FROM export_requests e
        WHERE e.id=${actor.exportId}::uuid AND e.meeting_id=${meetingId}::uuid AND e.requester_id=${actor.actorId}::uuid
          AND e.status='READY' AND e.expires_at>clock_timestamp() AND e.storage_key=${facts.storageRef} AND e.content_type=${facts.contentType} AND e.byte_size=${facts.byteSize}::bigint AND e.content_sha256=${facts.contentSha256}
          AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id=${actor.familyId}::uuid AND s.user_id=${actor.actorId}::uuid AND s.token_version=${actor.tokenVersion} AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`;
      if (count === 0) return null;
      if (count !== 1) throw new Error(CORRUPT);
      return Object.freeze({
        auditId,
        exportId: facts.exportId,
        kind: facts.kind,
        format: facts.format,
        storageRef: facts.storageRef,
        byteSize: facts.byteSize,
        contentSha256: facts.contentSha256,
        contentType: facts.contentType,
        expiresAt: facts.expiresAt,
      });
    });
  }

  async resolveEncryptedBinding(
    input: ExportDownloadIdentity,
  ): Promise<ExportExecutionClaim | null> {
    const actor = this.actor(input);
    return this.runner.$transaction(async (tx) => {
      const facts = await this.authorize(tx, actor, true);
      if (!facts?.execution) return null;
      const current = one(
        await tx.$queryRaw`SELECT e.id FROM export_requests e JOIN auth_sessions s ON s.user_id=e.requester_id WHERE e.id=${actor.exportId}::uuid AND e.status='READY' AND e.expires_at>clock_timestamp() AND s.id=${actor.familyId}::uuid AND s.token_version=${actor.tokenVersion} AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,
      );
      if (!current) return null;
      if (current.id !== actor.exportId) throw new Error(CORRUPT);
      return facts.execution;
    });
  }

  private actor(input: ExportDownloadIdentity): ExportDownloadIdentity {
    if (
      !input ||
      ![input.actorId, input.familyId, input.exportId].every(id) ||
      !Number.isSafeInteger(input.tokenVersion) ||
      input.tokenVersion < 0 ||
      input.tokenVersion > 2147483647
    )
      throw new Error(INVALID);
    return Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      exportId: input.exportId,
    });
  }

  private sameExecution(
    left: ExportExecutionClaim,
    right: ExportExecutionClaim,
  ): boolean {
    return (
      left.exportId === right.exportId &&
      left.attemptId === right.attemptId &&
      left.meetingId === right.meetingId &&
      left.requesterId === right.requesterId &&
      left.kind === right.kind &&
      left.format === right.format &&
      left.sourceFingerprint === right.sourceFingerprint
    );
  }

  private async authorize(
    tx: ExportDownloadSqlClient,
    actor: ExportDownloadIdentity,
    encrypted: boolean,
    artifact?: VerifiedExportArtifact,
  ): Promise<ExportDownloadSourceFacts | null> {
    const session = one(
      await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${actor.familyId}::uuid AND user_id=${actor.actorId}::uuid AND token_version=${actor.tokenVersion} AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`,
    );
    if (!session) return null;
    if (session.id !== actor.familyId) throw new Error(CORRUPT);
    const user = one(
      await tx.$queryRaw`SELECT id FROM users WHERE id=${actor.actorId}::uuid AND is_active AND NOT must_change_password AND token_version=${actor.tokenVersion} FOR UPDATE`,
    );
    if (!user) return null;
    if (user.id !== actor.actorId) throw new Error(CORRUPT);
    const link = one(
      await tx.$queryRaw`SELECT meeting_id AS "meetingId" FROM export_requests WHERE id=${actor.exportId}::uuid AND requester_id=${actor.actorId}::uuid`,
    );
    if (!link) return null;
    if (!id(link.meetingId)) throw new Error(CORRUPT);
    const meetingId = link.meetingId;
    const meeting = one(
      await tx.$queryRaw`SELECT id,kind,department_id AS "departmentId",visibility FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE`,
    );
    if (!meeting || meeting.id !== meetingId) throw new Error(CORRUPT);
    if (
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
      await tx.$queryRaw`SELECT id FROM department_memberships WHERE department_id=${meeting.departmentId}::uuid AND user_id=${actor.actorId}::uuid AND revoked_at IS NULL FOR UPDATE`,
    );
    if (!membership) return null;
    if (!id(membership.id)) throw new Error(CORRUPT);
    const access = one(
      await tx.$queryRaw`SELECT user_id AS "actorId",can_read_transcript AS "canReadTranscript" FROM meeting_access WHERE meeting_id=${meetingId}::uuid AND user_id=${actor.actorId}::uuid FOR UPDATE`,
    );
    if (
      access &&
      (access.actorId !== actor.actorId ||
        typeof access.canReadTranscript !== 'boolean')
    )
      throw new Error(CORRUPT);
    if (meeting.visibility === 'PRIVATE' && !access) return null;
    const stored = one(
      await tx.$queryRaw`SELECT id,kind,format,storage_key AS "storageRef",content_type AS "contentType",byte_size::text AS "byteSize",content_sha256 AS "contentSha256",expires_at AS "expiresAt" FROM export_requests WHERE id=${actor.exportId}::uuid AND meeting_id=${meetingId}::uuid AND requester_id=${actor.actorId}::uuid AND status='READY' AND expires_at>clock_timestamp() FOR UPDATE`,
    );
    if (!stored) return null;
    if (
      stored.id !== actor.exportId ||
      !kind(stored.kind) ||
      !format(stored.format) ||
      stored.storageRef !== actor.exportId ||
      stored.contentType !== mime[stored.format] ||
      !size(stored.byteSize) ||
      !digest(stored.contentSha256) ||
      !(stored.expiresAt instanceof Date) ||
      !Number.isFinite(stored.expiresAt.getTime())
    )
      throw new Error(CORRUPT);
    if (
      (artifact &&
        (stored.byteSize !== artifact.byteSize ||
          stored.contentSha256 !== artifact.contentSha256)) ||
      (stored.kind === 'TRANSCRIPT' && access?.canReadTranscript !== true)
    )
      return null;
    let execution: ExportExecutionClaim | undefined;
    if (encrypted) {
      const attempt = one(
        await tx.$queryRaw`SELECT attempt_id AS "attemptId",source_fingerprint AS "sourceFingerprint" FROM export_execution_attempts WHERE export_id=${actor.exportId}::uuid FOR SHARE`,
      );
      if (!attempt) return null;
      if (!id(attempt.attemptId) || !digest(attempt.sourceFingerprint))
        throw new Error(CORRUPT);
      execution = Object.freeze({
        exportId: actor.exportId,
        attemptId: attempt.attemptId,
        meetingId,
        requesterId: actor.actorId,
        kind: stored.kind,
        format: stored.format,
        sourceFingerprint: attempt.sourceFingerprint,
      });
    }
    const facts: ExportDownloadSourceFacts = Object.freeze({
      exportId: actor.exportId,
      meetingId,
      departmentId: meeting.departmentId,
      meetingKind: meeting.kind,
      visibility: meeting.visibility,
      kind: stored.kind,
      format: stored.format,
      storageRef: actor.exportId,
      byteSize: stored.byteSize,
      contentSha256: stored.contentSha256,
      contentType: stored.contentType,
      canReadTranscript: access?.canReadTranscript === true,
      expiresAt: stored.expiresAt.toISOString(),
      ...(execution ? { execution } : {}),
    });
    if (
      (await this.admission.verifyCurrentSource(
        { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) },
        actor,
        facts,
      )) !== true
    )
      return null;
    return facts;
  }
}
