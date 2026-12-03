import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { SystemRole } from '@meetwise/infrastructure/database';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import request from 'supertest';
import {
  createIsolatedSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';
import { TranscriptEnvelope } from '../../../libs/meetings/src/infrastructure/transcript-envelope';
import { OutboxDispatchModule } from '../../../libs/meetings/src/infrastructure/nest/outbox-dispatch.module';
import { OutboxDispatchService } from '../../../libs/meetings/src/application/outbox-dispatch.service';
import { queueJobId } from '../../../libs/meetings/src/infrastructure/queue/queue-job-id';
import type {
  ExportDownloadSqlClient,
  ExportDownloadSqlRunner,
} from '../../../libs/meetings/src/infrastructure/export/postgres-export-download.store';
import { composeProtectedTranscriptExportRuntime } from '../../../libs/meetings/src/infrastructure/export/protected-transcript-export-runtime';
import { ProtectedTranscriptExportDispatcher } from '../../../libs/meetings/src/infrastructure/export/protected-transcript-export-dispatcher';
import { ProtectedExportRedrive } from '../../../libs/meetings/src/infrastructure/nest/protected-export-redrive';
import {
  PROTECTED_TRANSCRIPT_EXPORT_JOB,
  PROTECTED_TRANSCRIPT_EXPORT_QUEUE,
  ProtectedTranscriptExportModule,
} from '../../../libs/meetings/src/infrastructure/nest/protected-transcript-export.module';
import { ProtectedTranscriptExportsModule } from '../src/modules/meetings/protected-transcript-exports.module';
import type {
  AuthenticatedRequest,
  AuthenticatedUser,
} from '../src/modules/auth/auth.types';
import { AccessTokenGuard } from '../src/modules/auth/guards/access-token.guard';
import { AuthOriginGuard } from '../src/modules/auth/guards/auth-origin.guard';
import { AuthModule } from '../src/modules/auth/auth.module';

// Only authentication is replaced in this owned fixture. The HTTP module,
// its config factory and the worker module are the production implementations.
@Module({})
class FixtureAuthModule {}

function sqlClient(db: Pool | PoolClient): ExportDownloadSqlClient {
  const query = (strings: TemplateStringsArray, values: readonly unknown[]) =>
    db.query(
      strings.reduce((sql, part, i) => sql + (i ? '$' + i : '') + part, ''),
      [...values],
    );
  return {
    async $queryRaw(strings, ...values) {
      return (await query(strings, values)).rows as readonly unknown[];
    },
    async $executeRaw(strings, ...values) {
      return (await query(strings, values)).rowCount ?? 0;
    },
  };
}

function transactionRunner(pool: Pool): ExportDownloadSqlRunner {
  return {
    ...sqlClient(pool),
    async $transaction<T>(
      work: (tx: ExportDownloadSqlClient) => Promise<T>,
    ): Promise<T> {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        const result = await work(sqlClient(connection));
        await connection.query('COMMIT');
        return result;
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('Protected transcript HTTP to worker (owned PG and Redis)', () => {
  it(
    'creates, dispatches, generates and audits a protected export; rechecks revocation',
    async () => {
      const database = await createIsolatedSessionDatabase();
      const pool = new Pool({
        connectionString: database.connectionString,
        application_name: 'mw-protected-export-' + randomUUID(),
        max: 8,
        connectionTimeoutMillis: 2000,
        query_timeout: 10000,
      });
      let directory: string | undefined;
      let app: INestApplication | undefined;
      let worker: TestingModule | undefined;
      let queue: Queue<unknown> | undefined;
      let events: QueueEvents | undefined;
      const prefix = 'mw-protected-e2e-' + randomUUID();
      const errors: unknown[] = [];
      try {
        const rawPort = process.env.MEETWISE_E2E_REDIS_PORT;
        const port = Number(rawPort);
        if (!rawPort || !Number.isInteger(port) || port < 1024 || port > 65535)
          throw new Error('Explicit disposable Redis port required');
        const connection = {
          host: '127.0.0.1',
          port,
          connectTimeout: 1000,
          retryStrategy: () => null,
        };
        directory = await mkdtemp(join(tmpdir(), 'mw-export-e2e-'));
        queue = new Queue<unknown>(PROTECTED_TRANSCRIPT_EXPORT_QUEUE, {
          connection,
          prefix,
        });
        events = new QueueEvents(PROTECTED_TRANSCRIPT_EXPORT_QUEUE, {
          connection,
          prefix,
        });
        await Promise.all([queue.waitUntilReady(), events.waitUntilReady()]);
        const userId = randomUUID();
        const familyId = randomUUID();
        const departmentId = randomUUID();
        const meetingId = randomUUID();
        const botId = randomUUID();
        const eventId = randomUUID();
        const segmentId = randomUUID();
        const transcriptId = randomUUID();
        const actor: AuthenticatedUser = {
          id: userId,
          familyId,
          email: userId + '@example.invalid',
          role: SystemRole.MEMBER,
          tokenVersion: 0,
        };
        const marker = 'synthetic protected transcript';
        const encryption = new TranscriptEnvelope({
          activeVersion: () => 'test-only',
          keyFor: () => Buffer.alloc(32, 53),
        });
        const encrypted = encryption.seal(
          JSON.stringify({
            kind: 'SEGMENT',
            segment: {
              ordinal: 0,
              startMs: 0,
              endMs: 10,
              contentHash: 'a'.repeat(64),
              textEncryptedRef: eventId,
              text: marker,
            },
          }),
          {
            recordId: eventId,
            purpose: 'transcript-inbox',
            meetingId,
            botSessionId: botId,
          },
        );
        const runner = transactionRunner(pool);
        const snapshotHash = await runner.$transaction(async (tx) => {
          await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
          await tx.$executeRaw`INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES(${userId}::uuid,${actor.email},'Synthetic member','MEMBER','unusable',clock_timestamp())`;
          await tx.$executeRaw`INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES(${familyId}::uuid,${userId}::uuid,${familyId},0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())`;
          await tx.$executeRaw`INSERT INTO departments(id,kind,status) VALUES(${departmentId}::uuid,'TECH','ACTIVE')`;
          await tx.$executeRaw`INSERT INTO department_memberships(id,department_id,user_id,role) VALUES(${randomUUID()}::uuid,${departmentId}::uuid,${userId}::uuid,'MEMBER')`;
          await tx.$executeRaw`INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id) VALUES(${meetingId}::uuid,'TECH',${departmentId}::uuid,'PRIVATE','Synthetic meeting',${userId}::uuid,${userId}::uuid)`;
          await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES(${meetingId}::uuid,${userId}::uuid,'MEETING_ADMIN',true)`;
          await tx.$executeRaw`INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES(${botId}::uuid,${meetingId}::uuid,0)`;
          await tx.$executeRaw`INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES(${eventId}::uuid,${meetingId}::uuid,${botId}::uuid,'synthetic',${eventId},clock_timestamp(),'test',${JSON.stringify(encrypted)}::jsonb)`;
          const [stored] =
            await tx.$queryRaw`SELECT encrypted_event AS "event" FROM transcript_inbox WHERE id=${eventId}::uuid`;
          const contentHash = digest((stored as { event: unknown }).event);
          const snapshot = digest([
            {
              id: segmentId,
              eventId,
              ordinal: 0,
              contentHash,
              startMs: '0',
              endMs: '10',
            },
          ]);
          await tx.$executeRaw`INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES(${segmentId}::uuid,${meetingId}::uuid,${botId}::uuid,${eventId}::uuid,0,0,10,${contentHash},${contentHash})`;
          await tx.$executeRaw`INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES(${transcriptId}::uuid,${meetingId}::uuid,${botId}::uuid,1,'COMPLETE',false,${snapshot})`;
          await tx.$executeRaw`INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES(${transcriptId}::uuid,${meetingId}::uuid,${segmentId}::uuid,0)`;
          return snapshot;
        });
        const pin = { meetingId, transcriptId, revision: 1, snapshotHash };
        let permitted = true;
        let expiryAvailable = true;
        const config = {
          runner,
          authority: { authorize: () => Promise.resolve(permitted) },
          transcriptEncryption: encryption,
          maxTranscriptBytes: 4096,
          commitmentKey: Buffer.alloc(32, 54),
          leaseSeconds: 60,
          storage: {
            rootDirectory: directory,
            maxBytes: 4096,
            keys: {
              activeVersion: () => 'test-export',
              keyFor: () => Buffer.alloc(32, 55),
            },
          },
          expiry: {
            expiresAt: () =>
              Promise.resolve(
                expiryAvailable
                  ? new Date(Date.now() + 120000).toISOString()
                  : null,
              ),
          },
        };
        const module = await Test.createTestingModule({
          imports: [
            ProtectedTranscriptExportsModule.registerAsync({
              useFactory: () => ({
                ...config,
                selectPin: () => Promise.resolve(pin),
              }),
            }),
          ],
        })
          .overrideModule(AuthModule)
          .useModule(FixtureAuthModule)
          .overrideGuard(AccessTokenGuard)
          .useValue({
            canActivate(context: ExecutionContext) {
              context.switchToHttp().getRequest<AuthenticatedRequest>().user =
                actor;
              return true;
            },
          })
          .overrideGuard(AuthOriginGuard)
          .useValue({ canActivate: () => true })
          .compile();
        app = module.createNestApplication();
        app.useLogger(false);
        await app.init();
        const server = app.getHttpServer() as Server;
        const key = randomUUID();
        const submit = () =>
          request(server)
            .post('/meetings/' + meetingId + '/exports')
            .set('Idempotency-Key', key)
            .send({ content: 'TRANSCRIPT', format: 'JSON' });
        const response = await submit().expect(202);
        const body: unknown = response.body;
        const { id: exportId } = body as { id: string };
        expect(exportId).toMatch(/^[a-f0-9-]{36}$/);
        expect(body).toEqual({
          id: exportId,
          status: 'QUEUED',
          expiresAt: null,
        });
        expect((await submit().expect(202)).body).toEqual(body);
        const url = '/exports/' + exportId;
        await request(server)
          .get(url + '/download')
          .expect(404);
        expect(await queue.getWaitingCount()).toBe(0);
        // The durable request is committed while no worker exists. Start a
        // separate Nest context and let its configured pump discover the work.
        worker = await Test.createTestingModule({
          imports: [
            BullModule.forRoot({ connection, prefix }),
            ProtectedTranscriptExportModule.registerAsync({
              useFactory: () => ({
                ...config,
                dispatch: { pageSize: 20, intervalMs: 60000 },
              }),
            }),
          ],
        }).compile();
        await worker.init();
        const dispatcher = worker.get(ProtectedTranscriptExportDispatcher);
        const jobId = 'protected-export-' + exportId;
        const deadline = Date.now() + 5000;
        let job = await queue.getJob(jobId);
        while (!job && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          job = await queue.getJob(jobId);
        }
        if (!job) throw new Error('Committed request did not wake worker');
        expect(job.data).toEqual({ exportId });
        await job.waitUntilFinished(events, 5000);
        expect(await job.getState()).toBe('completed');
        const metadata = await request(server).get(url).expect(200);
        expect(metadata.body).toEqual({
          id: exportId,
          status: 'READY',
          expiresAt: expect.any(String) as unknown,
        });
        expect(await readFile(join(directory, exportId), 'utf8')).not.toContain(
          marker,
        );
        const download = await request(server)
          .get(url + '/download')
          .expect('Cache-Control', 'no-store')
          .expect(200);
        expect(download.body).toEqual([
          { segmentId, ordinal: 0, startMs: 0, endMs: 10, text: marker },
        ]);
        const count = async () =>
          (
            await pool.query<{ count: string }>(
              'SELECT count(*)::text AS count FROM export_download_audit WHERE export_id=$1',
              [exportId],
            )
          ).rows[0]?.count;
        expect(await count()).toBe('1');

        // A refused expiry lookup leaves a durable queued request and a
        // retained failed job. Only explicit recovery may wake it again.
        expiryAvailable = false;
        const deferredResponse = await request(server)
          .post('/meetings/' + meetingId + '/exports')
          .set('Idempotency-Key', randomUUID())
          .send({ content: 'TRANSCRIPT', format: 'JSON' })
          .expect(202);
        const deferredId = (deferredResponse.body as { id: string }).id;
        const deferredJobId = 'protected-export-' + deferredId;
        expect((await dispatcher.dispatchPage(20)).offered).toBe(1);
        const deferred = await queue.getJob(deferredJobId);
        if (!deferred) throw new Error('Deferred export job missing');
        await expect(
          deferred.waitUntilFinished(events, 5000),
        ).rejects.toThrow('protected-export-deferred');
        expect(await deferred.getState()).toBe('failed');
        expect(
          (
            await pool.query(
              'SELECT status FROM export_requests WHERE id=$1',
              [deferredId],
            )
          ).rows[0],
        ).toEqual({ status: 'QUEUED' });
        const redrive = worker.get(ProtectedExportRedrive);
        expect(await redrive.redriveDeferred(exportId)).toBe('NOT_ELIGIBLE');
        expiryAvailable = true;
        expect(await redrive.redriveDeferred(deferredId)).toBe('OFFERED');
        const retried = await queue.getJob(deferredJobId);
        if (!retried) throw new Error('Recovered export job missing');
        await retried.waitUntilFinished(events, 5000);
        expect(await retried.getState()).toBe('completed');
        expect(await redrive.redriveDeferred(deferredId)).toBe('NOT_ELIGIBLE');
        expect(
          (
            await pool.query(
              'SELECT count(*)::integer AS count FROM export_execution_attempts WHERE export_id=$1',
              [deferredId],
            )
          ).rows[0],
        ).toEqual({ count: 1 });
        await request(server)
          .get('/exports/' + deferredId + '/download')
          .expect(200);

        // A persisted expired attempt represents an unknown storage effect
        // after worker loss, not a failed generation eligible for retry.
        const staleResponse = await request(server)
          .post('/meetings/' + meetingId + '/exports')
          .set('Idempotency-Key', randomUUID())
          .send({ content: 'TRANSCRIPT', format: 'JSON' })
          .expect(202);
        const staleId = (staleResponse.body as { id: string }).id;
        const staleAttempt = randomUUID();
        await runner.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO export_execution_attempts(export_id,attempt_id,source_fingerprint,created_at,leased_until)
            VALUES(${staleId}::uuid,${staleAttempt}::uuid,${'a'.repeat(64)},clock_timestamp()-INTERVAL '2 minutes',clock_timestamp()-INTERVAL '1 minute')`;
          await tx.$executeRaw`UPDATE export_requests SET status='RUNNING' WHERE id=${staleId}::uuid`;
        });
        const restarted = composeProtectedTranscriptExportRuntime(config);
        const inventory = await restarted.reconciliation.listStale(20);
        expect(inventory.items).toEqual([
          {
            exportId: staleId,
            attemptId: staleAttempt,
            leasedUntil: expect.any(String) as unknown,
          },
        ]);
        expect(inventory.next).toBeNull();
        expect((await dispatcher.dispatchPage(20)).offered).toBe(0);
        const redelivery = await queue.add(
          PROTECTED_TRANSCRIPT_EXPORT_JOB,
          { exportId: staleId },
          { jobId: 'protected-export-' + staleId, attempts: 3 },
        );
        await expect(
          redelivery.waitUntilFinished(events, 5000),
        ).rejects.toThrow('protected-export-reconciliation-required');
        const retained = await queue.getJob('protected-export-' + staleId);
        expect(await retained?.getState()).toBe('failed');
        expect(retained?.attemptsMade).toBe(1);
        expect(await redrive.redriveDeferred(staleId)).toBe('NOT_ELIGIBLE');
        const staleUrl = '/exports/' + staleId;
        const staleMetadata = await request(server).get(staleUrl).expect(200);
        expect(staleMetadata.body).toEqual({
          id: staleId,
          status: 'RUNNING',
          expiresAt: null,
        });
        await request(server)
          .get(staleUrl + '/download')
          .expect(404);
        await expect(readFile(join(directory, staleId))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(
          (
            await pool.query<{ count: string }>(
              'SELECT count(*)::text AS count FROM export_download_audit WHERE export_id=$1',
              [staleId],
            )
          ).rows[0]?.count,
        ).toBe('0');
        expect((await restarted.reconciliation.listStale(20)).items).toEqual(
          inventory.items,
        );
        permitted = false;
        await request(server).get(url).expect(404);
        await request(server)
          .get(url + '/download')
          .expect(404);
        permitted = true;
        await pool.query(
          'UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',
          [meetingId, userId],
        );
        await request(server)
          .get(url + '/download')
          .expect(404);
        expect(await count()).toBe('1');
      } catch (error) {
        errors.push(error);
      } finally {
        for (const close of [
          async () => app?.close(),
          async () => worker?.close(),
          async () => events?.close(),
          async () => {
            if (!queue) return;
            if (
              queue.opts.prefix !== prefix ||
              !prefix.startsWith('mw-protected-e2e-')
            )
              throw new Error('Queue fixture ownership mismatch');
            await queue.obliterate({ force: true });
          },
          async () => queue?.close(),
          async () => pool.end(),
          () => database.dispose(),
          async () => {
            if (directory)
              await rm(directory, { recursive: true, force: true });
          },
        ]) {
          try {
            await Promise.resolve(close());
          } catch (error) {
            errors.push(error);
          }
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'Protected export E2E failed');
    },
    SESSION_SETUP_TIMEOUT_MS + 30000,
  );
});

describe('Outbox durable redrive (owned PG and Redis)', () => {
  it(
    'replays a lost publication acknowledgement without creating another job',
    async () => {
      const database = await createIsolatedSessionDatabase();
      const pool = new Pool({
        connectionString: database.connectionString,
        max: 4,
        connectionTimeoutMillis: 2000,
        query_timeout: 10000,
      });
      const prefix = 'mw-outbox-e2e-' + randomUUID();
      const queueName = 'synthetic-outbox';
      let queue: Queue<unknown> | undefined;
      let events: QueueEvents | undefined;
      let consumer: Worker<unknown> | undefined;
      let module: TestingModule | undefined;
      const errors: unknown[] = [];
      try {
        const rawPort = process.env.MEETWISE_E2E_REDIS_PORT;
        const port = Number(rawPort);
        if (!rawPort || !Number.isInteger(port) || port < 1024 || port > 65535)
          throw new Error('Explicit disposable Redis port required');
        const connection = {
          host: '127.0.0.1',
          port,
          connectTimeout: 1000,
          retryStrategy: () => null,
        };
        const eventId = randomUUID();
        const meetingId = randomUUID();
        const runner = transactionRunner(pool);
        await runner.$executeRaw`INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload)
          VALUES(${eventId}::uuid,'meeting.created.v1',${meetingId}::uuid,0,
            jsonb_build_object('meetingId',${meetingId}::text))`;
        const ownedQueue = new Queue<unknown>(queueName, {
          connection,
          prefix,
        });
        queue = ownedQueue;
        events = new QueueEvents(queueName, { connection, prefix });
        await Promise.all([
          ownedQueue.waitUntilReady(),
          events.waitUntilReady(),
        ]);
        let loseAck = true;
        const calls: string[] = [];
        const jobName = 'synthetic-event.v1';
        const config = {
          runner,
          jobName,
          queue: {
            async add(
              name: string,
              data: unknown,
              options?: { jobId?: string },
            ) {
              const job = await ownedQueue.add(name, data, options);
              calls.push(job.id ?? '');
              if (loseAck) throw Error('synthetic lost acknowledgement');
              return { id: job.id ?? '' };
            },
          },
        };
        const start = () =>
          Test.createTestingModule({
            imports: [
              OutboxDispatchModule.registerAsync({ useFactory: () => config }),
            ],
          }).compile();
        const turn = () => ({
          batchLimit: 1,
          leaseSeconds: 2,
          dispatchedAt: new Date().toISOString(),
        });
        module = await start();
        await module.init();
        const first = await module
          .get(OutboxDispatchService)
          .dispatchDueTurn(turn());
        expect(first).toMatchObject({
          kind: 'DISPATCH_TURN',
          dispatched: 0,
          publishFailed: 1,
        });
        expect(await ownedQueue.getWaitingCount()).toBe(1);
        expect(
          (
            await pool.query(
              'SELECT dispatched_at,attempts FROM outbox_events WHERE id=$1',
              [eventId],
            )
          ).rows[0],
        ).toEqual({ dispatched_at: null, attempts: 1 });
        await module.close();
        module = undefined;
        // Restart the dispatch module; its only recovery source is PostgreSQL.
        await pool.query(
          'SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM (locked_until-clock_timestamp())))+0.05) FROM outbox_events WHERE id=$1',
          [eventId],
        );
        loseAck = false;
        module = await start();
        await module.init();
        const recovered = await module
          .get(OutboxDispatchService)
          .dispatchDueTurn(turn());
        expect(recovered).toMatchObject({
          kind: 'DISPATCH_TURN',
          dispatched: 1,
        });
        expect(calls).toEqual([queueJobId(eventId), queueJobId(eventId)]);
        expect(await ownedQueue.getWaitingCount()).toBe(1);
        expect(
          (
            await pool.query(
              'SELECT dispatched_at,attempts,locked_by,locked_until FROM outbox_events WHERE id=$1',
              [eventId],
            )
          ).rows[0],
        ).toEqual({
          dispatched_at: expect.any(Date) as unknown,
          attempts: 2,
          locked_by: null,
          locked_until: null,
        });
        const job = await ownedQueue.getJob(queueJobId(eventId));
        if (!job) throw new Error('Durable outbox job missing');
        expect(job.data).toMatchObject({
          eventId,
          type: 'meeting.created.v1',
          aggregateId: meetingId,
          payload: { meetingId },
        });
        expect(Object.keys((job.data as { payload: object }).payload)).toEqual([
          'meetingId',
        ]);
        let consumed = 0;
        consumer = new Worker<unknown>(
          queueName,
          (delivery) => {
            expect(delivery.id).toBe(queueJobId(eventId));
            consumed++;
            return Promise.resolve();
          },
          { connection, prefix },
        );
        await job.waitUntilFinished(events, 5000);
        expect(consumed).toBe(1);
        expect(await job.getState()).toBe('completed');
        expect(
          (await module.get(OutboxDispatchService).dispatchDueTurn(turn()))
            .kind,
        ).toBe('IDLE');
      } catch (error) {
        errors.push(error);
      } finally {
        for (const close of [
          async () => module?.close(),
          async () => consumer?.close(),
          async () => events?.close(),
          async () => {
            if (!queue) return;
            if (
              queue.opts.prefix !== prefix ||
              !prefix.startsWith('mw-outbox-e2e-')
            )
              throw new Error('Queue fixture ownership mismatch');
            await queue.obliterate({ force: true });
          },
          async () => queue?.close(),
          async () => pool.end(),
          () => database.dispose(),
        ]) {
          try {
            await Promise.resolve(close());
          } catch (error) {
            errors.push(error);
          }
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'Outbox redrive E2E failed');
    },
    SESSION_SETUP_TIMEOUT_MS + 30000,
  );
});
