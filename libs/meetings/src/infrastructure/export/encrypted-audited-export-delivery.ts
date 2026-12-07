import { createHash } from 'node:crypto';
import type { EncryptedLocalExportStore } from './encrypted-local-export-store';
import type {
  ExportDownloadIdentity,
  PostgresExportDownloadStore,
} from './postgres-export-download.store';
import type { AuditedExportBytes } from './local-audited-export-delivery';

// Authenticate before touching encrypted content, then reauthorize and commit
// the audit against the same execution binding and the exact decrypted bytes.
export class EncryptedAuditedExportDelivery {
  constructor(
    private readonly admission: Pick<
      PostgresExportDownloadStore,
      'resolveEncryptedBinding' | 'authorizeAndAudit'
    >,
    private readonly storage: Pick<EncryptedLocalExportStore, 'read'>,
  ) {}

  async deliver(
    input: ExportDownloadIdentity,
  ): Promise<AuditedExportBytes | null> {
    const actor = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      exportId: input.exportId,
    });
    const binding = await this.admission.resolveEncryptedBinding(actor);
    if (!binding) return null;
    if (
      binding.exportId !== actor.exportId ||
      binding.requesterId !== actor.actorId
    )
      throw new Error('encrypted-export-delivery-binding-mismatch');
    const bytes = await this.storage.read(binding);
    if (!bytes) return null;
    let delivered = false;
    try {
      const artifact = Object.freeze({
        byteSize: String(bytes.length),
        contentSha256: createHash('sha256').update(bytes).digest('hex'),
      });
      const metadata = await this.admission.authorizeAndAudit(
        actor,
        artifact,
        binding,
      );
      if (!metadata) return null;
      if (
        metadata.exportId !== binding.exportId ||
        metadata.storageRef !== binding.exportId ||
        metadata.kind !== binding.kind ||
        metadata.format !== binding.format ||
        metadata.byteSize !== artifact.byteSize ||
        metadata.contentSha256 !== artifact.contentSha256
      )
        throw new Error('encrypted-export-delivery-audit-mismatch');
      delivered = true;
      return Object.freeze({ metadata, bytes });
    } finally {
      if (!delivered) bytes.fill(0);
    }
  }
}
