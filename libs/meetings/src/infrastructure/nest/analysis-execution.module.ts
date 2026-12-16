import {
  BullModule,
  getQueueToken,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import {
  AnalysisExecutionRuntime,
  type AnalysisExecutionBindings,
  type AnalysisTurnVerdict,
} from '../analysis/analysis-execution-runtime';
import { PostgresAnalysisReconciliationStore } from '../analysis/postgres-analysis-reconciliation.store';
import type { AnalysisRunSqlClient } from '../analysis/postgres-analysis-run-lease.store';
import type { WorkerBindingFactory } from './worker-composition.module';

export const ANALYSIS_EXECUTION_QUEUE = 'analysis-execution';
export const ANALYSIS_EXECUTION_JOB = 'analyze.v1';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const jobId = (runId: string, version?: number) =>
  'analysis-run-' + runId + (version === undefined ? '' : '-v' + version);

export type AnalysisRedriveResult = 'OFFERED' | 'NOT_ELIGIBLE';

// Explicit recovery is limited to jobs which failed before a durable claim.
// SQL remains authoritative; a racing worker still has to acquire the lease.
export class AnalysisExecutionRedrive {
  constructor(
    private readonly read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    private readonly queue: Pick<Queue<unknown>, 'getJob'>,
  ) {
    if (
      !read ||
      typeof read.$queryRaw !== 'function' ||
      !queue ||
      typeof queue.getJob !== 'function'
    )
      throw new Error('analysis-redrive-config-invalid');
  }

  async redriveUnclaimed(runId: string): Promise<AnalysisRedriveResult> {
    if (!validId(runId)) throw new Error('analysis-redrive-invalid');
    const rows = await this.read.$queryRaw`
      SELECT r.id FROM analysis_runs r
      WHERE r.id=${runId}::uuid AND r.state='QUEUED'
        AND r.attempt_id IS NULL AND r.leased_until IS NULL
        AND r.version=0 AND r.repair_count=0
        AND EXISTS (
          SELECT 1 FROM outbox_events e
          WHERE e.aggregate_id=r.id AND e.aggregate_type='AnalysisRun'
            AND e.type='analysis.requested.v1' AND e.event_version=1
        )
    `;
    if (!rows.length) return 'NOT_ELIGIBLE';
    if (
      rows.length !== 1 ||
      !rows[0] ||
      typeof rows[0] !== 'object' ||
      Reflect.get(rows[0], 'id') !== runId
    )
      throw new Error('analysis-redrive-state-corrupt');
    try {
      const candidateIds = [jobId(runId), jobId(runId, 0)];
      let job: Awaited<ReturnType<Queue<unknown>['getJob']>> = undefined;
      for (const candidateId of candidateIds) {
        const found = await this.queue.getJob(candidateId);
        if (found && found.id === candidateId) {
          job = found;
          break;
        }
      }
      if (
        !job ||
        !candidateIds.includes(job.id ?? '') ||
        job.name !== ANALYSIS_EXECUTION_JOB ||
        !['analysis-runtime-unavailable', 'analysis-job-deferred'].includes(
          job.failedReason,
        ) ||
        !job.data ||
        typeof job.data !== 'object' ||
        Array.isArray(job.data) ||
        Object.keys(job.data).length !== 1 ||
        Object.getOwnPropertyDescriptor(job.data, 'runId')?.value !== runId ||
        (await job.getState()) !== 'failed'
      )
        return 'NOT_ELIGIBLE';
      await job.retry('failed');
      return 'OFFERED';
    } catch {
      throw new Error('analysis-redrive-unavailable');
    }
  }
}

interface AnalysisDispatchConfig {
  readonly versioned?: boolean;
  readonly pageSize: number;
  readonly intervalMs: number;
}

export interface AnalysisWorkerBindings extends AnalysisExecutionBindings {
  readonly dispatch?: AnalysisDispatchConfig;
}

// Durable SQL inventory, bounded keyset pages, no implicit retry of failed
// provider work. Redis is only a wake-up mechanism.
export class AnalysisExecutionDispatcher {
  private cursor: string | null = null;
  private inFlight: Promise<number> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(
    private readonly read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    private readonly queue: Pick<Queue<unknown>, 'add'>,
    private readonly config: AnalysisDispatchConfig,
    private readonly report: () => void,
  ) {
    if (
      !read ||
      typeof read.$queryRaw !== 'function' ||
      !queue ||
      typeof queue.add !== 'function' ||
      !config ||
      !Number.isSafeInteger(config.pageSize) ||
      config.pageSize < 1 ||
      config.pageSize > 1000 ||
      !Number.isSafeInteger(config.intervalMs) ||
      config.intervalMs < 1 ||
      config.intervalMs > 2147483647 ||
      typeof report !== 'function'
    )
      throw new Error('analysis-dispatch-config-invalid');
  }

  runOnce(): Promise<number> {
    if (this.stopped)
      return Promise.reject(new Error('analysis-dispatch-stopped'));
    if (!this.inFlight)
      this.inFlight = Promise.resolve()
        .then(() => this.dispatch())
        .finally(() => {
          this.inFlight = undefined;
        });
    return this.inFlight;
  }

  private async dispatch(): Promise<number> {
    const rows = this.config.versioned
      ? await this.read.$queryRaw`
      SELECT r.id,r.version FROM analysis_runs r
      WHERE ((r.state='QUEUED' AND r.attempt_id IS NULL) OR
        (r.state='RUNNING' AND r.leased_until<=clock_timestamp() AND EXISTS(SELECT 1 FROM analysis_chunk_plans p WHERE p.run_id=r.id)))
        AND (${this.cursor}::uuid IS NULL OR r.id>${this.cursor}::uuid)
        AND EXISTS(SELECT 1 FROM outbox_events e WHERE e.aggregate_id=r.id AND e.aggregate_type='AnalysisRun' AND e.type='analysis.requested.v1' AND e.event_version=1)
      ORDER BY r.id LIMIT ${this.config.pageSize}::integer
    `
      : await this.read.$queryRaw`
      SELECT r.id FROM analysis_runs r
      WHERE r.state='QUEUED' AND r.attempt_id IS NULL
        AND (${this.cursor}::uuid IS NULL OR r.id>${this.cursor}::uuid)
        AND EXISTS (
          SELECT 1 FROM outbox_events e
          WHERE e.aggregate_id=r.id AND e.aggregate_type='AnalysisRun'
            AND e.type='analysis.requested.v1' AND e.event_version=1
        )
      ORDER BY r.id LIMIT ${this.config.pageSize}::integer
    `;
    if (rows.length > this.config.pageSize)
      throw new Error('analysis-dispatch-row-invalid');
    const ids = rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row))
        throw new Error('analysis-dispatch-row-invalid');
      const id = (row as Record<string, unknown>).id;
      if (!validId(id)) throw new Error('analysis-dispatch-row-invalid');
      return id;
    });
    for (const [index, id] of ids.entries()) {
      const version = this.config.versioned
        ? (Reflect.get(rows[index] as object, 'version') as unknown)
        : undefined;
      if (
        this.config.versioned &&
        (typeof version !== 'number' ||
          !Number.isSafeInteger(version) ||
          version < 0)
      )
        throw new Error('analysis-dispatch-row-invalid');
      const queued = await this.queue.add(
        ANALYSIS_EXECUTION_JOB,
        { runId: id },
        {
          jobId: jobId(id, version as number | undefined),
          attempts: 1,
          removeOnComplete: false,
          removeOnFail: false,
        },
      );
      // A worker can fail before SQL claim. Re-offer only the exact failed
      // versioned wakeup; SQL still fences every provider reservation.
      if (
        this.config.versioned &&
        queued &&
        (await queued.getState()) === 'failed'
      ) {
        if (
          queued.name !== ANALYSIS_EXECUTION_JOB ||
          !queued.data ||
          typeof queued.data !== 'object' ||
          Array.isArray(queued.data) ||
          Object.keys(queued.data).length !== 1 ||
          Reflect.get(queued.data, 'runId') !== id
        )
          throw new Error('analysis-dispatch-row-invalid');
        await queued.retry('failed');
      }
    }
    this.cursor =
      ids.length === this.config.pageSize ? (ids.at(-1) ?? null) : null;
    return ids.length;
  }

  onModuleInit(): void {
    if (this.stopped || this.timer) return;
    const tick = () => {
      if (this.stopped || this.inFlight) return;
      void this.runOnce().catch(() => {
        try {
          this.report();
        } catch {
          // Reporting cannot mutate work state.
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

@Processor(ANALYSIS_EXECUTION_QUEUE)
export class AnalysisExecutionProcessor extends WorkerHost {
  constructor(private readonly runtime: AnalysisExecutionRuntime) {
    super();
  }

  async process(job: Job<unknown>): Promise<void> {
    const data = job.data;
    if (
      job.name !== ANALYSIS_EXECUTION_JOB ||
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      Object.keys(data).length !== 1
    )
      throw new UnrecoverableError('analysis-job-refused');
    const id: unknown = Object.getOwnPropertyDescriptor(data, 'runId')?.value;
    if (
      !validId(id) ||
      (job.id !== jobId(id) &&
        !new RegExp('^' + jobId(id) + '-v(0|[1-9][0-9]{0,9})$').test(
          job.id ?? '',
        ))
    )
      throw new UnrecoverableError('analysis-job-refused');
    let verdict: AnalysisTurnVerdict;
    try {
      verdict = await this.runtime.runTurn(id);
    } catch {
      throw new UnrecoverableError('analysis-runtime-unavailable');
    }
    if (verdict === 'ACK') return;
    if (verdict === 'DEFER') throw new Error('analysis-job-deferred');
    if (verdict === 'RECONCILIATION_REQUIRED')
      throw new UnrecoverableError('analysis-reconciliation-required');
    throw new UnrecoverableError('analysis-job-refused');
  }
}

@Module({})
export class AnalysisExecutionModule {
  static registerAsync(
    options: WorkerBindingFactory<AnalysisWorkerBindings>,
  ): DynamicModule {
    const token = Symbol('meetwise.analysis-execution.bindings');
    return {
      module: AnalysisExecutionModule,
      imports: [
        ...(options.imports ?? []),
        BullModule.registerQueue({ name: ANALYSIS_EXECUTION_QUEUE }),
      ],
      providers: [
        {
          provide: token,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: AnalysisExecutionRuntime,
          inject: [token],
          useFactory: (config: AnalysisWorkerBindings) =>
            new AnalysisExecutionRuntime(config),
        },
        AnalysisExecutionProcessor,
        {
          provide: AnalysisExecutionRedrive,
          inject: [token, getQueueToken(ANALYSIS_EXECUTION_QUEUE)],
          useFactory: (config: AnalysisWorkerBindings, queue: Queue<unknown>) =>
            new AnalysisExecutionRedrive(config.runner, queue),
        },
        {
          provide: PostgresAnalysisReconciliationStore,
          inject: [token],
          useFactory: (config: AnalysisWorkerBindings) =>
            new PostgresAnalysisReconciliationStore(config.runner),
        },
        {
          provide: AnalysisExecutionDispatcher,
          inject: [token, getQueueToken(ANALYSIS_EXECUTION_QUEUE)],
          useFactory: (
            config: AnalysisWorkerBindings,
            queue: Queue<unknown>,
          ) => {
            if (!config.dispatch) return Object.freeze({});
            const logger = new Logger(AnalysisExecutionDispatcher.name);
            return new AnalysisExecutionDispatcher(
              config.runner,
              queue,
              { ...config.dispatch, versioned: config.chunked !== undefined },
              () => logger.error('Analysis dispatch unavailable'),
            );
          },
        },
      ],
      exports: [
        AnalysisExecutionRuntime,
        AnalysisExecutionDispatcher,
        AnalysisExecutionRedrive,
        PostgresAnalysisReconciliationStore,
      ],
    };
  }
}
