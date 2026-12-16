import { PrismaPg } from '@prisma/adapter-pg';
import {
  type PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import { PrismaClient } from '../../../generated/prisma/client';
import { ActorAuthorityService } from '../src/modules/auth/services/actor-authority.service';
import type { AuthenticatedUser } from '../src/modules/auth/auth.types';
import { CancellationDecisionService } from '../src/modules/meetings/cancellation-decision.service';
import { CancellationDecisionStore } from '../src/modules/meetings/cancellation-decision.store';
import { MeetingSchedulingService } from '../src/modules/meetings/meeting-scheduling.service';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import {
  createIsolatedSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import { PostgresVexaCaptureRuntime } from '../../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-runtime';

function sqlClient(db: Pool | PoolClient): AnalysisRunSqlClient {
  const query = (parts: TemplateStringsArray, values: readonly unknown[]) =>
    db.query(
      parts.reduce((sql, part, i) => sql + (i ? '$' + i : '') + part, ''),
      [...values],
    );
  return {
    async $queryRaw(parts, ...values) {
      return (await query(parts, values)).rows as readonly unknown[];
    },
    async $executeRaw(parts, ...values) {
      return (await query(parts, values)).rowCount ?? 0;
    },
  };
}

function transactionRunner(pool: Pool): AnalysisRunSqlRunner {
  return {
    ...sqlClient(pool),
    async $transaction<T>(work: (client: AnalysisRunSqlClient) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(sqlClient(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

describe('Vexa capture admission with owned PostgreSQL', () => {
  it(
    'fences stale or non-consented jobs, competing jobs and restart after an ambiguous start',
    async () => {
      const database = await createIsolatedSessionDatabase();
      const pool = new Pool({ connectionString: database.connectionString });
      const prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: database.connectionString }),
      });
      try {
        const runner = transactionRunner(pool);
        const userId = randomUUID();
        const familyId = randomUUID();
        const connectionId = randomUUID();
        await runner.$executeRaw`INSERT INTO users(id,email,name,role,password_hash,updated_at)
          VALUES(${userId}::uuid,${userId + '@example.invalid'},'Synthetic manager','OWNER','unusable',clock_timestamp())`;
        await runner.$executeRaw`INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at)
          VALUES(${familyId}::uuid,${userId}::uuid,${familyId},0,clock_timestamp()+interval '1 day',clock_timestamp())`;
        const actor: AuthenticatedUser = {
          id: userId,
          email: userId + '@example.invalid',
          role: SystemRole.OWNER,
          familyId,
          tokenVersion: 0,
        };
        const authority = new ActorAuthorityService();
        const cancellationService = new CancellationDecisionService(
          prisma as unknown as PrismaService,
          authority,
          new CancellationDecisionStore(),
        );
        const schedulingService = new MeetingSchedulingService(
          prisma as unknown as PrismaService,
          authority,
        );
        async function schedule(
          nativeMeetingId: string,
          sessionVersion: number,
        ) {
          const meetingId = randomUUID();
          const botSessionId = randomUUID();
          const joinUrl = 'https://meet.google.com/' + nativeMeetingId;
          await runner.$transaction(async (tx) => {
            await tx.$executeRaw`INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version,scheduled_at,time_zone,join_url)
              VALUES(${meetingId}::uuid,'GENERAL','COMPANY','Synthetic capture',${userId}::uuid,${userId}::uuid,'SCHEDULED',1,clock_timestamp()-interval '1 minute','UTC',${joinUrl})`;
            await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role)
              VALUES(${meetingId}::uuid,${userId}::uuid,'MEETING_ADMIN')`;
            await tx.$executeRaw`INSERT INTO bot_sessions(id,meeting_id,schedule_version)
              VALUES(${botSessionId}::uuid,${meetingId}::uuid,${sessionVersion})`;
          });
          return {
            meetingId,
            botSessionId,
            joinUrl,
            attempt: 1,
            idempotencyKey: randomUUID(),
          };
        }
        let consent = false;
        let nextProviderId = 320;
        const transport = jest
          .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
          .mockImplementation((_url, init) => {
            const parsed = JSON.parse(
              typeof init?.body === 'string' ? init.body : '{}',
            ) as {
              native_meeting_id?: string;
            };
            nextProviderId++;
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  id: nextProviderId,
                  platform: 'google_meet',
                  native_meeting_id: parsed.native_meeting_id ?? 'abc-defg-hij',
                  status: 'active',
                }),
                { status: 201 },
              ),
            );
          });
        const runtime = () =>
          new PostgresVexaCaptureRuntime(
            runner,
            connectionId,
            {
              baseUrl: 'https://capture.example.invalid',
              botToken: 'synthetic-bot',
              transcriptToken: 'synthetic-transcript',
              botName: 'Synthetic capture',
              timeoutMs: 1000,
              maxResponseBytes: 4096,
              maxSegments: 10,
              maxTranscriptTextBytes: 4096,
            },
            {
              authorizeStart: () => Promise.resolve(consent),
              authorizeRead: () => Promise.resolve(consent),
            },
            transport,
          );
        const job = await schedule('abc-defg-hij', 1);
        const stale = await schedule('stx-stal-eee', 0);
        const capture = runtime();
        await expect(capture.start(job)).resolves.toEqual({ kind: 'REFUSED' });
        consent = true;
        await expect(capture.start(stale)).resolves.toEqual({
          kind: 'REFUSED',
        });
        expect(transport).toHaveBeenCalledTimes(0);
        const duplicate = await schedule('abc-defg-hij', 1);
        const starts = await Promise.all([
          capture.start(job),
          capture.start(duplicate),
        ]);
        expect(starts.map(({ kind }) => kind).sort()).toEqual([
          'ACCEPTED',
          'REFUSED',
        ]);
        expect(transport).toHaveBeenCalledTimes(1);
        expect(transport).toHaveBeenCalledWith(
          'https://capture.example.invalid/bots',
          expect.objectContaining({ method: 'POST' }),
        );
        const uncertain = await schedule('unk-nown-aaa', 1);
        transport.mockRejectedValueOnce(
          new Error('Synthetic transport interruption'),
        );
        await expect(capture.start(uncertain)).resolves.toEqual({
          kind: 'UNKNOWN',
        });
        await expect(runtime().start(uncertain)).resolves.toEqual({
          kind: 'REFUSED',
        });
        const competing = await schedule('unk-nown-aaa', 1);
        await expect(runtime().start(competing)).resolves.toEqual({
          kind: 'REFUSED',
        });

        const requestId = randomUUID();
        const reason = 'Synthetic cancellation';
        await runner.$executeRaw`INSERT INTO cancellation_requests(id,meeting_id,requested_by_id,reason)
          VALUES(${requestId}::uuid,${uncertain.meetingId}::uuid,${userId}::uuid,${reason})`;
        await expect(
          cancellationService.decide(
            actor,
            requestId,
            { decision: 'APPROVE', reason },
            randomUUID(),
            '"0"',
          ),
        ).rejects.toThrow('Capture coordination required');
        await expect(
          schedulingService.apply(
            actor,
            uncertain.meetingId,
            {
              command: 'RESCHEDULE',
              expectedVersion: 0,
              expectedScheduleVersion: 1,
              meetUrl: 'https://meet.google.com/unk-nown-aaa',
              scheduledAtUtc: new Date(Date.now() + 3_600_000).toISOString(),
            },
            randomUUID(),
          ),
        ).rejects.toThrow('Capture coordination required');
        // REJECT still succeeds when a dispatch exists and leaves the meeting SCHEDULED.
        await expect(
          cancellationService.decide(
            actor,
            requestId,
            { decision: 'REJECT', reason: 'Keep scheduled' },
            randomUUID(),
            '"0"',
          ),
        ).resolves.toMatchObject({ status: 'REJECTED' });
        expect(
          await runner.$queryRaw`SELECT lifecycle,schedule_version FROM meetings WHERE id=${uncertain.meetingId}::uuid`,
        ).toEqual([{ lifecycle: 'SCHEDULED', schedule_version: 1 }]);
        expect(
          await runner.$queryRaw`SELECT status,version FROM cancellation_requests WHERE id=${requestId}::uuid`,
        ).toEqual([{ status: 'REJECTED', version: 1 }]);

        // In-flight DISPATCHING blocks both APPROVE cancellation and RESCHEDULE.
        const inflight = await schedule('inf-ligh-taa', 1);
        const inflightCancelId = randomUUID();
        await runner.$executeRaw`INSERT INTO cancellation_requests(id,meeting_id,requested_by_id,reason)
          VALUES(${inflightCancelId}::uuid,${inflight.meetingId}::uuid,${userId}::uuid,${reason})`;
        let releaseFetch!: () => void;
        let fetchEntered!: () => void;
        const entered = new Promise<void>((r) => {
          fetchEntered = r;
        });
        const gate = new Promise<void>((r) => {
          releaseFetch = r;
        });
        transport.mockImplementationOnce(async () => {
          fetchEntered();
          await gate;
          nextProviderId++;
          return new Response(
            JSON.stringify({
              id: nextProviderId,
              platform: 'google_meet',
              native_meeting_id: 'inf-ligh-taa',
              status: 'active',
            }),
            { status: 201 },
          );
        });
        const inflightStart = capture.start(inflight);
        await entered;
        await expect(
          cancellationService.decide(
            actor,
            inflightCancelId,
            { decision: 'APPROVE', reason },
            randomUUID(),
            '"0"',
          ),
        ).rejects.toThrow('Capture coordination required');
        await expect(
          schedulingService.apply(
            actor,
            inflight.meetingId,
            {
              command: 'RESCHEDULE',
              expectedVersion: 0,
              expectedScheduleVersion: 1,
              meetUrl: 'https://meet.google.com/inf-ligh-taa',
              scheduledAtUtc: new Date(Date.now() + 7_200_000).toISOString(),
            },
            randomUUID(),
          ),
        ).rejects.toThrow('Capture coordination required');
        releaseFetch();
        await expect(inflightStart).resolves.toMatchObject({
          kind: 'ACCEPTED',
          session: { providerMeetingId: expect.any(Number) as number },
          observation: 'ADMITTED',
        });
        // BOUND also fences both mutations.
        await expect(
          cancellationService.decide(
            actor,
            inflightCancelId,
            { decision: 'APPROVE', reason },
            randomUUID(),
            '"0"',
          ),
        ).rejects.toThrow('Capture coordination required');

        // Concurrent race on the same meeting: strict mutual exclusion between capture.start and APPROVE/RESCHEDULE.
        const raceCancel = await schedule('rac-ecan-cel', 1);
        const raceCancelId = randomUUID();
        await runner.$executeRaw`INSERT INTO cancellation_requests(id,meeting_id,requested_by_id,reason)
          VALUES(${raceCancelId}::uuid,${raceCancel.meetingId}::uuid,${userId}::uuid,${reason})`;
        const [startOutcome, cancelOutcome] = await Promise.allSettled([
          capture.start(raceCancel),
          cancellationService.decide(
            actor,
            raceCancelId,
            { decision: 'APPROVE', reason },
            randomUUID(),
            '"0"',
          ),
        ]);
        const startWon =
          startOutcome.status === 'fulfilled' &&
          startOutcome.value.kind === 'ACCEPTED';
        const cancelWon = cancelOutcome.status === 'fulfilled';
        expect(startWon !== cancelWon).toBe(true);

        const raceSched = await schedule('rac-esch-edu', 1);
        const [startSchedOutcome, reschedOutcome] = await Promise.allSettled([
          capture.start(raceSched),
          schedulingService.apply(
            actor,
            raceSched.meetingId,
            {
              command: 'RESCHEDULE',
              expectedVersion: 0,
              expectedScheduleVersion: 1,
              meetUrl: 'https://meet.google.com/rac-esch-edu',
              scheduledAtUtc: new Date(Date.now() + 10_800_000).toISOString(),
            },
            randomUUID(),
          ),
        ]);
        const startSchedWon =
          startSchedOutcome.status === 'fulfilled' &&
          startSchedOutcome.value.kind === 'ACCEPTED';
        const reschedWon = reschedOutcome.status === 'fulfilled';
        expect(startSchedWon !== reschedWon).toBe(true);

        const dispatches = await runner.$queryRaw<
          { state: string; id: string | null }[]
        >`SELECT state,provider_meeting_id::text AS id
          FROM vexa_capture_dispatches ORDER BY state, provider_meeting_id NULLS LAST`;
        expect(dispatches).toEqual(
          expect.arrayContaining([
            { state: 'BOUND', id: '321' },
            { state: 'UNKNOWN', id: null },
          ]),
        );
      } finally {
        await prisma.$disconnect();
        await pool.end();
        database.dispose();
      }
    },
    SESSION_SETUP_TIMEOUT_MS,
  );
});
