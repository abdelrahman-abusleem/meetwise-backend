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
>;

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
    options: WorkerBindingFactory<NotificationDeliveryQueueConfig>,
  ): DynamicModule {
    const queueModule = BullModule.registerQueue({
      name: NOTIFICATION_DELIVERY_QUEUE,
    });
    return {
      module: NotificationDeliveryQueueModule,
      imports: [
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
            return {
              ...config,
              queue,
              retryJobName: NOTIFICATION_DELIVERY_JOB,
            };
          },
        }),
      ],
      providers: [NotificationDeliveryProcessor],
    };
  }
}
