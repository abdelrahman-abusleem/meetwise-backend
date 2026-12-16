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
  /** Minimum age in seconds before UNKNOWN dispatches are reconciled (default 60s). */
  readonly reconcileGraceSeconds?: number;
  /** Timeout in seconds before crash-stuck DISPATCHING rows promote to UNKNOWN (default 180s). */
  readonly dispatchingTimeoutSeconds?: number;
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

interface TimeIdCursor {
  readonly ts: Date;
  readonly id: string;
}

/**
 * MW-032 / MW-043 Vexa Capture Lifecycle Worker.
 * Runs four bounded, cursor-paginated, lock-safe, restart-safe database passes:
 *   1. Lease and execute durable vexa_capture_stop_commands via DELETE /bots/google_meet/:id.
 *   2. Auto-Join due SCHEDULED meetings with explicit GRANTED consent, rechecking
 *      consent/department/stop state under meetings FOR UPDATE post-HTTP.
 *   3. Transition attested/completed/failed BOUND sessions inside locked per-meeting
 *      transactions rechecking consent, department status, and stop commands.
 *   4. Promote crash-stuck DISPATCHING rows to UNKNOWN, reconcile aged UNKNOWN
 *      dispatches via GET /meetings, and enqueue stops for rogue CONFIRMED_BOUND bots.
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
  private readonly reconcileGraceSeconds: number;
  private readonly dispatchingTimeoutSeconds: number;
  private dueCursor: TimeIdCursor | null = null;
  private attestedCursor: TimeIdCursor | null = null;
  private observeCursor: TimeIdCursor | null = null;
  private reconcileCursor: TimeIdCursor | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<VexaCaptureTickResult> | undefined;
  private stopped = false;

  constructor(config: VexaCaptureWorkerBindings) {
    const reconcileGraceSeconds = config?.reconcileGraceSeconds ?? 60;
    const dispatchingTimeoutSeconds = config?.dispatchingTimeoutSeconds ?? 180;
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
      !Number.isSafeInteger(reconcileGraceSeconds) ||
      reconcileGraceSeconds < 0 ||
      reconcileGraceSeconds > 86_400 ||
      !Number.isSafeInteger(dispatchingTimeoutSeconds) ||
      dispatchingTimeoutSeconds < 1 ||
      dispatchingTimeoutSeconds > 86_400 ||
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
    this.reconcileGraceSeconds = reconcileGraceSeconds;
    this.dispatchingTimeoutSeconds = dispatchingTimeoutSeconds;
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

    // 1. Process durable stop commands FIRST so cancelled/revoked meetings stop promptly.
    const stopRes = await this.processStopCommands();
    stopped += stopRes.stopped;
    failed += stopRes.failed;

    // 2. Auto-Join due SCHEDULED meetings with explicit GRANTED consent.
    const joinRes = await this.dispatchDueMeetings();
    started += joinRes.started;
    failed += joinRes.failed;

    // 3. Transition verified attested sessions and observe active BOUND sessions
    //    inside per-meeting locked transactions.
    const attRes = await this.transitionAttestedSessions();
    observedEnded += attRes.ended;
    failed += attRes.failed;

    const obsRes = await this.observeActiveSessions();
    observedEnded += obsRes.ended;
    failed += obsRes.failed;

    // 4. Promote crash-stuck DISPATCHING rows and reconcile aged UNKNOWN dispatches.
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
    const cursor = this.dueCursor;
    const due = asRows<{
      meetingId: string;
      scheduleVersion: number;
      joinUrl: string;
      scheduledAt: Date;
    }>(
      cursor
        ? await this.runner.$queryRaw`
            SELECT m.id AS "meetingId", m.schedule_version AS "scheduleVersion",
              m.join_url AS "joinUrl", m.scheduled_at AS "scheduledAt"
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
              AND (m.scheduled_at > ${cursor.ts} OR (m.scheduled_at = ${cursor.ts} AND m.id > ${cursor.id}::uuid))
            ORDER BY m.scheduled_at, m.id
            LIMIT ${this.pageSize}
          `
        : await this.runner.$queryRaw`
            SELECT m.id AS "meetingId", m.schedule_version AS "scheduleVersion",
              m.join_url AS "joinUrl", m.scheduled_at AS "scheduledAt"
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

    const last = due.at(-1);
    this.dueCursor =
      due.length === this.pageSize && last
        ? { ts: last.scheduledAt, id: last.meetingId }
        : null;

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
          // P0-1: Re-lock meetings FOR UPDATE post-HTTP. If consent was revoked,
          // meeting cancelled, department disabled, or a stop command was enqueued
          // while POST /bots was in flight, immediately enqueue a stop command
          // instead of moving a revoked meeting to IN_PROGRESS!
          await this.reconcilePostStartState(
            row.meetingId,
            botSessionId,
            row.scheduleVersion,
            result.observation === 'ADMITTED',
          );
        }
      } catch {
        failed++;
      }
    }
    return { started, failed };
  }

  private async reconcilePostStartState(
    meetingId: string,
    botSessionId: string,
    scheduleVersion: number,
    admitted: boolean,
  ): Promise<void> {
    await this.runner.$transaction(async (tx) => {
      const state = await this.lockMeetingCaptureGuard(
        tx,
        meetingId,
        botSessionId,
        scheduleVersion,
      );
      if (!state.stillEligible) {
        await this.enqueueWorkerStopForDispatch(
          tx,
          botSessionId,
          meetingId,
          state.meetingAdminId,
          'Capture stopped immediately after start due to concurrent revocation, cancellation, or department disable',
        );
        return;
      }
      if (admitted && state.lifecycle === 'SCHEDULED') {
        await tx.$executeRaw`
          UPDATE meetings
          SET lifecycle = 'IN_PROGRESS', version = version + 1
          WHERE id = ${meetingId}::uuid
            AND lifecycle = 'SCHEDULED'
            AND schedule_version = ${scheduleVersion}::integer
        `;
      }
    });
  }

  /**
   * P1-4: Acquire meetings FOR UPDATE BEFORE checking/inserting bot_sessions
   * so concurrent workers never create duplicate bot_sessions for the same generation.
   */
  private async ensureBotSession(
    meetingId: string,
    scheduleVersion: number,
  ): Promise<string | null> {
    return this.runner.$transaction(async (tx) => {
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

      const existing = asRows<{ id: string }>(
        await tx.$queryRaw`
          SELECT id FROM bot_sessions
          WHERE meeting_id = ${meetingId}::uuid
            AND schedule_version = ${scheduleVersion}::integer
          ORDER BY id LIMIT 1
        `,
      )[0];
      if (existing) return existing.id;

      const sessionId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO bot_sessions(id, meeting_id, schedule_version)
        VALUES(${sessionId}::uuid, ${meetingId}::uuid, ${scheduleVersion}::integer)
      `;
      return sessionId;
    });
  }

  /**
   * P0-1 / P0-3 / P0-5: Scoped, cursor-paginated, per-meeting locked transition
   * for sessions with verified completion attestations. Allows SCHEDULED or
   * IN_PROGRESS -> ENDED so a fast-completing session never wedges in SCHEDULED.
   */
  private async transitionAttestedSessions(): Promise<{
    ended: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];
    const cursor = this.attestedCursor;
    const candidates = asRows<{
      meetingId: string;
      botSessionId: string;
      scheduleVersion: number;
      verifiedAt: Date;
    }>(
      cursor
        ? await this.runner.$queryRaw`
            SELECT d.meeting_id AS "meetingId", d.bot_session_id AS "botSessionId",
              d.schedule_version AS "scheduleVersion", c.verified_at AS "verifiedAt"
            FROM vexa_capture_dispatches d
            JOIN vexa_completion_attestations c
              ON c.bot_session_id = d.bot_session_id
              AND c.meeting_id = d.meeting_id
              AND c.connection_id = d.connection_id
              AND c.provider_meeting_id = d.provider_meeting_id
            JOIN meetings m ON m.id = d.meeting_id
            WHERE d.state = 'BOUND'
              AND d.connection_id = ANY(${connectionIds}::uuid[])
              AND m.lifecycle IN ('SCHEDULED', 'IN_PROGRESS')
              AND d.schedule_version = m.schedule_version
              AND NOT EXISTS (
                SELECT 1 FROM vexa_capture_stop_commands sc
                WHERE sc.bot_session_id = d.bot_session_id
              )
              AND (c.verified_at > ${cursor.ts} OR (c.verified_at = ${cursor.ts} AND d.bot_session_id > ${cursor.id}::uuid))
            ORDER BY c.verified_at, d.bot_session_id
            LIMIT ${this.pageSize}
          `
        : await this.runner.$queryRaw`
            SELECT d.meeting_id AS "meetingId", d.bot_session_id AS "botSessionId",
              d.schedule_version AS "scheduleVersion", c.verified_at AS "verifiedAt"
            FROM vexa_capture_dispatches d
            JOIN vexa_completion_attestations c
              ON c.bot_session_id = d.bot_session_id
              AND c.meeting_id = d.meeting_id
              AND c.connection_id = d.connection_id
              AND c.provider_meeting_id = d.provider_meeting_id
            JOIN meetings m ON m.id = d.meeting_id
            WHERE d.state = 'BOUND'
              AND d.connection_id = ANY(${connectionIds}::uuid[])
              AND m.lifecycle IN ('SCHEDULED', 'IN_PROGRESS')
              AND d.schedule_version = m.schedule_version
              AND NOT EXISTS (
                SELECT 1 FROM vexa_capture_stop_commands sc
                WHERE sc.bot_session_id = d.bot_session_id
              )
            ORDER BY c.verified_at, d.bot_session_id
            LIMIT ${this.pageSize}
          `,
    );

    const last = candidates.at(-1);
    this.attestedCursor =
      candidates.length === this.pageSize && last
        ? { ts: last.verifiedAt, id: last.botSessionId }
        : null;

    let ended = 0;
    let failed = 0;
    for (const row of candidates) {
      if (this.stopped) break;
      try {
        const transitioned = await this.transitionMeetingUnderLock(
          row.meetingId,
          row.botSessionId,
          row.scheduleVersion,
          'ENDED',
        );
        if (transitioned) ended++;
      } catch {
        failed++;
      }
    }
    return { ended, failed };
  }

  private async observeActiveSessions(): Promise<{
    ended: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];
    const cursor = this.observeCursor;
    const active = asRows<{
      meetingId: string;
      botSessionId: string;
      connectionId: string;
      attempt: number;
      scheduleVersion: number;
      nativeMeetingId: string;
      providerMeetingId: string;
      claimedAt: Date;
    }>(
      cursor
        ? await this.runner.$queryRaw`
            SELECT d.meeting_id AS "meetingId", d.bot_session_id AS "botSessionId",
              d.connection_id AS "connectionId", d.attempt,
              d.schedule_version AS "scheduleVersion",
              d.native_meeting_id AS "nativeMeetingId",
              d.provider_meeting_id::text AS "providerMeetingId",
              d.claimed_at AS "claimedAt"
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
              AND (d.claimed_at > ${cursor.ts} OR (d.claimed_at = ${cursor.ts} AND d.bot_session_id > ${cursor.id}::uuid))
            ORDER BY d.claimed_at, d.bot_session_id
            LIMIT ${this.pageSize}
          `
        : await this.runner.$queryRaw`
            SELECT d.meeting_id AS "meetingId", d.bot_session_id AS "botSessionId",
              d.connection_id AS "connectionId", d.attempt,
              d.schedule_version AS "scheduleVersion",
              d.native_meeting_id AS "nativeMeetingId",
              d.provider_meeting_id::text AS "providerMeetingId",
              d.claimed_at AS "claimedAt"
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

    const last = active.at(-1);
    this.observeCursor =
      active.length === this.pageSize && last
        ? { ts: last.claimedAt, id: last.botSessionId }
        : null;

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
          await this.transitionMeetingUnderLock(
            row.meetingId,
            row.botSessionId,
            row.scheduleVersion,
            'IN_PROGRESS',
          );
        } else if (obs === 'COMPLETED') {
          const moved = await this.transitionMeetingUnderLock(
            row.meetingId,
            row.botSessionId,
            row.scheduleVersion,
            'ENDED',
          );
          if (moved) ended++;
        } else if (obs === 'FAILED') {
          // P0-5: Handle provider-reported FAILED explicitly so a failed session
          // does not spin forever in IN_PROGRESS / starve later meetings.
          const moved = await this.handleProviderFailedObservation(
            row.meetingId,
            row.botSessionId,
            row.scheduleVersion,
          );
          if (moved) ended++;
        }
      } catch {
        failed++;
      }
    }
    return { ended, failed };
  }

  private async transitionMeetingUnderLock(
    meetingId: string,
    botSessionId: string,
    scheduleVersion: number,
    target: 'IN_PROGRESS' | 'ENDED',
  ): Promise<boolean> {
    return this.runner.$transaction(async (tx) => {
      const guard = await this.lockMeetingCaptureGuard(
        tx,
        meetingId,
        botSessionId,
        scheduleVersion,
      );
      if (!guard.stillEligible) return false;
      if (target === 'IN_PROGRESS') {
        if (guard.lifecycle !== 'SCHEDULED') return false;
        const updated = await tx.$executeRaw`
          UPDATE meetings SET lifecycle = 'IN_PROGRESS', version = version + 1
          WHERE id = ${meetingId}::uuid
            AND lifecycle = 'SCHEDULED'
            AND schedule_version = ${scheduleVersion}::integer
        `;
        return updated === 1;
      }
      if (guard.lifecycle !== 'SCHEDULED' && guard.lifecycle !== 'IN_PROGRESS')
        return false;
      const updated = await tx.$executeRaw`
        UPDATE meetings SET lifecycle = 'ENDED', version = version + 1
        WHERE id = ${meetingId}::uuid
          AND lifecycle IN ('SCHEDULED', 'IN_PROGRESS')
          AND schedule_version = ${scheduleVersion}::integer
      `;
      return updated === 1;
    });
  }

  private async handleProviderFailedObservation(
    meetingId: string,
    botSessionId: string,
    scheduleVersion: number,
  ): Promise<boolean> {
    return this.runner.$transaction(async (tx) => {
      const guard = await this.lockMeetingCaptureGuard(
        tx,
        meetingId,
        botSessionId,
        scheduleVersion,
      );
      if (
        !guard.stillEligible ||
        (guard.lifecycle !== 'SCHEDULED' && guard.lifecycle !== 'IN_PROGRESS')
      )
        return false;
      await tx.$executeRaw`
        UPDATE transcripts SET state = 'PARTIAL', is_partial = true
        WHERE meeting_id = ${meetingId}::uuid AND state = 'RECEIVING'
      `;
      const updated = await tx.$executeRaw`
        UPDATE meetings
        SET lifecycle = 'ENDED',
          version = version + 1,
          schedule_version = schedule_version + 1
        WHERE id = ${meetingId}::uuid
          AND lifecycle IN ('SCHEDULED', 'IN_PROGRESS')
          AND schedule_version = ${scheduleVersion}::integer
      `;
      return updated === 1;
    });
  }

  /**
   * P0-5: Atomic FOR UPDATE SKIP LOCKED lease claim + exponential backoff so
   * multiple worker replicas never send duplicate DELETE requests and transient
   * UNKNOWN stops never starve later stop commands.
   */
  private async processStopCommands(): Promise<{
    stopped: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];
    const claimed = await this.runner.$transaction(async (tx) => {
      const rows = asRows<{
        id: string;
        botSessionId: string;
        meetingId: string;
        connectionId: string;
        nativeMeetingId: string;
      }>(
        await tx.$queryRaw`
          SELECT id, bot_session_id AS "botSessionId", meeting_id AS "meetingId",
            connection_id AS "connectionId", native_meeting_id AS "nativeMeetingId"
          FROM vexa_capture_stop_commands
          WHERE state IN ('REQUESTED', 'UNKNOWN')
            AND connection_id = ANY(${connectionIds}::uuid[])
            AND (next_retry_at IS NULL OR next_retry_at <= clock_timestamp())
            AND (leased_until IS NULL OR leased_until <= clock_timestamp())
          ORDER BY requested_at, id
          LIMIT ${this.pageSize}
          FOR UPDATE SKIP LOCKED
        `,
      );
      for (const cmd of rows) {
        await tx.$executeRaw`
          UPDATE vexa_capture_stop_commands
          SET leased_until = clock_timestamp() + interval '150 seconds'
          WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
        `;
      }
      return rows;
    });

    let stopped = 0;
    let failed = 0;
    for (const cmd of claimed) {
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
              settled_at = clock_timestamp(),
              leased_until = NULL,
              next_retry_at = NULL
            WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
          `;
          stopped++;
        } else if (result.kind === 'FAILED') {
          await this.runner.$executeRaw`
            UPDATE vexa_capture_stop_commands
            SET state = 'FAILED',
              attempt_count = attempt_count + 1,
              last_error_code = ${result.code},
              settled_at = clock_timestamp(),
              leased_until = NULL,
              next_retry_at = NULL
            WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
          `;
          failed++;
        } else {
          await this.runner.$executeRaw`
            UPDATE vexa_capture_stop_commands
            SET state = 'UNKNOWN',
              attempt_count = attempt_count + 1,
              last_error_code = 'PROVIDER_STOP_UNKNOWN',
              leased_until = NULL,
              next_retry_at = clock_timestamp() + make_interval(secs => LEAST(300, 15 * (attempt_count + 1)))
            WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
          `;
          failed++;
        }
      } catch {
        await this.runner.$executeRaw`
          UPDATE vexa_capture_stop_commands
          SET leased_until = NULL,
            next_retry_at = clock_timestamp() + interval '15 seconds'
          WHERE id = ${cmd.id}::uuid AND state IN ('REQUESTED', 'UNKNOWN')
        `.catch(() => undefined);
        failed++;
      }
    }
    return { stopped, failed };
  }

  /**
   * P0-4 / P0-5:
   *  1. Promote crash-stuck DISPATCHING rows older than dispatchingTimeoutSeconds to UNKNOWN.
   *  2. Reconcile ONLY UNKNOWN rows older than reconcileGraceSeconds with keyset pagination.
   *  3. When CONFIRMED_BOUND is written for a meeting that is cancelled/ended or lacks
   *     active GRANTED consent, immediately enqueue a stop command for the rogue bot!
   */
  private async reconcileUnknownDispatches(): Promise<{
    reconciled: number;
    failed: number;
  }> {
    const connectionIds = [...this.connections.keys()];

    // Promote crash-stuck DISPATCHING rows so they enter bounded reconciliation.
    await this.runner.$executeRaw`
      UPDATE vexa_capture_dispatches
      SET state = 'UNKNOWN', settled_at = clock_timestamp()
      WHERE state = 'DISPATCHING'
        AND connection_id = ANY(${connectionIds}::uuid[])
        AND claimed_at <= clock_timestamp() - make_interval(secs => ${this.dispatchingTimeoutSeconds}::double precision)
    `;

    const cursor = this.reconcileCursor;
    const unknownRows = asRows<{
      botSessionId: string;
      meetingId: string;
      scheduleVersion: number;
      connectionId: string;
      nativeMeetingId: string;
      claimedAt: Date;
    }>(
      cursor
        ? await this.runner.$queryRaw`
            SELECT d.bot_session_id AS "botSessionId", d.meeting_id AS "meetingId",
              d.schedule_version AS "scheduleVersion",
              d.connection_id AS "connectionId", d.native_meeting_id AS "nativeMeetingId",
              d.claimed_at AS "claimedAt"
            FROM vexa_capture_dispatches d
            WHERE d.state = 'UNKNOWN'
              AND d.connection_id = ANY(${connectionIds}::uuid[])
              AND COALESCE(d.settled_at, d.claimed_at) <= clock_timestamp() - make_interval(secs => ${this.reconcileGraceSeconds}::double precision)
              AND NOT EXISTS (
                SELECT 1 FROM vexa_capture_reconciliations r
                WHERE r.bot_session_id = d.bot_session_id
              )
              AND (d.claimed_at > ${cursor.ts} OR (d.claimed_at = ${cursor.ts} AND d.bot_session_id > ${cursor.id}::uuid))
            ORDER BY d.claimed_at, d.bot_session_id
            LIMIT ${this.pageSize}
          `
        : await this.runner.$queryRaw`
            SELECT d.bot_session_id AS "botSessionId", d.meeting_id AS "meetingId",
              d.schedule_version AS "scheduleVersion",
              d.connection_id AS "connectionId", d.native_meeting_id AS "nativeMeetingId",
              d.claimed_at AS "claimedAt"
            FROM vexa_capture_dispatches d
            WHERE d.state = 'UNKNOWN'
              AND d.connection_id = ANY(${connectionIds}::uuid[])
              AND COALESCE(d.settled_at, d.claimed_at) <= clock_timestamp() - make_interval(secs => ${this.reconcileGraceSeconds}::double precision)
              AND NOT EXISTS (
                SELECT 1 FROM vexa_capture_reconciliations r
                WHERE r.bot_session_id = d.bot_session_id
              )
            ORDER BY d.claimed_at, d.bot_session_id
            LIMIT ${this.pageSize}
          `,
    );

    const last = unknownRows.at(-1);
    this.reconcileCursor =
      unknownRows.length === this.pageSize && last
        ? { ts: last.claimedAt, id: last.botSessionId }
        : null;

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

        const didInsert = await this.runner.$transaction(async (tx) => {
          // Canonical lock order (P2-4): lock meetings FOR UPDATE before
          // inserting vexa_capture_reconciliations (which takes FK share on dispatches).
          const guard = await this.lockMeetingCaptureGuard(
            tx,
            row.meetingId,
            row.botSessionId,
            row.scheduleVersion,
          );
          const inserted = await tx.$executeRaw`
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
          if (recOutcome === 'CONFIRMED_BOUND' && !guard.stillEligible) {
            await this.enqueueWorkerStopForDispatch(
              tx,
              row.botSessionId,
              row.meetingId,
              guard.meetingAdminId,
              'Reconciled live bot on cancelled/revoked meeting; enqueuing automatic stop',
            );
          }
          return inserted === 1;
        });
        if (didInsert) reconciled++;
      } catch {
        failed++;
      }
    }
    return { reconciled, failed };
  }

  private async lockMeetingCaptureGuard(
    tx: Pick<AnalysisRunSqlRunner, '$queryRaw'>,
    meetingId: string,
    botSessionId: string,
    scheduleVersion: number,
  ): Promise<
    Readonly<{
      stillEligible: boolean;
      lifecycle: string;
      meetingAdminId: string | null;
    }>
  > {
    const meeting = asRows<{
      lifecycle: string;
      scheduleVersion: number;
      departmentId: string | null;
      meetingAdminId: string;
    }>(
      await tx.$queryRaw`
        SELECT lifecycle, schedule_version AS "scheduleVersion",
          department_id AS "departmentId", meeting_admin_id AS "meetingAdminId"
        FROM meetings WHERE id = ${meetingId}::uuid FOR UPDATE
      `,
    )[0];
    if (!meeting) {
      return { stillEligible: false, lifecycle: '', meetingAdminId: null };
    }
    if (
      meeting.scheduleVersion !== scheduleVersion ||
      (meeting.lifecycle !== 'SCHEDULED' && meeting.lifecycle !== 'IN_PROGRESS')
    ) {
      return {
        stillEligible: false,
        lifecycle: meeting.lifecycle,
        meetingAdminId: meeting.meetingAdminId,
      };
    }
    if (meeting.departmentId !== null) {
      const dept = asRows<{ status: string }>(
        await tx.$queryRaw`
          SELECT status FROM departments
          WHERE id = ${meeting.departmentId}::uuid FOR SHARE
        `,
      )[0];
      if (!dept || dept.status !== 'ACTIVE') {
        return {
          stillEligible: false,
          lifecycle: meeting.lifecycle,
          meetingAdminId: meeting.meetingAdminId,
        };
      }
    }
    const consent = asRows<{ status: string }>(
      await tx.$queryRaw`
        SELECT status FROM meeting_capture_consents
        WHERE meeting_id = ${meetingId}::uuid
          AND schedule_version = ${scheduleVersion}::integer
        FOR SHARE
      `,
    )[0];
    if (!consent || consent.status !== 'GRANTED') {
      return {
        stillEligible: false,
        lifecycle: meeting.lifecycle,
        meetingAdminId: meeting.meetingAdminId,
      };
    }
    const stopCmd = asRows<{ id: string }>(
      await tx.$queryRaw`
        SELECT id FROM vexa_capture_stop_commands
        WHERE bot_session_id = ${botSessionId}::uuid
        FOR SHARE
      `,
    )[0];
    return {
      stillEligible: !stopCmd,
      lifecycle: meeting.lifecycle,
      meetingAdminId: meeting.meetingAdminId,
    };
  }

  private async enqueueWorkerStopForDispatch(
    tx: Pick<AnalysisRunSqlRunner, '$queryRaw' | '$executeRaw'>,
    botSessionId: string,
    meetingId: string,
    requestedById: string | null,
    reason: string,
  ): Promise<void> {
    if (!requestedById) return;
    const dispatch = asRows<{
      connectionId: string;
      nativeMeetingId: string;
      providerMeetingId: bigint | null;
    }>(
      await tx.$queryRaw`
        SELECT connection_id AS "connectionId",
          native_meeting_id AS "nativeMeetingId",
          provider_meeting_id AS "providerMeetingId"
        FROM vexa_capture_dispatches
        WHERE bot_session_id = ${botSessionId}::uuid
          AND meeting_id = ${meetingId}::uuid
        FOR SHARE
      `,
    )[0];
    if (!dispatch) return;
    await tx.$executeRaw`
      INSERT INTO vexa_capture_stop_commands(
        id, bot_session_id, meeting_id, connection_id, native_meeting_id,
        provider_meeting_id, requested_by_id, reason, state
      )
      VALUES(
        ${randomUUID()}::uuid, ${botSessionId}::uuid, ${meetingId}::uuid,
        ${dispatch.connectionId}::uuid, ${dispatch.nativeMeetingId},
        ${dispatch.providerMeetingId}::bigint, ${requestedById}::uuid,
        ${reason}, 'REQUESTED'
      )
      ON CONFLICT (bot_session_id) DO NOTHING
    `;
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
