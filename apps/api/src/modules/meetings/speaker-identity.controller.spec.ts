import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createRequire } from 'node:module';
import request from 'supertest';

jest.mock('@nestjs/jwt', () => ({
  JwtService: class JwtService {},
}));

import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { SpeakerIdentityController } from './speaker-identity.controller';
import { SpeakerIdentityService } from './speaker-identity.service';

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
const MAPPING_ID = '22222222-2222-4222-8222-222222222222';
const PARTICIPANT_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const ORIGIN = 'http://localhost:3000';

describe('SpeakerIdentityController HTTP & OpenAPI contract', () => {
  let app: INestApplication;
  let service: jest.Mocked<
    Pick<
      SpeakerIdentityService,
      'listParticipants' | 'addParticipant' | 'listSpeakers' | 'correctSpeaker'
    >
  >;

  beforeEach(async () => {
    service = {
      listParticipants: jest.fn().mockResolvedValue({
        items: [
          {
            id: PARTICIPANT_ID,
            meetingId: MEETING_ID,
            internal: false,
            userId: null,
            displayName: 'Omar Guest',
            email: 'omar@client.example',
            providerParticipantId: null,
            speakerTrust: 'EXTERNAL',
            createdAt: '2026-12-12T10:00:00.000Z',
          },
        ],
        nextCursor: null,
      }),
      addParticipant: jest.fn().mockResolvedValue({
        id: PARTICIPANT_ID,
        meetingId: MEETING_ID,
        internal: false,
        userId: null,
        displayName: 'Omar Guest',
        email: 'omar@client.example',
        providerParticipantId: null,
        speakerTrust: 'EXTERNAL',
        createdAt: '2026-12-12T10:00:00.000Z',
      }),
      listSpeakers: jest.fn().mockResolvedValue({
        items: [
          {
            id: MAPPING_ID,
            meetingId: MEETING_ID,
            speakerExternalId: 'vexa-spk-1',
            speakerLabel: 'Omar Guest',
            participantId: PARTICIPANT_ID,
            participantDisplayName: 'Omar Guest',
            speakerTrust: 'EXTERNAL',
            userId: null,
            identityStatus: 'VERIFIED',
            resolutionMethod: 'HUMAN_VERIFIED',
            confidence: 1,
            evidence: { matchedBy: 'HUMAN_VERIFIED', observedSegmentCount: 2 },
            verifiedById: USER_ID,
            verifiedAt: '2026-12-12T10:05:00.000Z',
            version: 1,
          },
        ],
        nextCursor: null,
      }),
      correctSpeaker: jest.fn().mockResolvedValue({
        id: MAPPING_ID,
        meetingId: MEETING_ID,
        speakerExternalId: 'vexa-spk-1',
        speakerLabel: 'Omar Guest',
        participantId: PARTICIPANT_ID,
        participantDisplayName: 'Omar Guest',
        speakerTrust: 'EXTERNAL',
        userId: null,
        identityStatus: 'VERIFIED',
        resolutionMethod: 'HUMAN_VERIFIED',
        confidence: 1,
        evidence: { matchedBy: 'HUMAN_VERIFIED', observedSegmentCount: 2 },
        verifiedById: USER_ID,
        verifiedAt: '2026-12-12T10:05:00.000Z',
        version: 1,
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [SpeakerIdentityController],
      providers: [
        { provide: SpeakerIdentityService, useValue: service },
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
            email: 'rev@example.invalid',
            role: 'MEMBER',
            familyId: '55555555-5555-4555-8555-555555555555',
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

  it('enforces auth, CSRF origin, Cache-Control: no-store, UUID validation, and OpenAPI schemas', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];
    await request(server)
      .get(`/meetings/${MEETING_ID}/participants`)
      .expect(401);

    await request(server)
      .post(`/meetings/${MEETING_ID}/participants`)
      .set('x-test-auth', 'ok')
      .send({ internal: false, displayName: 'No Origin' })
      .expect(403);

    await request(server)
      .get('/meetings/not-a-uuid/speakers')
      .set('x-test-auth', 'ok')
      .expect(400);

    // Reject unknown query params on both list endpoints (P2-5)
    await request(server)
      .get(`/meetings/${MEETING_ID}/participants?unexpected=1`)
      .set('x-test-auth', 'ok')
      .expect(400);
    await request(server)
      .get(`/meetings/${MEETING_ID}/speakers?unexpected=1`)
      .set('x-test-auth', 'ok')
      .expect(400);

    const listP = await request(server)
      .get(`/meetings/${MEETING_ID}/participants?limit=25`)
      .set('x-test-auth', 'ok')
      .expect(200);
    expect(listP.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/participants',
      'get',
      listP.status,
      listP.body,
    );

    const addBody = {
      internal: false,
      displayName: 'Omar Guest',
      email: 'omar@client.example',
    };
    contract.assertRequestContract(
      '/meetings/{meetingId}/participants',
      'post',
      addBody,
      true,
    );
    contract.assertRequestContract(
      '/meetings/{meetingId}/participants',
      'post',
      { ...addBody, unknownField: 1 },
      false,
    );
    const added = await request(server)
      .post(`/meetings/${MEETING_ID}/participants`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'part-key-1')
      .send(addBody)
      .expect(201);
    expect(added.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/participants',
      'post',
      added.status,
      added.body,
    );

    const listS = await request(server)
      .get(`/meetings/${MEETING_ID}/speakers`)
      .set('x-test-auth', 'ok')
      .expect(200);
    expect(listS.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/speakers',
      'get',
      listS.status,
      listS.body,
    );

    const patchBody = {
      action: 'VERIFY_PARTICIPANT',
      participantId: PARTICIPANT_ID,
      reason: 'Confirmed voice',
    };
    contract.assertRequestContract(
      '/meetings/{meetingId}/speakers/{mappingId}',
      'patch',
      patchBody,
      true,
    );
    contract.assertRequestContract(
      '/meetings/{meetingId}/speakers/{mappingId}',
      'patch',
      { ...patchBody, unknownField: 1 },
      false,
    );
    const patched = await request(server)
      .patch(`/meetings/${MEETING_ID}/speakers/${MAPPING_ID}`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'corr-key-1')
      .send(patchBody)
      .expect(200);
    expect(patched.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/speakers/{mappingId}',
      'patch',
      patched.status,
      patched.body,
    );
  });
});
