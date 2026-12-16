import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

jest.mock('@nestjs/jwt', () => ({
  JwtService: class JwtService {},
}));

import { loadPhase7RuntimeConfig } from '../../../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { CaptureLifecycleController } from './capture-lifecycle.controller';
import { CaptureLifecycleService } from './capture-lifecycle.service';

const loadCjs = createRequire(__filename);
const contract = loadCjs(
  '../../../../../test/fixtures/phase2-contract.cjs',
) as {
  assertRequestContract: (
    path: string,
    method: string,
    body: unknown,
    expected: boolean,
  ) => void;
  assertHttpContract: (
    path: string,
    method: string,
    status: number,
    body: unknown,
  ) => void;
};

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CONSENT_ID = '33333333-3333-4333-8333-333333333333';
const BOT_SESSION_ID = '44444444-4444-4444-8444-444444444444';
const STOP_ID = '55555555-5555-4555-8555-555555555555';
const ORIGIN = 'http://localhost:3000';

describe('Capture lifecycle HTTP, OpenAPI contract, and pre-boot Vexa config parity', () => {
  let app: INestApplication;
  let service: jest.Mocked<
    Pick<CaptureLifecycleService, 'getStatus' | 'recordConsent' | 'requestStop'>
  >;

  beforeEach(async () => {
    service = {
      getStatus: jest.fn().mockResolvedValue({
        meetingId: MEETING_ID,
        lifecycle: 'SCHEDULED',
        scheduleVersion: 1,
        consent: {
          id: CONSENT_ID,
          meetingId: MEETING_ID,
          scheduleVersion: 1,
          status: 'GRANTED',
          policyVersion: 'mw-consent-2026-v1',
          jurisdiction: 'EU-GDPR',
          disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
          version: 0,
          attestedById: USER_ID,
          attestedAt: '2026-12-12T10:00:00.000Z',
          revokedById: null,
          revokedAt: null,
        },
        latestDispatch: null,
      }),
      recordConsent: jest.fn().mockResolvedValue({
        id: CONSENT_ID,
        meetingId: MEETING_ID,
        scheduleVersion: 1,
        status: 'GRANTED',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
        version: 0,
        attestedById: USER_ID,
        attestedAt: '2026-12-12T10:00:00.000Z',
        revokedById: null,
        revokedAt: null,
      }),
      requestStop: jest.fn().mockResolvedValue({
        meetingId: MEETING_ID,
        botSessionId: BOT_SESSION_ID,
        stopCommandId: STOP_ID,
        state: 'REQUESTED',
        partialTranscriptPreserved: true,
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [CaptureLifecycleController],
      providers: [
        { provide: CaptureLifecycleService, useValue: service },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => (key === 'WEB_APP_URL' ? ORIGIN : undefined),
            getOrThrow: (key: string) => {
              if (key === 'WEB_APP_URL') return ORIGIN;
              throw new Error(`Missing ${key}`);
            },
          },
        },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => {
            getRequest: () => {
              headers?: Record<string, string | undefined>;
              user?: unknown;
            };
          };
        }) => {
          const req = ctx.switchToHttp().getRequest();
          if (req.headers?.['x-test-auth'] !== 'ok')
            throw new UnauthorizedException();
          req.user = {
            id: USER_ID,
            email: 'manager@example.invalid',
            role: 'OWNER',
            familyId: '66666666-6666-4666-8666-666666666666',
            tokenVersion: 0,
          };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it('enforces auth, CSRF origin, Cache-Control: no-store, UUID pipes, and OpenAPI schemas', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];

    await request(server).get(`/meetings/${MEETING_ID}/capture`).expect(401);
    await request(server)
      .post(`/meetings/${MEETING_ID}/capture-consent`)
      .set('x-test-auth', 'ok')
      .set('Idempotency-Key', 'cap-k1')
      .send({ action: 'REVOKE', reason: 'Missing Origin' })
      .expect(403);
    await request(server)
      .get('/meetings/not-a-uuid/capture')
      .set('x-test-auth', 'ok')
      .expect(400);

    const status = await request(server)
      .get(`/meetings/${MEETING_ID}/capture`)
      .set('x-test-auth', 'ok')
      .expect(200);
    expect(status.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/capture',
      'get',
      status.status,
      status.body,
    );

    const consentBody = {
      action: 'GRANT',
      policyVersion: 'mw-consent-2026-v1',
      jurisdiction: 'EU-GDPR',
      disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
    };
    contract.assertRequestContract(
      '/meetings/{meetingId}/capture-consent',
      'post',
      consentBody,
      true,
    );
    contract.assertRequestContract(
      '/meetings/{meetingId}/capture-consent',
      'post',
      { ...consentBody, extraField: true },
      false,
    );
    const consented = await request(server)
      .post(`/meetings/${MEETING_ID}/capture-consent`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'cap-k1')
      .send(consentBody)
      .expect(200);
    expect(consented.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/capture-consent',
      'post',
      consented.status,
      consented.body,
    );

    const stopBody = { reason: 'Stop active bot' };
    contract.assertRequestContract(
      '/meetings/{meetingId}/capture/stop',
      'post',
      stopBody,
      true,
    );
    const stopped = await request(server)
      .post(`/meetings/${MEETING_ID}/capture/stop`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'cap-stop-1')
      .send(stopBody)
      .expect(200);
    expect(stopped.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/capture/stop',
      'post',
      stopped.status,
      stopped.body,
    );
  });

  it('rejects PHASE7_VEXA_PAGE_SIZE > 100 and >80-byte UTF-8 botName pre-boot (P0-6)', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'mw-phase7-cfg-'));
    const exportRoot = join(workDir, 'exports');
    const keyringFile = join(workDir, 'transcript-keyring.json');
    const secretsFile = join(workDir, 'phase7-secrets.json');
    const writePrivate = (file: string, data: unknown) => {
      writeFileSync(file, JSON.stringify(data), 'utf8');
      if (process.platform !== 'win32') chmodSync(file, 0o600);
    };
    try {
      mkdirSync(exportRoot);
      if (process.platform !== 'win32') chmodSync(exportRoot, 0o700);
      const key = Buffer.alloc(32, 0x11).toString('base64');
      const ring = { activeVersion: 'v1', keys: { v1: key } };
      writePrivate(keyringFile, ring);

      const validSecrets = {
        analysisOutput: ring,
        analysisFailure: ring,
        reviewRevision: ring,
        reviewRejection: ring,
        export: ring,
        commitmentKey: key,
        bulkApprovalKey: key,
        gemini: {
          apiKey: 'fixture-key',
          modelId: 'gemini-2.5-pro',
          templateVersion: 't1',
          promptVersion: 'p1',
          schemaVersion: 's1',
          analysisLanguage: 'en',
          allowedKinds: ['ACTION_ITEM'],
          maxItems: 10,
          maxEvidencePerItem: 3,
          maxTextBytes: 4096,
          maxOutputTokens: 2048,
          maxRequestBytes: 65536,
          maxResponseBytes: 65536,
          timeoutMs: 15000,
        },
        providerRoutes: [],
        vexa: {
          connections: [
            {
              connectionId: '77777777-7777-4777-8777-777777777777',
              baseUrl: 'https://vexa.example.invalid',
              botToken: 'bot-tok-1',
              transcriptToken: 'tx-tok-1',
              botName: 'MeetWise Bot',
              webhookSecret: Buffer.alloc(32, 0x22).toString('base64'),
              providerUserId: 42,
              transcriptionProvider: 'vexa',
            },
          ],
        },
      };
      const baseEnv = {
        PHASE7_RUNTIME_ENABLED: 'true',
        TRANSCRIPT_KEYRING_FILE: keyringFile,
        PHASE7_SECRETS_FILE: secretsFile,
        PHASE7_EXPORT_ROOT: exportRoot,
        SMTP_FROM: 'noreply@example.invalid',
      };

      // Positive baseline: valid secrets & pageSize=100 MUST load cleanly!
      writePrivate(secretsFile, validSecrets);
      const loaded = loadPhase7RuntimeConfig(
        { ...baseEnv, PHASE7_VEXA_PAGE_SIZE: '100' },
        'worker',
      );
      expect(loaded.vexaDispatch.pageSize).toBe(100);
      expect(loaded.secrets.vexa?.connections[0]?.botName).toBe('MeetWise Bot');

      // Negative 1: PHASE7_VEXA_PAGE_SIZE > 100 MUST fail pre-boot!
      expect(() =>
        loadPhase7RuntimeConfig(
          { ...baseEnv, PHASE7_VEXA_PAGE_SIZE: '101' },
          'worker',
        ),
      ).toThrow('phase7-runtime-config-invalid');

      // Negative 2: 45 Arabic chars = 90 UTF-8 bytes > 80 bytes MUST fail pre-boot!
      writePrivate(secretsFile, {
        ...validSecrets,
        vexa: {
          connections: [
            { ...validSecrets.vexa.connections[0], botName: 'م'.repeat(45) },
          ],
        },
      });
      expect(() => loadPhase7RuntimeConfig(baseEnv, 'worker')).toThrow(
        'phase7-runtime-config-invalid',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
