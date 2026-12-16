import { createHash, randomUUID } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import {
  PostgresAnalysisReanalysisStore,
  type ReanalysisCommand,
} from './postgres-analysis-reanalysis.store';
import { PostgresReviewAuthorityStore } from './postgres-review-authority.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVALID = 'analysis-trigger-invalid';
const DENIED = 'analysis-trigger-not-authorized';
const CONFLICT = 'analysis-trigger-conflict';

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error(INVALID);
  return value as T[];
}

export interface AnalysisTriggerSettings {
  readonly modelId: string;
  readonly templateVersion: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly defaultAnalysisLanguage: 'ar' | 'en';
}

export interface AnalysisTriggerActor {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
}

export interface AnalysisTriggerCommand {
  readonly meetingId: string;
  readonly analysisOutputLanguage?: 'ar' | 'en';
  readonly sourceRunId?: string;
  readonly expectedState?: 'VALIDATED' | 'NEEDS_REVIEW' | 'FAILED';
  readonly expectedVersion?: number;
  readonly chunkIndexes?: readonly number[];
  readonly requestHash: string;
}

export interface AnalysisTriggerResult {
  readonly kind: 'CREATED' | 'REPLAYED';
  readonly runId: string;
  readonly meetingId: string;
  readonly analysisLanguage: 'ar' | 'en';
  readonly chunkIndexes: readonly number[] | null;
}

/**
 * Authenticated trigger for initial analysis, full reanalysis, and partial
 * chunk reanalysis (POST /meetings/:meetingId/analysis-runs), with per-run
 * MW-018 output language selection ('ar' | 'en').
 */
export class PostgresAnalysisRunTriggerStore {
  private readonly authority = new PostgresReviewAuthorityStore();

  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly settings: AnalysisTriggerSettings,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      !settings?.modelId ||
      !settings.templateVersion ||
      !settings.promptVersion ||
      !settings.schemaVersion ||
      (settings.defaultAnalysisLanguage !== 'ar' &&
        settings.defaultAnalysisLanguage !== 'en')
    )
      throw new Error(INVALID);
  }

  async trigger(
    actor: AnalysisTriggerActor,
    command: AnalysisTriggerCommand,
  ): Promise<AnalysisTriggerResult> {
    if (
      !actor ||
      !UUID.test(actor.actorId) ||
      !UUID.test(actor.familyId) ||
      !Number.isSafeInteger(actor.tokenVersion) ||
      actor.tokenVersion < 0 ||
      !command ||
      !UUID.test(command.meetingId) ||
      !/^[a-f0-9]{64}$/.test(command.requestHash)
    )
      throw new Error(INVALID);

    const language =
      command.analysisOutputLanguage ?? this.settings.defaultAnalysisLanguage;
    if (language !== 'ar' && language !== 'en') throw new Error(INVALID);

    let normalizedChunks: readonly number[] | null = null;
    if (command.chunkIndexes !== undefined) {
      if (
        !Array.isArray(command.chunkIndexes) ||
        command.chunkIndexes.length < 1 ||
        command.chunkIndexes.length > 128 ||
        !command.chunkIndexes.every(
          (idx) => Number.isSafeInteger(idx) && idx >= 0 && idx < 128,
        )
      )
        throw new Error(INVALID);
      const uniqueSorted = [...new Set(command.chunkIndexes)].sort(
        (a, b) => a - b,
      );
      if (uniqueSorted.length !== command.chunkIndexes.length)
        throw new Error(INVALID);
      normalizedChunks = Object.freeze(uniqueSorted);
    }

    if (command.sourceRunId !== undefined) {
      if (
        !UUID.test(command.sourceRunId) ||
        (command.expectedState !== 'VALIDATED' &&
          command.expectedState !== 'NEEDS_REVIEW' &&
          command.expectedState !== 'FAILED') ||
        typeof command.expectedVersion !== 'number' ||
        !Number.isSafeInteger(command.expectedVersion) ||
        command.expectedVersion < 0
      )
        throw new Error(INVALID);
      return this.triggerReanalysis(
        actor,
        command.meetingId,
        command.sourceRunId,
        command.expectedState,
        command.expectedVersion,
        language,
        normalizedChunks,
        command.requestHash,
      );
    }

    if (normalizedChunks !== null) {
      // Partial chunk reanalysis requires a sourceRunId!
      throw new Error(INVALID);
    }

    return this.triggerInitial(actor, command.meetingId, language);
  }

  private async triggerReanalysis(
    actor: AnalysisTriggerActor,
    meetingId: string,
    sourceRunId: string,
    expectedState: 'VALIDATED' | 'NEEDS_REVIEW' | 'FAILED',
    expectedVersion: number,
    language: 'ar' | 'en',
    chunkIndexes: readonly number[] | null,
    requestHash: string,
  ): Promise<AnalysisTriggerResult> {
    const requestDigest = digest([
      'meetwise-reanalysis-http-v1',
      meetingId,
      sourceRunId,
      expectedState,
      expectedVersion,
      language,
      chunkIndexes,
    ]);

    const reanalysisStore = new PostgresAnalysisReanalysisStore(this.runner, {
      authorize: async (read, cmd) =>
        this.authorizeTrigger(read, {
          actorId: cmd.actorId,
          familyId: cmd.familyId,
          tokenVersion: cmd.tokenVersion,
          meetingId: cmd.meetingId,
        }),
      snapshot: async (read, cmd) => {
        const [head] = asRows<{
          id: string;
          revision: number;
          snapshotHash: string;
        }>(
          await read.$queryRaw`
            SELECT id, revision, snapshot_hash AS "snapshotHash"
            FROM transcripts
            WHERE meeting_id = ${cmd.meetingId}::uuid
              AND state = 'COMPLETE'
              AND NOT is_partial
            ORDER BY revision DESC
            LIMIT 1
            FOR SHARE
          `,
        );
        if (!head) return null;
        return Object.freeze({
          meetingId: cmd.meetingId,
          transcriptId: head.id,
          transcriptRevision: head.revision,
          snapshotHash: head.snapshotHash,
          inputFingerprint: digest([
            'meetwise-analysis-input-v1',
            head.id,
            head.revision,
            head.snapshotHash,
            this.settings.modelId,
            this.settings.templateVersion,
            this.settings.promptVersion,
            this.settings.schemaVersion,
            language,
            chunkIndexes,
          ]),
          templateVersion: this.settings.templateVersion,
          promptVersion: this.settings.promptVersion,
          schemaVersion: this.settings.schemaVersion,
          modelId: this.settings.modelId,
          analysisLanguage: language,
        });
      },
    });

    const cmd: ReanalysisCommand = {
      actorId: actor.actorId,
      familyId: actor.familyId,
      tokenVersion: actor.tokenVersion,
      meetingId,
      sourceRunId,
      expectedState,
      expectedVersion,
      requestHash,
      requestDigest,
    };

    try {
      const result = await reanalysisStore.create(cmd);
      if (result.kind === 'REFUSED') {
        throw new Error(CONFLICT);
      }
      return Object.freeze({
        kind: result.kind,
        runId: result.runId,
        meetingId,
        analysisLanguage: language,
        chunkIndexes,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (msg === 'analysis-reanalysis-not-authorized') throw new Error(DENIED);
      if (msg === 'analysis-reanalysis-conflict') throw new Error(CONFLICT);
      throw error;
    }
  }

  private async triggerInitial(
    actor: AnalysisTriggerActor,
    meetingId: string,
    language: 'ar' | 'en',
  ): Promise<AnalysisTriggerResult> {
    return this.runner.$transaction(async (tx) => {
      const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
      const allowed = await this.authorizeTrigger(read, {
        ...actor,
        meetingId,
      });
      if (!allowed) throw new Error(DENIED);

      const [head] = asRows<{
        id: string;
        revision: number;
        snapshotHash: string;
      }>(
        await tx.$queryRaw`
          SELECT id, revision, snapshot_hash AS "snapshotHash"
          FROM transcripts
          WHERE meeting_id = ${meetingId}::uuid
            AND state = 'COMPLETE'
            AND NOT is_partial
          ORDER BY revision DESC
          LIMIT 1
          FOR SHARE
        `,
      );
      if (!head) throw new Error(CONFLICT);

      const inputFingerprint = digest([
        'meetwise-analysis-input-v1',
        head.id,
        head.revision,
        head.snapshotHash,
        this.settings.modelId,
        this.settings.templateVersion,
        this.settings.promptVersion,
        this.settings.schemaVersion,
        language,
        null,
      ]);

      const [existing] = asRows<{ id: string; analysisLanguage: 'ar' | 'en' }>(
        await tx.$queryRaw`
          SELECT id, analysis_language AS "analysisLanguage"
          FROM analysis_runs
          WHERE meeting_id = ${meetingId}::uuid
            AND transcript_id = ${head.id}::uuid
            AND input_fingerprint = ${inputFingerprint}
            AND state IN ('QUEUED', 'RUNNING')
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `,
      );
      if (existing) {
        return Object.freeze({
          kind: 'REPLAYED' as const,
          runId: existing.id,
          meetingId,
          analysisLanguage: existing.analysisLanguage,
          chunkIndexes: null,
        });
      }

      const runId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO analysis_runs(
          id, meeting_id, transcript_id, transcript_revision,
          transcript_snapshot_hash, input_fingerprint,
          template_version, prompt_version, schema_version,
          model_id, analysis_language, state
        )
        VALUES(
          ${runId}::uuid, ${meetingId}::uuid, ${head.id}::uuid,
          ${head.revision}::integer, ${head.snapshotHash}, ${inputFingerprint},
          ${this.settings.templateVersion}, ${this.settings.promptVersion},
          ${this.settings.schemaVersion}, ${this.settings.modelId},
          ${language}, 'QUEUED'
        )
      `;
      await tx.$executeRaw`
        INSERT INTO outbox_events(
          id, type, aggregate_type, aggregate_id, aggregate_version,
          event_version, payload
        )
        VALUES(
          ${randomUUID()}::uuid, 'analysis.requested.v1', 'AnalysisRun',
          ${runId}::uuid, 0, 1,
          ${JSON.stringify({ runId })}::jsonb
        )
      `;

      return Object.freeze({
        kind: 'CREATED' as const,
        runId,
        meetingId,
        analysisLanguage: language,
        chunkIndexes: null,
      });
    });
  }

  private async authorizeTrigger(
    read: Read,
    context: AnalysisTriggerActor & { readonly meetingId: string },
  ): Promise<boolean> {
    const facts = await this.authority.lockFacts(read, context);
    if (!facts?.canReadTranscript) return false;
    const [meeting] = asRows<{ lifecycle: string }>(
      await read.$queryRaw`
        SELECT lifecycle FROM meetings WHERE id = ${context.meetingId}::uuid
      `,
    );
    if (!meeting || meeting.lifecycle === 'CANCELLED') return false;
    if (facts.departmentId !== null) {
      const [dept] = asRows<{ status: string }>(
        await read.$queryRaw`
          SELECT status FROM departments
          WHERE id = ${facts.departmentId}::uuid FOR SHARE
        `,
      );
      if (!dept || dept.status !== 'ACTIVE') return false;
    }
    return true;
  }
}
