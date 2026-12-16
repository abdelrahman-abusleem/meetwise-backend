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

function isUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const obj = error as Record<string, unknown>;
  if (obj.code === '23505' || obj.code === 'P2002') return true;
  const meta = obj.meta as Record<string, unknown> | undefined;
  if (meta?.code === '23505') return true;
  const cause = meta?.driverAdapterError as
    { cause?: { originalCode?: unknown } } | undefined;
  return cause?.cause?.originalCode === '23505';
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
  readonly requestHash: string;
}

export interface AnalysisTriggerResult {
  readonly kind: 'CREATED' | 'REPLAYED';
  readonly runId: string;
  readonly meetingId: string;
  readonly analysisLanguage: 'ar' | 'en';
}

/**
 * Authenticated trigger for initial analysis and full-snapshot reanalysis
 * (POST /meetings/:meetingId/analysis-runs), with per-run MW-018 output
 * language selection ('ar' | 'en') and durable actor-scoped idempotency.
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
        command.requestHash,
      );
    }

    if (
      command.expectedState !== undefined ||
      command.expectedVersion !== undefined
    ) {
      throw new Error(INVALID);
    }

    return this.triggerInitial(
      actor,
      command.meetingId,
      language,
      command.requestHash,
    );
  }

  private async triggerReanalysis(
    actor: AnalysisTriggerActor,
    meetingId: string,
    sourceRunId: string,
    expectedState: 'VALIDATED' | 'NEEDS_REVIEW' | 'FAILED',
    expectedVersion: number,
    language: 'ar' | 'en',
    requestHash: string,
  ): Promise<AnalysisTriggerResult> {
    const requestDigest = digest([
      'meetwise-reanalysis-http-v1',
      meetingId,
      sourceRunId,
      expectedState,
      expectedVersion,
      language,
    ]);

    const reanalysisStore = new PostgresAnalysisReanalysisStore(this.runner, {
      authorize: async (read, cmd) => {
        const allowed = await this.authorizeTrigger(read, {
          actorId: cmd.actorId,
          familyId: cmd.familyId,
          tokenVersion: cmd.tokenVersion,
          meetingId: cmd.meetingId,
        });
        if (!allowed) return false;
        // Reject cross-mode / cross-meeting reuse of an actor's Idempotency-Key.
        const [initialCollision] = asRows<{ runId: string }>(
          await read.$queryRaw`
            SELECT run_id AS "runId"
            FROM analysis_run_trigger_receipts
            WHERE actor_id = ${cmd.actorId}::uuid
              AND request_hash = ${cmd.requestHash}
            LIMIT 1
          `,
        );
        if (initialCollision) throw new Error(CONFLICT);
        const [otherMeetingCollision] = asRows<{ meetingId: string }>(
          await read.$queryRaw`
            SELECT meeting_id AS "meetingId"
            FROM analysis_reanalysis_requests
            WHERE actor_id = ${cmd.actorId}::uuid
              AND request_hash = ${cmd.requestHash}
              AND meeting_id <> ${cmd.meetingId}::uuid
            LIMIT 1
          `,
        );
        if (otherMeetingCollision) throw new Error(CONFLICT);
        return true;
      },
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
      });
    } catch (error) {
      if (isUniqueConflict(error)) throw new Error(CONFLICT);
      const msg = error instanceof Error ? error.message : '';
      if (msg === 'analysis-reanalysis-not-authorized') throw new Error(DENIED);
      if (
        msg === 'analysis-reanalysis-conflict' ||
        msg === 'analysis-reanalysis-idempotency-key-reused' ||
        msg === CONFLICT
      )
        throw new Error(CONFLICT);
      throw error;
    }
  }

  private async triggerInitial(
    actor: AnalysisTriggerActor,
    meetingId: string,
    language: 'ar' | 'en',
    requestHash: string,
  ): Promise<AnalysisTriggerResult> {
    const requestDigest = digest([
      'meetwise-analysis-initial-http-v1',
      meetingId,
      language,
    ]);
    return this.runner
      .$transaction(async (tx) => {
        const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
        const allowed = await this.authorizeTrigger(read, {
          ...actor,
          meetingId,
        });
        if (!allowed) throw new Error(DENIED);

        // Check durable actor-scoped idempotency receipt first (persists across run settlement).
        const [receipt] = asRows<{
          meetingId: string;
          runId: string;
          requestDigest: string;
          analysisLanguage: 'ar' | 'en';
        }>(
          await tx.$queryRaw`
            SELECT meeting_id AS "meetingId", run_id AS "runId",
              request_digest AS "requestDigest",
              analysis_language AS "analysisLanguage"
            FROM analysis_run_trigger_receipts
            WHERE actor_id = ${actor.actorId}::uuid
              AND request_hash = ${requestHash}
          `,
        );
        if (receipt) {
          if (
            receipt.meetingId !== meetingId ||
            receipt.requestDigest !== requestDigest
          )
            throw new Error(CONFLICT);
          return Object.freeze({
            kind: 'REPLAYED' as const,
            runId: receipt.runId,
            meetingId,
            analysisLanguage: receipt.analysisLanguage,
          });
        }

        // Prevent cross-mode reuse of a reanalysis Idempotency-Key.
        const [reanalysisCollision] = asRows<{ newRunId: string }>(
          await tx.$queryRaw`
            SELECT new_run_id AS "newRunId"
            FROM analysis_reanalysis_requests
            WHERE actor_id = ${actor.actorId}::uuid
              AND request_hash = ${requestHash}
            LIMIT 1
          `,
        );
        if (reanalysisCollision) throw new Error(CONFLICT);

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
        ]);

        const [active] = asRows<{ id: string }>(
          await tx.$queryRaw`
            SELECT id
            FROM analysis_runs
            WHERE meeting_id = ${meetingId}::uuid
              AND transcript_id = ${head.id}::uuid
              AND input_fingerprint = ${inputFingerprint}
              AND state IN ('QUEUED', 'RUNNING')
            LIMIT 1
          `,
        );
        if (active) {
          // A distinct Idempotency-Key must not falsely replay an unrelated active run.
          throw new Error(CONFLICT);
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
          INSERT INTO analysis_run_trigger_receipts(
            actor_id, request_hash, request_digest, meeting_id, run_id,
            analysis_language
          )
          VALUES(
            ${actor.actorId}::uuid, ${requestHash}, ${requestDigest},
            ${meetingId}::uuid, ${runId}::uuid, ${language}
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
        });
      })
      .catch((error: unknown) => {
        if (isUniqueConflict(error)) throw new Error(CONFLICT);
        throw error;
      });
  }

  private async authorizeTrigger(
    read: Read,
    context: AnalysisTriggerActor & { readonly meetingId: string },
  ): Promise<boolean> {
    const facts = await this.authority.lockExtendedFacts(read, context);
    if (!facts?.canReadTranscript) return false;
    if (facts.meetingLifecycle === 'CANCELLED') return false;
    if (facts.departmentId !== null && facts.departmentStatus !== 'ACTIVE') {
      return false;
    }
    return true;
  }
}
