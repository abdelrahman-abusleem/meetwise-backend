import {
  PostgresTranscriptExportSnapshot,
  type PinnedTranscriptIdentity,
} from '../export/postgres-transcript-export-snapshot';
import type { TranscriptEnvelope } from '../transcript-envelope';
import type { AnalysisExecutionBindings } from './analysis-execution-runtime';
import type { AnalysisContentEnvelope } from './analysis-content-envelope';
import type { AnalysisFailureEnvelope } from './analysis-failure-envelope';
import {
  GeminiAnalysisModel,
  type GeminiAnalysisConfig,
} from './gemini-analysis-model';
import type { InitialAnalysisAdmission } from './postgres-initial-analysis.store';
import { PostgresAnalysisOutputAdmission } from './postgres-analysis-output-admission';
import { PostgresAnalysisOutputContentStore } from './postgres-analysis-output-content.store';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import type { ProtectedSettlementIdentity } from './postgres-analysis-success-settlement.store';
import {
  ChunkedAnalysisRuntime,
  type ChunkedAnalysisConfig,
} from './chunked-analysis-runtime';
import { PostgresDuplicateIndexStore } from './postgres-duplicate-index.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface AnalysisSourceAuthority {
  authorize(
    read: Read,
    pin: PinnedTranscriptIdentity,
    purpose: 'ADMIT' | 'MODEL' | 'SETTLE',
  ): Promise<boolean>;
}

export interface GeminiAnalysisRuntimeConfig {
  readonly chunking?: ChunkedAnalysisConfig;
  readonly chunkEnvelope?: AnalysisContentEnvelope;
  readonly runner: AnalysisRunSqlRunner;
  readonly authority: AnalysisSourceAuthority;
  readonly transcriptEncryption: Pick<TranscriptEnvelope, 'open'>;
  readonly maxTranscriptBytes: number;
  readonly contentEnvelope: AnalysisContentEnvelope;
  readonly failureEnvelope: AnalysisFailureEnvelope;
  readonly model: GeminiAnalysisConfig;
  readonly analysisLanguage: string;
  readonly maxTextBytes: number;
  readonly leaseSeconds: number;
  readonly commitmentKey?: Uint8Array;
}

const INVALID = 'gemini-analysis-runtime-config-invalid';

function pinFor(
  identity: Pick<
    ProtectedSettlementIdentity,
    'meetingId' | 'transcriptId' | 'transcriptRevision' | 'snapshotHash'
  >,
): PinnedTranscriptIdentity {
  return Object.freeze({
    meetingId: identity.meetingId,
    transcriptId: identity.transcriptId,
    revision: identity.transcriptRevision,
    snapshotHash: identity.snapshotHash,
  });
}

// Explicit composition: caller supplies deployment credentials, versioned
// settings, keyring and transaction-scoped consent/content authority.
// The same authenticated snapshot is checked before each model call and
// again during output validation/settlement. No implicit grant or activation.
export function composeGeminiAnalysisRuntime(
  config: GeminiAnalysisRuntimeConfig,
  transport: typeof fetch = fetch,
): Readonly<{
  initialAnalysis: {
    readonly runner: AnalysisRunSqlRunner;
    readonly admission: InitialAnalysisAdmission;
  };
  analysisExecution: AnalysisExecutionBindings;
  output: PostgresAnalysisOutputAdmission;
  content: PostgresAnalysisOutputContentStore;
}> {
  if (
    !config ||
    typeof config.runner?.$transaction !== 'function' ||
    typeof config.runner.$queryRaw !== 'function' ||
    typeof config.authority?.authorize !== 'function' ||
    !config.model ||
    typeof config.analysisLanguage !== 'string' ||
    !/^[a-zA-Z][a-zA-Z0-9-]{0,34}$/.test(config.analysisLanguage) ||
    !Number.isSafeInteger(config.leaseSeconds) ||
    config.leaseSeconds < 1 ||
    config.leaseSeconds > 2147483647 ||
    config.leaseSeconds * 1000 <= config.model.timeoutMs
  )
    throw new Error(INVALID);
  const model = new GeminiAnalysisModel(config.model, transport);
  const settings = Object.freeze({
    modelId: config.model.modelId,
    templateVersion: config.model.templateVersion,
    promptVersion: config.model.promptVersion,
    schemaVersion: config.model.schemaVersion,
    analysisLanguage: config.analysisLanguage,
  });
  const snapshot = new PostgresTranscriptExportSnapshot(
    config.transcriptEncryption,
    config.maxTranscriptBytes,
  );
  const content = new PostgresAnalysisOutputContentStore(
    config.runner,
    config.contentEnvelope,
  );
  const readSource = async (
    read: Read,
    pin: PinnedTranscriptIdentity,
    purpose: 'MODEL' | 'SETTLE',
  ) => {
    if ((await config.authority.authorize(read, pin, purpose)) !== true)
      return null;
    const result = await snapshot.read(read, pin);
    if (!result) return null;
    return result.rows.map((row) => {
      if (typeof row.segmentId !== 'string' || typeof row.text !== 'string')
        throw new Error('gemini-analysis-source-invalid');
      return Object.freeze({ segmentId: row.segmentId, text: row.text });
    });
  };
  const initialAdmission: InitialAnalysisAdmission = {
    async authorize(read, source) {
      return (await config.authority.authorize(
        read,
        pinFor(source),
        'ADMIT',
      )) === true
        ? settings
        : null;
    },
  };
  const output = new PostgresAnalysisOutputAdmission(content, {
    schemaVersion: settings.schemaVersion,
    allowedKinds: config.model.allowedKinds,
    maxItems: config.model.maxItems,
    maxEvidencePerItem: config.model.maxEvidencePerItem,
    maxTextBytes: config.maxTextBytes,
    readSource: (read, identity) =>
      readSource(read, pinFor(identity), 'SETTLE'),
  });
  const duplicateIndex = config.commitmentKey
    ? new PostgresDuplicateIndexStore(config.commitmentKey)
    : null;
  const analysisExecution: AnalysisExecutionBindings = {
    runner: config.runner,
    leaseSeconds: config.leaseSeconds,
    failureEnvelope: config.failureEnvelope,
    ...(duplicateIndex
      ? {
          onItemSettled: async (tx, settled) => {
            const title =
              settled.title ??
              (await content.open(tx, {
                runId: settled.runId,
                attemptId: settled.attemptId,
                expectedVersion: settled.expectedVersion,
                contentRef: settled.titleRef,
                purpose: 'TITLE',
              }));
            if (!title)
              throw new Error('analysis-settlement-duplicate-index-failed');
            const rows = (await tx.$queryRaw`
              SELECT department_id AS "departmentId"
              FROM meetings WHERE id = ${settled.meetingId}::uuid
            `) as { departmentId: string | null }[];
            if (rows.length !== 1)
              throw new Error('analysis-settlement-duplicate-index-failed');
            const departmentId = rows[0].departmentId;
            await duplicateIndex.indexAndScanItem(tx, {
              itemId: settled.itemId,
              meetingId: settled.meetingId,
              departmentId,
              kind: settled.kind,
              itemVersion: settled.itemVersion,
              title,
            });
          },
        }
      : {}),
    admission: {
      async prepare(read, identity) {
        if (
          identity.modelId !== settings.modelId ||
          identity.templateVersion !== settings.templateVersion ||
          !model.supportsPromptVersion(identity.promptVersion) ||
          identity.schemaVersion !== settings.schemaVersion ||
          (identity.analysisLanguage !== 'ar' &&
            identity.analysisLanguage !== 'en' &&
            identity.analysisLanguage !== settings.analysisLanguage)
        )
          return null;
        const source = await readSource(read, pinFor(identity), 'MODEL');
        return source ? Object.freeze({ input: Object.freeze(source) }) : null;
      },
    },
    model,
    output,
  };
  const execution: AnalysisExecutionBindings = config.chunking
    ? {
        ...analysisExecution,
        chunked: new ChunkedAnalysisRuntime(
          analysisExecution,
          model,
          output,
          config.chunkEnvelope ?? config.contentEnvelope,
          config.chunking,
          config.model.maxOutputTokens,
          config.model.maxItems,
          (identity) =>
            config.runner.$transaction((read) =>
              config.authority.authorize(read, pinFor(identity), 'MODEL'),
            ),
        ),
      }
    : analysisExecution;
  return Object.freeze({
    initialAnalysis: Object.freeze({
      runner: config.runner,
      admission: initialAdmission,
    }),
    analysisExecution: Object.freeze(execution),
    output,
    content,
  });
}
