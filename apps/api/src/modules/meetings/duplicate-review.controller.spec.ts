import {
  Global,
  INestApplication,
  Module,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createRequire } from 'node:module';
import request from 'supertest';

jest.mock('@nestjs/jwt', () => ({
  JwtService: class JwtService {},
  JwtModule: { register: () => ({ module: class MockJwtModule {} }) },
}));

jest.mock('../auth/auth.module', () => ({
  AuthModule: class MockAuthModule {},
}));

import { PostgresDuplicateReviewStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store';
import { ProtectedAnalysisInventory } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-analysis-inventory';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { ProtectedAnalysisReviewModule } from './protected-analysis-review.module';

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

const MEETING_ID = '77777777-7777-4777-8777-777777777777';
const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const CANDIDATE_ID = '22222222-2222-4222-8222-222222222222';
const DECISION_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '88888888-8888-4888-8888-888888888888';
const SNAPSHOT_ID = '99999999-9999-4999-8999-999999999999';
const EXT_REF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORIGIN = 'http://localhost:3000';

describe('Duplicate review HTTP & OpenAPI contract', () => {
  let app: INestApplication;
  let duplicates: jest.Mocked<
    Pick<
      PostgresDuplicateReviewStore,
      'listScopedCandidates' | 'decideDuplicate' | 'approveLinkExisting'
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
      approveLinkExisting: jest.fn().mockResolvedValue({
        kind: 'APPROVED',
        approvalId: APPROVAL_ID,
        snapshotId: SNAPSHOT_ID,
        duplicateDecisionId: DECISION_ID,
        externalReferenceId: EXT_REF_ID,
      }),
    };

    const reviewModule = ProtectedAnalysisReviewModule.registerAsync({
      useFactory: () => ({
        runner: {
          $transaction: jest.fn(),
        } as never,
        content: {
          load: jest.fn(),
        } as never,
        policy: {
          authorize: jest.fn(),
          duplicateComplete: jest.fn(),
        },
        duplicates: duplicates as unknown as PostgresDuplicateReviewStore,
      }),
    });

    @Global()
    @Module({
      providers: [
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
      exports: [ConfigService],
    })
    class MockConfigModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [MockConfigModule, reviewModule],
    })
      .overrideProvider(ProtectedAnalysisInventory)
      .useValue({})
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

    // Non-link choice with candidateRef or source rejected with 400
    await request(server)
      .post(`/analysis-items/${ITEM_ID}/duplicates/decision`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'dup-k-bad')
      .send({ choice: 'CREATE_NEW', candidateRef: 'PROJ-1' })
      .expect(400);

    // Error status mappings on decideDuplicate: 404, 412, 409
    duplicates.decideDuplicate.mockRejectedValueOnce(
      new Error('duplicate-review-not-authorized'),
    );
    await request(server)
      .post(`/analysis-items/${ITEM_ID}/duplicates/decision`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'dup-k-404')
      .send(decisionBody)
      .expect(404);

    duplicates.decideDuplicate.mockRejectedValueOnce(
      new Error('duplicate-review-stale-version'),
    );
    await request(server)
      .post(`/analysis-items/${ITEM_ID}/duplicates/decision`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'dup-k-412')
      .send(decisionBody)
      .expect(412);

    duplicates.decideDuplicate.mockRejectedValueOnce(
      new Error('duplicate-review-conflict'),
    );
    await request(server)
      .post(`/analysis-items/${ITEM_ID}/duplicates/decision`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('If-Match', '"0"')
      .set('Idempotency-Key', 'dup-k-409')
      .send(decisionBody)
      .expect(409);

    // ProtectedAnalysisReviewController LINK_EXISTING approve flow + SSRF rejection + status mappings
    await request(server)
      .post(`/meetings/${MEETING_ID}/analysis/items/${ITEM_ID}/approve`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'link-ssrf')
      .send({
        choice: 'LINK_EXISTING',
        expectedVersion: 0,
        candidateRef: 'PROJ-42',
        source: 'EXTERNAL_JIRA',
        externalUrl: 'https://127.0.0.1/browse/PROJ-42',
      })
      .expect(400);

    const linked = await request(server)
      .post(`/meetings/${MEETING_ID}/analysis/items/${ITEM_ID}/approve`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'link-ok')
      .send({
        choice: 'LINK_EXISTING',
        expectedVersion: 0,
        candidateRef: 'PROJ-42',
        source: 'EXTERNAL_JIRA',
        externalUrl: 'https://company.atlassian.net/browse/PROJ-42',
        reason: 'Matches open sprint ticket',
      })
      .expect(200);
    expect(linked.headers['cache-control']).toBe('no-store');
    expect(linked.body).toEqual({
      kind: 'APPROVED',
      approvalId: APPROVAL_ID,
      snapshotId: SNAPSHOT_ID,
      duplicateDecisionId: DECISION_ID,
      externalReferenceId: EXT_REF_ID,
    });

    duplicates.approveLinkExisting.mockRejectedValueOnce(
      new Error('duplicate-review-stale-version'),
    );
    await request(server)
      .post(`/meetings/${MEETING_ID}/analysis/items/${ITEM_ID}/approve`)
      .set('x-test-auth', 'ok')
      .set('Origin', ORIGIN)
      .set('Idempotency-Key', 'link-412')
      .send({
        choice: 'LINK_EXISTING',
        expectedVersion: 0,
        candidateRef: 'PROJ-42',
        source: 'EXTERNAL_JIRA',
      })
      .expect(412);
  });
});
