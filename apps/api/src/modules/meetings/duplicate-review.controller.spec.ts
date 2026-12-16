import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createRequire } from 'node:module';
import request from 'supertest';

jest.mock('@nestjs/jwt', () => ({
  JwtService: class JwtService {},
}));

import { PostgresDuplicateReviewStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store';
import { ProtectedAnalysisInventory } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-analysis-inventory';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { ProtectedAnalysisInventoryController } from './protected-analysis-inventory.controller';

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

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const CANDIDATE_ID = '22222222-2222-4222-8222-222222222222';
const DECISION_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const ORIGIN = 'http://localhost:3000';

describe('Duplicate review HTTP & OpenAPI contract', () => {
  let app: INestApplication;
  let duplicates: jest.Mocked<
    Pick<
      PostgresDuplicateReviewStore,
      'listScopedCandidates' | 'decideDuplicate'
    >
  >;

  beforeEach(async () => {
    duplicates = {
      listScopedCandidates: jest.fn().mockResolvedValue({
        itemId: ITEM_ID,
        itemVersion: 0,
        candidateCount: 1,
        candidates: [
          {
            id: CANDIDATE_ID,
            itemId: ITEM_ID,
            itemVersion: 0,
            source: 'INTERNAL',
            candidateRef: '55555555-5555-4555-8555-555555555555',
            score: 0.92,
            computedAt: '2026-12-12T10:00:00.000Z',
            safePreview: 'Internal item match (normalized title)',
          },
        ],
        decision: null,
        nextCursor: null,
      }),
      decideDuplicate: jest.fn().mockResolvedValue({
        kind: 'DECIDED',
        decisionId: DECISION_ID,
        itemId: ITEM_ID,
        itemVersion: 0,
        choice: 'CREATE_NEW',
        source: 'INTERNAL',
        candidateRef: null,
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [ProtectedAnalysisInventoryController],
      providers: [
        { provide: ProtectedAnalysisInventory, useValue: {} },
        { provide: PostgresDuplicateReviewStore, useValue: duplicates },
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
            email: 'approver@example.invalid',
            role: 'MEMBER',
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

  it('enforces auth, CSRF origin, Cache-Control: no-store, headers, and OpenAPI schemas', async () => {
    const server = app.getHttpServer() as Parameters<typeof request>[0];
    await request(server)
      .get(`/analysis-items/${ITEM_ID}/duplicates`)
      .expect(401);

    await request(server)
      .post(`/analysis-items/${ITEM_ID}/duplicates/decision`)
      .set('x-test-auth', 'ok')
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'dup-k1')
      .send({ choice: 'CREATE_NEW' })
      .expect(403);

    const listed = await request(server)
      .get(`/analysis-items/${ITEM_ID}/duplicates?limit=20`)
      .set('x-test-auth', 'ok')
      .expect(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/analysis-items/{itemId}/duplicates',
      'get',
      listed.status,
      listed.body,
    );

    const decisionBody = {
      choice: 'CREATE_NEW',
      reason: 'Distinct scope',
    };
    contract.assertRequestContract(
      '/analysis-items/{itemId}/duplicates/decision',
      'post',
      decisionBody,
      true,
    );
    contract.assertRequestContract(
      '/analysis-items/{itemId}/duplicates/decision',
      'post',
      { ...decisionBody, extraField: true },
      false,
    );
    const decided = await request(server)
      .post(`/analysis-items/${ITEM_ID}/duplicates/decision`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'dup-k1')
      .send(decisionBody)
      .expect(200);
    expect(decided.headers['cache-control']).toBe('no-store');
    contract.assertHttpContract(
      '/analysis-items/{itemId}/duplicates/decision',
      'post',
      decided.status,
      decided.body,
    );
  });
});
