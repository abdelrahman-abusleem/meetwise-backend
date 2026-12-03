import type {
  OutboxDispatchService,
  OutboxDispatchTurnOutcome,
} from '../../application/outbox-dispatch.service';

export interface OutboxDispatchPumpConfig {
  readonly batchLimit: number;
  readonly leaseSeconds: number;
  readonly intervalMs: number;
}

const INVALID = 'outbox-pump-config-invalid';
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

// Explicit opt-in lifecycle. Publication stays outside SQL transactions.
// A failed or refused mark remains eligible only under the durable lease.
export class OutboxDispatchPump {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<OutboxDispatchTurnOutcome> | undefined;
  private stopped = false;
  private readonly config: OutboxDispatchPumpConfig;

  constructor(
    private readonly service: Pick<OutboxDispatchService, 'dispatchDueTurn'>,
    config: OutboxDispatchPumpConfig,
    private readonly onUnavailable: () => void,
  ) {
    if (
      !service ||
      typeof service.dispatchDueTurn !== 'function' ||
      !config ||
      !positive(config.batchLimit) ||
      config.batchLimit > 1000 ||
      !positive(config.leaseSeconds) ||
      config.leaseSeconds > 2147483647 ||
      !positive(config.intervalMs) ||
      config.intervalMs > 2147483647 ||
      typeof onUnavailable !== 'function'
    )
      throw new Error(INVALID);
    this.config = Object.freeze({ ...config });
  }

  runOnce(): Promise<OutboxDispatchTurnOutcome> {
    if (this.stopped)
      return Promise.reject(new Error('outbox-pump-stopped'));
    if (this.inFlight) return this.inFlight;
    const work = Promise.resolve()
      .then(() =>
        this.service.dispatchDueTurn({
          batchLimit: this.config.batchLimit,
          leaseSeconds: this.config.leaseSeconds,
          dispatchedAt: new Date().toISOString(),
        }),
      )
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = work;
    return work;
  }

  private reportUnavailable(): void {
    try {
      this.onUnavailable();
    } catch {
      // Reporting cannot modify durable work state.
    }
  }

  onModuleInit(): void {
    if (this.stopped || this.timer) return;
    const tick = () => {
      if (this.stopped) return;
      void this.runOnce()
        .then((result) => {
          if (
            result.kind === 'REFUSED' ||
            (result.kind === 'DISPATCH_TURN' &&
              (result.publishFailed > 0 || result.markRefused > 0))
          )
            this.reportUnavailable();
        })
        .catch(() => this.reportUnavailable());
    };
    this.timer = setInterval(tick, this.config.intervalMs);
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
      // Unmarked rows remain in the database for lease-based recovery.
    }
  }
}
