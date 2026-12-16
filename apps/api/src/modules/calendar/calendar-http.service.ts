import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Prisma,
  SystemRole,
  type PrismaService,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import type { ActorAuthorityService } from '../auth/services/actor-authority.service';
import {
  GoogleCalendarOAuth,
  GoogleCalendarSecretCipher,
  type GoogleCalendarConfig,
} from '../../../../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth';
import { GoogleCalendarOccurrenceReader } from '../../../../../libs/meetings/src/infrastructure/calendar/google-calendar-occurrence-reader';
import {
  PostgresCalendarSyncRepository,
  type CalendarScheduledMeeting,
} from '../../../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';

const ROLES = [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER];
const FLOW_STATE = /^[a-zA-Z0-9_-]{43}$/;
const EVENT_ID = /^[a-zA-Z0-9_.\-@]{1,512}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function validEventId(value: unknown): value is string {
  return (
    typeof value === 'string' && EVENT_ID.test(value) && !value.includes('..')
  );
}

function stateHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class CalendarHttpService {
  private readonly oauth: GoogleCalendarOAuth;
  private readonly cipher: GoogleCalendarSecretCipher;
  private readonly repository: PostgresCalendarSyncRepository;
  private readonly reader: GoogleCalendarOccurrenceReader;

  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
    config: GoogleCalendarConfig,
    request: typeof fetch = fetch,
  ) {
    this.oauth = new GoogleCalendarOAuth(config, request);
    this.cipher = new GoogleCalendarSecretCipher(config.keyring);
    this.repository = new PostgresCalendarSyncRepository(db, this.cipher);
    this.reader = new GoogleCalendarOccurrenceReader(
      async (snapshot) =>
        this.oauth.accessToken(await this.repository.refreshToken(snapshot)),
      request,
    );
  }

  async list(actor: AuthenticatedUser) {
    const items = await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      return tx.$queryRaw<
        {
          id: string;
          provider: 'GOOGLE';
          status: 'CONNECTED' | 'DISCONNECTED';
          connectedById: string;
          lastSyncedAt: Date | null;
        }[]
      >`
        SELECT id, 'GOOGLE' AS provider,
          CASE WHEN refresh_token_ciphertext IS NULL THEN 'DISCONNECTED' ELSE 'CONNECTED' END AS status,
          owner_id AS "connectedById",last_synced_at AS "lastSyncedAt"
        FROM calendar_connections WHERE owner_id=${actor.id}::uuid
      `;
    });
    return { items };
  }

  async start(actor: AuthenticatedUser): Promise<string> {
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const hash = stateHash(state);
    const pkce = this.cipher.seal(verifier, 'pkce', hash);
    await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const active = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM calendar_connections WHERE owner_id=${actor.id}::uuid AND refresh_token_ciphertext IS NOT NULL
      `;
      if (active.length > 0)
        throw new ConflictException('Calendar already connected');
      await tx.$executeRaw`
        INSERT INTO calendar_oauth_states(state_hash, owner_id, session_id, pkce_ciphertext, expires_at)
        VALUES(${hash}, ${actor.id}::uuid, ${actor.familyId}::uuid, ${pkce}, now()+interval '10 minutes')
        ON CONFLICT(owner_id) DO UPDATE SET state_hash=EXCLUDED.state_hash,
          session_id=EXCLUDED.session_id, pkce_ciphertext=EXCLUDED.pkce_ciphertext,expires_at=EXCLUDED.expires_at,consumed_at=NULL
      `;
    });
    return this.oauth.authorizationUrl(state, verifier);
  }

  async callback(
    actor: AuthenticatedUser,
    state: unknown,
    code: unknown,
  ): Promise<void> {
    if (
      typeof state !== 'string' ||
      !FLOW_STATE.test(state) ||
      typeof code !== 'string' ||
      !/^[!-~]{1,2048}$/.test(code)
    )
      throw new BadRequestException('Invalid calendar authorization');
    const hash = stateHash(state);
    const pkce = await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const [claim] = await tx.$queryRaw<{ pkce: string }[]>`
        UPDATE calendar_oauth_states SET consumed_at=now()
        WHERE state_hash=${hash} AND owner_id=${actor.id}::uuid
          AND session_id=${actor.familyId}::uuid AND expires_at>now() AND consumed_at IS NULL
        RETURNING pkce_ciphertext AS pkce
      `;
      if (!claim)
        throw new BadRequestException('Invalid calendar authorization');
      return claim.pkce;
    });
    let refresh: string;
    try {
      refresh = await this.oauth.authorize(
        code,
        this.cipher.open(pkce, 'pkce', hash),
      );
    } catch {
      throw new ServiceUnavailableException(
        'Calendar authorization unavailable',
      );
    }
    await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const consumed = await tx.$executeRaw`
        DELETE FROM calendar_oauth_states WHERE state_hash=${hash}
          AND owner_id=${actor.id}::uuid AND session_id=${actor.familyId}::uuid
          AND consumed_at IS NOT NULL AND expires_at>now()
      `;
      if (!consumed)
        throw new BadRequestException('Invalid calendar authorization');
      const [existing] = await tx.$queryRaw<{ id: string; active: boolean }[]>`
        SELECT id, refresh_token_ciphertext IS NOT NULL AS active
        FROM calendar_connections WHERE owner_id=${actor.id}::uuid FOR UPDATE
      `;
      if (existing?.active)
        throw new ConflictException('Calendar already connected');
      const id = existing?.id ?? randomUUID();
      const ciphertext = this.cipher.seal(refresh, 'refresh', id);
      await tx.$executeRaw`
        INSERT INTO calendar_connections(id, owner_id, refresh_token_ciphertext)
        VALUES(${id}::uuid,${actor.id}::uuid,${ciphertext})
        ON CONFLICT(owner_id) DO UPDATE SET refresh_token_ciphertext=EXCLUDED.refresh_token_ciphertext,
          sync_token_ciphertext=NULL,next_sync_at=now(),last_synced_at=NULL,
          version=calendar_connections.version+1
      `;
    });
  }

  async disconnect(actor: AuthenticatedUser, id: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const [connection] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM calendar_connections WHERE id=${id}::uuid AND owner_id=${actor.id}::uuid FOR UPDATE
      `;
      if (!connection) throw new NotFoundException();
      await this.repository.unlinkConnection(tx, id);
      await tx.$executeRaw`
        UPDATE calendar_connections SET refresh_token_ciphertext=NULL,sync_token_ciphertext=NULL,version=version+1
        WHERE id=${id}::uuid AND refresh_token_ciphertext IS NOT NULL
      `;
      await tx.$executeRaw`DELETE FROM calendar_oauth_states WHERE owner_id=${actor.id}::uuid`;
    });
  }

  async queue(actor: AuthenticatedUser, id: string) {
    await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const updated = await tx.$executeRaw`
        UPDATE calendar_connections SET next_sync_at=now()
        WHERE id=${id}::uuid AND owner_id=${actor.id}::uuid AND refresh_token_ciphertext IS NOT NULL
      `;
      if (!updated) throw new NotFoundException();
    });
    return { queued: true };
  }

  async bind(actor: AuthenticatedUser, meetingId: string, body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid calendar binding');
    const { connectionId, eventId, ...extra } = Object.fromEntries(
      Object.entries(body),
    );
    if (
      Object.keys(extra).length ||
      typeof connectionId !== 'string' ||
      !UUID.test(connectionId) ||
      !validEventId(eventId)
    )
      throw new BadRequestException('Invalid calendar binding');
    const authorized = await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM calendar_connections c JOIN meetings m ON m.meeting_admin_id=c.owner_id
        WHERE c.id=${connectionId}::uuid AND m.id=${meetingId}::uuid AND c.owner_id=${actor.id}::uuid
          AND c.refresh_token_ciphertext IS NOT NULL AND m.lifecycle='SCHEDULED'
      `;
      return row ?? null;
    });
    if (!authorized) throw new NotFoundException();
    const snapshot = await this.repository.snapshot(connectionId);
    if (!snapshot) throw new NotFoundException();
    let event: Awaited<
      ReturnType<GoogleCalendarOccurrenceReader['fetchEvent']>
    >;
    let series: Awaited<
      ReturnType<GoogleCalendarOccurrenceReader['fetchSeries']>
    > = null;
    try {
      event = await this.reader.fetchEvent(snapshot, eventId);
      if (event && event.originalStartAtUtc !== null)
        series = await this.reader.fetchSeries(snapshot, event.eventId);
    } catch {
      throw new ServiceUnavailableException('Calendar event unavailable');
    }
    if (!event || (event.originalStartAtUtc !== null && !series))
      throw new NotFoundException();
    const { providerEventId, scheduledAtUtc, timeZone } = event;
    if (
      !providerEventId ||
      scheduledAtUtc === null ||
      timeZone === null ||
      providerEventId.length > 1024 ||
      event.eventId.length > 1024 ||
      event.revision.length > 1024
    )
      throw new ServiceUnavailableException('Calendar event unavailable');
    const originalStartAt =
      event.originalStartAtUtc === null
        ? null
        : new Date(event.originalStartAtUtc);
    try {
      await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, ROLES);
          const [connection] = await tx.$queryRaw<{ version: number }[]>`
          SELECT version FROM calendar_connections WHERE id=${connectionId}::uuid
            AND owner_id=${actor.id}::uuid AND refresh_token_ciphertext IS NOT NULL FOR UPDATE
        `;
          if (!connection) throw new NotFoundException();
          if (connection.version !== snapshot.version)
            throw new ConflictException('Calendar connection changed');
          const [meeting] = await tx.$queryRaw<CalendarScheduledMeeting[]>`
          SELECT id AS "meetingId",schedule_version AS "scheduleVersion",scheduled_at AS "scheduledAt",
            time_zone AS "timeZone",join_url AS "joinUrl",lifecycle,version
          FROM meetings WHERE id=${meetingId}::uuid AND meeting_admin_id=${actor.id}::uuid
            AND lifecycle='SCHEDULED' FOR UPDATE
        `;
          if (!meeting) throw new NotFoundException();
          const changed =
            meeting.scheduledAt?.toISOString() !== scheduledAtUtc ||
            meeting.timeZone !== timeZone;
          const unavailable = await this.repository.tryReschedule(
            tx,
            actor.id,
            meeting,
            {
              scheduledAtUtc,
              timeZone,
              sourceRevision: event.revision,
            },
          );
          if (unavailable !== null)
            throw new ConflictException(
              'Calendar event cannot be applied to the meeting schedule',
            );
          const boundScheduleVersion =
            meeting.scheduleVersion + (changed ? 1 : 0);

          if (series) {
            if (
              (snapshot.seriesIds?.length ?? 0) >= 16 &&
              !snapshot.seriesIds?.includes(series.eventId)
            )
              throw new ConflictException(
                'Calendar recurrence binding limit reached',
              );
            await this.repository.saveSeries(tx, connectionId, series);
          }
          await tx.$executeRaw`
          INSERT INTO calendar_bindings(meeting_id,connection_id,provider_event_id,event_id,original_start_at,
            source_revision,bound_schedule_version)
          VALUES(${meetingId}::uuid,${connectionId}::uuid,${providerEventId},${event.eventId},${originalStartAt},
            ${event.revision},${boundScheduleVersion})
          ON CONFLICT(meeting_id) DO UPDATE SET connection_id=EXCLUDED.connection_id,
            provider_event_id=EXCLUDED.provider_event_id,event_id=EXCLUDED.event_id,
            original_start_at=EXCLUDED.original_start_at, source_revision=EXCLUDED.source_revision,
            bound_schedule_version=EXCLUDED.bound_schedule_version
        `;
          await tx.$executeRaw`
          UPDATE calendar_connections SET sync_token_ciphertext=NULL,next_sync_at=now(),version=version+1
          WHERE id=${connectionId}::uuid
        `;
        },
        { isolationLevel: 'ReadCommitted' },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2010' &&
        error.meta?.code === '23505'
      )
        throw new ConflictException('Calendar occurrence already bound');
      throw error;
    }
    return { connectionId, eventId };
  }

  async unbind(actor: AuthenticatedUser, meetingId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const [meeting] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM meetings WHERE id=${meetingId}::uuid AND meeting_admin_id=${actor.id}::uuid FOR UPDATE
      `;
      if (!meeting) throw new NotFoundException();
      const removed = await tx.$queryRaw<{ connectionId: string }[]>`
        DELETE FROM calendar_bindings WHERE meeting_id=${meetingId}::uuid
        RETURNING connection_id AS "connectionId"
      `;
      for (const row of removed) {
        await tx.$executeRaw`
          DELETE FROM calendar_series s WHERE s.connection_id=${row.connectionId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM calendar_bindings b WHERE b.connection_id=s.connection_id
            AND b.event_id=s.provider_event_id AND b.original_start_at IS NOT NULL
          )
        `;
      }
    });
  }
}
