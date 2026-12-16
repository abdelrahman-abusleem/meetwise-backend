import {
  Logger,
  Module,
  type DynamicModule,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AnalysisRunSqlRunner } from '../analysis/postgres-analysis-run-lease.store';
import type { PostgresVexaCaptureRuntime } from '../capture/postgres-vexa-capture-runtime';
import type { WorkerBindingFactory } from './worker-composition.module';

export interface VexaCaptureConnectionBinding {
  readonly connectionId: string;
  readonly runtime: Pick<
    PostgresVexaCaptureRuntime,
    'start' | 'observe' | 'stop' | 'reconcileUnknown'
  >;
}

export interface VexaCaptureWorkerBindings {
  readonly runner: AnalysisRunSqlRunner;
  readonly defaultConnectionId: string;
  readonly connections: readonly VexaCaptureConnectionBinding[];
  readonly pageSize: number;
  readonly intervalMs: number;
}

export interface VexaCaptureTickResult {
  readonly started: number;
  readonly observedEnded: number;
  readonly stopped: number;
  readonly reconciled: number;
  readonly failed: number;
}

const INVALID = 'vexa-capture-worker-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error(INVALID);
  return value as T[];
}

/**
 * MW-032 / MW-043 Vexa Capture Lifecycle Worker.
 * Runs four bounded, idempotent, restart-safe database-backed passes:
 *   1. Auto-Join due SCHEDULED meetings with explicit GRANTED consent.
 *   2. Observe active BOUND sessions and transition COMPLETED -> ENDED.
 *   3. Execute durable vexa_capture_stop_commands via DELETE /bots/google_meet/:id.
 *   4. Reconcile aged UNKNOWN dispatches via GET /meetings without blind retries.
 */
export class VexaCaptureWorkerDispatcher
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(VexaCaptureWorkerDispatcher.name);
  private readonly connections = new Map<
    string,
    VexaCaptureConnectionBinding['runtime']
  >();
  private readonly runner: AnalysisRunSqlRunner;
  private readonly defaultConnectionId: string;
  private readonly pageSize: number;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<VexaCaptureTickResult> | undefined;
  private stopped = false;

  constructor(config: VexaCaptureWorkerBindings) {
    if (
      !config ||
      typeof config.runner?.$transaction !== 'function' ||
      typeof config.runner.$queryRaw !== 'function' ||
      typeof config.runner.$executeRaw !== 'function' ||
      !UUID.test(config.defaultConnectionId) ||
      !Number.isSafeInteger(config.pageSize) ||
      config.pageSize < 1 ||
      config.pageSize > 100 ||
      !Number.isSafeInteger(config.intervalMs) ||
      config.intervalMs < 1 ||
      config.intervalMs > 2147483647 ||
      !Array.isArray(config.connections) ||
      config.connections.length < 1 ||
      config.connections.length > 100
    )
      throw new Error(INVALID);

    const bindings: readonly VexaCaptureConnectionBinding[] =
      config.connections;
    for (const binding of bindings) {
      if (
        !binding ||
        !UUID.test(binding.connectionId) ||
        this.connections.has(binding.connectionId) ||
        typeof binding.runtime?.start !== 'function' ||
        typeof binding.runtime.observe !== 'function' ||
        typeof binding.runtime.stop !== 'function' ||
        typeof binding.runtime.reconcileUnknown !== 'function'
      )
        throw new Error(INVALID);
      this.connections.set(binding.connectionId, binding.runtime);
    }
    if (!this.connections.has(config.defaultConnectionId))
      throw new Error(INVALID);

    this.runner = config.runner;
    this.defaultConnectionId = config.defaultConnectionId;
    this.pageSize = config.pageSize;
    this.intervalMs = config.intervalMs;
  }

  onModuleInit(): void {
    if (this.timer || this.stopped) return;
    const tick = () => {
      if (this.stopped || this.inFlight) return;
      void this.runOnce()
        .then((res) => {
          if (res.failed > 0)
            this.logger.warn(
              'Vexa capture lifecycle tick had recoverable failures',
            );
        })
        .catch(() =>
          this.logger.error('Vexa capture lifecycle tick unavailable'),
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

  runOnce(): Promise<VexaCaptureTickResult> {
    if (this.stopped) return Promise.reject(new Error(INVALID));
    if (!this.inFlight) {
      this.inFlight = this.executeTick().finally(() => {
        this.inFlight = undefined;
      });
    }
    return this.inFlight;
  }

  private async executeTick(): Promise<VexaCaptureTickResult> {
    let started = 0;
    let observedEnded = 0;
    let stopped = 0;
    let reconciled = 0;
    let failed = 0;

    // 1. Process durable stop commands FIRST so cancelled meetings stop promptly.
    const stopRes = await this.processStopCommands();
    stopped += stopRes.stopped;
    failed += stopRes.failed;

    // 2. Auto-Join due SCHEDULED meetings with explicit GRANTED consent.
    const joinRes = await this.dispatchDueMeetings();
    started += joinRes.started;
    failed += joinRes.failed;

    // 3. Transition IN_PROGRESS meetings with verified completion attestations
    //    to ENDED so VexaCompletedCaptureDispatcher can import the final transcript,
    //    and observe remaining active BOUND sessions.
    const attestedEnded = await this.runner.$executeRaw`
      UPDATE meetings m
      SET lifecycle = 'ENDED', version = m.version + 1
      WHERE m.lifecycle = 'IN_PROGRESS'
        AND EXISTS (
          SELECT 1
          FROM vexa_capture_dispatches d
          JOIN vexa_completion_attestations c
            ON c.bot_session_id = d.bot_session_id
            AND c.meeting_id = d.meeting_id
            AND c.connection_id = d.connection_id
            AND c.provider_meeting_id = d.provider_meeting_id
          WHERE d.meeting_id = m.id
            AND d.schedule_version = m.schedule_version
            AND d.state = 'BOUND'
            AND NOT EXISTS (
              SELECT 1 FROM vexa_capture_stop_commands sc
              WHERE sc.bot_session_id = d.bot_session_id
            )
        )
    `;
    if (typeof attestedEnded === 'number' && attestedEnded > 0) {
      observedEnded += attestedEnded;
    }
    const obsRes = await this.observeActiveSessions();
    observedEnded += obsRes.ended;
    failed += obsRes.failed;

    // 4. Reconcile aged UNKNOWN dispatches safely without blind retries.
    const recRes = await this.reconcileUnknownDispatches();
    reconciled += recRes.reconciled;
    failed += recRes.failed;

    return Object.freeze({
      started,
      observedEnded,
      stopped,
      reconciled,
      failed,
    });
  }

  private async dispatchDueMeetings(): Promise<{
    started: number;
    failed: number;
  }> {
    const due = asRows<{
      meetingId: string;
      scheduleVersion: number;
      joinUrl: string;
    }>(
      await this.runner.$queryRaw`
        SELECT m.id AS "meetingId", m.schedule_version AS "scheduleVersion",
          m.join_url AS "joinUrl"
        FROM meetings m
        JOIN meeting_capture_consents c
          ON c.meeting_id = m.id
          AND c.schedule_version = m.schedule_version
          AND c.status = 'GRANTED'
        LEFT JOIN departments d ON d.id = m.department_id
        WHERE m.lifecycle = 'SCHEDULED'
          AND m.scheduled_at IS NOT NULL
          AND m.scheduled_at <= clock_timestamp()
          AND m.join_url ~ '^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$'
          AND (m.department_id IS NULL OR d.status = 'ACTIVE')
          AND NOT EXISTS (
            SELECT 1 FROM vexa_capture_dispatches vd
            WHERE vd.meeting_id = m.id
              AND vd.schedule_version = m.schedule_version
          )
        ORDER BY m.scheduled_at, m.id
        LIMIT ${this.pageSize}
      `,
    );

    const runtime = this.connections.get(this.defaultConnectionId);
    if (!runtime) return { started: 0, failed: 0 };

    let started = 0;
    let failed = 0;
    for (const row of due) {
      if (this.stopped) break;
      try {
        const botSessionId = await this.ensureBotSession(
          row.meetingId,
          row.scheduleVersion,
        );
        if (!botSessionId) continue;
        const result = await runtime.start({
          meetingId: row.meetingId,
          botSessionId,
          attempt: 1,
          joinUrl: row.joinUrl,
          idempotencyKey: `vexa-join:${row.meetingId}:${row.scheduleVersion}:${botSessionId}`,
        });
        if (result.kind === 'ACCEPTED') {
          started++;
          await this.runner.$executeRaw`
            UPDATE meetings
            SET lifecycle = 'IN_PROGRESS', version = version + 1
            WHERE id = ${row.meetingId}::uuid
              AND lifecycle = 'SCHEDULED'
              AND schedule_version = ${row.scheduleVersion}::integer
          `;
        }
      } catch {
        failed++;
      }
    }
    return { started, failed };
  }

  private async ensureBotSession(
    meetingId: string,
    scheduleVersion: number,
  ): Promise<string | null> {
    return this.runner.$transaction(async (tx) => {
      const existing = asRows<{ id: string }>(
        await tx.$queryRaw`
          SELECT id FROM bot_sessions
          WHERE meeting_id = ${meetingId}::uuid
            AND schedule_version = ${scheduleVersion}::integer
          ORDER BY id LIMIT 1
        `,
      )[0];
      if (existing) return existing.id;
      const meeting = asRows<{ lifecycle: string; scheduleVersion: number }>(
        await tx.$queryRaw`
          SELECT lifecycle, schedule_version AS "scheduleVersion"
          FROM meetings WHERE id = ${meetingId}::uuid FOR UPDATE
        `,
      )[0];
      if (
        !meeting ||
        meeting.lifecycle !== 'SCHEDULED' ||
        meeting.scheduleVersion !== scheduleVersion
      )
        return null;
      const sessionId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO bot_sessions(id, meeting_id, schedule_version)
        VALUES(${sessionId}::uuid, ${meetingId}::uuid, ${scheduleVersion}::integer)
      `;
      return sessionId;
    });
  }

  private async observeActiveSessions(): Promise<{
    ended: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];
    const active = asRows<{
      meetingId: string;
      botSessionId: string;
      connectionId: string;
      attempt: number;
      scheduleVersion: number;
      nativeMeetingId: string;
      providerMeetingId: string;
    }>(
      await this.runner.$queryRaw`
        SELECT d.meeting_id AS "meetingId", d.bot_session_id AS "botSessionId",
          d.connection_id AS "connectionId", d.attempt,
          d.schedule_version AS "scheduleVersion",
          d.native_meeting_id AS "nativeMeetingId",
          d.provider_meeting_id::text AS "providerMeetingId"
        FROM vexa_capture_dispatches d
        JOIN meetings m ON m.id = d.meeting_id
        WHERE d.state = 'BOUND'
          AND m.lifecycle IN ('SCHEDULED', 'IN_PROGRESS')
          AND d.schedule_version = m.schedule_version
          AND d.connection_id = ANY(${connectionIds}::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM vexa_capture_stop_commands sc
            WHERE sc.bot_session_id = d.bot_session_id
          )
        ORDER BY d.claimed_at, d.bot_session_id
        LIMIT ${this.pageSize}
      `,
    );

    let ended = 0;
    let failed = 0;
    for (const row of active) {
      if (this.stopped) break;
      const runtime = this.connections.get(row.connectionId);
      if (!runtime) continue;
      try {
        const obs = await runtime.observe({
          meetingId: row.meetingId,
          botSessionId: row.botSessionId,
          attempt: row.attempt,
          nativeMeetingId: row.nativeMeetingId,
          providerMeetingId: Number(row.providerMeetingId),
        });
        if (obs === 'ADMITTED') {
          await this.runner.$executeRaw`
            UPDATE meetings SET lifecycle = 'IN_PROGRESS', version = version + 1
            WHERE id = ${row.meetingId}::uuid
              AND lifecycle = 'SCHEDULED'
              AND schedule_version = ${row.scheduleVersion}::integer
          `;
        } else if (obs === 'COMPLETED') {
          const updated = await this.runner.$executeRaw`
            UPDATE meetings SET lifecycle = 'ENDED', version = version + 1
            WHERE id = ${row.meetingId}::uuid
              AND lifecycle = 'IN_PROGRESS'
              AND schedule_version = ${row.scheduleVersion}::integer
          `;
          if (updated === 1) ended++;
        }
      } catch {
        failed++;
      }
    }
    return { ended, failed };
  }

  private async processStopCommands(): Promise<{
    stopped: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];
    const pending = asRows<{
      id: string;
      botSessionId: string;
      meetingId: string;
      connectionId: string;
      nativeMeetingId: string;
    }>(
      await this.runner.$queryRaw`
        SELECT id, bot_session_id AS "botSessionId", meeting_id AS "meetingId",
          connection_id AS "connectionId", native_meeting_id AS "nativeMeetingId"
        FROM vexa_capture_stop_commands
        WHERE state IN ('REQUESTED', 'UNKNOWN')
          AND connection_id = ANY(${connectionIds}::uuid[])
        ORDER BY requested_at, id
        LIMIT ${this.pageSize}
      `,
    );

    let stopped = 0;
    let failed = 0;
    for (const cmd of pending) {
      if (this.stopped) break;
      const runtime = this.connections.get(cmd.connectionId);
      if (!runtime) continue;
      try {
        const result = await runtime.stop({
          nativeMeetingId: cmd.nativeMeetingId,
        });
        if (result.kind === 'STOPPED' || result.kind === 'ALREADY_ABSENT') {
          await this.runner.$executeRaw`
            UPDATE vexa_capture_stop_commands
            SET state = 'STOPPED',
              attempt_count = attempt_count + 1,
              last_error_code = NULL,
              settled_at = clock_timestamp()
            WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
          `;
          stopped++;
        } else if (result.kind === 'FAILED') {
          await this.runner.$executeRaw`
            UPDATE vexa_capture_stop_commands
            SET state = 'FAILED',
              attempt_count = attempt_count + 1,
              last_error_code = ${result.code},
              settled_at = clock_timestamp()
            WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
          `;
          failed++;
        } else {
          await this.runner.$executeRaw`
            UPDATE vexa_capture_stop_commands
            SET state = 'UNKNOWN',
              attempt_count = attempt_count + 1,
              last_error_code = 'PROVIDER_STOP_UNKNOWN'
            WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
          `;
          failed++;
        }
      } catch {
        failed++;
      }
    }
    return { stopped, failed };
  }

  private async reconcileUnknownDispatches(): Promise<{
    reconciled: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];
    const unknownRows = asRows<{
      botSessionId: string;
      meetingId: string;
      connectionId: string;
      nativeMeetingId: string;
      claimedAt: Date;
    }>(
      await this.runner.$queryRaw`
        SELECT d.bot_session_id AS "botSessionId", d.meeting_id AS "meetingId",
          d.connection_id AS "connectionId", d.native_meeting_id AS "nativeMeetingId",
          d.claimed_at AS "claimedAt"
        FROM vexa_capture_dispatches d
        WHERE d.state = 'UNKNOWN'
          AND d.connection_id = ANY(${connectionIds}::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM vexa_capture_reconciliations r
            WHERE r.bot_session_id = d.bot_session_id
          )
        ORDER BY d.claimed_at, d.bot_session_id
        LIMIT ${this.pageSize}
      `,
    );

    let reconciled = 0;
    let failed = 0;
    for (const row of unknownRows) {
      if (this.stopped) break;
      const runtime = this.connections.get(row.connectionId);
      if (!runtime) continue;
      try {
        const outcome = await runtime.reconcileUnknown({
          nativeMeetingId: row.nativeMeetingId,
          claimedAt: row.claimedAt,
        });
        if (outcome.kind === 'UNCERTAIN') continue;
        const recOutcome =
          outcome.kind === 'FOUND_BOUND'
            ? 'CONFIRMED_BOUND'
            : 'CONFIRMED_ABSENT';
        const providerId =
          outcome.kind === 'FOUND_BOUND' ? outcome.providerMeetingId : null;
        const note =
          outcome.kind === 'FOUND_BOUND'
            ? `Provider record confirmed (${outcome.observation})`
            : 'Provider confirmed no active/recent bot for native link';
        const inserted = await this.runner.$executeRaw`
          INSERT INTO vexa_capture_reconciliations(
            id, bot_session_id, meeting_id, connection_id, native_meeting_id,
            outcome, provider_meeting_id, reconciled_by, actor_id, note
          )
          VALUES(
            ${randomUUID()}::uuid, ${row.botSessionId}::uuid, ${row.meetingId}::uuid,
            ${row.connectionId}::uuid, ${row.nativeMeetingId},
            ${recOutcome}, ${providerId}::bigint, 'WORKER', NULL, ${note}
          )
          ON CONFLICT (bot_session_id) DO NOTHING
        `;
        if (inserted === 1) reconciled++;
      } catch {
        failed++;
      }
    }
    return { reconciled, failed };
  }
}

@Module({})
export class VexaCaptureWorkerModule {
  static registerAsync(
    options: WorkerBindingFactory<VexaCaptureWorkerBindings>,
  ): DynamicModule {
    const token = Symbol('meetwise.vexa-capture-worker.config');
    return {
      module: VexaCaptureWorkerModule,
      imports: options.imports ?? [],
      providers: [
        {
          provide: token,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        {
          provide: VexaCaptureWorkerDispatcher,
          inject: [token],
          useFactory: (config: VexaCaptureWorkerBindings) =>
            new VexaCaptureWorkerDispatcher(config),
        },
      ],
      exports: [VexaCaptureWorkerDispatcher],
    };
  }
}
