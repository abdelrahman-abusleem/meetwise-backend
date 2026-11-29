import { createHash, createHmac } from 'node:crypto';
import type {
  ExportGeneratorPort,
  ExportRenderCommand,
} from '../../application/export-generator.port';
import type {
  ExportExecutionClaim,
  ExportExecutionContext,
  ExportExecutionIdentity,
  PostgresExportExecutionStore,
} from './postgres-export-execution.store';
import type { VerifiedExportArtifact } from './postgres-export-download.store';

type Cell = string | number | boolean | null;
type Rows = ExportRenderCommand['sourceRows'];

export interface ExportPinnedSnapshot {
  // Trusted digest of the exact immutable source identity/revision.
  readonly snapshotFingerprint: string;
  readonly rows: Rows;
}

export interface ExportPinnedSourceReader {
  load(claim: ExportExecutionClaim): Promise<ExportPinnedSnapshot | null>;
}

export interface ExportVerifiedWriter {
  // Must encrypt at rest, publish without overwrite, and verify durable bytes.
  // No caller-supplied metadata or synthetic acknowledgement is sufficient.
  publish(
    claim: ExportExecutionClaim,
    bytes: Uint8Array,
  ): Promise<
    | {
        readonly outcome: 'VERIFIED';
        readonly exportId: string;
        readonly storageRef: string;
        readonly artifact: VerifiedExportArtifact;
      }
    | { readonly outcome: 'DECLINED' }
    | { readonly outcome: 'UNKNOWN_EFFECT' }
  >;
}

export interface FencedExportCommand extends ExportExecutionIdentity {
  // Obtained from the approved expiry policy by the trusted internal caller.
  readonly expiresAt: string;
}

export type FencedExportResult =
  | 'NOT_CLAIMED'
  | 'FAILED'
  | 'RECONCILIATION_REQUIRED'
  | 'READY';

const INVALID = 'export-fenced-generation-invalid';
const isId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function isCell(value: unknown): value is Cell {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

// The same keyed canonicalization must be used by admission and the reader.
// The database retains a commitment, not a plaintext hash of private rows.
export class ExportSourceCommitment {
  private readonly key: Buffer;
  constructor(key: Uint8Array) {
    if (!(key instanceof Uint8Array) || key.byteLength < 32)
      throw new Error(INVALID);
    this.key = Buffer.from(key);
  }

  bind(
    context: ExportExecutionContext,
    snapshot: ExportPinnedSnapshot,
  ): Readonly<{ fingerprint: string; rows: Rows }> {
    if (
      !context ||
      ![
        context.exportId,
        context.attemptId,
        context.meetingId,
        context.requesterId,
      ].every(isId) ||
      !['SUMMARY', 'TRANSCRIPT', 'ANALYSIS'].includes(context.kind) ||
      !['JSON', 'CSV', 'PDF'].includes(context.format) ||
      !snapshot ||
      !isDigest(snapshot.snapshotFingerprint) ||
      !Array.isArray(snapshot.rows) ||
      snapshot.rows.length === 0 ||
      snapshot.rows.length > 10_000
    )
      throw new Error(INVALID);
    const rows: Rows = [];
    for (let i = 0; i < snapshot.rows.length; i++) {
      const raw: unknown = Object.getOwnPropertyDescriptor(
        snapshot.rows,
        String(i),
      )?.value;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(INVALID);
      const row = Object.create(null) as Record<string, Cell>;
      for (const key of Object.keys(raw).sort()) {
        const descriptor = Object.getOwnPropertyDescriptor(raw, key);
        const value: unknown = descriptor?.value;
        if (!key.trim() || !descriptor || !('value' in descriptor))
          throw new Error(INVALID);
        if (!isCell(value)) throw new Error(INVALID);
        row[key] = value;
      }
      rows.push(Object.freeze(row));
    }
    const fingerprint = createHmac('sha256', this.key)
      .update(
        JSON.stringify([
          'meetwise-export-source-v1',
          context.exportId,
          context.attemptId,
          context.meetingId,
          context.requesterId,
          context.kind,
          context.format,
          snapshot.snapshotFingerprint,
          rows,
        ]),
      )
      .digest('hex');
    Object.freeze(rows);
    return Object.freeze({ fingerprint, rows });
  }
}

// Internal opt-in coordinator. Not a queue acknowledgement, HTTP route or
// permission policy. Unknown storage effects are explicitly unresolved.
export class FencedExportGeneration {
  constructor(
    private readonly execution: Pick<
      PostgresExportExecutionStore,
      'claim' | 'ready' | 'failKnown'
    >,
    private readonly source: ExportPinnedSourceReader,
    private readonly commitment: ExportSourceCommitment,
    private readonly generator: ExportGeneratorPort,
    private readonly writer: ExportVerifiedWriter,
  ) {}

  async execute(input: FencedExportCommand): Promise<FencedExportResult> {
    if (
      !input ||
      !isId(input.exportId) ||
      !isId(input.attemptId) ||
      typeof input.expiresAt !== 'string'
    )
      throw new Error(INVALID);
    const date = new Date(input.expiresAt);
    if (
      !Number.isFinite(date.getTime()) ||
      date.toISOString() !== input.expiresAt
    )
      throw new Error(INVALID);
    const command = Object.freeze({
      exportId: input.exportId,
      attemptId: input.attemptId,
      expiresAt: input.expiresAt,
    });
    const claim = await this.execution.claim(command);
    if (!claim) return 'NOT_CLAIMED';
    if (
      claim.exportId !== command.exportId ||
      claim.attemptId !== command.attemptId ||
      !isDigest(claim.sourceFingerprint)
    )
      throw new Error(INVALID);

    let snapshot: ExportPinnedSnapshot | null;
    try {
      snapshot = await this.source.load(claim);
    } catch {
      return 'RECONCILIATION_REQUIRED';
    }
    if (!snapshot) return this.failKnown(command);
    let bytes: Buffer;
    try {
      const bound = this.commitment.bind(claim, snapshot);
      if (bound.fingerprint !== claim.sourceFingerprint)
        return this.failKnown(command);
      const rendered = await this.generator.renderArtifact({
        exportId: claim.exportId,
        kind: claim.kind,
        format: claim.format,
        sourceRows: bound.rows,
      });
      if (
        !(rendered.bytes instanceof Uint8Array) ||
        rendered.bytes.byteLength === 0
      )
        return this.failKnown(command);
      bytes = Buffer.from(rendered.bytes);
    } catch {
      return this.failKnown(command);
    }
    const artifact = Object.freeze({
      byteSize: String(bytes.byteLength),
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
    });
    let result: Awaited<ReturnType<ExportVerifiedWriter['publish']>>;
    try {
      result = await this.writer.publish(claim, Buffer.from(bytes));
    } catch {
      return 'RECONCILIATION_REQUIRED';
    }
    if (result.outcome === 'DECLINED') return this.failKnown(command);
    if (
      result.outcome !== 'VERIFIED' ||
      result.exportId !== claim.exportId ||
      result.storageRef !== claim.exportId ||
      result.artifact?.byteSize !== artifact.byteSize ||
      result.artifact.contentSha256 !== artifact.contentSha256
    )
      return 'RECONCILIATION_REQUIRED';
    const ready = await this.execution.ready({
      ...command,
      sourceFingerprint: claim.sourceFingerprint,
      artifact,
    });
    return ready === true ? 'READY' : 'RECONCILIATION_REQUIRED';
  }

  private async failKnown(
    command: ExportExecutionIdentity,
  ): Promise<FencedExportResult> {
    const failed = await this.execution.failKnown(command);
    return failed === true ? 'FAILED' : 'RECONCILIATION_REQUIRED';
  }
}
