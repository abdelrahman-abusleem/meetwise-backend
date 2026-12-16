import {
  BullModule,
  getQueueToken,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import type { WorkerBindingFactory } from '../../../../meetings/src/infrastructure/nest/worker-composition.module';
import type { AnalysisRunSqlRunner } from '../../../../meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import {
  PostgresExternalExecutionStore,
  type ExecutionDispatchAdmission,
} from '../postgres-external-execution.store';
import {
  ExternalExecutionRuntime,
  type ExecutionProviderBindings,
} from '../external-execution-runtime';
import {
  EXTERNAL_EXECUTION_JOB,
  EXTERNAL_EXECUTION_QUEUE,
  EXTERNAL_EXECUTION_RETRY_JOB,
  UUID,
  jobId,
  retryJobId,
} from '../external-execution.constants';

export {
  EXTERNAL_EXECUTION_JOB,
  EXTERNAL_EXECUTION_QUEUE,
  EXTERNAL_EXECUTION_RETRY_JOB,
  retryJobId,
};

export interface ExternalExecutionWorkerBindings {
  readonly runner: AnalysisRunSqlRunner;
  readonly admission: ExecutionDispatchAdmission;
  readonly providers: ExecutionProviderBindings;
  readonly leaseSeconds: number;
  readonly maxAttempts: number;
  readonly dispatch?: Readonly<{
    pageSize: number;
    intervalMs: number;
    reconcileUnknown?: boolean;
  }>;
}

export class ExternalExecutionDispatcher {
  private cursor: string | null = null;
  private expiryCursor: string | null = null;
  private retryCursor: string | null = null;
  private reconcileCursor: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<number> | undefined;
  private stopped = false;

  constructor(
    private readonly runner: Pick<AnalysisRunSqlRunner, '$queryRaw'>,
    private readonly store: Pick<
      PostgresExternalExecutionStore,
      'markExpiredUnknown'
    >,
    private readonly queue: Pick<Queue<unknown>, 'add'>,
    private readonly config: NonNullable<
      ExternalExecutionWorkerBindings['dispatch']
    >,
    private readonly report: () => void,
    private readonly reconciliation?: Pick<
      ExternalExecutionRuntime,
      'reconcileUnknown'
    >,
    private readonly retryAttemptLimit: number = 2147483647,
  ) {
    if (
      typeof runner?.$queryRaw !== 'function' ||
      typeof store?.markExpiredUnknown !== 'function' ||
      typeof queue?.add !== 'function' ||
      !config ||
      !Number.isSafeInteger(config.pageSize) ||
      config.pageSize < 1 ||
      config.pageSize > 1000 ||
      !Number.isSafeInteger(config.intervalMs) ||
      config.intervalMs < 1 ||
      config.intervalMs > 2147483647 ||
      typeof report !== 'function' ||
      !Number.isSafeInteger(retryAttemptLimit) ||
      retryAttemptLimit < 1 ||
      (config.reconcileUnknown !== undefined &&
        typeof config.reconcileUnknown !== 'boolean') ||
      (config.reconcileUnknown === true &&
        typeof reconciliation?.reconcileUnknown !== 'function')
    )
      throw new Error('execution-dispatch-config-invalid');
  }

  runOnce(): Promise<number> {
    if (this.stopped)
      return Promise.reject(new Error('execution-dispatch-stopped'));
    if (!this.inFlight)
      this.inFlight = this.dispatch().finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private ids(rows: readonly unknown[]): string[] {
    if (!Array.isArray(rows) || rows.length > this.config.pageSize)
      throw new Error('execution-dispatch-row-invalid');
    return rows.map((value: unknown) => {
      const row = value as { id?: unknown } | null;
      if (!row || typeof row.id !== 'string' || !UUID.test(row.id))
        throw new Error('execution-dispatch-row-invalid');
      return row.id;
    });
  }

  private async dispatch(): Promise<number> {
    // Expiry is a database-only reconciliation operation, never a resend.
    const expired = this.ids(
      await this.runner.$queryRaw`
        SELECT id FROM executions WHERE status='DISPATCHING' AND leased_until<=clock_timestamp()
          AND (${this.expiryCursor}::uuid IS NULL OR id>${this.expiryCursor}::uuid)
        ORDER BY id LIMIT ${this.config.pageSize}::integer
      `,
    );
    for (const id of expired) await this.store.markExpiredUnknown(id);
    this.expiryCursor =
      expired.length === this.config.pageSize ? (expired.at(-1) ?? null) : null;
    const pending = this.ids(
      await this.runner.$queryRaw`
        SELECT e.id FROM executions e WHERE e.status='PENDING'
          AND (${this.cursor}::uuid IS NULL OR e.id>${this.cursor}::uuid)
          AND EXISTS(SELECT 1 FROM outbox_events o WHERE o.aggregate_id=e.id AND o.aggregate_type='Execution'
            AND o.type='execution.requested.v1' AND o.event_version=1 AND o.aggregate_version=0)
        ORDER BY e.id LIMIT ${this.config.pageSize}::integer
      `,
    );
    for (const id of pending)
      await this.queue.add(
        EXTERNAL_EXECUTION_JOB,
        { executionId: id },
        {
          jobId: jobId(id),
          attempts: 1,
          removeOnComplete: false,
          removeOnFail: false,
        },
      );
    this.cursor =
      pending.length === this.config.pageSize ? (pending.at(-1) ?? null) : null;
    const retried = await this.dispatchRetries();
    if (this.config.reconcileUnknown === true) await this.reconcilePage();
    return pending.length + retried;
  }

  private async dispatchRetries(): Promise<number> {
    const rows = await this.runner.$queryRaw`
      SELECT e.id,e.attempt_count AS "attemptCount"
      FROM executions e
      WHERE e.status='RETRYABLE_FAILED' AND e.attempt_count<${this.retryAttemptLimit}
        AND (${this.retryCursor}::uuid IS NULL OR e.id>${this.retryCursor}::uuid)
        AND EXISTS (SELECT 1 FROM dispatchable_execution_retries r WHERE r.execution_id=e.id)
      ORDER BY e.id LIMIT ${this.config.pageSize}::integer
    `;
    const ids = this.ids(rows);
    for (const row of rows) {
      if (typeof row !== 'object' || row === null)
        throw new Error('execution-retry-dispatch-row-invalid');
      const id = Object.getOwnPropertyDescriptor(row, 'id')?.value as unknown;
      const attemptCount = Object.getOwnPropertyDescriptor(row, 'attemptCount')
        ?.value as unknown;
      if (
        typeof id !== 'string' ||
        typeof attemptCount !== 'number' ||
        !Number.isSafeInteger(attemptCount) ||
        attemptCount < 1
      )
        throw new Error('execution-retry-dispatch-row-invalid');
      await this.queue.add(
        EXTERNAL_EXECUTION_RETRY_JOB,
        { executionId: id, expectedAttemptCount: attemptCount },
        {
          jobId: retryJobId(id, attemptCount),
          attempts: 1,
          removeOnComplete: false,
          // Pre-claim infrastructure failures can be dispatched again. A
          // claimed attempt changes the ordinal even if its worker crashes.
          removeOnFail: true,
        },
      );
    }
    this.retryCursor =
      ids.length === this.config.pageSize ? (ids.at(-1) ?? null) : null;
    return ids.length;
  }

  private async reconcilePage(): Promise<void> {
    const runtime = this.reconciliation;
    if (!runtime) throw new Error('execution-dispatch-config-invalid');
    const unknown = this.ids(
      await this.runner.$queryRaw`
        SELECT id FROM executions WHERE status='UNKNOWN'
          AND (${this.reconcileCursor}::uuid IS NULL OR id>${this.reconcileCursor}::uuid)
        ORDER BY id LIMIT ${this.config.pageSize}::integer
      `,
    );
    for (const id of unknown) {
      if (this.stopped) break;
      try {
        await runtime.reconcileUnknown(id);
      } catch {
        // An unavailable lookup never permits a CREATE or blocks later IDs.
        try {
          this.report();
        } catch {
          // Reporting is not part of reconciliation.
        }
      }
    }
    this.reconcileCursor =
      unknown.length === this.config.pageSize ? (unknown.at(-1) ?? null) : null;
  }

  onModuleInit(): void {
    if (this.stopped || this.timer) return;
    const tick = () => {
      if (this.stopped || this.inFlight) return;
      void this.runOnce().catch(() => {
        try {
          this.report();
        } catch {
          // Reporting does not affect work state.
        }
      });
    };
    this.timer = setInterval(tick, this.config.intervalMs);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight?.catch(() => undefined);
  }
}

@Processor(EXTERNAL_EXECUTION_QUEUE)
export class ExternalExecutionProcessor extends WorkerHost {
  constructor(private readonly runtime: ExternalExecutionRuntime) {
    super();
  }

  async process(job: Job<unknown>): Promise<void> {
    const data = job.data;
    if (job.name === EXTERNAL_EXECUTION_JOB) {
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        Object.keys(data).length !== 1
      )
        throw new UnrecoverableError('execution-job-refused');
      const id: unknown = Object.getOwnPropertyDescriptor(
        data,
        'executionId',
      )?.value;
      if (typeof id !== 'string' || !UUID.test(id) || job.id !== jobId(id))
        throw new UnrecoverableError('execution-job-refused');
      const verdict = await this.runtime.runTurn(id).catch(() => {
        throw new UnrecoverableError('execution-runtime-unavailable');
      });
      if (verdict !== 'ACK')
        throw new UnrecoverableError('execution-job-' + verdict.toLowerCase());
      return;
    }
    if (job.name === EXTERNAL_EXECUTION_RETRY_JOB) {
      // Operator retry: only a proven no-effect execution may re-enter through
      // this fenced branch, and only for the exact attempt ordinal it was
      // authorized for.
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        Object.keys(data).length !== 2 ||
        !Object.hasOwn(data, 'executionId') ||
        !Object.hasOwn(data, 'expectedAttemptCount')
      )
        throw new UnrecoverableError('execution-retry-job-refused');
      const id: unknown = Object.getOwnPropertyDescriptor(
        data,
        'executionId',
      )?.value;
      const attemptCount: unknown = Object.getOwnPropertyDescriptor(
        data,
        'expectedAttemptCount',
      )?.value;
      if (
        typeof id !== 'string' ||
        !UUID.test(id) ||
        typeof attemptCount !== 'number' ||
        !Number.isSafeInteger(attemptCount) ||
        attemptCount < 0 ||
        job.id !== retryJobId(id, attemptCount)
      )
        throw new UnrecoverableError('execution-retry-job-refused');
      const verdict = await this.runtime
        .retryProvenNoEffect(id, attemptCount)
        .catch(() => {
          throw new UnrecoverableError('execution-runtime-unavailable');
        });
      if (verdict !== 'ACK')
        throw new UnrecoverableError(
          'execution-retry-' + verdict.toLowerCase(),
        );
      return;
    }
    throw new UnrecoverableError('execution-job-refused');
  }
}

@Module({})
export class ExternalExecutionModule {
  static registerAsync(
    options: WorkerBindingFactory<ExternalExecutionWorkerBindings>,
  ): DynamicModule {
    const token = Symbol('meetwise.external-execution.bindings');
    return {
      module: ExternalExecutionModule,
      imports: [
        ...(options.imports ?? []),
        BullModule.registerQueue({ name: EXTERNAL_EXECUTION_QUEUE }),
      ],
      providers: [
        {
          provide: token,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: PostgresExternalExecutionStore,
          inject: [token],
          useFactory: (config: ExternalExecutionWorkerBindings) =>
            new PostgresExternalExecutionStore(
              config.runner,
              config.admission,
              {
                leaseSeconds: config.leaseSeconds,
                maxAttempts: config.maxAttempts,
              },
            ),
        },
        {
          provide: ExternalExecutionRuntime,
          inject: [token, PostgresExternalExecutionStore],
          useFactory: (
            config: ExternalExecutionWorkerBindings,
            store: PostgresExternalExecutionStore,
          ) => new ExternalExecutionRuntime(store, config.providers),
        },
        ExternalExecutionProcessor,
        {
          provide: ExternalExecutionDispatcher,
          inject: [
            token,
            PostgresExternalExecutionStore,
            getQueueToken(EXTERNAL_EXECUTION_QUEUE),
            ExternalExecutionRuntime,
          ],
          useFactory: (
            config: ExternalExecutionWorkerBindings,
            store: PostgresExternalExecutionStore,
            queue: Queue<unknown>,
            runtime: ExternalExecutionRuntime,
          ) => {
            if (!config.dispatch) return Object.freeze({});
            const logger = new Logger(ExternalExecutionDispatcher.name);
            return new ExternalExecutionDispatcher(
              config.runner,
              store,
              queue,
              config.dispatch,
              () => logger.error('External execution dispatch unavailable'),
              runtime,
              config.maxAttempts,
            );
          },
        },
      ],
      exports: [
        PostgresExternalExecutionStore,
        ExternalExecutionRuntime,
        ExternalExecutionDispatcher,
      ],
    };
  }
}
