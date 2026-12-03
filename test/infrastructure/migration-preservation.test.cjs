const test = require('node:test');
const assert = require('node:assert/strict');
const {
  expectedCancellationUpgradeSnapshot,
} = require('../fixtures/cancellation-upgrade-snapshot.cjs');

const legacy = () => ({
  users: [{ id: 'synthetic-user', role: 'OWNER' }],
  meetings: [{ id: 'synthetic-meeting', version: 4 }],
  access: [{ user_id: 'synthetic-user', role: 'MEETING_ADMIN' }],
  audit: [{ id: 'synthetic-audit' }],
  outbox: [
    {
      id: 'synthetic-outbox',
      type: 'meeting.created.v1',
      aggregate_id: 'synthetic-meeting',
      aggregate_version: 0,
      payload: { meetingId: 'synthetic-meeting' },
      created_at: '2026-11-23T00:00:00Z',
      dispatched_at: null,
    },
  ],
});
const defaults = {
  aggregate_type: 'Meeting',
  event_version: 1,
  correlation_id: null,
  causation_id: null,
  attempts: 0,
  next_retry_at: null,
  locked_by: null,
  locked_until: null,
};
test('upgrade expectations preserve every legacy field and explicitly require eight additive defaults', () => {
  const before = legacy(),
    saved = structuredClone(before);
  const expected = expectedCancellationUpgradeSnapshot(before);
  assert.deepEqual(expected, {
    ...before,
    outbox: [{ ...before.outbox[0], ...defaults }],
  });
  assert.deepEqual(before, saved);
});
for (const [name, change] of [
  [
    'old payload',
    (value) => {
      value.outbox[0].payload.meetingId = 'changed';
    },
  ],
  [
    'old aggregate version',
    (value) => {
      value.outbox[0].aggregate_version = 1;
    },
  ],
  [
    'lost row',
    (value) => {
      value.outbox = [];
    },
  ],
  [
    'lost field',
    (value) => {
      delete value.outbox[0].type;
    },
  ],
  [
    'wrong additive default',
    (value) => {
      value.outbox[0].event_version = 2;
    },
  ],
  [
    'unknown added field',
    (value) => {
      value.outbox[0].unexpected = true;
    },
  ],
  [
    'changed user',
    (value) => {
      value.users[0].role = 'MEMBER';
    },
  ],
]) {
  test(name + ' still fails strict preservation comparison', () => {
    const expected = expectedCancellationUpgradeSnapshot(legacy()),
      actual = structuredClone(expected);
    change(actual);
    assert.throws(() => assert.deepEqual(actual, expected));
  });
}
test('empty outbox remains null without fabricated records', () => {
  assert.deepEqual(expectedCancellationUpgradeSnapshot({ outbox: null }), {
    outbox: null,
  });
});
for (const input of [
  null,
  {},
  { outbox: {} },
  { outbox: [null] },
  { outbox: [{ attempts: 7 }] },
]) {
  test('unexpected legacy schema fails before constructing a comparison', () => {
    assert.throws(() => expectedCancellationUpgradeSnapshot(input));
  });
}
