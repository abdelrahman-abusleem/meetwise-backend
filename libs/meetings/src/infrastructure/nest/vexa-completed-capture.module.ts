import {
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { AnalysisRunSqlRunner } from '../analysis/postgres-analysis-run-lease.store';
import type { VexaBoundSession } from '../capture/vexa-meeting-gateway';
import type { VexaCompletedCaptureImporter } from '../capture/vexa-completed-capture-importer';
import type { WorkerBindingFactory } from './worker-composition.module';

export interface VexaCompletedCaptureBindings {
  readonly runner: Pick<AnalysisRunSqlRunner, '$queryRaw'>;
  readonly connections: readonly Readonly<{
    connectionId: string;
    importer: Pick<VexaCompletedCaptureImporter, 'importCompleted'>;
  }>[];
  readonly pageSize: number;
  readonly intervalMs: number;
}
const INVALID = 'vexa-completed-dispatch-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
function bounded(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(INVALID);
  return value as Record<string, unknown>;
}

export interface VexaDispatchPageResult {
  readonly inspected: number;
  readonly imported: number;
  readonly unavailable: number;
  readonly failed: number;
}

// Database-backed final import discovery. Reads can safely repeat after
// restart or concurrent workers: the importer locks and commits once.
// No provider response, transcript text or credential goes in a queue/log.
export class VexaCompletedCaptureDispatcher
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(VexaCompletedCaptureDispatcher.name);
  private readonly connections = new Map<
    string,
    Pick<VexaCompletedCaptureImporter, 'importCompleted'>
  >();
  private readonly runner: VexaCompletedCaptureBindings['runner'];
  private readonly intervalMs: number;
  private readonly pageSize: number;
  private cursor: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<VexaDispatchPageResult> | undefined;
  private stopped = false;

  constructor(config: VexaCompletedCaptureBindings) {
    if (
      !config ||
      typeof config.runner?.$queryRaw !== 'function' ||
      !bounded(config.pageSize, 100) ||
      !bounded(config.intervalMs, 2147483647) ||
      !Array.isArray(config.connections) ||
      !config.connections.length ||
      config.connections.length > 1000
    )
      throw new Error(INVALID);
    const bindings: VexaCompletedCaptureBindings['connections'] =
      config.connections;
    for (const binding of bindings) {
      if (
        !binding ||
        !id(binding.connectionId) ||
        this.connections.has(binding.connectionId) ||
        typeof binding.importer?.importCompleted !== 'function'
      )
        throw new Error(INVALID);
      this.connections.set(binding.connectionId, binding.importer);
    }
    this.runner = config.runner;
    this.intervalMs = config.intervalMs;
    this.pageSize = config.pageSize;
  }

  onModuleInit(): void {
    if (this.timer || this.stopped) return;
    const tick = () => {
      if (this.stopped || this.inFlight) return;
      void this.runOnce()
        .then((result) => {
          if (result.failed > 0)
            this.logger.warn('Vexa final capture import unavailable');
        })
        .catch(() =>
          this.logger.error('Vexa completion discovery unavailable'),
        );
    };
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
    tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight?.catch(() => undefined);
  }

  runOnce(): Promise<VexaDispatchPageResult> {
    if (this.stopped) return Promise.reject(new Error(INVALID));
    if (!this.inFlight)
      this.inFlight = this.dispatchPage().finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private async dispatchPage(): Promise<VexaDispatchPageResult> {
    const connectionIds = [...this.connections.keys()];
    const rows = await this.runner.$queryRaw`
      SELECT d.bot_session_id AS "botSessionId",d.meeting_id AS "meetingId",
        d.connection_id AS "connectionId",d.attempt,d.native_meeting_id AS "nativeMeetingId",
        d.provider_meeting_id::text AS "providerMeetingId"
      FROM vexa_capture_dispatches d
      JOIN vexa_completion_attestations c ON c.bot_session_id=d.bot_session_id
        AND c.meeting_id=d.meeting_id AND c.connection_id=d.connection_id
        AND c.provider_meeting_id=d.provider_meeting_id
      JOIN meetings m ON m.id=d.meeting_id
      JOIN bot_sessions s ON s.id=d.bot_session_id AND s.meeting_id=m.id
      WHERE d.state='BOUND' AND m.lifecycle='ENDED'
        AND d.schedule_version=m.schedule_version AND s.schedule_version=m.schedule_version
        AND d.connection_id=ANY(${connectionIds}::uuid[])
        AND (${this.cursor === null} OR d.bot_session_id>${this.cursor ?? '00000000-0000-0000-0000-000000000000'}::uuid)
        AND NOT EXISTS(SELECT 1 FROM transcripts t WHERE t.meeting_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM transcript_inbox i WHERE i.meeting_id=m.id)
      ORDER BY d.bot_session_id LIMIT ${this.pageSize}
    `;
    if (!Array.isArray(rows) || rows.length > this.pageSize)
      throw new Error(INVALID);
    let imported = 0;
    let unavailable = 0;
    let failed = 0;
    let last: string | null = null;
    const records: readonly unknown[] = rows;
    for (const raw of records) {
      if (this.stopped) break;
      const row = record(raw);
      if (
        !id(row.meetingId) ||
        !id(row.botSessionId) ||
        !id(row.connectionId) ||
        typeof row.attempt !== 'number' ||
        !bounded(row.attempt, 2147483647) ||
        typeof row.nativeMeetingId !== 'string' ||
        !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(row.nativeMeetingId) ||
        typeof row.providerMeetingId !== 'string' ||
        !/^[1-9][0-9]{0,15}$/.test(row.providerMeetingId) ||
        !bounded(Number(row.providerMeetingId), Number.MAX_SAFE_INTEGER)
      )
        throw new Error(INVALID);
      const importer = this.connections.get(row.connectionId);
      if (!importer) throw new Error(INVALID);
      const session: VexaBoundSession = Object.freeze({
        meetingId: row.meetingId,
        botSessionId: row.botSessionId,
        attempt: row.attempt,
        nativeMeetingId: row.nativeMeetingId,
        providerMeetingId: Number(row.providerMeetingId),
      });
      last = session.botSessionId;
      try {
        const result = await importer.importCompleted(session);
        if (result.kind === 'IMPORTED' || result.kind === 'REPLAYED')
          imported++;
        else unavailable++;
      } catch {
        failed++;
      }
    }
    this.cursor = rows.length < this.pageSize ? null : last;
    return Object.freeze({
      inspected: imported + unavailable + failed,
      imported,
      unavailable,
      failed,
    });
  }
}

@Module({})
export class VexaCompletedCaptureModule {
  static registerAsync(
    options: WorkerBindingFactory<VexaCompletedCaptureBindings>,
  ): DynamicModule {
    const token = Symbol('meetwise.vexa-completed-capture.config');
    return {
      module: VexaCompletedCaptureModule,
      imports: options.imports ?? [],
      providers: [
        {
          provide: token,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        {
          provide: VexaCompletedCaptureDispatcher,
          inject: [token],
          useFactory: (config: VexaCompletedCaptureBindings) =>
            new VexaCompletedCaptureDispatcher(config),
        },
      ],
      exports: [VexaCompletedCaptureDispatcher],
    };
  }
}
