import { randomUUID } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

type SettledState = 'VALIDATED' | 'NEEDS_REVIEW' | 'FAILED';
// Must be derived from the authenticated command, never arbitrary client claims.
export interface ReanalysisCommand {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly meetingId: string;
  readonly sourceRunId: string;
  readonly expectedState: SettledState;
  readonly expectedVersion: number;
  readonly requestHash: string;
  readonly requestDigest: string;
}
export interface ReanalysisSnapshot {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly transcriptRevision: number;
  readonly snapshotHash: string;
  readonly inputFingerprint: string;
  readonly templateVersion: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly modelId: string;
  readonly analysisLanguage: string;
}
// Local, trusted, transaction-scoped authority must lock and revalidate the
// session and explicit content rights. A snapshot must be freshly selected and
// authenticated against the pinned input, not copied from arbitrary HTTP data.
export interface ReanalysisAdmission {
  authorize(
    client: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    command: ReanalysisCommand,
  ): Promise<boolean>;
  snapshot(
    client: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    command: ReanalysisCommand,
  ): Promise<ReanalysisSnapshot | null>;
}
export type ReanalysisResult =
  | Readonly<{ kind: 'CREATED' | 'REPLAYED'; runId: string }>
  | Readonly<{
      kind: 'REFUSED';
      reason: 'SOURCE_STATE_DIVERGED' | 'INPUT_SNAPSHOT_UNAVAILABLE';
    }>;
const INVALID = 'analysis-reanalysis-invalid';
const CORRUPT = 'analysis-reanalysis-corrupt';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const STATES = ['VALIDATED', 'NEEDS_REVIEW', 'FAILED'];
const isId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && DIGEST.test(value);
const isVersion = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 2147483647;
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(CORRUPT);
  return row as Record<string, unknown>;
}
function requireWrite(count: number): void {
  if (count !== 1) throw new Error(CORRUPT);
}

// This is a bounded command adapter, not a binding of the older run-ID-only
// service contract. No automatic retention or key reuse policy is selected.
export class PostgresAnalysisReanalysisStore {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly admission: ReanalysisAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.authorize !== 'function' ||
      typeof admission.snapshot !== 'function'
    )
      throw new Error(INVALID);
  }

  async create(input: ReanalysisCommand): Promise<ReanalysisResult> {
    if (
      !input ||
      ![
        input.actorId,
        input.familyId,
        input.meetingId,
        input.sourceRunId,
      ].every(isId) ||
      !STATES.includes(input.expectedState) ||
      !isVersion(input.expectedVersion) ||
      !isVersion(input.tokenVersion) ||
      !isDigest(input.requestHash) ||
      !isDigest(input.requestDigest)
    )
      throw new Error(INVALID);
    const command = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      meetingId: input.meetingId,
      sourceRunId: input.sourceRunId,
      expectedState: input.expectedState,
      expectedVersion: input.expectedVersion,
      requestHash: input.requestHash,
      requestDigest: input.requestDigest,
    });
    return this.runner.$transaction(async (client) => {
      const read = {
        $queryRaw: (
          query: TemplateStringsArray,
          ...values: readonly unknown[]
        ) => client.$queryRaw(query, ...values),
      };
      if ((await this.admission.authorize(read, command)) !== true)
        throw new Error('analysis-reanalysis-not-authorized');
      // Serialize request scope before checking the durable idempotency receipt.
      const meeting = one(
        await client.$queryRaw`SELECT id FROM meetings WHERE id = ${command.meetingId}::uuid FOR UPDATE`,
      );
      if (!meeting || meeting.id !== command.meetingId)
        throw new Error('analysis-reanalysis-not-authorized');
      const replay = one(
        await client.$queryRaw`
        SELECT source_run_id AS "sourceRunId", source_state AS "sourceState", source_version AS "sourceVersion", request_digest AS "requestDigest", new_run_id AS "newRunId"
        FROM analysis_reanalysis_requests WHERE meeting_id = ${command.meetingId}::uuid AND actor_id = ${command.actorId}::uuid AND request_hash = ${command.requestHash}
      `,
      );
      if (replay) return this.replay(command, replay);
      const source = one(
        await client.$queryRaw`
        SELECT id, state, version FROM analysis_runs
        WHERE id = ${command.sourceRunId}::uuid AND meeting_id = ${command.meetingId}::uuid FOR UPDATE
      `,
      );
      if (
        !source ||
        source.id !== command.sourceRunId ||
        source.state !== command.expectedState ||
        source.version !== command.expectedVersion
      )
        return { kind: 'REFUSED', reason: 'SOURCE_STATE_DIVERGED' };
      const resolved = await this.admission.snapshot(read, command);
      if (!resolved)
        return { kind: 'REFUSED', reason: 'INPUT_SNAPSHOT_UNAVAILABLE' };
      const snapshot = Object.freeze({
        meetingId: resolved.meetingId,
        transcriptId: resolved.transcriptId,
        transcriptRevision: resolved.transcriptRevision,
        snapshotHash: resolved.snapshotHash,
        inputFingerprint: resolved.inputFingerprint,
        templateVersion: resolved.templateVersion,
        promptVersion: resolved.promptVersion,
        schemaVersion: resolved.schemaVersion,
        modelId: resolved.modelId,
        analysisLanguage: resolved.analysisLanguage,
      });
      this.validateSnapshot(snapshot, command.meetingId);
      return this.persist(client, command, snapshot);
    });
  }

  private replay(
    command: ReanalysisCommand,
    receipt: Record<string, unknown>,
  ): ReanalysisResult {
    if (!isId(receipt.newRunId) || receipt.newRunId === receipt.sourceRunId)
      throw new Error(CORRUPT);
    if (
      receipt.sourceRunId !== command.sourceRunId ||
      receipt.sourceState !== command.expectedState ||
      receipt.sourceVersion !== command.expectedVersion ||
      receipt.requestDigest !== command.requestDigest
    )
      throw new Error('analysis-reanalysis-idempotency-key-reused');
    return { kind: 'REPLAYED', runId: receipt.newRunId };
  }

  private validateSnapshot(
    snapshot: ReanalysisSnapshot,
    meetingId: string,
  ): void {
    if (
      snapshot.meetingId !== meetingId ||
      !isId(snapshot.transcriptId) ||
      !isVersion(snapshot.transcriptRevision) ||
      snapshot.transcriptRevision < 1 ||
      !isDigest(snapshot.snapshotHash) ||
      !isDigest(snapshot.inputFingerprint) ||
      ![
        snapshot.templateVersion,
        snapshot.promptVersion,
        snapshot.schemaVersion,
        snapshot.modelId,
        snapshot.analysisLanguage,
      ].every((value) => typeof value === 'string' && value.trim().length > 0)
    )
      throw new Error('analysis-reanalysis-snapshot-invalid');
  }

  private async persist(
    client: AnalysisRunSqlClient,
    command: ReanalysisCommand,
    snapshot: ReanalysisSnapshot,
  ): Promise<ReanalysisResult> {
    const runId = randomUUID();
    requireWrite(
      await client.$executeRaw`
      INSERT INTO analysis_runs (id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language)
      VALUES (${runId}::uuid,${command.meetingId}::uuid,${snapshot.transcriptId}::uuid,${snapshot.transcriptRevision},${snapshot.snapshotHash},${snapshot.inputFingerprint},${snapshot.templateVersion},${snapshot.promptVersion},${snapshot.schemaVersion},${snapshot.modelId},${snapshot.analysisLanguage})
    `,
    );
    requireWrite(
      await client.$executeRaw`
      INSERT INTO analysis_reanalysis_requests(meeting_id,actor_id,request_hash,request_digest,source_run_id,source_state,source_version,new_run_id)
      VALUES (${command.meetingId}::uuid,${command.actorId}::uuid,${command.requestHash},${command.requestDigest},${command.sourceRunId}::uuid,${command.expectedState},${command.expectedVersion},${runId}::uuid)
    `,
    );
    requireWrite(
      await client.$executeRaw`
      INSERT INTO analysis_run_audit(id,run_id,command,from_state,to_state,version_before,version_after)
      VALUES (${randomUUID()}::uuid,${runId}::uuid,'REANALYZE',${command.expectedState},'QUEUED',0,0)
    `,
    );
    requireWrite(
      await client.$executeRaw`
      INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,event_version,payload)
      VALUES (${randomUUID()}::uuid,'analysis.requested.v1','AnalysisRun',${runId}::uuid,0,1,${JSON.stringify({ runId })}::jsonb)
    `,
    );
    return { kind: 'CREATED', runId };
  }
}
