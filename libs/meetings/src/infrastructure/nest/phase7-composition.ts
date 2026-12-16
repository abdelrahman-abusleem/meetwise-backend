import type { AnalysisRunSqlRunner } from '../analysis/postgres-analysis-run-lease.store';
import { AnalysisContentEnvelope } from '../analysis/analysis-content-envelope';
import { AnalysisFailureEnvelope } from '../analysis/analysis-failure-envelope';
import {
  composeGeminiAnalysisRuntime,
  type AnalysisSourceAuthority,
} from '../analysis/compose-gemini-analysis-runtime';
import { ProtectedReviewContent } from '../analysis/protected-review-content';
import { PostgresAnalysisRunTriggerStore } from '../analysis/postgres-analysis-run-trigger.store';
import { PostgresDuplicateReviewStore } from '../analysis/postgres-duplicate-review.store';
import { ReviewRevisionEnvelope } from '../analysis/review-revision-envelope';
import { ReviewRejectionEnvelope } from '../analysis/review-rejection-envelope';
import { TranscriptEnvelope } from '../transcript-envelope';
import { TranscriptFileKeys } from '../transcript-file-keys';
import type { TranscriptPurposeAuthority } from '../export/postgres-transcript-export-requests';
import type { TranscriptExportExpiryAuthority } from '../export/protected-transcript-export-runtime';
import type { PinnedTranscriptIdentity } from '../export/postgres-transcript-export-snapshot';
import type { Phase7AuthenticatedActor } from './phase7-postgres-authorities';
import {
  PostgresAnalysisSourceAuthority,
  PostgresBulkReviewScope,
  PostgresReviewContentPolicy,
  PostgresReviewEditValidation,
  PostgresTranscriptExportExpiryAuthority,
  PostgresTranscriptPinSelector,
  PostgresTranscriptPurposeAuthority,
} from './phase7-postgres-authorities';
import type {
  Phase7KeyRing,
  Phase7RuntimeConfig,
} from './phase7-runtime-config';

export class Phase7StaticKeyRing {
  private readonly decoded = new Map<string, Buffer>();

  constructor(private readonly ring: Phase7KeyRing) {
    for (const [version, encoded] of Object.entries(ring.keys)) {
      this.decoded.set(version, Buffer.from(encoded, 'base64'));
    }
  }

  activeVersion(): string {
    return this.ring.activeVersion;
  }

  keyFor(version: string): Buffer | undefined {
    return this.decoded.get(version);
  }
}

function transcriptEncryption(config: Phase7RuntimeConfig): TranscriptEnvelope {
  return new TranscriptEnvelope(
    new TranscriptFileKeys(() => config.transcriptKeyringFile),
  );
}

export function composePhase7Analysis(
  config: Phase7RuntimeConfig,
  runner: AnalysisRunSqlRunner,
  transport: typeof fetch = fetch,
  authority: AnalysisSourceAuthority = new PostgresAnalysisSourceAuthority(),
) {
  const model = config.secrets.gemini;
  return composeGeminiAnalysisRuntime(
    {
      runner,
      authority,
      transcriptEncryption: transcriptEncryption(config),
      maxTranscriptBytes: config.maxTranscriptBytes,
      contentEnvelope: new AnalysisContentEnvelope(
        new Phase7StaticKeyRing(config.secrets.analysisOutput),
        Math.max(
          1_048_576,
          Math.min(2_147_483_647, config.maxReviewTextBytes * 4 + 8192),
        ),
      ),
      chunking: model.chunking ?? {
        maxChunkBytes: Math.min(32768, Math.floor(model.maxRequestBytes / 2)),
        overlapBytes: 0,
        maxInputTokens: 16384,
        maxChunks: 128,
        maxCountRequests: 512,
        maxRunInputTokens: 4_000_000,
        maxRunOutputTokens: model.maxOutputTokens * 128,
      },
      chunkEnvelope: new AnalysisContentEnvelope(
        new Phase7StaticKeyRing(config.secrets.analysisOutput),
        Math.min(2_147_483_647, model.maxResponseBytes * 4 + 16384),
      ),
      failureEnvelope: new AnalysisFailureEnvelope(
        new Phase7StaticKeyRing(config.secrets.analysisFailure),
        16_384,
      ),
      model: {
        apiKey: model.apiKey,
        modelId: model.modelId,
        templateVersion: model.templateVersion,
        promptVersion: model.promptVersion,
        schemaVersion: model.schemaVersion,
        allowedKinds: model.allowedKinds,
        maxItems: model.maxItems,
        maxEvidencePerItem: model.maxEvidencePerItem,
        maxOutputTokens: model.maxOutputTokens,
        maxRequestBytes: model.maxRequestBytes,
        maxResponseBytes: model.maxResponseBytes,
        timeoutMs: model.timeoutMs,
      },
      analysisLanguage: model.analysisLanguage,
      maxTextBytes: model.maxTextBytes,
      leaseSeconds: config.analysisExecution.leaseSeconds,
      commitmentKey: config.secrets.commitmentKey,
    },
    transport,
  );
}

export interface Phase7ReviewBindings {
  readonly runner: AnalysisRunSqlRunner;
  readonly content: ProtectedReviewContent;
  readonly policy: PostgresReviewContentPolicy;
  readonly duplicates: PostgresDuplicateReviewStore;
  readonly analysisTrigger: PostgresAnalysisRunTriggerStore;
  readonly bulk: Readonly<{
    key: Uint8Array;
    ttlMs: number;
    scope: PostgresBulkReviewScope;
  }>;
  readonly edit: Readonly<{
    envelope: ReviewRevisionEnvelope;
    validation: PostgresReviewEditValidation;
    maxTextBytes: number;
  }>;
  readonly rejection: Readonly<{
    envelope: ReviewRejectionEnvelope;
    maxReasonBytes: number;
  }>;
}

export function buildPhase7ReviewBindings(
  config: Phase7RuntimeConfig,
  runner: AnalysisRunSqlRunner,
): Phase7ReviewBindings {
  const revisionEnvelope = new ReviewRevisionEnvelope(
    new Phase7StaticKeyRing(config.secrets.reviewRevision),
    Math.min(2_147_483_647, config.maxReviewTextBytes * 4 + 8192),
  );
  const analysis = composePhase7Analysis(config, runner);
  const content = new ProtectedReviewContent(
    analysis.content,
    analysis.output,
    config.secrets.commitmentKey,
    revisionEnvelope,
  );
  const duplicates = new PostgresDuplicateReviewStore(
    runner,
    config.secrets.commitmentKey,
    content,
  );
  const analysisTrigger = new PostgresAnalysisRunTriggerStore(runner, {
    modelId: config.secrets.gemini.modelId,
    templateVersion: config.secrets.gemini.templateVersion,
    promptVersion: config.secrets.gemini.promptVersion,
    schemaVersion: config.secrets.gemini.schemaVersion,
    defaultAnalysisLanguage:
      config.secrets.gemini.analysisLanguage === 'ar' ? 'ar' : 'en',
  });
  return Object.freeze({
    runner,
    content,
    policy: new PostgresReviewContentPolicy(),
    duplicates,
    analysisTrigger,
    bulk: Object.freeze({
      key: config.secrets.bulkApprovalKey,
      ttlMs: config.bulkApprovalTtlMs,
      scope: new PostgresBulkReviewScope(),
    }),
    edit: Object.freeze({
      envelope: revisionEnvelope,
      validation: new PostgresReviewEditValidation(
        config.secrets.gemini.allowedKinds,
        config.maxReviewTextBytes,
      ),
      maxTextBytes: config.maxReviewTextBytes,
    }),
    rejection: Object.freeze({
      envelope: new ReviewRejectionEnvelope(
        new Phase7StaticKeyRing(config.secrets.reviewRejection),
        Math.min(2_147_483_647, config.maxReviewReasonBytes * 4 + 4096),
      ),
      maxReasonBytes: config.maxReviewReasonBytes,
    }),
  });
}

export interface Phase7TranscriptExportBindings {
  readonly runner: AnalysisRunSqlRunner;
  readonly commitmentKey: Uint8Array;
  readonly leaseSeconds: number;
  readonly storage: Readonly<{
    rootDirectory: string;
    maxBytes: number;
    keys: Phase7StaticKeyRing;
  }>;
  readonly authority: TranscriptPurposeAuthority;
  readonly transcriptEncryption: TranscriptEnvelope;
  readonly maxTranscriptBytes: number;
  readonly expiry: TranscriptExportExpiryAuthority;
  selectPin(
    actor: Phase7AuthenticatedActor,
    meetingId: string,
  ): Promise<PinnedTranscriptIdentity | null>;
}

export function buildPhase7TranscriptExportBindings(
  config: Phase7RuntimeConfig,
  runner: AnalysisRunSqlRunner,
): Phase7TranscriptExportBindings {
  const selector = new PostgresTranscriptPinSelector(runner);
  return Object.freeze({
    runner,
    commitmentKey: config.secrets.commitmentKey,
    leaseSeconds: config.protectedExport.leaseSeconds,
    storage: Object.freeze({
      rootDirectory: config.exportRoot,
      maxBytes: config.exportMaxBytes,
      keys: new Phase7StaticKeyRing(config.secrets.export),
    }),
    authority: new PostgresTranscriptPurposeAuthority(),
    transcriptEncryption: transcriptEncryption(config),
    maxTranscriptBytes: config.maxTranscriptBytes,
    expiry: new PostgresTranscriptExportExpiryAuthority(
      runner,
      config.exportTtlSeconds,
    ),
    selectPin: (
      actor: Phase7AuthenticatedActor,
      meetingId: string,
    ): Promise<PinnedTranscriptIdentity | null> =>
      selector.selectPin(actor, meetingId),
  });
}

export { PostgresAnalysisSourceAuthority };
