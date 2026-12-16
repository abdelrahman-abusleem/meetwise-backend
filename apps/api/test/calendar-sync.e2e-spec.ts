import type { INestApplication, INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '@meetwise/infrastructure/database';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { ApiModule } from '../src/api.module';
import { CalendarModule } from '../src/modules/calendar/calendar.module';
import { CalendarWorkerModule } from '../../worker/src/calendar/calendar-worker.module';
import { PasswordHasherService } from '../src/modules/auth/services/password-hasher.service';
import {
  createIsolatedSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';
import { CalendarOccurrenceSync } from '../../../libs/meetings/src/application/calendar/calendar-occurrence-sync';
import { PostgresCalendarSyncRepository } from '../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';
import { GoogleCalendarSecretCipher } from '../../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth';
import { GOOGLE_CALENDAR_SCOPE } from '../../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth';

describe('Google Calendar API and durable worker with synthetic Google transport', () => {
  it(
    'binds an authorized occurrence, applies the moved time, and preserves it after disconnect',
    async () => {
      const isolated = await createIsolatedSessionDatabase();
      const priorUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = isolated.connectionString;
      const config = {
        clientId: 'synthetic-test-client',
        clientSecret: 'synthetic-test-secret',
        redirectUri:
          'https://meetwise.example.invalid/calendar/oauth/google/callback',
        keyring: {
          activeVersion: 'test-v1',
          keys: { 'test-v1': Buffer.alloc(32, 29).toString('base64') },
        },
      };
      const original = new Date(Date.now() + 86_400_000);
      const moved = new Date(Date.now() + 172_800_000);
      const eventId = 'synthetic-instance';
      function googleResponse(
        input: Parameters<typeof fetch>[0],
        init?: RequestInit,
      ): Response {
        const url = new URL(
          typeof input === 'string' || input instanceof URL ? input : input.url,
        );
        if (url.hostname === 'oauth2.googleapis.com') {
          const form = init?.body;
          if (!(form instanceof URLSearchParams))
            throw new Error('Invalid synthetic Google request');
          if (form.get('grant_type') === 'authorization_code')
            return Response.json({
              scope: GOOGLE_CALENDAR_SCOPE,
              refresh_token: 'synthetic-refresh-token',
            });
          return Response.json({
            token_type: 'Bearer',
            access_token: 'synthetic-short-lived-bearer',
          });
        }
        if (url.hostname !== 'www.googleapis.com')
          throw new Error('Unexpected outbound request');
        const eventBase = {
          id: eventId,
          recurringEventId: 'synthetic-series',
          originalStartTime: { dateTime: original.toISOString() },
          status: 'confirmed',
        };
        if (url.pathname.endsWith('/' + eventId))
          return Response.json({
            ...eventBase,
            etag: 'at-binding',
            start: {
              dateTime: original.toISOString(),
              timeZone: 'Africa/Cairo',
            },
          });
        if (url.pathname.endsWith('/synthetic-series'))
          return Response.json({
            id: 'synthetic-series',
            status: 'confirmed',
            recurrence: ['RRULE:FREQ=WEEKLY'],
            start: {
              dateTime: original.toISOString(),
              timeZone: 'Africa/Cairo',
            },
          });
        if (!url.pathname.endsWith('/primary/events'))
          throw new Error('Unexpected Calendar resource');
        return Response.json({
          timeZone: 'Africa/Cairo',
          nextSyncToken: 'synthetic-next-token',
          items: [
            {
              ...eventBase,
              etag: 'after-move',
              start: {
                dateTime: moved.toISOString(),
                timeZone: 'Africa/Cairo',
              },
            },
          ],
        });
      }
      const oauthMock = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input, init) =>
          Promise.resolve(googleResponse(input, init)),
        );

      let app: INestApplication | undefined;
      let worker: INestApplicationContext | undefined;
      let pending: ReturnType<CalendarOccurrenceSync['sync']> | undefined;
      try {
        const module = await Test.createTestingModule({
          imports: [ApiModule, CalendarModule.register(config)],
        }).compile();
        app = module.createNestApplication();
        app.useLogger(false);
        app.use(cookieParser());
        await app.init();
        const db = app.get(PrismaService);
        const server = app.getHttpServer() as Server;
        await db.systemSetting.create({
          data: { singletonKey: 'system', setupCompleted: true },
        });
        const password = 'Synthetic-calendar-fixture-password-399!';
        const manager = await db.user.create({
          data: {
            email: randomUUID() + '@example.invalid',
            name: 'Synthetic Calendar manager',
            role: 'MANAGER',
            passwordHash: await app.get(PasswordHasherService).hash(password),
          },
        });
        const meetingId = randomUUID();
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`
          INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,
            scheduled_at,time_zone,join_url,schedule_version,version)
          VALUES(${meetingId}::uuid,'GENERAL','COMPANY','Synthetic Calendar meeting',${manager.id}::uuid,
            ${manager.id}::uuid,'SCHEDULED',${original},'Africa/Cairo',
            'https://meet.google.com/abc-defg-hij',1,1)
        `;
          await tx.$executeRaw`
          INSERT INTO meeting_access(meeting_id,user_id,role)
          VALUES(${meetingId}::uuid,${manager.id}::uuid,'MEETING_ADMIN')
        `;
        });

        const origin = 'http://127.0.0.1:1';
        const session = request.agent(server);
        await session
          .post('/auth/login')
          .set('Origin', origin)
          .send({ email: manager.email, password })
          .expect(200);
        const start = await session
          .get('/calendar/oauth/google/start')
          .expect(302);
        const authorize = new URL(String(start.headers.location));
        expect(authorize.hostname).toBe('accounts.google.com');
        const state = authorize.searchParams.get('state');
        if (!state) throw new Error('Missing OAuth state');
        const callback = { state, code: 'synthetic-test-code' };
        await request(server)
          .get('/calendar/oauth/google/callback')
          .query(callback)
          .expect(401);
        await session
          .get('/calendar/oauth/google/callback')
          .query(callback)
          .expect('Location', '/calendar/connections')
          .expect(302);
        await session
          .get('/calendar/oauth/google/callback')
          .query(callback)
          .expect(400);
        const connections = await session
          .get('/calendar/connections')
          .expect(200);
        expect(JSON.stringify(connections.body)).not.toContain(
          'synthetic-refresh-token',
        );
        const calendar = await db.calendarConnection.findUniqueOrThrow({
          where: { ownerId: manager.id },
        });
        await session
          .post('/meetings/' + meetingId + '/calendar-binding')
          .send({ connectionId: calendar.id, eventId })
          .expect(403);
        await session
          .post('/meetings/' + meetingId + '/calendar-binding')
          .set('Origin', origin)
          .set('If-Match', '"99"')
          .send({ connectionId: calendar.id.toUpperCase(), eventId })
          .expect(412);
        await session
          .post('/meetings/' + meetingId + '/calendar-binding')
          .set('Origin', origin)
          .set('If-Match', '"1"')
          .send({ connectionId: calendar.id.toUpperCase(), eventId })
          .expect(200);
        // Manual reschedule on a calendar-bound meeting is blocked with 409.
        await session
          .post('/meetings/' + meetingId + '/schedule')
          .set('Origin', origin)
          .set('Idempotency-Key', randomUUID())
          .send({
            command: 'RESCHEDULE',
            expectedVersion: 1,
            expectedScheduleVersion: 1,
            meetUrl: 'https://meet.google.com/abc-defg-hij',
            scheduledAtUtc: moved.toISOString(),
          })
          .expect(409);
        // Binding a second meeting to the same Google occurrence returns 409 (PrismaPg 23505).
        const secondMeetingId = randomUUID();
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`
            INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,
              scheduled_at,time_zone,join_url,schedule_version,version)
            VALUES(${secondMeetingId}::uuid,'GENERAL','COMPANY','Second meeting',${manager.id}::uuid,
              ${manager.id}::uuid,'SCHEDULED',${original},'Africa/Cairo',
              'https://meet.google.com/xyz-uvwx-yzz',1,1)
          `;
          await tx.$executeRaw`
            INSERT INTO meeting_access(meeting_id,user_id,role)
            VALUES(${secondMeetingId}::uuid,${manager.id}::uuid,'MEETING_ADMIN')
          `;
        });
        await session
          .post('/meetings/' + secondMeetingId + '/calendar-binding')
          .set('Origin', origin)
          .send({ connectionId: calendar.id, eventId })
          .expect(409);
        await session
          .post('/calendar/connections/' + calendar.id + '/sync')
          .set('Origin', origin)
          .expect(202);

        worker = await Test.createTestingModule({
          imports: [CalendarWorkerModule.register(config)],
        }).compile();
        await worker.init();
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (
            (await db.meeting.findUniqueOrThrow({ where: { id: meetingId } }))
              .scheduleVersion === 2
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const changed = await db.meeting.findUniqueOrThrow({
          where: { id: meetingId },
        });
        expect(changed.scheduleVersion).toBe(2);
        expect(changed.scheduledAt).toEqual(moved);
        const repo = new PostgresCalendarSyncRepository(
          worker.get(PrismaService),
          new GoogleCalendarSecretCipher(config.keyring),
        );
        const raceSync = new CalendarOccurrenceSync(repo, {
          read: () =>
            Promise.resolve({
              nextCursor: 'after-unbind-race',
              occurrences: [
                {
                  eventId: 'synthetic-series',
                  providerEventId: eventId,
                  originalStartAtUtc: original.toISOString(),
                  revision: 'after-unbind-race',
                  state: 'ACTIVE',
                  scheduledAtUtc: new Date(
                    moved.getTime() + 3_600_000,
                  ).toISOString(),
                  timeZone: 'Africa/Cairo',
                },
              ],
            }),
        });
        await db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE`;
            pending = raceSync.sync(calendar.id);
            const deadline = Date.now() + 3_000;
            let waiting = false;
            while (Date.now() < deadline) {
              const [status] = await tx.$queryRaw<{ waiting: boolean }[]>`
                SELECT EXISTS (
                  SELECT 1 FROM pg_stat_activity a
                  JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
                  WHERE a.pid <> pg_backend_pid()
                    AND a.datname = current_database()
                    AND a.wait_event_type = 'Lock'
                ) AS waiting
              `;
              if (status?.waiting) {
                waiting = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            expect(waiting).toBe(true);
            await tx.$executeRaw`DELETE FROM calendar_bindings WHERE meeting_id=${meetingId}::uuid`;
          },
          { isolationLevel: 'ReadCommitted', timeout: 6_000 },
        );
        expect(await pending).toBe('COMMITTED');
        expect(
          (await db.meeting.findUniqueOrThrow({ where: { id: meetingId } }))
            .scheduleVersion,
        ).toBe(2);

        await session
          .delete('/calendar/connections/' + calendar.id)
          .set('Origin', origin)
          .expect(204);
        expect(
          await db.calendarBinding.findUnique({ where: { meetingId } }),
        ).toBeNull();
        expect(
          (await db.meeting.findUniqueOrThrow({ where: { id: meetingId } }))
            .scheduledAt,
        ).toEqual(moved);
      } finally {
        await pending?.catch(() => undefined);
        await worker?.close();
        await app?.close();
        oauthMock.mockRestore();
        process.env.DATABASE_URL = priorUrl;
        isolated.dispose();
      }
    },
    SESSION_SETUP_TIMEOUT_MS,
  );
});
