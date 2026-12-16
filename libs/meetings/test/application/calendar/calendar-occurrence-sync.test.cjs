const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  planCalendarOccurrences,
  CalendarOccurrenceSync,
} = require('../../../src/application/calendar/calendar-occurrence-sync.ts');
const original = '2026-12-10T09:00:00.000Z';
const moved = '2026-12-11T10:00:00.000Z';
const binding = {
  meetingId: 'meeting-one',
  eventId: 'series-one',
  originalStartAtUtc: original,
  sourceRevision: 'old',
  scheduledAtUtc: original,
  timeZone: 'Africa/Cairo',
  scheduleVersion: 4,
  lifecycle: 'SCHEDULED',
  sourceAuthorized: true,
};
const occurrence = {
  eventId: binding.eventId,
  originalStartAtUtc: original,
  revision: 'new',
  state: 'ACTIVE',
  scheduledAtUtc: moved,
  timeZone: 'Africa/Cairo',
};

test('recurrence exception keeps immutable original identity and only reschedules its occurrence', () => {
  const sibling = {
    ...binding,
    meetingId: 'sibling',
    originalStartAtUtc: moved,
  };
  const result = planCalendarOccurrences([binding, sibling], [occurrence]);
  assert.deepEqual(result, [
    {
      kind: 'RESCHEDULE',
      meetingId: 'meeting-one',
      expectedScheduleVersion: 4,
      sourceRevision: 'new',
      scheduledAtUtc: moved,
      timeZone: 'Africa/Cairo',
    },
  ]);
  assert.equal(binding.originalStartAtUtc, original);
  assert.deepEqual(planCalendarOccurrences([], [occurrence]), []);
});

test('missing and unchanged events are no-ops; changed revision with same time only acknowledges', () => {
  assert.deepEqual(planCalendarOccurrences([binding], []), []);
  assert.deepEqual(
    planCalendarOccurrences([binding], [{ ...occurrence, revision: 'old' }]),
    [],
  );
  assert.deepEqual(
    planCalendarOccurrences(
      [binding],
      [{ ...occurrence, scheduledAtUtc: original }],
    ),
    [{ kind: 'ACKNOWLEDGE', meetingId: 'meeting-one', sourceRevision: 'new' }],
  );
});

test('lost authority, cancellation, and terminal/in-progress meetings preserve known schedule', () => {
  for (const [current, event, reason] of [
    [
      { ...binding, sourceAuthorized: false },
      occurrence,
      'SOURCE_AUTHORITY_LOST',
    ],
    [
      binding,
      {
        ...occurrence,
        state: 'CANCELLED',
        scheduledAtUtc: null,
        timeZone: null,
      },
      'SOURCE_CANCELLED',
    ],
    ...['CANCELLED', 'ENDED', 'IN_PROGRESS'].map((lifecycle) => [
      { ...binding, lifecycle },
      occurrence,
      'MEETING_NOT_SCHEDULABLE',
    ]),
  ])
    assert.deepEqual(planCalendarOccurrences([current], [event]), [
      {
        kind: 'NOTICE',
        meetingId: 'meeting-one',
        sourceRevision: 'new',
        reason,
      },
    ]);
});

test('malformed provider data, duplicate slots and version exhaustion fail closed', () => {
  for (const event of [
    { ...occurrence, scheduledAtUtc: '2026-02-30T10:00:00.000Z' },
    { ...occurrence, timeZone: '+03:00' },
    { ...occurrence, originalStartAtUtc: '' },
  ])
    assert.throws(() => planCalendarOccurrences([binding], [event]), /invalid/);
  assert.throws(
    () => planCalendarOccurrences([binding], [occurrence, occurrence]),
    /duplicate/,
  );
  assert.throws(
    () =>
      planCalendarOccurrences(
        [{ ...binding, scheduleVersion: 2147483647 }],
        [occurrence],
      ),
    /exhausted/,
  );
});

test('fetch precedes commit; fresh locked bindings determine the plan; cursor shares commit', async () => {
  const order = [];
  const snapshot = {
    connectionId: 'connection',
    version: 3,
    cursor: 'old-cursor',
  };
  const sync = new CalendarOccurrenceSync(
    {
      snapshot: async () => snapshot,
      commit: async (expected, cursor, plan) => {
        order.push('commit');
        assert.equal(expected, snapshot);
        assert.equal(cursor, 'new-cursor');
        assert.equal(
          plan([{ ...binding, sourceAuthorized: false }])[0].kind,
          'NOTICE',
        );
        return 'CONFLICT';
      },
    },
    {
      read: async () => {
        order.push('fetch');
        return { occurrences: [occurrence], nextCursor: 'new-cursor' };
      },
    },
  );
  assert.equal(await sync.sync('connection'), 'CONFLICT');
  assert.deepEqual(order, ['fetch', 'commit']);
});

test('reader failure or malformed batch never advances cursor; disconnected source never fetches', async () => {
  let commits = 0;
  const repository = {
    snapshot: async () => ({
      connectionId: 'connection',
      version: 0,
      cursor: null,
    }),
    commit: async () => {
      commits++;
      return 'COMMITTED';
    },
  };
  const failed = new CalendarOccurrenceSync(repository, {
    read: async () => {
      throw new Error('revoked');
    },
  });
  await assert.rejects(failed.sync('connection'), /revoked/);
  const malformed = new CalendarOccurrenceSync(repository, {
    read: async () => ({
      nextCursor: 'next',
      occurrences: [{ ...occurrence, revision: '' }],
    }),
  });
  await assert.rejects(malformed.sync('connection'), /invalid/);
  assert.equal(commits, 0);
  assert.equal(
    await new CalendarOccurrenceSync(
      { ...repository, snapshot: async () => null },
      {
        read: async () => {
          throw new Error('must not fetch');
        },
      },
    ).sync('connection'),
    'UNAVAILABLE',
  );
});

test('Google restarts an expired incremental scan and keeps provider slot identity', async () => {
  const {
    GoogleCalendarOccurrenceReader,
  } = require('../../../src/infrastructure/calendar/google-calendar-occurrence-reader.ts');
  const requests = [];
  const pages = [
    {
      nextPageToken: 'expired-page',
      timeZone: 'Africa/Cairo',
      items: [{ id: 'old', status: 'cancelled' }],
    },
    410,
    {
      nextPageToken: 'fresh-page',
      timeZone: 'Africa/Cairo',
      items: [
        {
          id: 'instance',
          recurringEventId: 'series',
          etag: 'moved',
          status: 'confirmed',
          originalStartTime: { dateTime: '2026-12-10T11:00:00+02:00' },
          start: {
            dateTime: '2026-12-11T12:00:00+02:00',
            timeZone: 'Africa/Cairo',
          },
        },
      ],
    },
    { nextSyncToken: 'new-cursor', timeZone: 'Africa/Cairo', items: [] },
  ];
  const reader = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async (url, init) => {
      requests.push(new URL(url));
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer synthetic-bearer');
      const next = pages.shift();
      return next === 410
        ? new Response(null, { status: 410 })
        : Response.json(next);
    },
  );
  const result = await reader.read({
    connectionId: 'connection',
    version: 6,
    cursor: 'expired',
  });
  assert.deepEqual(
    requests.map(({ searchParams }) => [
      searchParams.get('syncToken'),
      searchParams.get('pageToken'),
      searchParams.get('singleEvents'),
      searchParams.get('showDeleted'),
    ]),
    [
      ['expired', null, 'true', 'true'],
      ['expired', 'expired-page', 'true', 'true'],
      [null, null, 'true', null],
      [null, 'fresh-page', 'true', null],
    ],
  );
  assert.deepEqual(result, {
    occurrences: [
      {
        eventId: 'series',
        providerEventId: 'instance',
        originalStartAtUtc: original,
        revision: 'moved',
        state: 'ACTIVE',
        scheduledAtUtc: moved,
        timeZone: 'Africa/Cairo',
      },
    ],
    nextCursor: 'new-cursor',
    fullSnapshot: true,
  });
  assert.deepEqual(
    planCalendarOccurrences([binding], [], result.fullSnapshot),
    [
      {
        kind: 'NOTICE',
        meetingId: binding.meetingId,
        reason: 'SOURCE_CANCELLED',
        sourceRevision: 'missing-from-full-sync',
      },
    ],
  );
});

test('Google rejects pagination cycles and never exposes partial cursors', async () => {
  const {
    GoogleCalendarOccurrenceReader,
  } = require('../../../src/infrastructure/calendar/google-calendar-occurrence-reader.ts');
  let requested = 0;
  const reader = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async () => {
      requested++;
      return Response.json({
        nextPageToken: 'repeated',
        timeZone: 'UTC',
        items: [],
      });
    },
  );
  await assert.rejects(
    reader.read({ connectionId: 'connection', version: 0, cursor: null }),
    /calendar-provider-invalid-response/,
  );
  assert.equal(requested, 2);
});

test('calendar secret envelopes are bound to purpose and identity and detect tampering', () => {
  const {
    GoogleCalendarSecretCipher,
  } = require('../../../src/infrastructure/calendar/google-calendar-oauth.ts');
  const cipher = new GoogleCalendarSecretCipher({
    activeVersion: 'v1',
    keys: { v1: Buffer.alloc(32, 0x8e).toString('base64') },
  });
  const stored = cipher.seal('opaque-refresh', 'refresh', 'connection');
  assert.equal(cipher.open(stored, 'refresh', 'connection'), 'opaque-refresh');
  assert.throws(
    () => cipher.open(stored, 'cursor', 'connection'),
    /secret-unavailable/,
  );
  assert.throws(
    () => cipher.open(stored, 'refresh', 'other'),
    /secret-unavailable/,
  );
  const envelope = JSON.parse(stored);
  assert.throws(
    () =>
      cipher.open(
        JSON.stringify({
          ...envelope,
          tag: Buffer.alloc(16).toString('base64'),
        }),
        'refresh',
        'connection',
      ),
    /secret-unavailable/,
  );
});

test('Google Events API 401 and 403 insufficientPermissions trigger grant revocation while 403 rate limit stays transient', async () => {
  const {
    GoogleCalendarOccurrenceReader,
  } = require('../../../src/infrastructure/calendar/google-calendar-occurrence-reader.ts');
  const {
    GoogleCalendarGrantRevoked,
  } = require('../../../src/infrastructure/calendar/google-calendar-oauth.ts');
  const snapshot = { connectionId: 'conn', version: 1, cursor: null };

  const reader401 = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async () => new Response(null, { status: 401 }),
  );
  await assert.rejects(reader401.read(snapshot), GoogleCalendarGrantRevoked);

  const reader403Perm = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async () =>
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: 'insufficientPermissions' }] },
        }),
        { status: 403 },
      ),
  );
  await assert.rejects(reader403Perm.read(snapshot), GoogleCalendarGrantRevoked);

  const reader403Rate = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async () =>
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: 'rateLimitExceeded' }] },
        }),
        { status: 403 },
      ),
  );
  await assert.rejects(
    reader403Rate.read(snapshot),
    (err) =>
      !(err instanceof GoogleCalendarGrantRevoked) &&
      /calendar-provider-unavailable/.test(err.message),
  );
});

test('notification delivery policy accepts calendar notice kinds for worker delivery', () => {
  const {
    NotificationDeliveryPolicy,
  } = require('../../../src/domain/notification-delivery.policy.ts');
  const deliveryPolicy = new NotificationDeliveryPolicy();
  for (const kind of [
    'calendar.schedule_notice.v1',
    'calendar.binding_lost.v1',
  ]) {
    const decision = deliveryPolicy.validateStoredNotificationRow(
      {
        id: 'notif-1',
        recipientUserId: 'user-1',
        kind,
        resourceId: 'meeting-1',
        bodySafe: 'Calendar updated',
        state: 'UNREAD',
        createdAt: '2026-12-11T10:00:00.000Z',
        seenAt: null,
      },
      'notif-1',
    );
    assert.equal(decision, null);
  }
});

test('readSeries falls back to calendar primary timeZone when master start.timeZone is omitted and rejects calendar date rollover', async () => {
  const {
    GoogleCalendarOccurrenceReader,
  } = require('../../../src/infrastructure/calendar/google-calendar-occurrence-reader.ts');
  const reader = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async (url) => {
      const target = new URL(url);
      if (target.pathname.endsWith('/series-no-tz')) {
        return Response.json({
          id: 'series-no-tz',
          status: 'confirmed',
          recurrence: ['RRULE:FREQ=WEEKLY'],
          start: { dateTime: '2026-12-10T09:00:00Z' },
        });
      }
      return Response.json({ timeZone: 'Africa/Cairo', items: [] });
    },
  );
  const series = await reader.fetchSeries(
    { connectionId: 'conn', version: 1, cursor: null },
    'series-no-tz',
  );
  assert.deepEqual(series, {
    eventId: 'series-no-tz',
    recurrence: ['RRULE:FREQ=WEEKLY'],
    timeZone: 'Africa/Cairo',
  });

  const rolloverReader = new GoogleCalendarOccurrenceReader(
    async () => 'synthetic-bearer',
    async () =>
      Response.json({
        timeZone: 'UTC',
        nextSyncToken: 'tok',
        items: [
          {
            id: 'bad-date',
            etag: 'r1',
            status: 'confirmed',
            start: { dateTime: '2026-02-30T10:00:00Z', timeZone: 'UTC' },
          },
        ],
      }),
  );
  await assert.rejects(
    rolloverReader.read({ connectionId: 'conn', version: 1, cursor: null }),
    /calendar-provider-invalid-response/,
  );
});

test('planner short-circuits unchanged revisions before authority notices and blocks DRAFT reschedule', () => {
  assert.deepEqual(
    planCalendarOccurrences(
      [{ ...binding, sourceAuthorized: false }],
      [{ ...occurrence, revision: 'old' }],
    ),
    [],
  );
  assert.deepEqual(
    planCalendarOccurrences([{ ...binding, lifecycle: 'DRAFT' }], [occurrence]),
    [
      {
        kind: 'NOTICE',
        meetingId: 'meeting-one',
        sourceRevision: 'new',
        reason: 'MEETING_NOT_SCHEDULABLE',
      },
    ],
  );
});
