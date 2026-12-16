const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  ActorAuthorityService,
} = require('../../apps/api/src/modules/auth/services/actor-authority.service.ts');
const {
  CaptureLifecycleService,
} = require('../../apps/api/src/modules/meetings/capture-lifecycle.service.ts');
const {
  CancellationDecisionService,
} = require('../../apps/api/src/modules/meetings/cancellation-decision.service.ts');
const {
  CancellationDecisionStore,
} = require('../../apps/api/src/modules/meetings/cancellation-decision.store.ts');
const {
  PostgresVexaCapturePolicy,
} = require('../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-policy.ts');
const {
  PostgresVexaCaptureRuntime,
} = require('../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-runtime.ts');
const {
  PostgresVexaCompletionAttestation,
} = require('../../libs/meetings/src/infrastructure/capture/postgres-vexa-completion-attestation.ts');
const {
  VexaWebhookSignatureVerifier,
} = require('../../libs/meetings/src/infrastructure/capture/vexa-webhook-signature.ts');
const {
  VexaCompletedCaptureImporter,
} = require('../../libs/meetings/src/infrastructure/capture/vexa-completed-capture-importer.ts');
const {
  VexaCaptureWorkerDispatcher,
} = require('../../libs/meetings/src/infrastructure/nest/vexa-capture-worker.module.ts');
const {
  TranscriptEnvelope,
} = require('../../libs/meetings/src/infrastructure/transcript-envelope.ts');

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

test('MW-032 & MW-043: consent gating, auto-join, post-start IN_PROGRESS cancel + partial transcript + stop worker, late webhook fence, UNKNOWN reconciliation, and REASSIGN', async () => {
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
    const captureService = new CaptureLifecycleService(prisma, authority);
    const cancelService = new CancellationDecisionService(
      prisma,
      authority,
      new CancellationDecisionStore(),
    );
    const policy = new PostgresVexaCapturePolicy();
    const connectionId = randomUUID();
    const webhookSecret = Buffer.alloc(32, 0x77);
    const commitmentKey = Buffer.alloc(32, 0x55);
    const transcriptKey = Buffer.alloc(32, 0x66);
    const envelope = new TranscriptEnvelope({
      activeVersion: () => 'v1',
      keyFor: (v) => (v === 'v1' ? transcriptKey : null),
    });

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
      return { id, email: id + '@example.invalid', role, familyId, tokenVersion: 0 };
    }

    const owner = await createActor('OWNER', 'Owner Admin');
    const deptAdmin = await createActor('MEMBER', 'Dept Admin');
    const managerA = await createActor('MEMBER', 'Manager A');
    const managerB = await createActor('MEMBER', 'Manager B');
    const techDeptId = randomUUID();

    await db.query(
      "INSERT INTO departments(id,kind,status) VALUES($1,'TECH','ACTIVE')",
      [techDeptId],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_create_meetings,can_manage_meetings) VALUES($1,$2,$3,'ADMIN',true,true),($4,$2,$5,'MEMBER',true,true),($6,$2,$7,'MEMBER',true,true)",
      [
        randomUUID(),
        techDeptId,
        deptAdmin.id,
        randomUUID(),
        managerA.id,
        randomUUID(),
        managerB.id,
      ],
    );

    async function seedScheduledMeeting(nativeId, adminId) {
      const meetingId = randomUUID();
      const joinUrl = `https://meet.google.com/${nativeId}`;
      await db.transaction(async (tx) => {
        await tx.exec('SET CONSTRAINTS ALL DEFERRED');
        await tx.query(
          "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version,scheduled_at,time_zone,join_url) VALUES($1,'TECH',$2,'PRIVATE','Sprint planning',$3,$3,'SCHEDULED',1,now()-interval '1 minute','UTC',$4)",
          [meetingId, techDeptId, adminId, joinUrl],
        );
        await tx.query(
          "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',false)",
          [meetingId, adminId],
        );
      });
      return { meetingId, joinUrl };
    }

    let nextProviderId = 500;
    let happyProviderStatus = 'active';
    let failedPreAdmitProviderId = null;
    let preAdmitFailReady = false;
    const providerCalls = [];
    const transport = async (url, init) => {
      const method = init?.method ?? 'GET';
      providerCalls.push({ method, url });
      if (method === 'POST' && url.endsWith('/bots')) {
        const body = JSON.parse(init.body);
        if (body.native_meeting_id === 'unk-reco-nca') {
          throw new Error('simulated network timeout');
        }
        nextProviderId++;
        if (body.native_meeting_id === 'sch-fail-aaa') {
          failedPreAdmitProviderId = nextProviderId;
          return new Response(
            JSON.stringify({
              id: nextProviderId,
              platform: 'google_meet',
              native_meeting_id: body.native_meeting_id,
              status: 'awaiting_admission',
            }),
            { status: 201 },
          );
        }
        return new Response(
          JSON.stringify({
            id: nextProviderId,
            platform: 'google_meet',
            native_meeting_id: body.native_meeting_id,
            status: 'active',
          }),
          { status: 201 },
        );
      }
      if (method === 'DELETE' && url.includes('/bots/google_meet/')) {
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.endsWith('/meetings')) {
        return new Response(JSON.stringify({ meetings: [] }), { status: 200 });
      }
      if (method === 'GET' && url.includes('/meetings/')) {
        const providerId = Number(url.split('/').pop());
        if (providerId === failedPreAdmitProviderId) {
          return new Response(
            JSON.stringify({
              id: providerId,
              platform: 'google_meet',
              native_meeting_id: 'sch-fail-aaa',
              status: preAdmitFailReady ? 'failed' : 'awaiting_admission',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: providerId,
            platform: 'google_meet',
            native_meeting_id: 'cap-done-oka',
            status: happyProviderStatus,
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.includes('/transcripts/by-id/')) {
        const providerId = Number(url.split('/').pop());
        return new Response(
          JSON.stringify({
            id: providerId,
            platform: 'google_meet',
            native_meeting_id: 'cap-done-oka',
            status: 'completed',
            segments: [
              {
                segment_id: 'seg-final-1',
                completed: true,
                start: 0.5,
                end: 3.2,
                text: 'Ship phase 7 after verification.',
                speaker: 'Manager A',
                language: 'en',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    };

    const runtime = new PostgresVexaCaptureRuntime(
      prisma,
      connectionId,
      {
        baseUrl: 'https://vexa.example.invalid',
        botToken: 'bot-token-test',
        transcriptToken: 'tx-token-test',
        botName: 'MeetWise Bot',
        timeoutMs: 2000,
        maxResponseBytes: 65536,
        maxSegments: 100,
        maxTranscriptTextBytes: 32768,
      },
      policy,
      transport,
    );
    const worker = new VexaCaptureWorkerDispatcher({
      runner: prisma,
      defaultConnectionId: connectionId,
      connections: [{ connectionId, runtime }],
      pageSize: 20,
      intervalMs: 60000,
    });

    // 1. Due meeting WITHOUT consent MUST NOT be joined!
    const mCancel = await seedScheduledMeeting('can-celm-wxx', managerA.id);
    const tickNoConsent = await worker.runOnce();
    assert.equal(tickNoConsent.started, 0);
    assert.equal(providerCalls.length, 0);

    // Grant durable consent -> replay with same key works -> mismatched key fails 409!
    const consentKey = randomUUID();
    const consent = await captureService.recordConsent(
      managerA,
      mCancel.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      consentKey,
    );
    assert.equal(consent.status, 'GRANTED');
    const consentReplay = await captureService.recordConsent(
      managerA,
      mCancel.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      consentKey,
    );
    assert.deepEqual(consentReplay, consent);
    await assert.rejects(
      captureService.recordConsent(
        managerA,
        mCancel.meetingId,
        { action: 'REVOKE', reason: 'Mismatch' },
        consentKey,
      ),
      { status: 409 },
    );

    // 2. Worker now Auto-Joins mCancel and transitions SCHEDULED -> IN_PROGRESS!
    const tickJoined = await worker.runOnce();
    assert.equal(tickJoined.started, 1);
    const afterJoin = await captureService.getStatus(managerA, mCancel.meetingId);
    assert.equal(afterJoin.lifecycle, 'IN_PROGRESS');
    assert.equal(afterJoin.latestDispatch.state, 'BOUND');

    // Seed a RECEIVING partial transcript before post-start cancellation.
    const botSessionId = afterJoin.latestDispatch.botSessionId;
    await db.query(
      "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'RECEIVING',false,$4)",
      [
        randomUUID(),
        mCancel.meetingId,
        botSessionId,
        createHash('sha256').update('partial').digest('hex'),
      ],
    );

    // 3. MW-043 Post-Start IN_PROGRESS Cancellation:
    // Cancels meeting, bumps schedule_version, marks RECEIVING -> PARTIAL, enqueues durable stop command!
    const cancelReqId = randomUUID();
    await db.query(
      "INSERT INTO cancellation_requests(id,meeting_id,requested_by_id,reason) VALUES($1,$2,$3,'Call ended early')",
      [cancelReqId, mCancel.meetingId, managerA.id],
    );
    const decided = await cancelService.decide(
      deptAdmin,
      cancelReqId,
      { decision: 'APPROVE', reason: 'Stop active bot now' },
      randomUUID(),
      '"0"',
    );
    assert.equal(decided.status, 'APPROVED');

    const transcriptAfterCancel = (
      await db.query('SELECT state, is_partial FROM transcripts WHERE meeting_id=$1', [
        mCancel.meetingId,
      ])
    ).rows[0];
    assert.equal(transcriptAfterCancel.state, 'PARTIAL');
    assert.equal(transcriptAfterCancel.is_partial, true);

    const statusBeforeStopTick = await captureService.getStatus(
      managerA,
      mCancel.meetingId,
    );
    // P1-1: MeetingLifecyclePolicy ADMIN_CANCEL on IN_PROGRESS transitions to ENDED (MW-043)!
    assert.equal(statusBeforeStopTick.lifecycle, 'ENDED');
    assert.equal(
      statusBeforeStopTick.latestDispatch.stopCommand.state,
      'REQUESTED',
    );

    // Worker executes DELETE /bots/google_meet/can-celm-wxx and marks stopCommand STOPPED!
    const tickStopped = await worker.runOnce();
    assert.equal(tickStopped.stopped, 1);
    assert.ok(
      providerCalls.some(
        (c) =>
          c.method === 'DELETE' &&
          c.url.endsWith('/bots/google_meet/can-celm-wxx'),
      ),
    );
    const statusAfterStopTick = await captureService.getStatus(
      managerA,
      mCancel.meetingId,
    );
    assert.equal(statusAfterStopTick.latestDispatch.stopCommand.state, 'STOPPED');

    // Late signed webhook for CANCELLED meeting MUST be REJECTED (never revives meeting)!
    const verifier = new VexaWebhookSignatureVerifier(
      connectionId,
      webhookSecret,
      300,
      65536,
    );
    const attestation = new PostgresVexaCompletionAttestation(
      prisma,
      verifier,
      connectionId,
      42,
      'vexa',
      policy,
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const signWebhook = (payloadObj) => {
      const raw = Buffer.from(JSON.stringify(payloadObj), 'utf8');
      const sig =
        'sha256=' +
        createHmac('sha256', webhookSecret)
          .update(`${nowSec}.`, 'ascii')
          .update(raw)
          .digest('hex');
      return { raw, sig, ts: String(nowSec) };
    };
    const lateWebhook = signWebhook({
      api_version: '2026-03-01',
      event_id: 'evt_' + 'a'.repeat(32),
      event_type: 'meeting.completed',
      created_at: new Date(nowSec * 1000).toISOString(),
      data: {
        meeting: {
          id: 501,
          user_id: 42,
          platform: 'google_meet',
          native_meeting_id: 'can-celm-wxx',
          status: 'completed',
          service_provenance: {
            lifecycle_contract_version: '2026-07-28',
            bot_outcome: 'served',
            transcription_outcome: 'served',
            transcription_provider: 'vexa',
            bot_admitted_at: new Date((nowSec - 60) * 1000).toISOString(),
            bot_departed_at: new Date((nowSec - 10) * 1000).toISOString(),
          },
        },
      },
    });
    assert.equal(
      await attestation.accept(lateWebhook.raw, lateWebhook.sig, lateWebhook.ts),
      'REJECTED',
    );

    // 4. UNKNOWN start timeout -> NO blind retry -> grace window prevents instant false CONFIRMED_ABSENT!
    const mUnknown = await seedScheduledMeeting('unk-reco-nca', managerA.id);
    await captureService.recordConsent(
      managerA,
      mUnknown.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'EXPLICIT_HOST_AND_PARTICIPANT_NOTICE',
      },
      randomUUID(),
    );
    await worker.runOnce();
    const immediatelyAfterUnknown = await captureService.getStatus(
      managerA,
      mUnknown.meetingId,
    );
    assert.equal(immediatelyAfterUnknown.latestDispatch.state, 'UNKNOWN');
    assert.equal(
      immediatelyAfterUnknown.latestDispatch.reconciliation,
      null,
      'P0-4: UNKNOWN dispatch must respect grace window before reconciling',
    );
    // Once grace window elapses (simulated with reconcileGraceSeconds: 0), reconciles safely!
    const agedWorker = new VexaCaptureWorkerDispatcher({
      runner: prisma,
      defaultConnectionId: connectionId,
      connections: [{ connectionId, runtime }],
      pageSize: 20,
      intervalMs: 60000,
      reconcileGraceSeconds: 0,
    });
    await agedWorker.runOnce();
    const afterUnknown = await captureService.getStatus(
      managerA,
      mUnknown.meetingId,
    );
    assert.equal(afterUnknown.latestDispatch.state, 'UNKNOWN');
    assert.equal(
      afterUnknown.latestDispatch.reconciliation.outcome,
      'CONFIRMED_ABSENT',
    );

    // 4b. POST /meetings/:id/capture/stop: transitions IN_PROGRESS -> ENDED, preserves PARTIAL,
    // enforces immutable actor-scoped Idempotency-Key receipt (P0-2), and rejects REVOKE with extra fields (P1-3)!
    await assert.rejects(
      captureService.recordConsent(
        managerA,
        mUnknown.meetingId,
        {
          action: 'REVOKE',
          policyVersion: 'forbidden-on-revoke',
          reason: 'Invalid extra field',
        },
        randomUUID(),
      ),
      { status: 400 },
    );

    const mDirectStop = await seedScheduledMeeting('dir-stop-aaa', managerA.id);
    await captureService.recordConsent(
      managerA,
      mDirectStop.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      randomUUID(),
    );
    await worker.runOnce();
    const directStatus = await captureService.getStatus(
      managerA,
      mDirectStop.meetingId,
    );
    assert.equal(directStatus.lifecycle, 'IN_PROGRESS');
    // P1-3: GRANT blocked with 409 once dispatch exists!
    await assert.rejects(
      captureService.recordConsent(
        managerA,
        mDirectStop.meetingId,
        {
          action: 'GRANT',
          policyVersion: 'mw-consent-2026-v2',
          jurisdiction: 'US',
          disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
        },
        randomUUID(),
      ),
      { status: 409 },
    );
    await db.query(
      "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'RECEIVING',false,$4)",
      [
        randomUUID(),
        mDirectStop.meetingId,
        directStatus.latestDispatch.botSessionId,
        createHash('sha256').update('direct-stop-partial').digest('hex'),
      ],
    );
    const stopKey = randomUUID();
    const stopRes1 = await captureService.requestStop(
      managerA,
      mDirectStop.meetingId,
      { reason: 'Manual admin stop' },
      stopKey,
    );
    assert.equal(stopRes1.state, 'REQUESTED');
    assert.equal(stopRes1.partialTranscriptPreserved, true);
    // Exact replay returns identical saved snapshot even after meeting moved to ENDED!
    const stopReplay = await captureService.requestStop(
      managerA,
      mDirectStop.meetingId,
      { reason: 'Manual admin stop' },
      stopKey,
    );
    assert.deepEqual(stopReplay, stopRes1);
    // Reusing the same Idempotency-Key with different reason/meeting fails 409!
    await assert.rejects(
      captureService.requestStop(
        managerA,
        mDirectStop.meetingId,
        { reason: 'Different reason' },
        stopKey,
      ),
      { status: 409 },
    );
    assert.equal(
      (await captureService.getStatus(managerA, mDirectStop.meetingId))
        .lifecycle,
      'ENDED',
    );
    await worker.runOnce();
    assert.equal(
      (await captureService.getStatus(managerA, mDirectStop.meetingId))
        .latestDispatch.stopCommand.state,
      'STOPPED',
    );

    // 4c. Mid-meeting REVOKE transitions IN_PROGRESS -> ENDED, preserves PARTIAL, enqueues stop (P0-1/P0-2)!
    const mRevokeMid = await seedScheduledMeeting('rev-midm-aaa', managerA.id);
    await captureService.recordConsent(
      managerA,
      mRevokeMid.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      randomUUID(),
    );
    await worker.runOnce();
    const revResult = await captureService.recordConsent(
      managerA,
      mRevokeMid.meetingId,
      { action: 'REVOKE', reason: 'Participant withdrew consent mid-call' },
      randomUUID(),
    );
    assert.equal(revResult.status, 'REVOKED');
    const revStatus = await captureService.getStatus(
      managerA,
      mRevokeMid.meetingId,
    );
    assert.equal(revStatus.lifecycle, 'ENDED');
    assert.equal(revStatus.latestDispatch.stopCommand.state, 'REQUESTED');
    await worker.runOnce();
    assert.equal(
      (await captureService.getStatus(managerA, mRevokeMid.meetingId))
        .latestDispatch.stopCommand.state,
      'STOPPED',
    );

    // 4d. Pre-start REVOKE while DISPATCHING in-flight enqueues stop command immediately (P0-1)!
    const mRaceRevoke = await seedScheduledMeeting('rac-revk-aaa', managerA.id);
    await captureService.recordConsent(
      managerA,
      mRaceRevoke.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'EU-GDPR',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      randomUUID(),
    );
    const inflightBotSessionId = randomUUID();
    await db.query(
      'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
      [inflightBotSessionId, mRaceRevoke.meetingId],
    );
    await db.query(
      "INSERT INTO vexa_capture_dispatches(bot_session_id,meeting_id,schedule_version,connection_id,native_meeting_id,attempt,request_hash,state) VALUES($1,$2,1,$3,'rac-revk-aaa',1,$4,'DISPATCHING')",
      [
        inflightBotSessionId,
        mRaceRevoke.meetingId,
        connectionId,
        createHash('sha256').update('inflight-race').digest('hex'),
      ],
    );
    await captureService.recordConsent(
      managerA,
      mRaceRevoke.meetingId,
      { action: 'REVOKE', reason: 'Revoked while POST /bots in flight' },
      randomUUID(),
    );
    const raceStatus = await captureService.getStatus(
      managerA,
      mRaceRevoke.meetingId,
    );
    assert.equal(raceStatus.latestDispatch.stopCommand.state, 'REQUESTED');

    // Negative auth: outsider gets 404, non-manager dept member gets 403!
    const outsiderUser = await createActor('MEMBER', 'Capture Outsider');
    const plainMember = await createActor('MEMBER', 'Plain Member');
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role) VALUES($1,$2,$3,'MEMBER')",
      [randomUUID(), techDeptId, plainMember.id],
    );
    await db.query(
      "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'VIEWER',false)",
      [mCancel.meetingId, plainMember.id],
    );
    await assert.rejects(
      captureService.getStatus(outsiderUser, mCancel.meetingId),
      { status: 404 },
    );
    assert.equal(
      (await captureService.getStatus(plainMember, mCancel.meetingId))
        .meetingId,
      mCancel.meetingId,
    );
    await assert.rejects(
      captureService.recordConsent(
        plainMember,
        mCancel.meetingId,
        { action: 'REVOKE', reason: 'Not manager' },
        randomUUID(),
      ),
      { status: 403 },
    );

    // 5. REASSIGN cancellation decision transfers meeting_admin_id atomically!
    const mReassign = await seedScheduledMeeting('rea-ssig-naa', managerA.id);
    const reassignReqId = randomUUID();
    await db.query(
      "INSERT INTO cancellation_requests(id,meeting_id,requested_by_id,reason) VALUES($1,$2,$3,'Manager unavailable')",
      [reassignReqId, mReassign.meetingId, managerA.id],
    );
    const reassigned = await cancelService.decide(
      deptAdmin,
      reassignReqId,
      {
        decision: 'REASSIGN',
        newMeetingAdminId: managerB.id,
        reason: 'Handing off to Manager B',
      },
      randomUUID(),
      '"0"',
    );
    assert.equal(reassigned.status, 'REJECTED');
    const movedRow = (
      await db.query(
        'SELECT meeting_admin_id AS "adminId", lifecycle FROM meetings WHERE id=$1',
        [mReassign.meetingId],
      )
    ).rows[0];
    assert.equal(movedRow.adminId, managerB.id);
    assert.equal(movedRow.lifecycle, 'SCHEDULED');
    assert.equal(
      (
        await db.query(
          'SELECT can_read_transcript FROM meeting_access WHERE meeting_id=$1 AND user_id=$2',
          [mReassign.meetingId, managerB.id],
        )
      ).rows[0].can_read_transcript,
      false,
    );

    // 6. Full happy path: consent -> auto-join -> signed completion webhook -> worker marks ENDED -> importer seals COMPLETE transcript!
    const mHappy = await seedScheduledMeeting('cap-done-oka', managerA.id);
    await captureService.recordConsent(
      managerA,
      mHappy.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'US',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      randomUUID(),
    );
    const tickHappyJoin = await worker.runOnce();
    assert.equal(tickHappyJoin.started, 1);
    const happyStatus = await captureService.getStatus(owner, mHappy.meetingId);
    assert.equal(happyStatus.lifecycle, 'IN_PROGRESS');
    const happyProviderId = Number(
      (
        await db.query(
          'SELECT provider_meeting_id::text AS id FROM vexa_capture_dispatches WHERE bot_session_id=$1',
          [happyStatus.latestDispatch.botSessionId],
        )
      ).rows[0].id,
    );
    const okWebhook = signWebhook({
      api_version: '2026-03-01',
      event_id: 'evt_' + 'b'.repeat(32),
      event_type: 'meeting.completed',
      created_at: new Date(nowSec * 1000).toISOString(),
      data: {
        meeting: {
          id: happyProviderId,
          user_id: 42,
          platform: 'google_meet',
          native_meeting_id: 'cap-done-oka',
          status: 'completed',
          service_provenance: {
            lifecycle_contract_version: '2026-07-28',
            bot_outcome: 'served',
            transcription_outcome: 'served',
            transcription_provider: 'vexa',
            bot_admitted_at: new Date((nowSec - 60) * 1000).toISOString(),
            bot_departed_at: new Date((nowSec - 10) * 1000).toISOString(),
          },
        },
      },
    });
    assert.equal(
      await attestation.accept(okWebhook.raw, okWebhook.sig, okWebhook.ts),
      'RECORDED',
    );
    const tickHappyEnd = await worker.runOnce();
    assert.equal(tickHappyEnd.observedEnded, 1);
    happyProviderStatus = 'completed';

    const importer = new VexaCompletedCaptureImporter(
      prisma,
      runtime,
      envelope,
      connectionId,
      policy,
      commitmentKey,
      100,
      32768,
    );
    const imported = await importer.importCompleted({
      meetingId: mHappy.meetingId,
      botSessionId: happyStatus.latestDispatch.botSessionId,
      attempt: 1,
      nativeMeetingId: 'cap-done-oka',
      providerMeetingId: happyProviderId,
    });
    assert.equal(imported.kind, 'IMPORTED');
    assert.equal(imported.segmentCount, 1);

    // Review #6 P1-3: SCHEDULED + BOUND (awaiting_admission) meeting whose bot fails
    // transitions to ENDED and bumps schedule_version (fencing late callbacks).
    const mPreAdmitFail = await seedScheduledMeeting('sch-fail-aaa', managerA.id);
    await captureService.recordConsent(
      managerA,
      mPreAdmitFail.meetingId,
      {
        action: 'GRANT',
        policyVersion: 'mw-consent-2026-v1',
        jurisdiction: 'US',
        disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
      },
      randomUUID(),
    );
    await worker.runOnce(); // dispatches -> BOUND with awaiting_admission -> stays SCHEDULED
    const beforeFail = await captureService.getStatus(
      managerA,
      mPreAdmitFail.meetingId,
    );
    assert.equal(beforeFail.lifecycle, 'SCHEDULED');
    assert.equal(beforeFail.scheduleVersion, 1);
    preAdmitFailReady = true;
    const tickFailed = await worker.runOnce(); // observes 'failed' -> ENDED + version bump
    assert.equal(tickFailed.observedEnded, 1);
    const afterFail = await captureService.getStatus(
      managerA,
      mPreAdmitFail.meetingId,
    );
    assert.equal(afterFail.lifecycle, 'ENDED');
    assert.equal(afterFail.scheduleVersion, 2);

    // Review #6 P1-2 & Review #7 P1-7: REVOKE and requestStop MUST remain allowed even if
    // department is DISABLED — including for Department ADMIN without a meeting_access row!
    const mDisabledStop = await seedScheduledMeeting('dis-stop-aaa', managerA.id);
    const mDisabledRevoke = await seedScheduledMeeting('dis-revk-aaa', managerA.id);
    const mDisabledAdminStop = await seedScheduledMeeting('dis-adst-aaa', managerA.id);
    const mDisabledAdminRevoke = await seedScheduledMeeting('dis-adrv-aaa', managerA.id);
    const mDisabledGrant = await seedScheduledMeeting('dis-grnt-aaa', managerA.id);
    for (const m of [
      mDisabledStop,
      mDisabledRevoke,
      mDisabledAdminStop,
      mDisabledAdminRevoke,
    ]) {
      await captureService.recordConsent(
        managerA,
        m.meetingId,
        {
          action: 'GRANT',
          policyVersion: 'mw-consent-2026-v1',
          jurisdiction: 'EU-GDPR',
          disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
        },
        randomUUID(),
      );
    }
    await worker.runOnce();
    await db.query("UPDATE departments SET status = 'DISABLED' WHERE id = $1", [
      techDeptId,
    ]);
    await assert.rejects(
      captureService.recordConsent(
        managerA,
        mDisabledGrant.meetingId,
        {
          action: 'GRANT',
          policyVersion: 'mw-consent-2026-v1',
          jurisdiction: 'EU-GDPR',
          disclosureMode: 'INVITE_AND_IN_MEETING_NOTICE',
        },
        randomUUID(),
      ),
      { status: 409 },
    );
    const disabledStop = await captureService.requestStop(
      managerA,
      mDisabledStop.meetingId,
      { reason: 'Stop active bot despite disabled dept' },
      randomUUID(),
    );
    assert.equal(disabledStop.state, 'REQUESTED');
    const disabledRevoke = await captureService.recordConsent(
      managerA,
      mDisabledRevoke.meetingId,
      { action: 'REVOKE', reason: 'Revoke consent despite disabled dept' },
      randomUUID(),
    );
    assert.equal(disabledRevoke.status, 'REVOKED');
    // P1-7: deptAdmin has NO meeting_access row on mDisabledAdminStop / mDisabledAdminRevoke!
    const adminDisabledStop = await captureService.requestStop(
      deptAdmin,
      mDisabledAdminStop.meetingId,
      { reason: 'Dept admin stop on disabled dept without meeting_access' },
      randomUUID(),
    );
    assert.equal(adminDisabledStop.state, 'REQUESTED');
    const adminDisabledRevoke = await captureService.recordConsent(
      deptAdmin,
      mDisabledAdminRevoke.meetingId,
      {
        action: 'REVOKE',
        reason: 'Dept admin revoke on disabled dept without meeting_access',
      },
      randomUUID(),
    );
    assert.equal(adminDisabledRevoke.status, 'REVOKED');
    await db.query("UPDATE departments SET status = 'ACTIVE' WHERE id = $1", [
      techDeptId,
    ]);

    // Immutability triggers on consents, consent events, stop commands, stop receipts, reconciliations.
    await assert.rejects(
      db.query('DELETE FROM meeting_capture_consents'),
      /cannot be deleted/,
    );
    await assert.rejects(
      db.query('DELETE FROM meeting_capture_consent_events'),
      /immutable/,
    );
    await assert.rejects(
      db.query('DELETE FROM vexa_capture_stop_commands'),
      /cannot be deleted/,
    );
    await assert.rejects(
      db.query('DELETE FROM vexa_capture_stop_receipts'),
      /immutable/,
    );
    await assert.rejects(
      db.query('DELETE FROM vexa_capture_reconciliations'),
      /immutable/,
    );
  } finally {
    await db.close();
  }
});
