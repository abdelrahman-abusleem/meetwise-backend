const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  ActorAuthorityService,
} = require('../../apps/api/src/modules/auth/services/actor-authority.service.ts');
const {
  SpeakerIdentityService,
} = require('../../apps/api/src/modules/meetings/speaker-identity.service.ts');
const {
  TranscriptEnvelope,
} = require('../../libs/meetings/src/infrastructure/transcript-envelope.ts');
const {
  PostgresTranscriptConsumer,
} = require('../../libs/meetings/src/infrastructure/transcript-ingest.postgres.ts');
const {
  PostgresSpeakerIdentityRepository,
} = require('../../libs/meetings/src/infrastructure/speaker/postgres-speaker-identity.repository.ts');

function client(db) {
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
        const rows = (
          await db.query(
            'SELECT id, role, is_active AS "isActive", name, email FROM users WHERE id=$1',
            [where.id],
          )
        ).rows;
        if (!rows[0]) throw new Error('user not found');
        return rows[0];
      },
    },
  };
}

test('MW-017 speaker identity: ingestion mapping, MW-025 isolation, audited human correction, and immutable transcript evidence', async () => {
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
      ...client(db),
      $transaction: (work) => db.transaction((tx) => work(client(tx))),
    };
    const authority = new ActorAuthorityService();
    const service = new SpeakerIdentityService(prisma, authority);
    const repo = new PostgresSpeakerIdentityRepository();

    async function createActor(role, name) {
      const id = randomUUID();
      const familyId = randomUUID();
      const email = id + '@example.invalid';
      await db.query(
        "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,$3,$4,'unusable',now())",
        [id, email, name, role],
      );
      await db.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$3,0,now()+interval '1 day',now())",
        [familyId, id, familyId],
      );
      return { id, email, role, familyId, tokenVersion: 0 };
    }

    const owner = await createActor('OWNER', 'Owner Admin');
    const manager = await createActor('MEMBER', 'Alice Engineer');
    const reviewer = await createActor('MEMBER', 'Bob Reviewer');
    const deptId = randomUUID();
    const meetingId = randomUUID();
    const botSessionId = randomUUID();

    await db.query(
      "INSERT INTO departments(id,kind,status) VALUES($1,'SALES','ACTIVE')",
      [deptId],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_create_meetings,can_manage_meetings) VALUES($1,$2,$3,'MEMBER',true,true)",
      [randomUUID(), deptId, manager.id],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role) VALUES($1,$2,$3,'MEMBER')",
      [randomUUID(), deptId, reviewer.id],
    );
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'SALES',$2,'PRIVATE','Sales discovery call',$3,$3,'IN_PROGRESS',1)",
        [meetingId, deptId, manager.id],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',false)",
        [meetingId, manager.id],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'REVIEWER',true)",
        [meetingId, reviewer.id],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
        [botSessionId, meetingId],
      );
    });

    // Register an internal participant and an external SALES guest (no MeetWise userId).
    const internalP = await service.addParticipant(manager, meetingId, {
      internal: true,
      userId: manager.id,
      providerParticipantId: 'vexa-int-1',
    });
    assert.equal(internalP.internal, true);
    assert.equal(internalP.speakerTrust, 'INTERNAL');
    assert.equal(internalP.userId, manager.id);

    const externalGuest = await service.addParticipant(manager, meetingId, {
      internal: false,
      displayName: 'Omar Client',
      email: 'omar@prospect.example',
    });
    assert.equal(externalGuest.internal, false);
    assert.equal(externalGuest.speakerTrust, 'EXTERNAL');
    assert.equal(externalGuest.userId, null);

    // Reject fabricating userId on external participant.
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: false,
        userId: manager.id,
        displayName: 'Invalid Guest',
      }),
      { status: 400 },
    );

    // Ingest 3 transcript segments:
    // 1. Trusted provider ID -> auto VERIFIED (INTERNAL)
    // 2. Display name matching external guest -> SUGGESTED (userId=null, NOT auto-verified!)
    // 3. Unknown speaker label -> UNRESOLVED
    const keyBytes = Buffer.alloc(32, 0x41);
    const envelope = new TranscriptEnvelope({
      activeVersion: () => 'v1',
      keyFor: (version) => (version === 'v1' ? keyBytes : null),
    });
    const consumer = new PostgresTranscriptConsumer(prisma, envelope);

    async function ingestSegment(ordinal, text, speakerExternalId, speakerText) {
      const eventId = randomUUID();
      const contentHash = createHash('sha256').update(text).digest('hex');
      const payload = {
        kind: 'SEGMENT',
        segment: {
          ordinal,
          providerSegmentId: 'seg-' + ordinal,
          startMs: ordinal * 1000,
          endMs: ordinal * 1000 + 800,
          contentHash,
          textEncryptedRef: eventId,
          text,
          ...(speakerExternalId ? { speakerExternalId } : {}),
          ...(speakerText ? { speakerText } : {}),
        },
      };
      const sealed = envelope.seal(JSON.stringify(payload), {
        recordId: eventId,
        purpose: 'transcript-inbox',
        meetingId,
        botSessionId,
      });
      await db.query(
        "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1',$5::jsonb)",
        [eventId, meetingId, botSessionId, eventId, JSON.stringify(sealed)],
      );
      return consumer.consume(eventId);
    }

    const r1 = await ingestSegment(
      0,
      'Let us review the Q4 scope.',
      'vexa-int-1',
      'Alice',
    );
    const r2 = await ingestSegment(
      1,
      'We need enterprise SSO next quarter.',
      undefined,
      'Omar Client',
    );
    const r3 = await ingestSegment(
      2,
      'Who is speaking from finance?',
      'vexa-unk-9',
      'Mystery Voice',
    );

    // MW-025: OWNER and MEETING_ADMIN without can_read_transcript=true get 404 on speakers!
    await assert.rejects(service.listSpeakers(owner, meetingId), {
      status: 404,
    });
    await assert.rejects(service.listSpeakers(manager, meetingId), {
      status: 404,
    });

    // Assigned REVIEWER with can_read_transcript=true reads speaker mappings cleanly.
    const listed = await service.listSpeakers(reviewer, meetingId);
    assert.equal(listed.items.length, 3);
    const byExt = new Map(
      listed.items.map((item) => [item.speakerExternalId, item]),
    );
    const verifiedAuto = byExt.get('vexa-int-1');
    assert.equal(verifiedAuto.identityStatus, 'VERIFIED');
    assert.equal(verifiedAuto.resolutionMethod, 'PROVIDER_ID');
    assert.equal(verifiedAuto.userId, manager.id);
    assert.equal(verifiedAuto.speakerTrust, 'INTERNAL');

    const suggestedGuest = listed.items.find(
      (i) => i.speakerLabel === 'Omar Client',
    );
    assert.equal(suggestedGuest.identityStatus, 'SUGGESTED');
    assert.equal(suggestedGuest.resolutionMethod, 'NAME_SUGGESTION');
    assert.equal(suggestedGuest.participantId, externalGuest.id);
    assert.equal(suggestedGuest.userId, null);

    const unresolvedSpeaker = byExt.get('vexa-unk-9');
    assert.equal(unresolvedSpeaker.identityStatus, 'UNRESOLVED');
    assert.equal(unresolvedSpeaker.participantId, null);

    // Human reviewer confirms the external guest mapping (with If-Match + Idempotency-Key).
    const key1 = randomUUID();
    const corrected = await service.correctSpeaker(
      reviewer,
      meetingId,
      suggestedGuest.id,
      {
        action: 'VERIFY_PARTICIPANT',
        participantId: externalGuest.id,
        reason: 'Confirmed voice during review',
      },
      key1,
      '"0"',
    );
    assert.equal(corrected.identityStatus, 'VERIFIED');
    assert.equal(corrected.resolutionMethod, 'HUMAN_VERIFIED');
    assert.equal(corrected.participantId, externalGuest.id);
    assert.equal(corrected.speakerTrust, 'EXTERNAL');
    assert.equal(corrected.userId, null);
    assert.equal(corrected.verifiedById, reviewer.id);
    assert.equal(corrected.version, 1);

    // Exact idempotent replay returns prior state; conflicting key returns 409; stale If-Match returns 412.
    const replayed = await service.correctSpeaker(
      reviewer,
      meetingId,
      suggestedGuest.id,
      {
        action: 'VERIFY_PARTICIPANT',
        participantId: externalGuest.id,
        reason: 'Confirmed voice during review',
      },
      key1,
      '"0"',
    );
    assert.equal(replayed.version, 1);
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        suggestedGuest.id,
        { action: 'MARK_UNRESOLVED', reason: 'Changed mind' },
        key1,
        '"0"',
      ),
      { status: 409 },
    );
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        suggestedGuest.id,
        { action: 'MARK_UNRESOLVED', reason: 'Stale version' },
        randomUUID(),
        '"0"',
      ),
      { status: 412 },
    );

    // Further segments from the same speaker NEVER overwrite HUMAN_VERIFIED mapping!
    await ingestSegment(
      3,
      'Please send the proposal by Friday.',
      undefined,
      'Omar Client',
    );
    const afterMoreSegments = (
      await service.listSpeakers(reviewer, meetingId)
    ).items.find((i) => i.id === suggestedGuest.id);
    assert.equal(afterMoreSegments.resolutionMethod, 'HUMAN_VERIFIED');
    assert.equal(afterMoreSegments.evidence.observedSegmentCount, 2);

    // Downstream evidence speaker resolution reflects corrected external speaker trust.
    const evidenceMap = await repo.loadEvidenceSpeakers(prisma, meetingId, [
      r1.segmentRecordId,
      r2.segmentRecordId,
      r3.segmentRecordId,
    ]);
    assert.equal(evidenceMap.get(r1.segmentRecordId).speakerTrust, 'INTERNAL');
    assert.equal(evidenceMap.get(r2.segmentRecordId).speakerTrust, 'EXTERNAL');
    assert.equal(
      evidenceMap.get(r2.segmentRecordId).resolutionMethod,
      'HUMAN_VERIFIED',
    );
    assert.equal(
      evidenceMap.get(r3.segmentRecordId).identityStatus,
      'UNRESOLVED',
    );

    // Audit & provenance tables are strictly immutable; raw transcript_segments untouched.
    await assert.rejects(
      db.query('DELETE FROM speaker_identity_correction_audit'),
      /immutable/,
    );
    await assert.rejects(
      db.query('DELETE FROM transcript_segment_speakers'),
      /immutable/,
    );
    assert.equal(
      (await db.query('SELECT * FROM speaker_identity_correction_audit')).rows
        .length,
      1,
    );
  } finally {
    await db.close();
  }
});
