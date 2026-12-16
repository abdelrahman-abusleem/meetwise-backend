import { createHash, randomUUID } from 'node:crypto';
import { PostgresAnalysisOutputContentStore } from './postgres-analysis-output-content.store';
import type { StoredAnalysisChunk } from './postgres-analysis-chunks.store';
import type {
  AnalysisExecutionBindings,
  AnalysisExecutionIdentity,
  AnalysisTurnVerdict,
} from './analysis-execution-runtime';
import type { AnalysisContentEnvelope } from './analysis-content-envelope';
import { GeminiAnalysisModel } from './gemini-analysis-model';
import { PostgresAnalysisChunksStore } from './postgres-analysis-chunks.store';
import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';
import { PostgresAnalysisSuccessSettlementStore } from './postgres-analysis-success-settlement.store';
import { PostgresProtectedFailureCompletion } from './postgres-protected-failure-completion';
import {
  PostgresAnalysisOutputAdmission,
  type AnalysisCandidate,
} from './postgres-analysis-output-admission';
import {
  TranscriptChunkPlanner,
  materializeTranscriptChunk,
  type AnalysisSourceSegment,
  type PlannedTranscriptChunk,
  type TranscriptChunkLimits,
  type TranscriptRange,
} from './transcript-chunk-planner';

export interface ChunkedAnalysisConfig extends TranscriptChunkLimits {
  readonly maxRunInputTokens: number;
  readonly maxRunOutputTokens: number;
}
const isArray: (value: unknown) => boolean = Array.isArray;
const INVALID = 'chunked-analysis-invalid';
class TokenCountUnavailable extends Error {}
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize = (text: string) =>
  text.normalize('NFC').replace(/\s+/gu, ' ').trim();
function candidateKey(item: AnalysisCandidate): string {
  return digest([
    item.kind,
    normalize(item.title),
    normalize(item.body),
    item.evidence
      .map((e) => [e.segmentId, e.quote])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  ]);
}
// Identical content with DIFFERENT evidence stays distinct. No fuzzy discard.
export function mergeChunkCandidates(
  groups: readonly (readonly AnalysisCandidate[])[],
): readonly AnalysisCandidate[] {
  const items = new Map<string, AnalysisCandidate>();
  for (const group of groups)
    for (const item of group) {
      const key = candidateKey(item);
      if (!items.has(key)) items.set(key, item);
    }
  return [...items.values()];
}

/** One durable chunk turn per job. Claim/yield versions create fresh wakeups;
 * no network operation occurs in a SQL transaction or under a database lock. */
export class ChunkedAnalysisRuntime {
  private readonly planner: TranscriptChunkPlanner;
  private readonly store: PostgresAnalysisChunksStore;
  private readonly success: PostgresAnalysisSuccessSettlementStore;
  private readonly failure: PostgresProtectedFailureCompletion;
  constructor(
    private readonly bindings: AnalysisExecutionBindings,
    private readonly model: GeminiAnalysisModel,
    private readonly output: PostgresAnalysisOutputAdmission,
    private readonly envelope: AnalysisContentEnvelope,
    limits: ChunkedAnalysisConfig,
    private readonly maxOutputTokens: number,
    private readonly maxItems: number,
    private readonly authorize: (
      identity: AnalysisExecutionIdentity,
    ) => Promise<boolean>,
  ) {
    this.planner = new TranscriptChunkPlanner(limits);
    this.store = new PostgresAnalysisChunksStore(
      bindings.runner,
      envelope,
      bindings.leaseSeconds,
      {
        settingsHash: digest([
          'analysis-chunks-v1',
          this.planner.fingerprint,
          limits.maxRunInputTokens,
          limits.maxRunOutputTokens,
          maxOutputTokens,
          maxItems,
        ]),
        maxInputTokens: limits.maxRunInputTokens,
        maxOutputTokens: limits.maxRunOutputTokens,
      },
    );
    this.success = new PostgresAnalysisSuccessSettlementStore(
      bindings.runner,
      output,
      bindings.onItemSettled,
    );
    this.failure = new PostgresProtectedFailureCompletion(
      bindings.runner,
      bindings.failureEnvelope,
    );
  }

  async runTurn(runId: string): Promise<AnalysisTurnVerdict> {
    let identity: AnalysisExecutionIdentity | undefined;
    let finalizing = false;
    try {
      const claimed = await this.store.claim(runId);
      if (typeof claimed === 'string') return claimed;
      identity = claimed;
      await this.store.renew(identity);
      const source = await this.source(identity);
      let rawPlan = await this.store.plan(identity);
      if (rawPlan === null) {
        let plan: readonly PlannedTranscriptChunk[];
        try {
          plan = await this.planner.plan(source, async (segments) => {
            await this.beforeCall(identity!);
            try {
              return await this.model.countTokens(identity!, segments);
            } catch {
              throw new TokenCountUnavailable();
            }
          });
        } catch (error) {
          if (!(error instanceof TokenCountUnavailable)) throw error;
          if (await this.store.countFailure(identity, null))
            throw new Error('analysis-tokenizer-budget-exhausted');
          await this.store.yield(identity);
          return 'ACK';
        }
        await this.store.savePlan(identity, plan);
        rawPlan = plan;
      }
      const plan = this.validatePlan(rawPlan, source);
      let chunks = await this.store.chunks(identity);
      if (chunks.length !== plan.length) throw new Error(INVALID);
      const pending = chunks.find((chunk) => chunk.state === 'PENDING');
      if (pending) {
        const plannedChunk = plan[pending.ordinal];
        if (!plannedChunk || plannedChunk.ordinal !== pending.ordinal)
          throw new Error(INVALID);
        const processed = await this.extractChunk(
          identity,
          pending,
          plannedChunk,
          source,
        );
        if (processed === 'YIELDED') return 'ACK';
        identity = processed;
        chunks = await this.store.chunks(identity);
      }
      if (chunks.some((chunk) => chunk.state === 'PENDING')) {
        await this.store.yield(identity);
        return 'ACK';
      }
      if (chunks.some((chunk) => chunk.state === 'CALLING'))
        throw new Error(INVALID);
      const groups = chunks.map((chunk) => {
        if (chunk.result === null) return [];
        const checked = this.output.validateChunk(
          { items: chunk.result },
          source,
          true,
        );
        if (!checked.complete) throw new Error(INVALID);
        return checked.items;
      });
      const items = mergeChunkCandidates(groups);
      const incomplete = chunks.some((chunk) => chunk.state === 'PARTIAL');
      finalizing = true;
      await this.materializeBatches(identity, items, incomplete);
      const verdict = await this.output.stage(
        identity,
        { items: items.slice(0, this.maxItems) },
        incomplete,
      );
      if (verdict !== 'VALIDATED' && verdict !== 'NEEDS_REVIEW')
        throw new Error(INVALID);
      const settled = await this.success.settleRun({
        ...identity,
        outcome: verdict,
      });
      return settled.settled ? 'ACK' : 'RECONCILIATION_REQUIRED';
    } catch {
      if (!identity) throw new Error('analysis-chunk-runtime-unavailable');
      // Preserve immutable batches and source results for expiration recovery;
      // finalization retries do not repeat provider calls.
      if (finalizing) return 'RECONCILIATION_REQUIRED';
      const failure = await this.failure.complete(
        identity,
        'analysis-chunk-processing-incomplete',
      );
      return failure.settled ? 'ACK' : 'RECONCILIATION_REQUIRED';
    }
  }

  private async extractChunk(
    identity: AnalysisExecutionIdentity,
    pending: StoredAnalysisChunk,
    plan: PlannedTranscriptChunk,
    source: readonly AnalysisSourceSegment[],
  ): Promise<AnalysisExecutionIdentity | 'YIELDED'> {
    const segments = materializeTranscriptChunk(source, [
      ...plan.context,
      ...plan.primary,
    ]);
    const countIdentity = {
      ...identity,
      repairCount: Math.min(3, identity.repairCount + (pending.calls ? 1 : 0)),
    };
    await this.beforeCall(identity);
    let inputTokens: number;
    try {
      inputTokens = await this.model.countTokens(countIdentity, segments);
    } catch {
      if (await this.store.countFailure(identity, pending.ordinal))
        return identity;
      await this.store.yield(identity);
      return 'YIELDED';
    }
    if (inputTokens > this.planner.limits.maxInputTokens) {
      await this.store.skip(identity, pending.ordinal);
      return identity;
    }
    const reserved = await this.store.reserve(
      identity,
      pending.ordinal,
      inputTokens,
      this.maxOutputTokens,
    );
    if (!reserved) return identity;
    await this.beforeCall(reserved);
    const result = await this.model.invokeWithUsage(reserved, segments);
    const extracted = this.output.validateChunk(result.response, segments);
    const previous =
      pending.result === null
        ? { items: [], complete: true }
        : this.output.validateChunk({ items: pending.result }, segments, true);
    if (!previous.complete) throw new Error(INVALID);
    await this.store.finish(
      reserved,
      pending.ordinal,
      mergeChunkCandidates([previous.items, extracted.items]),
      extracted.complete,
      result.usage,
    );
    return reserved;
  }

  // Keep each settlement within the original per-response resource limit.
  // Additional batches are ordinary reviewable runs with immutable lineage;
  // no extracted candidate is discarded to make the root manifest fit.
  private async materializeBatches(
    identity: AnalysisExecutionIdentity,
    items: readonly AnalysisCandidate[],
    incomplete: boolean,
  ): Promise<void> {
    for (
      let start = this.maxItems, ordinal = 1;
      start < items.length;
      start += this.maxItems, ordinal++
    ) {
      const batch = items.slice(start, start + this.maxItems),
        contentHash = digest(batch);
      await this.store.withCurrent(identity, async (tx) => {
        const prior =
          await tx.$queryRaw`SELECT b.content_hash AS hash,r.state FROM analysis_chunk_review_batches b
          JOIN analysis_runs r ON r.id=b.child_run_id WHERE b.parent_run_id=${identity.runId}::uuid AND b.ordinal=${ordinal}`;
        if (prior.length) {
          const value = prior[0] as Record<string, unknown>;
          if (
            prior.length !== 1 ||
            value.hash !== contentHash ||
            !['VALIDATED', 'NEEDS_REVIEW'].includes(value.state as string)
          )
            throw new Error(INVALID);
          return;
        }
        const runId = randomUUID(),
          attemptId = randomUUID();
        const child: AnalysisExecutionIdentity = {
          ...identity,
          runId,
          attemptId,
          expectedVersion: 1,
          repairCount: 0,
          inputFingerprint: digest([
            'analysis-review-batch',
            identity.inputFingerprint,
            ordinal,
            contentHash,
          ]),
        };
        await tx.$executeRaw`INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,
          template_version,prompt_version,schema_version,model_id,analysis_language,state,version,attempt_id,leased_until)
          VALUES(${runId}::uuid,${identity.meetingId}::uuid,${identity.transcriptId}::uuid,${identity.transcriptRevision},${identity.snapshotHash},${child.inputFingerprint},
            ${identity.templateVersion},${identity.promptVersion},${identity.schemaVersion},${identity.modelId},${identity.analysisLanguage},'RUNNING',1,${attemptId}::uuid,
            clock_timestamp()+${this.bindings.leaseSeconds}::integer*interval '1 second')`;
        await tx.$executeRaw`INSERT INTO analysis_run_audit(id,run_id,command,from_state,to_state,version_before,version_after,attempt_id)
          VALUES(${randomUUID()}::uuid,${runId}::uuid,'CLAIM_RUN','QUEUED','RUNNING',0,1,${attemptId}::uuid)`;
        const scoped = {
          ...tx,
          $queryRaw: (
            query: TemplateStringsArray,
            ...values: readonly unknown[]
          ) => tx.$queryRaw(query, ...values),
          $executeRaw: (
            query: TemplateStringsArray,
            ...values: readonly unknown[]
          ) => tx.$executeRaw(query, ...values),
          $transaction: <T>(work: (read: typeof tx) => Promise<T>) => work(tx),
        };
        const childStore = new PostgresAnalysisOutputContentStore(
          scoped,
          this.envelope,
        );
        const output = this.output.withStore(childStore);
        const outcome = await output.stage(child, { items: batch }, incomplete);
        if (outcome !== 'VALIDATED' && outcome !== 'NEEDS_REVIEW')
          throw new Error(INVALID);
        const onChildItemSettled = this.bindings.onItemSettled
          ? async (
              itemTx: AnalysisRunSqlClient,
              settledItem: Parameters<
                NonNullable<AnalysisExecutionBindings['onItemSettled']>
              >[1],
            ) => {
              const title = await childStore.open(itemTx, {
                runId: settledItem.runId,
                attemptId: settledItem.attemptId,
                expectedVersion: settledItem.expectedVersion,
                contentRef: settledItem.titleRef,
                purpose: 'TITLE',
              });
              if (!title)
                throw new Error('analysis-settlement-duplicate-index-failed');
              await this.bindings.onItemSettled!(itemTx, {
                ...settledItem,
                title,
              });
            }
          : undefined;
        const settled = await new PostgresAnalysisSuccessSettlementStore(
          scoped,
          output,
          onChildItemSettled,
        ).settleRun({ ...child, outcome });
        if (!settled.settled) throw new Error(INVALID);
        await tx.$executeRaw`INSERT INTO analysis_chunk_review_batches(parent_run_id,ordinal,child_run_id,content_hash)
          VALUES(${identity.runId}::uuid,${ordinal},${runId}::uuid,${contentHash})`;
      });
      await this.store.renew(identity);
    }
  }

  private async beforeCall(identity: AnalysisExecutionIdentity): Promise<void> {
    await this.store.renew(identity);
    if ((await this.authorize(identity)) !== true)
      throw new Error('analysis-source-not-authorized');
    await this.store.renew(identity);
  }
  private async source(
    identity: AnalysisExecutionIdentity,
  ): Promise<readonly AnalysisSourceSegment[]> {
    const prepared = await this.bindings.runner.$transaction(async (tx) =>
      this.bindings.admission.prepare(
        { $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values) },
        identity,
      ),
    );
    if (!prepared || !Array.isArray(prepared.input) || !prepared.input.length)
      throw new Error(INVALID);
    return prepared.input as readonly AnalysisSourceSegment[];
  }
  private validatePlan(
    value: unknown,
    source: readonly AnalysisSourceSegment[],
  ): readonly PlannedTranscriptChunk[] {
    if (
      !Array.isArray(value) ||
      !value.length ||
      value.length > this.planner.limits.maxChunks
    )
      throw new Error(INVALID);
    return value.map((raw: unknown, ordinal) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(INVALID);
      const chunk = raw as PlannedTranscriptChunk;
      if (
        chunk.ordinal !== ordinal ||
        !Number.isSafeInteger(chunk.inputTokens) ||
        chunk.inputTokens < 1 ||
        !isArray(chunk.primary) ||
        !chunk.primary.length ||
        !isArray(chunk.context)
      )
        throw new Error(INVALID);
      const ranges = [
        ...chunk.context,
        ...chunk.primary,
      ] as readonly TranscriptRange[];
      if (
        digest(materializeTranscriptChunk(source, ranges)) !== chunk.sourceHash
      )
        throw new Error(INVALID);
      return chunk;
    });
  }
}
