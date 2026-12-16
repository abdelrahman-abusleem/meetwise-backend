// Exercises actual PostgreSQL SQL using the lockfile's optional PGlite engine.
// This is not the Docker/Redis E2E suite or a multi-connection locking test.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const {
  PostgresAnalysisRunLeaseStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store.ts');
const {
  PostgresAnalysisSuccessSettlementStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-success-settlement.store.ts');

const root = path.resolve(__dirname, '../../prisma/migrations');
const migration = '20261129000000_analysis_finished_outbox';
const sql = (name) =>
  readFileSync(path.join(root, name, 'migration.sql'), 'utf8');
const versions = readdirSync(root)
  .filter((name) => /^\d/.test(name))
  .sort();
const hash = '1'.repeat(64),
  fingerprint = '2'.repeat(64);
async function legacyDatabase() {
  const db = new PGlite();
  try {
    for (const name of versions) {
      if (name === migration) break;
      await db.exec(sql(name));
    }
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
function client(db) {
  const statement = (parts) =>
    parts.reduce((text, part, i) => text + (i ? '$' + i : '') + part, '');
  return {
    async $queryRaw(parts, ...values) {
      return (await db.query(statement(parts), values)).rows;
    },
    async $executeRaw(parts, ...values) {
      return (await db.query(statement(parts), values)).affectedRows;
    },
  };
}
function runner(db) {
  return {
    ...client(db),
    $transaction: (work) => db.transaction((tx) => work(client(tx))),
  };
}
async function seed(db) {
  const userId = randomUUID(),
    meetingId = randomUUID(),
    botId = randomUUID(),
    transcriptId = randomUUID(),
    segmentId = randomUUID(),
    eventId = randomUUID(),
    runId = randomUUID(),
    attemptId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.exec('SET CONSTRAINTS ALL DEFERRED');
    await tx.query(
      "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic owner','OWNER','unusable',clock_timestamp())",
      [userId, userId + '@example.invalid'],
    );
    await tx.query(
      "INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'GENERAL','COMPANY','Synthetic meeting',$2,$2)",
      [meetingId, userId],
    );
    await tx.query(
      "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'MEETING_ADMIN')",
      [meetingId, userId],
    );
    await tx.query(
      'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,0)',
      [botId, meetingId],
    );
    await tx.query(
      "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'synthetic',$1::uuid::text,clock_timestamp(),'test','{}')",
      [eventId, meetingId, botId],
    );
    await tx.query(
      'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,10,$5,$5)',
      [segmentId, meetingId, botId, eventId, hash],
    );
    await tx.query(
      "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
      [transcriptId, meetingId, botId, hash],
    );
    await tx.query(
      'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',
      [transcriptId, meetingId, segmentId],
    );
    await tx.query(
      "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language) VALUES($1,$2,$3,1,$4,$5,'test-template','test-prompt','test-schema','synthetic-no-provider','en')",
      [runId, meetingId, transcriptId, hash, fingerprint],
    );
  });
  return { runId, meetingId, transcriptId, segmentId, attemptId };
}
async function claim(db, f) {
  const lease = new PostgresAnalysisRunLeaseStore({
    runner: runner(db),
    leaseSeconds: 60,
  });
  assert.equal(
    (
      await lease.claimQueuedRun({
        runId: f.runId,
        attemptId: f.attemptId,
        expectedVersion: 0,
      })
    ).claimed,
    true,
  );
  assert.equal(
    (
      await lease.persistRepairCall({
        runId: f.runId,
        attemptId: f.attemptId,
        expectedVersion: 1,
        expectedRepairCount: 0,
        repairCountAfter: 1,
      })
    ).persisted,
    true,
  );
  return {
    runId: f.runId,
    attemptId: f.attemptId,
    expectedVersion: 2,
    outcome: 'VALIDATED',
  };
}
function protectedOutput(identity, f, outcome = 'VALIDATED') {
  assert.equal(identity.transcriptRevision, 1);
  assert.equal(identity.snapshotHash, hash);
  assert.equal(identity.inputFingerprint, fingerprint);
  return {
    ...identity,
    outcome,
    schemaValidated: true,
    repairPhaseConcluded: true,
    items: [
      {
        kind: 'DECISION',
        titleRef: randomUUID(),
        bodyRef: randomUUID(),
        schemaValidated: true,
        evidence: [
          { segmentId: f.segmentId, quoteRef: randomUUID(), verified: true },
        ],
      },
    ],
  };
}
function settlement(db, f, change = (output) => output, outcome = 'VALIDATED') {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    store: new PostgresAnalysisSuccessSettlementStore(runner(db), {
      async resolve(read, identity) {
        calls++;
        assert.equal(read.$executeRaw, undefined);
        return change(protectedOutput(identity, f, outcome));
      },
    }),
  };
}
async function rows(db, query, values = []) {
  return (await db.query(query, values)).rows;
}
async function assertUnsettled(db, f) {
  assert.deepEqual(
    await rows(
      db,
      'SELECT state,version,repair_count FROM analysis_runs WHERE id=$1',
      [f.runId],
    ),
    [{ state: 'RUNNING', version: 2, repair_count: 1 }],
  );
  assert.deepEqual(
    await rows(
      db,
      'SELECT command FROM analysis_run_audit WHERE run_id=$1 ORDER BY version_after',
      [f.runId],
    ),
    [{ command: 'CLAIM_RUN' }, { command: 'RECORD_REPAIR' }],
  );
  assert.deepEqual(
    await rows(db, 'SELECT id FROM analysis_items WHERE run_id=$1', [f.runId]),
    [],
  );
}
async function event(db, type, aggregateType, id, version, payload) {
  await db.query(
    'INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES($1,$2,$3,$4,$5,$6::jsonb)',
    [randomUUID(), type, aggregateType, id, version, JSON.stringify(payload)],
  );
}

test('fresh embedded database accepts every ordered migration', async () => {
  const db = new PGlite();
  try {
    assert(versions.includes(migration));
    for (const name of versions) await db.exec(sql(name));
    assert.deepEqual(
      await rows(
        db,
        "SELECT to_regclass('outbox_analysis_finished_once_idx')::text AS name",
      ),
      [{ name: 'outbox_analysis_finished_once_idx' }],
    );
    assert.deepEqual(await rows(db, 'SELECT id FROM outbox_events'), []);
  } finally {
    await db.close();
  }
});

test('actual PostgreSQL migration and settlement constraints', async (t) => {
  const db = await legacyDatabase();
  try {
    const meetingId = randomUUID(),
      requestId = randomUUID(),
      transcriptId = randomUUID();
    const prior = [
      ['meeting.created.v1', 0, { meetingId }],
      ['cancellation.requested.v1', 1, { meetingId, requestId }],
      ['cancellation.decided.v1', 1, { meetingId, requestId }],
      ['meeting.cancelled.v1', 2, { meetingId, scheduleVersion: 1 }],
      [
        'transcript.revision_ready.v1',
        3,
        { meetingId, transcriptId, revision: 3 },
      ],
    ];
    await t.test(
      'old catalogue rejects the new type; existing rows survive additive upgrade',
      async () => {
        const runId = randomUUID();
        await assert.rejects(
          event(db, 'analysis.finished.v1', 'AnalysisRun', runId, 2, {
            meetingId,
            analysisRunId: runId,
          }),
          { code: '23514' },
        );
        for (const [type, version, payload] of prior)
          await event(db, type, 'Meeting', meetingId, version, payload);
        const before = await rows(
          db,
          'SELECT * FROM outbox_events ORDER BY id',
        );
        const preexisting = await seed(db);
        const beforeRun = await rows(
          db,
          'SELECT * FROM analysis_runs WHERE id=$1',
          [preexisting.runId],
        );
        await db.exec(sql(migration));
        assert.deepEqual(
          await rows(db, 'SELECT * FROM analysis_runs WHERE id=$1', [
            preexisting.runId,
          ]),
          beforeRun,
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM outbox_events ORDER BY id'),
          before,
        );
        for (const [type, version, payload] of prior) {
          await assert.rejects(
            event(db, type, 'Meeting', meetingId, version, {
              ...payload,
              content: 'synthetic',
            }),
            { code: '23514' },
          );
          await assert.rejects(
            event(db, type, 'AnalysisRun', meetingId, version, payload),
            { code: '23514' },
          );
        }
        for (const payload of [
          { meetingId },
          { meetingId: null, analysisRunId: runId },
          { meetingId, analysisRunId: randomUUID() },
          { meetingId, analysisRunId: runId, content: 'synthetic' },
        ])
          await assert.rejects(
            event(db, 'analysis.finished.v1', 'AnalysisRun', runId, 2, payload),
            { code: '23514' },
          );
        await assert.rejects(
          event(db, 'analysis.finished.v1', 'Meeting', runId, 2, {
            meetingId,
            analysisRunId: runId,
          }),
          { code: '23514' },
        );
        await assert.rejects(
          event(db, 'analysis.requested.v1', 'AnalysisRun', runId, 2, {
            meetingId,
            analysisRunId: runId,
          }),
          { code: '23514' },
        );
      },
    );
    let accepted;
    await t.test(
      'claim, repair, persist pending item/evidence and ID-only event; reject replay',
      async () => {
        const f = await seed(db),
          request = await claim(db, f),
          s = settlement(db, f);
        assert.deepEqual(await s.store.settleRun(request), {
          settled: true,
          refusal: null,
          run: { id: f.runId, status: 'VALIDATED', repairCount: 1 },
        });
        assert.equal(s.calls, 1);
        assert.equal((await s.store.settleRun(request)).settled, false);
        assert.equal(s.calls, 1);
        assert.deepEqual(
          await rows(
            db,
            'SELECT state,version,attempt_id,leased_until FROM analysis_runs WHERE id=$1',
            [f.runId],
          ),
          [
            {
              state: 'VALIDATED',
              version: 3,
              attempt_id: null,
              leased_until: null,
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT status,schema_fields_validated FROM analysis_items WHERE run_id=$1',
            [f.runId],
          ),
          [{ status: 'PENDING', schema_fields_validated: true }],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT e.verification_status FROM item_evidence e JOIN analysis_items i ON i.id=e.item_id WHERE i.run_id=$1',
            [f.runId],
          ),
          [{ verification_status: 'VERIFIED' }],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT payload,aggregate_version FROM outbox_events WHERE aggregate_id=$1',
            [f.runId],
          ),
          [
            {
              payload: { analysisRunId: f.runId, meetingId: f.meetingId },
              aggregate_version: 3,
            },
          ],
        );
        accepted = f;
      },
    );
    await t.test(
      'NEEDS_REVIEW preserves unverified evidence without auto-approval',
      async () => {
        const f = await seed(db),
          request = { ...(await claim(db, f)), outcome: 'NEEDS_REVIEW' };
        const s = settlement(
          db,
          f,
          (o) => {
            o.schemaValidated = false;
            o.items[0].schemaValidated = false;
            o.items[0].evidence[0].verified = false;
            return o;
          },
          request.outcome,
        );
        assert.equal((await s.store.settleRun(request)).settled, true);
        assert.deepEqual(
          await rows(
            db,
            'SELECT i.status,i.schema_fields_validated,e.verification_status FROM analysis_items i JOIN item_evidence e ON e.item_id=i.id WHERE i.run_id=$1',
            [f.runId],
          ),
          [
            {
              status: 'PENDING',
              schema_fields_validated: false,
              verification_status: 'UNVERIFIED',
            },
          ],
        );
      },
    );
    await t.test(
      'stale attempt/version, expiry and missing run never call resolver',
      async () => {
        const f = await seed(db),
          request = await claim(db, f),
          s = settlement(db, f);
        for (const bad of [
          { ...request, attemptId: randomUUID() },
          { ...request, expectedVersion: 1 },
          { ...request, runId: randomUUID() },
        ])
          assert.equal((await s.store.settleRun(bad)).settled, false);
        await db.query(
          "UPDATE analysis_runs SET leased_until=clock_timestamp()-INTERVAL '1 second' WHERE id=$1",
          [f.runId],
        );
        assert.equal((await s.store.settleRun(request)).settled, false);
        assert.equal(s.calls, 0);
        await assertUnsettled(db, f);
      },
    );
    await t.test(
      'lease expiry during protected resolution is fenced by second database CAS',
      async () => {
        const f = await seed(db),
          request = await claim(db, f);
        await db.query(
          "UPDATE analysis_runs SET leased_until=clock_timestamp()+INTERVAL '1 second' WHERE id=$1",
          [f.runId],
        );
        let called = false;
        const store = new PostgresAnalysisSuccessSettlementStore(runner(db), {
          async resolve(read, identity) {
            called = true;
            await read.$queryRaw`SELECT pg_sleep(1.15)`;
            return protectedOutput(identity, f);
          },
        });
        assert.equal((await store.settleRun(request)).settled, false);
        assert.equal(called, true);
        await assertUnsettled(db, f);
      },
    );
    await t.test(
      'output identity, validation and plaintext reference are rejected before writes',
      async () => {
        const f = await seed(db),
          request = await claim(db, f);
        for (const change of [
          (o) => ({ ...o, transcriptId: randomUUID() }),
          (o) => ({ ...o, inputFingerprint: '3'.repeat(64) }),
          (o) => ({ ...o, schemaValidated: false }),
          (o) => {
            o.items[0].titleRef = 'raw synthetic text';
            return o;
          },
          (o) => {
            o.items[0].evidence[0].verified = false;
            return o;
          },
        ]) {
          await assert.rejects(
            settlement(db, f, change).store.settleRun(request),
            /analysis-settlement-output-unavailable/,
          );
          await assertUnsettled(db, f);
        }
      },
    );
    await t.test(
      'cross-revision FK and duplicate outbox event roll back all changes',
      async () => {
        const f = await seed(db),
          request = await claim(db, f);
        await assert.rejects(
          settlement(db, f, (o) => {
            o.items[0].evidence[0].segmentId = accepted.segmentId;
            return o;
          }).store.settleRun(request),
          { code: '23503' },
        );
        await assertUnsettled(db, f);
        await event(db, 'analysis.finished.v1', 'AnalysisRun', f.runId, 3, {
          meetingId: f.meetingId,
          analysisRunId: f.runId,
        });
        await assert.rejects(settlement(db, f).store.settleRun(request), {
          code: '23505',
        });
        await assertUnsettled(db, f);
      },
    );
    await t.test(
      'embedded backup and restore retain settled state, protected refs and event',
      async () => {
        const saved = await db.dumpDataDir('gzip');
        const restored = new PGlite({ loadDataDir: saved });
        try {
          assert.deepEqual(
            await rows(
              restored,
              'SELECT state,version FROM analysis_runs WHERE id=$1',
              [accepted.runId],
            ),
            [{ state: 'VALIDATED', version: 3 }],
          );
          for (const table of [
            'analysis_items',
            'item_evidence',
            'analysis_run_audit',
            'outbox_events',
          ])
            assert.deepEqual(
              await rows(restored, `SELECT * FROM ${table} ORDER BY id`),
              await rows(db, `SELECT * FROM ${table} ORDER BY id`),
            );
        } finally {
          await restored.close();
        }
      },
    );
  } finally {
    await db.close();
  }
});

const {
  PostgresAnalysisFailureSettlementStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-failure-settlement.store.ts');

test('embedded FAILED settlement preserves protected references, ownership and atomic audit', async (t) => {
  const db = await legacyDatabase();
  try {
    await db.exec(sql(migration));
    const reasonRef = randomUUID();
    const f = await seed(db);
    const request = {
      ...(await claim(db, f)),
      outcome: 'FAILED',
      failureReason: reasonRef,
    };
    let calls = 0;
    const store = new PostgresAnalysisFailureSettlementStore(runner(db), {
      async verify(read, identity) {
        calls++;
        assert.equal(read.$executeRaw, undefined);
        assert.deepEqual(identity, {
          runId: request.runId,
          attemptId: request.attemptId,
          expectedVersion: request.expectedVersion,
          reasonRef,
        });
        return true;
      },
    });
    await t.test(
      'plaintext, stale ownership and an unverified reference refuse without mutation',
      async () => {
        await assert.rejects(
          store.settleRun({
            ...request,
            failureReason: 'synthetic raw reason',
          }),
          /analysis-failure-settlement-invalid/,
        );
        for (const change of [
          { attemptId: randomUUID() },
          { expectedVersion: 1 },
        ]) {
          assert.equal(
            (await store.settleRun({ ...request, ...change })).settled,
            false,
          );
        }
        assert.equal(calls, 0);
        const rejecting = new PostgresAnalysisFailureSettlementStore(
          runner(db),
          { verify: async () => false },
        );
        await assert.rejects(
          rejecting.settleRun(request),
          /analysis-failure-reference-unverified/,
        );
        await assertUnsettled(db, f);
      },
    );
    await t.test(
      'audit failure rolls back state, version, lease and protected reference',
      async () => {
        const base = runner(db);
        const failing = new PostgresAnalysisFailureSettlementStore(
          {
            ...base,
            $transaction: (work) =>
              base.$transaction((tx) =>
                work({
                  ...tx,
                  $executeRaw: async () => {
                    throw new Error('synthetic-audit-failure');
                  },
                }),
              ),
          },
          { verify: async () => true },
        );
        await assert.rejects(
          failing.settleRun(request),
          /synthetic-audit-failure/,
        );
        await assertUnsettled(db, f);
        const [row] = await rows(
          db,
          'SELECT attempt_id,leased_until,failure_reason_encrypted_ref FROM analysis_runs WHERE id=$1',
          [f.runId],
        );
        assert.equal(row.attempt_id, f.attemptId);
        assert(row.leased_until);
        assert.equal(row.failure_reason_encrypted_ref, null);
      },
    );
    await t.test(
      'lease expiration during verification cannot settle',
      async () => {
        const other = await seed(db);
        const expiring = {
          ...(await claim(db, other)),
          outcome: 'FAILED',
          failureReason: reasonRef,
        };
        await db.query(
          "UPDATE analysis_runs SET leased_until=clock_timestamp()+INTERVAL '1 second' WHERE id=$1",
          [other.runId],
        );
        const slow = new PostgresAnalysisFailureSettlementStore(runner(db), {
          async verify(read) {
            await read.$queryRaw`SELECT pg_sleep(1.15)`;
            return true;
          },
        });
        assert.equal((await slow.settleRun(expiring)).settled, false);
        await assertUnsettled(db, other);
      },
    );
    await t.test(
      'success persists the reference and audit once, without success notifications',
      async () => {
        assert.deepEqual(await store.settleRun(request), {
          settled: true,
          refusal: null,
          run: { id: f.runId, status: 'FAILED', repairCount: 1 },
        });
        assert.equal((await store.settleRun(request)).settled, false);
        assert.equal(calls, 1);
        assert.deepEqual(
          await rows(
            db,
            'SELECT state,version,attempt_id,leased_until,failure_reason_encrypted_ref FROM analysis_runs WHERE id=$1',
            [f.runId],
          ),
          [
            {
              state: 'FAILED',
              version: 3,
              attempt_id: null,
              leased_until: null,
              failure_reason_encrypted_ref: reasonRef,
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT command FROM analysis_run_audit WHERE run_id=$1 ORDER BY version_after',
            [f.runId],
          ),
          [
            { command: 'CLAIM_RUN' },
            { command: 'RECORD_REPAIR' },
            { command: 'SETTLE_FAILED' },
          ],
        );
        assert.deepEqual(
          await rows(db, 'SELECT id FROM outbox_events WHERE aggregate_id=$1', [
            f.runId,
          ]),
          [],
        );
        assert.deepEqual(
          await rows(db, 'SELECT id FROM analysis_items WHERE run_id=$1', [
            f.runId,
          ]),
          [],
        );
      },
    );
  } finally {
    await db.close();
  }
});

const { Test } = require('@nestjs/testing');
const {
  OutboxDispatchModule,
} = require('../../libs/meetings/src/infrastructure/nest/outbox-dispatch.module.ts');
const {
  OutboxDispatchService,
} = require('../../libs/meetings/src/application/outbox-dispatch.service.ts');
const {
  queueJobId,
} = require('../../libs/meetings/src/infrastructure/queue/queue-job-id.ts');

test('settlement outbox survives failed queue publication and redrives its committed ID-only event', async () => {
  const db = await legacyDatabase();
  let module;
  try {
    await db.exec(sql(migration));
    const f = await seed(db);
    const request = await claim(db, f);
    assert.equal(
      (await settlement(db, f).store.settleRun(request)).settled,
      true,
    );
    const [event] = await rows(
      db,
      'SELECT id FROM outbox_events WHERE aggregate_id=$1',
      [f.runId],
    );
    const publications = [];
    let shouldFail = true;
    let depth = 0;
    const base = runner(db);
    const tracked = {
      ...base,
      $transaction: (work) =>
        base.$transaction(async (tx) => {
          depth++;
          try {
            return await work(tx);
          } finally {
            depth--;
          }
        }),
    };
    module = await Test.createTestingModule({
      imports: [
        OutboxDispatchModule.registerAsync({
          useFactory: () => ({
            runner: tracked,
            jobName: 'synthetic-analysis-dispatch',
            queue: {
              async add(name, payload, options) {
                assert.equal(
                  depth,
                  0,
                  'publication must occur outside the SQL transaction',
                );
                assert.equal(name, 'synthetic-analysis-dispatch');
                publications.push({ payload, options });
                if (shouldFail) throw new Error('synthetic-queue-outage');
                return { id: options.jobId };
              },
            },
          }),
        }),
      ],
    }).compile();
    const dispatch = module.get(OutboxDispatchService);
    const turn = () => ({
      batchLimit: 1,
      leaseSeconds: 1,
      dispatchedAt: new Date().toISOString(),
    });
    const first = await dispatch.dispatchDueTurn(turn());
    assert.equal(first.publishFailed, 1);
    assert.equal(first.dispatched, 0);
    assert.equal((await dispatch.dispatchDueTurn(turn())).kind, 'IDLE');
    const [pending] = await rows(
      db,
      'SELECT dispatched_at,attempts,locked_until FROM outbox_events WHERE id=$1',
      [event.id],
    );
    assert.equal(pending.dispatched_at, null);
    assert.equal(pending.attempts, 1);
    assert(pending.locked_until);
    await db.query(
      'SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM (locked_until-clock_timestamp())))+0.05) FROM outbox_events WHERE id=$1',
      [event.id],
    );
    shouldFail = false;
    const retry = await dispatch.dispatchDueTurn(turn());
    assert.equal(retry.dispatched, 1);
    assert.deepEqual(publications[0], publications[1]);
    assert.equal(publications[1].options.jobId, queueJobId(event.id));
    const envelope = publications[1].payload;
    assert.equal(envelope.eventId, event.id);
    assert.equal(envelope.type, 'analysis.finished.v1');
    assert.equal(envelope.aggregateType, 'AnalysisRun');
    assert.equal(envelope.aggregateVersion, 3);
    assert.deepEqual(envelope.payload, {
      analysisRunId: f.runId,
      meetingId: f.meetingId,
    });
    assert.equal(Object.hasOwn(envelope, 'claimToken'), false);
    const [done] = await rows(
      db,
      'SELECT dispatched_at,attempts,locked_by,locked_until FROM outbox_events WHERE id=$1',
      [event.id],
    );
    assert(done.dispatched_at);
    assert.equal(done.attempts, 2);
    assert.equal(done.locked_by, null);
    assert.equal(done.locked_until, null);
    assert.equal((await dispatch.dispatchDueTurn(turn())).kind, 'IDLE');
    assert.equal(publications.length, 2);
  } finally {
    try {
      await module?.close();
    } finally {
      await db.close();
    }
  }
});

test('analysis request event catalogue upgrade preserves existing events and enforces one ID-only request per run', async () => {
  const db = await legacyDatabase();
  try {
    await db.exec(sql(migration));
    const f = await seed(db);
    const request = await claim(db, f);
    assert.equal(
      (await settlement(db, f).store.settleRun(request)).settled,
      true,
    );
    const existing = await rows(db, 'SELECT * FROM outbox_events ORDER BY id');
    const upgrade = '20261129010000_analysis_requested_outbox';
    await db.exec(sql(upgrade));
    assert.deepEqual(
      await rows(db, 'SELECT * FROM outbox_events ORDER BY id'),
      existing,
    );
    const newRunId = randomUUID();
    await event(db, 'analysis.requested.v1', 'AnalysisRun', newRunId, 0, {
      runId: newRunId,
    });
    await assert.rejects(
      event(db, 'analysis.requested.v1', 'AnalysisRun', newRunId, 0, {
        runId: newRunId,
      }),
      { code: '23505' },
    );
    for (const [aggregate, version, payload] of [
      ['AnalysisRun', 1, { runId: newRunId }],
      ['Meeting', 0, { runId: newRunId }],
      ['AnalysisRun', 0, { runId: randomUUID() }],
      [
        'AnalysisRun',
        0,
        { runId: newRunId, transcript: 'synthetic private content' },
      ],
      ['AnalysisRun', 0, {}],
    ]) {
      await assert.rejects(
        event(
          db,
          'analysis.requested.v1',
          aggregate,
          newRunId,
          version,
          payload,
        ),
        { code: '23514' },
      );
    }
    assert.equal(
      (
        await rows(
          db,
          "SELECT id FROM outbox_events WHERE type='analysis.requested.v1'",
        )
      ).length,
      1,
    );
    const backup = await db.dumpDataDir('gzip');
    const restored = new PGlite({ loadDataDir: backup });
    try {
      assert.deepEqual(
        await rows(restored, 'SELECT * FROM outbox_events ORDER BY id'),
        await rows(db, 'SELECT * FROM outbox_events ORDER BY id'),
      );
      await assert.rejects(
        event(restored, 'analysis.requested.v1', 'AnalysisRun', newRunId, 0, {
          runId: newRunId,
        }),
        { code: '23505' },
      );
    } finally {
      await restored.close();
    }
  } finally {
    await db.close();
  }
});

const {
  PostgresAnalysisReanalysisStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-reanalysis.store.ts');

test('reanalysis command transaction preserves source and creates one durable replayable request', async (t) => {
  const db = await legacyDatabase();
  try {
    await db.exec(sql(migration));
    await db.exec(sql('20261129010000_analysis_requested_outbox'));
    const f = await seed(db);
    const oldRequest = await claim(db, f);
    assert.equal(
      (await settlement(db, f).store.settleRun(oldRequest)).settled,
      true,
    );
    const original = await rows(db, 'SELECT * FROM analysis_runs WHERE id=$1', [
      f.runId,
    ]);
    const items = await rows(
      db,
      'SELECT * FROM analysis_items WHERE run_id=$1',
      [f.runId],
    );
    const evidence = await rows(db, 'SELECT * FROM item_evidence ORDER BY id');
    const previousEvents = await rows(
      db,
      'SELECT * FROM outbox_events WHERE aggregate_id=$1',
      [f.runId],
    );
    await db.exec(sql('20261129020000_analysis_reanalysis_requests'));
    const [meeting] = await rows(
      db,
      'SELECT created_by_id FROM meetings WHERE id=$1',
      [f.meetingId],
    );
    const command = {
      actorId: meeting.created_by_id,
      familyId: randomUUID(),
      tokenVersion: 0,
      meetingId: f.meetingId,
      sourceRunId: f.runId,
      expectedState: 'VALIDATED',
      expectedVersion: 3,
      requestHash: 'a'.repeat(64),
      requestDigest: 'b'.repeat(64),
    };
    const snapshot = {
      meetingId: f.meetingId,
      transcriptId: f.transcriptId,
      transcriptRevision: 1,
      snapshotHash: hash,
      inputFingerprint: 'c'.repeat(64),
      templateVersion: 'fresh-template',
      promptVersion: 'fresh-prompt',
      schemaVersion: 'test-schema',
      modelId: 'synthetic-no-provider',
      analysisLanguage: 'en',
    };
    let allowed = true,
      authorizations = 0,
      selections = 0;
    const admission = {
      async authorize(read, identity) {
        authorizations++;
        assert.equal(read.$executeRaw, undefined);
        assert.equal(identity.actorId, command.actorId);
        assert.equal(Object.hasOwn(identity, 'privateData'), false);
        return allowed;
      },
      async snapshot(read) {
        selections++;
        assert.equal(read.$executeRaw, undefined);
        return snapshot;
      },
    };
    const store = new PostgresAnalysisReanalysisStore(runner(db), admission);
    const assertNoNewRun = async () => {
      assert.equal((await rows(db, 'SELECT id FROM analysis_runs')).length, 1);
      assert.deepEqual(
        await rows(db, 'SELECT * FROM analysis_reanalysis_requests'),
        [],
      );
      assert.deepEqual(
        await rows(
          db,
          "SELECT id FROM outbox_events WHERE type='analysis.requested.v1'",
        ),
        [],
      );
    };
    await t.test(
      'denied or stale commands do not select a snapshot or create a run',
      async () => {
        allowed = false;
        await assert.rejects(
          store.create(command),
          /analysis-reanalysis-not-authorized/,
        );
        allowed = true;
        for (const change of [
          { expectedVersion: 2 },
          { expectedState: 'FAILED' },
          { sourceRunId: randomUUID() },
        ])
          assert.deepEqual(await store.create({ ...command, ...change }), {
            kind: 'REFUSED',
            reason: 'SOURCE_STATE_DIVERGED',
          });
        assert.equal(selections, 0);
        await assertNoNewRun();
      },
    );
    await t.test(
      'unavailable and foreign snapshots fail closed; audit/outbox failure rolls back',
      async () => {
        const unavailable = new PostgresAnalysisReanalysisStore(runner(db), {
          ...admission,
          snapshot: async () => null,
        });
        assert.deepEqual(await unavailable.create(command), {
          kind: 'REFUSED',
          reason: 'INPUT_SNAPSHOT_UNAVAILABLE',
        });
        const foreign = new PostgresAnalysisReanalysisStore(runner(db), {
          ...admission,
          snapshot: async () => ({ ...snapshot, meetingId: randomUUID() }),
        });
        await assert.rejects(
          foreign.create(command),
          /analysis-reanalysis-snapshot-invalid/,
        );
        for (const table of ['analysis_run_audit', 'outbox_events']) {
          const base = runner(db);
          const failing = new PostgresAnalysisReanalysisStore(
            {
              ...base,
              $transaction: (work) =>
                base.$transaction((tx) =>
                  work({
                    ...tx,
                    async $executeRaw(parts, ...values) {
                      if (parts.join('?').includes('INSERT INTO ' + table))
                        throw new Error('synthetic-write-failure');
                      return tx.$executeRaw(parts, ...values);
                    },
                  }),
                ),
            },
            admission,
          );
          await assert.rejects(
            failing.create(command),
            /synthetic-write-failure/,
          );
          await assertNoNewRun();
        }
      },
    );
    let created;
    await t.test(
      'atomic new run, receipt, audit and ID-only outbox; replay rechecks authorization',
      async () => {
        const results = await Promise.all([
          store.create({ ...command, privateData: 'synthetic ignored' }),
          store.create(command),
        ]);
        created = results.find((r) => r.kind === 'CREATED');
        assert(created);
        assert.notEqual(created.runId, f.runId);
        assert.deepEqual(
          results.find((r) => r.kind === 'REPLAYED'),
          { kind: 'REPLAYED', runId: created.runId },
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT state,version,repair_count,input_fingerprint FROM analysis_runs WHERE id=$1',
            [created.runId],
          ),
          [
            {
              state: 'QUEUED',
              version: 0,
              repair_count: 0,
              input_fingerprint: snapshot.inputFingerprint,
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT command,from_state,to_state FROM analysis_run_audit WHERE run_id=$1',
            [created.runId],
          ),
          [
            {
              command: 'REANALYZE',
              from_state: 'VALIDATED',
              to_state: 'QUEUED',
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT type,payload FROM outbox_events WHERE aggregate_id=$1',
            [created.runId],
          ),
          [
            {
              type: 'analysis.requested.v1',
              payload: { runId: created.runId },
            },
          ],
        );
        assert.equal(
          (await rows(db, 'SELECT id FROM analysis_runs')).length,
          2,
        );
        const before = authorizations;
        allowed = false;
        await assert.rejects(
          store.create(command),
          /analysis-reanalysis-not-authorized/,
        );
        assert.equal(authorizations, before + 1);
        allowed = true;
        await assert.rejects(
          store.create({ ...command, requestDigest: 'd'.repeat(64) }),
          /analysis-reanalysis-idempotency-key-reused/,
        );
        assert.equal(
          (await rows(db, 'SELECT id FROM analysis_runs')).length,
          2,
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM analysis_runs WHERE id=$1', [f.runId]),
          original,
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM analysis_items WHERE run_id=$1', [
            f.runId,
          ]),
          items,
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM item_evidence ORDER BY id'),
          evidence,
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM outbox_events WHERE aggregate_id=$1', [
            f.runId,
          ]),
          previousEvents,
        );
        await assert.rejects(
          db.query(
            'UPDATE analysis_reanalysis_requests SET request_digest=$1',
            ['e'.repeat(64)],
          ),
          /immutable/,
        );
      },
    );
    await t.test(
      'backup/restore retains the durable replay receipt and creates no duplicate',
      async () => {
        const backup = await db.dumpDataDir('gzip');
        const restored = new PGlite({ loadDataDir: backup });
        try {
          const replay = new PostgresAnalysisReanalysisStore(
            runner(restored),
            admission,
          );
          assert.deepEqual(await replay.create(command), {
            kind: 'REPLAYED',
            runId: created.runId,
          });
          assert.equal(
            (await rows(restored, 'SELECT id FROM analysis_runs')).length,
            2,
          );
          assert.equal(
            (await rows(restored, 'SELECT * FROM analysis_reanalysis_requests'))
              .length,
            1,
          );
        } finally {
          await restored.close();
        }
      },
    );
  } finally {
    await db.close();
  }
});

const {
  PostgresInternalApprovalStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-internal-approval.store.ts');

test('internal approval persists immutable history and replays only under current authority', async (t) => {
  const db = await legacyDatabase();
  try {
    for (const name of versions.filter(
      (name) =>
        name >= migration && name < '20261129030000_analysis_review_approval',
    ))
      await db.exec(sql(name));
    const f = await seed(db);
    assert.equal(
      (await settlement(db, f).store.settleRun(await claim(db, f))).settled,
      true,
    );
    const previous = await rows(
      db,
      'SELECT * FROM analysis_items WHERE run_id=$1',
      [f.runId],
    );
    await db.exec(sql('20261129030000_analysis_review_approval'));
    assert.deepEqual(
      await rows(db, 'SELECT * FROM analysis_items WHERE run_id=$1', [f.runId]),
      previous,
    );
    const itemId = previous[0].id;
    const [{ created_by_id: actorId }] = await rows(
      db,
      'SELECT created_by_id FROM meetings WHERE id=$1',
      [f.meetingId],
    );
    const command = {
      actorId,
      familyId: randomUUID(),
      tokenVersion: 0,
      meetingId: f.meetingId,
      itemId,
      expectedVersion: 0,
      requestHash: 'a'.repeat(64),
      requestDigest: 'b'.repeat(64),
      choice: 'KEEP_INTERNAL',
    };
    let authorized = false,
      duplicateComplete = true,
      verifiedSnapshot = true;
    const bodyRef = randomUUID();
    const admission = {
      async authorize(read, cmd) {
        assert.equal(read.$executeRaw, undefined);
        return (
          authorized && cmd.actorId === actorId && cmd.meetingId === f.meetingId
        );
      },
      async snapshot(read, cmd, item) {
        assert.equal(read.$executeRaw, undefined);
        assert.equal(item.itemId, itemId);
        assert.equal(item.meetingId, cmd.meetingId);
        assert.equal(item.titleRef, previous[0].title_encrypted_ref);
        assert.equal(item.bodyRef, previous[0].body_encrypted_ref);
        return verifiedSnapshot
          ? {
              bodyRef,
              fingerprint: 'c'.repeat(64),
              duplicateDecisionComplete: duplicateComplete,
            }
          : null;
      },
    };
    const store = new PostgresInternalApprovalStore(runner(db), admission);
    const unchanged = async () => {
      assert.deepEqual(
        await rows(db, 'SELECT status FROM analysis_items WHERE id=$1', [
          itemId,
        ]),
        [{ status: 'PENDING' }],
      );
      assert.deepEqual(await rows(db, 'SELECT id FROM approval_decisions'), []);
      assert.deepEqual(
        await rows(db, 'SELECT id FROM approved_payload_snapshots'),
        [],
      );
    };
    await t.test(
      'authority, explicit internal route and exact version are required',
      async () => {
        await assert.rejects(store.approve(command), /not-authorized/);
        authorized = true;
        await assert.rejects(
          store.approve({ ...command, meetingId: randomUUID() }),
          /not-authorized/,
        );
        await assert.rejects(
          store.approve({ ...command, expectedVersion: 1 }),
          /conflict/,
        );
        await assert.rejects(
          store.approve({ ...command, choice: 'CREATE_NEW' }),
          /invalid/,
        );
        await assert.rejects(
          db.query("UPDATE analysis_items SET status='APPROVED' WHERE id=$1", [
            itemId,
          ]),
          /must commit together/,
        );
        await assert.rejects(
          db.query(
            "INSERT INTO approval_decisions(id,item_id,approved_item_version,approver_id,decision,duplicate_decision,request_hash,request_digest) VALUES($1,$2,0,$3,'APPROVED','KEEP_INTERNAL',$4,$5)",
            [
              randomUUID(),
              itemId,
              actorId,
              command.requestHash,
              command.requestDigest,
            ],
          ),
          /must commit together/,
        );
        await unchanged();
      },
    );
    await t.test(
      'unverified evidence, incomplete duplicate decision and missing protected snapshot refuse',
      async () => {
        await db.query(
          "UPDATE item_evidence SET verification_status='UNVERIFIED' WHERE item_id=$1",
          [itemId],
        );
        await assert.rejects(store.approve(command), /evidence-invalid/);
        await db.query(
          "UPDATE item_evidence SET verification_status='VERIFIED' WHERE item_id=$1",
          [itemId],
        );
        duplicateComplete = false;
        await assert.rejects(store.approve(command), /policy-refused/);
        duplicateComplete = true;
        verifiedSnapshot = false;
        await assert.rejects(store.approve(command), /snapshot-unverified/);
        verifiedSnapshot = true;
        await unchanged();
      },
    );
    await t.test(
      'snapshot failure rolls back the decision and leaves item pending',
      async () => {
        const base = runner(db);
        const broken = new PostgresInternalApprovalStore(
          {
            ...base,
            $transaction: (work) =>
              base.$transaction((tx) =>
                work({
                  ...tx,
                  $executeRaw(q, ...v) {
                    if (
                      q
                        .join('?')
                        .includes('INSERT INTO approved_payload_snapshots')
                    )
                      throw new Error('synthetic-snapshot-failure');
                    return tx.$executeRaw(q, ...v);
                  },
                }),
              ),
          },
          admission,
        );
        await assert.rejects(
          broken.approve(command),
          /synthetic-snapshot-failure/,
        );
        await unchanged();
      },
    );
    let result;
    await t.test(
      'reviewer identity comes from exact immutable revision and snapshot cannot be replaced',
      async () => {
        await db.query('UPDATE analysis_items SET item_version=1 WHERE id=$1', [
          itemId,
        ]);
        const revised = { ...command, expectedVersion: 1 };
        await assert.rejects(store.approve(revised), /corrupt/);
        await unchanged();
        await db.query(
          'INSERT INTO review_revisions(id,item_id,version,editor_id,snapshot_ref) VALUES($1,$2,1,$3,$4)',
          [randomUUID(), itemId, actorId, randomUUID()],
        );
        const outboxBefore = await rows(
          db,
          'SELECT * FROM outbox_events ORDER BY id',
        );
        result = await store.approve(revised);
        assert.equal(result.kind, 'APPROVED');
        assert.deepEqual(
          await rows(
            db,
            'SELECT status,item_version FROM analysis_items WHERE id=$1',
            [itemId],
          ),
          [{ status: 'APPROVED', item_version: 1 }],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT reviewer_id,approver_id,approved_item_version FROM approval_decisions',
          ),
          [
            {
              reviewer_id: actorId,
              approver_id: actorId,
              approved_item_version: 1,
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT id,body_encrypted_ref,fingerprint FROM approved_payload_snapshots',
          ),
          [
            {
              id: result.snapshotId,
              body_encrypted_ref: bodyRef,
              fingerprint: 'c'.repeat(64),
            },
          ],
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM outbox_events ORDER BY id'),
          outboxBefore,
        );
        assert.deepEqual(await store.approve(revised), {
          ...result,
          kind: 'REPLAYED',
        });
        await assert.rejects(
          store.approve({ ...revised, requestDigest: 'd'.repeat(64) }),
          /conflict/,
        );
        await assert.rejects(
          store.approve({ ...revised, requestHash: 'e'.repeat(64) }),
          /conflict/,
        );
        authorized = false;
        await assert.rejects(store.approve(revised), /not-authorized/);
        authorized = true;
        for (const statement of [
          "UPDATE analysis_items SET status='PENDING'",
          'UPDATE review_revisions SET snapshot_ref=editor_id',
          'DELETE FROM approval_decisions',
          'DELETE FROM approved_payload_snapshots',
        ])
          await assert.rejects(db.query(statement), /immutable/);
      },
    );
    await t.test(
      'backup restore preserves exact receipt and approval snapshot',
      async () => {
        const restored = new PGlite({
          loadDataDir: await db.dumpDataDir('gzip'),
        });
        try {
          assert.deepEqual(
            await new PostgresInternalApprovalStore(
              runner(restored),
              admission,
            ).approve({ ...command, expectedVersion: 1 }),
            { ...result, kind: 'REPLAYED' },
          );
          assert.deepEqual(
            await rows(restored, 'SELECT * FROM approved_payload_snapshots'),
            await rows(db, 'SELECT * FROM approved_payload_snapshots'),
          );
        } finally {
          await restored.close();
        }
      },
    );
  } finally {
    await db.close();
  }
});

const {
  PostgresReviewRevisionStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-review-revision.store.ts');

test('review edit creates immutable revisions and serializes the item version before internal approval', async (t) => {
  const db = await legacyDatabase();
  try {
    for (const name of versions.filter((name) => name >= migration))
      await db.exec(sql(name));
    const f = await seed(db);
    assert.equal(
      (await settlement(db, f).store.settleRun(await claim(db, f))).settled,
      true,
    );
    const [original] = await rows(
      db,
      'SELECT * FROM analysis_items WHERE run_id=$1',
      [f.runId],
    );
    const itemId = original.id;
    const [{ created_by_id: actorId }] = await rows(
      db,
      'SELECT created_by_id FROM meetings WHERE id=$1',
      [f.meetingId],
    );
    const command = {
      actorId,
      familyId: randomUUID(),
      tokenVersion: 0,
      meetingId: f.meetingId,
      itemId,
      expectedVersion: 0,
      patchRef: randomUUID(),
    };
    let allowed = false,
      resolvePatch = true,
      validations = true;
    const next = {
      titleRef: randomUUID(),
      bodyRef: randomUUID(),
      snapshotRef: randomUUID(),
    };
    const admission = {
      async authorize(read, cmd) {
        assert.equal(read.$executeRaw, undefined);
        return (
          allowed && cmd.actorId === actorId && cmd.meetingId === f.meetingId
        );
      },
      async resolve(read, cmd, item) {
        assert.equal(read.$executeRaw, undefined);
        assert.equal(cmd.patchRef, command.patchRef);
        assert.equal(item.version, cmd.expectedVersion);
        return resolvePatch
          ? { ...next, schemaFieldsValidated: validations }
          : null;
      },
    };
    const edit = new PostgresReviewRevisionStore(runner(db), admission);
    const evidenceBefore = await rows(
      db,
      'SELECT * FROM item_evidence WHERE item_id=$1 ORDER BY id',
      [itemId],
    );
    await t.test(
      'deny unauthorized, wrong scope, stale version and unverifiable patch',
      async () => {
        await assert.rejects(edit.edit(command), /not-authorized/);
        allowed = true;
        await assert.rejects(
          edit.edit({ ...command, meetingId: randomUUID() }),
          /not-authorized/,
        );
        await assert.rejects(
          edit.edit({ ...command, expectedVersion: 1 }),
          /conflict/,
        );
        await assert.rejects(
          edit.edit({ ...command, patchRef: 'raw plaintext' }),
          /invalid/,
        );
        resolvePatch = false;
        await assert.rejects(edit.edit(command), /snapshot-unverified/);
        resolvePatch = true;
        assert.deepEqual(
          await rows(db, 'SELECT * FROM analysis_items WHERE id=$1', [itemId]),
          [original],
        );
        assert.deepEqual(await rows(db, 'SELECT * FROM review_revisions'), []);
      },
    );
    await t.test(
      'rollback revision when updating current item fails',
      async () => {
        const base = runner(db);
        const broken = new PostgresReviewRevisionStore(
          {
            ...base,
            $transaction: (work) =>
              base.$transaction((tx) =>
                work({
                  ...tx,
                  $executeRaw(q, ...v) {
                    if (q.join('?').includes('UPDATE analysis_items'))
                      throw new Error('synthetic-edit-write-failure');
                    return tx.$executeRaw(q, ...v);
                  },
                }),
              ),
          },
          admission,
        );
        await assert.rejects(
          broken.edit(command),
          /synthetic-edit-write-failure/,
        );
        assert.deepEqual(
          await rows(db, 'SELECT * FROM analysis_items WHERE id=$1', [itemId]),
          [original],
        );
        assert.deepEqual(await rows(db, 'SELECT * FROM review_revisions'), []);
      },
    );
    await t.test(
      'edit increments once, preserves evidence and invalidates approval until validated',
      async () => {
        validations = false;
        const first = await edit.edit(command);
        assert.equal(first.version, 1);
        await assert.rejects(edit.edit(command), /conflict/);
        assert.deepEqual(
          await rows(
            db,
            'SELECT id,version,editor_id,snapshot_ref FROM review_revisions',
          ),
          [
            {
              id: first.revisionId,
              version: 1,
              editor_id: actorId,
              snapshot_ref: next.snapshotRef,
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT item_version,title_encrypted_ref,body_encrypted_ref,schema_fields_validated,status FROM analysis_items WHERE id=$1',
            [itemId],
          ),
          [
            {
              item_version: 1,
              title_encrypted_ref: next.titleRef,
              body_encrypted_ref: next.bodyRef,
              schema_fields_validated: false,
              status: 'PENDING',
            },
          ],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT * FROM item_evidence WHERE item_id=$1 ORDER BY id',
            [itemId],
          ),
          evidenceBefore,
        );
        const approve = new PostgresInternalApprovalStore(runner(db), {
          authorize: async () => true,
          snapshot: async () => ({
            bodyRef: randomUUID(),
            fingerprint: 'c'.repeat(64),
            duplicateDecisionComplete: true,
          }),
        });
        const approval = {
          actorId,
          familyId: command.familyId,
          tokenVersion: 0,
          meetingId: f.meetingId,
          itemId,
          expectedVersion: 1,
          requestHash: 'a'.repeat(64),
          requestDigest: 'b'.repeat(64),
          choice: 'KEEP_INTERNAL',
        };
        await assert.rejects(approve.approve(approval), /conflict/);
        validations = true;
        next.titleRef = randomUUID();
        next.bodyRef = randomUUID();
        next.snapshotRef = randomUUID();
        const second = await edit.edit({ ...command, expectedVersion: 1 });
        assert.equal(second.version, 2);
        assert.equal(
          (await approve.approve({ ...approval, expectedVersion: 2 })).kind,
          'APPROVED',
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT approved_item_version,reviewer_id FROM approval_decisions',
          ),
          [{ approved_item_version: 2, reviewer_id: actorId }],
        );
        await assert.rejects(
          edit.edit({ ...command, expectedVersion: 2 }),
          /conflict/,
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT version FROM review_revisions ORDER BY version',
          ),
          [{ version: 1 }, { version: 2 }],
        );
        assert.deepEqual(
          await rows(
            db,
            'SELECT * FROM item_evidence WHERE item_id=$1 ORDER BY id',
            [itemId],
          ),
          evidenceBefore,
        );
      },
    );
  } finally {
    await db.close();
  }
});

const {
  PostgresReviewRejectionStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-review-rejection.store.ts');
test('protected review rejection is atomic, replayable and immutable', async () => {
  const db = await legacyDatabase();
  try {
    for (const name of versions.filter((name) => name >= migration))
      await db.exec(sql(name));
    const f = await seed(db);
    assert.equal(
      (await settlement(db, f).store.settleRun(await claim(db, f))).settled,
      true,
    );
    const [item] = await rows(
      db,
      'SELECT * FROM analysis_items WHERE run_id=$1',
      [f.runId],
    );
    const [{ created_by_id: actorId }] = await rows(
      db,
      'SELECT created_by_id FROM meetings WHERE id=$1',
      [f.meetingId],
    );
    const command = {
      actorId,
      familyId: randomUUID(),
      tokenVersion: 0,
      meetingId: f.meetingId,
      itemId: item.id,
      expectedVersion: 0,
      reasonRef: randomUUID(),
    };
    let allowed = false,
      verified = false;
    const admission = {
      authorize: async () => allowed,
      verifyReason: async () => verified,
    };
    const store = new PostgresReviewRejectionStore(runner(db), admission);
    await assert.rejects(store.reject(command), /not-authorized/);
    allowed = true;
    await assert.rejects(
      store.reject({ ...command, reasonRef: 'raw reason' }),
      /invalid/,
    );
    await assert.rejects(
      store.reject({ ...command, expectedVersion: 1 }),
      /conflict/,
    );
    await assert.rejects(store.reject(command), /reason-unverified/);
    await assert.rejects(
      db.query("UPDATE analysis_items SET status='REJECTED' WHERE id=$1", [
        item.id,
      ]),
      /must commit together/,
    );
    verified = true;
    const base = runner(db);
    const failing = new PostgresReviewRejectionStore(
      {
        ...base,
        $transaction: (work) =>
          base.$transaction((tx) =>
            work({
              ...tx,
              $executeRaw: async (q, ...v) =>
                q.join('').includes('UPDATE analysis_items')
                  ? 0
                  : tx.$executeRaw(q, ...v),
            }),
          ),
      },
      admission,
    );
    await assert.rejects(failing.reject(command), /corrupt/);
    assert.deepEqual(await rows(db, 'SELECT * FROM review_rejections'), []);
    assert.deepEqual(
      await rows(db, 'SELECT * FROM analysis_items WHERE id=$1', [item.id]),
      [item],
    );
    const result = await store.reject(command);
    assert.equal(result.kind, 'REJECTED');
    assert.deepEqual(await store.reject(command), {
      kind: 'REPLAYED',
      rejectionId: result.rejectionId,
    });
    allowed = false;
    await assert.rejects(store.reject(command), /not-authorized/);
    allowed = true;
    await assert.rejects(
      store.reject({ ...command, reasonRef: randomUUID() }),
      /conflict/,
    );
    assert.deepEqual(
      await rows(db, 'SELECT id,actor_id,reason_ref FROM review_rejections'),
      [
        {
          id: result.rejectionId,
          actor_id: actorId,
          reason_ref: command.reasonRef,
        },
      ],
    );
    await assert.rejects(
      db.query("UPDATE analysis_items SET status='PENDING' WHERE id=$1", [
        item.id,
      ]),
      /immutable/,
    );
    await assert.rejects(
      db.query('DELETE FROM review_rejections WHERE id=$1', [
        result.rejectionId,
      ]),
      /immutable/,
    );
    const backup = await db.dumpDataDir('gzip');
    const restored = new PGlite({ loadDataDir: backup });
    try {
      const replay = new PostgresReviewRejectionStore(
        runner(restored),
        admission,
      );
      assert.deepEqual(await replay.reject(command), {
        kind: 'REPLAYED',
        rejectionId: result.rejectionId,
      });
    } finally {
      await restored.close();
    }
  } finally {
    await db.close();
  }
});

const {
  PostgresReviewAuthorityStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-review-authority.store.ts');
test('review authority locks current session and explicit assignment without granting content by role', async () => {
  const db = await legacyDatabase();
  try {
    for (const name of versions.filter((name) => name >= migration))
      await db.exec(sql(name));
    const f = await seed(db);
    const [{ created_by_id: ownerId }] = await rows(
      db,
      'SELECT created_by_id FROM meetings WHERE id=$1',
      [f.meetingId],
    );
    const actorId = randomUUID(),
      familyId = randomUUID(),
      ownerFamily = randomUUID();
    await db.query(
      "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic reviewer','MEMBER','unusable',clock_timestamp())",
      [actorId, actorId + '@example.invalid'],
    );
    for (const [family, user] of [
      [familyId, actorId],
      [ownerFamily, ownerId],
    ]) {
      await db.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",
        [family, user],
      );
    }
    const store = new PostgresReviewAuthorityStore();
    const command = {
      actorId,
      familyId,
      tokenVersion: 0,
      meetingId: f.meetingId,
    };
    const facts = (input) =>
      runner(db).$transaction((tx) => store.lockFacts(tx, input));
    assert.equal(await facts(command), null);
    assert.equal(
      await facts({ ...command, actorId: ownerId, familyId: ownerFamily }),
      null,
    );
    await db.query(
      "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'REVIEWER')",
      [f.meetingId, actorId],
    );
    assert.deepEqual(await facts(command), {
      role: 'REVIEWER',
      systemRole: 'MEMBER',
      canReadTranscript: false,
      meetingKind: 'GENERAL',
      departmentId: null,
    });
    assert.equal(await facts({ ...command, tokenVersion: 1 }), null);
    assert.equal(await facts({ ...command, familyId: ownerFamily }), null);
    assert.equal(await facts({ ...command, meetingId: randomUUID() }), null);
    await db.query(
      "UPDATE meeting_access SET role='APPROVER',can_read_transcript=true WHERE meeting_id=$1 AND user_id=$2",
      [f.meetingId, actorId],
    );
    assert.equal((await facts(command)).role, 'APPROVER');
    assert.equal((await facts(command)).canReadTranscript, true);
    await db.query('UPDATE users SET must_change_password=true WHERE id=$1', [
      actorId,
    ]);
    assert.equal(await facts(command), null);
    await db.query('UPDATE users SET must_change_password=false WHERE id=$1', [
      actorId,
    ]);
    await db.query(
      'UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',
      [familyId],
    );
    assert.equal(await facts(command), null);
    await db.query(
      "UPDATE auth_sessions SET revoked_at=NULL,expires_at=clock_timestamp()-INTERVAL '1 second' WHERE id=$1",
      [familyId],
    );
    assert.equal(await facts(command), null);
    await db.query(
      "UPDATE auth_sessions SET expires_at=clock_timestamp()+INTERVAL '1 hour' WHERE id=$1",
      [familyId],
    );
    await db.query(
      'DELETE FROM meeting_access WHERE meeting_id=$1 AND user_id=$2',
      [f.meetingId, actorId],
    );
    assert.equal(await facts(command), null);
  } finally {
    await db.close();
  }
});

const {
  PostgresBulkApprovalStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-bulk-approval.store.ts');
const {
  BulkApprovalPreview,
} = require('../../libs/meetings/src/infrastructure/analysis/bulk-approval-preview.ts');
test('bulk internal approval is atomic, scoped, stale-safe and durably replayable', async (t) => {
  const db = await legacyDatabase();
  try {
    for (const name of versions.filter((name) => name >= migration))
      await db.exec(sql(name));
    const f = await seed(db);
    const settled = await settlement(db, f, (output) => ({
      ...output,
      items: [
        output.items[0],
        {
          ...output.items[0],
          titleRef: randomUUID(),
          bodyRef: randomUUID(),
          evidence: [
            { ...output.items[0].evidence[0], quoteRef: randomUUID() },
          ],
        },
      ],
    })).store.settleRun(await claim(db, f));
    assert.equal(settled.settled, true);
    const items = await rows(
      db,
      'SELECT id FROM analysis_items WHERE meeting_id=$1 ORDER BY id',
      [f.meetingId],
    );
    assert.equal(items.length, 2);
    const actorId = randomUUID(),
      familyId = randomUUID();
    await db.query(
      "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic approver','MEMBER','unusable',clock_timestamp())",
      [actorId, actorId + '@example.invalid'],
    );
    await db.query(
      "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",
      [familyId, actorId],
    );
    await db.query(
      "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'APPROVER',true)",
      [f.meetingId, actorId],
    );
    const context = {
      actorId,
      familyId,
      meetingId: f.meetingId,
      tokenVersion: 0,
    };
    const key = Buffer.alloc(32, 7),
      ttl = 60000;
    let allowed = true,
      failItem = null,
      duplicatePending = false;
    const admission = {
      async loadLockedItems(read, ctx) {
        if (
          !allowed ||
          ctx.actorId !== actorId ||
          ctx.meetingId !== f.meetingId
        )
          return null;
        await read.$queryRaw`SELECT id FROM analysis_runs WHERE meeting_id=${ctx.meetingId}::uuid ORDER BY id FOR UPDATE`;
        const selected =
          await read.$queryRaw`SELECT id,item_version AS "itemVersion",status FROM analysis_items WHERE meeting_id=${ctx.meetingId}::uuid ORDER BY id FOR UPDATE`;
        return selected.map((item) => ({ ...item, duplicatePending }));
      },
      async authorize(read, cmd) {
        return (
          allowed && cmd.actorId === actorId && cmd.meetingId === f.meetingId
        );
      },
      async snapshot(read, cmd) {
        return cmd.itemId === failItem
          ? null
          : {
              bodyRef: randomUUID(),
              fingerprint: 'c'.repeat(64),
              duplicateDecisionComplete: !duplicatePending,
            };
      },
    };
    const store = new PostgresBulkApprovalStore(
      runner(db),
      new BulkApprovalPreview(key, ttl),
      admission,
    );
    const unchanged = async () => {
      assert.equal(
        (
          await rows(
            db,
            "SELECT id FROM analysis_items WHERE status='APPROVED'",
          )
        ).length,
        0,
      );
      for (const table of [
        'approval_decisions',
        'approved_payload_snapshots',
        'bulk_approval_receipts',
      ])
        assert.equal((await rows(db, `SELECT * FROM ${table}`)).length, 0);
    };
    const preview = await store.preview(context);
    const acceptedIds = items.map((i) => i.id);
    const fabricatedId = randomUUID();
    await assert.rejects(
      db.query(
        'INSERT INTO bulk_approval_receipts(id,meeting_id,actor_id,request_hash,request_digest,result) VALUES($1,$2,$3,$4,$5,$6::jsonb)',
        [
          fabricatedId,
          f.meetingId,
          actorId,
          'f'.repeat(64),
          'a'.repeat(64),
          JSON.stringify({
            requestId: fabricatedId,
            approvedItemIds: acceptedIds,
            alreadyApprovedItemIds: [],
            excluded: [],
            executionIds: [],
          }),
        ],
      ),
      /approval context invalid/,
    );
    const request = {
      token: preview.token,
      acceptedIds,
      confirmPartial: false,
      idempotencyKey: 'synthetic-bulk',
    };
    await t.test(
      'preview does not write, and revoked current scope cannot confirm',
      async () => {
        assert.deepEqual(preview.preview.readyItemIds, acceptedIds);
        await unchanged();
        allowed = false;
        await assert.rejects(store.confirm(context, request), /not-authorized/);
        allowed = true;
        await unchanged();
      },
    );
    await t.test(
      'changed duplicate facts invalidate the entire preview',
      async () => {
        duplicatePending = true;
        await assert.rejects(store.confirm(context, request), /stale/);
        duplicatePending = false;
        await unchanged();
      },
    );
    await t.test(
      'second item snapshot failure rolls back first item and receipt',
      async () => {
        failItem = acceptedIds[1];
        await assert.rejects(
          store.confirm(context, request),
          /snapshot-unverified/,
        );
        failItem = null;
        await unchanged();
      },
    );
    await t.test(
      'receipt write failure rolls back every approved item',
      async () => {
        const base = runner(db);
        const failing = new PostgresBulkApprovalStore(
          {
            ...base,
            $transaction: (work) =>
              base.$transaction((tx) =>
                work({
                  ...tx,
                  $executeRaw: (q, ...v) =>
                    q.join('').includes('INSERT INTO bulk_approval_receipts')
                      ? Promise.resolve(0)
                      : tx.$executeRaw(q, ...v),
                }),
              ),
          },
          new BulkApprovalPreview(key, ttl),
          admission,
        );
        await assert.rejects(failing.confirm(context, request), /corrupt/);
        await unchanged();
      },
    );
    await t.test(
      'confirmation is atomic and replay does not approve again',
      async () => {
        const result = await store.confirm(context, request);
        assert.deepEqual(result.approvedItemIds, acceptedIds);
        assert.deepEqual(result.executionIds, []);
        assert.equal(
          (
            await rows(
              db,
              "SELECT id FROM analysis_items WHERE status='APPROVED'",
            )
          ).length,
          2,
        );
        assert.equal(
          (await rows(db, 'SELECT id FROM approval_decisions')).length,
          2,
        );
        assert.deepEqual(
          await store.confirm(context, {
            ...request,
            acceptedIds: [...acceptedIds].reverse(),
          }),
          result,
        );
        assert.equal(
          (await rows(db, 'SELECT id FROM bulk_approval_receipts')).length,
          1,
        );
        await assert.rejects(
          store.confirm(context, { ...request, confirmPartial: true }),
          /conflict/,
        );
        allowed = false;
        await assert.rejects(store.confirm(context, request), /not-authorized/);
        allowed = true;
        await db.query(
          'UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',
          [familyId],
        );
        await assert.rejects(store.confirm(context, request), /not-authorized/);
        await db.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1', [
          familyId,
        ]);
        const backup = await db.dumpDataDir('gzip');
        const restored = new PGlite({ loadDataDir: backup });
        try {
          const restarted = new PostgresBulkApprovalStore(
            runner(restored),
            new BulkApprovalPreview(key, ttl),
            admission,
          );
          assert.deepEqual(await restarted.confirm(context, request), result);
        } finally {
          await restored.close();
        }
        await assert.rejects(
          db.query(
            'UPDATE bulk_approval_receipts SET result=result WHERE id=$1',
            [result.requestId],
          ),
          /immutable/,
        );
      },
    );
    await t.test(
      'database rejects malformed and non-ID receipt payloads',
      async () => {
        for (const invalid of [
          { approvedItemIds: ['raw transcript'] },
          { approvedItemIds: [items[0].id, items[0].id] },
          {
            approvedItemIds: [items[0].id],
            alreadyApprovedItemIds: [items[0].id],
          },
          { requestId: null },
          { excluded: [{ id: items[0].id, reason: 'private reason' }] },
          { executionIds: [randomUUID()] },
        ]) {
          const id = randomUUID();
          const result = {
            requestId: id,
            approvedItemIds: [],
            alreadyApprovedItemIds: [],
            excluded: [],
            executionIds: [],
            ...invalid,
          };
          await assert.rejects(
            db.query(
              'INSERT INTO bulk_approval_receipts(id,meeting_id,actor_id,request_hash,request_digest,result) VALUES($1,$2,$3,$4,$5,$6::jsonb)',
              [
                id,
                f.meetingId,
                actorId,
                'e'.repeat(64),
                'd'.repeat(64),
                JSON.stringify(result),
              ],
            ),
            { code: '23514' },
          );
        }
      },
    );
  } finally {
    await db.close();
  }
});

const {
  PostgresExportDownloadStore,
} = require('../../libs/meetings/src/infrastructure/export/postgres-export-download.store.ts');
test('export delivery audit is creator-scoped and rechecks current purpose, artifact, session and expiry', async (t) => {
  const db = await legacyDatabase();
  try {
    const actorId = randomUUID(),
      familyId = randomUUID(),
      departmentId = randomUUID(),
      meetingId = randomUUID();
    const contentSha256 = 'a'.repeat(64),
      byteSize = '42';
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic creator','MEMBER','unusable',clock_timestamp())",
        [actorId, actorId + '@example.invalid'],
      );
      await tx.query(
        "INSERT INTO departments(id,kind,status) VALUES($1,'TECH','ACTIVE')",
        [departmentId],
      );
      await tx.query(
        "INSERT INTO department_memberships(id,department_id,user_id,role) VALUES($1,$2,$3,'MEMBER')",
        [randomUUID(), departmentId, actorId],
      );
      await tx.query(
        "INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'TECH',$2,'PRIVATE','Synthetic meeting',$3,$3)",
        [meetingId, departmentId, actorId],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',true)",
        [meetingId, actorId],
      );
      await tx.query(
        "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",
        [familyId, actorId],
      );
    });
    async function createExport({
      kind = 'TRANSCRIPT',
      status = 'READY',
      seconds = 60,
      storageRef,
    } = {}) {
      const id = randomUUID();
      await db.query(
        "INSERT INTO export_requests(id,meeting_id,requester_id,idempotency_key,kind,format,status,expires_at,storage_key,content_type,byte_size,content_sha256) VALUES($1,$2,$3,$1::uuid::text,$4,'JSON',$5,clock_timestamp()+$6::int*INTERVAL '1 second',$7,'application/json',42,$8)",
        [
          id,
          meetingId,
          actorId,
          kind,
          status,
          seconds,
          storageRef ?? id,
          contentSha256,
        ],
      );
      return id;
    }
    const exportId = await createExport();
    const context = { actorId, familyId, tokenVersion: 0, exportId };
    const artifact = { byteSize, contentSha256 };
    let authorized = true,
      slow = false,
      calls = 0;
    const admission = {
      async verifyCurrentSource(read, actor, facts) {
        calls++;
        assert.equal(read.$executeRaw, undefined);
        assert.equal(actor.actorId, actorId);
        assert.equal(facts.meetingId, meetingId);
        assert.equal(facts.visibility, 'PRIVATE');
        assert.equal(facts.departmentId, departmentId);
        assert.equal(facts.storageRef, actor.exportId);
        if (slow) await read.$queryRaw`SELECT pg_sleep(1.15)`;
        return authorized;
      },
    };
    const store = new PostgresExportDownloadStore(runner(db), admission);
    const audits = () =>
      rows(
        db,
        'SELECT id,export_id,meeting_id,requester_id FROM export_download_audit ORDER BY id',
      );
    await t.test(
      'wrong identity, artifact hash, byte size and not-ready exports are refused',
      async () => {
        for (const input of [
          { ...context, actorId: randomUUID() },
          { ...context, familyId: randomUUID() },
          { ...context, tokenVersion: 1 },
          { ...context, exportId: randomUUID() },
          { ...context, exportId: await createExport({ status: 'QUEUED' }) },
          { ...context, exportId: await createExport({ seconds: -1 }) },
        ])
          assert.equal(await store.authorizeAndAudit(input, artifact), null);
        assert.equal(
          await store.authorizeAndAudit(context, {
            ...artifact,
            contentSha256: 'b'.repeat(64),
          }),
          null,
        );
        assert.equal(
          await store.authorizeAndAudit(context, {
            ...artifact,
            byteSize: '41',
          }),
          null,
        );
        const bad = await createExport({ storageRef: '../unsafe' });
        await assert.rejects(
          store.authorizeAndAudit({ ...context, exportId: bad }, artifact),
          /corrupt/,
        );
        assert.equal(calls, 0);
        assert.deepEqual(await audits(), []);
      },
    );
    await t.test(
      'revoked membership, transcript grant, session or purpose cannot be replaced by administrative access',
      async () => {
        await db.query("UPDATE users SET role='OWNER' WHERE id=$1", [actorId]);
        await db.query(
          'UPDATE department_memberships SET revoked_at=clock_timestamp() WHERE user_id=$1',
          [actorId],
        );
        assert.equal(await store.authorizeAndAudit(context, artifact), null);
        await db.query(
          'UPDATE department_memberships SET revoked_at=NULL WHERE user_id=$1',
          [actorId],
        );
        await db.query(
          'UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',
          [meetingId, actorId],
        );
        assert.equal(await store.authorizeAndAudit(context, artifact), null);
        await db.query(
          'UPDATE meeting_access SET can_read_transcript=true WHERE meeting_id=$1 AND user_id=$2',
          [meetingId, actorId],
        );
        await db.query(
          'UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',
          [familyId],
        );
        assert.equal(await store.authorizeAndAudit(context, artifact), null);
        await db.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1', [
          familyId,
        ]);
        await db.query('UPDATE users SET is_active=false WHERE id=$1', [
          actorId,
        ]);
        assert.equal(await store.authorizeAndAudit(context, artifact), null);
        await db.query('UPDATE users SET is_active=true WHERE id=$1', [
          actorId,
        ]);
        authorized = false;
        assert.equal(await store.authorizeAndAudit(context, artifact), null);
        authorized = true;
        assert.deepEqual(await audits(), []);
      },
    );
    await t.test(
      'expiry is rechecked after source verification and audit failure is not authorization',
      async () => {
        const short = await createExport({ seconds: 1 });
        slow = true;
        assert.equal(
          await store.authorizeAndAudit(
            { ...context, exportId: short },
            artifact,
          ),
          null,
        );
        slow = false;
        const base = runner(db);
        const failing = new PostgresExportDownloadStore(
          {
            ...base,
            $transaction: (work) =>
              base.$transaction((tx) =>
                work({
                  ...tx,
                  $executeRaw: () =>
                    Promise.reject(new Error('synthetic-audit-unavailable')),
                }),
              ),
          },
          admission,
        );
        await assert.rejects(
          failing.authorizeAndAudit(context, artifact),
          /synthetic-audit-unavailable/,
        );
        assert.deepEqual(await audits(), []);
      },
    );
    await t.test(
      'each authorized delivery receives a committed, immutable audit row',
      async () => {
        const first = await store.authorizeAndAudit(context, artifact),
          second = await store.authorizeAndAudit(context, artifact);
        assert(first && second);
        assert.notEqual(first.auditId, second.auditId);
        assert.equal(first.exportId, exportId);
        assert.equal(first.storageRef, exportId);
        assert.equal(first.contentSha256, contentSha256);
        assert.equal(first.byteSize, byteSize);
        assert.equal((await audits()).length, 2);
        for (const row of await audits())
          assert.deepEqual(
            { ...row, id: null },
            {
              id: null,
              export_id: exportId,
              meeting_id: meetingId,
              requester_id: actorId,
            },
          );
        await assert.rejects(
          db.query('DELETE FROM export_download_audit WHERE id=$1', [
            first.auditId,
          ]),
          /append only/,
        );
      },
    );
    await t.test(
      'local byte delivery commits audit and refuses a corrupted artifact',
      async () => {
        const { mkdtemp, writeFile, rm } = require('node:fs/promises');
        const { tmpdir } = require('node:os');
        const { createHash } = require('node:crypto');
        const {
          LocalAuditedExportDelivery,
        } = require('../../libs/meetings/src/infrastructure/export/local-audited-export-delivery.ts');
        const directory = await mkdtemp(path.join(tmpdir(), 'mw-delivery-db-'));
        try {
          const id = randomUUID();
          const bytes = Buffer.from('synthetic protected export');
          const digest = createHash('sha256').update(bytes).digest('hex');
          await db.query(
            "INSERT INTO export_requests(id,meeting_id,requester_id,idempotency_key,kind,format,status,expires_at,storage_key,content_type,byte_size,content_sha256) VALUES($1,$2,$3,$1::uuid::text,'TRANSCRIPT','JSON','READY',clock_timestamp()+INTERVAL '1 minute',$1::uuid::text,'application/json',$4,$5)",
            [id, meetingId, actorId, bytes.length, digest],
          );
          const file = path.join(directory, id);
          await writeFile(file, bytes);
          const delivery = new LocalAuditedExportDelivery({
            rootDirectory: directory,
            maxBytes: 1024,
            audit: store,
          });
          const actor = { ...context, exportId: id };
          const result = await delivery.deliver(actor);
          assert.deepEqual(Buffer.from(result.bytes), bytes);
          const [record] = await rows(
            db,
            'SELECT export_id FROM export_download_audit WHERE id=$1',
            [result.metadata.auditId],
          );
          assert.equal(record.export_id, id);
          const count = (await audits()).length;
          await writeFile(file, 'tampered');
          assert.equal(await delivery.deliver(actor), null);
          assert.equal((await audits()).length, count);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
    await t.test(
      'explicit expiry transitions only due READY rows without changing artifact metadata or audit',
      async () => {
        const {
          PostgresExportExpiryStore,
        } = require('../../libs/meetings/src/infrastructure/export/postgres-export-expiry.store.ts');
        const expiry = new PostgresExportExpiryStore(runner(db));
        const due = await createExport({ seconds: -1 });
        const future = await createExport({ seconds: 60 });
        const queued = await createExport({ status: 'QUEUED', seconds: -1 });
        const failed = await createExport({ status: 'FAILED', seconds: -1 });
        const snapshot = (id) =>
          rows(db, 'SELECT * FROM export_requests WHERE id=$1', [id]);
        const [before] = await snapshot(due);
        const auditsBefore = await audits();
        for (const id of [future, queued, failed, randomUUID()]) {
          const old = await snapshot(id);
          assert.equal(await expiry.expireIfDue(id), 'NOT_DUE_OR_MISSING');
          assert.deepEqual(await snapshot(id), old);
        }
        assert.equal(await expiry.expireIfDue(due), 'EXPIRED');
        assert.deepEqual(await snapshot(due), [
          { ...before, status: 'EXPIRED' },
        ]);
        assert.equal(await expiry.expireIfDue(due), 'NOT_DUE_OR_MISSING');
        assert.equal(
          await store.authorizeAndAudit(
            { ...context, exportId: due },
            artifact,
          ),
          null,
        );
        assert.deepEqual(await audits(), auditsBefore);
        await assert.rejects(
          expiry.expireIfDue('../invalid'),
          /identity-invalid/,
        );
      },
    );
  } finally {
    await db.close();
  }
});

test('encrypted failure reason binds to exact attempt and version and settles without plaintext', async (t) => {
  const { randomBytes } = require('node:crypto');
  const {
    AnalysisFailureEnvelope,
  } = require('../../libs/meetings/src/infrastructure/analysis/analysis-failure-envelope.ts');
  const {
    PostgresAnalysisFailureReasonStore,
  } = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-failure-reason.store.ts');
  const {
    PostgresAnalysisFailureSettlementStore,
  } = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-failure-settlement.store.ts');
  const db = await legacyDatabase();
  try {
    for (const name of versions) {
      if (name >= migration) await db.exec(sql(name));
    }
    const key = randomBytes(32);
    let current = 'v1';
    const keys = new Map([['v1', key]]);
    const envelope = new AnalysisFailureEnvelope(
      {
        activeVersion: () => current,
        keyFor: (version) => keys.get(version),
      },
      1024,
    );
    const store = new PostgresAnalysisFailureReasonStore(runner(db), envelope);
    const f = await seed(db);
    const request = await claim(db, f);
    const identity = {
      runId: request.runId,
      attemptId: request.attemptId,
      expectedVersion: request.expectedVersion,
    };
    const reason = 'synthetic confidential failure';
    let reasonRef;
    let record;
    await t.test('refuses stale or foreign attempts and persists only an authenticated envelope', async () => {
      assert.equal(await store.saveReason({ ...identity, expectedVersion: 1 }, reason), null);
      assert.equal(await store.saveReason({ ...identity, attemptId: randomUUID() }, reason), null);
      await assert.rejects(store.saveReason(identity, ''), /unavailable/);
      await assert.rejects(store.saveReason(identity, 'x'.repeat(1025)), /unavailable/);
      reasonRef = await store.saveReason(identity, reason);
      assert.equal(typeof reasonRef, 'string');
      assert.equal(await store.saveReason(identity, reason), reasonRef);
      await assert.rejects(store.saveReason(identity, 'different'), /conflict/);
      [record] = await rows(db, 'SELECT id,encrypted_reason FROM analysis_failure_contents WHERE run_id=$1', [f.runId]);
      assert.equal(record.id, reasonRef);
      assert(!JSON.stringify(record).includes(reason));
      assert.equal(envelope.open(record.encrypted_reason, { ...identity, reasonRef }), reason);
      for (const binding of [
        { ...identity, reasonRef: randomUUID() },
        { ...identity, reasonRef, runId: randomUUID() },
        { ...identity, reasonRef, attemptId: randomUUID() },
        { ...identity, reasonRef, expectedVersion: 1 },
      ]) assert.throws(() => envelope.open(record.encrypted_reason, binding), /unavailable/);
    });
    await t.test('key rotation and tampering fail closed without leaking content', async () => {
      const binding = { ...identity, reasonRef };
      current = 'v2';
      keys.set('v2', randomBytes(32));
      assert.equal(envelope.open(record.encrypted_reason, binding), reason);
      keys.delete('v1');
      assert.equal(await store.verify(runner(db), binding), false);
      keys.set('v1', key);
      assert.equal(await store.verify(runner(db), binding), true);
      const changed = { ...record.encrypted_reason, tag: Buffer.alloc(16).toString('base64') };
      assert.throws(() => envelope.open(changed, binding), /unavailable/);
      assert.throws(() => envelope.open({ ...record.encrypted_reason, plaintext: reason }, binding), /unavailable/);
      await assert.rejects(db.query('UPDATE analysis_failure_contents SET encrypted_reason=$2::jsonb WHERE id=$1', [reasonRef, JSON.stringify(changed)]), /immutable/);
    });
    await t.test('foreign ciphertext copied into a valid row cannot settle another run', async () => {
      const other = await seed(db);
      const claimOther = await claim(db, other);
      const forged = randomUUID();
      await db.query(
        'INSERT INTO analysis_failure_contents(id,run_id,attempt_id,expected_version,encrypted_reason) VALUES($1,$2,$3,$4,$5::jsonb)',
        [forged, other.runId, other.attemptId, claimOther.expectedVersion, JSON.stringify(record.encrypted_reason)],
      );
      const settle = new PostgresAnalysisFailureSettlementStore(runner(db), store);
      await assert.rejects(settle.settleRun({ ...claimOther, outcome: 'FAILED', failureReason: forged }), /reference-unverified/);
      await assertUnsettled(db, other);
    });
    await t.test('commits FAILED only after concrete cryptographic verification', async () => {
      const settle = new PostgresAnalysisFailureSettlementStore(runner(db), store);
      const result = await settle.settleRun({ ...identity, outcome: 'FAILED', failureReason: reasonRef });
      assert.equal(result.settled, true);
      assert.equal(await store.saveReason(identity, reason), null);
      assert.deepEqual(await rows(db, 'SELECT state,failure_reason_encrypted_ref FROM analysis_runs WHERE id=$1', [f.runId]), [{ state: 'FAILED', failure_reason_encrypted_ref: reasonRef }]);
      assert.deepEqual(await rows(db, 'SELECT id FROM outbox_events WHERE aggregate_id=$1', [f.runId]), []);
    });
  } finally {
    await db.close();
  }
});

test('durable export execution fences READY and FAILED by current attempt and source', async (t) => {
  const { PostgresExportExecutionStore } = require('../../libs/meetings/src/infrastructure/export/postgres-export-execution.store.ts');
  const db = await legacyDatabase();
  try {
    for (const name of versions) if (name >= migration) await db.exec(sql(name));
    const actorId = randomUUID(), departmentId = randomUUID(), meetingId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query("INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic creator','MEMBER','unusable',clock_timestamp())", [actorId, actorId + '@example.invalid']);
      await tx.query("INSERT INTO departments(id,kind,status) VALUES($1,'TECH','ACTIVE')", [departmentId]);
      await tx.query("INSERT INTO department_memberships(id,department_id,user_id,role) VALUES($1,$2,$3,'MEMBER')", [randomUUID(),departmentId,actorId]);
      await tx.query("INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'TECH',$2,'PRIVATE','Synthetic meeting',$3,$3)", [meetingId,departmentId,actorId]);
      await tx.query("INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'MEETING_ADMIN',true)", [meetingId,actorId]);
    });
    const job = async () => {
      const exportId = randomUUID();
      await db.query("INSERT INTO export_requests(id,meeting_id,requester_id,idempotency_key,kind,format) VALUES($1,$2,$3,$1::uuid::text,'ANALYSIS','JSON')", [exportId,meetingId,actorId]);
      return { exportId, attemptId: randomUUID() };
    };
    const view = async (input) => (await rows(db,'SELECT status,storage_key,content_type,byte_size::text AS byte_size,content_sha256 FROM export_requests WHERE id=$1',[input.exportId]))[0];
    let current = 'a'.repeat(64), allowed = true, rejected = false, slow = false;
    const admission = {
      async readCurrentSource(read, context) {
        assert.equal(read.$executeRaw, undefined);
        assert.equal(context.requesterId, actorId);
        assert.equal(context.meetingId, meetingId);
        if (slow) await read.$queryRaw`SELECT pg_sleep(1.1)`;
        return allowed ? { fingerprint: current, sourceItems: [{ id: 'synthetic-item', status: rejected ? 'REJECTED' : 'APPROVED' }] } : null;
      },
    };
    const store = new PostgresExportExecutionStore(runner(db),admission,60);
    const command = (attempt, overrides = {}) => ({
      ...attempt, sourceFingerprint: 'a'.repeat(64),
      artifact: {byteSize:'42',contentSha256:'b'.repeat(64)},
      expiresAt: new Date(Date.now()+60_000).toISOString(), ...overrides,
    });
    await t.test('claim denies unapproved sources and fences the claimed export', async () => {
      const attempt = await job();
      allowed = false;
      assert.equal(await store.claim(attempt),null);
      allowed = true;
      rejected = true;
      assert.equal(await store.claim(attempt),null);
      rejected = false;
      assert.equal((await view(attempt)).status,'QUEUED');
      assert.equal((await store.claim(attempt)).sourceFingerprint,current);
      assert.equal(await store.claim({...attempt,attemptId:randomUUID()}),null);
      assert.equal((await view(attempt)).status,'RUNNING');
      assert.equal(await store.ready(command({...attempt,attemptId:randomUUID()})),false);
      assert.equal(await store.failKnown({...attempt,attemptId:randomUUID()}),false);
      assert.equal(await store.ready(command(attempt,{sourceFingerprint:'c'.repeat(64)})),false);
      current = 'c'.repeat(64);
      assert.equal(await store.ready(command(attempt)),false);
      current = 'a'.repeat(64);
      rejected = true;
      assert.equal(await store.ready(command(attempt)),false);
      rejected = false;
      allowed = false;
      assert.equal(await store.ready(command(attempt)),false);
      allowed = true;
      assert.equal(await store.ready(command(attempt,{expiresAt:new Date(Date.now()-1000).toISOString()})),false);
      assert.equal((await view(attempt)).status,'RUNNING');
      assert.equal(await store.ready(command(attempt)),true);
      assert.deepEqual(await view(attempt),{status:'READY',storage_key:attempt.exportId,content_type:'application/json',byte_size:'42',content_sha256:'b'.repeat(64)});
      assert.equal(await store.ready(command(attempt)),false);
      assert.equal(await store.failKnown(attempt),false);
      await assert.rejects(db.query('UPDATE export_execution_attempts SET source_fingerprint=$2 WHERE export_id=$1',[attempt.exportId,'d'.repeat(64)]),/immutable/);
    });
    await t.test('lease expiry during source recheck never publishes an artifact or reclaims work',async () => {
      const attempt = await job();
      const short = new PostgresExportExecutionStore(runner(db),admission,1);
      assert(await short.claim(attempt));
      slow = true;
      assert.equal(await short.ready(command(attempt)),false);
      slow = false;
      assert.equal(await short.failKnown(attempt),false);
      assert.equal(await store.claim({...attempt,attemptId:randomUUID()}),null);
      assert.deepEqual(await view(attempt),{status:'RUNNING',storage_key:null,content_type:null,byte_size:null,content_sha256:null});
    });
    await t.test('a known failure is terminal and never publishes artifact metadata',async () => {
      const attempt = await job();
      assert(await store.claim(attempt));
      assert.equal(await store.failKnown(attempt),true);
      assert.equal(await store.failKnown(attempt),false);
      assert.equal(await store.ready(command(attempt)),false);
      assert.deepEqual(await view(attempt),{status:'FAILED',storage_key:null,content_type:null,byte_size:null,content_sha256:null});
    });
    await t.test('a failed claim update rolls back the durable attempt',async () => {
      const attempt = await job();
      const base = runner(db);
      let writes = 0;
      const failing = new PostgresExportExecutionStore({
        ...base,
        $transaction: (work) => base.$transaction(tx=>work({...tx,$executeRaw:(q,...v)=>++writes===2?Promise.reject(new Error('synthetic-update-failure')):tx.$executeRaw(q,...v)})),
      },admission,60);
      await assert.rejects(failing.claim(attempt),/synthetic-update-failure/);
      assert.equal((await view(attempt)).status,'QUEUED');
      assert.deepEqual(await rows(db,'SELECT export_id FROM export_execution_attempts WHERE export_id=$1',[attempt.exportId]),[]);
      assert(await store.claim(attempt));
    });

    await t.test('fenced worker binds real rendered bytes to the committed source and never settles unknown effects', async () => {
      const {createHash} = require('node:crypto');
      const {ExportJsonCsvRenderer} = require('../../libs/meetings/src/application/export-json-csv-renderer.ts');
      const {FencedExportGeneration,ExportSourceCommitment} = require('../../libs/meetings/src/infrastructure/export/fenced-export-generation.ts');
      const commitment = new ExportSourceCommitment(Buffer.alloc(32,13));
      const snapshot = {snapshotFingerprint:'e'.repeat(64),rows:[{title:'synthetic row',count:1}]};
      let loaded = snapshot, mode = 'VERIFIED', published = 0, artifactBytes;
      const execution = new PostgresExportExecutionStore(runner(db), {
        readCurrentSource: async (_read,context) => ({
          fingerprint: commitment.bind(context,snapshot).fingerprint,
          sourceItems:[{id:'synthetic-item',status:'APPROVED'}],
        }),
      },60);
      const worker = new FencedExportGeneration(
        execution,
        {load:async()=>loaded},
        commitment,
        new ExportJsonCsvRenderer(),
        {publish:async (_claim,bytes)=>{
          published++;
          artifactBytes=Buffer.from(bytes);
          if(mode==='THROW') throw Error('synthetic ambiguous storage effect');
          if(!['VERIFIED','MISMATCH','FOREIGN'].includes(mode))return {outcome:mode};
          return {outcome:'VERIFIED',exportId:_claim.exportId,storageRef:mode==='FOREIGN'?randomUUID():_claim.exportId,artifact:{
            byteSize:String(bytes.byteLength),
            contentSha256:mode==='MISMATCH'?'0'.repeat(64):createHash('sha256').update(bytes).digest('hex'),
          }};
        }},
      );
      const execute=async(input)=>worker.execute({...input,expiresAt:new Date(Date.now()+60_000).toISOString()});
      const good=await job();
      assert.equal(await execute(good),'READY');
      assert.deepEqual(JSON.parse(artifactBytes.toString()),snapshot.rows);
      assert.equal((await view(good)).content_sha256,createHash('sha256').update(artifactBytes).digest('hex'));
      assert.equal(await execute(good),'NOT_CLAIMED');
      assert.equal(published,1);
      loaded={...snapshot,rows:[{title:'changed synthetic row',count:1}]};
      const changed=await job();
      assert.equal(await execute(changed),'FAILED');
      assert.equal((await view(changed)).status,'FAILED');
      assert.equal(published,1);
      loaded=snapshot;
      for (const outcome of ['UNKNOWN_EFFECT','MISMATCH','FOREIGN','THROW']) {
        mode=outcome;
        const unknown=await job();
        assert.equal(await execute(unknown),'RECONCILIATION_REQUIRED');
        assert.equal((await view(unknown)).status,'RUNNING');
        assert.equal((await view(unknown)).storage_key,null);
      }
      mode='DECLINED';
      const declined=await job();
      assert.equal(await execute(declined),'FAILED');
      assert.equal((await view(declined)).status,'FAILED');
    });

    await t.test('encrypted delivery preauthorizes, authenticates durable bytes and rechecks revocation before audit', async () => {
      const {mkdtemp,rm,readFile} = require('node:fs/promises');
      const {tmpdir} = require('node:os');
      const {createHash} = require('node:crypto');
      const {EncryptedLocalExportStore} = require('../../libs/meetings/src/infrastructure/export/encrypted-local-export-store.ts');
      const {EncryptedAuditedExportDelivery} = require('../../libs/meetings/src/infrastructure/export/encrypted-audited-export-delivery.ts');
      const familyId = randomUUID();
      await db.query("INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",[familyId,actorId]);
      const input = await job();
      const claim = await store.claim(input);
      assert(claim);
      const directory = await mkdtemp(path.join(tmpdir(),'mw-encrypted-delivery-'));
      try {
        const key = Buffer.alloc(32,23);
        const storage = new EncryptedLocalExportStore({rootDirectory:directory,maxBytes:1024,keys:{activeVersion:()=> 'test-v1',keyFor:()=>key}});
        const bytes = Buffer.from('synthetic encrypted delivery');
        const written = await storage.publish(claim,bytes);
        assert.equal(written.outcome,'VERIFIED');
        assert.equal(await store.ready(command(input,{artifact:written.artifact})),true);
        assert(!(await readFile(path.join(directory,input.exportId),'utf8')).includes(bytes.toString()));
        let permitted = false, reads = 0, revoke = false;
        const audit = new PostgresExportDownloadStore(runner(db),{
          async verifyCurrentSource(_read,actor,facts) {
            assert.equal(actor.actorId,actorId);
            assert.deepEqual(facts.execution,claim);
            return permitted;
          },
        });
        const delivery = new EncryptedAuditedExportDelivery(audit,{
          async read(binding) {
            reads++;
            const plaintext = await storage.read(binding);
            if(revoke) await db.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',[familyId]);
            return plaintext;
          },
        });
        const actor = {actorId,familyId,tokenVersion:0,exportId:input.exportId};
        const count = async()=> (await rows(db,'SELECT id FROM export_download_audit WHERE export_id=$1',[input.exportId])).length;
        assert.equal(await delivery.deliver(actor),null);
        assert.equal(reads,0);
        permitted=true;
        const result=await delivery.deliver(actor);
        assert.deepEqual(Buffer.from(result.bytes),bytes);
        assert.equal(result.metadata.contentSha256,createHash('sha256').update(bytes).digest('hex'));
        assert.equal(await count(),1);
        revoke=true;
        assert.equal(await delivery.deliver(actor),null);
        assert.equal(await count(),1);
        const before=reads;
        assert.equal(await delivery.deliver(actor),null);
        assert.equal(reads,before);
      } finally {
        await rm(directory,{recursive:true,force:true});
      }
    });

    await t.test('composed protected export generates encrypted bytes and delivers only the current authorized source', async () => {
      const {mkdtemp,rm,readFile} = require('node:fs/promises');
      const {tmpdir} = require('node:os');
      const {composeProtectedExportCore} = require('../../libs/meetings/src/infrastructure/export/protected-export-core.ts');
      const familyId = randomUUID();
      await db.query("INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",[familyId,actorId]);
      const directory = await mkdtemp(path.join(tmpdir(),'mw-protected-core-'));
      try {
        const key = Buffer.alloc(32,29);
        const snapshot = {snapshotFingerprint:'f'.repeat(64),meetingKind:'TECH',rows:[{title:'synthetic protected content'}],sourceItems:[{id:'synthetic-item',status:'APPROVED'}]};
        let currentSnapshot = snapshot, generationAllowed = true, downloadAllowed = true;
        const calls = [];
        const core = composeProtectedExportCore({
          runner:runner(db),
          source:{
            async readAuthorizedSnapshot(read,context,purpose,actor) {
              assert.equal(read.$executeRaw,undefined);
              assert.equal(context.meetingId,meetingId);
              assert.equal(context.requesterId,actorId);
              calls.push(purpose);
              if(purpose==='DOWNLOAD') {
                assert.equal(actor.familyId,familyId);
                if(!downloadAllowed)return null;
              } else if(!generationAllowed)return null;
              return currentSnapshot;
            },
          },
          commitmentKey:Buffer.alloc(32,31),
          leaseSeconds:60,
          storage:{rootDirectory:directory,maxBytes:1024,keys:{activeVersion:()=> 'test-v1',keyFor:()=>key}},
        });
        const input = await job();
        const actor = {actorId,familyId,tokenVersion:0,exportId:input.exportId};
        const execute = (item) => core.generation.execute({...item,expiresAt:new Date(Date.now()+60_000).toISOString()});
        generationAllowed=false;
        assert.equal(await execute(input),'NOT_CLAIMED');
        generationAllowed=true;
        assert.equal(await execute(input),'READY');
        assert.deepEqual(calls,['GENERATE','GENERATE','GENERATE','GENERATE']);
        assert(!(await readFile(path.join(directory,input.exportId),'utf8')).includes('synthetic protected content'));
        const count=async()=> (await rows(db,'SELECT id FROM export_download_audit WHERE export_id=$1',[input.exportId])).length;
        const result=await core.delivery.deliver(actor);
        assert.deepEqual(JSON.parse(Buffer.from(result.bytes).toString()),snapshot.rows);
        assert.equal(await count(),1);
        downloadAllowed=false;
        assert.equal(await core.delivery.deliver(actor),null);
        downloadAllowed=true;
        currentSnapshot={...snapshot,rows:[{title:'changed content'}]};
        assert.equal(await core.delivery.deliver(actor),null);
        currentSnapshot={...snapshot,sourceItems:[{id:'synthetic-item',status:'REJECTED'}]};
        assert.equal(await core.delivery.deliver(actor),null);
        currentSnapshot={...snapshot,snapshotFingerprint:'1'.repeat(64)};
        assert.equal(await core.delivery.deliver(actor),null);
        assert.equal(await count(),1);
        currentSnapshot=snapshot;
        assert(await core.delivery.deliver(actor));
        assert.equal(await count(),2);
        assert.equal(await execute(input),'NOT_CLAIMED');
        const denied=await job();
        const callsBefore=calls.length;
        await db.query('UPDATE department_memberships SET revoked_at=clock_timestamp() WHERE department_id=$1 AND user_id=$2',[departmentId,actorId]);
        assert.equal(await execute(denied),'NOT_CLAIMED');
        assert.equal(await core.delivery.deliver(actor),null);
        assert.equal(calls.length,callsBefore);
        await db.query('UPDATE department_memberships SET revoked_at=NULL WHERE department_id=$1 AND user_id=$2',[departmentId,actorId]);
        await db.query('UPDATE users SET is_active=false WHERE id=$1',[actorId]);
        assert.equal(await execute(denied),'NOT_CLAIMED');
        assert.equal(await core.delivery.deliver(actor),null);
        assert.equal(calls.length,callsBefore);
        await db.query('UPDATE users SET is_active=true WHERE id=$1',[actorId]);
        currentSnapshot={...snapshot,meetingKind:'SALES'};
        assert.equal(await execute(denied),'NOT_CLAIMED');
        assert.equal(await core.delivery.deliver(actor),null);
        currentSnapshot=snapshot;
        assert.equal(await count(),2);
        assert.equal(await execute(denied),'READY');
      } finally {
        await rm(directory,{recursive:true,force:true});
      }
    });

    await t.test('pinned transcript reader authenticates actual encrypted revision members', async () => {
      const {createHash}=require('node:crypto');
      const {TranscriptEnvelope}=require('../../libs/meetings/src/infrastructure/transcript-envelope.ts');
      const {PostgresTranscriptExportSnapshot}=require('../../libs/meetings/src/infrastructure/export/postgres-transcript-export-snapshot.ts');
      const digest=(value)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const key=Buffer.alloc(32,41);
      const encryption=new TranscriptEnvelope({activeVersion:()=> 'synthetic-v1',keyFor:()=>key});
      const botId=randomUUID(),eventId=randomUUID(),segmentId=randomUUID(),transcriptId=randomUUID();
      const text='synthetic transcript plaintext';
      const event={kind:'SEGMENT',segment:{ordinal:0,startMs:0,endMs:10,contentHash:'a'.repeat(64),textEncryptedRef:eventId,text}};
      const encrypted=encryption.seal(JSON.stringify(event),{recordId:eventId,purpose:'transcript-inbox',meetingId,botSessionId:botId});
      let snapshotHash;
      await db.transaction(async tx=>{
        await tx.exec('SET CONSTRAINTS ALL DEFERRED');
        await tx.query('INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,0)',[botId,meetingId]);
        await tx.query("INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'synthetic',$1::uuid::text,clock_timestamp(),'test',$4::jsonb)",[eventId,meetingId,botId,JSON.stringify(encrypted)]);
        const [stored]=await rows(tx,'SELECT encrypted_event FROM transcript_inbox WHERE id=$1',[eventId]);
        const contentHash=digest(stored.encrypted_event);
        snapshotHash=digest([{id:segmentId,eventId,ordinal:0,contentHash,startMs:'0',endMs:'10'}]);
        await tx.query('INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,10,$5,$5)',[segmentId,meetingId,botId,eventId,contentHash]);
        await tx.query("INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",[transcriptId,meetingId,botId,snapshotHash]);
        await tx.query('INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',[transcriptId,meetingId,segmentId]);
      });
      const reader=new PostgresTranscriptExportSnapshot(encryption,4096);
      const pin={meetingId,transcriptId,revision:1,snapshotHash};
      const read=(input=pin,adapter=reader)=>runner(db).$transaction(tx=>adapter.read(tx,input));
      const result=await read();
      assert.deepEqual(result.rows,[{segmentId,ordinal:0,startMs:0,endMs:10,text}]);
      assert.match(result.snapshotFingerprint,/^[a-f0-9]{64}$/);
      assert.equal((await read()).snapshotFingerprint,result.snapshotFingerprint);
      assert.equal(await read({...pin,revision:2}),null);
      assert.equal(await read({...pin,snapshotHash:'f'.repeat(64)}),null);
      assert.equal(await read({...pin,meetingId:randomUUID()}),null);
      const wrongKeys=new TranscriptEnvelope({activeVersion:()=> 'synthetic-v1',keyFor:()=>Buffer.alloc(32,42)});
      await assert.rejects(read(pin,new PostgresTranscriptExportSnapshot(wrongKeys,4096)),/unavailable/);
      await assert.rejects(read(pin,new PostgresTranscriptExportSnapshot(encryption,1)),/unavailable/);
      const {mkdtemp,rm,readFile}=require('node:fs/promises');
      const {tmpdir}=require('node:os');
      const {TranscriptProtectedExportSource}=require('../../libs/meetings/src/infrastructure/export/transcript-protected-export-source.ts');
      const {composeProtectedExportCore}=require('../../libs/meetings/src/infrastructure/export/protected-export-core.ts');
      const familyId=randomUUID(),exportId=randomUUID(),attemptId=randomUUID();
      await db.query("INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",[familyId,actorId]);
      await db.query("INSERT INTO export_requests(id,meeting_id,requester_id,idempotency_key,kind,format) VALUES($1,$2,$3,$1::uuid::text,'TRANSCRIPT','JSON')",[exportId,meetingId,actorId]);
      const directory=await mkdtemp(path.join(tmpdir(),'mw-transcript-export-'));
      try {
        let allowed=false,admittedPin={...pin,meetingKind:'TECH'},calls=0;
        const source=new TranscriptProtectedExportSource({
          async resolve(_read,context,purpose,actor) {
            calls++;
            assert.equal(context.exportId,exportId);
            if(purpose==='DOWNLOAD')assert.equal(actor.familyId,familyId);
            return allowed?admittedPin:null;
          },
        },reader);
        const core=composeProtectedExportCore({
          runner:runner(db),source,commitmentKey:Buffer.alloc(32,45),leaseSeconds:60,
          storage:{rootDirectory:directory,maxBytes:4096,keys:{activeVersion:()=> 'export-v1',keyFor:()=>Buffer.alloc(32,46)}},
        });
        const execute=()=>core.generation.execute({exportId,attemptId,expiresAt:new Date(Date.now()+60_000).toISOString()});
        const actor={actorId,familyId,tokenVersion:0,exportId};
        assert.equal(await execute(),'NOT_CLAIMED');
        allowed=true;
        assert.equal(await execute(),'READY');
        assert(!(await readFile(path.join(directory,exportId),'utf8')).includes(text));
        const delivered=await core.delivery.deliver(actor);
        assert.deepEqual(JSON.parse(Buffer.from(delivered.bytes).toString()),result.rows);
        const audits=async()=> (await rows(db,'SELECT id FROM export_download_audit WHERE export_id=$1',[exportId])).length;
        assert.equal(await audits(),1);
        allowed=false;
        assert.equal(await core.delivery.deliver(actor),null);
        allowed=true;
        admittedPin={...pin,meetingKind:'TECH',revision:2};
        assert.equal(await core.delivery.deliver(actor),null);
        admittedPin={...pin,meetingKind:'TECH'};
        const before=calls;
        await db.query('UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',[meetingId,actorId]);
        assert.equal(await core.delivery.deliver(actor),null);
        assert.equal(calls,before);
        assert.equal(await audits(),1);
        await db.query('UPDATE meeting_access SET can_read_transcript=true WHERE meeting_id=$1 AND user_id=$2',[meetingId,actorId]);
        assert(await core.delivery.deliver(actor));
        assert.equal(await audits(),2);
        const {PostgresTranscriptExportRequests}=require('../../libs/meetings/src/infrastructure/export/postgres-transcript-export-requests.ts');
        let permitted=false;
        const requests=new PostgresTranscriptExportRequests(runner(db),{
          async authorize(read,selected,requester,purpose,identity) {
            assert.equal(read.$executeRaw,undefined);
            assert.deepEqual(selected,pin);
            assert.equal(requester,actorId);
            if(purpose!=='GENERATE')assert.equal(identity.familyId,familyId);
            return permitted;
          },
        });
        const request={actorId,familyId,tokenVersion:0,pin,format:'JSON',idempotencyKey:randomUUID()};
        assert.equal(await requests.create(request),null);
        permitted=true;
        const created=await requests.create(request);
        assert.equal(created.created,true);
        await assert.rejects(requests.create({...request,format:'PDF',idempotencyKey:randomUUID()}),/transcript-export-request-invalid/);
        assert.deepEqual(await requests.create(request),{exportId:created.exportId,created:false});
        assert.equal(await requests.create({...request,format:'CSV'}),null);
        await assert.rejects(db.query('UPDATE transcript_export_pins SET revision=2 WHERE export_id=$1',[created.exportId]),/immutable/);
        const pinnedCore=composeProtectedExportCore({
          runner:runner(db),source:new TranscriptProtectedExportSource(requests,reader),commitmentKey:Buffer.alloc(32,45),leaseSeconds:60,
          storage:{rootDirectory:directory,maxBytes:4096,keys:{activeVersion:()=> 'export-v1',keyFor:()=>Buffer.alloc(32,46)}},
        });
        assert.equal(await pinnedCore.generation.execute({exportId:created.exportId,attemptId:randomUUID(),expiresAt:new Date(Date.now()+60_000).toISOString()}),'READY');
        assert.deepEqual(JSON.parse(Buffer.from((await pinnedCore.delivery.deliver({...actor,exportId:created.exportId})).bytes).toString()),result.rows);
        permitted=false;
        assert.equal(await requests.create(request),null);
        assert.equal(await pinnedCore.delivery.deliver({...actor,exportId:created.exportId}),null);
        const {composeProtectedTranscriptExportRuntime}=require('../../libs/meetings/src/infrastructure/export/protected-transcript-export-runtime.ts');
        let expiry=null;
        const runtime=composeProtectedTranscriptExportRuntime({
          runner:runner(db),
          authority:{authorize:async()=>permitted},
          transcriptEncryption:encryption,maxTranscriptBytes:4096,
          commitmentKey:Buffer.alloc(32,45),leaseSeconds:60,
          storage:{rootDirectory:directory,maxBytes:4096,keys:{activeVersion:()=> 'export-v1',keyFor:()=>Buffer.alloc(32,46)}},
          expiry:{expiresAt:async()=>expiry},
        });
        permitted=true;
        const work=await runtime.requests.create({...request,idempotencyKey:randomUUID()});
        assert.equal(await runtime.runTurn({exportId:work.exportId,expiresAt:'synthetic'}),'REFUSED');
        assert.equal(await runtime.runTurn({exportId:randomUUID()}),'REFUSED');
        assert.equal(await runtime.runTurn({exportId}),'REFUSED','legacy unpinned request');
        assert.equal(await runtime.runTurn({exportId:work.exportId}),'DEFER');
        assert.equal((await view(work)).status,'QUEUED');
        const {ProtectedTranscriptExportDispatcher}=require('../../libs/meetings/src/infrastructure/export/protected-transcript-export-dispatcher.ts');
        const offered=[];
        let unavailable=true;
        const dispatcher=new ProtectedTranscriptExportDispatcher(runner(db),{
          async add(name,data,options) {
            if(unavailable)throw Error('synthetic private marker');
            offered.push({name,data,options});
          },
        });
        await assert.rejects(dispatcher.dispatchPage(20),/protected-export-dispatch-unavailable/);
        unavailable=false;
        assert.deepEqual(await dispatcher.dispatchPage(20),{offered:1,next:null});
        assert.deepEqual(await dispatcher.dispatchPage(20),{offered:1,next:null});
        assert.deepEqual(offered.map(x=>x.data),[{exportId:work.exportId},{exportId:work.exportId}]);
        assert.equal(offered[0].options.jobId,offered[1].options.jobId);
        assert.equal(offered[0].options.removeOnFail,false);
        const {ProtectedTranscriptExportPump}=require('../../libs/meetings/src/infrastructure/export/protected-transcript-export-pump.ts');
        let pumpCalls=0,release;
        const pump=new ProtectedTranscriptExportPump({
          async dispatchPage(limit,cursor) {
            assert.equal(limit,1);
            pumpCalls++;
            if(pumpCalls===1){
              assert.equal(cursor,null);
              await new Promise(resolve=>{release=resolve});
              return {offered:1,next:{createdAt:new Date(0),exportId:work.exportId}};
            }
            assert.equal(cursor.exportId,work.exportId);
            if(pumpCalls===2)throw Error('synthetic queue outage');
            return {offered:0,next:null};
          },
        },{pageSize:1,intervalMs:60000},()=>{});
        const first=pump.runOnce();
        assert.equal(pump.runOnce(),first);
        await Promise.resolve();
        assert.equal(pumpCalls,1);
        release();
        assert.equal(await first,1);
        await assert.rejects(pump.runOnce(),/synthetic queue outage/);
        assert.equal(await pump.runOnce(),0);
        await pump.onModuleDestroy();
        await assert.rejects(pump.runOnce(),/protected-export-pump-stopped/);
        pump.onModuleInit();
        await Promise.resolve();
        assert.equal(pumpCalls,3);

        let releaseShutdown, shutdownCalls=0, shutdownDone=false;
        const draining=new ProtectedTranscriptExportPump({
          async dispatchPage() {
            shutdownCalls++;
            await new Promise(resolve=>{releaseShutdown=resolve});
            return {offered:1,next:null};
          },
        },{pageSize:1,intervalMs:60000},()=>{});
        draining.onModuleInit();
        draining.onModuleInit();
        await Promise.resolve();
        assert.equal(shutdownCalls,1);
        const stopping=draining.onModuleDestroy().then(()=>{shutdownDone=true;});
        await assert.rejects(draining.runOnce(),/protected-export-pump-stopped/);
        draining.onModuleInit();
        assert.equal(shutdownDone,false);
        releaseShutdown();
        await stopping;
        assert.equal(shutdownDone,true);
        await draining.onModuleDestroy();
        assert.equal(shutdownCalls,1);
        assert.equal((await view(work)).status,'QUEUED');

        expiry=new Date(Date.now()+60_000).toISOString();
        permitted=false;
        assert.equal(await runtime.runTurn({exportId:work.exportId}),'DEFER');
        permitted=true;
        assert.equal(await runtime.runTurn({exportId:work.exportId}),'ACK');
        assert.equal((await view(work)).status,'READY');
        const blocked=await runtime.requests.create({...request,idempotencyKey:randomUUID()});
        await db.query("UPDATE departments SET status='DISABLED' WHERE id=$1",[departmentId]);
        assert.equal(await runtime.requests.create({...request,idempotencyKey:randomUUID()}),null);
        assert.equal(await runtime.requests.metadata({...actor,exportId:work.exportId}),null);
        assert.equal(await runtime.delivery.deliver({...actor,exportId:work.exportId}),null);
        assert.equal(await runtime.runTurn({exportId:blocked.exportId}),'DEFER');
        assert.equal((await view(blocked)).status,'QUEUED');
        await db.query("UPDATE departments SET status='ACTIVE' WHERE id=$1",[departmentId]);
        assert.equal(await runtime.runTurn({exportId:blocked.exportId}),'ACK');
        const meta=await runtime.requests.metadata({...actor,exportId:work.exportId});
        assert.equal(meta.status,'READY');
        assert.deepEqual(Object.keys(meta).sort(),['expiresAt','id','status']);
        assert.equal(await runtime.requests.metadata({...actor,exportId:work.exportId,actorId:randomUUID()}),null);
        permitted=false;
        assert.equal(await runtime.requests.metadata({...actor,exportId:work.exportId}),null);
        permitted=true;
        expiry=null;
        assert.equal(await runtime.runTurn({exportId:work.exportId}),'ACK');
        assert.deepEqual(JSON.parse(Buffer.from((await runtime.delivery.deliver({...actor,exportId:work.exportId})).bytes).toString()),result.rows);

        // Simulate a worker lost after committing a fenced attempt. Never
        // mutate the immutable lease or infer whether storage was written.
        const claimFixture = async (stale) => {
          const created = await runtime.requests.create({...request,idempotencyKey:randomUUID()});
          const attemptId = randomUUID();
          await db.transaction(async tx=>{
            await tx.query(
              "INSERT INTO export_execution_attempts(export_id,attempt_id,source_fingerprint,created_at,leased_until) VALUES($1,$2,$3,clock_timestamp()-INTERVAL '2 minutes',clock_timestamp()+$4::integer*INTERVAL '1 second')",
              [created.exportId,attemptId,'a'.repeat(64),stale?-60:600],
            );
            await tx.query("UPDATE export_requests SET status='RUNNING' WHERE id=$1",[created.exportId]);
          });
          return {...created,attemptId};
        };
        const staleA=await claimFixture(true);
        const staleB=await claimFixture(true);
        const active=await claimFixture(false);
        const queued=await runtime.requests.create({...request,idempotencyKey:randomUUID()});
        const restarted=composeProtectedTranscriptExportRuntime({
          runner:runner(db),authority:{authorize:async()=>permitted},
          transcriptEncryption:encryption,maxTranscriptBytes:4096,
          commitmentKey:Buffer.alloc(32,45),leaseSeconds:60,
          storage:{rootDirectory:directory,maxBytes:4096,keys:{activeVersion:()=> 'export-v1',keyFor:()=>Buffer.alloc(32,46)}},
          expiry:{expiresAt:async()=>{throw Error('expiry must not be called for running attempts');}},
        });
        const expected=[staleA,staleB].sort((a,b)=>a.exportId.localeCompare(b.exportId));
        const page1=await restarted.reconciliation.listStale(1);
        const page2=await restarted.reconciliation.listStale(1,page1.next);
        assert.deepEqual([page1.items[0].exportId,page2.items[0].exportId],expected.map(x=>x.exportId));
        assert.deepEqual([page1.items[0].attemptId,page2.items[0].attemptId],expected.map(x=>x.attemptId));
        assert.deepEqual(Object.keys(page1.items[0]).sort(),['attemptId','exportId','leasedUntil']);
        assert.deepEqual(await restarted.reconciliation.listStale(1,page2.next),{items:[],next:null});
        assert.equal((await restarted.reconciliation.listStale(10)).next,null);
        await assert.rejects(restarted.reconciliation.listStale(0),/reconciliation-invalid/);
        await assert.rejects(restarted.reconciliation.listStale(1,'not-a-uuid'),/reconciliation-invalid/);
        assert.equal(await restarted.runTurn({exportId:staleA.exportId}),'RECONCILIATION_REQUIRED');
        assert.equal(await restarted.runTurn({exportId:staleB.exportId}),'RECONCILIATION_REQUIRED');
        assert.equal(await restarted.runTurn({exportId:active.exportId}),'DEFER');
        offered.length=0;
        assert.deepEqual(await dispatcher.dispatchPage(20),{offered:1,next:null});
        assert.deepEqual(offered.map(x=>x.data),[{exportId:queued.exportId}]);
        for(const stale of [staleA,staleB]){
          assert.equal((await view(stale)).status,'RUNNING');
          assert.equal(await restarted.delivery.deliver({...actor,exportId:stale.exportId}),null);
        }


      } finally {
        await rm(directory,{recursive:true,force:true});
      }

    });
  } finally {
    await db.close();
  }
});

test('durable transcript readiness creates a single initial run and recovers denied admission', async () => {
  const db = new PGlite();
  try {
    for (const name of versions) await db.exec(sql(name));
    const f = await seed(db);
    const { PostgresInitialAnalysisStore } = require('../../libs/meetings/src/infrastructure/analysis/postgres-initial-analysis.store.ts');
    const { InitialAnalysisPump } = require('../../libs/meetings/src/infrastructure/analysis/initial-analysis-pump.ts');
    const ids = [randomUUID(), randomUUID()].sort();
    for (const id of ids) {
      await db.query(
        "INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES($1,'transcript.revision_ready.v1','Meeting',$2,1,$3::jsonb)",
        [id, f.meetingId, JSON.stringify({ meetingId: f.meetingId, transcriptId: f.transcriptId, revision: 1 })],
      );
    }
    let allow = false;
    const store = new PostgresInitialAnalysisStore(runner(db), {
      async authorize(read, source) {
        assert.equal(read.$executeRaw, undefined);
        assert.equal(source.transcriptId, f.transcriptId);
        assert.equal(source.snapshotHash, hash);
        return allow ? {
          templateVersion: 'test-template',
          promptVersion: 'test-prompt',
          schemaVersion: 'test-schema',
          modelId: 'synthetic-no-provider',
          analysisLanguage: 'en',
        } : null;
      },
    });
    const pump = new InitialAnalysisPump(runner(db), store, { pageSize: 1, intervalMs: 60000 }, () => {});
    assert.deepEqual(await pump.runOnce(), { created: 0, replayed: 0, deferred: 1, failed: 0 });
    assert.deepEqual(await rows(db, "SELECT id FROM inbox_receipts WHERE consumer='analysis-initial-request'"), []);
    allow = true;
    assert.deepEqual(await pump.runOnce(), { created: 1, replayed: 0, deferred: 0, failed: 0 });
    // Complete the cursor cycle; the originally denied event is still durable.
    assert.deepEqual(await pump.runOnce(), { created: 0, replayed: 0, deferred: 0, failed: 0 });
    assert.deepEqual(await pump.runOnce(), { created: 0, replayed: 1, deferred: 0, failed: 0 });
    const receipts = await rows(db, "SELECT event_id,outcome FROM inbox_receipts WHERE consumer='analysis-initial-request' ORDER BY event_id");
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].outcome, receipts[1].outcome);
    assert.notEqual(receipts[0].outcome, f.runId);
    assert.deepEqual(await rows(db, "SELECT payload FROM outbox_events WHERE type='analysis.requested.v1'"), [{ payload: { runId: receipts[0].outcome } }]);
    assert.deepEqual(await store.consume(ids[0]), { kind: 'REPLAYED', runId: receipts[0].outcome });
    await pump.onModuleDestroy();
    await assert.rejects(pump.runOnce(), /initial-analysis-pump-stopped/);
  } finally {
    await db.close();
  }
});

test('analysis execution commits repair budget before model calls and settles exactly once', async () => {
  const db = new PGlite();
  try {
    for (const name of versions) await db.exec(sql(name));
    const f = await seed(db);
    const { AnalysisExecutionRuntime } = require('../../libs/meetings/src/infrastructure/analysis/analysis-execution-runtime.ts');
    const { AnalysisFailureEnvelope } = require('../../libs/meetings/src/infrastructure/analysis/analysis-failure-envelope.ts');
    const envelope = new AnalysisFailureEnvelope({activeVersion:()=> 'fixture', keyFor:()=>Buffer.alloc(32,19)},4096);
    const calls = [];
    let staged;
    const runtime = new AnalysisExecutionRuntime({
      runner: runner(db),
      leaseSeconds: 60,
      failureEnvelope: envelope,
      admission: {
        async prepare(read, identity) {
          assert.equal(read.$executeRaw, undefined);
          assert.equal(identity.transcriptId, f.transcriptId);
          assert.equal(identity.snapshotHash, hash);
          assert.equal(identity.modelId, 'synthetic-no-provider');
          return { input: 'synthetic input' };
        },
      },
      model: {
        async invoke(identity, input, prior) {
          assert.equal(input, 'synthetic input');
          const [stored] = await rows(db,'SELECT state,version,repair_count FROM analysis_runs WHERE id=$1',[f.runId]);
          assert.deepEqual(stored,{state:'RUNNING',version:identity.expectedVersion,repair_count:identity.repairCount});
          assert.equal(prior, identity.repairCount ? identity.repairCount-1 : undefined);
          calls.push(identity.repairCount);
          return identity.repairCount;
        },
      },
      output: {
        async stage(identity, response) {
          assert.equal(response,identity.repairCount);
          if (identity.repairCount<3) return 'REPAIR';
          staged=protectedOutput(identity,f,'NEEDS_REVIEW');
          return 'NEEDS_REVIEW';
        },
        async resolve(_read, identity) {
          assert.equal(identity.expectedVersion,staged.expectedVersion);
          return staged;
        },
      },
    });
    assert.equal(await runtime.runTurn(f.runId),'REFUSED');
    assert.deepEqual(calls,[]);
    await event(db,'analysis.requested.v1','AnalysisRun',f.runId,0,{runId:f.runId});
    assert.equal(await runtime.runTurn(f.runId),'ACK');
    assert.deepEqual(calls,[0,1,2,3]);
    assert.deepEqual(await rows(db,'SELECT state,version,repair_count FROM analysis_runs WHERE id=$1',[f.runId]),[{state:'NEEDS_REVIEW',version:5,repair_count:3}]);
    assert.equal((await rows(db,'SELECT id FROM analysis_items WHERE run_id=$1',[f.runId])).length,1);
    assert.equal(await runtime.runTurn(f.runId),'ACK');
    assert.deepEqual(calls,[0,1,2,3]);
    assert.equal((await rows(db,"SELECT id FROM outbox_events WHERE type='analysis.finished.v1' AND aggregate_id=$1",[f.runId])).length,1);
    assert.equal(await runtime.runTurn('bad'),'REFUSED');
    // The GENERAL fixture uses a unique OWNER; use the existing source for a fresh run.
    const staleId=randomUUID();
    await db.query("INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language) SELECT $1,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language FROM analysis_runs WHERE id=$2",[staleId,f.runId]);
    await db.query("UPDATE analysis_runs SET state='RUNNING',attempt_id=$2,leased_until=clock_timestamp()-INTERVAL '1 second' WHERE id=$1",[staleId,randomUUID()]);
    assert.equal(await runtime.runTurn(staleId),'RECONCILIATION_REQUIRED');
    assert.deepEqual(calls,[0,1,2,3]);
    const { PostgresAnalysisReconciliationStore } = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-reconciliation.store.ts');
    const reconciliation = new PostgresAnalysisReconciliationStore(runner(db));
    const stalePage=await reconciliation.listStale(1);
    assert.equal(stalePage.items.length,1);
    assert.equal(stalePage.items[0].runId,staleId);
    assert.equal(stalePage.next,staleId);
    assert.deepEqual(await reconciliation.listStale(1,stalePage.next),{items:[],next:null});
    assert.deepEqual(await reconciliation.listStale(10),{items:stalePage.items,next:null});
    await assert.rejects(reconciliation.listStale(0),/analysis-reconciliation-invalid/);
    assert.deepEqual(await rows(db,'SELECT state FROM analysis_runs WHERE id=$1',[staleId]),[{state:'RUNNING'}]);

    const fresh = async () => {
      const runId=randomUUID();
      await db.query("INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language) SELECT $1,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language FROM analysis_runs WHERE id=$2",[runId,f.runId]);
      await event(db,'analysis.requested.v1','AnalysisRun',runId,0,{runId});
      return runId;
    };
    let providerCalls=0;
    const failing=(allow)=>new AnalysisExecutionRuntime({
      runner:runner(db),leaseSeconds:60,failureEnvelope:envelope,
      admission:{prepare:async()=>allow?{input:'synthetic'}:null},
      model:{invoke:async()=>{providerCalls++;throw Error('private provider content');}},
      output:{stage:async()=>{throw Error('must not stage');},resolve:async()=>null},
    });
    const denied=await fresh();
    assert.equal(await failing(false).runTurn(denied),'ACK');
    assert.equal(providerCalls,0);
    const failed=await fresh();
    assert.equal(await failing(true).runTurn(failed),'ACK');
    assert.equal(providerCalls,1);
    assert.equal(await failing(true).runTurn(failed),'ACK');
    assert.equal(providerCalls,1);
    for (const [runId,reason] of [[denied,'analysis-source-not-authorized'],[failed,'analysis-model-call-failed']]){
      const [record]=await rows(db,"SELECT r.state,r.failure_reason_encrypted_ref AS ref,c.attempt_id,c.expected_version,c.encrypted_reason FROM analysis_runs r JOIN analysis_failure_contents c ON c.id::text=r.failure_reason_encrypted_ref WHERE r.id=$1",[runId]);
      assert.equal(record.state,'FAILED');
      assert.equal(envelope.open(record.encrypted_reason,{runId,attemptId:record.attempt_id,expectedVersion:record.expected_version,reasonRef:record.ref}),reason);
      assert.ok(!JSON.stringify(record).includes('private provider content'));
    }

  } finally {
    await db.close();
  }
});

test('protected analysis output content is encrypted, atomic and attempt-bound', async () => {
  const db = new PGlite();
  try {
    for (const name of versions) await db.exec(sql(name));
    const f = await seed(db);
    const { AnalysisContentEnvelope } = require('../../libs/meetings/src/infrastructure/analysis/analysis-content-envelope.ts');
    const { PostgresAnalysisOutputContentStore } = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-content.store.ts');
    const keys = { activeVersion: () => 'fixture', keyFor: () => Buffer.alloc(32, 22) };
    const envelope = new AnalysisContentEnvelope(keys, 4096);
    const store = new PostgresAnalysisOutputContentStore(runner(db), envelope);
    const attempt = { runId: f.runId, attemptId: f.attemptId, expectedVersion: 2 };
    const parts = [
      { purpose: 'TITLE', text: 'synthetic private title' },
      { purpose: 'BODY', text: 'synthetic private body' },
      { purpose: 'QUOTE', text: 'synthetic private quote' },
    ];
    assert.equal(await store.stage(attempt, parts), null);
    await claim(db, f);
    assert.equal(await store.stage({ ...attempt, expectedVersion: 1 }, parts), null);
    await assert.rejects(store.stage(attempt, [parts[0], { purpose: 'BODY', text: '' }]), /analysis-content-unavailable/);
    assert.deepEqual(await rows(db, 'SELECT id FROM analysis_output_contents'), []);
    const refs = await store.stage(attempt, parts);
    assert.equal(refs.length, 3);
    assert.equal(new Set(refs.map(ref => ref.contentRef)).size, 3);
    const stored = await rows(db, 'SELECT * FROM analysis_output_contents');
    assert.equal(stored.length, 3);
    assert.ok(!JSON.stringify(stored).includes('synthetic private'));
    const restarted = new PostgresAnalysisOutputContentStore(runner(db), new AnalysisContentEnvelope(keys, 4096));
    await runner(db).$transaction(async read => {
      for (let i = 0; i < refs.length; i++)
        assert.equal(await restarted.open(read, refs[i]), parts[i].text);
      assert.equal(await restarted.open(read, { ...refs[0], purpose: 'BODY' }), null);
      assert.equal(await restarted.open(read, { ...refs[0], attemptId: randomUUID() }), null);
      assert.equal(await restarted.open(read, { ...refs[0], expectedVersion: 1 }), null);
    });
    const record = stored.find(row => row.id === refs[0].contentRef);
    assert.throws(() => envelope.open(record.encrypted_content, refs[1]), /analysis-content-unavailable/);
    assert.throws(() => envelope.open({ ...record.encrypted_content, tag: 'AAAAAAAAAAAAAAAAAAAAAA==' }, refs[0]), /analysis-content-unavailable/);
    await assert.rejects(db.query("UPDATE analysis_output_contents SET purpose='BODY' WHERE id=$1", [refs[0].contentRef]), /immutable/);
    // A database failure during the second insert must roll back the first.
    await db.exec("CREATE FUNCTION reject_test_output_body() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.purpose='BODY' THEN RAISE EXCEPTION 'fixture rejection'; END IF; RETURN NEW; END; $$; CREATE TRIGGER reject_test_output BEFORE INSERT ON analysis_output_contents FOR EACH ROW EXECUTE FUNCTION reject_test_output_body();");
    await assert.rejects(store.stage(attempt, parts), /fixture rejection/);
    assert.equal((await rows(db, 'SELECT id FROM analysis_output_contents')).length, 3);
    await db.query("UPDATE analysis_runs SET leased_until=clock_timestamp()-INTERVAL '1 second' WHERE id=$1", [f.runId]);
    assert.equal(await store.stage(attempt, parts), null);
  } finally {
    await db.close();
  }
});

test('analysis output admission rejects fabricated evidence and preserves only verified partial results after bounded repair', async () => {
  const db = new PGlite();
  try {
    for (const name of versions) await db.exec(sql(name));
    const f = await seed(db);
    const { AnalysisContentEnvelope } = require('../../libs/meetings/src/infrastructure/analysis/analysis-content-envelope.ts');
    const { PostgresAnalysisOutputContentStore } = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-content.store.ts');
    const { PostgresAnalysisOutputAdmission } = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-admission.ts');
    const { AnalysisExecutionRuntime } = require('../../libs/meetings/src/infrastructure/analysis/analysis-execution-runtime.ts');
    const { AnalysisFailureEnvelope } = require('../../libs/meetings/src/infrastructure/analysis/analysis-failure-envelope.ts');
    const keys = { activeVersion: () => 'fixture', keyFor: () => Buffer.alloc(32, 17) };
    const store = new PostgresAnalysisOutputContentStore(runner(db), new AnalysisContentEnvelope(keys, 16384));
    let allowed = true;
    const marker = 'exact synthetic meeting quote';
    const schema = {
      schemaVersion: 'test-schema',
      allowedKinds: ['DECISION'],
      maxItems: 10,
      maxEvidencePerItem: 5,
      maxTextBytes: 1024,
      async readSource(read, identity) {
        assert.equal(read.$executeRaw, undefined);
        return allowed && identity.transcriptId === f.transcriptId && identity.snapshotHash === hash
          ? [{ segmentId: f.segmentId, text: marker }] : null;
      },
    };
    const admission = new PostgresAnalysisOutputAdmission(store, schema);
    const valid = { kind: 'DECISION', title: marker, body: marker, evidence: [{ segmentId: f.segmentId, quote: marker }] };
    const fabricated = { ...valid, evidence: [{ segmentId: f.segmentId, quote: 'not present' }] };
    const foreign = { ...valid, evidence: [{ segmentId: randomUUID(), quote: marker }] };
    const calls = [];
    let lastIdentity;
    const runtime = new AnalysisExecutionRuntime({
      runner: runner(db), leaseSeconds: 60,
      failureEnvelope: new AnalysisFailureEnvelope(keys, 4096),
      admission: { prepare: async () => ({ input: marker }) },
      model: {
        async invoke(identity) {
          lastIdentity = identity;
          calls.push(identity.repairCount);
          if (identity.repairCount === 0)
            return { items: [valid], destination: 'untrusted' };
          return { items: [valid, fabricated, foreign, { ...valid, destination: 'untrusted' }] };
        },
      },
      output: admission,
    });
    await event(db, 'analysis.requested.v1', 'AnalysisRun', f.runId, 0, { runId: f.runId });
    assert.equal(await runtime.runTurn(f.runId), 'ACK');
    assert.deepEqual(calls, [0,1,2,3]);
    assert.deepEqual(await rows(db, 'SELECT state,version,repair_count FROM analysis_runs WHERE id=$1', [f.runId]), [{ state: 'NEEDS_REVIEW', version: 5, repair_count: 3 }]);
    assert.deepEqual(await rows(db, 'SELECT status FROM analysis_items WHERE run_id=$1', [f.runId]), [{ status: 'PENDING' }]);
    const contents = await rows(db, 'SELECT purpose,encrypted_content FROM analysis_output_contents WHERE run_id=$1 ORDER BY purpose', [f.runId]);
    assert.deepEqual(contents.map(row => row.purpose), ['BODY','MANIFEST','QUOTE','TITLE']);
    assert.ok(!JSON.stringify(contents).includes(marker));
    const restarted = new PostgresAnalysisOutputAdmission(
      new PostgresAnalysisOutputContentStore(runner(db), new AnalysisContentEnvelope(keys, 16384)), schema);
    await runner(db).$transaction(async read => {
      const result = await restarted.resolve(read, lastIdentity);
      assert.equal(result.outcome, 'NEEDS_REVIEW');
      assert.equal(result.items.length, 1);
      assert.equal(result.items[0].evidence[0].verified, true);
      assert.equal(await restarted.resolve(read, { ...lastIdentity, expectedVersion: 1 }), null);
      allowed = false;
      assert.equal(await restarted.resolve(read, lastIdentity), null);
    });
    assert.equal(await runtime.runTurn(f.runId), 'ACK');
    assert.deepEqual(calls,[0,1,2,3]);
  } finally {
    await db.close();
  }
});

test('external CREATE approval atomically commits a scoped immutable execution and ID-only outbox event', async () => {
  const db = new PGlite();
  try {
    const operatorCommandsMigration = '20261211020000_execution_operator_commands';
    const executionHardeningMigration = '20261211100000_execution_hardening';
    for (const name of versions.filter(
      (version) =>
        version !== operatorCommandsMigration &&
        version !== executionHardeningMigration,
    ))
      await db.exec(sql(name));
    const f = await seed(db);
    assert.equal((await settlement(db,f).store.settleRun(await claim(db,f))).settled,true);
    const [{id:itemId}] = await rows(db,'SELECT id FROM analysis_items WHERE run_id=$1',[f.runId]);
    const actorId=randomUUID(), familyId=randomUUID(), departmentId=randomUUID(), routeId=randomUUID(), connectionId=randomUUID();
    await db.query("INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic approver','MEMBER','unusable',clock_timestamp())",[actorId,actorId+'@example.invalid']);
    await db.query("INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$1::uuid::text,0,clock_timestamp()+INTERVAL '1 hour',clock_timestamp())",[familyId,actorId]);
    await db.query("INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,'APPROVER',true)",[f.meetingId,actorId]);
    await db.query("INSERT INTO departments(id,kind,status) VALUES($1,'TECH','ACTIVE')",[departmentId]);
    await db.query("INSERT INTO department_memberships(id,department_id,user_id,role,can_approve_meetings) VALUES($1,$2,$3,'MEMBER',true)",[randomUUID(),departmentId,actorId]);
    await db.query("INSERT INTO external_execution_routes(id,department_id,connection_id,destination,target_key) VALUES($1,$2,$3,'github','fixture/repo')",[routeId,departmentId,connectionId]);
    const {PostgresExternalCreateApprovalStore}=require('../../libs/meetings/src/infrastructure/analysis/postgres-external-create-approval.store.ts');
    let allowed=true, duplicateComplete=true;
    const command={actorId,familyId,tokenVersion:0,meetingId:f.meetingId,itemId,expectedVersion:0,routeId,requestHash:'a'.repeat(64),requestDigest:'b'.repeat(64),choice:'CREATE_NEW'};
    const bodyRef=randomUUID();
    const store=new PostgresExternalCreateApprovalStore(runner(db),{
      async authorize(read,cmd){assert.equal(read.$executeRaw,undefined); return allowed&&cmd.routeId===routeId;},
      async snapshot(read){assert.equal(read.$executeRaw,undefined);return {bodyRef,fingerprint:'c'.repeat(64),duplicateDecisionComplete:duplicateComplete};},
    });
    await assert.rejects(store.approve(command),/not-authorized/);
    // Change only the synthetic fixture's scope; production route creation has no such shortcut.
    await db.query("UPDATE meetings SET kind='TECH',visibility='PRIVATE',department_id=$2 WHERE id=$1",[f.meetingId,departmentId]);
    await assert.rejects(store.approve(command),/not-authorized/);
    await db.query('UPDATE external_execution_routes SET enabled=true WHERE id=$1',[routeId]);
    await db.query('UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',[f.meetingId,actorId]);
    await assert.rejects(store.approve(command),/not-authorized/);
    await db.query('UPDATE meeting_access SET can_read_transcript=true WHERE meeting_id=$1 AND user_id=$2',[f.meetingId,actorId]);
    duplicateComplete=false;
    await assert.rejects(store.approve(command),/policy-refused/);
    duplicateComplete=true;
    await db.exec("CREATE FUNCTION reject_fixture_execution_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='execution.requested.v1' THEN RAISE EXCEPTION 'fixture outbox failure'; END IF; RETURN NEW; END; $$; CREATE TRIGGER reject_fixture_execution_event BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION reject_fixture_execution_event();");
    await assert.rejects(store.approve(command),/fixture outbox failure/);
    assert.deepEqual(await rows(db,'SELECT id FROM executions'),[]);
    assert.deepEqual(await rows(db,'SELECT id FROM approval_decisions'),[]);
    assert.deepEqual(await rows(db,'SELECT id FROM approved_payload_snapshots'),[]);
    assert.deepEqual(await rows(db,'SELECT status FROM analysis_items WHERE id=$1',[itemId]),[{status:'PENDING'}]);
    await db.exec('DROP TRIGGER reject_fixture_execution_event ON outbox_events');
    const created=await store.approve(command);
    assert.equal(created.kind,'APPROVED');
    assert.deepEqual(await store.approve(command),{...created,kind:'REPLAYED'});
    assert.deepEqual(await rows(db,'SELECT status,attempt_count,connection_id,route_id,approved_snapshot_id FROM executions WHERE id=$1',[created.executionId]),[{status:'PENDING',attempt_count:0,connection_id:connectionId,route_id:routeId,approved_snapshot_id:created.snapshotId}]);
    assert.deepEqual(await rows(db,"SELECT payload FROM outbox_events WHERE type='execution.requested.v1'"),[{payload:{executionId:created.executionId}}]);
    assert.deepEqual(await rows(db,'SELECT duplicate_decision FROM approval_decisions'),[{duplicate_decision:'CREATE_NEW'}]);
    await assert.rejects(db.query("INSERT INTO executions(id,approved_snapshot_id,analysis_item_id,approved_revision,route_id,connection_id,destination,target_key,operation) SELECT $1,approved_snapshot_id,analysis_item_id,approved_revision,route_id,connection_id,destination,target_key,operation FROM executions WHERE id=$2",[randomUUID(),created.executionId]),{code:'23505'});
    await assert.rejects(db.query("UPDATE external_execution_routes SET target_key='other/repo' WHERE id=$1",[routeId]),/immutable/);
    await assert.rejects(db.query("UPDATE executions SET target_key='other/repo' WHERE id=$1",[created.executionId]),/immutable/);
    const {PostgresExternalExecutionStore}=require('../../libs/external-actions/src/infrastructure/postgres-external-execution.store.ts');
    let loadAllowed=false;
    const dispatch=new PostgresExternalExecutionStore(runner(db),{
      async load(read,identity){
        assert.equal(read.$executeRaw,undefined);
        assert.equal(identity.snapshotId,created.snapshotId);
        assert.equal(identity.connectionId,connectionId);
        assert.equal(identity.bodyRef,bodyRef);
        return loadAllowed?{payload:{title:'synthetic approved issue',body:'verified text'}}:null;
      },
    },{leaseSeconds:60,maxAttempts:3});
    const ctx={executionId:created.executionId};
    assert.equal((await dispatch.claimExecution(ctx)).refusal,'SNAPSHOT_DIVERGED');
    loadAllowed=true;
    const first=await dispatch.claimExecution(ctx);
    assert.equal(first.claimed,true);
    assert.equal(first.run.attemptCount,1);
    assert.equal((await dispatch.claimExecution(ctx)).refusal,'CLAIM_RACE_LOST');
    assert.equal((await dispatch.settleDispatchOutcome({...ctx,fence:{...first.fence,leaseToken:randomUUID()},command:'CONFIRM_SUCCESS',externalRef:'42'})).settled,false);
    assert.equal((await dispatch.settleDispatchOutcome({...ctx,fence:first.fence,command:'MARK_UNKNOWN'})).settled,true);
    assert.equal((await dispatch.claimExecution(ctx)).refusal,'CLAIM_RACE_LOST');
    assert.equal((await dispatch.resolveUnknown({...ctx,expectedAttemptCount:0,command:'RESOLVE_UNKNOWN_FOUND',externalRef:'42'}).catch(()=>null)),null);
    assert.equal((await dispatch.resolveUnknown({...ctx,expectedAttemptCount:2,command:'RESOLVE_UNKNOWN_FOUND',externalRef:'42'})).settled,false);
    assert.equal((await dispatch.resolveUnknown({...ctx,expectedAttemptCount:1,command:'RESOLVE_UNKNOWN_NOT_EXECUTED',reason:'fixture-proven-no-effect'})).settled,true);
    await db.exec(sql(operatorCommandsMigration));
    await db.exec(sql(executionHardeningMigration));
    assert.deepEqual(await rows(db,'SELECT operator_actor_id,operator_key_hash FROM execution_reconciliations'),[
      {operator_actor_id:null,operator_key_hash:null},
    ]);
    const retryVersion = (await rows(db,'SELECT version FROM executions WHERE id=$1',[created.executionId]))[0].version;
    const retryRequest = "INSERT INTO execution_retry_requests(execution_id,attempt_number,expected_version,actor_id,request_key_hash) VALUES($1,1,$2,$3,$4)";
    await assert.rejects(db.query(retryRequest,[created.executionId,retryVersion-1,actorId,'d'.repeat(64)]),/binding invalid/);
    await db.query(retryRequest,[created.executionId,retryVersion,actorId,'d'.repeat(64)]);
    await assert.rejects(db.query('DELETE FROM execution_retry_requests WHERE execution_id=$1',[created.executionId]),/immutable/);
    await db.query('UPDATE users SET is_active=false WHERE id=$1',[actorId]);
    assert.equal((await dispatch.claimExecution(ctx,{status:'RETRYABLE_FAILED',attemptCount:1})).refusal,'CLAIM_RACE_LOST');
    await db.query('UPDATE users SET is_active=true WHERE id=$1',[actorId]);
    await db.query('UPDATE department_memberships SET can_approve_meetings=false WHERE user_id=$1',[actorId]);
    assert.equal((await dispatch.claimExecution(ctx,{status:'RETRYABLE_FAILED',attemptCount:1})).refusal,'CLAIM_RACE_LOST');
    await db.query('UPDATE department_memberships SET can_approve_meetings=true WHERE user_id=$1',[actorId]);
    await db.query('UPDATE external_execution_routes SET enabled=false WHERE id=$1',[routeId]);
    assert.equal((await rows(db,'SELECT execution_id FROM dispatchable_execution_retries WHERE execution_id=$1',[created.executionId])).length,0);
    await db.query('UPDATE external_execution_routes SET enabled=true WHERE id=$1',[routeId]);
    const {ExternalExecutionRuntime}=require('../../libs/external-actions/src/infrastructure/external-execution-runtime.ts');
    const {BoundIssueProviderRegistry}=require('../../libs/external-actions/src/infrastructure/bound-issue-provider.ts');
    let providerCalls=0,lookupCalls=0,issueBody=null,allowLookup=false,revokeDuringLookup=false;
    const registry=new BoundIssueProviderRegistry([{
      routeId,connectionId,departmentId,
      config:{
        destination:'github',targetKey:'fixture/repo',
        token:'synthetic-fixture-token',creatorId:'123',apiVersion:'2026-03-10',
        correlationKey:Buffer.alloc(32,73),timeoutMs:5000,
        maxRequestBytes:16384,maxResponseBytes:16384,
      },
    }],async(url,init)=>{
      if(init.method==='GET'){
        lookupCalls++;
        assert.equal(url,'https://api.github.com/repos/fixture/repo/issues?state=all&per_page=100&page=1');
        if(revokeDuringLookup)loadAllowed=false;
        return new Response(JSON.stringify(allowLookup?[issueBody]:[]),{status:200});
      }
      providerCalls++;
      assert.equal(url,'https://api.github.com/repos/fixture/repo/issues');
      assert.equal(init.method,'POST');
      const body=JSON.parse(init.body);
      assert.equal(body.title,'synthetic approved issue');
      assert.match(body.body,/^verified text\n\nmeetwise-execution:[a-f0-9]{64}$/);
      assert.equal((await dispatch.getExecutionFacts(ctx)).status,'DISPATCHING');
      assert.equal((await dispatch.claimExecution(ctx)).refusal,'CLAIM_RACE_LOST');
      assert.equal((await dispatch.settleDispatchOutcome({...ctx,fence:first.fence,command:'CONFIRM_SUCCESS',externalRef:'42'})).settled,false);
      issueBody={number:42,body:body.body,user:{id:123},html_url:'https://github.com/fixture/repo/issues/42'};
      throw Error('synthetic lost response after external create');
    });
    const runtime=new ExternalExecutionRuntime(dispatch,registry);
    assert.equal(await runtime.runTurn(created.executionId),'RETRY_REQUIRED');
    assert.equal(providerCalls,0);
    assert.equal(await runtime.retryProvenNoEffect(created.executionId),'RECONCILIATION_REQUIRED');
    assert.equal(await runtime.runTurn(created.executionId),'RECONCILIATION_REQUIRED');
    assert.equal(await runtime.reconcileUnknown(created.executionId),'RECONCILIATION_REQUIRED');
    allowLookup=true;
    revokeDuringLookup=true;
    assert.equal(await runtime.reconcileUnknown(created.executionId),'RECONCILIATION_REQUIRED');
    assert.equal((await dispatch.getExecutionFacts(ctx)).status,'UNKNOWN');
    assert.equal(await runtime.reconcileUnknown(created.executionId),'RECONCILIATION_REQUIRED');
    assert.equal(lookupCalls,2);
    revokeDuringLookup=false;
    loadAllowed=true;
    const {ExternalExecutionDispatcher}=require('../../libs/external-actions/src/infrastructure/nest/external-execution.module.ts');
    const dispatcher=new ExternalExecutionDispatcher(runner(db),dispatch,{
      async add(){throw Error('Reconciliation must not enqueue CREATE');},
    },{pageSize:10,intervalMs:60000,reconcileUnknown:true},()=>{},runtime);
    assert.equal(await dispatcher.runOnce(),0);
    assert.equal(await dispatcher.runOnce(),0);
    await dispatcher.onModuleDestroy();
    assert.equal(await runtime.runTurn(created.executionId),'ACK');
    assert.equal(providerCalls,1);
    assert.equal(lookupCalls,3);
    assert.deepEqual(await rows(db,'SELECT attempt_number,resolution,external_id FROM execution_reconciliations ORDER BY attempt_number'),[{attempt_number:1,resolution:'PROVEN_NO_EFFECT',external_id:null},{attempt_number:2,resolution:'FOUND',external_id:'42'}]);
    await assert.rejects(db.query('DELETE FROM execution_reconciliations WHERE execution_id=$1',[created.executionId]),/immutable/);
    assert.equal((await dispatch.getExecutionFacts(ctx)).status,'SUCCEEDED');
    assert.equal((await dispatch.claimExecution(ctx)).refusal,'CLAIM_RACE_LOST');
    assert.deepEqual(await rows(db,'SELECT attempt_number,outcome FROM execution_attempts ORDER BY attempt_number'),[{attempt_number:1,outcome:'UNKNOWN'},{attempt_number:2,outcome:'UNKNOWN'}]);
    await assert.rejects(db.query("UPDATE execution_attempts SET outcome='SUCCEEDED' WHERE id=$1",[first.fence.attemptId]),/immutable/);
    allowed=false;
    await assert.rejects(store.approve(command),/not-authorized/);
    assert.equal((await rows(db,'SELECT id FROM executions')).length,1);
  } finally {await db.close();}
});

test('Vexa dispatch ledger fences network effects, exact records and ambiguous restarts', async () => {
  const db=new PGlite();
  try {
    for(const version of versions) await db.exec(sql(version));
    const {
      PostgresVexaCaptureAdmission,
      PostgresVexaCaptureRuntime,
    }=require('../../libs/meetings/src/infrastructure/capture/postgres-vexa-capture-runtime.ts');
    const connectionId=randomUUID();
    const userId=randomUUID();
    await db.query("INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Fixture owner','OWNER','unusable',clock_timestamp())",[userId,userId+'@example.invalid']);
    async function meeting(code){
      const meetingId=randomUUID(),botSessionId=randomUUID(),secondId=randomUUID();
      const joinUrl='https://meet.google.com/'+code;
      await db.transaction(async(tx)=>{
        await tx.exec('SET CONSTRAINTS ALL DEFERRED');
        await tx.query("INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version,scheduled_at,join_url) VALUES($1,'GENERAL','COMPANY','Fixture meeting',$2,$2,'SCHEDULED',1,clock_timestamp()-INTERVAL '1 second',$3)",[meetingId,userId,joinUrl]);
        await tx.query("INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'MEETING_ADMIN')",[meetingId,userId]);
        await tx.query('INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1),($3,$2,1)',[botSessionId,meetingId,secondId]);
      });
      return {job:{meetingId,botSessionId,attempt:1,idempotencyKey:randomUUID(),joinUrl},secondId,code};
    }
    const accepted=await meeting('abc-defg-hij');
    const ambiguous=await meeting('klm-nopq-rst');
    const crashed=await meeting('uvw-xyza-bcd');
    const config={baseUrl:'https://vexa.example.invalid',botToken:'fixture-bot',transcriptToken:'fixture-transcript',botName:'MeetWise fixture',timeoutMs:1000,maxResponseBytes:8192,maxSegments:10,maxTranscriptTextBytes:4096};
    let authorized=false,calls=0;
    const policy={
      async authorizeStart(read,identity,connection,version){
        assert.equal(read.$executeRaw,undefined);
        assert.equal(connection,connectionId);
        assert.equal(version,1);
        return authorized;
      },
      async authorizeRead(read,session,connection,purpose){
        assert.equal(read.$executeRaw,undefined);
        assert.equal(connection,connectionId);
        return authorized;
      },
    };
    const transport=async(url,init)=>{
      calls++;
      if(init.method==='POST'){
        const body=JSON.parse(init.body);
        assert.equal(url,config.baseUrl+'/bots');
        const claim=await rows(db,'SELECT state FROM vexa_capture_dispatches WHERE connection_id=$1 AND native_meeting_id=$2',[connectionId,body.native_meeting_id]);
        assert.deepEqual(claim,[{state:'DISPATCHING'}]);
        if(body.native_meeting_id===ambiguous.code)throw Error('synthetic lost response');
        return new Response(JSON.stringify({id:321,platform:'google_meet',native_meeting_id:body.native_meeting_id,status:'awaiting_admission'}),{status:201});
      }
      assert.equal(url,config.baseUrl+'/meetings/321');
      return new Response(JSON.stringify({id:321,platform:'google_meet',native_meeting_id:accepted.code,status:'active'}),{status:200});
    };
    const make=()=>new PostgresVexaCaptureRuntime(runner(db),connectionId,config,policy,transport);
    let runtime=make();
    assert.deepEqual(await runtime.start(accepted.job),{kind:'REFUSED'});
    assert.equal(calls,0);
    authorized=true;
    const result=await runtime.start(accepted.job);
    assert.equal(result.kind,'ACCEPTED');
    assert.equal(result.observation,'WAITING_FOR_HOST');
    assert.equal(result.session.providerMeetingId,321);
    assert.deepEqual(await rows(db,"SELECT state,provider_meeting_id::text AS provider FROM vexa_capture_dispatches WHERE bot_session_id=$1",[accepted.job.botSessionId]),[{state:'BOUND',provider:'321'}]);
    runtime=make();
    assert.deepEqual(await runtime.start(accepted.job),{kind:'REFUSED'});
    assert.deepEqual(await runtime.start({...accepted.job,botSessionId:accepted.secondId,idempotencyKey:randomUUID()}),{kind:'REFUSED'});
    assert.equal(calls,1);
    assert.equal(await runtime.observe({...result.session,providerMeetingId:322}),'UNCERTAIN');
    assert.equal(calls,1);
    assert.equal(await runtime.observe(result.session),'ADMITTED');
    assert.equal(calls,2);
    authorized=false;
    assert.equal(await runtime.observe(result.session),'UNCERTAIN');
    assert.equal(calls,2);
    authorized=true;
    assert.deepEqual(await runtime.start(ambiguous.job),{kind:'UNKNOWN'});
    runtime=make();
    assert.deepEqual(await runtime.start(ambiguous.job),{kind:'REFUSED'});
    assert.deepEqual(await runtime.start({...ambiguous.job,botSessionId:ambiguous.secondId,idempotencyKey:randomUUID()}),{kind:'REFUSED'});
    assert.equal(calls,3);
    const admission=new PostgresVexaCaptureAdmission(runner(db),connectionId,policy);
    assert.equal(await admission.consumeStart({...crashed.job,nativeMeetingId:crashed.code}),true);
    runtime=make();
    assert.deepEqual(await runtime.start(crashed.job),{kind:'REFUSED'});
    assert.equal(calls,3);
    assert.deepEqual(await rows(db,'SELECT native_meeting_id,state FROM vexa_capture_dispatches ORDER BY native_meeting_id'),[
      {native_meeting_id:accepted.code,state:'BOUND'},
      {native_meeting_id:ambiguous.code,state:'UNKNOWN'},
      {native_meeting_id:crashed.code,state:'DISPATCHING'},
    ]);
    await assert.rejects(db.query("UPDATE vexa_capture_dispatches SET provider_meeting_id=999 WHERE bot_session_id=$1",[accepted.job.botSessionId]),/immutable/);
    await assert.rejects(db.query('DELETE FROM vexa_capture_dispatches WHERE bot_session_id=$1',[ambiguous.job.botSessionId]),/immutable/);
  } finally {await db.close();}
});

test('Vexa final capture imports encrypted ordered events atomically and refuses contradictory replay', async () => {
  const db=new PGlite();
  try {
    for(const name of versions) await db.exec(sql(name));
    const {VexaCompletedCaptureImporter}=require('../../libs/meetings/src/infrastructure/capture/vexa-completed-capture-importer.ts');
    const {TranscriptEnvelope}=require('../../libs/meetings/src/infrastructure/transcript-envelope.ts');
    const {PostgresTranscriptExportSnapshot}=require('../../libs/meetings/src/infrastructure/export/postgres-transcript-export-snapshot.ts');
    const userId=randomUUID(),meetingId=randomUUID(),botSessionId=randomUUID(),connectionId=randomUUID();
    const session={meetingId,botSessionId,attempt:1,nativeMeetingId:'abc-defg-hij',providerMeetingId:321};
    await db.transaction(async(tx)=>{
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query("INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Fixture owner','OWNER','unusable',clock_timestamp())",[userId,userId+'@example.invalid']);
      await tx.query("INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id,lifecycle,schedule_version) VALUES($1,'GENERAL','COMPANY','Fixture capture',$2,$2,'ENDED',1)",[meetingId,userId]);
      await tx.query("INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'MEETING_ADMIN')",[meetingId,userId]);
      await tx.query('INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,1)',[botSessionId,meetingId]);
      await tx.query("INSERT INTO vexa_capture_dispatches(bot_session_id,meeting_id,schedule_version,connection_id,native_meeting_id,attempt,request_hash) VALUES($1,$2,1,$3,$4,1,$5)",[botSessionId,meetingId,connectionId,session.nativeMeetingId,hash]);
      await tx.query("UPDATE vexa_capture_dispatches SET state='BOUND',provider_meeting_id=321,observation='JOINING',settled_at=clock_timestamp() WHERE bot_session_id=$1",[botSessionId]);
    });
    const {createHmac}=require('node:crypto');
    const {VexaWebhookSignatureVerifier}=require('../../libs/meetings/src/infrastructure/capture/vexa-webhook-signature.ts');
    const {PostgresVexaCompletionAttestation}=require('../../libs/meetings/src/infrastructure/capture/postgres-vexa-completion-attestation.ts');
    const secret=Buffer.alloc(32,83);
    const verifier=new VexaWebhookSignatureVerifier(connectionId,secret,300,8192);
    let consent=true;
    const attestation=new PostgresVexaCompletionAttestation(runner(db),verifier,connectionId,7,'customer',{
      async authorize(read,identity,connection){
        assert.equal(read.$executeRaw,undefined);
        assert.deepEqual(identity,session);
        assert.equal(connection,connectionId);
        return consent;
      }
    });
    const [clock]=await rows(db,"SELECT floor(extract(epoch FROM clock_timestamp()))::text AS seconds");
    const now=Number(clock.seconds);
    const payload={
      event_id:'evt_'+'a'.repeat(32),event_type:'meeting.completed',api_version:'2026-03-01',created_at:new Date(now*1000).toISOString(),
      data:{meeting:{id:321,user_id:7,platform:'google_meet',native_meeting_id:'abc-defg-hij',status:'completed',
        service_provenance:{bot_admitted_at:new Date((now-60)*1000).toISOString(),bot_departed_at:new Date((now-1)*1000).toISOString(),bot_outcome:'served',transcription_provider:'customer',transcription_outcome:'served',lifecycle_contract_version:'2026-07-28'},
        data:{title:'private fixture metadata'},
      }},
    };
    const accept=async(value,key=secret)=>{
      const body=Buffer.from(JSON.stringify(value)),stamp=String(now);
      const signature='sha256='+createHmac('sha256',key).update(stamp+'.').update(body).digest('hex');
      return attestation.accept(body,signature,stamp);
    };
    assert.equal(await accept(payload,Buffer.alloc(32,84)),'REJECTED');
    assert.equal(await accept({...payload,data:{meeting:{...payload.data.meeting,user_id:8}}}),'REJECTED');
    assert.equal(await accept({...payload,data:{meeting:{...payload.data.meeting,id:999}}}),'DEFER');
    assert.equal(await accept({...payload,data:{meeting:{...payload.data.meeting,service_provenance:null}}}),'REJECTED');
    consent=false;
    assert.equal(await accept(payload),'REJECTED');
    consent=true;
    assert.equal(await accept(payload),'RECORDED');
    assert.equal(await accept(payload),'REPLAYED');
    await assert.rejects(accept({...payload,event_id:'evt_'+'b'.repeat(32)}),/attestation-conflict/);
    const attestations=await rows(db,'SELECT bot_session_id,provider_meeting_id::text AS provider_meeting_id,event_hash,provider_event_id FROM vexa_completion_attestations');
    assert.equal(attestations.length,1);
    assert.ok(!JSON.stringify(attestations).includes('private fixture metadata'));
    await assert.rejects(db.query('DELETE FROM vexa_completion_attestations WHERE bot_session_id=$1',[botSessionId]),/immutable/);
    const marker='private synthetic capture transcript';
    const first={providerSegmentId:'segment-1',startMs:0,endMs:1000,text:marker,speakerLabel:'speaker',language:'en'};
    const second={providerSegmentId:'segment-2',startMs:1000,endMs:2000,text:'synthetic later segment',speakerLabel:null,language:'ar'};
    let candidate={kind:'CANDIDATE',session,segments:[second,first]};
    let permitted=false;
    const encryption=new TranscriptEnvelope({activeVersion:()=> 'test',keyFor:()=>Buffer.alloc(32,80)});
    const source={readCompletedCandidate:async()=>candidate};
    const policy={async authorize(read,binding,connection,proof){
      assert.equal(read.$executeRaw,undefined);
      assert.deepEqual(binding,session);
      assert.equal(connection,connectionId);
      assert.equal(proof.segmentCount,2);
      assert.match(proof.candidateFingerprint,/^[a-f0-9]{64}$/);
      return permitted;
    }};
    const make=()=>new VexaCompletedCaptureImporter(runner(db),source,encryption,connectionId,policy,Buffer.alloc(32,81),10,4096);
    let importer=make();
    assert.deepEqual(await importer.importCompleted(session),{kind:'UNAVAILABLE'});
    permitted=true;
    assert.deepEqual(await importer.importCompleted({...session,providerMeetingId:999}),{kind:'UNAVAILABLE'});
    await db.exec("CREATE FUNCTION test_reject_capture_completion() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='transcript.revision_ready.v1' THEN RAISE EXCEPTION 'synthetic completion failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER test_reject_capture_completion BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION test_reject_capture_completion()");
    await assert.rejects(importer.importCompleted(session),/synthetic completion failure/);
    for(const table of ['transcript_inbox','transcript_inbox_receipts','transcript_segments','transcripts','transcript_processing_audit','outbox_events']){
      assert.equal((await rows(db,'SELECT count(*)::int AS count FROM '+table))[0].count,0);
    }
    await db.exec('DROP TRIGGER test_reject_capture_completion ON outbox_events');
    const {VexaCompletedCaptureDispatcher}=require('../../libs/meetings/src/infrastructure/nest/vexa-completed-capture.module.ts');
    const dispatcher=new VexaCompletedCaptureDispatcher({runner:runner(db),connections:[{connectionId,importer}],intervalMs:60000,pageSize:10});
    assert.deepEqual(await dispatcher.runOnce(),{inspected:1,imported:1,unavailable:0,failed:0});
    assert.deepEqual(await dispatcher.runOnce(),{inspected:0,imported:0,unavailable:0,failed:0});
    const imported=await importer.importCompleted(session);
    assert.equal(imported.kind,'REPLAYED');
    await dispatcher.onModuleDestroy();
    assert.equal(imported.segmentCount,2);
    const stored=await rows(db,'SELECT encrypted_event FROM transcript_inbox');
    assert.equal(stored.length,3);
    assert.ok(!JSON.stringify(stored).includes(marker));
    const [head]=await rows(db,'SELECT id,revision,snapshot_hash,state FROM transcripts');
    assert.equal(head.state,'COMPLETE');
    assert.equal(head.id,imported.transcriptId);
    const snapshot=await runner(db).$transaction(tx=>new PostgresTranscriptExportSnapshot(encryption,8192).read(tx,{meetingId,transcriptId:head.id,revision:head.revision,snapshotHash:head.snapshot_hash}));
    assert.deepEqual(snapshot.rows.map(r=>r.text),[first.text,second.text]);
    importer=make();
    assert.deepEqual(await importer.importCompleted(session),{...imported,kind:'REPLAYED'});
    assert.equal((await rows(db,"SELECT id FROM outbox_events WHERE type='transcript.revision_ready.v1'")).length,1);
    candidate={...candidate,segments:[first,{...second,text:'different provider payload'}]};
    await assert.rejects(importer.importCompleted(session),/import-conflict/);
    candidate={...candidate,segments:[first,second]};
    permitted=false;
    assert.deepEqual(await importer.importCompleted(session),{kind:'UNAVAILABLE'});
    assert.equal((await rows(db,'SELECT id FROM transcript_inbox')).length,3);
  } finally {await db.close();}
});
