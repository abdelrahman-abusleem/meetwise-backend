import {
  NOTIFICATION_DELIVERY_EVENT_KIND,
  type NotificationDeliveryTurnFact,
} from '../../domain/notification-delivery.policy';
import { queueJobId } from '../queue/queue-job-id';

export interface NotificationDispatchPumpConfig {
  readonly pageSize: number;
  readonly intervalMs: number;
}

export interface NotificationDispatchQueueLike {
  add(
    name: string,
    payload: unknown,
    options?: Readonly<{ jobId?: string }>,
  ): Promise<unknown>;
}

type Read = {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<readonly unknown[]>;
};

const INVALID = 'notification-dispatch-pump-config-invalid';
const ROW_INVALID = 'notification-dispatch-row-invalid';
const EPOCH = '1970-01-01T00:00:00.000Z';
const FIRST = '00000000-0000-0000-0000-000000000000';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const positive = (value: number) =>
  Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(ROW_INVALID);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(ROW_INVALID);
  return value as Record<string, unknown>;
}

// The queue is only a wake-up mechanism: durable delivery facts live in
// PostgreSQL and the delivery worker revalidates every row. A notification is
// enqueued once per configured channel set; retries, replay deduplication and
// outcome recording stay inside the delivery worker. Channels are a fixed,
// validated set, so the skip predicate is built from literal SQL branches.
export class NotificationDispatchPump {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<number> | undefined;
  private stopped = false;
  private cursor: Readonly<{ createdAt: string; id: string }> = {
    createdAt: EPOCH,
    id: FIRST,
  };

  constructor(
    private readonly read: Read,
    private readonly queue: NotificationDispatchQueueLike,
    private readonly channels: readonly ('IN_APP' | 'SMTP')[],
    private readonly jobName: string,
    private readonly config: NotificationDispatchPumpConfig,
    private readonly onUnavailable: () => void,
  ) {
    if (
      !read ||
      typeof read.$queryRaw !== 'function' ||
      !queue ||
      typeof queue.add !== 'function' ||
      !Array.isArray(channels) ||
      channels.length < 1 ||
      channels.length > 2 ||
      channels.some((channel) => channel !== 'IN_APP' && channel !== 'SMTP') ||
      new Set(channels).size !== channels.length ||
      typeof jobName !== 'string' ||
      !jobName.trim() ||
      !config ||
      !positive(config.pageSize) ||
      config.pageSize > 1000 ||
      !positive(config.intervalMs) ||
      typeof onUnavailable !== 'function'
    )
      throw new Error(INVALID);
    this.channels = channels;
    this.jobName = jobName;
    this.config = config;
  }

  runOnce(): Promise<number> {
    if (this.stopped) return Promise.reject(new Error('pump-stopped'));
    if (this.inFlight) return this.inFlight;
    const work = Promise.resolve()
      .then(() => this.claim())
      .then((rows) => this.enqueue(rows))
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = work;
    return work;
  }

  private async claim(): Promise<readonly Readonly<{ id: string }>[]> {
    const rows = await this.claimPage();
    if (!Array.isArray(rows)) throw new Error(ROW_INVALID);
    const mapped = rows.map((row) => {
      const record = one([row]);
      if (!record) throw new Error(ROW_INVALID);
      const id = record.id;
      if (typeof id !== 'string' || !UUID.test(id))
        throw new Error(ROW_INVALID);
      return Object.freeze({ id });
    });
    if (mapped.length < this.config.pageSize) {
      this.cursor = { createdAt: EPOCH, id: FIRST };
    } else if (mapped.length > 0) {
      const last = mapped[mapped.length - 1];
      if (!last) throw new Error(ROW_INVALID);
      const anchor = one(
        await this.read
          .$queryRaw`SELECT created_at::text AS "createdAt" FROM notifications WHERE id=${last.id}::uuid`,
      );
      if (anchor && typeof anchor.createdAt === 'string') {
        this.cursor = { createdAt: anchor.createdAt, id: last.id };
      }
    }
    return mapped;
  }

  // Channels are a validated fixed set, so every skip predicate is a literal
  // SQL branch. An interpolated fragment can never become part of the
  // statement; only the cursor and page size are bound parameters.
  private claimPage(): Promise<readonly unknown[]> {
    const cursor = this.cursor;
    if (this.channels.length === 2) {
      return this.read.$queryRaw`
        SELECT n.id
        FROM notifications n
        WHERE NOT EXISTS (
          SELECT 1 FROM notification_deliveries d
          WHERE d.notification_id = n.id
            AND (d.channel = 'IN_APP' OR d.channel = 'SMTP')
        )
        AND (
          n.created_at > ${cursor.createdAt}::timestamptz
          OR (n.created_at = ${cursor.createdAt}::timestamptz AND n.id > ${cursor.id}::uuid)
        )
        ORDER BY n.created_at ASC, n.id ASC
        LIMIT ${this.config.pageSize}::integer`;
    }
    if (this.channels[0] === 'SMTP') {
      return this.read.$queryRaw`
        SELECT n.id
        FROM notifications n
        WHERE NOT EXISTS (
          SELECT 1 FROM notification_deliveries d
          WHERE d.notification_id = n.id
            AND d.channel = 'SMTP'
        )
        AND (
          n.created_at > ${cursor.createdAt}::timestamptz
          OR (n.created_at = ${cursor.createdAt}::timestamptz AND n.id > ${cursor.id}::uuid)
        )
        ORDER BY n.created_at ASC, n.id ASC
        LIMIT ${this.config.pageSize}::integer`;
    }
    return this.read.$queryRaw`
      SELECT n.id
      FROM notifications n
      WHERE NOT EXISTS (
        SELECT 1 FROM notification_deliveries d
        WHERE d.notification_id = n.id
          AND d.channel = 'IN_APP'
      )
      AND (
        n.created_at > ${cursor.createdAt}::timestamptz
        OR (n.created_at = ${cursor.createdAt}::timestamptz AND n.id > ${cursor.id}::uuid)
      )
      ORDER BY n.created_at ASC, n.id ASC
      LIMIT ${this.config.pageSize}::integer`;
  }

  private async enqueue(
    rows: readonly Readonly<{ id: string }>[],
  ): Promise<number> {
    let enqueued = 0;
    const processedAt = new Date().toISOString();
    for (const row of rows) {
      const eventId = 'notification:' + row.id;
      const payload: NotificationDeliveryTurnFact = {
        kind: NOTIFICATION_DELIVERY_EVENT_KIND,
        eventId,
        notificationId: row.id,
        channels: [...this.channels],
        processedAt,
      };
      await this.queue.add(this.jobName, payload, {
        jobId: queueJobId(eventId),
      });
      enqueued += 1;
    }
    return enqueued;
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
      void this.runOnce().catch(() => this.reportUnavailable());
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
      // Unenqueued notifications remain durable in PostgreSQL.
    }
  }
}
