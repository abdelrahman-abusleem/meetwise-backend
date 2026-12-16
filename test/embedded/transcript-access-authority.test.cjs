const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  PostgresReviewContentPolicy,
  PostgresBulkReviewScope,
  PostgresTranscriptPurposeAuthority,
  PostgresTranscriptPinSelector,
} = require('../../libs/meetings/src/infrastructure/nest/phase7-postgres-authorities.ts');
const {
  PostgresTranscriptReadStore,
} = require('../../libs/meetings/src/infrastructure/export/postgres-transcript-read.store.ts');
const {
  TranscriptEnvelope,
} = require('../../libs/meetings/src/infrastructure/transcript-envelope.ts');
const {
  MeetingTranscriptAccessService,
} = require('../../apps/api/src/modules/meetings/meeting-transcript-access.service.ts');
const {
  MeetingAssignmentsService,
} = require('../../apps/api/src/modules/meetings/meeting-assignments.service.ts');
const {
  MeetingTransfersService,
} = require('../../apps/api/src/modules/meetings/meeting-transfers.service.ts');

const digest = (v) => createHash('sha256').update(String(v)).digest('hex');

function makeClient(db) {
  const run = (parts, values) => {
    const query = Prisma.sql(parts, ...values);
    return db.query(query.text, query.values);
  };
  return {
    $queryRaw: async (parts, ...values) => (await run(parts, values)).rows,
    $executeRaw: async (parts, ...values) =>
      (await run(parts, values)).affectedRows,
    user: {
      findUniqueOrThrow: async ({ where }) => {
        const res = await db.query(
          'SELECT id, role, is_active AS "isActive" FROM users WHERE id = $1',
          [where.id],
        );
        if (!res.rows.length) throw new Error('User not found');
        return res.rows[0];
      },
    },
  };
}

test('X3 authority & MW-025 explicit transcript access: audited grant/revoke, GENERAL export pin, RC-06 eligibility, and DISABLED/CANCELLED guards', async () => {
  const db = new PGlite();
  try {
    const root = path.resolve(__dirname, '../../prisma/migrations');
    for (const name of readdirSync(root)
      .filter((item) => /^\d/.test(item))
      .sort()) {
      await db.exec(
        readFileSync(path.join(root, name, 'migration.sql'), 'utf8'),
      );
    }

    const prisma = {
      ...makeClient(db),
      $transaction: (work) => db.transaction((tx) => work(makeClient(tx))),
    };

    const authority = {
      assertActiveSystemActor: async (tx, actor) => {
        const rows = await tx.$queryRaw`
          SELECT s.id FROM auth_sessions s
          JOIN users u ON u.id = s.user_id
          WHERE s.id = ${actor.familyId}::uuid
            AND s.user_id = ${actor.id}::uuid
            AND s.token_version = ${actor.tokenVersion}
            AND s.revoked_at IS NULL
            AND s.expires_at > clock_timestamp()
            AND u.is_active = true
            AND u.must_change_password = false
        `;
        if (rows.length !== 1) throw new Error('Unauthorized');
      },
    };

    const transcriptAccess = new MeetingTranscriptAccessService(
      prisma,
      authority,
    );
    const assignments = new MeetingAssignmentsService(prisma, authority);
    const transfers = new MeetingTransfersService(prisma, authority);
    const reviewPolicy = new PostgresReviewContentPolicy();
    const bulkScope = new PostgresBulkReviewScope();
    const pinSelector = new PostgresTranscriptPinSelector(prisma);
    const exportAuthority = new PostgresTranscriptPurposeAuthority();
    const txKey = Buffer.alloc(32, 0x33);
    const txEnvelope = new TranscriptEnvelope({
      activeVersion: () => 'v1',
      keyFor: (v) => (v === 'v1' ? txKey : null),
    });
    const transcriptReader = new PostgresTranscriptReadStore(
      prisma,
      txEnvelope,
      1_000_000,
    );

    async function createUser(role, name) {
      const id = randomUUID();
      const familyId = randomUUID();
      await db.query(
        "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,$3,$4,'unusable',now())",
        [id, id + '@example.invalid', name, role],
      );
      await db.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$3,0,now()+interval '1 day',now())",
        [familyId, id, familyId],
      );
      return {
        id,
        actorId: id,
        familyId,
        tokenVersion: 0,
        email: id + '@example.invalid',
        role,
      };
    }

    const owner = await createUser('OWNER', 'Owner');
    const deptAdmin = await createUser('MEMBER', 'Tech Admin');
    const meetingAdmin = await createUser('MEMBER', 'Meeting Admin');
    const approver = await createUser('MEMBER', 'Approver');
    const outsider = await createUser('MEMBER', 'Outsider');

    const techDeptId = randomUUID();
    await db.query(
      "INSERT INTO departments(id,kind,status) VALUES($1,'TECH','ACTIVE')",
      [techDeptId],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_approve_meetings,can_manage_meetings) VALUES($1,$2,$3,'ADMIN',true,true),($4,$2,$5,'MEMBER',false,true),($6,$2,$7,'MEMBER',true,false)",
      [
        randomUUID(),
        techDeptId,
        deptAdmin.id,
        randomUUID(),
        meetingAdmin.id,
        randomUUID(),
        approver.id,
      ],
    );

    const techMeetingId = randomUUID();
    const generalMeetingId = randomUUID();
    const generalBotId = randomUUID();
    const generalEventId = randomUUID();
    const generalSegId = randomUUID();
    const generalTranscriptId = randomUUID();
    const generalSnapHash = digest('general-snap-1');
    const generalEncrypted = txEnvelope.seal(
      JSON.stringify({
        segment: {
          text: 'General townhall statement.',
          language: 'en',
          speakerLabel: 'Owner',
        },
      }),
      {
        recordId: generalEventId,
        purpose: 'transcript-inbox',
        meetingId: generalMeetingId,
        botSessionId: generalBotId,
      },
    );

    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,version) VALUES($1,'TECH',$2,'PRIVATE','Tech Review',$3,$3,'ENDED',0)",
        [techMeetingId, techDeptId, meetingAdmin.id],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',false),($1,$3,'APPROVER',false)",
        [techMeetingId, meetingAdmin.id, approver.id],
      );

      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,version) VALUES($1,'GENERAL',NULL,'PRIVATE','General Townhall',$2,$2,'ENDED',0)",
        [generalMeetingId, owner.id],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',false)",
        [generalMeetingId, owner.id],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,0)',
        [generalBotId, generalMeetingId],
      );
      const insertedInbox = await tx.query(
        "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1',$5::jsonb) RETURNING encrypted_event AS \"encryptedEvent\"",
        [
          generalEventId,
          generalMeetingId,
          generalBotId,
          generalEventId,
          JSON.stringify(generalEncrypted),
        ],
      );
      const generalContentHash = createHash('sha256')
        .update(JSON.stringify(insertedInbox.rows[0].encryptedEvent))
        .digest('hex');
      await tx.query(
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [generalTranscriptId, generalMeetingId, generalBotId, generalSnapHash],
      );
      await tx.query(
        'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,1500,$5,$6)',
        [
          generalSegId,
          generalMeetingId,
          generalBotId,
          generalEventId,
          generalContentHash,
          digest('gen-dedupe-' + generalSegId),
        ],
      );
      await tx.query(
        'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',
        [generalTranscriptId, generalMeetingId, generalSegId],
      );
    });

    // 1. MEETING_ADMIN cannot grant transcript access (403); outsider gets 404!
    await assert.rejects(
      transcriptAccess.grant(
        meetingAdmin,
        techMeetingId,
        { userId: approver.id, reason: 'Self-attempt' },
        'ta-forbidden',
      ),
      (err) => err.getStatus && err.getStatus() === 403,
    );
    await assert.rejects(
      transcriptAccess.grant(
        outsider,
        techMeetingId,
        { userId: approver.id },
        'ta-hidden',
      ),
      (err) => err.getStatus && err.getStatus() === 404,
    );

    // 2. Department ADMIN cannot grant transcript access to non-department outsider (422)
    await assert.rejects(
      transcriptAccess.grant(
        deptAdmin,
        techMeetingId,
        { userId: outsider.id },
        'ta-ineligible',
      ),
      (err) => err.getStatus && err.getStatus() === 422,
    );

    // 3. Department ADMIN grants explicit transcript access to approver -> preserves APPROVER role!
    const granted = await transcriptAccess.grant(
      deptAdmin,
      techMeetingId,
      { userId: approver.id, reason: 'Approver review opt-in' },
      'ta-grant-approver',
    );
    assert.equal(granted.status, 'GRANTED');
    assert.equal(granted.canReadTranscript, true);

    // Idempotent replay returns exact same response; different payload fails 409!
    const replayed = await transcriptAccess.grant(
      deptAdmin,
      techMeetingId,
      { userId: approver.id, reason: 'Approver review opt-in' },
      'ta-grant-approver',
    );
    assert.deepEqual(replayed, granted);
    await assert.rejects(
      transcriptAccess.grant(
        deptAdmin,
        techMeetingId,
        { userId: meetingAdmin.id, reason: 'Different payload' },
        'ta-grant-approver',
      ),
      (err) => err.getStatus && err.getStatus() === 409,
    );

    const accessAfterGrant = (
      await db.query(
        'SELECT role, can_read_transcript AS "canRead" FROM meeting_access WHERE meeting_id = $1 AND user_id = $2',
        [techMeetingId, approver.id],
      )
    ).rows[0];
    assert.deepEqual(accessAfterGrant, { role: 'APPROVER', canRead: true });

    // 4. Review & bulk policies now authorize approver; revoking can_approve_meetings or membership or disabling dept or cancelling meeting blocks!
    const approverCtx = {
      actorId: approver.id,
      familyId: approver.familyId,
      tokenVersion: 0,
      meetingId: techMeetingId,
    };
    assert.equal(
      await reviewPolicy.authorize(prisma, approverCtx, 'APPROVE'),
      true,
    );
    assert.equal(await bulkScope.authorize(prisma, approverCtx), true);

    // RC-06: can_approve_meetings = false blocks APPROVE and bulk approval!
    await db.query(
      'UPDATE department_memberships SET can_approve_meetings = false WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.id],
    );
    assert.equal(
      await reviewPolicy.authorize(prisma, approverCtx, 'APPROVE'),
      false,
    );
    assert.equal(await bulkScope.authorize(prisma, approverCtx), false);
    // Restore can_approve_meetings, revoke membership -> blocks READ too!
    await db.query(
      'UPDATE department_memberships SET can_approve_meetings = true, revoked_at = now() WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.id],
    );
    assert.equal(
      await reviewPolicy.authorize(prisma, approverCtx, 'READ'),
      false,
    );
    await db.query(
      'UPDATE department_memberships SET revoked_at = NULL WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.id],
    );

    // DISABLED department blocks review, bulk, transcript GRANT, assignments ASSIGN, and transfers — while transcript REVOKE still works!
    await db.query("UPDATE departments SET status = 'DISABLED' WHERE id = $1", [
      techDeptId,
    ]);
    assert.equal(
      await reviewPolicy.authorize(prisma, approverCtx, 'APPROVE'),
      false,
    );
    assert.equal(await bulkScope.authorize(prisma, approverCtx), false);
    await assert.rejects(
      transcriptAccess.grant(
        owner,
        techMeetingId,
        { userId: meetingAdmin.id },
        'ta-disabled-dept',
      ),
      (err) => err.getStatus && err.getStatus() === 409,
    );
    await assert.rejects(
      assignments.assign(owner, techMeetingId, 'REVIEWER', {
        userId: meetingAdmin.id,
      }),
      (err) => err.getStatus && err.getStatus() === 409,
    );
    await assert.rejects(
      transfers.transfer(
        owner,
        techMeetingId,
        { newMeetingAdminId: deptAdmin.id, reason: 'Transfer while disabled' },
        '"0"',
        'tr-disabled-dept',
      ),
      (err) => err.getStatus && err.getStatus() === 409,
    );

    // Explicit REVOKE still succeeds on disabled department and preserves APPROVER role!
    const revoked = await transcriptAccess.revoke(
      owner,
      techMeetingId,
      approver.id,
      'ta-revoke-approver',
    );
    assert.equal(revoked.status, 'REVOKED');
    assert.equal(revoked.canReadTranscript, false);
    const accessAfterRevoke = (
      await db.query(
        'SELECT role, can_read_transcript AS "canRead" FROM meeting_access WHERE meeting_id = $1 AND user_id = $2',
        [techMeetingId, approver.id],
      )
    ).rows[0];
    assert.deepEqual(accessAfterRevoke, { role: 'APPROVER', canRead: false });
    await db.query("UPDATE departments SET status = 'ACTIVE' WHERE id = $1", [
      techDeptId,
    ]);

    // 5. Review #6 P1-5: GENERAL transcripts NEVER allow export (ExportRequestPolicy GENERAL_EXPORT_REJECTED),
    //    while GET /meetings/:id/transcript (PostgresTranscriptReadStore) honors explicit opt-in grant!
    assert.equal(
      await transcriptReader.readPage(outsider, generalMeetingId),
      null,
    );
    assert.equal(
      await pinSelector.selectPin(outsider, generalMeetingId),
      null,
    );
    // OWNER explicitly grants transcript access to outsider (creates VIEWER row)
    const generalGrant = await transcriptAccess.grant(
      owner,
      generalMeetingId,
      { userId: outsider.id, reason: 'General townhall transcript access' },
      'ta-general-grant',
    );
    assert.equal(generalGrant.status, 'GRANTED');

    // Export pin & authority STILL reject GENERAL even with explicit can_read_transcript = true!
    const generalPinCandidate = {
      meetingId: generalMeetingId,
      transcriptId: generalTranscriptId,
      revision: 1,
      snapshotHash: generalSnapHash,
    };
    assert.equal(
      await pinSelector.selectPin(outsider, generalMeetingId),
      null,
    );
    assert.equal(
      await exportAuthority.authorize(
        prisma,
        generalPinCandidate,
        outsider.id,
        'REQUEST',
      ),
      false,
    );
    // Protected transcript reader DOES allow reading the GENERAL transcript!
    const generalPage = await transcriptReader.readPage(
      outsider,
      generalMeetingId,
    );
    assert.ok(generalPage);
    assert.equal(generalPage.items.length, 1);
    assert.equal(generalPage.items[0].text, 'General townhall statement.');

    // Revoking VIEWER-only transcript access deletes the meeting_access row & blocks transcript read!
    await transcriptAccess.revoke(
      owner,
      generalMeetingId,
      outsider.id,
      'ta-general-revoke',
    );
    assert.equal(
      (
        await db.query(
          'SELECT * FROM meeting_access WHERE meeting_id = $1 AND user_id = $2',
          [generalMeetingId, outsider.id],
        )
      ).rows.length,
      0,
    );
    assert.equal(
      await transcriptReader.readPage(outsider, generalMeetingId),
      null,
    );

    // Review #6 P1-6: revoking an unknown user UUID returns 422 (never creates audit row for non-existent user)!
    await assert.rejects(
      transcriptAccess.revoke(
        owner,
        techMeetingId,
        randomUUID(),
        'ta-revoke-unknown',
      ),
      (err) => err.getStatus && err.getStatus() === 422,
    );

    // Review #6 P1-7: revoked department member with stale meeting_access row MUST get 404 (not 403)!
    await db.query(
      'UPDATE department_memberships SET revoked_at = now() WHERE department_id = $1 AND user_id = $2',
      [techDeptId, meetingAdmin.id],
    );
    await assert.rejects(
      transcriptAccess.grant(
        meetingAdmin,
        techMeetingId,
        { userId: approver.id },
        'ta-revoked-member-probe',
      ),
      (err) => err.getStatus && err.getStatus() === 404,
    );
    await db.query(
      'UPDATE department_memberships SET revoked_at = NULL WHERE department_id = $1 AND user_id = $2',
      [techDeptId, meetingAdmin.id],
    );

    // 6. Audit trail is immutable!
    await assert.rejects(
      db.query('DELETE FROM meeting_transcript_access_audit'),
      /immutable/,
    );
  } finally {
    await db.close();
  }
});
