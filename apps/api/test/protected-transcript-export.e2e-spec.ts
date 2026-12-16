import { BullModule } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaService } from '@meetwise/infrastructure/database';
import { QUEUE_NAMES } from '@meetwise/infrastructure/queue';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../generated/prisma/client';
import cookieParser from 'cookie-parser';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { createHmac, randomUUID } from 'node:crypto';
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
import { VexaWebhookSignatureVerifier } from '../../../libs/meetings/src/infrastructure/capture/vexa-webhook-signature';
import { PostgresVexaCompletionAttestation } from '../../../libs/meetings/src/infrastructure/capture/postgres-vexa-completion-attestation';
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
} from '../../../libs/meetings/src/infrastructure/nest/protected-transcript-export.module';
import { PostgresInitialAnalysisStore } from '../../../libs/meetings/src/infrastructure/analysis/postgres-initial-analysis.store';
import {
  ANALYSIS_EXECUTION_JOB,
  ANALYSIS_EXECUTION_QUEUE,
  AnalysisExecutionDispatcher,
  AnalysisExecutionRedrive,
} from '../../../libs/meetings/src/infrastructure/nest/analysis-execution.module';
import { AnalysisFailureEnvelope } from '../../../libs/meetings/src/infrastructure/analysis/analysis-failure-envelope';
import { AnalysisContentEnvelope } from '../../../libs/meetings/src/infrastructure/analysis/analysis-content-envelope';
import { PostgresAnalysisOutputContentStore } from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-content.store';
import { PostgresAnalysisOutputAdmission } from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-admission';
import { ProtectedReviewContent } from '../../../libs/meetings/src/infrastructure/analysis/protected-review-content';
import { ReviewRejectionEnvelope } from '../../../libs/meetings/src/infrastructure/analysis/review-rejection-envelope';
import { ReviewRevisionEnvelope } from '../../../libs/meetings/src/infrastructure/analysis/review-revision-envelope';
import { ProtectedExecutionAdmission } from '../../../libs/external-actions/src/infrastructure/protected-execution-admission';
import { BoundIssueProviderRegistry } from '../../../libs/external-actions/src/infrastructure/bound-issue-provider';
import { PostgresExternalExecutionStore } from '../../../libs/external-actions/src/infrastructure/postgres-external-execution.store';
import {
  EXTERNAL_EXECUTION_JOB,
  EXTERNAL_EXECUTION_QUEUE,
  ExternalExecutionDispatcher,
} from '../../../libs/external-actions/src/infrastructure/nest/external-execution.module';
import { PostgresTranscriptExportSnapshot } from '../../../libs/meetings/src/infrastructure/export/postgres-transcript-export-snapshot';
import { composeGeminiAnalysisRuntime } from '../../../libs/meetings/src/infrastructure/analysis/compose-gemini-analysis-runtime';
import { ApiModule } from '../src/api.module';
import { GlobalExceptionFilter } from '../src/filters/global-exception.filter';
import { PasswordHasherService } from '../src/modules/auth/services/password-hasher.service';
import { TranscriptWorkerModule } from '../../worker/src/transcript-worker.module';
import { Phase7RuntimeModule } from '../../worker/src/phase7-runtime.module';
import { verifyExecutionHttpRecovery } from './execution-http-recovery';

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

describe('Protected transcript HTTP to worker (owned PG and Redis)', () => {
  it(
    'ingests a durable transcript, authenticates, dispatches and audits a protected export; rechecks revocation',
    async () => {
      const database = await createIsolatedSessionDatabase();
      const pool = new Pool({
        connectionString: database.connectionString,
        application_name: 'mw-protected-export-' + randomUUID(),
        max: 8,
        connectionTimeoutMillis: 2000,
        query_timeout: 10000,
      });
      const prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: database.connectionString }),
      });
      let directory: string | undefined;
      let transcriptWorker: TestingModule | undefined;
      let transcriptQueue: Queue<unknown> | undefined;
      let transcriptEvents: QueueEvents | undefined;
      let outboxQueue: Queue<unknown> | undefined;
      let analysisQueue: Queue<unknown> | undefined;
      let analysisEvents: QueueEvents | undefined;
      let executionQueue: Queue<unknown> | undefined;
      let executionEvents: QueueEvents | undefined;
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
        const issueQueue = new Queue<unknown>(EXTERNAL_EXECUTION_QUEUE, {
          connection,
          prefix,
        });
        executionQueue = issueQueue;
        const userId = randomUUID();
        const approverId = randomUUID();
        const approverEmail = approverId + '@example.invalid';
        const reviewerId = randomUUID();
        const reviewerEmail = reviewerId + '@example.invalid';
        const operatorId = randomUUID();
        const operatorEmail = operatorId + '@example.invalid';
        const routeId = randomUUID();
        const connectionId = randomUUID();
        const departmentId = randomUUID();
        const meetingId = randomUUID();
        const botId = randomUUID();
        const eventId = randomUUID();
        const completionId = randomUUID();
        const email = userId + '@example.invalid';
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
        const vexaConnectionId = randomUUID();
        const captureMeetingId = randomUUID();
        const captureBotId = randomUUID();
        const webhookSecret = Buffer.alloc(32, 84);
        let captureConsent = true;
        const completion = encryption.seal(
          JSON.stringify({ kind: 'PROVIDER_COMPLETION' }),
          {
            recordId: completionId,
            purpose: 'transcript-inbox',
            meetingId,
            botSessionId: botId,
          },
        );
        await runner.$transaction(async (tx) => {
          await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
          await tx.$executeRaw`INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES(${userId}::uuid,${email},'Synthetic member','MEMBER','unusable',clock_timestamp())`;
          await tx.$executeRaw`INSERT INTO departments(id,kind,status) VALUES(${departmentId}::uuid,'TECH','ACTIVE')`;
          await tx.$executeRaw`INSERT INTO department_memberships(id,department_id,user_id,role) VALUES(${randomUUID()}::uuid,${departmentId}::uuid,${userId}::uuid,'MEMBER')`;
          await tx.$executeRaw`INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle) VALUES(${meetingId}::uuid,'TECH',${departmentId}::uuid,'PRIVATE','Synthetic meeting',${userId}::uuid,${userId}::uuid,'IN_PROGRESS')`;
          await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES(${meetingId}::uuid,${userId}::uuid,'MEETING_ADMIN',true)`;
          await tx.$executeRaw`INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES(${approverId}::uuid,${approverEmail},'Synthetic approver','MEMBER','unusable',clock_timestamp())`;
          await tx.$executeRaw`INSERT INTO department_memberships(id,department_id,user_id,role,can_approve_meetings) VALUES(${randomUUID()}::uuid,${departmentId}::uuid,${approverId}::uuid,'MEMBER',true)`;
          await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES(${meetingId}::uuid,${approverId}::uuid,'APPROVER',true)`;
          await tx.$executeRaw`INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES(${reviewerId}::uuid,${reviewerEmail},'Synthetic reviewer','MEMBER','unusable',clock_timestamp())`;
          await tx.$executeRaw`INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES(${operatorId}::uuid,${operatorEmail},'Synthetic operator','MEMBER','unusable',clock_timestamp())`;
          await tx.$executeRaw`INSERT INTO department_memberships(id,department_id,user_id,role) VALUES(${randomUUID()}::uuid,${departmentId}::uuid,${operatorId}::uuid,'ADMIN')`;
          await tx.$executeRaw`INSERT INTO department_memberships(id,department_id,user_id,role) VALUES(${randomUUID()}::uuid,${departmentId}::uuid,${reviewerId}::uuid,'MEMBER')`;
          await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES(${meetingId}::uuid,${reviewerId}::uuid,'REVIEWER',true)`;
          await tx.$executeRaw`INSERT INTO external_execution_routes(id,department_id,connection_id,destination,target_key,enabled) VALUES(${routeId}::uuid,${departmentId}::uuid,${connectionId}::uuid,'github','fixture/repo',true)`;
          await tx.$executeRaw`INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES(${botId}::uuid,${meetingId}::uuid,0)`;
          await tx.$executeRaw`INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event,created_at) VALUES(${eventId}::uuid,${meetingId}::uuid,${botId}::uuid,'synthetic',${eventId},clock_timestamp(),'test',${JSON.stringify(encrypted)}::jsonb,clock_timestamp()-INTERVAL '1 second')`;
          await tx.$executeRaw`INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES(${completionId}::uuid,${meetingId}::uuid,${botId}::uuid,'synthetic',${completionId},clock_timestamp(),'test',${JSON.stringify(completion)}::jsonb)`;
        });
        const inboxQueue = new Queue<unknown>(QUEUE_NAMES.TRANSCRIPT, {
          connection,
          prefix,
        });
        transcriptQueue = inboxQueue;
        const inboxEvents = new QueueEvents(QUEUE_NAMES.TRANSCRIPT, {
          connection,
          prefix,
        });
        transcriptEvents = inboxEvents;
        await Promise.all([
          inboxQueue.waitUntilReady(),
          inboxEvents.waitUntilReady(),
        ]);
        const transcriptBinding = {
          database: prisma,
          encryption,
          intervalMs: 60000,
        };
        expect(await inboxQueue.getWaitingCount()).toBe(0);
        transcriptWorker = await Test.createTestingModule({
          imports: [
            BullModule.forRoot({ connection, prefix }),
            TranscriptWorkerModule.registerAsync({
              useFactory: () => transcriptBinding,
            }),
          ],
        }).compile();
        await transcriptWorker.init();
        const waitForInboxJob = async (id: string) => {
          const deadline = Date.now() + 5000;
          let job = await inboxQueue.getJob('transcript-' + id);
          while (!job && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            job = await inboxQueue.getJob('transcript-' + id);
          }
          if (!job) throw new Error('Durable transcript inbox not dispatched');
          expect(job.data).toEqual({ eventId: id });
          await job.waitUntilFinished(inboxEvents, 5000);
          return job;
        };
        const ingested = await waitForInboxJob(eventId);
        await waitForInboxJob(completionId);
        // Redis job loss must not duplicate a committed segment.
        await ingested.remove();
        const replay = await inboxQueue.add(
          'ingest-inbox.v1',
          { eventId },
          { jobId: 'transcript-' + eventId },
        );
        await replay.waitUntilFinished(inboxEvents, 5000);
        const rows = await pool.query<{
          transcriptId: string;
          segmentId: string;
          revision: number;
          snapshotHash: string;
        }>(
          'SELECT t.id AS "transcriptId",s.segment_id AS "segmentId",t.revision,t.snapshot_hash AS "snapshotHash" FROM transcripts t JOIN transcript_revision_segments s ON s.transcript_id=t.id WHERE t.meeting_id=$1 AND t.state=\'COMPLETE\'',
          [meetingId],
        );
        expect(rows.rows).toHaveLength(1);
        const { transcriptId, segmentId, revision, snapshotHash } =
          rows.rows[0];
        expect(revision).toBe(1);
        expect(snapshotHash).toMatch(/^[a-f0-9]{64}$/);
        expect(
          (
            await pool.query<{ count: string }>(
              'SELECT count(*)::text AS count FROM transcript_inbox_receipts',
            )
          ).rows[0]?.count,
        ).toBe('2');
        const readiness = await pool.query<{ id: string; payload: unknown }>(
          "SELECT id,payload FROM outbox_events WHERE type='transcript.revision_ready.v1' AND aggregate_id=$1",
          [meetingId],
        );
        expect(readiness.rows).toHaveLength(1);
        expect(readiness.rows[0].payload).toEqual({
          meetingId,
          transcriptId,
          revision,
        });
        await transcriptWorker.close();
        transcriptWorker = undefined;
        const pin = { meetingId, transcriptId, revision, snapshotHash };
        let permitted = true;
        let expiryAvailable = true;
        let reviewAllowed = true;
        let duplicateComplete = false;
        let forcedDuplicateBlockId: string | null = null;
        let bulkDuplicateBlockedId: string | null = null;
        const reviewContentStore = new PostgresAnalysisOutputContentStore(
          runner,
          new AnalysisContentEnvelope(
            {
              activeVersion: () => 'test-output',
              keyFor: () => Buffer.alloc(32, 57),
            },
            16384,
          ),
        );
        const reviewSnapshot = new PostgresTranscriptExportSnapshot(
          encryption,
          4096,
        );
        const reviewResolver = new PostgresAnalysisOutputAdmission(
          reviewContentStore,
          {
            schemaVersion: 'test-schema',
            allowedKinds: ['DECISION', 'ACTION_ITEM'],
            maxItems: 10,
            maxEvidencePerItem: 5,
            maxTextBytes: 4096,
            async readSource(read, identity) {
              if (
                !reviewAllowed ||
                identity.meetingId !== pin.meetingId ||
                identity.transcriptId !== pin.transcriptId ||
                identity.transcriptRevision !== pin.revision ||
                identity.snapshotHash !== pin.snapshotHash
              )
                return null;
              const snapshot = await reviewSnapshot.read(read, pin);
              if (!snapshot) return null;
              return snapshot.rows.map((row) => {
                if (
                  typeof row.segmentId !== 'string' ||
                  typeof row.text !== 'string'
                )
                  throw new Error('Synthetic source row invalid');
                return { segmentId: row.segmentId, text: row.text };
              });
            },
          },
        );
        const revisionEnvelope = new ReviewRevisionEnvelope(
          {
            activeVersion: () => 'test-revision',
            keyFor: () => Buffer.alloc(32, 78),
          },
          32768,
        );
        const protectedReviewContent = new ProtectedReviewContent(
          reviewContentStore,
          reviewResolver,
          Buffer.alloc(32, 75),
          revisionEnvelope,
        );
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
            ApiModule.registerPhase7(
              {
                useFactory: () => ({
                  ...config,
                  selectPin: (actor, requestedMeetingId) =>
                    Promise.resolve(
                      actor.id === userId && requestedMeetingId === meetingId
                        ? pin
                        : null,
                    ),
                }),
              },
              {
                useFactory: () => ({
                  runner,
                  content: protectedReviewContent,
                  bulk: {
                    key: Buffer.alloc(32, 79),
                    ttlMs: 120000,
                    scope: {
                      authorize: (_read, actor) =>
                        Promise.resolve(
                          reviewAllowed &&
                            actor.actorId === approverId &&
                            actor.meetingId === meetingId,
                        ),
                      duplicateReady: (_read, item) =>
                        Promise.resolve(
                          duplicateComplete &&
                            item.itemId !== bulkDuplicateBlockedId,
                        ),
                    },
                  },
                  edit: {
                    envelope: revisionEnvelope,
                    maxTextBytes: 4096,
                    validation: {
                      validate: (_read, original, proposed) =>
                        Promise.resolve(
                          original.kind === 'ACTION_ITEM' &&
                            proposed.title.startsWith(marker) &&
                            proposed.body === marker,
                        ),
                    },
                  },
                  rejection: {
                    envelope: new ReviewRejectionEnvelope(
                      {
                        activeVersion: () => 'test-rejection',
                        keyFor: () => Buffer.alloc(32, 77),
                      },
                      4096,
                    ),
                    maxReasonBytes: 4096,
                  },
                  policy: {
                    authorize: (_read, context) =>
                      Promise.resolve(
                        reviewAllowed &&
                          (context.actorId === approverId ||
                            context.actorId === reviewerId) &&
                          context.meetingId === meetingId,
                      ),
                    duplicateComplete: (_read, command) =>
                      Promise.resolve(
                        duplicateComplete &&
                          command.itemId !== forcedDuplicateBlockId,
                      ),
                  },
                }),
              },
              {
                useFactory: () => ({
                  connections: [
                    {
                      connectionId: vexaConnectionId,
                      receiver: new PostgresVexaCompletionAttestation(
                        runner,
                        new VexaWebhookSignatureVerifier(
                          vexaConnectionId,
                          webhookSecret,
                          300,
                          8192,
                        ),
                        vexaConnectionId,
                        7,
                        'customer',
                        {
                          authorize: (_read, session, connection) =>
                            Promise.resolve(
                              captureConsent &&
                                session.meetingId === captureMeetingId &&
                                session.botSessionId === captureBotId &&
                                connection === vexaConnectionId,
                            ),
                        },
                      ),
                    },
                  ],
                }),
              },
            ),
          ],
        })
          .overrideProvider(PrismaService)
          .useValue(prisma)
          .compile();
        app = module.createNestApplication({ rawBody: true });
        app.useLogger(false);
        app.use(cookieParser());
        app.useGlobalFilters(new GlobalExceptionFilter());
        await app.init();
        const server = app.getHttpServer() as Server;
        const webhookUrl = '/webhooks/vexa/' + vexaConnectionId;
        const signedAt = Math.floor(Date.now() / 1000);
        const webhookBody = JSON.stringify({
          event_id: 'evt_' + 'a'.repeat(32),
          event_type: 'meeting.completed',
          api_version: '2026-03-01',
          created_at: new Date(signedAt * 1000).toISOString(),
          data: {
            meeting: {
              id: 321,
              user_id: 7,
              platform: 'google_meet',
              native_meeting_id: 'abc-defg-hij',
              status: 'completed',
              service_provenance: {
                bot_admitted_at: new Date((signedAt - 60) * 1000).toISOString(),
                bot_departed_at: new Date((signedAt - 1) * 1000).toISOString(),
                bot_outcome: 'served',
                transcription_provider: 'customer',
                transcription_outcome: 'served',
                lifecycle_contract_version: '2026-07-28',
              },
              data: { title: 'Private synthetic webhook metadata' },
            },
          },
        });
        const signature =
          'sha256=' +
          createHmac('sha256', webhookSecret)
            .update(String(signedAt) + '.')
            .update(webhookBody)
            .digest('hex');
        const deliver = (raw = webhookBody, mac = signature) =>
          request(server)
            .post(webhookUrl)
            .set('Content-Type', 'application/json')
            .set('X-Webhook-Timestamp', String(signedAt))
            .set('X-Webhook-Signature', mac)
            .send(raw);
        await deliver(webhookBody + ' ').expect(401);
        await deliver(webhookBody, 'sha256=' + '0'.repeat(64)).expect(401);
        await deliver().expect(503);
        await runner.$transaction(async (tx) => {
          await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
          await tx.$executeRaw`INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES(${captureMeetingId}::uuid,'GENERAL','COMPANY','Synthetic capture',${userId}::uuid,${userId}::uuid,'ENDED',1)`;
          await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role) VALUES(${captureMeetingId}::uuid,${userId}::uuid,'MEETING_ADMIN')`;
          await tx.$executeRaw`INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES(${captureBotId}::uuid,${captureMeetingId}::uuid,1)`;
          await tx.$executeRaw`INSERT INTO vexa_capture_dispatches(bot_session_id,meeting_id,schedule_version,connection_id,native_meeting_id,attempt,request_hash) VALUES(${captureBotId}::uuid,${captureMeetingId}::uuid,1,${vexaConnectionId}::uuid,'abc-defg-hij',1,${'b'.repeat(64)})`;
          await tx.$executeRaw`UPDATE vexa_capture_dispatches SET state='BOUND',provider_meeting_id=321,observation='ADMITTED',settled_at=clock_timestamp() WHERE bot_session_id=${captureBotId}::uuid`;
        });
        captureConsent = false;
        await deliver().expect(401);
        captureConsent = true;
        await deliver().expect(204);
        await deliver().expect(204);
        const attestations = await pool.query(
          'SELECT bot_session_id,event_hash FROM vexa_completion_attestations WHERE bot_session_id=$1',
          [captureBotId],
        );
        expect(attestations.rows).toHaveLength(1);
        expect(JSON.stringify(attestations.rows)).not.toContain(
          'Private synthetic webhook metadata',
        );
        const password = 'Synthetic-protected-export-password-482!';
        const hash = await app.get(PasswordHasherService).hash(password);
        await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [
          hash,
          userId,
        ]);
        await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [
          hash,
          approverId,
        ]);
        await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [
          hash,
          reviewerId,
        ]);
        await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [
          hash,
          operatorId,
        ]);
        const origin = 'http://127.0.0.1:1';
        const login = await request(server)
          .post('/auth/login')
          .set('Origin', origin)
          .send({ email, password })
          .expect(200);
        const values: unknown = login.headers['set-cookie'];
        if (
          !Array.isArray(values) ||
          !values.every((value) => typeof value === 'string')
        )
          throw new Error('Synthetic session cookies unavailable');
        const cookies = values.map((value: string) => value.split(';')[0]);
        const authenticated = {
          get: (path: string) =>
            request(server).get(path).set('Cookie', cookies),
          post: (path: string) =>
            request(server)
              .post(path)
              .set('Cookie', cookies)
              .set('Origin', origin),
        };
        await request(server)
          .post('/meetings/' + meetingId + '/exports')
          .send({ content: 'TRANSCRIPT', format: 'JSON' })
          .expect(401);
        const key = randomUUID();
        const submit = () =>
          authenticated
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
        await authenticated.get(url + '/download').expect(404);
        expect(await queue.getWaitingCount()).toBe(0);
        // The durable request is committed while no worker exists. Start a
        // separate Nest context and let its configured pump discover the work.
        const eventQueue = new Queue<unknown>('phase7-outbox', {
          connection,
          prefix,
        });
        outboxQueue = eventQueue;
        const modelQueue = new Queue<unknown>(ANALYSIS_EXECUTION_QUEUE, {
          connection,
          prefix,
        });
        analysisQueue = modelQueue;
        const modelEvents = new QueueEvents(ANALYSIS_EXECUTION_QUEUE, {
          connection,
          prefix,
        });
        analysisEvents = modelEvents;
        await Promise.all([
          modelQueue.waitUntilReady(),
          modelEvents.waitUntilReady(),
        ]);
        const issueEvents = new QueueEvents(EXTERNAL_EXECUTION_QUEUE, {
          connection,
          prefix,
        });
        executionEvents = issueEvents;
        await Promise.all([
          issueQueue.waitUntilReady(),
          issueEvents.waitUntilReady(),
        ]);
        const issueDispatch = { pageSize: 20, intervalMs: 60000 };
        let executionAllowed = false;
        let issueCalls = 0;
        const providers = new BoundIssueProviderRegistry(
          [
            {
              routeId,
              connectionId,
              departmentId,
              config: {
                destination: 'github',
                targetKey: 'fixture/repo',
                token: 'fixture-not-real',
                creatorId: '123',
                apiVersion: '2026-03-10',
                correlationKey: Buffer.alloc(32, 76),
                timeoutMs: 5000,
                maxRequestBytes: 16384,
                maxResponseBytes: 16384,
              },
            },
          ],
          (url, init) => {
            issueCalls++;
            expect(url).toBe(
              'https://api.github.com/repos/fixture/repo/issues',
            );
            expect(init?.method).toBe('POST');
            if (typeof init?.body !== 'string')
              throw new Error('Synthetic issue body missing');
            const body = JSON.parse(init.body) as {
              title: string;
              body: string;
            };
            expect(body.title).toBe(marker + ' revised twice');
            expect(body.body).toMatch(
              /^synthetic protected transcript\n\nmeetwise-execution:[a-f0-9]{64}$/,
            );
            if (issueCalls === 1)
              return Promise.reject(new Error('Synthetic ambiguous timeout'));
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  number: 42,
                  body: body.body,
                  user: { id: 123 },
                  html_url: 'https://github.com/fixture/repo/issues/42',
                }),
                { status: 201 },
              ),
            );
          },
        );
        let modelCalls = 0;
        let failBeforeClaim = true;
        let allowAnalysis = false;
        const checkedPurposes: string[] = [];
        const analysisBindings = composeGeminiAnalysisRuntime(
          {
            runner: {
              ...runner,
              $queryRaw(query, ...values) {
                if (failBeforeClaim && query.join('').includes('AS "active"')) {
                  failBeforeClaim = false;
                  return Promise.reject(new Error('Synthetic SQL outage'));
                }
                return runner.$queryRaw(query, ...values);
              },
            },
            authority: {
              authorize(_read, source, purpose) {
                checkedPurposes.push(purpose);
                expect(source).toEqual(pin);
                return Promise.resolve(allowAnalysis);
              },
            },
            transcriptEncryption: encryption,
            maxTranscriptBytes: 4096,
            contentEnvelope: new AnalysisContentEnvelope(
              {
                activeVersion: () => 'test-output',
                keyFor: () => Buffer.alloc(32, 57),
              },
              16384,
            ),
            failureEnvelope: new AnalysisFailureEnvelope(
              {
                activeVersion: () => 'test-analysis',
                keyFor: () => Buffer.alloc(32, 56),
              },
              4096,
            ),
            model: {
              apiKey: 'fixture-key-not-real',
              modelId: 'gemini-fixture',
              templateVersion: 'test-template',
              promptVersion: 'test-prompt',
              schemaVersion: 'test-schema',
              allowedKinds: ['DECISION', 'ACTION_ITEM'],
              maxItems: 10,
              maxEvidencePerItem: 5,
              maxOutputTokens: 1024,
              maxRequestBytes: 16384,
              maxResponseBytes: 16384,
              timeoutMs: 5000,
            },
            analysisLanguage: 'en',
            maxTextBytes: 4096,
            leaseSeconds: 60,
          },
          (url, init) => {
            modelCalls++;
            expect(url).toBe(
              'https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:generateContent',
            );
            expect(init?.redirect).toBe('error');
            if (typeof init?.body !== 'string')
              throw new Error('Fixture Gemini request body unavailable');
            const body: unknown = JSON.parse(init.body);
            expect(body).toMatchObject({
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: JSON.stringify({
                        segments: [{ segmentId, text: marker }],
                      }),
                    },
                  ],
                },
              ],
            });
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  candidates: [
                    {
                      finishReason: 'STOP',
                      content: {
                        parts: [
                          {
                            text: JSON.stringify({
                              items: [
                                {
                                  kind: 'DECISION',
                                  title: marker,
                                  body: marker,
                                  evidence: [{ segmentId, quote: marker }],
                                },
                                {
                                  kind: 'ACTION_ITEM',
                                  title: marker + ' action',
                                  body: marker,
                                  evidence: [{ segmentId, quote: marker }],
                                },
                                {
                                  kind: 'ACTION_ITEM',
                                  title: marker + ' rejected',
                                  body: marker,
                                  evidence: [{ segmentId, quote: marker }],
                                },
                                {
                                  kind: 'ACTION_ITEM',
                                  title: marker + ' bulk one',
                                  body: marker,
                                  evidence: [{ segmentId, quote: marker }],
                                },
                                {
                                  kind: 'ACTION_ITEM',
                                  title: marker + ' bulk two',
                                  body: marker,
                                  evidence: [{ segmentId, quote: marker }],
                                },
                              ],
                            }),
                          },
                        ],
                      },
                    },
                  ],
                }),
              ),
            );
          },
        );
        worker = await Test.createTestingModule({
          imports: [
            BullModule.forRoot({ connection, prefix }),
            Phase7RuntimeModule.register({
              transcript: { useFactory: () => transcriptBinding },
              initialAnalysis: {
                useFactory: () => analysisBindings.initialAnalysis,
              },
              analysisExecution: {
                useFactory: () => ({
                  ...analysisBindings.analysisExecution,
                  dispatch: { pageSize: 20, intervalMs: 60000 },
                }),
              },
              externalExecution: {
                useFactory: () => ({
                  runner,
                  admission: new ProtectedExecutionAdmission(
                    protectedReviewContent,
                    {
                      authorize: (_read, identity) =>
                        Promise.resolve(
                          executionAllowed &&
                            identity.routeId === routeId &&
                            identity.connectionId === connectionId &&
                            identity.departmentId === departmentId &&
                            identity.meetingId === meetingId &&
                            providers.select(identity) !== null,
                        ),
                    },
                  ),
                  providers,
                  leaseSeconds: 60,
                  maxAttempts: 3,
                  dispatch: issueDispatch,
                }),
              },
              protectedExport: {
                useFactory: () => ({
                  ...config,
                  dispatch: { pageSize: 20, intervalMs: 60000 },
                }),
              },
              notification: {
                useFactory: () => ({
                  runner,
                  transporter: {
                    sendMail: () =>
                      Promise.reject(new Error('Unexpected SMTP send')),
                  },
                  fromAddress: 'fixture@example.invalid',
                  retryPolicy: null,
                }),
              },
              outbox: {
                useFactory: () => ({
                  runner,
                  queue: eventQueue,
                  jobName: 'dispatch.v1',
                  dispatch: {
                    batchLimit: 20,
                    leaseSeconds: 60,
                    intervalMs: 60000,
                  },
                }),
              },
            }),
          ],
        }).compile();
        await worker.init();
        const readyEventId = readiness.rows[0].id;
        const publishDeadline = Date.now() + 5000;
        let wakeup = await eventQueue.getJob(queueJobId(readyEventId));
        while (!wakeup && Date.now() < publishDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          wakeup = await eventQueue.getJob(queueJobId(readyEventId));
        }
        if (!wakeup) throw new Error('Readiness outbox not dispatched');
        expect(JSON.stringify(wakeup.data)).not.toContain(marker);
        const analysis = worker.get(PostgresInitialAnalysisStore);
        expect(await analysis.consume(readyEventId)).toEqual({
          kind: 'REFUSED',
        });
        allowAnalysis = true;
        const admissions = await Promise.all([
          analysis.consume(readyEventId),
          analysis.consume(readyEventId),
        ]);
        expect(admissions.map((result) => result.kind).sort()).toEqual([
          'CREATED',
          'REPLAYED',
        ]);
        const created = admissions.find((result) => result.kind === 'CREATED');
        if (!created || created.kind !== 'CREATED')
          throw new Error('Initial analysis run unavailable');
        const runId = created.runId;
        expect(
          (
            await pool.query(
              'SELECT id,state,version,repair_count FROM analysis_runs WHERE meeting_id=$1',
              [meetingId],
            )
          ).rows,
        ).toEqual([
          { id: runId, state: 'QUEUED', version: 0, repair_count: 0 },
        ]);
        expect(
          (
            await pool.query(
              "SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND type='analysis.requested.v1'",
              [runId],
            )
          ).rows,
        ).toEqual([{ payload: { runId } }]);
        expect(await analysis.consume(readyEventId)).toEqual({
          kind: 'REPLAYED',
          runId,
        });

        await worker.get(AnalysisExecutionDispatcher).runOnce();
        const analysisJob = await modelQueue.getJob('analysis-run-' + runId);
        if (!analysisJob) throw new Error('Analysis wake-up missing');
        expect(analysisJob.name).toBe(ANALYSIS_EXECUTION_JOB);
        expect(analysisJob.data).toEqual({ runId });
        await expect(
          analysisJob.waitUntilFinished(modelEvents, 5000),
        ).rejects.toThrow('analysis-runtime-unavailable');
        expect(modelCalls).toBe(0);
        expect(
          (
            await pool.query(
              'SELECT state,version,attempt_id FROM analysis_runs WHERE id=$1',
              [runId],
            )
          ).rows,
        ).toEqual([{ state: 'QUEUED', version: 0, attempt_id: null }]);
        const analysisRedrive = worker.get(AnalysisExecutionRedrive);
        expect(await analysisRedrive.redriveUnclaimed(randomUUID())).toBe(
          'NOT_ELIGIBLE',
        );
        expect(await analysisRedrive.redriveUnclaimed(runId)).toBe('OFFERED');
        const retriedAnalysis = await modelQueue.getJob(
          'analysis-run-' + runId,
        );
        if (!retriedAnalysis) throw new Error('Analysis recovery job missing');
        await retriedAnalysis.waitUntilFinished(modelEvents, 5000);
        expect(await analysisRedrive.redriveUnclaimed(runId)).toBe(
          'NOT_ELIGIBLE',
        );
        expect(modelCalls).toBe(1);
        expect(checkedPurposes).toEqual(
          expect.arrayContaining(['ADMIT', 'MODEL', 'SETTLE']),
        );
        expect(
          (
            await pool.query(
              'SELECT state,version,repair_count FROM analysis_runs WHERE id=$1',
              [runId],
            )
          ).rows,
        ).toEqual([{ state: 'VALIDATED', version: 2, repair_count: 0 }]);
        expect(
          (
            await pool.query(
              'SELECT status FROM analysis_items WHERE run_id=$1',
              [runId],
            )
          ).rows,
        ).toEqual([
          { status: 'PENDING' },
          { status: 'PENDING' },
          { status: 'PENDING' },
          { status: 'PENDING' },
          { status: 'PENDING' },
        ]);
        const encryptedOutput = await pool.query<{ purpose: string }>(
          'SELECT purpose,encrypted_content FROM analysis_output_contents WHERE run_id=$1 ORDER BY purpose',
          [runId],
        );
        expect(encryptedOutput.rows.map((row) => row.purpose)).toEqual([
          'BODY',
          'BODY',
          'BODY',
          'BODY',
          'BODY',
          'MANIFEST',
          'QUOTE',
          'QUOTE',
          'QUOTE',
          'QUOTE',
          'QUOTE',
          'TITLE',
          'TITLE',
          'TITLE',
          'TITLE',
          'TITLE',
        ]);
        expect(JSON.stringify(encryptedOutput.rows)).not.toContain(marker);
        const itemRows = await pool.query<{ id: string; kind: string }>(
          'SELECT id,kind FROM analysis_items WHERE run_id=$1',
          [runId],
        );
        const itemId = itemRows.rows.find((row) => row.kind === 'DECISION')?.id;
        const actionIds = itemRows.rows
          .filter((row) => row.kind === 'ACTION_ITEM')
          .map((row) => row.id);
        if (!itemId || actionIds.length !== 4)
          throw new Error('Synthetic review items missing');
        const reviewUrl =
          '/meetings/' + meetingId + '/analysis/items/' + itemId;
        await authenticated.get(reviewUrl).expect(404);
        await authenticated
          .post(reviewUrl + '/approve')
          .set('Idempotency-Key', randomUUID())
          .send({ choice: 'KEEP_INTERNAL', expectedVersion: 0 })
          .expect(404);
        const approverLogin = await request(server)
          .post('/auth/login')
          .set('Origin', origin)
          .send({ email: approverEmail, password })
          .expect(200);
        const approverValues: unknown = approverLogin.headers['set-cookie'];
        if (
          !Array.isArray(approverValues) ||
          !approverValues.every((value) => typeof value === 'string')
        )
          throw new Error('Synthetic approver cookies unavailable');
        const approverCookies = approverValues.map(
          (value: string) => value.split(';')[0],
        );
        const reviewGet = () =>
          request(server).get(reviewUrl).set('Cookie', approverCookies);
        const reviewKey = randomUUID();
        const approve = (body: object) =>
          request(server)
            .post(reviewUrl + '/approve')
            .set('Cookie', approverCookies)
            .set('Origin', origin)
            .set('Idempotency-Key', reviewKey)
            .send(body);
        const detail = await reviewGet().expect(200);
        expect(detail.headers['cache-control']).toBe('no-store');
        expect(detail.body).toEqual({
          id: itemId,
          version: 0,
          kind: 'DECISION',
          status: 'PENDING',
          title: marker,
          body: marker,
          externalSpeakerOnly: false,
          evidence: [{ segmentId, quote: marker, speaker: null }],
        });
        const approval = { choice: 'KEEP_INTERNAL', expectedVersion: 0 };
        await approve({ ...approval, actorId: userId }).expect(400);
        await approve(approval).expect(409);
        duplicateComplete = true;
        await approve({ ...approval, expectedVersion: 1 }).expect(409);
        const approved = await approve(approval).expect(200);
        expect(approved.body).toMatchObject({
          kind: 'APPROVED',
          approvalId: expect.any(String) as unknown,
          snapshotId: expect.any(String) as unknown,
        });
        expect((await approve(approval).expect(200)).body).toMatchObject({
          ...(approved.body as object),
          kind: 'REPLAYED',
        });
        expect((await reviewGet().expect(200)).body).toMatchObject({
          status: 'APPROVED',
        });
        let actionId: string | undefined;
        let rejectedId: string | undefined;
        const bulkIds: string[] = [];
        for (const id of actionIds) {
          const response = await request(server)
            .get('/meetings/' + meetingId + '/analysis/items/' + id)
            .set('Cookie', approverCookies)
            .expect(200);
          const title = (response.body as { title: string }).title;
          if (title === marker + ' action') actionId = id;
          if (title === marker + ' rejected') rejectedId = id;
          if (title.startsWith(marker + ' bulk ')) bulkIds.push(id);
        }
        bulkIds.sort();
        if (!actionId || !rejectedId || bulkIds.length !== 2)
          throw new Error('Review fixtures missing');
        const rejectUrl =
          '/meetings/' +
          meetingId +
          '/analysis/items/' +
          rejectedId +
          '/reject';
        const reject = (reason: string, expectedVersion = 0) =>
          request(server)
            .post(rejectUrl)
            .set('Cookie', approverCookies)
            .set('Origin', origin)
            .send({ reason, expectedVersion });
        const rejectionReason = 'Synthetic confidential rejection reason';
        await authenticated
          .post(rejectUrl)
          .send({ reason: rejectionReason, expectedVersion: 0 })
          .expect(404);
        await reject(rejectionReason, 1).expect(409);
        const rejected = await reject(rejectionReason).expect(200);
        expect(rejected.body).toMatchObject({ kind: 'REJECTED' });
        expect((await reject(rejectionReason).expect(200)).body).toMatchObject({
          ...(rejected.body as object),
          kind: 'REPLAYED',
        });
        await reject('different reason').expect(409);
        const reasons = await pool.query(
          'SELECT encrypted_reason FROM review_rejection_contents',
        );
        expect(reasons.rows).toHaveLength(1);
        expect(JSON.stringify(reasons.rows)).not.toContain(rejectionReason);
        const actionUrl =
          '/meetings/' + meetingId + '/analysis/items/' + actionId + '/approve';
        const reviewerLogin = await request(server)
          .post('/auth/login')
          .set('Origin', origin)
          .send({ email: reviewerEmail, password })
          .expect(200);
        const reviewerValues: unknown = reviewerLogin.headers['set-cookie'];
        if (
          !Array.isArray(reviewerValues) ||
          !reviewerValues.every((value) => typeof value === 'string')
        )
          throw new Error('Synthetic reviewer cookies unavailable');
        const reviewerCookies = reviewerValues.map(
          (value: string) => value.split(';')[0],
        );
        const editUrl = actionUrl.slice(0, -'/approve'.length) + '/edit';
        const edit = (title: string, expectedVersion: number, body = marker) =>
          request(server)
            .post(editUrl)
            .set('Cookie', reviewerCookies)
            .set('Origin', origin)
            .send({ title, body, expectedVersion });
        await authenticated
          .post(editUrl)
          .send({ title: marker, body: marker, expectedVersion: 0 })
          .expect(404);
        await edit('invalid title', 0).expect(409);
        await edit(marker + ' revised', 1).expect(409);
        const firstEdit = await edit(marker + ' revised', 0).expect(200);
        expect(firstEdit.body).toMatchObject({ itemId: actionId, version: 1 });
        await edit(marker + ' revised twice', 0).expect(409);
        await edit(marker + ' revised twice', 1).expect(200);
        const revised = await request(server)
          .get(actionUrl.slice(0, -'/approve'.length))
          .set('Cookie', approverCookies)
          .expect(200);
        expect(revised.body).toMatchObject({
          version: 2,
          title: marker + ' revised twice',
          body: marker,
          evidence: [{ segmentId, quote: marker }],
        });
        const revisions = await pool.query(
          'SELECT encrypted_snapshot FROM review_revision_contents',
        );
        expect(revisions.rows).toHaveLength(2);
        expect(JSON.stringify(revisions.rows)).not.toContain(marker);
        await request(server)
          .post(actionUrl)
          .set('Cookie', reviewerCookies)
          .set('Origin', origin)
          .set('Idempotency-Key', randomUUID())
          .send({ choice: 'CREATE_NEW', expectedVersion: 2, routeId })
          .expect(404);
        const externalKey = randomUUID();
        const approveExternal = () =>
          request(server)
            .post(actionUrl)
            .set('Cookie', approverCookies)
            .set('Origin', origin)
            .set('Idempotency-Key', externalKey)
            .send({ choice: 'CREATE_NEW', expectedVersion: 2, routeId });
        const externalApproval = await approveExternal().expect(200);
        await edit(marker + ' after approval', 2).expect(409);
        const executionId = (externalApproval.body as { executionId: string })
          .executionId;
        expect(executionId).toMatch(/^[a-f0-9-]{36}$/);
        expect((await approveExternal().expect(200)).body).toMatchObject({
          kind: 'REPLAYED',
          executionId,
        });
        expect(issueCalls).toBe(0);
        executionAllowed = true;
        await worker.get(ExternalExecutionDispatcher).runOnce();
        const issueJob = await issueQueue.getJob(
          'execution-create-' + executionId,
        );
        if (!issueJob) throw new Error('External execution wake-up missing');
        expect(issueJob.data).toEqual({ executionId });
        await expect(
          issueJob.waitUntilFinished(issueEvents, 5000),
        ).rejects.toThrow('execution-job-reconciliation_required');
        expect(issueCalls).toBe(1);
        const operatorLogin = await request(server)
          .post('/auth/login')
          .set('Origin', origin)
          .send({ email: operatorEmail, password })
          .expect(200);
        const operatorValues: unknown = operatorLogin.headers['set-cookie'];
        if (
          !Array.isArray(operatorValues) ||
          !operatorValues.every((value) => typeof value === 'string')
        )
          throw new Error('Synthetic operator cookies unavailable');
        const executionDispatcher = worker.get(ExternalExecutionDispatcher);
        const executionStore = worker.get(PostgresExternalExecutionStore);
        await verifyExecutionHttpRecovery({
          server,
          pool,
          queue: issueQueue,
          events: issueEvents,
          executionId,
          meetingId,
          approverId,
          operatorId,
          origin,
          dispatch: () => executionDispatcher.runOnce(),
          restartDispatch: () =>
            new ExternalExecutionDispatcher(
              runner,
              executionStore,
              issueQueue,
              issueDispatch,
              () => undefined,
            ).runOnce(),
          approverCookies,
          reviewerCookies,
          operatorCookies: operatorValues.map(
            (value: string) => value.split(';')[0],
          ),
        });
        expect(issueCalls).toBe(2);
        await issueJob.remove();
        const duplicateJob = await issueQueue.add(
          EXTERNAL_EXECUTION_JOB,
          { executionId },
          { jobId: 'execution-create-' + executionId },
        );
        await duplicateJob.waitUntilFinished(issueEvents, 5000);
        expect(issueCalls).toBe(2);
        executionAllowed = false;

        const bulkUrl =
          '/meetings/' + meetingId + '/analysis/approve-remaining';
        const bulkPreview = () =>
          request(server)
            .post(bulkUrl + '/preview')
            .set('Cookie', approverCookies)
            .set('Origin', origin)
            .send({});
        const confirmBulk = (
          token: string,
          key: string,
          acceptedIds: readonly string[],
          confirmPartial: boolean,
        ) =>
          request(server)
            .post(bulkUrl + '/confirm')
            .set('Cookie', approverCookies)
            .set('Origin', origin)
            .set('Idempotency-Key', key)
            .send({ token, acceptedIds, confirmPartial });
        await authenticated
          .post(bulkUrl + '/preview')
          .send({})
          .expect(404);
        await request(server)
          .post(bulkUrl + '/preview')
          .set('Cookie', reviewerCookies)
          .set('Origin', origin)
          .send({})
          .expect(404);
        const firstBulkId = bulkIds[0];
        const secondBulkId = bulkIds[1];
        if (!firstBulkId || !secondBulkId)
          throw new Error('Bulk fixtures missing');
        bulkDuplicateBlockedId = firstBulkId;
        const blockedPreview = await bulkPreview().expect(200);
        const blocked = blockedPreview.body as {
          token: string;
          preview: {
            readyItemIds: string[];
            duplicatePendingItemIds: string[];
          };
        };
        expect(blocked.preview.readyItemIds).toEqual([secondBulkId]);
        expect(blocked.preview.duplicatePendingItemIds).toEqual([firstBulkId]);
        bulkDuplicateBlockedId = null;
        await confirmBulk(
          blocked.token,
          randomUUID(),
          [secondBulkId],
          true,
        ).expect(409);
        const readyPreview = await bulkPreview().expect(200);
        const ready = readyPreview.body as {
          token: string;
          preview: {
            readyItemIds: string[];
            alreadyApprovedItemIds: string[];
            notReadyItemIds: string[];
          };
        };
        expect(ready.preview.readyItemIds).toEqual(bulkIds);
        expect(ready.preview.alreadyApprovedItemIds.sort()).toEqual(
          [itemId, actionId].sort(),
        );
        expect(ready.preview.notReadyItemIds).toEqual([rejectedId]);
        await confirmBulk(ready.token, randomUUID(), bulkIds, false).expect(
          409,
        );
        await confirmBulk(
          ready.token,
          randomUUID(),
          [randomUUID()],
          true,
        ).expect(409);
        const bulkKey = randomUUID();
        forcedDuplicateBlockId = secondBulkId;
        await confirmBulk(ready.token, bulkKey, bulkIds, true).expect(409);
        const afterRollback = await pool.query(
          'SELECT id,status FROM analysis_items WHERE id=ANY($1::uuid[]) ORDER BY id',
          [bulkIds],
        );
        expect(afterRollback.rows).toEqual(
          bulkIds.map((id) => ({ id, status: 'PENDING' })),
        );
        forcedDuplicateBlockId = null;
        const bulkConfirmed = await confirmBulk(
          ready.token,
          bulkKey,
          bulkIds,
          true,
        ).expect(200);
        expect(bulkConfirmed.body).toMatchObject({
          approvedItemIds: bulkIds,
          executionIds: [],
          excluded: [{ id: rejectedId, reason: 'NOT_READY' }],
        });
        expect(
          (await confirmBulk(ready.token, bulkKey, bulkIds, true).expect(200))
            .body,
        ).toEqual(bulkConfirmed.body);
        await confirmBulk(ready.token, bulkKey, [firstBulkId], true).expect(
          409,
        );
        expect(
          (
            await pool.query(
              'SELECT id FROM executions WHERE analysis_item_id=ANY($1::uuid[])',
              [bulkIds],
            )
          ).rows,
        ).toHaveLength(0);
        expect(issueCalls).toBe(2);
        reviewAllowed = false;
        await bulkPreview().expect(404);
        await confirmBulk(ready.token, bulkKey, bulkIds, true).expect(404);
        await reject(rejectionReason).expect(404);
        await reviewGet().expect(404);
        await approve(approval).expect(404);
        reviewAllowed = true;
        await pool.query(
          'UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',
          [meetingId, approverId],
        );
        await reviewGet().expect(404);
        await approve(approval).expect(404);
        await bulkPreview().expect(404);
        await confirmBulk(ready.token, bulkKey, bulkIds, true).expect(404);
        expect(
          (
            await pool.query(
              'SELECT id FROM approval_decisions WHERE item_id=$1',
              [itemId],
            )
          ).rows,
        ).toHaveLength(1);
        // Redelivery after successful settlement cannot invoke a model again.
        await analysisJob.remove();
        const replayAnalysis = await modelQueue.add(
          ANALYSIS_EXECUTION_JOB,
          { runId },
          { jobId: 'analysis-run-' + runId },
        );
        await replayAnalysis.waitUntilFinished(modelEvents, 5000);
        expect(modelCalls).toBe(1);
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
        const metadata = await authenticated.get(url).expect(200);
        expect(metadata.body).toEqual({
          id: exportId,
          status: 'READY',
          expiresAt: expect.any(String) as unknown,
        });
        expect(await readFile(join(directory, exportId), 'utf8')).not.toContain(
          marker,
        );
        const download = await authenticated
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
        const deferredResponse = await authenticated
          .post('/meetings/' + meetingId + '/exports')
          .set('Idempotency-Key', randomUUID())
          .send({ content: 'TRANSCRIPT', format: 'JSON' })
          .expect(202);
        const deferredId = (deferredResponse.body as { id: string }).id;
        const deferredJobId = 'protected-export-' + deferredId;
        expect((await dispatcher.dispatchPage(20)).offered).toBe(1);
        const deferred = await queue.getJob(deferredJobId);
        if (!deferred) throw new Error('Deferred export job missing');
        await expect(deferred.waitUntilFinished(events, 5000)).rejects.toThrow(
          'protected-export-deferred',
        );
        expect(await deferred.getState()).toBe('failed');
        expect(
          (
            await pool.query('SELECT status FROM export_requests WHERE id=$1', [
              deferredId,
            ])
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
        await authenticated
          .get('/exports/' + deferredId + '/download')
          .expect(200);

        // A persisted expired attempt represents an unknown storage effect
        // after worker loss, not a failed generation eligible for retry.
        const staleResponse = await authenticated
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
        const staleMetadata = await authenticated.get(staleUrl).expect(200);
        expect(staleMetadata.body).toEqual({
          id: staleId,
          status: 'RUNNING',
          expiresAt: null,
        });
        await authenticated.get(staleUrl + '/download').expect(404);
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
        await authenticated.get(url).expect(404);
        await authenticated.get(url + '/download').expect(404);
        permitted = true;
        await pool.query(
          'UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',
          [meetingId, userId],
        );
        await authenticated.get(url + '/download').expect(404);
        expect(await count()).toBe('1');
        await pool.query(
          'UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1',
          [userId],
        );
        await authenticated.get(url).expect(401);
      } catch (error) {
        errors.push(error);
      } finally {
        for (const close of [
          async () => app?.close(),
          async () => worker?.close(),
          async () => transcriptWorker?.close(),
          async () => transcriptEvents?.close(),
          async () => analysisEvents?.close(),
          async () => executionEvents?.close(),
          async () => events?.close(),
          async () => {
            for (const owned of [
              transcriptQueue,
              outboxQueue,
              analysisQueue,
              executionQueue,
            ]) {
              if (!owned) continue;
              if (owned.opts.prefix !== prefix)
                throw new Error('Queue fixture ownership mismatch');
              await owned.obliterate({ force: true });
              await owned.close();
            }
          },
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
          async () => prisma.$disconnect(),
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
      if (errors.length === 1) throw errors[0];
      if (errors.length)
        throw new AggregateError(errors, 'Protected export E2E failed');
    },
    SESSION_SETUP_TIMEOUT_MS + 60000,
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
