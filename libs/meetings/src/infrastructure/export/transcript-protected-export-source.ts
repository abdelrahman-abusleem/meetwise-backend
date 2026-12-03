import type {
  AuthorizedExportSnapshot,
  ProtectedExportPurpose,
  ProtectedExportSource,
} from './protected-export-core';
import type { ExportExecutionContext } from './postgres-export-execution.store';
import type {
  ExportDownloadIdentity,
  ExportDownloadSqlClient,
} from './postgres-export-download.store';
import type {
  PinnedTranscriptIdentity,
  PostgresTranscriptExportSnapshot,
} from './postgres-transcript-export-snapshot';

export interface AuthorizedTranscriptPin extends PinnedTranscriptIdentity {
  readonly meetingKind: 'TECH' | 'SALES';
}

export interface TranscriptExportAdmission {
  // The policy adapter selects the exact permitted revision and holds its
  // purpose grants under the caller's transaction. No latest-revision fallback.
  resolve(
    read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    context: ExportExecutionContext,
    purpose: ProtectedExportPurpose,
    actor?: ExportDownloadIdentity,
  ): Promise<AuthorizedTranscriptPin | null>;
}

export class TranscriptProtectedExportSource implements ProtectedExportSource {
  constructor(
    private readonly admission: TranscriptExportAdmission,
    private readonly reader: Pick<PostgresTranscriptExportSnapshot, 'read'>,
  ) {
    if (
      !admission ||
      typeof admission.resolve !== 'function' ||
      !reader ||
      typeof reader.read !== 'function'
    )
      throw new Error('transcript-export-source-config-required');
  }

  async readAuthorizedSnapshot(
    read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    context: ExportExecutionContext,
    purpose: ProtectedExportPurpose,
    actor?: ExportDownloadIdentity,
  ): Promise<AuthorizedExportSnapshot | null> {
    if (
      context.kind !== 'TRANSCRIPT' ||
      (purpose !== 'GENERATE' && purpose !== 'DOWNLOAD') ||
      (purpose === 'DOWNLOAD' &&
        (!actor ||
          actor.actorId !== context.requesterId ||
          actor.exportId !== context.exportId))
    )
      return null;
    const pin = await this.admission.resolve(read, context, purpose, actor);
    if (
      !pin ||
      pin.meetingId !== context.meetingId ||
      (pin.meetingKind !== 'TECH' && pin.meetingKind !== 'SALES')
    )
      return null;
    const snapshot = await this.reader.read(read, pin);
    if (!snapshot) return null;
    return Object.freeze({
      ...snapshot,
      meetingKind: pin.meetingKind,
      sourceItems: Object.freeze([]),
    });
  }
}
