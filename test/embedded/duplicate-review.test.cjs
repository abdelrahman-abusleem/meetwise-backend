const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  PostgresDuplicateReviewStore,
  hasUnresolvedDuplicateCandidates,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store.ts');
const {
  PostgresReviewContentPolicy,
  PostgresBulkReviewScope,
} = require('../../libs/meetings/src/infrastructure/nest/phase7-postgres-authorities.ts');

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

const digest = (v) => createHash('sha256').update(String(v)).digest('hex');

test('MW-021 duplicate review: TM-22 visibility isolation, approval gating, actor-scoped idempotency, and zero-execution LINK_EXISTING', async () => {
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

    const titlesByItem = new Map();
    const fakeContent = {
      load: async (_read, meetingId, itemId) => {
        const entry = titlesByItem.get(itemId);
        if (!entry || entry.meetingId !== meetingId) return null;
        return {
          itemId,
          runId: entry.runId,
          version: 0,
          kind: 'ACTION_ITEM',
          status: 'PENDING',
          titleRef: entry.titleRef,
          bodyRef: entry.bodyRef,
          originalTitleRef: entry.titleRef,
          originalBodyRef: entry.bodyRef,
          title: entry.title,
          body: 'Detailed action item body',
          evidence: [{ segmentId: entry.segmentId, quote: 'quote' }],
          fingerprint: digest('fp-' + itemId),
        };
      },
    };

    const commitmentKey = Buffer.alloc(32, 0x33);
    const store = new PostgresDuplicateReviewStore(
      prisma,
      commitmentKey,
      fakeContent,
    );
    const reviewPolicy = new PostgresReviewContentPolicy();
    const bulkScope = new PostgresBulkReviewScope();

    async function createActor(role, name) {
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
      return { actorId: id, familyId, tokenVersion: 0 };
    }

    const approver = await createActor('MEMBER', 'Nadia Approver');
    const reviewer = await createActor('MEMBER', 'Rami Reviewer');
    const secretOwner = await createActor('MEMBER', 'Salma Secret');
    const techDeptId = randomUUID();

    await db.query(
      "INSERT INTO departments(id,kind,status) VALUES($1,'TECH','ACTIVE')",
      [techDeptId],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_approve_meetings) VALUES($1,$2,$3,'MEMBER',true),($4,$2,$5,'MEMBER',false),($6,$2,$7,'MEMBER',true)",
      [
        randomUUID(),
        techDeptId,
        approver.actorId,
        randomUUID(),
        reviewer.actorId,
        randomUUID(),
        secretOwner.actorId,
      ],
    );

    async function seedMeetingWithItem({
      visibility,
      adminId,
      accessList,
      title,
    }) {
      const meetingId = randomUUID();
      const botSessionId = randomUUID();
      const eventId = randomUUID();
      const segmentId = randomUUID();
      const transcriptId = randomUUID();
      const runId = randomUUID();
      const itemId = randomUUID();
      const titleRef = randomUUID();
      const bodyRef = randomUUID();
      const snapshotHash = digest('snap-' + transcriptId);
      await db.transaction(async (tx) => {
        await tx.exec('SET CONSTRAINTS ALL DEFERRED');
        await tx.query(
          "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'TECH',$2,$3,'Tech meeting',$4,$4,'ENDED',1)",
          [meetingId, techDeptId, visibility, adminId],
        );
        for (const grant of accessList) {
          await tx.query(
            'INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,$3,$4)',
            [meetingId, grant.userId, grant.role, grant.canReadTranscript],
          );
        }
        await tx.query(
          'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
          [botSessionId, meetingId],
        );
        await tx.query(
          "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1','{}'::jsonb)",
          [eventId, meetingId, botSessionId, eventId],
        );
        await tx.query(
          'INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,\'COMPLETE\',false,$4)',
          [transcriptId, meetingId, botSessionId, snapshotHash],
        );
        await tx.query(
          'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,1000,$5,$6)',
          [
            segmentId,
            meetingId,
            botSessionId,
            eventId,
            digest('c-' + segmentId),
            digest('d-' + segmentId),
          ],
        );
        await tx.query(
          'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',
          [transcriptId, meetingId, segmentId],
        );
        await tx.query(
          "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,model_id,template_version,prompt_version,schema_version,analysis_language,input_fingerprint,state) VALUES($1,$2,$3,1,$4,'gemini-2.5-pro','v1','v1','v1','en',$5,'VALIDATED')",
          [runId, meetingId, transcriptId, snapshotHash, digest('in-' + runId)],
        );
        await tx.query(
          "INSERT INTO analysis_items(id,run_id,meeting_id,transcript_id,kind,title_encrypted_ref,body_encrypted_ref,item_version,schema_fields_validated,status) VALUES($1,$2,$3,$4,'ACTION_ITEM',$5,$6,0,true,'PENDING')",
          [itemId, runId, meetingId, transcriptId, titleRef, bodyRef],
        );
        await tx.query(
          "INSERT INTO item_evidence(id,item_id,meeting_id,transcript_id,segment_id,quoted_text_encrypted_ref,verification_status) VALUES($1,$2,$3,$4,$5,$6,'VERIFIED')",
          [randomUUID(), itemId, meetingId, transcriptId, segmentId, randomUUID()],
        );
      });
      titlesByItem.set(itemId, {
        meetingId,
        runId,
        titleRef,
        bodyRef,
        segmentId,
        title,
      });
      await prisma.$transaction((tx) =>
        store.indexAndScanItem(tx, {
          itemId,
          meetingId,
          departmentId: techDeptId,
          kind: 'ACTION_ITEM',
          itemVersion: 0,
          title,
        }),
      );
      return { meetingId, itemId };
    }

    // 1. Hidden PRIVATE meeting in TECH that approver CANNOT see!
    const secretPrivate = await seedMeetingWithItem({
      visibility: 'PRIVATE',
      adminId: secretOwner.actorId,
      accessList: [
        {
          userId: secretOwner.actorId,
          role: 'APPROVER',
          canReadTranscript: true,
        },
      ],
      title: 'Rotate Production OAuth Signing Key!',
    });

    // 2. Approver's own meeting with normalized matching title to secretPrivate ONLY.
    const itemMatchingPrivateOnly = await seedMeetingWithItem({
      visibility: 'PRIVATE',
      adminId: approver.actorId,
      accessList: [
        {
          userId: approver.actorId,
          role: 'APPROVER',
          canReadTranscript: true,
        },
        {
          userId: reviewer.actorId,
          role: 'REVIEWER',
          canReadTranscript: true,
        },
      ],
      title: 'rotate production oauth signing key',
    });

    // TM-22: Hidden PRIVATE candidate MUST NOT appear in list, count, OR block approval!
    const secretCheck = await store.listScopedCandidates(
      approver,
      itemMatchingPrivateOnly.itemId,
    );
    assert.equal(secretCheck.candidateCount, 0);
    assert.equal(secretCheck.candidates.length, 0);
    const unresolvedForHidden = await hasUnresolvedDuplicateCandidates(
      prisma,
      itemMatchingPrivateOnly.itemId,
      0,
      { actorId: approver.actorId },
    );
    assert.equal(unresolvedForHidden, false);

    // TM-22: Attempting to probe/link the hidden PRIVATE item UUID directly MUST fail!
    await assert.rejects(
      store.decideDuplicate(
        approver,
        itemMatchingPrivateOnly.itemId,
        0,
        {
          choice: 'LINK_EXISTING',
          source: 'INTERNAL',
          candidateRef: secretPrivate.itemId,
        },
        digest('probe-key'),
      ),
      /duplicate-review-not-authorized/,
    );

    // Verify ZERO plaintext titles exist in analysis_item_title_fingerprints or duplicate_candidates!
    const fpDump = JSON.stringify(
      (await db.query('SELECT * FROM analysis_item_title_fingerprints')).rows,
    );
    const candDump = JSON.stringify(
      (await db.query('SELECT * FROM duplicate_candidates')).rows,
    );
    assert.equal(fpDump.includes('Signing Key'), false);
    assert.equal(candDump.includes('Signing Key'), false);

    // 3. Visible DEPARTMENT meeting with Arabic/English mixed title.
    const deptVisible = await seedMeetingWithItem({
      visibility: 'DEPARTMENT',
      adminId: secretOwner.actorId,
      accessList: [
        {
          userId: secretOwner.actorId,
          role: 'APPROVER',
          canReadTranscript: true,
        },
      ],
      title: 'تَحديث خدمة Auth API — ربع رابع!',
    });

    // 4. Two new items in approver's meeting matching deptVisible by normalized Arabic/English title.
    const itemA = await seedMeetingWithItem({
      visibility: 'PRIVATE',
      adminId: approver.actorId,
      accessList: [
        {
          userId: approver.actorId,
          role: 'APPROVER',
          canReadTranscript: true,
        },
        {
          userId: reviewer.actorId,
          role: 'REVIEWER',
          canReadTranscript: true,
        },
      ],
      title: 'تحديث خدمة auth api ربع رابع',
    });

    const itemB = await seedMeetingWithItem({
      visibility: 'PRIVATE',
      adminId: approver.actorId,
      accessList: [
        {
          userId: approver.actorId,
          role: 'APPROVER',
          canReadTranscript: true,
        },
      ],
      title: 'تحديث خدمة auth api ربع رابع',
    });

    // Reviewer can inspect visible duplicate candidates, but CANNOT decide them!
    const reviewerView = await store.listScopedCandidates(
      reviewer,
      itemA.itemId,
    );
    assert.equal(reviewerView.candidateCount, 1);
    assert.equal(reviewerView.candidates[0].candidateRef, deptVisible.itemId);
    assert.equal(reviewerView.decision, null);

    await assert.rejects(
      store.decideDuplicate(
        reviewer,
        itemA.itemId,
        0,
        { choice: 'CREATE_NEW', reason: 'Reviewer cannot approve' },
        digest('rev-key'),
      ),
      /duplicate-review-not-authorized/,
    );

    // Unresolved visible duplicate BLOCKS single approval AND bulk approval!
    assert.equal(
      await reviewPolicy.duplicateComplete(prisma, {
        actorId: approver.actorId,
        itemId: itemA.itemId,
        expectedVersion: 0,
      }),
      false,
    );
    assert.equal(
      await bulkScope.duplicateReady(prisma, {
        actorId: approver.actorId,
        familyId: approver.familyId,
        tokenVersion: approver.tokenVersion,
        meetingId: itemA.meetingId,
        itemId: itemA.itemId,
        expectedVersion: 0,
      }),
      false,
    );

    // Approver explicitly confirms CREATE_NEW -> unblocks single + bulk approval!
    const keyA = digest('decide-itemA');
    const decisionA = await store.decideDuplicate(
      approver,
      itemA.itemId,
      0,
      { choice: 'CREATE_NEW', reason: 'Separate deliverable' },
      keyA,
    );
    assert.equal(decisionA.kind, 'DECIDED');
    assert.equal(decisionA.choice, 'CREATE_NEW');

    // Exact replay returns REPLAYED; reusing same key on itemB fails CONFLICT (actor-scoped)!
    const replayA = await store.decideDuplicate(
      approver,
      itemA.itemId,
      0,
      { choice: 'CREATE_NEW', reason: 'Separate deliverable' },
      keyA,
    );
    assert.equal(replayA.kind, 'REPLAYED');
    assert.equal(replayA.decisionId, decisionA.decisionId);
    await assert.rejects(
      store.decideDuplicate(
        approver,
        itemB.itemId,
        0,
        { choice: 'CREATE_NEW', reason: 'Reused key across items' },
        keyA,
      ),
      /duplicate-review-conflict/,
    );

    assert.equal(
      await reviewPolicy.duplicateComplete(prisma, {
        actorId: approver.actorId,
        itemId: itemA.itemId,
        expectedVersion: 0,
      }),
      true,
    );
    assert.equal(
      await bulkScope.duplicateReady(prisma, {
        actorId: approver.actorId,
        familyId: approver.familyId,
        tokenVersion: approver.tokenVersion,
        meetingId: itemA.meetingId,
        itemId: itemA.itemId,
        expectedVersion: 0,
      }),
      true,
    );

    // LINK_EXISTING approval on itemB creates approval + snapshot + duplicate_decision + external_reference
    // and ZERO rows in executions!
    const linkReqHash = digest('link-approve-B');
    const linkDigest = digest('link-digest-B');
    const linked = await store.approveLinkExisting(
      approver,
      itemB.meetingId,
      itemB.itemId,
      0,
      linkReqHash,
      linkDigest,
      {
        candidateRef: deptVisible.itemId,
        source: 'INTERNAL',
        reason: 'Duplicate of existing sprint item',
      },
    );
    assert.equal(linked.kind, 'APPROVED');

    const replayedLink = await store.approveLinkExisting(
      approver,
      itemB.meetingId,
      itemB.itemId,
      0,
      linkReqHash,
      linkDigest,
      {
        candidateRef: deptVisible.itemId,
        source: 'INTERNAL',
        reason: 'Duplicate of existing sprint item',
      },
    );
    assert.equal(replayedLink.kind, 'REPLAYED');
    assert.equal(replayedLink.approvalId, linked.approvalId);
    assert.equal(replayedLink.externalReferenceId, linked.externalReferenceId);

    assert.equal(
      (await db.query('SELECT * FROM executions')).rows.length,
      0,
      'LINK_EXISTING must NEVER create outbound execution rows',
    );
    assert.equal(
      (
        await db.query(
          "SELECT status FROM analysis_items WHERE id = $1",
          [itemB.itemId],
        )
      ).rows[0].status,
      'APPROVED',
    );
    assert.equal(
      (
        await db.query(
          'SELECT duplicate_decision FROM approval_decisions WHERE id = $1',
          [linked.approvalId],
        )
      ).rows[0].duplicate_decision,
      'LINK_EXISTING',
    );
    assert.equal(
      (
        await db.query(
          'SELECT external_ref FROM external_references WHERE id = $1',
          [linked.externalReferenceId],
        )
      ).rows[0].external_ref,
      deptVisible.itemId,
    );

    // Immutability triggers on duplicate_decisions and external_references.
    await assert.rejects(
      db.query('DELETE FROM duplicate_decisions'),
      /immutable/,
    );
    await assert.rejects(
      db.query('DELETE FROM external_references'),
      /immutable/,
    );
  } finally {
    await db.close();
  }
});
