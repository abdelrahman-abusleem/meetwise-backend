import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';
import type { PostgresInitialAnalysisStore } from './postgres-initial-analysis.store';

export interface InitialAnalysisPumpConfig {
  readonly pageSize: number;
  readonly intervalMs: number;
}

const CONSUMER = 'analysis-initial-request';
const INVALID = 'initial-analysis-pump-config-invalid';
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export interface InitialAnalysisTurn {
  readonly created: number;
  readonly replayed: number;
  readonly deferred: number;
  readonly failed: number;
}

// Reconcile committed readiness directly from PostgreSQL, including when
// Redis wake-ups have been lost. A refusal is not an acknowledgement.
// Scan by ID and cycle so an unavailable input cannot starve later inputs.
export class InitialAnalysisPump {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<InitialAnalysisTurn> | undefined;
  private stopped = false;
  private cursor: string | null = null;
  private readonly pageSize: number;
  private readonly intervalMs: number;

  constructor(
    private readonly read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    private readonly store: Pick<PostgresInitialAnalysisStore, 'consume'>,
    config: InitialAnalysisPumpConfig,
    private readonly onUnavailable: () => void,
  ) {
    if (
      !read ||
      typeof read.$queryRaw !== 'function' ||
      !store ||
      typeof store.consume !== 'function' ||
      !config ||
      !Number.isSafeInteger(config.pageSize) ||
      config.pageSize < 1 ||
      config.pageSize > 1000 ||
      !Number.isSafeInteger(config.intervalMs) ||
      config.intervalMs < 1 ||
      config.intervalMs > 2147483647 ||
      typeof onUnavailable !== 'function'
    )
      throw new Error(INVALID);
    this.pageSize = config.pageSize;
    this.intervalMs = config.intervalMs;
  }

  runOnce(): Promise<InitialAnalysisTurn> {
    if (this.stopped)
      return Promise.reject(new Error('initial-analysis-pump-stopped'));
    if (this.inFlight) return this.inFlight;
    const work = Promise.resolve()
      .then(() => this.runPage())
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = work;
    return work;
  }

  private async runPage(): Promise<InitialAnalysisTurn> {
    const rows = await this.read.$queryRaw`
      SELECT e.id FROM outbox_events e
      WHERE e.type='transcript.revision_ready.v1'
        AND e.aggregate_type='Meeting' AND e.event_version=1
        AND (${this.cursor}::uuid IS NULL OR e.id>${this.cursor}::uuid)
        AND NOT EXISTS (
          SELECT 1 FROM inbox_receipts ir
          WHERE ir.consumer=${CONSUMER} AND ir.event_id=e.id::text
        )
      ORDER BY e.id LIMIT ${this.pageSize}::integer
    `;
    const result = { created: 0, replayed: 0, deferred: 0, failed: 0 };
    let last: string | null = null;
    for (const value of rows) {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('initial-analysis-pump-row-invalid');
      const eventId = (value as Record<string, unknown>).id;
      if (!uuid(eventId)) throw new Error('initial-analysis-pump-row-invalid');
      last = eventId;
      try {
        const outcome = await this.store.consume(eventId);
        if (outcome.kind === 'CREATED') result.created++;
        else if (outcome.kind === 'REPLAYED') result.replayed++;
        else result.deferred++;
      } catch {
        result.failed++;
      }
    }
    this.cursor = rows.length === this.pageSize ? last : null;
    return Object.freeze(result);
  }

  private reportUnavailable(): void {
    try {
      this.onUnavailable();
    } catch {
      // Diagnostics cannot change durable admission state.
    }
  }

  onModuleInit(): void {
    if (this.stopped || this.timer) return;
    const tick = () => {
      if (this.stopped || this.inFlight) return;
      void this.runOnce()
        .then((result) => {
          if (result.failed) this.reportUnavailable();
        })
        .catch(() => this.reportUnavailable());
    };
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    try {
      await this.inFlight;
    } catch {
      // Durable readiness stays available after interruption.
    }
  }
}
