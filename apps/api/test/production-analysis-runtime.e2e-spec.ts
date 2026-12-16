import { getSharedConfigToken } from '@nestjs/bullmq';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaService } from '@meetwise/infrastructure/database';
import cookieParser from 'cookie-parser';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Server } from 'node:http';
import request from 'supertest';
import { ApiModule } from '../src/api.module';
import { WorkerModule } from '../../worker/src/worker.module';
import { GlobalExceptionFilter } from '../src/filters/global-exception.filter';
import { PasswordHasherService } from '../src/modules/auth/services/password-hasher.service';
import { loadPhase7RuntimeConfig } from '../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import { TranscriptEnvelope } from '../../../libs/meetings/src/infrastructure/transcript-envelope';
import {
  createIsolatedSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mixedQuote = 'هنصلح OAuth refreshToken في MeetWise؛ keep HTTP 409.';
const legacyPrompt = 'root-prompt-v1';
const mixedPrompt = `${legacyPrompt}-mixed-v1`;
describe('production API and worker analysis composition (synthetic provider, owned PostgreSQL/Redis)', () => {
  it.each([
    { promptVersion: mixedPrompt, analysisLanguage: 'ar' },
    { promptVersion: legacyPrompt, analysisLanguage: 'en' },
  ])(
    'processes protected review batches for a run pinned to $promptVersion',
    async ({ promptVersion, analysisLanguage }) => {
      const mixed = promptVersion === mixedPrompt;
      const outputBody = mixed
        ? 'إصلاح OAuth refreshToken مع الحفاظ على HTTP 409.'
        : 'Fix OAuth refreshToken and preserve HTTP 409.';
      const isolated = await createIsolatedSessionDatabase();
      const root = await mkdtemp(join(tmpdir(), 'mw-root-chunk-'));
      if (
        resolve(dirname(root)) !== resolve(tmpdir()) ||
        !basename(root).startsWith('mw-root-chunk-')
      )
        throw new Error('Unexpected fixture cleanup target');
      const priorUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = isolated.connectionString;
      const db = new PrismaService();
      process.env.DATABASE_URL = priorUrl;
      let app: INestApplication | undefined, module: TestingModule | undefined;
      const key = randomBytes(32),
        ring = {
          activeVersion: 'fixture-v1',
          keys: { 'fixture-v1': key.toString('base64') },
        };
      const transcriptKeys = join(root, 'transcript.keys.json'),
        secrets = join(root, 'runtime.secrets.json'),
        exports = join(root, 'exports');
      const password = 'Synthetic-root-runtime-password-781!',
        origin = 'http://127.0.0.1:1';
      let generations = 0;
      const seenSources = new Set<string>();
      const transport = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation((url, init) => {
          const address =
            typeof url === 'string'
              ? url
              : url instanceof URL
                ? url.href
                : url.url;
          if (
            address ===
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:countTokens'
          )
            return Promise.resolve(new Response('{"totalTokens":100}'));
          if (
            address !==
              'https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:generateContent' ||
            typeof init?.body !== 'string'
          )
            throw new Error('Unexpected synthetic provider request');
          const body: unknown = JSON.parse(init.body);
          const content = body as {
            contents: { parts: { text: string }[] }[];
            systemInstruction: { parts: { text: string }[] };
          };
          const system = content.systemInstruction.parts[0].text;
          const source: unknown = JSON.parse(content.contents[0].parts[0].text);
          const segments = (
            source as { segments: { segmentId: string; text: string }[] }
          ).segments;
          const segment = segments.at(-1);
          if (!segment) throw new Error('Missing synthetic provider source');
          expect(system).toContain(
            `Write title and body in language: ${analysisLanguage}.`,
          );
          expect(system.includes('Egyptian Arabic')).toBe(mixed);
          expect(system).not.toContain(mixedQuote);
          const translated = mixed && generations === 0;
          if (!translated) seenSources.add(segment.text);
          generations++;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                usageMetadata: {
                  promptTokenCount: 100,
                  candidatesTokenCount: 20,
                },
                candidates: [
                  {
                    finishReason: 'STOP',
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            items: Array.from({ length: 6 }, (_, index) => ({
                              kind: 'DECISION',
                              title: mixed
                                ? `قرار OAuth ${generations}/${index}`
                                : `OAuth decision ${generations}/${index}`,
                              body: outputBody,
                              evidence: [
                                {
                                  segmentId: segment.segmentId,
                                  quote: translated
                                    ? 'Translated quote absent from the source.'
                                    : segment.text,
                                },
                              ],
                            })),
                          }),
                        },
                      ],
                    },
                  },
                ],
              }),
            ),
          );
        });
      try {
        await mkdir(exports, { mode: 0o700 });
        await writeFile(transcriptKeys, JSON.stringify(ring), { mode: 0o600 });
        await writeFile(
          secrets,
          JSON.stringify({
            analysisOutput: ring,
            analysisFailure: ring,
            reviewRevision: ring,
            reviewRejection: ring,
            export: ring,
            commitmentKey: randomBytes(32).toString('base64'),
            bulkApprovalKey: randomBytes(32).toString('base64'),
            providerRoutes: [],
            gemini: {
              apiKey: 'synthetic-not-a-live-key',
              modelId: 'gemini-fixture',
              templateVersion: 'root-template-v1',
              promptVersion: mixedPrompt,
              schemaVersion: 'root-schema-v1',
              allowedKinds: ['DECISION'],
              maxItems: 10,
              maxEvidencePerItem: 2,
              maxOutputTokens: 64,
              maxRequestBytes: 16384,
              maxResponseBytes: 32768,
              timeoutMs: 1000,
              analysisLanguage,
              maxTextBytes: 4096,
              chunking: {
                maxInputTokens: 1000,
                maxChunkBytes: 128,
                overlapBytes: 0,
                maxChunks: 20,
                maxCountRequests: 80,
                maxRunInputTokens: 10000,
                maxRunOutputTokens: 640,
              },
            },
          }),
          { mode: 0o600 },
        );
        const env = {
          ...process.env,
          PHASE7_RUNTIME_ENABLED: 'true',
          TRANSCRIPT_KEYRING_FILE: transcriptKeys,
          PHASE7_SECRETS_FILE: secrets,
          PHASE7_EXPORT_ROOT: exports,
          SMTP_FROM: 'fixture@example.invalid',
          PHASE7_ANALYSIS_EXECUTION_INTERVAL_MS: '50',
          PHASE7_ANALYSIS_LEASE_SECONDS: '10',
        };
        module = await Test.createTestingModule({
          imports: [
            ApiModule.registerProduction(loadPhase7RuntimeConfig(env, 'api')),
            WorkerModule.registerProduction(
              loadPhase7RuntimeConfig(env, 'worker'),
            ),
          ],
        })
          .overrideProvider(PrismaService)
          .useValue(db)
          .overrideProvider(getSharedConfigToken())
          .useValue({
            connection: {
              host: '127.0.0.1',
              port: Number(process.env.REDIS_PORT),
            },
            prefix: 'root-chunk-' + randomUUID(),
          })
          .compile();
        const passwordHash = await module
          .get(PasswordHasherService)
          .hash(password);
        const owner = await db.user.create({
          data: {
            email: randomUUID() + '@example.invalid',
            name: 'Synthetic owner',
            role: 'OWNER',
            passwordHash,
          },
        });
        const reviewer = await db.user.create({
          data: {
            email: randomUUID() + '@example.invalid',
            name: 'Synthetic approver',
            role: 'MEMBER',
            passwordHash,
          },
        });
        await db.systemSetting.create({
          data: { singletonKey: 'system', setupCompleted: true },
        });
        const meeting = randomUUID(),
          bot = randomUUID(),
          transcript = randomUUID(),
          run = randomUUID();
        const envelope = new TranscriptEnvelope({
          activeVersion: () => ring.activeVersion,
          keyFor: (version) =>
            version === ring.activeVersion ? key : undefined,
        });
        const source = [
          {
            id: randomUUID(),
            text: mixedQuote,
          },
          {
            id: randomUUID(),
            text: 'المصدر الأصلي العربي مع API موثق. '.repeat(2),
          },
        ];
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle)
          VALUES(${meeting}::uuid,'GENERAL','PRIVATE','Synthetic production composition',${owner.id}::uuid,${owner.id}::uuid,'ENDED')`;
          await tx.$executeRaw`INSERT INTO meeting_access(meeting_id,user_id,role) VALUES(${meeting}::uuid,${owner.id}::uuid,'MEETING_ADMIN'),(${meeting}::uuid,${reviewer.id}::uuid,'APPROVER')`;
          await tx.$executeRaw`INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES(${bot}::uuid,${meeting}::uuid,0)`;
          const metadata: {
            id: string;
            eventId: string;
            ordinal: number;
            contentHash: string;
            startMs: string;
            endMs: string;
          }[] = [];
          for (const [ordinal, segment] of source.entries()) {
            const event = randomUUID(),
              start = ordinal * 1000,
              end = start + 999;
            const sealed = envelope.seal(
              JSON.stringify({
                kind: 'SEGMENT',
                segment: {
                  textEncryptedRef: event,
                  ordinal,
                  startMs: start,
                  endMs: end,
                  contentHash: digest(segment.text),
                  text: segment.text,
                  speakerLabel: 'Unknown speaker',
                  language: ordinal === 0 ? 'en' : 'ar',
                },
              }),
              {
                recordId: event,
                purpose: 'transcript-inbox',
                meetingId: meeting,
                botSessionId: bot,
              },
            );
            const stored = await tx.$queryRaw<
              { encrypted: unknown }[]
            >`INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event)
            VALUES(${event}::uuid,${meeting}::uuid,${bot}::uuid,'synthetic',${event},clock_timestamp(),'synthetic-fixture',${JSON.stringify(sealed)}::jsonb)
            RETURNING encrypted_event AS encrypted`;
            const contentHash = digest(stored[0].encrypted);
            await tx.$executeRaw`INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash)
            VALUES(${segment.id}::uuid,${meeting}::uuid,${bot}::uuid,${event}::uuid,${ordinal},${start},${end},${contentHash},${digest([event, ordinal])})`;
            await tx.$executeRaw`INSERT INTO transcript_inbox_receipts(consumer,event_id) VALUES('transcript-ingest',${event}::uuid)`;
            metadata.push({
              id: segment.id,
              eventId: event,
              ordinal,
              contentHash,
              startMs: String(start),
              endMs: String(end),
            });
          }
          const snapshotHash = digest(metadata);
          await tx.$executeRaw`INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash)
          VALUES(${transcript}::uuid,${meeting}::uuid,${bot}::uuid,1,'COMPLETE',false,${snapshotHash})`;
          for (const [ordinal, segment] of source.entries())
            await tx.$executeRaw`INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal)
          VALUES(${transcript}::uuid,${meeting}::uuid,${segment.id}::uuid,${ordinal})`;
          await tx.$executeRaw`INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language)
          VALUES(${run}::uuid,${meeting}::uuid,${transcript}::uuid,1,${snapshotHash},${digest(['root', run])},'root-template-v1',${promptVersion},'root-schema-v1','gemini-fixture',${analysisLanguage})`;
          await tx.$executeRaw`INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,payload)
          VALUES(${randomUUID()}::uuid,'analysis.requested.v1','AnalysisRun',${run}::uuid,0,${JSON.stringify({ runId: run })}::jsonb)`;
        });
        app = module.createNestApplication();
        app.useLogger(false);
        app.use(cookieParser());
        app.useGlobalPipes(
          new ValidationPipe({
            transform: true,
            whitelist: true,
            forbidNonWhitelisted: true,
          }),
        );
        app.useGlobalFilters(new GlobalExceptionFilter());
        await app.init();
        const server = app.getHttpServer() as Server;
        const login = async (email: string) => {
          const response = await request(server)
            .post('/auth/login')
            .set('Origin', origin)
            .send({ email, password })
            .expect(200);
          const values: unknown = response.headers['set-cookie'];
          if (
            !Array.isArray(values) ||
            !values.every((value) => typeof value === 'string')
          )
            throw new Error('Missing fixture cookies');
          return values.map((value: string) => value.split(';')[0]);
        };
        const cookies = await login(reviewer.email);
        await request(server)
          .get('/analysis-runs/' + run)
          .set('Cookie', cookies)
          .expect(404);
        // Synthetic externally supplied content grant; assignment alone never grants it.
        await db.$executeRaw`UPDATE meeting_access SET can_read_transcript=true WHERE meeting_id=${meeting}::uuid AND user_id=${reviewer.id}::uuid`;
        const deadline = Date.now() + 20000;
        let state = '';
        while (Date.now() < deadline) {
          state = (
            await db.analysisRun.findUniqueOrThrow({
              where: { id: run },
              select: { state: true },
            })
          ).state;
          if (['VALIDATED', 'NEEDS_REVIEW', 'FAILED'].includes(state)) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(state).toBe('VALIDATED');
        expect(generations).toBe(mixed ? 3 : 2);
        expect(seenSources).toEqual(
          new Set(source.map((segment) => segment.text)),
        );
        const status = await request(server)
          .get('/analysis-runs/' + run)
          .set('Cookie', cookies)
          .expect(200);
        expect(status.body as unknown).toMatchObject({
          state: 'VALIDATED',
          completeChunks: 2,
          partialChunks: 0,
          reviewBatchCount: 1,
          inputTokens: mixed ? 300 : 200,
          outputTokens: mixed ? 60 : 40,
          costEstimate: null,
        });
        const ids: string[] = [];
        let cursor: string | null = null;
        do {
          const page = await request(server)
            .get('/meetings/' + meeting + '/analysis-items')
            .query({ runId: run, limit: 5, ...(cursor ? { cursor } : {}) })
            .set('Cookie', cookies)
            .expect(200);
          const body = page.body as {
            items: { id: string; title?: string }[];
            nextCursor: string | null;
          };
          expect(body.items.every((item) => item.title === undefined)).toBe(
            true,
          );
          ids.push(...body.items.map((item) => item.id));
          cursor = body.nextCursor;
        } while (cursor);
        expect(ids).toHaveLength(12);
        expect(new Set(ids).size).toBe(12);
        const quotes = new Set<string>();
        for (const id of ids) {
          const item = await request(server)
            .get('/analysis-items/' + id)
            .set('Cookie', cookies)
            .expect(200);
          expect(item.body as unknown).toMatchObject({
            status: 'PENDING',
            body: outputBody,
          });
          const { evidence } = item.body as {
            evidence: { segmentId: string; quote: string }[];
          };
          expect(evidence).toHaveLength(1);
          for (const { segmentId, quote } of evidence) {
            expect(quote).toBe(
              source.find((segment) => segment.id === segmentId)?.text,
            );
            quotes.add(quote);
          }
        }
        expect(quotes).toEqual(new Set(source.map((segment) => segment.text)));
        await request(server)
          .post(
            '/meetings/' + meeting + '/analysis/items/' + ids[0] + '/approve',
          )
          .set('Origin', origin)
          .set('Cookie', cookies)
          .set('Idempotency-Key', 'root-internal-approval')
          .send({ expectedVersion: 0, choice: 'KEEP_INTERNAL' })
          .expect(200);
        await db.$executeRaw`UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=${meeting}::uuid AND user_id=${reviewer.id}::uuid`;
        await request(server)
          .get('/analysis-items/' + ids[0])
          .set('Cookie', cookies)
          .expect(404);
      } finally {
        if (app) await app.close();
        else await module?.close();
        transport.mockRestore();
        await db.$disconnect();
        isolated.dispose();
        await rm(root, { recursive: true, force: true });
        key.fill(0);
      }
    },
    SESSION_SETUP_TIMEOUT_MS,
  );
});
