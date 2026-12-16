import { createRequire } from 'node:module';

const loadCjs = createRequire(__filename);
const contract = loadCjs(
  '../../../../../test/fixtures/phase2-contract.cjs',
) as {
  assertImplementedDeclarations: () => void;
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

const UUID1 = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const UUID3 = '33333333-3333-4333-8333-333333333333';
const UUID4 = '44444444-4444-4444-8444-444444444444';
const UUID5 = '55555555-5555-4555-8555-555555555555';
const ISO = '2026-12-16T10:00:00.000Z';

describe('X4 canonical endpoints OpenAPI contract parity (Review #7 P1-3 & P2-4)', () => {
  it('validates all 81 IMPLEMENTED_LOCAL declarations and R04 security invariants', () => {
    contract.assertImplementedDeclarations();
  });

  it('matches exact runtime request and response shapes for all 16 newly promoted X4 routes', () => {
    // 1. GET /departments
    contract.assertHttpContract('/departments', 'get', 200, {
      items: [
        {
          id: UUID1,
          kind: 'TECH',
          status: 'ACTIVE',
          createdAt: ISO,
          myRole: 'ADMIN',
        },
      ],
    });

    // 2. PATCH /meetings/{meetingId}
    contract.assertRequestContract(
      '/meetings/{meetingId}',
      'patch',
      { title: 'Updated Sprint Sync', visibility: 'DEPARTMENT' },
      true,
    );
    contract.assertRequestContract(
      '/meetings/{meetingId}',
      'patch',
      { unknownField: true },
      false,
    );
    contract.assertHttpContract('/meetings/{meetingId}', 'patch', 200, {
      id: UUID1,
      kind: 'TECH',
      departmentId: UUID2,
      visibility: 'DEPARTMENT',
      title: 'Updated Sprint Sync',
      lifecycle: 'SCHEDULED',
      version: 1,
      scheduleVersion: 1,
    });

    // 3. GET /meetings/{meetingId}/transcript
    contract.assertHttpContract(
      '/meetings/{meetingId}/transcript',
      'get',
      200,
      {
        meetingId: UUID1,
        transcriptId: UUID2,
        revision: 1,
        state: 'COMPLETE',
        isPartial: false,
        totalSegments: 1,
        items: [
          {
            segmentId: UUID3,
            ordinal: 0,
            startMs: 0,
            endMs: 1200,
            text: 'Ship phase 7.',
            language: 'en',
            speakerLabel: 'Speaker 1',
            speakerTrust: 'INTERNAL',
            identityStatus: 'VERIFIED',
          },
        ],
        nextCursor: null,
      },
    );

    // 4. POST /meetings/{meetingId}/analysis-runs (no chunkIndexes!)
    contract.assertRequestContract(
      '/meetings/{meetingId}/analysis-runs',
      'post',
      { analysisOutputLanguage: 'ar' },
      true,
    );
    contract.assertRequestContract(
      '/meetings/{meetingId}/analysis-runs',
      'post',
      { analysisOutputLanguage: 'en', chunkIndexes: [0] },
      false,
    );
    contract.assertHttpContract(
      '/meetings/{meetingId}/analysis-runs',
      'post',
      202,
      {
        kind: 'CREATED',
        runId: UUID2,
        meetingId: UUID1,
        analysisLanguage: 'ar',
      },
    );

    // 5. PATCH /analysis-items/{itemId} — RuntimeReviewEditResult includes revisionId!
    contract.assertRequestContract(
      '/analysis-items/{itemId}',
      'patch',
      { expectedVersion: 0, title: 'Updated', body: 'Updated body' },
      true,
    );
    contract.assertHttpContract('/analysis-items/{itemId}', 'patch', 200, {
      itemId: UUID1,
      version: 1,
      revisionId: UUID2,
    });

    // 6. POST /analysis-items/{itemId}/approve — KEEP_INTERNAL, CREATE_NEW, LINK_EXISTING!
    contract.assertRequestContract(
      '/analysis-items/{itemId}/approve',
      'post',
      { expectedVersion: 0, choice: 'KEEP_INTERNAL' },
      true,
    );
    contract.assertHttpContract(
      '/analysis-items/{itemId}/approve',
      'post',
      200,
      {
        kind: 'APPROVED',
        approvalId: UUID1,
        snapshotId: UUID2,
      },
    );
    contract.assertHttpContract(
      '/analysis-items/{itemId}/approve',
      'post',
      200,
      {
        kind: 'APPROVED',
        approvalId: UUID1,
        snapshotId: UUID2,
        executionId: UUID3,
      },
    );
    contract.assertHttpContract(
      '/analysis-items/{itemId}/approve',
      'post',
      200,
      {
        kind: 'APPROVED',
        approvalId: UUID1,
        snapshotId: UUID2,
        duplicateDecisionId: UUID4,
        externalReferenceId: UUID5,
      },
    );

    // 7. POST /analysis-items/{itemId}/reject — RuntimeReviewRejectionResult!
    contract.assertRequestContract(
      '/analysis-items/{itemId}/reject',
      'post',
      { expectedVersion: 0, reason: 'Out of scope' },
      true,
    );
    contract.assertHttpContract(
      '/analysis-items/{itemId}/reject',
      'post',
      200,
      {
        kind: 'REJECTED',
        rejectionId: UUID1,
      },
    );

    // 8. POST /meetings/{meetingId}/approve-remaining/preview — RuntimeBulkPreviewResult!
    contract.assertHttpContract(
      '/meetings/{meetingId}/approve-remaining/preview',
      'post',
      200,
      {
        token: '1765800000000.1765800120000.deadbeef',
        preview: {
          eligibleIds: [UUID1],
          excluded: [],
          counts: {
            ready: 1,
            missing: 0,
            duplicatePending: 0,
            alreadyApproved: 0,
          },
        },
        expiresAtMs: 1765800120000,
      },
    );

    // 9. POST /meetings/{meetingId}/approve-remaining/confirm — RuntimeBulkConfirmResult!
    contract.assertRequestContract(
      '/meetings/{meetingId}/approve-remaining/confirm',
      'post',
      { token: 'tok', acceptedIds: [UUID1], confirmPartial: false },
      true,
    );
    contract.assertHttpContract(
      '/meetings/{meetingId}/approve-remaining/confirm',
      'post',
      200,
      {
        requestId: UUID1,
        approvedItemIds: [UUID2],
        alreadyApprovedItemIds: [],
        excluded: [{ id: UUID3, reason: 'DUPLICATE_PENDING' }],
        executionIds: [],
      },
    );

    // 10-12. Integrations connections list / create / test
    contract.assertHttpContract('/integrations/connections', 'get', 200, {
      items: [
        {
          id: UUID1,
          provider: 'GITHUB',
          departmentId: UUID2,
          displayName: 'GitHub Prod',
          baseUrl: 'https://api.github.com',
          targetKey: 'org/repo',
          credentialConfigured: false,
          status: 'ACTIVE',
          lastTestedAt: null,
          lastTestStatus: null,
          createdAt: ISO,
        },
      ],
      nextCursor: null,
    });
    contract.assertRequestContract(
      '/integrations/connections',
      'post',
      {
        provider: 'GITHUB',
        displayName: 'GitHub Prod',
        baseUrl: 'https://api.github.com',
        targetKey: 'org/repo',
      },
      true,
    );
    contract.assertHttpContract('/integrations/connections', 'post', 201, {
      id: UUID1,
      provider: 'GITHUB',
      departmentId: null,
      displayName: 'GitHub Prod',
      baseUrl: 'https://api.github.com',
      targetKey: 'org/repo',
      credentialConfigured: false,
      status: 'ACTIVE',
      lastTestedAt: null,
      lastTestStatus: null,
      createdAt: ISO,
    });
    contract.assertHttpContract(
      '/integrations/connections/{connectionId}/test',
      'post',
      200,
      {
        connectionId: UUID1,
        provider: 'GITHUB',
        status: 'UNCONFIGURED_CREDENTIALS',
        testedAt: ISO,
      },
    );

    // 13-15. Users directory GET /users, GET /users/{id}, PATCH /users/{id}
    const userView = {
      id: UUID1,
      email: 'owner@example.invalid',
      name: 'Owner',
      role: 'OWNER',
      isActive: true,
      mustChangePassword: false,
      createdAt: ISO,
      updatedAt: ISO,
    };
    contract.assertHttpContract('/users', 'get', 200, {
      items: [userView],
      nextCursor: null,
    });
    contract.assertHttpContract('/users/{id}', 'get', 200, userView);
    contract.assertRequestContract(
      '/users/{id}',
      'patch',
      { name: 'Updated Name', isActive: true, role: 'MANAGER' },
      true,
    );
    contract.assertHttpContract('/users/{id}', 'patch', 200, userView);

    // 16. GET /audit-events
    contract.assertHttpContract('/audit-events', 'get', 200, {
      items: [
        {
          id: UUID1,
          category: 'TRANSCRIPT_ACCESS',
          action: 'transcript_access.grant',
          meetingId: UUID2,
          actorId: UUID3,
          targetId: UUID4,
          recordedAt: ISO,
        },
      ],
      nextCursor: null,
    });
  });
});
