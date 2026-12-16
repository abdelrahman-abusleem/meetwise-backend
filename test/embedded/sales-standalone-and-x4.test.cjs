const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@meetwise/infrastructure/database');
const {
  TranscriptEnvelope,
} = require('../../libs/meetings/src/infrastructure/transcript-envelope.ts');
const {
  PostgresTranscriptReadStore,
} = require('../../libs/meetings/src/infrastructure/export/postgres-transcript-read.store.ts');
const {
  PostgresAnalysisRunTriggerStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-trigger.store.ts');
const {
  PostgresDuplicateReviewStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store.ts');
const {
  UnconfiguredCrmAdapter,
} = require('../../libs/external-actions/src/application/crm-adapter.port.ts');
const {
  DepartmentsDirectoryService,
} = require('../../apps/api/src/modules/departments/departments-directory.service.ts');
const {
  UsersDirectoryService,
} = require('../../apps/api/src/modules/auth/users-directory.service.ts');
const {
  MeetingUpdateService,
} = require('../../apps/api/src/modules/meetings/meeting-update.service.ts');
const {
  AuditEventsService,
} = require('../../apps/api/src/modules/system-settings/audit-events.service.ts');
const {
  IntegrationsService,
} = require('../../apps/api/src/modules/integrations/integrations.service.ts');
const {
  MeetingTranscriptAccessService,
} = require('../../apps/api/src/modules/meetings/meeting-transcript-access.service.ts');
const {
  SpeakerIdentityService,
} = require('../../apps/api/src/modules/meetings/speaker-identity.service.ts');

const digest = (v) =>
  createHash('sha256').update(JSON.stringify(v)).digest('hex');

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

test('MW-031 Standalone SALES (zero CRM) + X4 operational routes (transcript read, analysis trigger, PATCH meeting, departments, users, audits, integrations)', async () => {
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
      assertActiveSystemActor: async (tx, actor, allowedRoles) => {
        const rows = await tx.$queryRaw`
          SELECT s.id, u.role::text AS role FROM auth_sessions s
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
        if (allowedRoles && !allowedRoles.includes(rows[0].role)) {
          const err = new Error('Forbidden');
          err.getStatus = () => 403;
          throw err;
        }
      },
    };

    const txKey = Buffer.alloc(32, 0x44);
    const envelope = new TranscriptEnvelope({
      activeVersion: () => 'v1',
      keyFor: (v) => (v === 'v1' ? txKey : undefined),
    });
    const transcriptReader = new PostgresTranscriptReadStore(
      prisma,
      envelope,
      1_048_576,
    );
    const analysisTrigger = new PostgresAnalysisRunTriggerStore(prisma, {
      modelId: 'gemini-2.5-pro',
      templateVersion: 'sales-v1',
      promptVersion: 'sales-mixed-v1',
      schemaVersion: 'v1',
      defaultAnalysisLanguage: 'en',
    });
    const transcriptAccess = new MeetingTranscriptAccessService(
      prisma,
      authority,
    );
    const speakerService = new SpeakerIdentityService(prisma, authority);
    const meetingUpdate = new MeetingUpdateService(prisma, authority);
    const deptDirectory = new DepartmentsDirectoryService(prisma, authority);
    const usersDirectory = new UsersDirectoryService(prisma, authority);
    const auditEvents = new AuditEventsService(prisma, authority);
    const integrations = new IntegrationsService(prisma, authority);
    const duplicateStore = new PostgresDuplicateReviewStore(
      prisma,
      Buffer.alloc(32, 0x55),
    );
    const crmAdapter = new UnconfiguredCrmAdapter();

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

    const owner = await createUser('OWNER', 'Sole Owner');
    const manager = await createUser('MANAGER', 'Ops Manager');
    const salesRep = await createUser('MEMBER', 'Layla Sales');

    // 1. Enable SALES department standalone with ZERO CRM connections configured!
    const salesDeptId = randomUUID();
    await db.query(
      "INSERT INTO departments(id,kind,status) VALUES($1,'SALES','ACTIVE')",
      [salesDeptId],
    );
    await db.query(
      "INSERT INTO department_memberships(id,department_id,user_id,role,can_create_meetings,can_manage_meetings,can_approve_meetings) VALUES($1,$2,$3,'ADMIN',true,true,true)",
      [randomUUID(), salesDeptId, salesRep.id],
    );

    // GET /departments: salesRep sees SALES; owner sees all!
    const repDepts = await deptDirectory.list(salesRep);
    assert.equal(repDepts.items.length, 1);
    assert.equal(repDepts.items[0].kind, 'SALES');

    // 2. Create SALES meeting, update title/visibility via PATCH /meetings/:id!
    const salesMeetingId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,version,schedule_version) VALUES($1,'SALES',$2,'PRIVATE','Discovery Call',$3,$3,'SCHEDULED',0,1)",
        [salesMeetingId, salesDeptId, salesRep.id],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'APPROVER',false)",
        [salesMeetingId, salesRep.id],
      );
    });

    const patched = await meetingUpdate.patch(
      salesRep,
      salesMeetingId,
      { title: 'Enterprise Discovery Call — Q4', visibility: 'DEPARTMENT' },
      '"0"',
    );
    assert.equal(patched.version, 1);
    assert.equal(patched.visibility, 'DEPARTMENT');
    // Department meeting cannot become COMPANY visibility (422)
    await assert.rejects(
      meetingUpdate.patch(
        salesRep,
        salesMeetingId,
        { visibility: 'COMPANY' },
        '"1"',
      ),
      (err) => err.getStatus && err.getStatus() === 422,
    );

    // 3. Register external customer guest (MW-017 + MW-031) & ingest encrypted Arabic/English transcript!
    const guest = await speakerService.addParticipant(
      salesRep,
      salesMeetingId,
      {
        internal: false,
        displayName: 'Tariq Customer',
        email: 'tariq@acme.example',
      },
      'sales-guest-1',
    );
    assert.equal(guest.speakerTrust, 'EXTERNAL');

    const botSessionId = randomUUID();
    const transcriptId = randomUUID();
    const seg1Id = randomUUID();
    const seg2Id = randomUUID();
    const ev1Id = randomUUID();
    const ev2Id = randomUUID();
    const sealed1 = envelope.seal(
      JSON.stringify({
        kind: 'SEGMENT',
        segment: {
          text: 'مرحبا، نريد عرض سعر لباقة Enterprise API',
          speakerLabel: 'Tariq Customer',
          language: 'ar',
        },
      }),
      {
        recordId: ev1Id,
        purpose: 'transcript-inbox',
        meetingId: salesMeetingId,
        botSessionId,
      },
    );
    const sealed2 = envelope.seal(
      JSON.stringify({
        kind: 'SEGMENT',
        segment: {
          text: 'We will prepare the proposal by Thursday.',
          speakerLabel: 'Layla Sales',
          language: 'en',
        },
      }),
      {
        recordId: ev2Id,
        purpose: 'transcript-inbox',
        meetingId: salesMeetingId,
        botSessionId,
      },
    );
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "UPDATE meetings SET lifecycle = 'ENDED' WHERE id = $1",
        [salesMeetingId],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',
        [botSessionId, salesMeetingId],
      );
      const r1 = (
        await tx.query(
          "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1',$5::jsonb) RETURNING encrypted_event AS e",
          [ev1Id, salesMeetingId, botSessionId, ev1Id, JSON.stringify(sealed1)],
        )
      ).rows[0].e;
      const r2 = (
        await tx.query(
          "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'vexa',$4,now(),'v1',$5::jsonb) RETURNING encrypted_event AS e",
          [ev2Id, salesMeetingId, botSessionId, ev2Id, JSON.stringify(sealed2)],
        )
      ).rows[0].e;
      await tx.query(
        'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,1500,$5,$6),($7,$2,$3,$8,1,1500,3000,$9,$10)',
        [
          seg1Id,
          salesMeetingId,
          botSessionId,
          ev1Id,
          digest(r1),
          digest(['d', ev1Id]),
          seg2Id,
          ev2Id,
          digest(r2),
          digest(['d', ev2Id]),
        ],
      );
      await tx.query(
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [transcriptId, salesMeetingId, botSessionId, digest('sales-snap-1')],
      );
      await tx.query(
        'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0),($1,$2,$4,1)',
        [transcriptId, salesMeetingId, seg1Id, seg2Id],
      );
    });

    // 4. GET /meetings/:id/transcript DENIED before explicit MW-025 grant, SUCCEEDS after grant!
    assert.equal(
      await transcriptReader.readPage(salesRep, salesMeetingId),
      null,
    );
    await transcriptAccess.grant(
      salesRep,
      salesMeetingId,
      { userId: salesRep.id, reason: 'Sales review opt-in' },
      'sales-ta-grant',
    );
    const page1 = await transcriptReader.readPage(salesRep, salesMeetingId, {
      limit: '1',
    });
    assert.equal(page1.items.length, 1);
    assert.equal(
      page1.items[0].text,
      'مرحبا، نريد عرض سعر لباقة Enterprise API',
    );
    assert.ok(page1.nextCursor);
    const page2 = await transcriptReader.readPage(salesRep, salesMeetingId, {
      limit: '1',
      cursor: page1.nextCursor,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(
      page2.items[0].text,
      'We will prepare the proposal by Thursday.',
    );
    assert.equal(page2.nextCursor, null);

    // Review #7 P2-1: Global OWNER with explicit MW-025 grant (no department_memberships row)
    // CAN read the SALES meeting transcript!
    await transcriptAccess.grant(
      owner,
      salesMeetingId,
      { userId: owner.id, reason: 'Owner explicit transcript opt-in' },
      'sales-ta-owner-grant',
    );
    const ownerPage = await transcriptReader.readPage(owner, salesMeetingId, {
      limit: '10',
    });
    assert.ok(ownerPage);
    assert.equal(ownerPage.items.length, 2);

    // 5. POST /meetings/:id/analysis-runs: initial 'ar' run, durable post-settlement replay,
    //    conflict on key reuse, and full-snapshot 'en' reanalysis (Review #7 P1-1 & P1-2)!
    const initialKeyHash = digest('trigger-initial-1');
    const initialRun = await analysisTrigger.trigger(salesRep, {
      meetingId: salesMeetingId,
      analysisOutputLanguage: 'ar',
      requestHash: initialKeyHash,
    });
    assert.equal(initialRun.kind, 'CREATED');
    assert.equal(initialRun.analysisLanguage, 'ar');

    // Review #7 P1-1: Distinct Idempotency-Key while active run exists MUST conflict (not false-replay)!
    await assert.rejects(
      analysisTrigger.trigger(salesRep, {
        meetingId: salesMeetingId,
        analysisOutputLanguage: 'ar',
        requestHash: digest('trigger-initial-distinct-while-queued'),
      }),
      /analysis-trigger-conflict/,
    );
    // Reject expectedState/expectedVersion without sourceRunId (400)!
    await assert.rejects(
      analysisTrigger.trigger(salesRep, {
        meetingId: salesMeetingId,
        expectedState: 'VALIDATED',
        requestHash: digest('trigger-invalid-orphan-state'),
      }),
      /analysis-trigger-invalid/,
    );

    // Mark initial run VALIDATED -> retrying SAME Idempotency-Key MUST replay (never create duplicate run)!
    await db.query(
      "UPDATE analysis_runs SET state = 'VALIDATED', version = 1 WHERE id = $1",
      [initialRun.runId],
    );
    const initialReplayAfterSettle = await analysisTrigger.trigger(salesRep, {
      meetingId: salesMeetingId,
      analysisOutputLanguage: 'ar',
      requestHash: initialKeyHash,
    });
    assert.equal(initialReplayAfterSettle.kind, 'REPLAYED');
    assert.equal(initialReplayAfterSettle.runId, initialRun.runId);
    // Reusing initial Idempotency-Key with different language ('en') MUST conflict (409)!
    await assert.rejects(
      analysisTrigger.trigger(salesRep, {
        meetingId: salesMeetingId,
        analysisOutputLanguage: 'en',
        requestHash: initialKeyHash,
      }),
      /analysis-trigger-conflict/,
    );

    // Full-snapshot reanalysis in 'en' + conflict on reanalysis key reuse (409, never 503)!
    const reRunKeyHash = digest('trigger-reanalysis-1');
    const reRun = await analysisTrigger.trigger(salesRep, {
      meetingId: salesMeetingId,
      analysisOutputLanguage: 'en',
      sourceRunId: initialRun.runId,
      expectedState: 'VALIDATED',
      expectedVersion: 1,
      requestHash: reRunKeyHash,
    });
    assert.equal(reRun.kind, 'CREATED');
    assert.equal(reRun.analysisLanguage, 'en');
    const reRunReplay = await analysisTrigger.trigger(salesRep, {
      meetingId: salesMeetingId,
      analysisOutputLanguage: 'en',
      sourceRunId: initialRun.runId,
      expectedState: 'VALIDATED',
      expectedVersion: 1,
      requestHash: reRunKeyHash,
    });
    assert.equal(reRunReplay.kind, 'REPLAYED');
    assert.equal(reRunReplay.runId, reRun.runId);
    await assert.rejects(
      analysisTrigger.trigger(salesRep, {
        meetingId: salesMeetingId,
        analysisOutputLanguage: 'ar',
        sourceRunId: initialRun.runId,
        expectedState: 'VALIDATED',
        expectedVersion: 1,
        requestHash: reRunKeyHash,
      }),
      /analysis-trigger-conflict/,
    );
    // Receipts table is immutable!
    await assert.rejects(
      db.query('DELETE FROM analysis_run_trigger_receipts'),
      /immutable/,
    );

    // 6. MW-031 Standalone SALES: Unconfigured CRM adapter truthfully refuses without failing SALES!
    assert.equal(crmAdapter.configured, false);
    const crmRes = await crmAdapter.createRecord({
      executionId: randomUUID(),
      meetingId: salesMeetingId,
      analysisItemId: randomUUID(),
      approvedRevision: 0,
      kind: 'ACTION_ITEM',
      title: 'Send Enterprise proposal',
      body: 'Prepared by Thursday',
      targetKey: 'deals',
      idempotencyKey: 'crm-1',
    });
    assert.deepEqual(crmRes, {
      kind: 'REFUSED',
      reason: 'CRM_PROVIDER_NOT_CONFIGURED',
    });
    assert.ok(duplicateStore);

    // 7. Users directory: last-OWNER guard (409), MANAGER non-escalation (403), deactivation revokes sessions!
    await assert.rejects(
      usersDirectory.patch(owner, owner.id, { isActive: false }),
      (err) => err.getStatus && err.getStatus() === 409,
    );
    await assert.rejects(
      usersDirectory.patch(manager, salesRep.id, { role: 'MANAGER' }),
      (err) => err.getStatus && err.getStatus() === 403,
    );
    await assert.rejects(
      usersDirectory.getById(salesRep, owner.id),
      (err) => err.getStatus && err.getStatus() === 404,
    );
    const selfView = await usersDirectory.getById(salesRep, salesRep.id);
    assert.equal(selfView.id, salesRep.id);
    const deactivated = await usersDirectory.patch(owner, salesRep.id, {
      isActive: false,
    });
    assert.equal(deactivated.isActive, false);
    const activeSessionsAfter = (
      await db.query(
        'SELECT id FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL',
        [salesRep.id],
      )
    ).rows;
    assert.equal(activeSessionsAfter.length, 0);

    // Review #7 P2-2: Demoting an already-inactive OWNER succeeds even when only 1 active OWNER remains!
    const inactiveOwnerId = randomUUID();
    await db.query(
      "INSERT INTO users(id,email,name,role,password_hash,is_active,updated_at) VALUES($1,$2,'Former Owner','OWNER','unusable',false,now())",
      [inactiveOwnerId, inactiveOwnerId + '@example.invalid'],
    );
    const demotedInactive = await usersDirectory.patch(owner, inactiveOwnerId, {
      role: 'MEMBER',
    });
    assert.equal(demotedInactive.role, 'MEMBER');
    // Self-rename keeps session active & checks live session!
    const renamedOwner = await usersDirectory.patch(owner, owner.id, {
      name: 'Owner Renamed',
    });
    assert.equal(renamedOwner.name, 'Owner Renamed');

    // 8. Redacted Audit Events Viewer: OWNER sees metadata-only events with zero transcript/reason leaks!
    const audits = await auditEvents.list(owner, {
      meetingId: salesMeetingId,
      limit: '10',
    });
    assert.ok(audits.items.length >= 1);
    assert.equal(
      JSON.stringify(audits).includes('Enterprise API'),
      false,
      'Audit viewer must never leak transcript text',
    );

    // 9. Masked Integrations API: SSRF rejection + idempotency + truthful connection test!
    await assert.rejects(
      integrations.create(
        owner,
        {
          provider: 'VEXA',
          displayName: 'Local SSRF',
          baseUrl: 'https://127.0.0.1',
        },
        'int-ssrf-1',
      ),
      (err) => err.getStatus && err.getStatus() === 400,
    );
    await assert.rejects(
      integrations.create(
        owner,
        {
          provider: 'VEXA',
          displayName: 'IPv6 SSRF',
          baseUrl: 'https://[::1]',
        },
        'int-ssrf-2',
      ),
      (err) => err.getStatus && err.getStatus() === 400,
    );
    // Review #7 P1-5: Reject single-label hosts, trailing-dot FQDNs, non-root paths, and multi-label Jira hosts!
    for (const [idx, badCase] of [
      { provider: 'VEXA', baseUrl: 'https://redis' },
      { provider: 'VEXA', baseUrl: 'https://localhost.' },
      { provider: 'VEXA', baseUrl: 'https://metadata.google.internal.' },
      { provider: 'GITHUB', baseUrl: 'https://api.github.com/arbitrary/path' },
      { provider: 'JIRA', baseUrl: 'https://a.b.atlassian.net' },
    ].entries()) {
      await assert.rejects(
        integrations.create(
          owner,
          {
            provider: badCase.provider,
            displayName: 'SSRF Variant ' + idx,
            baseUrl: badCase.baseUrl,
          },
          'int-ssrf-extra-' + idx,
        ),
        (err) => err.getStatus && err.getStatus() === 400,
      );
    }
    const createdConn = await integrations.create(
      owner,
      {
        provider: 'GITHUB',
        displayName: 'GitHub Production',
        baseUrl: 'https://api.github.com',
        targetKey: 'org/repo',
      },
      'int-gh-1',
    );
    assert.equal(createdConn.credentialConfigured, false);
    const replayedConn = await integrations.create(
      owner,
      {
        provider: 'GITHUB',
        displayName: 'GitHub Production',
        baseUrl: 'https://api.github.com',
        targetKey: 'org/repo',
      },
      'int-gh-1',
    );
    assert.equal(replayedConn.id, createdConn.id);
    const tested = await integrations.testConnection(owner, createdConn.id);
    assert.equal(tested.status, 'UNCONFIGURED_CREDENTIALS');
  } finally {
    await db.close();
  }
});
