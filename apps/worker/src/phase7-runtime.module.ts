import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import {
  OutboxDispatchModule,
  type OutboxDispatchBindings,
} from '../../../libs/meetings/src/infrastructure/nest/outbox-dispatch.module';
import { NotificationDeliveryQueueModule } from '../../../libs/meetings/src/infrastructure/nest/notification-delivery-queue.module';
import {
  ProtectedTranscriptExportModule,
  type ProtectedTranscriptWorkerModuleConfig,
} from '../../../libs/meetings/src/infrastructure/nest/protected-transcript-export.module';
import {
  InitialAnalysisModule,
  type InitialAnalysisBindings,
} from '../../../libs/meetings/src/infrastructure/nest/initial-analysis.module';
import {
  AnalysisExecutionModule,
  type AnalysisWorkerBindings,
} from '../../../libs/meetings/src/infrastructure/nest/analysis-execution.module';
import {
  ExternalExecutionModule,
  type ExternalExecutionWorkerBindings,
} from '../../../libs/external-actions/src/infrastructure/nest/external-execution.module';
import {
  VexaCompletedCaptureModule,
  type VexaCompletedCaptureBindings,
} from '../../../libs/meetings/src/infrastructure/nest/vexa-completed-capture.module';
import type { WorkerBindingFactory } from '../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import {
  TranscriptWorkerModule,
  type TranscriptWorkerConfig,
} from './transcript-worker.module';

export interface Phase7RuntimeBindings {
  readonly transcript: WorkerBindingFactory<TranscriptWorkerConfig>;
  readonly protectedExport: WorkerBindingFactory<ProtectedTranscriptWorkerModuleConfig>;
  readonly notification: Parameters<
    typeof NotificationDeliveryQueueModule.registerAsync
  >[0];
  // Optional: outbox publication requires a live consumer. Publishing into a
  // queue nobody drains would mark events dispatched and silently drop them,
  // so a deployment must bind a real consumer before enabling this.
  readonly outbox?: WorkerBindingFactory<OutboxDispatchBindings>;
  readonly initialAnalysis?: WorkerBindingFactory<InitialAnalysisBindings>;
  readonly analysisExecution?: WorkerBindingFactory<AnalysisWorkerBindings>;
  readonly externalExecution?: WorkerBindingFactory<ExternalExecutionWorkerBindings>;
  readonly vexaCompletion?: WorkerBindingFactory<VexaCompletedCaptureBindings>;
}

// No implicit activation: each feature needs explicitly supplied bindings.
// A caller can compose these with the existing worker root or isolated tests.
@Module({})
export class Phase7RuntimeModule {
  static register(bindings: Phase7RuntimeBindings): DynamicModule {
    if (
      !bindings ||
      [
        bindings.transcript,
        bindings.protectedExport,
        bindings.notification,
      ].some((binding) => typeof binding?.useFactory !== 'function')
    )
      throw new Error('Phase 7 runtime bindings required');
    const imports = [
      TranscriptWorkerModule.registerAsync(bindings.transcript),
      ProtectedTranscriptExportModule.registerAsync(bindings.protectedExport),
      NotificationDeliveryQueueModule.registerAsync(bindings.notification),
    ];
    if (bindings.outbox)
      imports.push(OutboxDispatchModule.registerAsync(bindings.outbox));
    if (bindings.initialAnalysis)
      imports.push(
        InitialAnalysisModule.registerAsync(bindings.initialAnalysis),
      );
    if (bindings.analysisExecution)
      imports.push(
        AnalysisExecutionModule.registerAsync(bindings.analysisExecution),
      );
    if (bindings.externalExecution)
      imports.push(
        ExternalExecutionModule.registerAsync(bindings.externalExecution),
      );
    if (bindings.vexaCompletion)
      imports.push(
        VexaCompletedCaptureModule.registerAsync(bindings.vexaCompletion),
      );
    return {
      module: Phase7RuntimeModule,
      imports,
      exports: [
        TranscriptWorkerModule,
        ProtectedTranscriptExportModule,
        NotificationDeliveryQueueModule,
        ...(bindings.outbox ? [OutboxDispatchModule] : []),
        ...(bindings.initialAnalysis ? [InitialAnalysisModule] : []),
        ...(bindings.analysisExecution ? [AnalysisExecutionModule] : []),
        ...(bindings.externalExecution ? [ExternalExecutionModule] : []),
        ...(bindings.vexaCompletion ? [VexaCompletedCaptureModule] : []),
      ],
    };
  }
}
