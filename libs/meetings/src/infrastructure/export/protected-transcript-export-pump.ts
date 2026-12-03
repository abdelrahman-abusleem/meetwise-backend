import type {
  ProtectedExportDispatchCursor,
  ProtectedTranscriptExportDispatcher,
} from './protected-transcript-export-dispatcher';

export interface ProtectedExportPumpConfig {
  readonly pageSize: number;
  readonly intervalMs: number;
}

// Explicit opt-in lifecycle. No default cadence, no overlapping dispatch,
// no implicit requeue of a failed BullMQ job.
export class ProtectedTranscriptExportPump {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<number> | undefined;
  private stopped = false;
  private cursor: ProtectedExportDispatchCursor | null = null;
  private readonly pageSize: number;
  private readonly intervalMs: number;

  constructor(
    private readonly dispatcher: Pick<
      ProtectedTranscriptExportDispatcher,
      'dispatchPage'
    >,
    config: ProtectedExportPumpConfig,
    private readonly onUnavailable: () => void,
  ) {
    if (
      !dispatcher ||
      typeof dispatcher.dispatchPage !== 'function' ||
      !config ||
      !Number.isSafeInteger(config.pageSize) ||
      config.pageSize < 1 ||
      config.pageSize > 1000 ||
      !Number.isSafeInteger(config.intervalMs) ||
      config.intervalMs < 1 ||
      config.intervalMs > 2147483647 ||
      typeof onUnavailable !== 'function'
    )
      throw new Error('protected-export-pump-config-invalid');
    this.pageSize = config.pageSize;
    this.intervalMs = config.intervalMs;
  }

  runOnce(): Promise<number> {
    if (this.stopped)
      return Promise.reject(new Error('protected-export-pump-stopped'));
    if (this.inFlight) return this.inFlight;
    const work = Promise.resolve()
      .then(() => this.dispatcher.dispatchPage(this.pageSize, this.cursor))
      .then((result) => {
        this.cursor = result.next;
        return result.offered;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = work;
    return work;
  }

  onModuleInit(): void {
    if (this.stopped || this.timer) return;
    const tick = () => {
      if (this.stopped) return;
      void this.runOnce().catch(() => {
        try {
          this.onUnavailable();
        } catch {
          // The reporter cannot change durable work state.
        }
      });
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
      // Database work inventory remains available after an interrupted offer.
    }
  }
}
