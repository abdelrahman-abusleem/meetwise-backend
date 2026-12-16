import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createRequire } from 'node:module';
import request from 'supertest';

jest.mock('@nestjs/jwt', () => ({
  JwtService: class JwtService {},
}));

import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { MeetingTranscriptAccessController } from './meeting-transcript-access.controller';
import { MeetingTranscriptAccessService } from './meeting-transcript-access.service';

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
const TARGET_ID = '33333333-3333-4333-8333-333333333333';
const OP_ID = '44444444-4444-4444-8444-444444444444';
const ORIGIN = 'http://localhost:3000';

describe('Meeting transcript access HTTP & OpenAPI contract (MW-025)', () => {
  let app: INestApplication;
  let service: jest.Mocked<
    Pick<MeetingTranscriptAccessService, 'grant' | 'revoke'>
  >;

  beforeEach(async () => {
    service = {
      grant: jest.fn().mockResolvedValue({
        operationId: OP_ID,
        meetingId: MEETING_ID,
        userId: TARGET_ID,
        canReadTranscript: true,
        status: 'GRANTED',
      }),
      revoke: jest.fn().mockResolvedValue({
        operationId: OP_ID,
        meetingId: MEETING_ID,
        userId: TARGET_ID,
        canReadTranscript: false,
        status: 'REVOKED',
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [MeetingTranscriptAccessController],
      providers: [
        { provide: MeetingTranscriptAccessService, useValue: service },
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
            email: 'admin@example.invalid',
            role: 'OWNER',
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

  it('enforces auth, CSRF origin, Cache-Control: no-store, and OpenAPI schemas', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];

    await request(server)
      .post(`/meetings/${MEETING_ID}/transcript-access`)
      .send({ userId: TARGET_ID })
      .expect(401);

    await request(server)
      .post(`/meetings/${MEETING_ID}/transcript-access`)
      .set('x-test-auth', 'ok')
      .set('Idempotency-Key', 'ta-1')
      .send({ userId: TARGET_ID })
      .expect(403);

    const grantBody = { userId: TARGET_ID, reason: 'Review opt-in' };
    contract.assertRequestContract(
      '/meetings/{meetingId}/transcript-access',
      'post',
      grantBody,
      true,
    );
    contract.assertRequestContract(
      '/meetings/{meetingId}/transcript-access',
      'post',
      { ...grantBody, unexpected: true },
      false,
    );

    const granted = await request(server)
      .post(`/meetings/${MEETING_ID}/transcript-access`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'ta-1')
      .send(grantBody)
      .expect(200);
    expect(granted.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/transcript-access',
      'post',
      granted.status,
      granted.body,
    );

    const revoked = await request(server)
      .delete(`/meetings/${MEETING_ID}/transcript-access/${TARGET_ID}`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'ta-2')
      .expect(200);
    expect(revoked.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/meetings/{meetingId}/transcript-access/{userId}',
      'delete',
      revoked.status,
      revoked.body,
    );
  });
});
