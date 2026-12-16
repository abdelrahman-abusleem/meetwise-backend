import type { AnalysisRunSqlRunner } from '../../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import { PostgresVexaCapturePolicy } from '../../../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-policy';
import { PostgresVexaCompletionAttestation } from '../../../../libs/meetings/src/infrastructure/capture/postgres-vexa-completion-attestation';
import { VexaWebhookSignatureVerifier } from '../../../../libs/meetings/src/infrastructure/capture/vexa-webhook-signature';
import {
  buildPhase7ReviewBindings,
  buildPhase7TranscriptExportBindings,
} from '../../../../libs/meetings/src/infrastructure/nest/phase7-composition';
import type { Phase7RuntimeConfig } from '../../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import type { ProtectedAnalysisReviewConfig } from '../modules/meetings/protected-analysis-review.module';
import type { ProtectedTranscriptHttpConfig } from '../modules/meetings/protected-transcript-exports.module';
import type { VexaCompletionWebhookConfig } from '../modules/meetings/vexa-completion-webhooks.module';

export interface ApiPhase7Bindings {
  readonly exports: ProtectedTranscriptHttpConfig;
  readonly review: ProtectedAnalysisReviewConfig;
  readonly vexa: VexaCompletionWebhookConfig | null;
}

// API-side composition only. Live capture dispatch and external execution run
// in the worker process; API mounts signed webhook ingress when Vexa is enabled.
export function buildApiPhase7Bindings(
  config: Phase7RuntimeConfig,
  runner: AnalysisRunSqlRunner,
): ApiPhase7Bindings {
  const vexaConfig = config.secrets.vexa;
  const vexaPolicy = vexaConfig ? new PostgresVexaCapturePolicy() : null;
  const vexa: VexaCompletionWebhookConfig | null =
    vexaConfig && vexaPolicy
      ? Object.freeze({
          connections: Object.freeze(
            vexaConfig.connections.map((conn) =>
              Object.freeze({
                connectionId: conn.connectionId,
                receiver: new PostgresVexaCompletionAttestation(
                  runner,
                  new VexaWebhookSignatureVerifier(
                    conn.connectionId,
                    conn.webhookSecret,
                    conn.webhookReplayWindowSeconds,
                    conn.webhookMaxBodyBytes,
                  ),
                  conn.connectionId,
                  conn.providerUserId,
                  conn.transcriptionProvider,
                  vexaPolicy,
                ),
              }),
            ),
          ),
        })
      : null;

  return Object.freeze({
    exports: buildPhase7TranscriptExportBindings(config, runner),
    review: buildPhase7ReviewBindings(config, runner),
    vexa,
  });
}
