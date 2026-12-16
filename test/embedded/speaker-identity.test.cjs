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
const {
  ProtectedReviewService,
} = require('../../libs/meetings/src/infrastructure/analysis/protected-review-content.ts');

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

async function createMigratedDb() {
  const db = new PGlite();
  const root = path.resolve(__dirname, '../../prisma/migrations');
  for (const name of readdirSync(root)
    .filter((item) => /^\d/.test(item))
    .sort()) {
    await db.exec(
      readFileSync(path.join(root, name, 'migration.sql'), 'utf8'),
    );
  }
  return db;
}

test('MW-017 speaker identity: ingestion, trust gating, security matrix, human override persistence, and idempotency snapshots', async () => {
  const db = await createMigratedDb();
  try {
    const prisma = {
      ...client(db),
      $transaction: (work) => db.transaction((tx) => work(client(tx))),
    };
    const authority = new ActorAuthorityService();
    const service = new SpeakerIdentityService(prisma, authority);
    const repo = new PostgresSpeakerIdentityRepository();

    async function createActor(role, name, opts = {}) {
      const id = randomUUID();
      const familyId = randomUUID();
      const email = opts.email ?? id + '@example.invalid';
      await db.query(
        "INSERT INTO users(id,email,name,role,password_hash,is_active,must_change_password,updated_at) VALUES($1,$2,$3,$4,'unusable',$5,$6,now())",
        [
          id,
          email,
          name,
          role,
          opts.isActive ?? true,
          opts.mustChangePassword ?? false,
        ],
      );
      await db.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$3,0,now()+interval '1 day',now())",
        [familyId, id, familyId],
      );
      return { id, email, role, familyId, tokenVersion: 0 };
    }

    const owner = await createActor('OWNER', 'Owner Admin');
    const assignedOwner = await createActor('OWNER', 'Assigned Global Owner');
    const manager = await createActor('MEMBER', 'Alice Engineer');
    const reviewer = await createActor('MEMBER', 'Bob Reviewer');
    const viewer = await createActor('MEMBER', 'Vera Viewer');
    const techOutsider = await createActor('MEMBER', 'Tariq Tech');
    const mustChangeUser = await createActor('MEMBER', 'Pending Reset', {
      mustChangePassword: true,
    });
    const revokedMember = await createActor('MEMBER', 'Former Sales');

    const salesDeptId = randomUUID();
    const techDeptId = randomUUID();
    const meetingId = randomUUID();
    const otherMeetingId = randomUUID();
    const botSessionId = randomUUID();

    await db.query(
      "INSERT INTO departments(id,kind,status) VALUES($1,'SALES','ACTIVE'),($2,'TECH','ACTIVE')",
      [salesDeptId, techDeptId],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_create_meetings,can_manage_meetings) VALUES($1,$2,$3,'MEMBER',true,true)",
      [randomUUID(), salesDeptId, manager.id],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role) VALUES($1,$2,$3,'MEMBER'),($4,$2,$5,'MEMBER'),($6,$2,$7,'MEMBER'),($8,$9,$10,'MEMBER')",
      [
        randomUUID(),
        salesDeptId,
        reviewer.id,
        randomUUID(),
        viewer.id,
        randomUUID(),
        mustChangeUser.id,
        randomUUID(),
        techDeptId,
        techOutsider.id,
      ],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,revoked_at) VALUES($1,$2,$3,'MEMBER',now())",
      [randomUUID(), salesDeptId, revokedMember.id],
    );

    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'SALES',$2,'PRIVATE','Sales discovery call',$3,$3,'IN_PROGRESS',1)",
        [meetingId, salesDeptId, manager.id],
      );
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'TECH',$2,'PRIVATE','Tech call',$3,$3,'IN_PROGRESS',1)",
        [otherMeetingId, techDeptId, techOutsider.id],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',false),($1,$3,'REVIEWER',true),($1,$4,'VIEWER',true),($1,$5,'REVIEWER',true),($1,$6,'REVIEWER',true),($7,$8,'MEETING_ADMIN',true)",
        [
          meetingId,
          manager.id,
          reviewer.id,
          viewer.id,
          assignedOwner.id,
          revokedMember.id,
          otherMeetingId,
          techOutsider.id,
        ],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
        [botSessionId, meetingId],
      );
    });

    // P0-1: Cross-department target user, must_change_password user, and non-existent user
    // all fail uniformly with 422 without leaking name/email.
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: techOutsider.id,
      }),
      { status: 422 },
    );
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: owner.id,
      }),
      { status: 422 },
    );
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: mustChangeUser.id,
      }),
      { status: 422 },
    );
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: randomUUID(),
      }),
      { status: 422 },
    );
    // P0-1: Reject mismatched email spoofing on internal participant.
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: manager.id,
        email: 'spoofed@attacker.example',
      }),
      { status: 422 },
    );

    // Register internal participant with Idempotency-Key + replay + conflict.
    const partKey = randomUUID();
    const internalP = await service.addParticipant(
      manager,
      meetingId,
      {
        internal: true,
        userId: manager.id,
        providerParticipantId: 'vexa-int-1',
      },
      partKey,
    );
    assert.equal(internalP.internal, true);
    assert.equal(internalP.speakerTrust, 'INTERNAL');
    assert.equal(internalP.userId, manager.id);
    assert.equal(internalP.email, manager.email.toLowerCase());

    const replayedPart = await service.addParticipant(
      manager,
      meetingId,
      {
        internal: true,
        userId: manager.id,
        providerParticipantId: 'vexa-int-1',
      },
      partKey,
    );
    assert.deepEqual(replayedPart, internalP);

    await assert.rejects(
      service.addParticipant(
        manager,
        meetingId,
        { internal: false, displayName: 'Different Guest' },
        partKey,
      ),
      { status: 409 },
    );

    // Duplicate internal user registration without key -> 409.
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: manager.id,
      }),
      { status: 409 },
    );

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

    // Cursor pagination on listParticipants.
    const page1 = await service.listParticipants(manager, meetingId, '1');
    assert.equal(page1.items.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = await service.listParticipants(
      manager,
      meetingId,
      '1',
      page1.nextCursor,
    );
    assert.equal(page2.items.length, 1);
    assert.equal(page2.nextCursor, null);
    assert.notEqual(page1.items[0].id, page2.items[0].id);

    // Ingest segments including:
    // 0: Trusted provider ID -> VERIFIED (INTERNAL)
    // 1: External guest display name -> SUGGESTED (speakerTrust MUST be null!)
    // 2: Spoofed internal display name by unknown external ID -> SUGGESTED (speakerTrust MUST be null!)
    // 3: Unknown speaker with NUL byte & control chars -> UNRESOLVED without crashing Postgres!
    // 4: Provider ID literally prefixed with 'label:' -> keeps speakerKeyKind='PROVIDER'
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

    const r0 = await ingestSegment(0, 'Review Q4 scope.', 'vexa-int-1', 'Alice');
    const r1 = await ingestSegment(
      1,
      'We need SSO next quarter.',
      undefined,
      'Omar Client',
    );
    const r2 = await ingestSegment(
      2,
      'Spoofed display name trying to look internal.',
      'vexa-spoof-2',
      'Alice Engineer',
    );
    const r3 = await ingestSegment(
      3,
      'Segment with NUL and escape bytes in speaker metadata.',
      'vexa-unk\u0000-9\n',
      'Mystery\u0000Voice\x1b',
    );
    const r4 = await ingestSegment(
      4,
      'Speaker with provider ID starting with label:',
      'label:native-provider-7',
      'Pending Partner',
    );
    const r5 = await ingestSegment(
      5,
      'Unmapped segment with no speaker metadata at all.',
      undefined,
      undefined,
    );

    // P2-2: Duplicate recordObservedSegmentSpeaker on same segmentId does NOT double-count!
    await db.transaction(async (tx) => {
      await repo.recordObservedSegmentSpeaker(
        client(tx),
        meetingId,
        r0.segmentRecordId,
        { speakerExternalId: 'vexa-int-1', speakerLabel: 'Alice' },
      );
    });

    // P1-2: Label-less follow-up segment for same speaker does NOT wipe SUGGESTED match!
    await ingestSegment(
      6,
      'Follow-up without speaker label.',
      'vexa-spoof-2',
      undefined,
    );

    // Authorization Matrix checks:
    // MW-025: Unassigned OWNER and MEETING_ADMIN without can_read_transcript=true get 404.
    await assert.rejects(service.listSpeakers(owner, meetingId), {
      status: 404,
    });
    await assert.rejects(service.listSpeakers(manager, meetingId), {
      status: 404,
    });
    // Cross-department TECH user gets 404 on ALL 4 endpoints.
    await assert.rejects(service.listParticipants(techOutsider, meetingId), {
      status: 404,
    });
    await assert.rejects(
      service.addParticipant(techOutsider, meetingId, {
        internal: false,
        displayName: 'Injected',
      }),
      { status: 404 },
    );
    await assert.rejects(service.listSpeakers(techOutsider, meetingId), {
      status: 404,
    });
    // Revoked department member with stale meeting_access row gets 404 on ALL endpoints
    // and 422 if targeted for internal participant registration!
    await assert.rejects(service.listParticipants(revokedMember, meetingId), {
      status: 404,
    });
    await assert.rejects(
      service.addParticipant(revokedMember, meetingId, {
        internal: false,
        displayName: 'Revoked Attempt',
      }),
      { status: 404 },
    );
    await assert.rejects(service.listSpeakers(revokedMember, meetingId), {
      status: 404,
    });
    await assert.rejects(
      service.addParticipant(manager, meetingId, {
        internal: true,
        userId: revokedMember.id,
      }),
      { status: 422 },
    );
    // Cursor pagination on listSpeakers.
    const spPage1 = await service.listSpeakers(reviewer, meetingId, '2');
    assert.equal(spPage1.items.length, 2);
    assert.ok(spPage1.nextCursor);
    const spPage2 = await service.listSpeakers(
      reviewer,
      meetingId,
      '2',
      spPage1.nextCursor,
    );
    assert.equal(spPage2.items.length, 2);
    assert.notEqual(spPage1.items[0].id, spPage2.items[0].id);
    // Reject non-canonical ISO cursor (P2-5).
    const nonCanonicalCursor = Buffer.from(
      JSON.stringify({
        createdAt: '2026-12-12T10:00:00Z',
        id: '11111111-1111-4111-8111-111111111111',
      }),
    ).toString('base64url');
    await assert.rejects(
      service.listParticipants(reviewer, meetingId, '20', nonCanonicalCursor),
      { status: 400 },
    );
    // Legacy empty `{}` receipt replay rejects with 409 Conflict (P2-5).
    const legacyKey = 'legacy-empty-receipt-key';
    const legacyKeyHash = createHash('sha256')
      .update(JSON.stringify(legacyKey))
      .digest('hex');
    const legacyTargetId = spPage1.items[0].id;
    const legacyPayloadHash = createHash('sha256')
      .update(
        JSON.stringify([
          'speaker-correction-v1',
          meetingId,
          legacyTargetId,
          0,
          'MARK_UNRESOLVED',
          null,
          'Legacy check',
        ]),
      )
      .digest('hex');
    await db.query(
      "INSERT INTO speaker_identity_correction_audit(id,mapping_id,meeting_id,actor_id,key_hash,payload_hash,version_before,version_after,previous_state,next_state,response,reason) VALUES($1,$2,$3,$4,$5,$6,0,1,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,'Legacy check')",
      [
        randomUUID(),
        legacyTargetId,
        meetingId,
        reviewer.id,
        legacyKeyHash,
        legacyPayloadHash,
      ],
    );
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        legacyTargetId,
        { action: 'MARK_UNRESOLVED', reason: 'Legacy check' },
        legacyKey,
        '"0"',
      ),
      { status: 409 },
    );
    // P1-5: Explicitly assigned global OWNER with can_read_transcript=true SUCCEEDS!
    const ownerSpeakers = await service.listSpeakers(assignedOwner, meetingId);
    assert.equal(ownerSpeakers.items.length, 5);
    // VIEWER with can_read_transcript=true gets 200 on listSpeakers, 403 on correctSpeaker!
    const viewerSpeakers = await service.listSpeakers(viewer, meetingId);
    assert.equal(viewerSpeakers.items.length, 5);

    const byExt = new Map(
      viewerSpeakers.items.map((item) => [item.speakerExternalId, item]),
    );
    const verifiedAuto = byExt.get('vexa-int-1');
    assert.equal(verifiedAuto.identityStatus, 'VERIFIED');
    assert.equal(verifiedAuto.speakerTrust, 'INTERNAL');
    assert.equal(verifiedAuto.evidence.observedSegmentCount, 1);

    // P0-2: Unverified SUGGESTED internal spoof MUST have speakerTrust = null!
    const spoofedMapping = byExt.get('vexa-spoof-2');
    assert.equal(spoofedMapping.identityStatus, 'SUGGESTED');
    assert.equal(spoofedMapping.participantId, internalP.id);
    assert.equal(spoofedMapping.userId, null);
    assert.equal(spoofedMapping.speakerTrust, null);
    assert.equal(spoofedMapping.evidence.observedSegmentCount, 2);

    const suggestedGuest = viewerSpeakers.items.find(
      (i) => i.speakerLabel === 'Omar Client',
    );
    assert.equal(suggestedGuest.identityStatus, 'SUGGESTED');
    assert.equal(suggestedGuest.speakerTrust, null);

    // P1-6: NUL & control chars stripped cleanly.
    const sanitizedUnknown = byExt.get('vexa-unk-9');
    assert.ok(sanitizedUnknown);
    assert.equal(sanitizedUnknown.speakerLabel, 'MysteryVoice');

    // VIEWER cannot correct speaker -> 403.
    await assert.rejects(
      service.correctSpeaker(
        viewer,
        meetingId,
        suggestedGuest.id,
        { action: 'VERIFY_PARTICIPANT', participantId: externalGuest.id },
        randomUUID(),
        '"0"',
      ),
      { status: 403 },
    );
    // P2-1: Max int32 If-Match rejected -> 400.
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        suggestedGuest.id,
        { action: 'MARK_UNRESOLVED' },
        randomUUID(),
        '"2147483647"',
      ),
      { status: 400 },
    );

    // P1-2: Registering a participant matching 'label:native-provider-7' upgrades it
    // via refreshAutomaticMappings AND bumps version -> stale If-Match "0" gets 412!
    const nativePartner = await service.addParticipant(manager, meetingId, {
      internal: false,
      displayName: 'Partner Rep',
      providerParticipantId: 'label:native-provider-7',
    });
    const afterRefresh = (
      await service.listSpeakers(reviewer, meetingId)
    ).items.find((i) => i.speakerExternalId === 'label:native-provider-7');
    assert.equal(afterRefresh.identityStatus, 'VERIFIED');
    assert.equal(afterRefresh.resolutionMethod, 'PROVIDER_ID');
    assert.equal(afterRefresh.participantId, nativePartner.id);
    assert.equal(afterRefresh.speakerTrust, 'EXTERNAL');
    assert.equal(afterRefresh.version, 1);
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        afterRefresh.id,
        { action: 'MARK_UNRESOLVED' },
        randomUUID(),
        '"0"',
      ),
      { status: 412 },
    );

    // P1-3: Correction #1 verifies externalGuest (v0 -> v1), then Correction #2 marks UNRESOLVED (v1 -> v2).
    // Replaying Correction #1 MUST return Correction #1's ORIGINAL snapshot (v1, VERIFIED)!
    const key1 = randomUUID();
    const c1 = await service.correctSpeaker(
      reviewer,
      meetingId,
      suggestedGuest.id,
      {
        action: 'VERIFY_PARTICIPANT',
        participantId: externalGuest.id,
        reason: 'Confirmed voice',
      },
      key1,
      '"0"',
    );
    assert.equal(c1.version, 1);
    assert.equal(c1.identityStatus, 'VERIFIED');
    assert.equal(c1.speakerTrust, 'EXTERNAL');

    // Reusing key1 on a DIFFERENT mappingId -> 409 (actor-scoped uniqueness)!
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        spoofedMapping.id,
        { action: 'MARK_UNRESOLVED', reason: 'Cross mapping reuse' },
        key1,
        '"0"',
      ),
      { status: 409 },
    );

    // Correction #2: Human MARK_UNRESOLVED (v1 -> v2).
    const key2 = randomUUID();
    const c2 = await service.correctSpeaker(
      reviewer,
      meetingId,
      suggestedGuest.id,
      { action: 'MARK_UNRESOLVED', reason: 'Actually unsure' },
      key2,
      '"1"',
    );
    assert.equal(c2.version, 2);
    assert.equal(c2.identityStatus, 'UNRESOLVED');
    assert.equal(c2.speakerTrust, null);
    assert.equal(c2.participantId, null);

    // Replay Correction #1 AFTER Correction #2 -> returns ORIGINAL v1 VERIFIED snapshot!
    const replayC1 = await service.correctSpeaker(
      reviewer,
      meetingId,
      suggestedGuest.id,
      {
        action: 'VERIFY_PARTICIPANT',
        participantId: externalGuest.id,
        reason: 'Confirmed voice',
      },
      key1,
      '"0"',
    );
    assert.deepEqual(replayC1, c1);

    // P1-2: Human MARK_UNRESOLVED MUST survive subsequent segments AND addParticipant refresh!
    await ingestSegment(
      7,
      'Another Omar Client line after human MARK_UNRESOLVED.',
      undefined,
      'Omar Client',
    );
    await service.addParticipant(manager, meetingId, {
      internal: false,
      displayName: 'Another External Guest',
    });
    const persistedCleared = (
      await service.listSpeakers(reviewer, meetingId)
    ).items.find((i) => i.id === suggestedGuest.id);
    assert.equal(persistedCleared.identityStatus, 'UNRESOLVED');
    assert.equal(persistedCleared.participantId, null);
    assert.equal(persistedCleared.version, 2);

    // Verify ProtectedReviewService.read() speaker trust & externalSpeakerOnly semantics (P0-2)!
    const makeReviewService = (segments) =>
      new ProtectedReviewService(
        prisma,
        {
          load: async () => ({
            itemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            runId: randomUUID(),
            version: 0,
            kind: 'ACTION_ITEM',
            status: 'PENDING_REVIEW',
            titleRef: randomUUID(),
            bodyRef: randomUUID(),
            originalTitleRef: randomUUID(),
            originalBodyRef: randomUUID(),
            title: 'Follow up',
            body: 'Details',
            evidence: segments.map((segmentId) => ({
              segmentId,
              quote: 'quote',
            })),
            fingerprint: 'a'.repeat(64),
          }),
        },
        {
          authorize: async () => true,
          duplicateComplete: async () => true,
        },
      );
    const reviewCtx = {
      actorId: reviewer.id,
      familyId: reviewer.familyId,
      tokenVersion: reviewer.tokenVersion,
      meetingId,
      itemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    // Case A: Verified EXTERNAL only -> externalSpeakerOnly = true.
    const externalOnlyView = await makeReviewService([r4.segmentRecordId]).read(
      reviewCtx,
    );
    assert.equal(externalOnlyView.externalSpeakerOnly, true);
    assert.equal(externalOnlyView.evidence[0].speaker.speakerTrust, 'EXTERNAL');
    // Case B: Verified EXTERNAL + unmapped (null speaker) -> externalSpeakerOnly MUST be false!
    const mixedNullView = await makeReviewService([
      r4.segmentRecordId,
      r5.segmentRecordId,
    ]).read(reviewCtx);
    assert.equal(mixedNullView.externalSpeakerOnly, false);
    assert.equal(mixedNullView.evidence[1].speaker, null);
    // Case C: Unverified SUGGESTED internal spoof -> speakerTrust MUST be null, externalSpeakerOnly = false!
    const suggestedSpoofView = await makeReviewService([
      r2.segmentRecordId,
    ]).read(reviewCtx);
    assert.equal(suggestedSpoofView.externalSpeakerOnly, false);
    assert.equal(suggestedSpoofView.evidence[0].speaker.speakerTrust, null);

    // P1-1: DB integrity — cross-meeting FK blocked, trigger blocks verified external user_id, RESTRICT blocks delete.
    await assert.rejects(
      db.query(
        `UPDATE speaker_identity_mappings SET participant_id = $1, user_id = $2, identity_status = 'VERIFIED', resolution_method = 'HUMAN_VERIFIED', human_override = TRUE, verified_by_id = $2, verified_at = now() WHERE id = $3`,
        [externalGuest.id, reviewer.id, sanitizedUnknown.id],
      ),
      /Verified external speaker must not bind user_id/,
    );
    await assert.rejects(
      db.query('DELETE FROM meeting_participants WHERE id = $1', [
        internalP.id,
      ]),
    );
    await assert.rejects(
      db.query('DELETE FROM speaker_identity_correction_audit'),
      /immutable/,
    );
    await assert.rejects(
      db.query('DELETE FROM transcript_segment_speakers'),
      /immutable/,
    );

    // Disabled department -> 409; Cancelled meeting -> 409; Revoked session -> 401.
    await db.query(
      "UPDATE departments SET status = 'DISABLED' WHERE id = $1",
      [salesDeptId],
    );
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        spoofedMapping.id,
        { action: 'MARK_UNRESOLVED' },
        randomUUID(),
        '"0"',
      ),
      { status: 409 },
    );
    await db.query("UPDATE departments SET status = 'ACTIVE' WHERE id = $1", [
      salesDeptId,
    ]);
    await db.query("UPDATE meetings SET lifecycle = 'CANCELLED' WHERE id = $1", [
      meetingId,
    ]);
    await assert.rejects(
      service.correctSpeaker(
        reviewer,
        meetingId,
        spoofedMapping.id,
        { action: 'MARK_UNRESOLVED' },
        randomUUID(),
        '"0"',
      ),
      { status: 409 },
    );
    await db.query(
      'UPDATE auth_sessions SET revoked_at = now() WHERE id = $1',
      [reviewer.familyId],
    );
    await assert.rejects(service.listSpeakers(reviewer, meetingId), {
      status: 401,
    });
  } finally {
    await db.close();
  }
});
