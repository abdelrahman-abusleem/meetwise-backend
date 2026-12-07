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

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function single(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1)
    throw new Error('protected-export-authority-corrupt');
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error('protected-export-authority-corrupt');
  return row as Record<string, unknown>;
}

// Conservative prerequisite for the current department-member scope.
// A positive result is NOT authorization to read any particular content.
async function lockExportAuthority(
  read: Pick<ExportDownloadSqlClient, '$queryRaw'>,
  context: ExportExecutionContext,
): Promise<'TECH' | 'SALES' | null> {
  const user = single(
    await read.$queryRaw`SELECT id FROM users WHERE id=${context.requesterId}::uuid AND is_active AND NOT must_change_password FOR UPDATE`,
  );
  if (!user) return null;
  if (user.id !== context.requesterId)
    throw new Error('protected-export-authority-corrupt');
  const meeting = single(
    await read.$queryRaw`SELECT id,kind,visibility,department_id AS "departmentId" FROM meetings WHERE id=${context.meetingId}::uuid FOR UPDATE`,
  );
  if (
    !meeting ||
    meeting.id !== context.meetingId ||
    (meeting.kind !== 'TECH' && meeting.kind !== 'SALES') ||
    (meeting.visibility !== 'PRIVATE' && meeting.visibility !== 'DEPARTMENT') ||
    typeof meeting.departmentId !== 'string' ||
    !UUID.test(meeting.departmentId)
  )
    return null;
  const department = single(
    await read.$queryRaw`SELECT id FROM departments WHERE id=${meeting.departmentId}::uuid AND kind=${meeting.kind}::"DepartmentKind" AND status='ACTIVE' FOR SHARE`,
  );
  if (!department) return null;
  if (department.id !== meeting.departmentId)
    throw new Error('protected-export-authority-corrupt');
  const member = single(
    await read.$queryRaw`SELECT id FROM department_memberships WHERE department_id=${meeting.departmentId}::uuid AND user_id=${context.requesterId}::uuid AND revoked_at IS NULL FOR UPDATE`,
  );
  if (!member) return null;
  const access = single(
    await read.$queryRaw`SELECT user_id AS "userId",can_read_transcript AS "canReadTranscript" FROM meeting_access WHERE meeting_id=${context.meetingId}::uuid AND user_id=${context.requesterId}::uuid FOR UPDATE`,
  );
  if (
    access &&
    (access.userId !== context.requesterId ||
      typeof access.canReadTranscript !== 'boolean')
  )
    throw new Error('protected-export-authority-corrupt');
  if (
    (meeting.visibility === 'PRIVATE' && !access) ||
    (context.kind === 'TRANSCRIPT' && access?.canReadTranscript !== true)
  )
    return null;
  return meeting.kind;
}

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
    const meetingKind = await lockExportAuthority(client, context);
    if (!meetingKind) return null;
    const snapshot = await source.readAuthorizedSnapshot(
      { $queryRaw: (query, ...values) => client.$queryRaw(query, ...values) },
      context,
      purpose,
      actor,
    );
    if (!snapshot || snapshot.meetingKind !== meetingKind) return null;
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
