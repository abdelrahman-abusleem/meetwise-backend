import { createHash, randomUUID } from 'node:crypto';
import type { Prisma, PrismaService } from '@meetwise/infrastructure/database';
import type {
  CalendarBinding,
  CalendarOccurrenceChange,
  CalendarSyncRepository,
  CalendarSyncSnapshot,
  CalendarSeriesSnapshot,
} from '../../application/calendar/calendar-occurrence-sync';

interface CalendarTokenCipher {
  seal(value: string, purpose: 'cursor' | 'refresh', identity: string): string;
  open(value: string, purpose: 'cursor' | 'refresh', identity: string): string;
}

interface ConnectionRow {
  ownerId: string;
  version: number;
  refresh: string | null;
  cursor: string | null;
  seriesIds?: string[];
  boundProviderEventIds?: string[];
}

export interface CalendarScheduledMeeting {
  meetingId: string;
  scheduledAt: Date | null;
  timeZone: string | null;
  scheduleVersion: number;
  lifecycle: CalendarBinding['lifecycle'];
  version: number;
  joinUrl: string | null;
}

interface BoundMeeting extends CalendarScheduledMeeting {
  eventId: string;
  providerEventId: string;
  originalStartAt: Date | null;
  sourceRevision: string;
  sourceAuthorized: boolean;
  departmentActive: boolean;
  managerId: string;
}

export async function pruneOrphanCalendarSeries(
  tx: Prisma.TransactionClient,
  connectionId: string,
): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM calendar_series s WHERE s.connection_id=${connectionId}::uuid
    AND NOT EXISTS (
      SELECT 1 FROM calendar_bindings b WHERE b.connection_id=s.connection_id
      AND b.event_id=s.provider_event_id AND b.original_start_at IS NOT NULL
    )
  `;
}

export async function unlinkMeetingCalendarBinding(
  tx: Prisma.TransactionClient,
  meetingId: string,
): Promise<string[]> {
  const removed = await tx.$queryRaw<{ connectionId: string }[]>`
    DELETE FROM calendar_bindings WHERE meeting_id=${meetingId}::uuid
    RETURNING connection_id AS "connectionId"
  `;
  const connectionIds = removed.map((row) => row.connectionId);
  for (const connectionId of connectionIds) {
    await pruneOrphanCalendarSeries(tx, connectionId);
  }
  return connectionIds;
}

export class PostgresCalendarSyncRepository implements CalendarSyncRepository {
  constructor(
    private readonly db: PrismaService,
    private readonly cipher: CalendarTokenCipher,
  ) {}

  async snapshot(connectionId: string): Promise<CalendarSyncSnapshot | null> {
    const normalizedId = connectionId.toLowerCase();
    const [row] = await this.db.$queryRaw<ConnectionRow[]>`
      SELECT c.owner_id AS "ownerId", c.version, c.refresh_token_ciphertext AS refresh,
        c.sync_token_ciphertext AS cursor,
        ARRAY(SELECT DISTINCT b.event_id FROM calendar_bindings b WHERE b.connection_id=c.id
          AND b.original_start_at IS NOT NULL ORDER BY b.event_id) AS "seriesIds",
        ARRAY(SELECT b.provider_event_id FROM calendar_bindings b WHERE b.connection_id=c.id
          ORDER BY b.provider_event_id) AS "boundProviderEventIds"
      FROM calendar_connections c JOIN users u ON u.id=c.owner_id
      WHERE c.id=${normalizedId}::uuid AND u.is_active AND NOT u.must_change_password
        AND c.refresh_token_ciphertext IS NOT NULL
    `;
    if (!row) return null;
    return {
      connectionId: normalizedId,
      version: row.version,
      seriesIds: row.seriesIds ?? [],
      boundProviderEventIds: row.boundProviderEventIds ?? [],
      cursor:
        row.cursor === null
          ? null
          : this.cipher.open(row.cursor, 'cursor', normalizedId),
    };
  }

  async revokeIfCurrent(connectionId: string, version: number): Promise<void> {
    const normalizedId = connectionId.toLowerCase();
    await this.db.$transaction(
      async (tx) => {
        const [identity] = await tx.$queryRaw<{ ownerId: string }[]>`
          SELECT owner_id AS "ownerId" FROM calendar_connections WHERE id=${normalizedId}::uuid
        `;
        if (!identity) return;
        await tx.$queryRaw`
          SELECT id FROM users WHERE id=${identity.ownerId}::uuid FOR SHARE
        `;
        const [connection] = await tx.$queryRaw<{ version: number }[]>`
          SELECT version FROM calendar_connections
          WHERE id=${normalizedId}::uuid AND refresh_token_ciphertext IS NOT NULL FOR UPDATE
        `;
        if (!connection || connection.version !== version) return;
        await this.unlinkConnection(tx, normalizedId);
        await tx.$executeRaw`
          UPDATE calendar_connections
          SET refresh_token_ciphertext=NULL,sync_token_ciphertext=NULL,
            sync_leased_until=NULL,version=version+1
          WHERE id=${normalizedId}::uuid
        `;
      },
      { timeout: 15_000, isolationLevel: 'ReadCommitted' },
    );
  }

  async saveSeries(
    tx: Prisma.TransactionClient,
    connectionId: string,
    series: CalendarSeriesSnapshot,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO calendar_series(connection_id,provider_event_id,recurrence,time_zone)
      VALUES(${connectionId}::uuid,${series.eventId},${JSON.stringify(series.recurrence)}::jsonb,${series.timeZone})
      ON CONFLICT(connection_id,provider_event_id) DO UPDATE SET
        recurrence=EXCLUDED.recurrence,time_zone=EXCLUDED.time_zone
    `;
  }

  // Canonical lock and deletion order (P0-1):
  // users -> calendar_connections -> meetings ORDER BY m.id FOR UPDATE ->
  // DELETE calendar_bindings -> emit notices -> DELETE calendar_series.
  async unlinkConnection(
    tx: Prisma.TransactionClient,
    connectionId: string,
  ): Promise<void> {
    const lockedMeetings = await tx.$queryRaw<
      { id: string; meetingAdminId: string }[]
    >`
      SELECT m.id, m.meeting_admin_id AS "meetingAdminId"
      FROM meetings m
      JOIN calendar_bindings b ON b.meeting_id=m.id
      WHERE b.connection_id=${connectionId}::uuid
      ORDER BY m.id
      FOR UPDATE OF m
    `;
    const removed = await tx.$queryRaw<{ meetingId: string }[]>`
      DELETE FROM calendar_bindings WHERE connection_id=${connectionId}::uuid
      RETURNING meeting_id AS "meetingId"
    `;
    const adminByMeeting = new Map(
      lockedMeetings.map((row) => [row.id, row.meetingAdminId]),
    );
    for (const row of removed) {
      const adminId = adminByMeeting.get(row.meetingId);
      if (!adminId) continue;
      await tx.$executeRaw`
        INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at)
        VALUES(${randomUUID()},${adminId}::uuid,'calendar.binding_lost.v1',${row.meetingId},
          'Calendar disconnected; the schedule was kept','UNREAD',now())
      `;
    }
    await tx.$executeRaw`DELETE FROM calendar_series WHERE connection_id=${connectionId}::uuid`;
  }

  async refreshToken(snapshot: CalendarSyncSnapshot): Promise<string> {
    const normalizedId = snapshot.connectionId.toLowerCase();
    const [row] = await this.db.$queryRaw<{ refresh: string }[]>`
      SELECT c.refresh_token_ciphertext AS refresh
      FROM calendar_connections c JOIN users u ON u.id=c.owner_id
      WHERE c.id=${normalizedId}::uuid AND c.version=${snapshot.version}
        AND u.is_active AND NOT u.must_change_password
        AND c.refresh_token_ciphertext IS NOT NULL
    `;
    if (!row) throw new Error('calendar-authorization-unavailable');
    return this.cipher.open(row.refresh, 'refresh', normalizedId);
  }

  async commit(
    snapshot: CalendarSyncSnapshot,
    nextCursor: string,
    plan: (
      bindings: readonly CalendarBinding[],
    ) => readonly CalendarOccurrenceChange[],
    series: readonly CalendarSeriesSnapshot[] = [],
  ): Promise<'COMMITTED' | 'CONFLICT'> {
    const cursor = this.cipher.seal(
      nextCursor,
      'cursor',
      snapshot.connectionId,
    );
    return this.db.$transaction(
      async (tx) => {
        const [identity] = await tx.$queryRaw<{ ownerId: string }[]>`
        SELECT owner_id AS "ownerId" FROM calendar_connections WHERE id=${snapshot.connectionId}::uuid
      `;
        if (!identity) return 'CONFLICT';
        const [user] = await tx.$queryRaw<{ id: string; role: string }[]>`
        SELECT id, role::text AS role FROM users
        WHERE id=${identity.ownerId}::uuid AND is_active AND NOT must_change_password FOR SHARE
      `;
        if (!user) return 'CONFLICT';
        const [connection] = await tx.$queryRaw<ConnectionRow[]>`
        SELECT owner_id AS "ownerId", version, refresh_token_ciphertext AS refresh, sync_token_ciphertext AS cursor
        FROM calendar_connections WHERE id=${snapshot.connectionId}::uuid FOR UPDATE
      `;
        if (
          !connection ||
          connection.version !== snapshot.version ||
          connection.ownerId !== identity.ownerId ||
          connection.refresh === null
        )
          return 'CONFLICT';

        for (const entry of series)
          await this.saveSeries(tx, snapshot.connectionId, entry);

        // Unbind and transfer lock the meeting before removing its binding.
        // Resolve binding facts in a fresh snapshot after acquiring those locks.
        await tx.$queryRaw`
          SELECT m.id FROM meetings m JOIN calendar_bindings b ON b.meeting_id=m.id
          WHERE b.connection_id=${snapshot.connectionId}::uuid ORDER BY m.id FOR UPDATE OF m
        `;
        const meetings = await tx.$queryRaw<BoundMeeting[]>`
        SELECT b.meeting_id AS "meetingId", b.event_id AS "eventId", b.provider_event_id AS "providerEventId",
          b.original_start_at AS "originalStartAt", b.source_revision AS "sourceRevision",
          m.lifecycle, m.version, m.scheduled_at AS "scheduledAt", m.time_zone AS "timeZone",
          m.schedule_version AS "scheduleVersion", m.join_url AS "joinUrl",m.meeting_admin_id AS "managerId",
          COALESCE(d.status = 'ACTIVE', true) AS "departmentActive",
          (
            m.meeting_admin_id = ${identity.ownerId}::uuid
            AND m.schedule_version = b.bound_schedule_version
            AND (
              ${user.role} IN ('OWNER', 'MANAGER')
              OR m.department_id IS NULL
              OR EXISTS (
                SELECT 1 FROM department_memberships dm
                WHERE dm.department_id = m.department_id
                  AND dm.user_id = ${identity.ownerId}::uuid
                  AND dm.revoked_at IS NULL
                  AND (dm.role = 'ADMIN' OR dm.can_manage_meetings)
              )
            )
          ) AS "sourceAuthorized"
        FROM calendar_bindings b
        JOIN meetings m ON m.id=b.meeting_id
        LEFT JOIN departments d ON d.id=m.department_id
        WHERE b.connection_id=${snapshot.connectionId}::uuid
        ORDER BY m.id
      `;
        const byId = new Map(
          meetings.map((meeting) => [meeting.meetingId, meeting]),
        );
        const changes = plan(
          meetings.map((meeting) => ({
            ...meeting,
            lifecycle: meeting.departmentActive
              ? meeting.lifecycle
              : 'CANCELLED',
            scheduledAtUtc: meeting.scheduledAt?.toISOString() ?? null,
            originalStartAtUtc: meeting.originalStartAt?.toISOString() ?? null,
          })),
        );
        for (const change of changes) {
          const meeting = byId.get(change.meetingId);
          if (!meeting) throw new Error('calendar-plan-invalid');
          await this.applyChange(
            tx,
            snapshot.connectionId,
            identity.ownerId,
            meeting,
            change,
          );
        }
        await pruneOrphanCalendarSeries(tx, snapshot.connectionId);
        await tx.$executeRaw`
        UPDATE calendar_connections SET sync_token_ciphertext=${cursor},version=version+1,
          next_sync_at=now()+interval '5 minutes',sync_leased_until=NULL,last_synced_at=now()
        WHERE id=${snapshot.connectionId}::uuid
      `;
        return 'COMMITTED';
      },
      { timeout: 15_000, isolationLevel: 'ReadCommitted' },
    );
  }

  private async applyChange(
    tx: Prisma.TransactionClient,
    connectionId: string,
    ownerId: string,
    meeting: BoundMeeting,
    change: CalendarOccurrenceChange,
  ): Promise<void> {
    if (meeting.sourceRevision === change.sourceRevision) return;
    let reason: string | null = change.kind === 'NOTICE' ? change.reason : null;
    if (change.kind === 'RESCHEDULE') {
      if (
        !meeting.sourceAuthorized ||
        meeting.scheduleVersion !== change.expectedScheduleVersion
      )
        throw new Error('calendar-plan-invalid');
      reason = await this.tryReschedule(tx, ownerId, meeting, change);
      if (reason === null) meeting.scheduleVersion++;
    }
    if (reason !== null) {
      await tx.$executeRaw`
        INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at)
        VALUES(${randomUUID()},${meeting.managerId}::uuid,'calendar.schedule_notice.v1',${meeting.meetingId},
          'Calendar update requires review; the schedule was kept','UNREAD',now())
      `;
      await tx.$executeRaw`
        INSERT INTO calendar_sync_notices(id, meeting_id, connection_id, source_revision, reason)
        VALUES(${randomUUID()}::uuid,${meeting.meetingId}::uuid,${connectionId}::uuid,${change.sourceRevision},${reason})
      `;
    }
    await tx.$executeRaw`
      UPDATE calendar_bindings SET source_revision=${change.sourceRevision},
        bound_schedule_version=CASE WHEN ${meeting.sourceAuthorized} THEN ${meeting.scheduleVersion} ELSE bound_schedule_version END
      WHERE meeting_id=${meeting.meetingId}::uuid AND connection_id=${connectionId}::uuid
    `;
  }

  // The caller holds the meeting write lock and uses READ COMMITTED so a
  // just-committed capture dispatch is visible to the next SQL statement.
  async tryReschedule(
    tx: Prisma.TransactionClient,
    ownerId: string,
    meeting: CalendarScheduledMeeting,
    change: Pick<
      Extract<CalendarOccurrenceChange, { kind: 'RESCHEDULE' }>,
      'scheduledAtUtc' | 'timeZone' | 'sourceRevision'
    >,
  ): Promise<
    'CAPTURE_COORDINATION_REQUIRED' | 'MEETING_NOT_SCHEDULABLE' | null
  > {
    if (
      meeting.lifecycle !== 'SCHEDULED' ||
      meeting.joinUrl === null ||
      !Number.isFinite(Date.parse(change.scheduledAtUtc)) ||
      Date.parse(change.scheduledAtUtc) <= Date.now() ||
      meeting.version >= 2147483647 ||
      meeting.scheduleVersion >= 2147483647
    )
      return 'MEETING_NOT_SCHEDULABLE';
    if (
      meeting.scheduledAt?.toISOString() === change.scheduledAtUtc &&
      meeting.timeZone === change.timeZone
    )
      return null;
    const capture = await tx.$queryRaw<{ id: string }[]>`
        SELECT d.bot_session_id AS id
        FROM bot_sessions b JOIN vexa_capture_dispatches d
          ON d.bot_session_id=b.id AND d.meeting_id=b.meeting_id
        WHERE b.meeting_id=${meeting.meetingId}::uuid LIMIT 1 FOR SHARE OF d
      `;
    if (capture.length > 0) return 'CAPTURE_COORDINATION_REQUIRED';
    await this.reschedule(tx, ownerId, meeting, change);
    return null;
  }

  private async reschedule(
    tx: Prisma.TransactionClient,
    ownerId: string,
    meeting: CalendarScheduledMeeting,
    change: Pick<
      Extract<CalendarOccurrenceChange, { kind: 'RESCHEDULE' }>,
      'scheduledAtUtc' | 'timeZone' | 'sourceRevision'
    >,
  ): Promise<void> {
    const version = meeting.version + 1;
    const scheduleVersion = meeting.scheduleVersion + 1;
    const scheduledAt = new Date(change.scheduledAtUtc);
    const keyHash = createHash('sha256')
      .update(
        JSON.stringify([
          'calendar-schedule-v1',
          meeting.meetingId,
          scheduleVersion,
        ]),
      )
      .digest('hex');
    const payloadHash = createHash('sha256')
      .update(
        JSON.stringify([
          change.scheduledAtUtc,
          change.timeZone,
          change.sourceRevision,
        ]),
      )
      .digest('hex');
    await tx.$executeRaw`
      UPDATE meetings SET version=${version},schedule_version=${scheduleVersion},
        scheduled_at=${scheduledAt},time_zone=${change.timeZone}
      WHERE id=${meeting.meetingId}::uuid
    `;
    await tx.$executeRaw`
      INSERT INTO meeting_schedule_revisions(id,meeting_id,actor_id,command,version,schedule_version,scheduled_at,key_hash,payload_hash)
      VALUES(${randomUUID()}::uuid,${meeting.meetingId}::uuid,${ownerId}::uuid,'RESCHEDULE',${version},
        ${scheduleVersion},${scheduledAt},${keyHash},${payloadHash})
    `;
    await tx.$executeRaw`
      INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload)
      VALUES(${randomUUID()}::uuid,'meeting.rescheduled.v1',${meeting.meetingId}::uuid,${version},
        ${JSON.stringify({ meetingId: meeting.meetingId, scheduleVersion })}::jsonb)
    `;
  }
}
