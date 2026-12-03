const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const {
  BulkApprovalPreview,
} = require('../../libs/meetings/src/infrastructure/analysis/bulk-approval-preview.ts');
const now = 100000;
function fixture() {
  const key = randomBytes(32),
    ttl = 1500;
  const previewer = new BulkApprovalPreview(key, ttl);
  const context = {
    actorId: randomUUID(),
    familyId: randomUUID(),
    meetingId: randomUUID(),
    tokenVersion: 0,
  };
  const items = [
    {
      id: randomUUID(),
      itemVersion: 1,
      status: 'PENDING',
      duplicatePending: false,
    },
    {
      id: randomUUID(),
      itemVersion: 2,
      status: 'NEEDS_EDITS',
      duplicatePending: false,
    },
  ];
  const facts = {
    meetingKind: 'GENERAL',
    meetingVersion: 2,
    authorized: true,
    items,
  };
  const preview = previewer.issue(context, facts, now);
  const request = {
    token: preview.token,
    acceptedIds: [items[0].id],
    confirmPartial: true,
    idempotencyKey: 'test-key',
  };
  return { key, ttl, previewer, context, facts, preview, request };
}
test('preview is signed, ordered, and restart-verifiable; confirm returns IDs only', () => {
  const f = fixture();
  const p = new BulkApprovalPreview(f.key, f.ttl);
  const result = p.confirm(
    f.context,
    { ...f.facts, items: [...f.facts.items].reverse() },
    now + 1,
    f.request,
  );
  assert.deepEqual(result.approvedItemIds, f.request.acceptedIds);
  assert.deepEqual(result.excluded, [
    { id: f.facts.items[1].id, reason: 'NOT_READY' },
  ]);
  assert.equal(result.executionRowsNotCreatedHere, true);
  assert.equal(f.preview.expiresAtMs, now + f.ttl);
  assert(!f.preview.token.includes(f.context.actorId));
});
test('token cannot be forged, modified, backdated or used at expiry', () => {
  const f = fixture();
  for (const token of [
    f.request.token.slice(0, -1) + (f.request.token.endsWith('0') ? '1' : '0'),
    f.request.token.replace(String(now + f.ttl), String(now + 2 * f.ttl)),
  ])
    assert.throws(
      () =>
        f.previewer.confirm(f.context, f.facts, now, { ...f.request, token }),
      /stale/,
    );
  for (const time of [now - 1, now + f.ttl, now + f.ttl + 1])
    assert.throws(
      () => f.previewer.confirm(f.context, f.facts, time, f.request),
      /stale/,
    );
  assert.throws(
    () =>
      new BulkApprovalPreview(randomBytes(32), f.ttl).confirm(
        f.context,
        f.facts,
        now,
        f.request,
      ),
    /stale/,
  );
});
test('context and session changes invalidate preview; current authorization is mandatory', () => {
  const f = fixture();
  for (const field of ['actorId', 'familyId', 'meetingId', 'tokenVersion'])
    assert.throws(
      () =>
        f.previewer.confirm(
          {
            ...f.context,
            [field]: field === 'tokenVersion' ? 1 : randomUUID(),
          },
          f.facts,
          now,
          f.request,
        ),
      /stale/,
    );
  assert.throws(
    () =>
      f.previewer.confirm(
        f.context,
        { ...f.facts, authorized: false },
        now,
        f.request,
      ),
    /not-authorized/,
  );
});
test('every snapshot change requires fresh preview even for excluded or newly added items', () => {
  const f = fixture();
  for (const facts of [
    { ...f.facts, meetingVersion: 3 },
    { ...f.facts, meetingKind: 'TECH' },
    { ...f.facts, items: f.facts.items.slice(0, 1) },
    {
      ...f.facts,
      items: [
        ...f.facts.items,
        {
          id: randomUUID(),
          status: 'PENDING',
          itemVersion: 0,
          duplicatePending: false,
        },
      ],
    },
    ...['itemVersion', 'status', 'duplicatePending'].map((field) => ({
      ...f.facts,
      items: f.facts.items.map((item, i) =>
        i === 1
          ? {
              ...item,
              [field]:
                field === 'itemVersion'
                  ? 3
                  : field === 'status'
                    ? 'PENDING'
                    : true,
            }
          : item,
      ),
    })),
  ])
    assert.throws(
      () => f.previewer.confirm(f.context, facts, now, f.request),
      /stale/,
    );
});
test('partial confirmation and accepted items must match the reviewed set', () => {
  const f = fixture();
  assert.throws(
    () =>
      f.previewer.confirm(f.context, f.facts, now, {
        ...f.request,
        confirmPartial: false,
      }),
    /CONFIRM_PARTIAL_REQUIRED/,
  );
  assert.throws(
    () =>
      f.previewer.confirm(f.context, f.facts, now, {
        ...f.request,
        acceptedIds: [f.facts.items[1].id],
      }),
    /UNPREVIEWED_ACCEPTANCE/,
  );
  assert.throws(
    () =>
      f.previewer.confirm(f.context, f.facts, now, {
        ...f.request,
        idempotencyKey: '',
      }),
    /invalid/,
  );
});
test('configuration and incomplete readiness facts fail closed', () => {
  const f = fixture();
  for (const ttl of [undefined, 0, -1, 1.1])
    assert.throws(() => new BulkApprovalPreview(f.key, ttl), /invalid/);
  assert.throws(
    () => new BulkApprovalPreview(randomBytes(31), f.ttl),
    /invalid/,
  );
  assert.throws(
    () =>
      f.previewer.issue(
        f.context,
        {
          ...f.facts,
          items: [{ ...f.facts.items[0], duplicatePending: undefined }],
        },
        now,
      ),
    /invalid/,
  );
});
