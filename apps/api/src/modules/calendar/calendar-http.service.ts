import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  Prisma,
  SystemRole,
  type PrismaService,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import type { ActorAuthorityService } from '../auth/services/actor-authority.service';
import {
  GoogleCalendarGrantRevoked,
  GoogleCalendarOAuth,
  GoogleCalendarSecretCipher,
  type GoogleCalendarConfig,
} from '../../../../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth';
import { GoogleCalendarOccurrenceReader } from '../../../../../libs/meetings/src/infrastructure/calendar/google-calendar-occurrence-reader';
import {
  PostgresCalendarSyncRepository,
  pruneOrphanCalendarSeries,
  unlinkMeetingCalendarBinding,
  type CalendarScheduledMeeting,
} from '../../../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';

const ROLES = [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER];
const FLOW_STATE = /^[a-zA-Z0-9_-]{43}$/;
const EVENT_ID = /^[a-zA-Z0-9_.\-@]{1,512}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const IF_MATCH = /^"(0|[1-9]\d{0,9})"$/;
const TX_OPTIONS = {
  timeout: 10_000,
  maxWait: 5_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

function validEventId(value: unknown): value is string {
  return (
    typeof value === 'string' && EVENT_ID.test(value) && !value.includes('..')
  );
}

function parseOptionalIfMatch(ifMatch: unknown): number | null {
  if (ifMatch === undefined) return null;
  if (typeof ifMatch !== 'string' || !IF_MATCH.test(ifMatch))
    throw new BadRequestException('Malformed If-Match header');
  const parsed = Number(ifMatch.slice(1, -1));
  if (!Number.isSafeInteger(parsed) || parsed > 2147483647)
    throw new BadRequestException('Invalid If-Match version');
  return parsed;
}

function stateHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2002') return true;
  if (error.code !== 'P2010') return false;
  const meta = error.meta;
  if (meta?.code === '23505') return true;
  const adapter = meta?.driverAdapterError as
    Record<string, unknown> | undefined;
  const cause = adapter?.cause as Record<string, unknown> | undefined;
  return cause?.originalCode === '23505';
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
    try {
      const items = await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        return tx.$queryRaw<
          {
            id: string;
            provider: 'GOOGLE';
            status: 'CONNECTED' | 'DISCONNECTED';
            connectedById: string;
            version: number;
            lastSyncedAt: Date | null;
          }[]
        >`
          SELECT id, 'GOOGLE' AS provider,
            CASE WHEN refresh_token_ciphertext IS NULL THEN 'DISCONNECTED' ELSE 'CONNECTED' END AS status,
            owner_id AS "connectedById", version, last_synced_at AS "lastSyncedAt"
          FROM calendar_connections WHERE owner_id=${actor.id}::uuid
        `;
      }, TX_OPTIONS);
      return { items };
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  async start(actor: AuthenticatedUser): Promise<string> {
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const hash = stateHash(state);
    const pkce = this.cipher.seal(verifier, 'pkce', hash);
    try {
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
          ON CONFLICT(owner_id, session_id) DO UPDATE SET state_hash=EXCLUDED.state_hash,
            pkce_ciphertext=EXCLUDED.pkce_ciphertext,expires_at=EXCLUDED.expires_at,consumed_at=NULL
        `;
      }, TX_OPTIONS);
    } catch (error) {
      throw this.mapFailure(error);
    }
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
    let pkce: string;
    try {
      pkce = await this.db.$transaction(async (tx) => {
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
      }, TX_OPTIONS);
    } catch (error) {
      throw this.mapFailure(error);
    }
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
    try {
      await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        const consumed = await tx.$executeRaw`
          DELETE FROM calendar_oauth_states WHERE state_hash=${hash}
            AND owner_id=${actor.id}::uuid AND session_id=${actor.familyId}::uuid
            AND consumed_at IS NOT NULL AND expires_at>now()
        `;
        if (!consumed)
          throw new BadRequestException('Invalid calendar authorization');
        const [existing] = await tx.$queryRaw<
          { id: string; active: boolean }[]
        >`
          SELECT id, refresh_token_ciphertext IS NOT NULL AS active
          FROM calendar_connections WHERE owner_id=${actor.id}::uuid FOR UPDATE
        `;
        if (existing?.active)
          throw new ConflictException('Calendar already connected');
        const id = (existing?.id ?? randomUUID()).toLowerCase();
        const ciphertext = this.cipher.seal(refresh, 'refresh', id);
        await tx.$executeRaw`
          INSERT INTO calendar_connections(id, owner_id, refresh_token_ciphertext)
          VALUES(${id}::uuid,${actor.id}::uuid,${ciphertext})
          ON CONFLICT(owner_id) DO UPDATE SET refresh_token_ciphertext=EXCLUDED.refresh_token_ciphertext,
            sync_token_ciphertext=NULL,sync_leased_until=NULL,next_sync_at=now(),last_synced_at=NULL,
            version=calendar_connections.version+1
        `;
      }, TX_OPTIONS);
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  async disconnect(
    actor: AuthenticatedUser,
    rawId: string,
    ifMatch?: unknown,
  ): Promise<void> {
    const id = rawId.toLowerCase();
    const expectedVersion = parseOptionalIfMatch(ifMatch);
    try {
      await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        const [connection] = await tx.$queryRaw<
          { id: string; version: number }[]
        >`
          SELECT id, version FROM calendar_connections
          WHERE id=${id}::uuid AND owner_id=${actor.id}::uuid FOR UPDATE
        `;
        if (!connection) throw new NotFoundException();
        if (expectedVersion !== null && connection.version !== expectedVersion)
          throw new PreconditionFailedException(
            'Stale calendar connection version',
          );
        await this.repository.unlinkConnection(tx, id);
        await tx.$executeRaw`
          UPDATE calendar_connections
          SET refresh_token_ciphertext=NULL,sync_token_ciphertext=NULL,
            sync_leased_until=NULL,version=version+1
          WHERE id=${id}::uuid AND refresh_token_ciphertext IS NOT NULL
        `;
        await tx.$executeRaw`DELETE FROM calendar_oauth_states WHERE owner_id=${actor.id}::uuid`;
      }, TX_OPTIONS);
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  async queue(actor: AuthenticatedUser, rawId: string) {
    const id = rawId.toLowerCase();
    try {
      await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        const updated = await tx.$executeRaw`
          UPDATE calendar_connections SET next_sync_at=now()
          WHERE id=${id}::uuid AND owner_id=${actor.id}::uuid AND refresh_token_ciphertext IS NOT NULL
        `;
        if (!updated) throw new NotFoundException();
      }, TX_OPTIONS);
      return { queued: true };
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  async bind(
    actor: AuthenticatedUser,
    rawMeetingId: string,
    body: unknown,
    ifMatch?: unknown,
  ) {
    const meetingId = rawMeetingId.toLowerCase();
    const expectedVersion = parseOptionalIfMatch(ifMatch);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid calendar binding');
    const {
      connectionId: rawConnectionId,
      eventId,
      ...extra
    } = Object.fromEntries(Object.entries(body));
    if (
      Object.keys(extra).length ||
      typeof rawConnectionId !== 'string' ||
      !UUID.test(rawConnectionId) ||
      !validEventId(eventId)
    )
      throw new BadRequestException('Invalid calendar binding');
    const connectionId = rawConnectionId.toLowerCase();

    try {
      const authorized = await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        const [row] = await tx.$queryRaw<
          {
            id: string;
            meetingVersion: number;
            departmentActive: boolean;
            eligible: boolean;
          }[]
        >`
          SELECT c.id, m.version AS "meetingVersion",
            COALESCE(d.status = 'ACTIVE', true) AS "departmentActive",
            (
              u.role IN ('OWNER', 'MANAGER')
              OR m.department_id IS NULL
              OR EXISTS (
                SELECT 1 FROM department_memberships dm
                WHERE dm.department_id = m.department_id
                  AND dm.user_id = ${actor.id}::uuid
                  AND dm.revoked_at IS NULL
                  AND (dm.role = 'ADMIN' OR dm.can_manage_meetings)
              )
            ) AS eligible
          FROM calendar_connections c
          JOIN users u ON u.id = c.owner_id
          JOIN meetings m ON m.meeting_admin_id = c.owner_id
          LEFT JOIN departments d ON d.id = m.department_id
          WHERE c.id=${connectionId}::uuid AND m.id=${meetingId}::uuid
            AND c.owner_id=${actor.id}::uuid
            AND c.refresh_token_ciphertext IS NOT NULL AND m.lifecycle='SCHEDULED'
        `;
        return row ?? null;
      }, TX_OPTIONS);
      if (!authorized || !authorized.eligible) throw new NotFoundException();
      if (!authorized.departmentActive)
        throw new ConflictException('Department is not active');
      if (
        expectedVersion !== null &&
        authorized.meetingVersion !== expectedVersion
      )
        throw new PreconditionFailedException('Stale meeting version');

      const canonicalConnectionId = authorized.id.toLowerCase();
      const snapshot = await this.repository.snapshot(canonicalConnectionId);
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
      } catch (error) {
        if (error instanceof GoogleCalendarGrantRevoked) {
          await this.repository.revokeIfCurrent(
            canonicalConnectionId,
            snapshot.version,
          );
        }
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

      await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        const [connection] = await tx.$queryRaw<{ version: number }[]>`
          SELECT version FROM calendar_connections WHERE id=${canonicalConnectionId}::uuid
            AND owner_id=${actor.id}::uuid AND refresh_token_ciphertext IS NOT NULL FOR UPDATE
        `;
        if (!connection) throw new NotFoundException();
        if (connection.version !== snapshot.version)
          throw new ConflictException('Calendar connection changed');
        const [meeting] = await tx.$queryRaw<
          (CalendarScheduledMeeting & {
            departmentActive: boolean;
            eligible: boolean;
          })[]
        >`
          SELECT m.id AS "meetingId", m.schedule_version AS "scheduleVersion",
            m.scheduled_at AS "scheduledAt", m.time_zone AS "timeZone",
            m.join_url AS "joinUrl", m.lifecycle, m.version,
            COALESCE(d.status = 'ACTIVE', true) AS "departmentActive",
            (
              u.role IN ('OWNER', 'MANAGER')
              OR m.department_id IS NULL
              OR EXISTS (
                SELECT 1 FROM department_memberships dm
                WHERE dm.department_id = m.department_id
                  AND dm.user_id = ${actor.id}::uuid
                  AND dm.revoked_at IS NULL
                  AND (dm.role = 'ADMIN' OR dm.can_manage_meetings)
              )
            ) AS eligible
          FROM meetings m
          JOIN users u ON u.id = ${actor.id}::uuid
          LEFT JOIN departments d ON d.id = m.department_id
          WHERE m.id=${meetingId}::uuid AND m.meeting_admin_id=${actor.id}::uuid
            AND m.lifecycle='SCHEDULED' FOR UPDATE OF m
        `;
        if (!meeting || !meeting.eligible) throw new NotFoundException();
        if (!meeting.departmentActive)
          throw new ConflictException('Department is not active');
        if (expectedVersion !== null && meeting.version !== expectedVersion)
          throw new PreconditionFailedException('Stale meeting version');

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
          const otherSeries = await tx.$queryRaw<{ eventId: string }[]>`
            SELECT DISTINCT b.event_id AS "eventId"
            FROM calendar_bindings b
            WHERE b.connection_id=${canonicalConnectionId}::uuid
              AND b.meeting_id <> ${meetingId}::uuid
              AND b.original_start_at IS NOT NULL
          `;
          if (
            otherSeries.length >= 16 &&
            !otherSeries.some((s) => s.eventId === series.eventId)
          )
            throw new ConflictException(
              'Calendar recurrence binding limit reached',
            );
          await this.repository.saveSeries(tx, canonicalConnectionId, series);
        }
        await tx.$executeRaw`
          INSERT INTO calendar_bindings(meeting_id,connection_id,provider_event_id,event_id,original_start_at,
            source_revision,bound_schedule_version)
          VALUES(${meetingId}::uuid,${canonicalConnectionId}::uuid,${providerEventId},${event.eventId},${originalStartAt},
            ${event.revision},${boundScheduleVersion})
          ON CONFLICT(meeting_id) DO UPDATE SET connection_id=EXCLUDED.connection_id,
            provider_event_id=EXCLUDED.provider_event_id,event_id=EXCLUDED.event_id,
            original_start_at=EXCLUDED.original_start_at, source_revision=EXCLUDED.source_revision,
            bound_schedule_version=EXCLUDED.bound_schedule_version
        `;
        await pruneOrphanCalendarSeries(tx, canonicalConnectionId);
        // Preserve any valid syncToken so binding does not force an expensive
        // full scan; only trigger a prompt incremental check.
        await tx.$executeRaw`
          UPDATE calendar_connections SET next_sync_at=now(),version=version+1
          WHERE id=${canonicalConnectionId}::uuid
        `;
      }, TX_OPTIONS);
      return { connectionId: canonicalConnectionId, eventId };
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('Calendar occurrence already bound');
      throw this.mapFailure(error);
    }
  }

  async unbind(
    actor: AuthenticatedUser,
    rawMeetingId: string,
    ifMatch?: unknown,
  ): Promise<void> {
    const meetingId = rawMeetingId.toLowerCase();
    const expectedVersion = parseOptionalIfMatch(ifMatch);
    try {
      await this.db.$transaction(async (tx) => {
        await this.authority.assertActiveSystemActor(tx, actor, ROLES);
        const [meeting] = await tx.$queryRaw<{ id: string; version: number }[]>`
          SELECT id, version FROM meetings
          WHERE id=${meetingId}::uuid AND meeting_admin_id=${actor.id}::uuid FOR UPDATE
        `;
        if (!meeting) throw new NotFoundException();
        if (expectedVersion !== null && meeting.version !== expectedVersion)
          throw new PreconditionFailedException('Stale meeting version');
        await unlinkMeetingCalendarBinding(tx, meetingId);
      }, TX_OPTIONS);
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  private mapFailure(error: unknown): unknown {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException ||
      error instanceof ConflictException ||
      error instanceof BadRequestException ||
      error instanceof PreconditionFailedException ||
      error instanceof ServiceUnavailableException ||
      error instanceof UnauthorizedException
    )
      return error;
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'].includes(
        error.code,
      )
    )
      return new ServiceUnavailableException('Calendar service is unavailable');
    return error;
  }
}
