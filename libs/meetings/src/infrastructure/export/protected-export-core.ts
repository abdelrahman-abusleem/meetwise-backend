import { ExportJsonCsvRenderer } from '../../application/export-json-csv-renderer';
import { ExportRequestPolicy } from '../../domain/export-request.policy';
import {
  EncryptedLocalExportStore,
  type EncryptedLocalExportConfig,
} from './encrypted-local-export-store';
import { EncryptedAuditedExportDelivery } from './encrypted-audited-export-delivery';
import {
  ExportSourceCommitment,
  FencedExportGeneration,
  type ExportPinnedSnapshot,
} from './fenced-export-generation';
import {
  PostgresExportExecutionStore,
  type ExportExecutionContext,
  type ExportExecutionSource,
} from './postgres-export-execution.store';
import {
  PostgresExportDownloadStore,
  type ExportDownloadSqlClient,
  type ExportDownloadSqlRunner,
  type ExportDownloadIdentity,
} from './postgres-export-download.store';

export type ProtectedExportPurpose = 'GENERATE' | 'DOWNLOAD';

export interface AuthorizedExportSnapshot extends ExportPinnedSnapshot {
  readonly sourceItems: ExportExecutionSource['sourceItems'];
  readonly meetingKind: 'TECH' | 'SALES';
}

// Trusted local source adapter. Must lock the current source and purpose
// grants in the supplied transaction, verify protected contents, and return
// null if either authorization or the exact source is no longer available.
// No remote calls or filesystem reads under these locks.
export interface ProtectedExportSource {
  readAuthorizedSnapshot(
    read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    context: ExportExecutionContext,
    purpose: ProtectedExportPurpose,
    actor?: ExportDownloadIdentity,
  ): Promise<AuthorizedExportSnapshot | null>;
}

export interface ProtectedExportCoreConfig {
  readonly runner: ExportDownloadSqlRunner;
  readonly source: ProtectedExportSource;
  readonly commitmentKey: Uint8Array;
  readonly leaseSeconds: number;
  readonly storage: EncryptedLocalExportConfig;
}

// Opt-in composition; no routes, queue consumer or new permission grants.
// A single protected source adapter drives claim, render, settle and download.
export function composeProtectedExportCore(config: ProtectedExportCoreConfig) {
  if (
    !config ||
    !config.runner ||
    typeof config.runner.$transaction !== 'function' ||
    !config.source ||
    typeof config.source.readAuthorizedSnapshot !== 'function'
  )
    throw new Error('protected-export-core-config-required');

  const runner = config.runner;
  const source = config.source;
  const commitment = new ExportSourceCommitment(config.commitmentKey);
  const storage = new EncryptedLocalExportStore(config.storage);
  const policy = new ExportRequestPolicy();

  async function read(
    client: Pick<ExportDownloadSqlClient, '$queryRaw'>,
    context: ExportExecutionContext,
    purpose: ProtectedExportPurpose,
    actor?: ExportDownloadIdentity,
  ) {
    const snapshot = await source.readAuthorizedSnapshot(
      { $queryRaw: (query, ...values) => client.$queryRaw(query, ...values) },
      context,
      purpose,
      actor,
    );
    if (!snapshot) return null;
    const items = snapshot.sourceItems;
    if (!Array.isArray(items)) return null;
    const sourceItems: ExportExecutionSource['sourceItems'] = items;
    const decision = policy.evaluate({
      command: 'WORKER_EXPORT_GATE',
      surface: 'WORKER',
      kind: context.kind,
      meetingKind: snapshot.meetingKind,
      exporterAuthorized: true,
      idempotencyKeyProvided: true,
      sourceItems: [...sourceItems],
    });
    if (!decision.ok) return null;
    const bound = commitment.bind(context, snapshot);
    return { snapshot, bound, sourceItems };
  }

  const execution = new PostgresExportExecutionStore(
    runner,
    {
      async readCurrentSource(client, context) {
        const result = await read(client, context, 'GENERATE');
        return result
          ? {
              fingerprint: result.bound.fingerprint,
              sourceItems: result.sourceItems,
            }
          : null;
      },
    },
    config.leaseSeconds,
  );

  const generation = new FencedExportGeneration(
    execution,
    {
      load: (claim) =>
        runner.$transaction(async (client) => {
          const result = await read(client, claim, 'GENERATE');
          return result?.bound.fingerprint === claim.sourceFingerprint
            ? {
                snapshotFingerprint: result.snapshot.snapshotFingerprint,
                rows: result.bound.rows,
              }
            : null;
        }),
    },
    commitment,
    new ExportJsonCsvRenderer(),
    storage,
  );

  const audit = new PostgresExportDownloadStore(runner, {
    async verifyCurrentSource(client, actor, facts) {
      if (!facts.execution) return false;
      const result = await read(client, facts.execution, 'DOWNLOAD', actor);
      return result?.bound.fingerprint === facts.execution.sourceFingerprint;
    },
  });
  const delivery = new EncryptedAuditedExportDelivery(audit, storage);

  return Object.freeze({ generation, delivery });
}
