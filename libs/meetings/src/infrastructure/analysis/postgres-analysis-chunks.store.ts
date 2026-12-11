import { randomUUID } from 'node:crypto';
import type { AnalysisExecutionIdentity } from './analysis-execution-runtime';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import type { AnalysisContentEnvelope } from './analysis-content-envelope';
import type { PlannedTranscriptChunk } from './transcript-chunk-planner';
import type { AnalysisCandidate } from './postgres-analysis-output-admission';

type Row = Record<string, unknown>;
const CORRUPT = 'analysis-chunk-state-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
function row(rows: readonly unknown[]): Row | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  const first: unknown = rows[0];
  if (first === undefined) return null;
  if (!first || typeof first !== 'object' || Array.isArray(first))
    throw new Error(CORRUPT);
  return first as Row;
}
function integer(value: unknown, max = 2147483646): number {
  const number =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (
    typeof number !== 'number' ||
    !Number.isSafeInteger(number) ||
    number < 0 ||
    number > max
  )
    throw new Error(CORRUPT);
  return number;
}
function identityFrom(run: Row): AnalysisExecutionIdentity {
  for (const field of ['id', 'attemptId', 'meetingId', 'transcriptId'])
    if (typeof run[field] !== 'string' || !UUID.test(run[field]))
      throw new Error(CORRUPT);
  for (const field of ['snapshotHash', 'inputFingerprint'])
    if (typeof run[field] !== 'string' || !HASH.test(run[field]))
      throw new Error(CORRUPT);
  for (const field of [
    'templateVersion',
    'promptVersion',
    'schemaVersion',
    'modelId',
    'analysisLanguage',
  ])
    if (typeof run[field] !== 'string' || !run[field].trim())
      throw new Error(CORRUPT);
  return {
    runId: run.id as string,
    attemptId: run.attemptId as string,
    expectedVersion: integer(run.version),
    meetingId: run.meetingId as string,
    transcriptId: run.transcriptId as string,
    transcriptRevision: integer(run.transcriptRevision),
    snapshotHash: run.snapshotHash as string,
    inputFingerprint: run.inputFingerprint as string,
    templateVersion: run.templateVersion as string,
    promptVersion: run.promptVersion as string,
    schemaVersion: run.schemaVersion as string,
    modelId: run.modelId as string,
    analysisLanguage: run.analysisLanguage as string,
    repairCount: integer(run.repairCount, 3),
  };
}

export interface StoredAnalysisChunk {
  readonly ordinal: number;
  readonly state: 'PENDING' | 'CALLING' | 'COMPLETE' | 'PARTIAL';
  readonly calls: number;
  readonly result: unknown;
}
export interface AnalysisChunkBudgets {
  readonly settingsHash: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

/** SQL owns every reservation, lease and result. Calls happen only after a
 * durable reservation commits. Lost responses retain conservative reservations. */
export class PostgresAnalysisChunksStore {
  constructor(
    private readonly db: AnalysisRunSqlRunner,
    private readonly envelope: AnalysisContentEnvelope,
    private readonly leaseSeconds: number,
    private readonly budgets: AnalysisChunkBudgets,
  ) {
    if (
      !HASH.test(budgets.settingsHash) ||
      integer(leaseSeconds) < 1 ||
      integer(budgets.maxInputTokens) < 1 ||
      integer(budgets.maxOutputTokens) < 1
    )
      throw new Error(CORRUPT);
  }

  async claim(
    runId: string,
  ): Promise<AnalysisExecutionIdentity | 'ACK' | 'DEFER' | 'REFUSED'> {
    if (!UUID.test(runId)) return 'REFUSED';
    return this.db.$transaction(async (tx) => {
      let run = row(
        await tx.$queryRaw`
        SELECT id,state,version,attempt_id AS "attemptId",repair_count AS "repairCount",leased_until>clock_timestamp() AS active,
          meeting_id AS "meetingId",transcript_id AS "transcriptId",transcript_revision AS "transcriptRevision",
          transcript_snapshot_hash AS "snapshotHash",input_fingerprint AS "inputFingerprint",template_version AS "templateVersion",
          prompt_version AS "promptVersion",schema_version AS "schemaVersion",model_id AS "modelId",analysis_language AS "analysisLanguage"
        FROM analysis_runs WHERE id=${runId}::uuid FOR UPDATE`,
      );
      if (!run) return 'REFUSED';
      if (['VALIDATED', 'NEEDS_REVIEW', 'FAILED'].includes(run.state as string))
        return 'ACK';
      const plan = row(
        await tx.$queryRaw`SELECT settings_hash AS hash FROM analysis_chunk_plans WHERE run_id=${runId}::uuid`,
      );
      if (plan && plan.hash !== this.budgets.settingsHash)
        throw new Error('analysis-chunk-settings-changed');
      if (run.state === 'RUNNING') {
        if (run.active === true) return 'DEFER';
        // Legacy direct attempts without a chunk marker remain operator-visible;
        // new chunk attempts create their marker in this same claim transaction.
        if (!plan) return 'REFUSED';
        const before = integer(run.version);
        await tx.$executeRaw`UPDATE analysis_runs SET state='QUEUED',attempt_id=NULL,leased_until=NULL,version=version+1 WHERE id=${runId}::uuid`;
        await tx.$executeRaw`UPDATE analysis_chunks SET state='PENDING' WHERE run_id=${runId}::uuid AND state='CALLING'`;
        await this.audit(
          tx,
          runId,
          'RECOVER_CHUNK',
          'RUNNING',
          'QUEUED',
          before,
          run.attemptId as string,
        );
        run = { ...run, state: 'QUEUED', version: before + 1 };
      }
      if (run.state !== 'QUEUED') throw new Error(CORRUPT);
      const requested = row(
        await tx.$queryRaw`SELECT id FROM outbox_events WHERE aggregate_id=${runId}::uuid AND aggregate_type='AnalysisRun' AND type='analysis.requested.v1' AND event_version=1`,
      );
      if (!requested) return 'REFUSED';
      const version = integer(run.version),
        attemptId = randomUUID();
      await tx.$executeRaw`UPDATE analysis_runs SET state='RUNNING',attempt_id=${attemptId}::uuid,
        leased_until=clock_timestamp()+${this.leaseSeconds}::integer*interval '1 second',version=version+1 WHERE id=${runId}::uuid`;
      if (!plan)
        await tx.$executeRaw`INSERT INTO analysis_chunk_plans(run_id,settings_hash,max_input_tokens,max_output_tokens)
        VALUES(${runId}::uuid,${this.budgets.settingsHash},${this.budgets.maxInputTokens},${this.budgets.maxOutputTokens})`;
      await this.audit(
        tx,
        runId,
        'CLAIM_RUN',
        'QUEUED',
        'RUNNING',
        version,
        attemptId,
      );
      return identityFrom({ ...run, attemptId, version: version + 1 });
    });
  }

  async plan(identity: AnalysisExecutionIdentity): Promise<unknown> {
    const stored = row(
      await this.db
        .$queryRaw`SELECT plan,planning_failures AS failures FROM analysis_chunk_plans WHERE run_id=${identity.runId}::uuid AND settings_hash=${this.budgets.settingsHash}`,
    );
    if (!stored) throw new Error(CORRUPT);
    if (stored.plan === null && integer(stored.failures, 3) >= 3)
      throw new Error('analysis-tokenizer-budget-exhausted');
    return stored.plan ?? null;
  }

  async savePlan(
    identity: AnalysisExecutionIdentity,
    plan: readonly PlannedTranscriptChunk[],
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const changed =
        await tx.$executeRaw`UPDATE analysis_chunk_plans SET plan=${JSON.stringify(plan)}::jsonb
        WHERE run_id=${identity.runId}::uuid AND plan IS NULL AND settings_hash=${this.budgets.settingsHash}`;
      if (changed !== 1) throw new Error(CORRUPT);
      for (const chunk of plan)
        await tx.$executeRaw`INSERT INTO analysis_chunks(run_id,ordinal) VALUES(${identity.runId}::uuid,${chunk.ordinal})`;
      await this.requireCurrent(tx, identity);
    });
  }

  async renew(identity: AnalysisExecutionIdentity): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const count =
        await tx.$executeRaw`UPDATE analysis_runs SET leased_until=clock_timestamp()+${this.leaseSeconds}::integer*interval '1 second'
        WHERE id=${identity.runId}::uuid AND leased_until>clock_timestamp()`;
      if (count !== 1) throw new Error('analysis-chunk-lease-lost');
    });
  }

  async chunks(
    identity: AnalysisExecutionIdentity,
  ): Promise<readonly StoredAnalysisChunk[]> {
    const rows = await this.db
      .$queryRaw`SELECT ordinal,state,calls,result_attempt_id AS "resultAttemptId",result_version AS "resultVersion",
      content_ref AS "contentRef",encrypted_result AS "encryptedResult" FROM analysis_chunks WHERE run_id=${identity.runId}::uuid ORDER BY ordinal`;
    return rows.map((value, index) => {
      const stored = row([value])!;
      if (
        integer(stored.ordinal) !== index ||
        !['PENDING', 'CALLING', 'COMPLETE', 'PARTIAL'].includes(
          stored.state as string,
        )
      )
        throw new Error(CORRUPT);
      const result =
        stored.encryptedResult === null
          ? null
          : (JSON.parse(
              this.envelope.open(stored.encryptedResult, {
                runId: identity.runId,
                attemptId: stored.resultAttemptId as string,
                expectedVersion: integer(stored.resultVersion),
                contentRef: stored.contentRef as string,
                purpose: 'MANIFEST',
              }),
            ) as unknown);
      return {
        ordinal: index,
        state: stored.state as StoredAnalysisChunk['state'],
        calls: integer(stored.calls, 4),
        result,
      };
    });
  }

  async reserve(
    identity: AnalysisExecutionIdentity,
    ordinal: number,
    inputTokens: number,
    outputTokens: number,
  ): Promise<AnalysisExecutionIdentity | null> {
    if (
      integer(ordinal) > 999 ||
      integer(inputTokens) < 1 ||
      integer(outputTokens) < 1
    )
      throw new Error(CORRUPT);
    return this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const chunk = row(
        await tx.$queryRaw`SELECT calls,state FROM analysis_chunks WHERE run_id=${identity.runId}::uuid AND ordinal=${ordinal} FOR UPDATE`,
      );
      if (!chunk || chunk.state !== 'PENDING') throw new Error(CORRUPT);
      const calls = integer(chunk.calls, 4),
        repair = identity.repairCount + (calls ? 1 : 0);
      const totals = row(
        await tx.$queryRaw`SELECT COALESCE(sum(input_reserved),0)::text AS input,COALESCE(sum(output_reserved),0)::text AS output
        FROM analysis_chunks WHERE run_id=${identity.runId}::uuid`,
      )!;
      if (
        calls >= 4 ||
        repair > 3 ||
        integer(totals.input) + inputTokens > this.budgets.maxInputTokens ||
        integer(totals.output) + outputTokens > this.budgets.maxOutputTokens
      ) {
        await tx.$executeRaw`UPDATE analysis_chunks SET state='PARTIAL' WHERE run_id=${identity.runId}::uuid AND ordinal=${ordinal}`;
        return null;
      }
      await tx.$executeRaw`UPDATE analysis_chunks SET state='CALLING',calls=calls+1,input_reserved=input_reserved+${inputTokens},output_reserved=output_reserved+${outputTokens}
        WHERE run_id=${identity.runId}::uuid AND ordinal=${ordinal}`;
      if (!calls) {
        await this.requireCurrent(tx, identity);
        return identity;
      }
      await tx.$executeRaw`UPDATE analysis_runs SET repair_count=repair_count+1,version=version+1 WHERE id=${identity.runId}::uuid`;
      await this.audit(
        tx,
        identity.runId,
        'RECORD_REPAIR',
        'RUNNING',
        'RUNNING',
        identity.expectedVersion,
        identity.attemptId,
      );
      const next = {
        ...identity,
        repairCount: repair,
        expectedVersion: identity.expectedVersion + 1,
      };
      await this.requireCurrent(tx, next);
      return next;
    });
  }

  async skip(
    identity: AnalysisExecutionIdentity,
    ordinal: number,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const changed =
        await tx.$executeRaw`UPDATE analysis_chunks SET state='PARTIAL' WHERE run_id=${identity.runId}::uuid AND ordinal=${ordinal} AND state='PENDING'`;
      if (changed !== 1) throw new Error(CORRUPT);
    });
  }

  async countFailure(
    identity: AnalysisExecutionIdentity,
    ordinal: number | null,
  ): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const changed =
        ordinal === null
          ? row(
              await tx.$queryRaw`
        UPDATE analysis_chunk_plans SET planning_failures=planning_failures+1
        WHERE run_id=${identity.runId}::uuid AND planning_failures<3 RETURNING planning_failures AS failures`,
            )
          : row(
              await tx.$queryRaw`UPDATE analysis_chunks SET count_failures=count_failures+1,
          state=CASE WHEN count_failures+1>=3 THEN 'PARTIAL' ELSE state END
          WHERE run_id=${identity.runId}::uuid AND ordinal=${ordinal} AND state='PENDING' AND count_failures<3
          RETURNING count_failures AS failures`,
            );
      if (!changed) throw new Error(CORRUPT);
      return integer(changed.failures, 3) >= 3;
    });
  }

  async withCurrent<T>(
    identity: AnalysisExecutionIdentity,
    work: (tx: AnalysisRunSqlClient) => Promise<T>,
  ): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const result = await work(tx);
      await this.requireCurrent(tx, identity);
      return result;
    });
  }

  async finish(
    identity: AnalysisExecutionIdentity,
    ordinal: number,
    items: readonly AnalysisCandidate[],
    complete: boolean,
    usage: Readonly<{ inputTokens: number; outputTokens: number }> | null,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      const reference = randomUUID();
      const encrypted = this.envelope.seal(JSON.stringify(items), {
        ...identity,
        contentRef: reference,
        purpose: 'MANIFEST',
      });
      const state = complete
        ? 'COMPLETE'
        : identity.repairCount < 3
          ? 'PENDING'
          : 'PARTIAL';
      const changed =
        await tx.$executeRaw`UPDATE analysis_chunks SET state=${state},result_attempt_id=${identity.attemptId}::uuid,
        result_version=${identity.expectedVersion},content_ref=${reference}::uuid,encrypted_result=${JSON.stringify(encrypted)}::jsonb
        WHERE run_id=${identity.runId}::uuid AND ordinal=${ordinal} AND state='CALLING'`;
      if (changed !== 1) throw new Error(CORRUPT);
      if (usage)
        await tx.$executeRaw`UPDATE analysis_runs SET token_input=token_input+${usage.inputTokens},token_output=token_output+${usage.outputTokens} WHERE id=${identity.runId}::uuid`;
      await this.requireCurrent(tx, identity);
    });
  }

  async yield(identity: AnalysisExecutionIdentity): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.requireCurrent(tx, identity);
      await tx.$executeRaw`UPDATE analysis_runs SET state='QUEUED',attempt_id=NULL,leased_until=NULL,version=version+1 WHERE id=${identity.runId}::uuid`;
      await this.audit(
        tx,
        identity.runId,
        'YIELD_CHUNK',
        'RUNNING',
        'QUEUED',
        identity.expectedVersion,
        identity.attemptId,
      );
    });
  }

  private async requireCurrent(
    tx: AnalysisRunSqlClient,
    identity: AnalysisExecutionIdentity,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${identity.runId}::uuid FOR UPDATE`;
    const current = row(
      await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${identity.runId}::uuid AND state='RUNNING'
      AND attempt_id=${identity.attemptId}::uuid AND version=${identity.expectedVersion} AND repair_count=${identity.repairCount} AND leased_until>clock_timestamp()`,
    );
    if (!current) throw new Error('analysis-chunk-lease-lost');
  }
  private async audit(
    tx: AnalysisRunSqlClient,
    runId: string,
    command: string,
    from: string,
    to: string,
    version: number,
    attemptId: string,
  ) {
    await tx.$executeRaw`INSERT INTO analysis_run_audit(id,run_id,command,from_state,to_state,version_before,version_after,attempt_id)
      VALUES(${randomUUID()}::uuid,${runId}::uuid,${command},${from},${to},${version},${version + 1},${attemptId}::uuid)`;
  }
}
