import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { PrismaService } from '@meetwise/infrastructure/database';
import { QUEUE_NAMES } from '@meetwise/infrastructure/queue';
import type { WorkerBindingFactory } from '../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import type { TranscriptIngestBindings } from '../../../libs/meetings/src/infrastructure/transcript-ingest.module';
import { PostgresTranscriptConsumer } from '../../../libs/meetings/src/infrastructure/transcript-ingest.postgres';
import { TranscriptDispatcher } from './processors/transcript-dispatcher';
import { TranscriptProcessor } from './processors/transcript.processor';

export interface TranscriptWorkerConfig extends TranscriptIngestBindings {
  readonly database: TranscriptIngestBindings['database'] &
    Pick<PrismaService, '$queryRaw'>;
  readonly intervalMs: number;
}

@Module({})
export class TranscriptWorkerModule {
  static registerAsync(
    options: WorkerBindingFactory<TranscriptWorkerConfig>,
  ): DynamicModule {
    const token = Symbol('meetwise.transcript-worker.config');
    return {
      module: TranscriptWorkerModule,
      imports: [
        ...(options.imports ?? []),
        BullModule.registerQueue({ name: QUEUE_NAMES.TRANSCRIPT }),
      ],
      providers: [
        {
          provide: token,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: PostgresTranscriptConsumer,
          inject: [token],
          useFactory: (config: TranscriptWorkerConfig) => {
            if (
              !config ||
              typeof config.database?.$transaction !== 'function' ||
              typeof config.database.$queryRaw !== 'function' ||
              typeof config.encryption?.open !== 'function'
            )
              throw new Error('Transcript worker binding required');
            return new PostgresTranscriptConsumer(
              config.database,
              config.encryption,
            );
          },
        },
        {
          provide: TranscriptDispatcher,
          inject: [token, getQueueToken(QUEUE_NAMES.TRANSCRIPT)],
          useFactory: (config: TranscriptWorkerConfig, queue: Queue) => {
            if (config.intervalMs === undefined)
              throw new Error('Transcript dispatch interval required');
            return new TranscriptDispatcher(
              config.database,
              queue,
              config.intervalMs,
            );
          },
        },
        TranscriptProcessor,
      ],
      exports: [TranscriptDispatcher, PostgresTranscriptConsumer],
    };
  }
}
