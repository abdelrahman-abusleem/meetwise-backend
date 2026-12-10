import {
  BullModule,
  getQueueToken,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import {
  NotificationDeliveryPolicy,
  type NotificationDeliveryTurnFact,
} from '../../domain/notification-delivery.policy';
import { NotificationDeliveryWorkerRuntime } from '../notification/notification-delivery-worker';
import { NotificationDispatchPump } from '../notification/notification-dispatch-pump';
import type { NotificationDispatchPumpConfig } from '../notification/notification-dispatch-pump';
import { queueJobId } from '../queue/queue-job-id';
import {
  NotificationDeliveryModule,
  type PostgresNotificationDeliveryBindings,
  type WorkerBindingFactory,
} from './worker-composition.module';

export const NOTIFICATION_DELIVERY_QUEUE = 'notification-delivery';
export const NOTIFICATION_DELIVERY_JOB = 'deliver.v1';

export type NotificationDeliveryQueueConfig = Omit<
  PostgresNotificationDeliveryBindings,
  'queue' | 'retryJobName'
> & {
  readonly dispatch?: NotificationDispatchPumpConfig;
};

@Processor(NOTIFICATION_DELIVERY_QUEUE)
export class NotificationDeliveryProcessor extends WorkerHost {
  private readonly policy = new NotificationDeliveryPolicy();

  constructor(private readonly runtime: NotificationDeliveryWorkerRuntime) {
    super();
  }

  async process(job: Job<unknown>): Promise<void> {
    const data = job.data;
    if (
      job.name !== NOTIFICATION_DELIVERY_JOB ||
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      Object.keys(data).length !== 5 ||
      !['kind', 'eventId', 'notificationId', 'channels', 'processedAt'].every(
        (key) => Object.hasOwn(data, key),
      ) ||
      !this.policy.authorizeTurn(data).ok
    )
      throw new UnrecoverableError('notification-delivery-job-refused');

    const turn = data as NotificationDeliveryTurnFact;
    if (
      !Number.isFinite(Date.parse(turn.processedAt)) ||
      job.id !== queueJobId(turn.eventId)
    )
      throw new UnrecoverableError('notification-delivery-job-refused');

    let result: Awaited<
      ReturnType<NotificationDeliveryWorkerRuntime['runTurn']>
    >;
    try {
      result = await this.runtime.runTurn(turn);
    } catch {
      // An interrupted delivery can have an unknown external effect. Keep
      // the failed job for reconciliation rather than silently retrying SMTP.
      throw new UnrecoverableError('notification-delivery-runtime-unavailable');
    }
    if (result.verdict !== 'ACK')
      throw new UnrecoverableError('notification-delivery-job-refused');
  }
}

// Opt-in only. The caller supplies an authorized SQL runner, transporter,
// sender identity and explicit retry policy (including null for no retries).
@Module({})
export class NotificationDeliveryQueueModule {
  static registerAsync(
    options: WorkerBindingFactory<NotificationDeliveryQueueConfig> & {
      // Explicit opt-in dispatch: durable notifications are only enqueued
      // when the deployment supplies pump cadence and channels.
      readonly dispatch?: NotificationDispatchPumpConfig;
      readonly notificationChannels?: readonly ('IN_APP' | 'SMTP')[];
    },
  ): DynamicModule {
    const queueModule = BullModule.registerQueue({
      name: NOTIFICATION_DELIVERY_QUEUE,
    });
    return {
      module: NotificationDeliveryQueueModule,
      imports: [
        queueModule,
        ...(options.imports ?? []),
        NotificationDeliveryModule.registerPostgresAsync({
          imports: [...(options.imports ?? []), queueModule],
          inject: [
            getQueueToken(NOTIFICATION_DELIVERY_QUEUE),
            ...(options.inject ?? []),
          ],
          useFactory: async (queue: Queue<unknown>, ...deps: unknown[]) => {
            const config = await options.useFactory(...deps);
            if (!config || typeof config !== 'object')
              throw new Error('notification-delivery-queue-config-required');
            // Dispatch cadence is not a delivery-core fact.
            const core = {
              runner: config.runner,
              transporter: config.transporter,
              fromAddress: config.fromAddress,
              retryPolicy: config.retryPolicy,
              ...(config.deliveryPolicy
                ? { deliveryPolicy: config.deliveryPolicy }
                : {}),
            };
            return {
              ...core,
              queue,
              retryJobName: NOTIFICATION_DELIVERY_JOB,
            };
          },
        }),
      ],
      providers: [
        NotificationDeliveryProcessor,
        ...(options.dispatch
          ? [
              {
                provide: NotificationDispatchPump,
                inject: [
                  getQueueToken(NOTIFICATION_DELIVERY_QUEUE),
                  ...(options.inject ?? []),
                ],
                useFactory: async (
                  queue: Queue<unknown>,
                  ...deps: unknown[]
                ) => {
                  const config = await options.useFactory(...deps);
                  if (!config?.dispatch)
                    throw new Error(
                      'notification-delivery-queue-config-required',
                    );
                  return new NotificationDispatchPump(
                    config.runner,
                    queue,
                    options.notificationChannels ?? ['IN_APP'],
                    NOTIFICATION_DELIVERY_JOB,
                    config.dispatch,
                    () => undefined,
                  );
                },
              },
            ]
          : []),
      ],
    };
  }
}
