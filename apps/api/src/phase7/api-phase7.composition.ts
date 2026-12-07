import type { AnalysisRunSqlRunner } from '../../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import {
  buildPhase7ReviewBindings,
  buildPhase7TranscriptExportBindings,
} from '../../../../libs/meetings/src/infrastructure/nest/phase7-composition';
import type { Phase7RuntimeConfig } from '../../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import type { ProtectedAnalysisReviewConfig } from '../modules/meetings/protected-analysis-review.module';
import type { ProtectedTranscriptHttpConfig } from '../modules/meetings/protected-transcript-exports.module';

export interface ApiPhase7Bindings {
  readonly exports: ProtectedTranscriptHttpConfig;
  readonly review: ProtectedAnalysisReviewConfig;
}

// API-side composition only. It never constructs live capture or provider
// execution bindings; those belong to the worker process.
export function buildApiPhase7Bindings(
  config: Phase7RuntimeConfig,
  runner: AnalysisRunSqlRunner,
): ApiPhase7Bindings {
  return Object.freeze({
    exports: buildPhase7TranscriptExportBindings(config, runner),
    review: buildPhase7ReviewBindings(config, runner),
  });
}
