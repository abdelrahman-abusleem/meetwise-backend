const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  PostgresDuplicateReviewStore,
  isDuplicateGateSatisfied,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store.ts');
const {
  PostgresInternalApprovalStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-internal-approval.store.ts');
const {
  PostgresExternalCreateApprovalStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-external-create-approval.store.ts');
const {
  PostgresAnalysisSuccessSettlementStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-success-settlement.store.ts');
const {
  ProtectedReviewEdit,
} = require('../../libs/meetings/src/infrastructure/analysis/protected-review-edit.ts');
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
    const gateForHidden = await isDuplicateGateSatisfied(
      prisma,
      itemMatchingPrivateOnly.itemId,
      0,
      { actorId: approver.actorId },
      'CREATE_NEW',
    );
    assert.equal(gateForHidden, true);
    // P1-3: Missing/invalid requestedApprovalChoice MUST fail closed!
    assert.equal(
      await isDuplicateGateSatisfied(
        prisma,
        itemMatchingPrivateOnly.itemId,
        0,
        { actorId: approver.actorId },
        undefined,
      ),
      false,
    );
    assert.equal(
      await isDuplicateGateSatisfied(
        prisma,
        itemMatchingPrivateOnly.itemId,
        0,
        { actorId: approver.actorId },
        'BOGUS_CHOICE',
      ),
      false,
    );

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
        choice: 'CREATE_NEW',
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
        choice: 'CREATE_NEW',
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

    // Stale expectedVersion MUST throw duplicate-review-stale-version (412)!
    await assert.rejects(
      store.decideDuplicate(
        approver,
        itemB.itemId,
        1,
        { choice: 'KEEP_INTERNAL', reason: 'Wrong version' },
        digest('stale-version-key'),
      ),
      /duplicate-review-stale-version/,
    );

    // Decision-choice vs approval-choice enforcement:
    // Recording KEEP_INTERNAL allows KEEP_INTERNAL & bulk, but BLOCKS CREATE_NEW!
    const itemKeepOnly = await seedMeetingWithItem({
      visibility: 'PRIVATE',
      adminId: approver.actorId,
      accessList: [
        { userId: approver.actorId, role: 'APPROVER', canReadTranscript: true },
      ],
      title: 'تحديث خدمة auth api ربع رابع',
    });
    await store.decideDuplicate(
      approver,
      itemKeepOnly.itemId,
      0,
      { choice: 'KEEP_INTERNAL', reason: 'Keep internal only' },
      digest('keep-only-key'),
    );
    assert.equal(
      await reviewPolicy.duplicateComplete(prisma, {
        actorId: approver.actorId,
        itemId: itemKeepOnly.itemId,
        expectedVersion: 0,
        choice: 'KEEP_INTERNAL',
      }),
      true,
    );
    assert.equal(
      await reviewPolicy.duplicateComplete(prisma, {
        actorId: approver.actorId,
        itemId: itemKeepOnly.itemId,
        expectedVersion: 0,
        choice: 'CREATE_NEW',
      }),
      false,
    );

    // Recording LINK_EXISTING duplicate decision BLOCKS both KEEP_INTERNAL & CREATE_NEW & bulk!
    const itemLinkDecided = await seedMeetingWithItem({
      visibility: 'DEPARTMENT',
      adminId: approver.actorId,
      accessList: [
        { userId: approver.actorId, role: 'APPROVER', canReadTranscript: true },
        { userId: reviewer.actorId, role: 'REVIEWER', canReadTranscript: true },
      ],
      title: 'تحديث خدمة auth api ربع رابع',
    });
    // Cursor pagination check: itemLinkDecided matches deptVisible, itemA, itemB, itemKeepOnly (visible to approver)
    const page1 = await store.listScopedCandidates(
      approver,
      itemLinkDecided.itemId,
      { limit: '1' },
    );
    assert.equal(page1.candidates.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = await store.listScopedCandidates(
      approver,
      itemLinkDecided.itemId,
      { limit: '1', cursor: page1.nextCursor },
    );
    assert.equal(page2.candidates.length, 1);
    assert.notEqual(page2.candidates[0].id, page1.candidates[0].id);

    // Link itemLinkDecided to approver's PRIVATE itemKeepOnly (reviewer CANNOT see itemKeepOnly!)
    await store.decideDuplicate(
      approver,
      itemLinkDecided.itemId,
      0,
      {
        choice: 'LINK_EXISTING',
        source: 'INTERNAL',
        candidateRef: itemKeepOnly.itemId,
        reason: 'Links to private item',
      },
      digest('link-private-decision'),
    );
    assert.equal(
      await reviewPolicy.duplicateComplete(prisma, {
        actorId: approver.actorId,
        itemId: itemLinkDecided.itemId,
        expectedVersion: 0,
        choice: 'CREATE_NEW',
      }),
      false,
    );
    assert.equal(
      await reviewPolicy.duplicateComplete(prisma, {
        actorId: approver.actorId,
        itemId: itemLinkDecided.itemId,
        expectedVersion: 0,
        choice: 'KEEP_INTERNAL',
      }),
      false,
    );
    assert.equal(
      await bulkScope.duplicateReady(prisma, {
        actorId: approver.actorId,
        familyId: approver.familyId,
        tokenVersion: approver.tokenVersion,
        meetingId: itemLinkDecided.meetingId,
        itemId: itemLinkDecided.itemId,
        expectedVersion: 0,
      }),
      false,
    );
    // TM-22: Reviewer who cannot see private itemKeepOnly gets candidateRef redacted to null!
    const reviewerRedacted = await store.listScopedCandidates(
      reviewer,
      itemLinkDecided.itemId,
    );
    assert.equal(reviewerRedacted.decision.choice, 'LINK_EXISTING');
    assert.equal(reviewerRedacted.decision.candidateRef, null);
    const approverUnredacted = await store.listScopedCandidates(
      approver,
      itemLinkDecided.itemId,
    );
    assert.equal(approverUnredacted.decision.candidateRef, itemKeepOnly.itemId);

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

    // Real settlement-time automatic indexing (NO manual indexAndScanItem!):
    const settledMeetingId = randomUUID();
    const settledBotSessionId = randomUUID();
    const settledEventId = randomUUID();
    const settledSegId = randomUUID();
    const settledTranscriptId = randomUUID();
    const settledRunId = randomUUID();
    const settledAttemptId = randomUUID();
    const settledTitleRef = randomUUID();
    const settledBodyRef = randomUUID();
    const settledQuoteRef = randomUUID();
    const settledSnapHash = digest('settled-snap');
    const settledInFp = digest('settled-input');
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'TECH',$2,'DEPARTMENT','Auto-Indexed Meeting',$3,$3,'ENDED',1)",
        [settledMeetingId, techDeptId, approver.actorId],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'APPROVER',true),($1,$3,'REVIEWER',true)",
        [settledMeetingId, approver.actorId, reviewer.actorId],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
        [settledBotSessionId, settledMeetingId],
      );
      await tx.query(
        "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1','{}'::jsonb)",
        [settledEventId, settledMeetingId, settledBotSessionId, settledEventId],
      );
      await tx.query(
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [settledTranscriptId, settledMeetingId, settledBotSessionId, settledSnapHash],
      );
      await tx.query(
        'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,1000,$5,$6)',
        [
          settledSegId,
          settledMeetingId,
          settledBotSessionId,
          settledEventId,
          digest('sc-' + settledSegId),
          digest('sd-' + settledSegId),
        ],
      );
      await tx.query(
        'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',
        [settledTranscriptId, settledMeetingId, settledSegId],
      );
      await tx.query(
        "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,model_id,template_version,prompt_version,schema_version,analysis_language,input_fingerprint,state,version,attempt_id,leased_until) VALUES($1,$2,$3,1,$4,'gemini-2.5-pro','v1','v1','v1','en',$5,'RUNNING',1,$6,now()+interval '5 minutes')",
        [
          settledRunId,
          settledMeetingId,
          settledTranscriptId,
          settledSnapHash,
          settledInFp,
          settledAttemptId,
        ],
      );
    });
    const settlementStore = new PostgresAnalysisSuccessSettlementStore(
      prisma,
      {
        resolve: async (_tx, id) => ({
          ...id,
          outcome: 'VALIDATED',
          schemaValidated: true,
          repairPhaseConcluded: true,
          items: [
            {
              kind: 'ACTION_ITEM',
              titleRef: settledTitleRef,
              bodyRef: settledBodyRef,
              schemaValidated: true,
              evidence: [
                { segmentId: settledSegId, quoteRef: settledQuoteRef, verified: true },
              ],
            },
          ],
        }),
      },
      async (tx, settled) => {
        await store.indexAndScanItem(tx, {
          itemId: settled.itemId,
          meetingId: settled.meetingId,
          departmentId: techDeptId,
          kind: settled.kind,
          itemVersion: settled.itemVersion,
          title: 'تَحديث خدمة Auth API — ربع رابع!',
        });
      },
    );
    const settledRes = await settlementStore.settleRun({
      runId: settledRunId,
      attemptId: settledAttemptId,
      expectedVersion: 1,
      outcome: 'VALIDATED',
    });
    assert.equal(settledRes.settled, true);
    const settledItemId = (
      await db.query('SELECT id FROM analysis_items WHERE run_id = $1', [
        settledRunId,
      ])
    ).rows[0].id;
    const autoListed = await store.listScopedCandidates(
      approver,
      settledItemId,
    );
    assert.ok(
      autoListed.candidates.some((c) => c.candidateRef === deptVisible.itemId),
      'Settlement hook must automatically index fingerprints and duplicate candidates',
    );

    // ProtectedReviewEdit re-indexes at item_version = 1 and invalidates stale v0 decisions!
    const reviewEdit = new ProtectedReviewEdit(
      prisma,
      {
        load: async (_read, meetingId, itemId) => ({
          itemId,
          runId: settledRunId,
          version: 0,
          kind: 'ACTION_ITEM',
          status: 'PENDING',
          titleRef: settledTitleRef,
          bodyRef: settledBodyRef,
          originalTitleRef: settledTitleRef,
          originalBodyRef: settledBodyRef,
          title: 'Old Title',
          body: 'Old Body',
          evidence: [{ segmentId: settledSegId, quote: 'quote' }],
          fingerprint: digest('fp-edit-' + itemId),
        }),
      },
      {
        seal: (snapshot) => ({ sealed: snapshot }),
        open: (ct) => ct.sealed,
      },
      reviewPolicy,
      { validate: async () => true },
      30000,
      async (tx, revised) => {
        await store.indexAndScanItem(tx, {
          ...revised,
          departmentId: techDeptId,
        });
      },
    );
    await reviewEdit.edit({
      actorId: reviewer.actorId,
      familyId: reviewer.familyId,
      tokenVersion: reviewer.tokenVersion,
      meetingId: settledMeetingId,
      itemId: settledItemId,
      expectedVersion: 0,
      title: 'تحديث خدمة auth api ربع رابع',
      body: 'Revised action item body',
    });
    const afterEditV1 = await store.listScopedCandidates(
      approver,
      settledItemId,
    );
    assert.equal(afterEditV1.itemVersion, 1);
    assert.ok(
      afterEditV1.candidates.some((c) => c.candidateRef === deptVisible.itemId),
      'ProtectedReviewEdit hook must automatically re-index fingerprints and candidates at item_version = 1',
    );

    // Rejecting deptVisible (with paired review_rejections row) immediately excludes it!
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE analysis_items SET status = 'REJECTED' WHERE id = $1",
        [deptVisible.itemId],
      );
      await tx.query(
        'INSERT INTO review_rejections(id,item_id,item_version,actor_id,reason_ref) VALUES($1,$2,0,$3,$4)',
        [randomUUID(), deptVisible.itemId, secretOwner.actorId, randomUUID()],
      );
    });
    const afterReject = await store.listScopedCandidates(
      approver,
      settledItemId,
    );
    assert.equal(
      afterReject.candidates.some((c) => c.candidateRef === deptVisible.itemId),
      false,
      'REJECTED candidate items must be excluded from candidate listing',
    );

    // GENERAL meeting blocks EXTERNAL_JIRA / EXTERNAL_GITHUB sources!
    const generalMeetingId = randomUUID();
    const generalBotId = randomUUID();
    const generalEvId = randomUUID();
    const generalSegId = randomUUID();
    const generalTrId = randomUUID();
    const generalRunId = randomUUID();
    const generalItemId = randomUUID();
    const generalSnap = digest('gen-snap');
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'GENERAL',NULL,'PRIVATE','General meeting',$2,$2,'ENDED',1)",
        [generalMeetingId, approver.actorId],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'APPROVER',true)",
        [generalMeetingId, approver.actorId],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
        [generalBotId, generalMeetingId],
      );
      await tx.query(
        "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1','{}'::jsonb)",
        [generalEvId, generalMeetingId, generalBotId, generalEvId],
      );
      await tx.query(
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [generalTrId, generalMeetingId, generalBotId, generalSnap],
      );
      await tx.query(
        'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,1000,$5,$6)',
        [
          generalSegId,
          generalMeetingId,
          generalBotId,
          generalEvId,
          digest('gc-' + generalSegId),
          digest('gd-' + generalSegId),
        ],
      );
      await tx.query(
        'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',
        [generalTrId, generalMeetingId, generalSegId],
      );
      await tx.query(
        "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,model_id,template_version,prompt_version,schema_version,analysis_language,input_fingerprint,state) VALUES($1,$2,$3,1,$4,'gemini-2.5-pro','v1','v1','v1','en',$5,'VALIDATED')",
        [generalRunId, generalMeetingId, generalTrId, generalSnap, digest('gen-in')],
      );
      await tx.query(
        "INSERT INTO analysis_items(id,run_id,meeting_id,transcript_id,kind,title_encrypted_ref,body_encrypted_ref,item_version,schema_fields_validated,status) VALUES($1,$2,$3,$4,'ACTION_ITEM',$5,$6,0,true,'PENDING')",
        [generalItemId, generalRunId, generalMeetingId, generalTrId, randomUUID(), randomUUID()],
      );
    });
    await assert.rejects(
      store.decideDuplicate(
        approver,
        generalItemId,
        0,
        {
          choice: 'LINK_EXISTING',
          source: 'EXTERNAL_JIRA',
          candidateRef: 'PROJ-77',
          externalUrl: 'https://company.atlassian.net/browse/PROJ-77',
        },
        digest('general-ext-key'),
      ),
      /duplicate-review-invalid/,
    );

    // Revoking can_approve_meetings DENIES writes; revoking department membership DENIES reads!
    await db.query(
      'UPDATE department_memberships SET can_approve_meetings = false WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.actorId],
    );
    await assert.rejects(
      store.decideDuplicate(
        approver,
        settledItemId,
        1,
        { choice: 'CREATE_NEW', reason: 'Eligibility revoked' },
        digest('no-elig-key'),
      ),
      /duplicate-review-not-authorized/,
    );
    await db.query(
      'UPDATE department_memberships SET revoked_at = now() WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.actorId],
    );
    assert.equal(
      await store.listScopedCandidates(approver, settledItemId),
      null,
      'Revoked department member must not list duplicate candidates',
    );
    // Restore approver membership to test CANCELLED / DISABLED 409 conflict checks.
    await db.query(
      'UPDATE department_memberships SET revoked_at = NULL, can_approve_meetings = true WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.actorId],
    );
    await db.query("UPDATE meetings SET lifecycle = 'CANCELLED' WHERE id = $1", [
      settledMeetingId,
    ]);
    await assert.rejects(
      store.decideDuplicate(
        approver,
        settledItemId,
        1,
        { choice: 'CREATE_NEW', reason: 'Cancelled meeting' },
        digest('cancelled-key'),
      ),
      /duplicate-review-conflict/,
    );
    await db.query("UPDATE meetings SET lifecycle = 'ENDED' WHERE id = $1", [
      settledMeetingId,
    ]);
    await db.query("UPDATE departments SET status = 'DISABLED' WHERE id = $1", [
      techDeptId,
    ]);
    await assert.rejects(
      store.decideDuplicate(
        approver,
        settledItemId,
        1,
        { choice: 'CREATE_NEW', reason: 'Disabled department' },
        digest('disabled-dept-key'),
      ),
      /duplicate-review-conflict/,
    );
    await db.query("UPDATE departments SET status = 'ACTIVE' WHERE id = $1", [
      techDeptId,
    ]);

    // P1-1: Two-step LINK_EXISTING flow (decideDuplicate -> approveLinkExisting) + cross-item key reuse!
    const twoStepItem = await seedMeetingWithItem({
      visibility: 'DEPARTMENT',
      adminId: approver.actorId,
      accessList: [
        { userId: approver.actorId, role: 'APPROVER', canReadTranscript: true },
      ],
      title: 'تحديث خدمة auth api ربع رابع',
    });
    const twoStepSecond = await seedMeetingWithItem({
      visibility: 'DEPARTMENT',
      adminId: approver.actorId,
      accessList: [
        { userId: approver.actorId, role: 'APPROVER', canReadTranscript: true },
      ],
      title: 'تحديث خدمة auth api ربع رابع',
    });
    await store.decideDuplicate(
      approver,
      twoStepItem.itemId,
      0,
      {
        choice: 'LINK_EXISTING',
        source: 'EXTERNAL_JIRA',
        candidateRef: 'PROJ-101',
        externalUrl: 'https://company.atlassian.net/browse/PROJ-101',
        reason: 'Step 1 link',
      },
      digest('two-step-decide-1'),
    );
    // Mismatched externalUrl/candidateRef at Step 2 MUST fail 409!
    await assert.rejects(
      store.approveLinkExisting(
        approver,
        twoStepItem.meetingId,
        twoStepItem.itemId,
        0,
        digest('two-step-approve-mismatch'),
        digest('two-step-approve-mismatch-d'),
        {
          candidateRef: 'PROJ-101',
          source: 'EXTERNAL_JIRA',
          externalUrl: 'https://company.atlassian.net/browse/PROJ-999',
        },
      ),
      /duplicate-review-conflict/,
    );
    // Matching Step 2 succeeds!
    const twoStepKey = digest('two-step-approve-k1');
    const twoStepApproved = await store.approveLinkExisting(
      approver,
      twoStepItem.meetingId,
      twoStepItem.itemId,
      0,
      twoStepKey,
      digest('two-step-approve-d1'),
      {
        candidateRef: 'PROJ-101',
        source: 'EXTERNAL_JIRA',
        externalUrl: 'https://company.atlassian.net/browse/PROJ-101',
      },
    );
    assert.equal(twoStepApproved.kind, 'APPROVED');
    // Reusing the SAME approval Idempotency-Key on a DIFFERENT item MUST fail 409!
    await assert.rejects(
      store.approveLinkExisting(
        approver,
        twoStepSecond.meetingId,
        twoStepSecond.itemId,
        0,
        twoStepKey,
        digest('two-step-approve-d2'),
        {
          candidateRef: 'PROJ-101',
          source: 'EXTERNAL_JIRA',
          externalUrl: 'https://company.atlassian.net/browse/PROJ-101',
        },
      ),
      /duplicate-review-conflict/,
    );

    // P2-2: Invalid cursor date throws mapped duplicate-review-invalid (not raw RangeError)!
    const badDateCursor = Buffer.from(
      JSON.stringify({
        computedAt: 'not-a-date',
        id: '11111111-1111-4111-8111-111111111111',
      }),
    ).toString('base64url');
    await assert.rejects(
      store.listScopedCandidates(approver, twoStepSecond.itemId, {
        cursor: badDateCursor,
      }),
      /duplicate-review-invalid/,
    );

    // P1-2: Anti-enumeration! Revoked/ineligible approver on CANCELLED meeting or DISABLED dept
    // MUST receive duplicate-review-not-authorized (404), NOT duplicate-review-conflict (409)!
    await db.query("UPDATE meetings SET lifecycle = 'CANCELLED' WHERE id = $1", [
      settledMeetingId,
    ]);
    await db.query(
      'UPDATE department_memberships SET can_approve_meetings = false WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.actorId],
    );
    await assert.rejects(
      store.decideDuplicate(
        approver,
        settledItemId,
        1,
        { choice: 'CREATE_NEW', reason: 'Enum probe cancelled' },
        digest('enum-cancelled-key'),
      ),
      /duplicate-review-not-authorized/,
    );
    await db.query("UPDATE meetings SET lifecycle = 'ENDED' WHERE id = $1", [
      settledMeetingId,
    ]);
    await db.query("UPDATE departments SET status = 'DISABLED' WHERE id = $1", [
      techDeptId,
    ]);
    await assert.rejects(
      store.decideDuplicate(
        approver,
        settledItemId,
        1,
        { choice: 'CREATE_NEW', reason: 'Enum probe disabled' },
        digest('enum-disabled-key'),
      ),
      /duplicate-review-not-authorized/,
    );
    await db.query("UPDATE departments SET status = 'ACTIVE' WHERE id = $1", [
      techDeptId,
    ]);
    await db.query(
      'UPDATE department_memberships SET can_approve_meetings = true WHERE department_id = $1 AND user_id = $2',
      [techDeptId, approver.actorId],
    );

    // DB deferred constraint trigger rejects bare LINK_EXISTING approval_decisions without external_references!
    const revisedRefs = (
      await db.query(
        'SELECT body_encrypted_ref AS "b" FROM analysis_items WHERE id = $1',
        [settledItemId],
      )
    ).rows[0];
    await assert.rejects(
      db.transaction(async (tx) => {
        const fakeApprovalId = randomUUID();
        const fakeSnapId = randomUUID();
        await tx.query(
          "INSERT INTO approval_decisions(id,item_id,approved_item_version,reviewer_id,approver_id,decision,duplicate_decision,request_hash,request_digest) VALUES($1,$2,1,$3,$4,'APPROVED','LINK_EXISTING',$5,$6)",
          [
            fakeApprovalId,
            settledItemId,
            reviewer.actorId,
            approver.actorId,
            digest('bare-idem'),
            digest('bare-req'),
          ],
        );
        await tx.query(
          'INSERT INTO approved_payload_snapshots(id,approval_decision_id,item_id,approved_revision,body_encrypted_ref,fingerprint) VALUES($1,$2,$3,1,$4,$5)',
          [
            fakeSnapId,
            fakeApprovalId,
            settledItemId,
            revisedRefs.b,
            digest('bare-snap'),
          ],
        );
        await tx.query(
          "UPDATE analysis_items SET status = 'APPROVED' WHERE id = $1",
          [settledItemId],
        );
      }),
      /LINK_EXISTING/,
    );

    // Review #6 P1-1: Reusing an approval Idempotency-Key across DIFFERENT items
    // MUST map to internal-approval-conflict / external-create-approval-conflict (409),
    // never a raw DB unique violation (503)!
    const internalStore = new PostgresInternalApprovalStore(prisma, {
      authorize: async () => true,
      snapshot: async (_tx, _cmd, item) => ({
        bodyRef: item.bodyRef,
        fingerprint: digest('internal-snap-' + item.itemId),
        duplicateDecisionComplete: true,
      }),
    });
    const externalStore = new PostgresExternalCreateApprovalStore(prisma, {
      authorize: async () => true,
      snapshot: async (_tx, _cmd, item) => ({
        bodyRef: item.bodyRef,
        fingerprint: digest('external-snap-' + item.itemId),
        duplicateDecisionComplete: true,
      }),
    });
    const routeId = randomUUID();
    const connId = randomUUID();
    await db.query(
      "INSERT INTO external_execution_routes(id,department_id,connection_id,destination,target_key,enabled) VALUES($1,$2,$3,'github','org/repo',true)",
      [routeId, techDeptId, connId],
    );
    await assert.rejects(
      internalStore.approve({
        actorId: approver.actorId,
        familyId: approver.familyId,
        tokenVersion: approver.tokenVersion,
        meetingId: twoStepSecond.meetingId,
        itemId: twoStepSecond.itemId,
        expectedVersion: 0,
        requestHash: twoStepKey,
        requestDigest: digest('cross-item-internal-d'),
        choice: 'KEEP_INTERNAL',
      }),
      /internal-approval-conflict/,
    );
    await assert.rejects(
      externalStore.approve({
        actorId: approver.actorId,
        familyId: approver.familyId,
        tokenVersion: approver.tokenVersion,
        meetingId: twoStepSecond.meetingId,
        itemId: twoStepSecond.itemId,
        expectedVersion: 0,
        requestHash: twoStepKey,
        requestDigest: digest('cross-item-external-d'),
        choice: 'CREATE_NEW',
        routeId,
      }),
      /external-create-approval-conflict/,
    );
  } finally {
    await db.close();
  }
});
