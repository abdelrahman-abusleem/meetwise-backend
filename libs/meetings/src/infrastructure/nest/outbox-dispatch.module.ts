import { Logger, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { OutboxDispatchService } from '../../application/outbox-dispatch.service';
import { PostgresOutboxDispatchRepository } from '../outbox/postgres-outbox-dispatch.repository';
import type { OutboxRawSqlTransactionRunner } from '../outbox/postgres-outbox-dispatch.repository';
import { BullmqOutboxDispatcherPublisher } from '../outbox/bullmq-outbox-dispatch-publisher';
import type { OutboxQueueLike } from '../outbox/bullmq-outbox-dispatch-publisher';
import type { WorkerBindingFactory } from './worker-composition.module';
import {
  OutboxDispatchPump,
  type OutboxDispatchPumpConfig,
} from './outbox-dispatch-pump';

export interface OutboxDispatchBindings {
  readonly runner: OutboxRawSqlTransactionRunner;
  readonly queue: OutboxQueueLike;
  readonly jobName: string;
  readonly dispatch?: OutboxDispatchPumpConfig;
}

function compose(config: OutboxDispatchBindings): OutboxDispatchService {
  if (!config || typeof config !== 'object')
    throw new Error('outbox-composition-config-required');
  const repository = new PostgresOutboxDispatchRepository({
    runner: config.runner,
  });
  const publisher = new BullmqOutboxDispatcherPublisher({
    queue: config.queue,
    jobName: config.jobName,
  });
  return new OutboxDispatchService(repository, publisher);
}

@Module({})
export class OutboxDispatchModule {
  static registerAsync(
    options: WorkerBindingFactory<OutboxDispatchBindings>,
  ): DynamicModule {
    const configToken = Symbol('meetwise.outbox-dispatch.bindings');
    return {
      module: OutboxDispatchModule,
      imports: options.imports ?? [],
      providers: [
        {
          provide: configToken,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: OutboxDispatchService,
          inject: [configToken],
          useFactory: compose,
        },
        {
          provide: OutboxDispatchPump,
          inject: [configToken, OutboxDispatchService],
          useFactory: (
            config: OutboxDispatchBindings,
            service: OutboxDispatchService,
          ) => {
            if (config.dispatch === undefined) return Object.freeze({});
            const logger = new Logger(OutboxDispatchPump.name);
            return new OutboxDispatchPump(service, config.dispatch, () =>
              logger.error('Outbox dispatch unavailable'),
            );
          },
        },
      ],
      exports: [OutboxDispatchService],
    };
  }
}
