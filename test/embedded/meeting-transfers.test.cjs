// Actual PostgreSQL SQL and application transaction; single-connection embedded
// engine does not establish multi-connection locking or HTTP acceptance.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  MeetingAssignmentsService,
} = require('../../apps/api/src/modules/meetings/meeting-assignments.service.ts');
const {
  MeetingTransfersService,
} = require('../../apps/api/src/modules/meetings/meeting-transfers.service.ts');
const {
  ActorAuthorityService,
} = require('../../apps/api/src/modules/auth/services/actor-authority.service.ts');

function client(db) {
  const run = async (parts, values) => {
    const query = Prisma.sql(parts, ...values);
    return db.query(query.text, query.values);
  };
  return {
    $queryRaw: async (parts, ...values) => (await run(parts, values)).rows,
    $executeRaw: async (parts, ...values) =>
      (await run(parts, values)).affectedRows,
    user: {
      findUniqueOrThrow: async ({ where }) =>
        (await db.query('SELECT role FROM users WHERE id=$1', [where.id]))
          .rows[0],
    },
    authSession: {
      findUnique: async ({ where }) =>
        (
          await db.query(
            'SELECT expires_at AS "expiresAt" FROM auth_sessions WHERE id=$1',
            [where.id],
          )
        ).rows[0],
    },
  };
}

test('management transfer migration and real transaction preserve authorization, audit and replay', async () => {
  const db = new PGlite();
  try {
    const root = path.resolve(__dirname, '../../prisma/migrations');
    for (const name of readdirSync(root)
      .filter((x) => /^\d/.test(x))
      .sort())
      await db.exec(
        readFileSync(path.join(root, name, 'migration.sql'), 'utf8'),
      );
    const owner = randomUUID(),
      old = randomUUID(),
      target = randomUUID(),
      outsider = randomUUID();
    for (const [id, role] of [
      [owner, 'OWNER'],
      [old, 'MEMBER'],
      [target, 'MEMBER'],
      [outsider, 'MEMBER'],
    ]) {
      await db.query(
        "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic transfer user',$3,'unusable',CURRENT_TIMESTAMP)",
        [id, id + '@example.invalid', role],
      );
    }
    const department = randomUUID(),
      meeting = randomUUID();
    await db.query(
      "INSERT INTO departments(id,kind,status,updated_at) VALUES($1,'TECH','ACTIVE',CURRENT_TIMESTAMP)",
      [department],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_manage_meetings,updated_at) VALUES($3,$1,$2,'MEMBER',true,CURRENT_TIMESTAMP)",
      [department, target, randomUUID()],
    );
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'TECH',$2,'PRIVATE','Synthetic transfer',$3,$4)",
        [meeting, department, owner, old],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',true)",
        [meeting, old],
      );
    });
    const actors = {};
    for (const id of [owner, outsider]) {
      const familyId = randomUUID();
      await db.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$3,0,CURRENT_TIMESTAMP+interval '1 day',CURRENT_TIMESTAMP)",
        [familyId, id, 'synthetic-' + familyId],
      );
      actors[id] = { id, familyId, tokenVersion: 0 };
    }
    const service = new MeetingTransfersService(
      { $transaction: (work) => db.transaction((tx) => work(client(tx))) },
      new ActorAuthorityService(),
    );
    const body = { newMeetingAdminId: target, reason: 'Synthetic rotation' };
    await assert.rejects(
      service.transfer(actors[outsider], meeting, body, '"0"', 'deny'),
      { status: 404 },
    );
    await assert.rejects(
      service.transfer(actors[owner], meeting, body, '0', 'bad'),
      { status: 400 },
    );
    await assert.rejects(
      service.transfer(actors[owner], meeting, body, '"1"', 'stale'),
      { status: 412 },
    );
    const result = await service.transfer(
      actors[owner],
      meeting,
      body,
      '"0"',
      'transfer',
    );
    assert.equal(result.version, 1);
    assert.equal(result.meetingAdminId, target);
    assert.deepEqual(
      await service.transfer(actors[owner], meeting, body, '"0"', 'transfer'),
      result,
    );
    await assert.rejects(
      service.transfer(
        actors[owner],
        meeting,
        { ...body, reason: 'Changed' },
        '"0"',
        'transfer',
      ),
      { status: 409 },
    );
    const row = (
      await db.query(
        'SELECT created_by_id,meeting_admin_id,version FROM meetings WHERE id=$1',
        [meeting],
      )
    ).rows[0];
    assert.equal(row.created_by_id, owner);
    assert.equal(row.meeting_admin_id, target);
    assert.equal(row.version, 1);
    const access = (
      await db.query(
        'SELECT user_id,role,can_read_transcript FROM meeting_access WHERE meeting_id=$1',
        [meeting],
      )
    ).rows;
    assert.deepEqual(
      access.find((x) => x.user_id === old),
      { user_id: old, role: 'VIEWER', can_read_transcript: true },
    );
    assert.deepEqual(
      access.find((x) => x.user_id === target),
      { user_id: target, role: 'MEETING_ADMIN', can_read_transcript: false },
    );
    assert.equal(
      (await db.query('SELECT * FROM meeting_management_transfers')).rows
        .length,
      1,
    );
    assert.equal(
      (await db.query('SELECT * FROM notifications')).rows.length,
      2,
    );
    assert.equal(
      (
        await db.query(
          "SELECT * FROM outbox_events WHERE type='meeting.manager_transferred.v1'",
        )
      ).rows.length,
      1,
    );
    await assert.rejects(
      db.query("UPDATE meeting_management_transfers SET reason='rewrite'"),
      /immutable/,
    );
    await assert.rejects(
      db.query(
        "INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload) VALUES($1,'meeting.manager_transferred.v1',$2,2,'{}')",
        [randomUUID(), meeting],
      ),
      /outbox_events_creation_check/,
    );
    await assert.rejects(
      db.query('DELETE FROM meeting_management_transfers'),
      /immutable/,
    );
    // Grant -> revoke -> regrant -> replay must not revoke the new grant.
    const assignments = new MeetingAssignmentsService(
      { $transaction: (work) => db.transaction((tx) => work(client(tx))) },
      new ActorAuthorityService(),
    );
    await assignments.assign(actors[owner], meeting, 'REVIEWER', {
      userId: owner,
    });
    await assignments.revoke(
      actors[owner],
      meeting,
      'REVIEWER',
      owner,
      'revoke-one',
    );
    assert.equal(
      (
        await db.query(
          'SELECT role FROM meeting_access WHERE meeting_id=$1 AND user_id=$2',
          [meeting, owner],
        )
      ).rows.length,
      0,
    );
    await assignments.assign(actors[owner], meeting, 'REVIEWER', {
      userId: owner,
    });
    await assignments.revoke(
      actors[owner],
      meeting,
      'REVIEWER',
      owner,
      'revoke-one',
    );
    assert.equal(
      (
        await db.query(
          'SELECT role FROM meeting_access WHERE meeting_id=$1 AND user_id=$2',
          [meeting, owner],
        )
      ).rows[0].role,
      'REVIEWER',
    );
    await assert.rejects(
      assignments.revoke(
        actors[owner],
        meeting,
        'APPROVER',
        owner,
        'revoke-one',
      ),
      { status: 409 },
    );
    await assert.rejects(
      assignments.revoke(
        actors[owner],
        meeting,
        'REVIEWER',
        target,
        'wrong-role',
      ),
      { status: 409 },
    );
    await db.query(
      'UPDATE meeting_access SET can_read_transcript=true WHERE meeting_id=$1 AND user_id=$2',
      [meeting, owner],
    );
    await assignments.revoke(
      actors[owner],
      meeting,
      'REVIEWER',
      owner,
      'revoke-two',
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT role,can_read_transcript FROM meeting_access WHERE meeting_id=$1 AND user_id=$2',
          [meeting, owner],
        )
      ).rows[0],
      { role: 'VIEWER', can_read_transcript: true },
    );
    assert.equal(
      (
        await db.query(
          "SELECT * FROM meeting_assignment_audit WHERE action='meeting.assignment.revoked.v1'",
        )
      ).rows.length,
      2,
    );
    await assert.rejects(
      db.query('DELETE FROM meeting_assignment_revocations'),
      /immutable/,
    );
    await assert.rejects(
      assignments.revoke(
        actors[outsider],
        meeting,
        'REVIEWER',
        owner,
        'denied',
      ),
      { status: 404 },
    );
    const rollbackMeeting = randomUUID();
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'TECH',$2,'PRIVATE','Synthetic rollback',$3,$4)",
        [rollbackMeeting, department, owner, old],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'MEETING_ADMIN')",
        [rollbackMeeting, old],
      );
    });
    await db.exec(
      "CREATE FUNCTION synthetic_notification_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic notification failure'; END $$; CREATE TRIGGER synthetic_notification_failure BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION synthetic_notification_failure()",
    );
    await assert.rejects(
      service.transfer(actors[owner], rollbackMeeting, body, '"0"', 'rollback'),
      /synthetic notification failure/,
    );
    assert.deepEqual(
      (
        await db.query(
          'SELECT meeting_admin_id,version FROM meetings WHERE id=$1',
          [rollbackMeeting],
        )
      ).rows[0],
      { meeting_admin_id: old, version: 0 },
    );
    assert.equal(
      (
        await db.query(
          'SELECT * FROM meeting_management_transfers WHERE meeting_id=$1',
          [rollbackMeeting],
        )
      ).rows.length,
      0,
    );
    assert.equal(
      (
        await db.query('SELECT * FROM outbox_events WHERE aggregate_id=$1', [
          rollbackMeeting,
        ])
      ).rows.length,
      0,
    );
    assert.equal(
      (
        await db.query(
          'SELECT * FROM meeting_access WHERE meeting_id=$1 AND user_id=$2',
          [rollbackMeeting, target],
        )
      ).rows.length,
      0,
    );
    await db.exec(
      'DROP TRIGGER synthetic_notification_failure ON notifications',
    );
    await service.transfer(
      actors[owner],
      rollbackMeeting,
      body,
      '"0"',
      'rollback',
    );
  } finally {
    await db.close();
  }
});
