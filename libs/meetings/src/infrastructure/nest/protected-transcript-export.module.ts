import {
  BullModule,
  getQueueToken,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Inject, Logger, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import {
  composeProtectedTranscriptExportRuntime,
  type ProtectedTranscriptExportRuntimeConfig,
} from '../export/protected-transcript-export-runtime';
import type { WorkerBindingFactory } from './worker-composition.module';
import { ProtectedExportRedrive } from './protected-export-redrive';

import {
  PROTECTED_TRANSCRIPT_EXPORT_JOB,
  PROTECTED_TRANSCRIPT_EXPORT_QUEUE,
  ProtectedTranscriptExportDispatcher,
} from '../export/protected-transcript-export-dispatcher';

import {
  ProtectedTranscriptExportPump,
  type ProtectedExportPumpConfig,
} from '../export/protected-transcript-export-pump';

export interface ProtectedTranscriptWorkerModuleConfig extends ProtectedTranscriptExportRuntimeConfig {
  readonly dispatch?: ProtectedExportPumpConfig;
}

export { PROTECTED_TRANSCRIPT_EXPORT_JOB, PROTECTED_TRANSCRIPT_EXPORT_QUEUE };
export const PROTECTED_TRANSCRIPT_EXPORT_RUNTIME = Symbol(
  'meetwise.protected-transcript-export.runtime',
);

type Runtime = ReturnType<typeof composeProtectedTranscriptExportRuntime>;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

@Processor(PROTECTED_TRANSCRIPT_EXPORT_QUEUE)
export class ProtectedTranscriptExportProcessor extends WorkerHost {
  constructor(
    @Inject(PROTECTED_TRANSCRIPT_EXPORT_RUNTIME)
    private readonly runtime: Pick<Runtime, 'runTurn'>,
  ) {
    super();
  }

  async process(job: Job<unknown>): Promise<void> {
    const data = job.data;
    if (
      job.name !== PROTECTED_TRANSCRIPT_EXPORT_JOB ||
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      Object.keys(data).length !== 1
    )
      throw new UnrecoverableError('protected-export-job-refused');
    const exportId: unknown = Object.getOwnPropertyDescriptor(
      data,
      'exportId',
    )?.value;
    if (typeof exportId !== 'string' || !UUID.test(exportId))
      throw new UnrecoverableError('protected-export-job-refused');

    let verdict: Awaited<ReturnType<Runtime['runTurn']>>;
    try {
      verdict = await this.runtime.runTurn({ exportId });
    } catch {
      throw new Error('protected-export-runtime-unavailable');
    }
    switch (verdict) {
      case 'ACK':
        return;
      case 'DEFER':
        throw new Error('protected-export-deferred');
      case 'RECONCILIATION_REQUIRED':
        throw new UnrecoverableError(
          'protected-export-reconciliation-required',
        );
      case 'REFUSED':
        throw new UnrecoverableError('protected-export-job-refused');
      default:
        throw new UnrecoverableError('protected-export-verdict-invalid');
    }
  }
}

// Opt-in only: callers must supply approved purpose and expiry authorities,
// encrypted storage and an isolated or explicitly authorized BullMQ connection.
// No retry schedule or background dispatch is selected here.
@Module({})
export class ProtectedTranscriptExportModule {
  static registerAsync(
    options: WorkerBindingFactory<ProtectedTranscriptWorkerModuleConfig>,
  ): DynamicModule {
    const configToken = Symbol('meetwise.protected-transcript-export.config');
    return {
      module: ProtectedTranscriptExportModule,
      imports: [
        ...(options.imports ?? []),
        BullModule.registerQueue({ name: PROTECTED_TRANSCRIPT_EXPORT_QUEUE }),
      ],
      providers: [
        {
          provide: configToken,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: PROTECTED_TRANSCRIPT_EXPORT_RUNTIME,
          inject: [configToken],
          useFactory: composeProtectedTranscriptExportRuntime,
        },
        ProtectedTranscriptExportProcessor,
        {
          provide: ProtectedTranscriptExportDispatcher,
          inject: [
            configToken,
            getQueueToken(PROTECTED_TRANSCRIPT_EXPORT_QUEUE),
          ],
          useFactory: (
            config: ProtectedTranscriptExportRuntimeConfig,
            queue: Queue<unknown>,
          ) => new ProtectedTranscriptExportDispatcher(config.runner, queue),
        },
        {
          provide: ProtectedExportRedrive,
          inject: [
            configToken,
            getQueueToken(PROTECTED_TRANSCRIPT_EXPORT_QUEUE),
          ],
          useFactory: (
            config: ProtectedTranscriptExportRuntimeConfig,
            queue: Queue<unknown>,
          ) => new ProtectedExportRedrive(config.runner, queue),
        },
        {
          provide: ProtectedTranscriptExportPump,
          inject: [configToken, ProtectedTranscriptExportDispatcher],
          useFactory: (
            config: ProtectedTranscriptWorkerModuleConfig,
            dispatcher: ProtectedTranscriptExportDispatcher,
          ) => {
            if (!config.dispatch) return Object.freeze({});
            const logger = new Logger(ProtectedTranscriptExportPump.name);
            return new ProtectedTranscriptExportPump(
              dispatcher,
              config.dispatch,
              () => logger.error('Protected export dispatch unavailable'),
            );
          },
        },
      ],
      exports: [
        PROTECTED_TRANSCRIPT_EXPORT_RUNTIME,
        ProtectedTranscriptExportDispatcher,
        ProtectedExportRedrive,
      ],
    };
  }
}
