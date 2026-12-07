import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type {
  AuditedExportDownload,
  ExportDownloadIdentity,
  PostgresExportDownloadStore,
} from './postgres-export-download.store';

export interface LocalExportDeliveryConfig {
  // Operator-owned absolute root; directory and ancestors must not be writable
  // by untrusted users. Never supplied by the HTTP request.
  readonly rootDirectory: string;
  readonly maxBytes: number;
  readonly audit: Pick<PostgresExportDownloadStore, 'authorizeAndAudit'>;
}
export interface AuditedExportBytes {
  readonly metadata: AuditedExportDownload;
  readonly bytes: Uint8Array;
}
const INVALID = 'export-delivery-config-invalid';
const UNSAFE = 'export-delivery-artifact-unsafe';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

// Local candidate only. The API must authenticate the identity, apply request
// admission/rate limits and deliver these exact bytes without reopening a path.
export class LocalAuditedExportDelivery {
  private readonly root: string;
  private readonly maxBytes: number;
  private readonly audit: LocalExportDeliveryConfig['audit'];
  constructor(config: LocalExportDeliveryConfig) {
    if (
      !config ||
      typeof config.rootDirectory !== 'string' ||
      !isAbsolute(config.rootDirectory) ||
      !Number.isSafeInteger(config.maxBytes) ||
      config.maxBytes <= 0 ||
      !config.audit ||
      typeof config.audit.authorizeAndAudit !== 'function' ||
      !constants.O_NOFOLLOW ||
      !constants.O_NONBLOCK
    )
      throw new Error(INVALID);
    this.root = resolve(config.rootDirectory);
    this.maxBytes = config.maxBytes;
    this.audit = config.audit;
  }

  async deliver(
    input: ExportDownloadIdentity,
  ): Promise<AuditedExportBytes | null> {
    if (
      !input ||
      ![input.actorId, input.familyId, input.exportId].every(isId) ||
      !Number.isInteger(input.tokenVersion) ||
      input.tokenVersion < 0 ||
      input.tokenVersion > 2147483647
    )
      return null;
    const identity = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      exportId: input.exportId,
      tokenVersion: input.tokenVersion,
    });
    const bytes = await this.readArtifact(identity.exportId);
    if (!bytes) return null;
    const verified = Object.freeze({
      byteSize: String(bytes.byteLength),
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const metadata = await this.audit.authorizeAndAudit(identity, verified);
    if (!metadata) return null;
    if (
      !isId(metadata.auditId) ||
      metadata.exportId !== identity.exportId ||
      metadata.storageRef !== identity.exportId ||
      metadata.byteSize !== verified.byteSize ||
      metadata.contentSha256 !== verified.contentSha256
    )
      throw new Error('export-delivery-audit-mismatch');
    return Object.freeze({ metadata, bytes });
  }

  private async readArtifact(exportId: string): Promise<Buffer | null> {
    const canonical = await realpath(this.root);
    const root = await lstat(this.root);
    if (canonical !== this.root || !root.isDirectory() || root.isSymbolicLink())
      throw new Error(UNSAFE);
    const handle = await open(
      join(this.root, exportId),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    });
    if (!handle) return null;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size <= 0 || before.size > this.maxBytes)
        throw new Error(UNSAFE);
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (result.bytesRead <= 0) throw new Error(UNSAFE);
        offset += result.bytesRead;
      }
      const after = await handle.stat();
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      )
        throw new Error(UNSAFE);
      return bytes;
    } finally {
      await handle.close();
    }
  }
}
