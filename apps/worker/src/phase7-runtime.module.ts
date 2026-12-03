import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import {
  OutboxDispatchModule,
  type OutboxDispatchBindings,
} from '../../../libs/meetings/src/infrastructure/nest/outbox-dispatch.module';
import {
  NotificationDeliveryQueueModule,
  type NotificationDeliveryQueueConfig,
} from '../../../libs/meetings/src/infrastructure/nest/notification-delivery-queue.module';
import {
  ProtectedTranscriptExportModule,
  type ProtectedTranscriptWorkerModuleConfig,
} from '../../../libs/meetings/src/infrastructure/nest/protected-transcript-export.module';
import type { WorkerBindingFactory } from '../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import {
  TranscriptWorkerModule,
  type TranscriptWorkerConfig,
} from './transcript-worker.module';

export interface Phase7RuntimeBindings {
  readonly transcript: WorkerBindingFactory<TranscriptWorkerConfig>;
  readonly protectedExport: WorkerBindingFactory<ProtectedTranscriptWorkerModuleConfig>;
  readonly notification: WorkerBindingFactory<NotificationDeliveryQueueConfig>;
  readonly outbox: WorkerBindingFactory<OutboxDispatchBindings>;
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
        bindings.outbox,
      ].some((binding) => typeof binding?.useFactory !== 'function')
    )
      throw new Error('Phase 7 runtime bindings required');
    const imports = [
      TranscriptWorkerModule.registerAsync(bindings.transcript),
      ProtectedTranscriptExportModule.registerAsync(bindings.protectedExport),
      NotificationDeliveryQueueModule.registerAsync(bindings.notification),
      OutboxDispatchModule.registerAsync(bindings.outbox),
    ];
    return {
      module: Phase7RuntimeModule,
      imports,
      exports: [
        TranscriptWorkerModule,
        ProtectedTranscriptExportModule,
        NotificationDeliveryQueueModule,
        OutboxDispatchModule,
      ],
    };
  }
}
