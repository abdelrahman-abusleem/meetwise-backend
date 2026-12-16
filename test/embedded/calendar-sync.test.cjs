const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  CalendarHttpService,
} = require('../../apps/api/src/modules/calendar/calendar-http.service.ts');
const {
  ActorAuthorityService,
} = require('../../apps/api/src/modules/auth/services/actor-authority.service.ts');
const {
  CalendarOccurrenceSync,
} = require('../../libs/meetings/src/application/calendar/calendar-occurrence-sync.ts');
const {
  GoogleCalendarOAuth,
  GoogleCalendarSecretCipher,
  GOOGLE_CALENDAR_SCOPE,
} = require('../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth.ts');
const {
  GoogleCalendarOccurrenceReader,
} = require('../../libs/meetings/src/infrastructure/calendar/google-calendar-occurrence-reader.ts');
const {
  PostgresCalendarSyncRepository,
} = require('../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository.ts');

function client(db) {
  const run = (parts, values) => {
    const query = Prisma.sql(parts, ...values);
    return db.query(query.text, query.values);
  };
  return {
    $queryRaw: async (parts, ...values) => (await run(parts, values)).rows,
    $executeRaw: async (parts, ...values) =>
      (await run(parts, values)).affectedRows,
  };
}

test('consent and occurrence sync survive new service instances and persist atomically', async () => {
  const db = new PGlite();
  try {
    const root = path.resolve(__dirname, '../../prisma/migrations');
    for (const name of readdirSync(root)
      .filter((item) => /^\d/.test(item))
      .sort())
      await db.exec(
        readFileSync(path.join(root, name, 'migration.sql'), 'utf8'),
      );

    const owner = randomUUID();
    const other = randomUUID();
    async function createActor(id) {
      const familyId = randomUUID();
      await db.query(
        "INSERT INTO users (id,email,name,role,password_hash,updated_at) VALUES ($1,$2,'Calendar Test','OWNER','unusable',now())",
        [id, id + '@example.invalid'],
      );
      await db.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES ($1,$2,$3,0,now()+interval '1 day',now())",
        [familyId, id, familyId],
      );
      return { id, familyId, tokenVersion: 0 };
    }

    const actor = await createActor(owner);
    const outsider = await createActor(other);
    const meeting = randomUUID();
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const moved = new Date(Date.now() + 172_800_000).toISOString();
    const staleMeetingTime = new Date(Date.now() + 3_600_000).toISOString();
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,scheduled_at,time_zone,join_url,schedule_version,version) VALUES ($1,'GENERAL','COMPANY','Synthetic recurring occurrence',$2,$2,'SCHEDULED',$3,'Africa/Cairo','https://meet.google.com/abc-defg-hij',1,1)",
        [meeting, owner, staleMeetingTime],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES ($1,$2,'MEETING_ADMIN')",
        [meeting, owner],
      );
    });

    let revision = '"before"';
    let current = start;
    let cancelled = false;
    const provider = async (input, init) => {
      const url = new URL(input);
      if (url.hostname === 'oauth2.googleapis.com') {
        const grant = init.body.get('grant_type');
        if (grant === 'authorization_code') {
          assert.equal(init.body.get('code'), 'synthetic-code');
          assert.match(init.body.get('code_verifier'), /^[a-z0-9_-]{43}$/i);
          return Response.json({
            scope: GOOGLE_CALENDAR_SCOPE,
            refresh_token: 'test-refresh-token',
          });
        }
        assert.equal(init.body.get('refresh_token'), 'test-refresh-token');
        return Response.json({
          access_token: 'test-bearer',
          token_type: 'Bearer',
        });
      }
      assert.equal(init.headers.Authorization, 'Bearer test-bearer');
      const event = cancelled
        ? { id: 'test-instance', status: 'cancelled' }
        : {
            id: 'test-instance',
            etag: revision,
            status: 'confirmed',
            recurringEventId: 'test-series',
            originalStartTime: { dateTime: start },
            start: { dateTime: current, timeZone: 'Africa/Cairo' },
          };
      if (url.pathname.endsWith('test-series')) {
        return Response.json({
          id: 'test-series',
          status: 'confirmed',
          recurrence: ['RRULE:FREQ=WEEKLY'],
          start: { dateTime: start, timeZone: 'Africa/Cairo' },
        });
      }
      return Response.json(
        url.pathname.endsWith('test-instance')
          ? event
          : {
              items: [event],
              timeZone: 'Africa/Cairo',
              nextSyncToken: 'next-opaque-token',
            },
      );
    };

    const prisma = {
      ...client(db),
      $transaction: (work) => db.transaction((tx) => work(client(tx))),
    };
    const config = {
      clientId: 'synthetic-id',
      clientSecret: 'synthetic-secret',
      redirectUri:
        'https://meetwise.example.invalid/calendar/oauth/google/callback',
      keyring: {
        activeVersion: 'test_v1',
        keys: { test_v1: Buffer.alloc(32, 90).toString('base64') },
      },
    };
    const authority = new ActorAuthorityService();
    let api = new CalendarHttpService(prisma, authority, config, provider);
    const authorize = new URL(await api.start(actor));
    const state = authorize.searchParams.get('state');
    assert.equal(authorize.searchParams.get('scope'), GOOGLE_CALENDAR_SCOPE);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    await assert.rejects(api.callback(outsider, state, 'synthetic-code'), {
      status: 400,
    });
    api = new CalendarHttpService(prisma, authority, config, provider);
    await api.callback(actor, state, 'synthetic-code');
    await assert.rejects(api.callback(actor, state, 'synthetic-code'), {
      status: 400,
    });
    const { id } = (await api.list(actor)).items[0];
    assert.deepEqual((await api.list(outsider)).items, []);
    await assert.rejects(api.queue(outsider, id), { status: 404 });
    await assert.rejects(
      api.bind(outsider, meeting, {
        connectionId: id,
        eventId: 'test-instance',
      }),
      { status: 404 },
    );
    await api.bind(actor, meeting, {
      connectionId: id.toUpperCase(),
      eventId: 'test-instance',
    });
    await assert.rejects(
      api.unbind(actor, meeting, '"999"'),
      { status: 412 },
    );
    await assert.rejects(
      api.bind(actor, meeting, {
        connectionId: id,
        eventId: 'bad..id',
      }),
      { status: 400 },
    );
    assert.deepEqual(
      (await db.query('SELECT recurrence FROM calendar_series')).rows[0]
        .recurrence,
      ['RRULE:FREQ=WEEKLY'],
    );
    await api.unbind(actor, meeting);
    assert.equal(
      (await db.query('SELECT * FROM calendar_series')).rows.length,
      0,
    );
    await api.bind(actor, meeting, {
      connectionId: id,
      eventId: 'test-instance',
    });
    await db.query('UPDATE users SET must_change_password=true WHERE id=$1', [
      owner,
    ]);
    assert.equal(await new PostgresCalendarSyncRepository(prisma, new GoogleCalendarSecretCipher(config.keyring)).snapshot(id), null);
    await db.query('UPDATE users SET must_change_password=false WHERE id=$1', [
      owner,
    ]);

    const cipher = new GoogleCalendarSecretCipher(config.keyring);
    const repo = new PostgresCalendarSyncRepository(prisma, cipher);
    const oauth = new GoogleCalendarOAuth(config, provider);
    const reader = new GoogleCalendarOccurrenceReader(
      async (snapshot) => oauth.accessToken(await repo.refreshToken(snapshot)),
      provider,
    );
    const runner = new CalendarOccurrenceSync(repo, reader);
    revision = '"moved"';
    current = moved;
    const stale = await repo.snapshot(id);
    await db.exec(
      "CREATE FUNCTION reject_calendar_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END; $$; CREATE TRIGGER reject_calendar_outbox BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION reject_calendar_outbox()",
    );
    await assert.rejects(runner.sync(id), /injected/);
    assert.deepEqual(await repo.snapshot(id), stale);
    assert.equal(
      (await db.query('SELECT schedule_version FROM meetings')).rows[0]
        .schedule_version,
      2,
    );
    await db.exec('DROP TRIGGER reject_calendar_outbox ON outbox_events');
    assert.equal(await runner.sync(id), 'COMMITTED');
    assert.equal(
      await repo.commit(stale, 'bad', () => {
        throw new Error('stale committed');
      }),
      'CONFLICT',
    );
    const [updated] = (
      await db.query('SELECT scheduled_at, schedule_version FROM meetings')
    ).rows;
    assert.equal(updated.scheduled_at.toISOString(), moved);
    assert.equal(updated.schedule_version, 3);
    assert.equal((await repo.snapshot(id)).cursor, 'next-opaque-token');
    const [stored] = (
      await db.query(
        'SELECT refresh_token_ciphertext,sync_token_ciphertext FROM calendar_connections',
      )
    ).rows;
    assert.doesNotMatch(
      JSON.stringify(stored),
      /test-refresh-token|next-opaque-token/,
    );
    assert.equal(
      (
        await db.query(
          "SELECT * FROM outbox_events WHERE type='meeting.rescheduled.v1'",
        )
      ).rows.length,
      2,
    );

    cancelled = true;
    assert.equal(await runner.sync(id), 'COMMITTED');
    assert.equal(await runner.sync(id), 'COMMITTED');
    assert.equal(
      (
        await db.query(
          "SELECT * FROM calendar_sync_notices WHERE reason='SOURCE_CANCELLED'",
        )
      ).rows.length,
      1,
    );
    await assert.rejects(
      db.query('DELETE FROM calendar_sync_notices'),
      /immutable/,
    );
    await api.disconnect(actor, id);
    assert.equal(await repo.snapshot(id), null);
    assert.equal(
      (await db.query('SELECT lifecycle FROM meetings')).rows[0].lifecycle,
      'SCHEDULED',
    );
    assert.equal(
      (await db.query('SELECT * FROM calendar_bindings')).rows.length,
      0,
    );
  } finally {
    await db.close();
  }
});
