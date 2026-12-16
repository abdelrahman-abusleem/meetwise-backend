const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const {
  AnalysisContentEnvelope,
} = require('../../libs/meetings/src/infrastructure/analysis/analysis-content-envelope.ts');
const {
  AnalysisFailureEnvelope,
} = require('../../libs/meetings/src/infrastructure/analysis/analysis-failure-envelope.ts');
const {
  PostgresAnalysisOutputContentStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-content.store.ts');
const {
  PostgresAnalysisOutputAdmission,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-output-admission.ts');
const {
  GeminiAnalysisModel,
} = require('../../libs/meetings/src/infrastructure/analysis/gemini-analysis-model.ts');
const {
  ChunkedAnalysisRuntime,
} = require('../../libs/meetings/src/infrastructure/analysis/chunked-analysis-runtime.ts');
const {
  AnalysisExecutionRuntime,
} = require('../../libs/meetings/src/infrastructure/analysis/analysis-execution-runtime.ts');
const {
  PostgresAnalysisChunksStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-chunks.store.ts');
const {
  TranscriptChunkPlanner,
} = require('../../libs/meetings/src/infrastructure/analysis/transcript-chunk-planner.ts');
const { createHash } = require('node:crypto');
const {
  ProtectedAnalysisInventory,
} = require('../../libs/meetings/src/infrastructure/analysis/protected-analysis-inventory.ts');
const {
  ProtectedReviewContent,
  ProtectedReviewService,
} = require('../../libs/meetings/src/infrastructure/analysis/protected-review-content.ts');
const {
  PostgresDuplicateIndexStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-index.store.ts');
const hash = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
function sqlClient(db) {
  const query = (parts, values) =>
    db.query(
      parts.reduce((text, part, i) => text + (i ? '$' + i : '') + part, ''),
      values,
    );
  return {
    $queryRaw: async (parts, ...values) => (await query(parts, values)).rows,
    $executeRaw: async (parts, ...values) =>
      (await query(parts, values)).affectedRows,
  };
}
async function fixture(options = {}) {
  const db = new PGlite();
  try {
    const root = path.resolve(__dirname, '../../prisma/migrations');
    for (const name of readdirSync(root)
      .filter((x) => /^\d/.test(x))
      .sort())
      await db.exec(
        readFileSync(path.join(root, name, 'migration.sql'), 'utf8'),
      );
    const user = randomUUID(),
      meeting = randomUUID(),
      bot = randomUUID(),
      event = randomUUID(),
      transcript = randomUUID(),
      run = randomUUID();
    const source = [
      {
        segmentId: randomUUID(),
        text: 'Original English technicalTerm '.repeat(3),
      },
      { segmentId: randomUUID(), text: 'النص الأصلي العربي API '.repeat(3) },
    ];
    await db.transaction(async (tx) => {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
      await tx.query(
        "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic owner','OWNER','unusable',clock_timestamp())",
        [user, user + '@example.invalid'],
      );
      await tx.query(
        "INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'GENERAL','COMPANY','Synthetic chunk meeting',$2,$2)",
        [meeting, user],
      );
      await tx.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'MEETING_ADMIN')",
        [meeting, user],
      );
      await tx.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,0)',
        [bot, meeting],
      );
      await tx.query(
        "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'synthetic',$1::uuid::text,clock_timestamp(),'test','{}')",
        [event, meeting, bot],
      );
      for (const [ordinal, segment] of source.entries())
        await tx.query(
          'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [
            segment.segmentId,
            meeting,
            bot,
            event,
            ordinal,
            ordinal * 100,
            ordinal * 100 + 99,
            '1'.repeat(64),
            String(ordinal + 2).repeat(64),
          ],
        );
      await tx.query(
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [transcript, meeting, bot, '1'.repeat(64)],
      );
      for (const [ordinal, segment] of source.entries())
        await tx.query(
          'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,$4)',
          [transcript, meeting, segment.segmentId, ordinal],
        );
      await tx.query(
        "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language) VALUES($1,$2,$3,1,$4,$5,'template','prompt','schema','gemini-fixture','ar')",
        [run, meeting, transcript, '1'.repeat(64), '2'.repeat(64)],
      );
      await tx.query(
        "INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,payload) VALUES($1,'analysis.requested.v1','AnalysisRun',$2::uuid,0,jsonb_build_object('runId',$2::uuid::text))",
        [randomUUID(), run],
      );
    });
    const runner = {
      ...sqlClient(db),
      $transaction: (work) => db.transaction((tx) => work(sqlClient(tx))),
    };
    const key = Buffer.alloc(32, 7),
      keys = {
        activeVersion: () => 'fixture-v1',
        keyFor: (v) => (v === 'fixture-v1' ? key : undefined),
      };
    const envelope = new AnalysisContentEnvelope(keys, 100000),
      failureEnvelope = new AnalysisFailureEnvelope(keys, 16384);
    const content = new PostgresAnalysisOutputContentStore(runner, envelope);
    const output = new PostgresAnalysisOutputAdmission(content, {
      schemaVersion: 'schema',
      allowedKinds: ['DECISION'],
      maxItems: 10,
      maxEvidencePerItem: 2,
      maxTextBytes: 4096,
      readSource: async () => source,
    });
    let countCalls = 0;
    let calls = 0,
      authorized = true;
    const requested = [];
    const candidate = (segment, title = 'Decision') => ({
      kind: 'DECISION',
      title,
      body: 'Grounded synthetic decision',
      evidence: [
        { segmentId: segment.segmentId, quote: segment.text.slice(0, 16) },
      ],
    });
    const model = new GeminiAnalysisModel(
      {
        apiKey: 'fixture-not-live',
        modelId: 'gemini-fixture',
        templateVersion: 'template',
        promptVersion: 'prompt',
        schemaVersion: 'schema',
        allowedKinds: ['DECISION'],
        maxItems: 10,
        maxEvidencePerItem: 2,
        maxOutputTokens: 64,
        maxRequestBytes: 16384,
        maxResponseBytes: 16384,
        timeoutMs: 1000,
      },
      async (url, request) => {
        if (url.endsWith(':countTokens')) {
          if (
            options.tokenizer &&
            options.tokenizer(++countCalls, calls) === false
          )
            throw new Error('Synthetic tokenizer unavailable');
          return new Response('{"totalTokens":100}');
        }
        calls++;
        const segments = JSON.parse(
          JSON.parse(request.body).contents[0].parts[0].text,
        ).segments;
        requested.push(segments.map((x) => x.segmentId));
        const result = options.response
          ? options.response(calls, segments, candidate)
          : { items: [candidate(segments.at(-1))] };
        return new Response(
          JSON.stringify({
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5 },
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify(result) }] },
              },
            ],
          }),
        );
      },
    );
    const limits = {
      maxInputTokens: 1000,
      maxChunkBytes: 128,
      overlapBytes: 0,
      maxChunks: 20,
      maxCountRequests: 80,
      maxRunInputTokens: 10000,
      maxRunOutputTokens: options.outputBudget ?? 640,
    };
    const chunkEnvelope = options.chunkEnvelope ?? envelope;
    const bindings = {
      runner,
      leaseSeconds: 10,
      admission: {
        prepare: async () => (authorized ? { input: source } : null),
      },
      model,
      output,
      failureEnvelope,
      ...(options.onItemSettled
        ? {
            onItemSettled: (tx, settled) =>
              options.onItemSettled(tx, settled, content),
          }
        : {}),
    };
    const runtime = new ChunkedAnalysisRuntime(
      bindings,
      model,
      output,
      chunkEnvelope,
      limits,
      64,
      options.maxBatchItems ?? 10,
      async () => authorized,
    );
    const bound = new AnalysisExecutionRuntime({
      ...bindings,
      chunked: runtime,
    });
    const finish = async () => {
      for (let i = 0; i < 30; i++) {
        await bound.runTurn(run);
        const row = (
          await db.query('SELECT state FROM analysis_runs WHERE id=$1', [run])
        ).rows[0];
        if (['VALIDATED', 'NEEDS_REVIEW', 'FAILED'].includes(row.state))
          return row.state;
      }
      throw Error('fixture exceeded turn bound');
    };
    return {
      db,
      runner,
      run,
      source,
      limits,
      envelope,
      candidate,
      finish,
      bound,
      output,
      content,
      model,
      bindings,
      get calls() {
        return calls;
      },
      requested,
      setAuthorized: (value) => {
        authorized = value;
      },
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}

test('bounded durable turns aggregate original evidence and account actual provider usage', async () => {
  const f = await fixture();
  try {
    assert.equal(await f.finish(), 'VALIDATED');
    assert.equal(f.calls, 2);
    const run = (
      await f.db.query(
        'SELECT token_input,token_output FROM analysis_runs WHERE id=$1',
        [f.run],
      )
    ).rows[0];
    assert.equal(Number(run.token_input), 200);
    assert.equal(Number(run.token_output), 10);
    assert.equal(
      (
        await f.db.query('SELECT * FROM analysis_items WHERE run_id=$1', [
          f.run,
        ])
      ).rows.length,
      2,
    );
    const stored = (
      await f.db.query('SELECT encrypted_result FROM analysis_chunks')
    ).rows;
    assert(!JSON.stringify(stored).includes('Grounded synthetic decision'));
    const before = f.calls;
    await f.bound.runTurn(f.run);
    assert.equal(f.calls, before);
  } finally {
    await f.db.close();
  }
});

test('valid early extraction survives a later repair response with different valid items', async () => {
  const f = await fixture({
    response: (call, segments, candidate) =>
      call === 1
        ? {
            items: [candidate(segments[0], 'First valid'), { kind: 'INVALID' }],
          }
        : {
            items: [
              candidate(
                segments[0],
                call === 2 ? 'Repaired valid' : 'Next chunk',
              ),
            ],
          },
  });
  try {
    assert.equal(await f.finish(), 'VALIDATED');
    assert.equal(f.calls, 3);
    assert.equal(
      (
        await f.db.query('SELECT * FROM analysis_items WHERE run_id=$1', [
          f.run,
        ])
      ).rows.length,
      3,
    );
    assert.equal(
      (
        await f.db.query('SELECT repair_count FROM analysis_runs WHERE id=$1', [
          f.run,
        ])
      ).rows[0].repair_count,
      1,
    );
  } finally {
    await f.db.close();
  }
});

test('repairs and multiple chunks overflow into reviewable batches without losing candidates', async () => {
  const f = await fixture({
    response: (call, segments, candidate) => ({
      items: [
        ...Array.from({ length: 6 }, (_, index) =>
          candidate(segments.at(-1), `Candidate ${call}/${index}`),
        ),
        ...(call === 1 ? [{ kind: 'INVALID' }] : []),
      ],
    }),
  });
  try {
    assert.equal(await f.finish(), 'VALIDATED');
    assert.equal(f.calls, 3);
    assert.equal(
      (await f.db.query('SELECT * FROM analysis_items')).rows.length,
      18,
    );
    assert.equal(
      (await f.db.query('SELECT * FROM analysis_chunk_review_batches')).rows
        .length,
      1,
    );
    const states = (
      await f.db.query('SELECT state FROM analysis_runs')
    ).rows.map((x) => x.state);
    assert.deepEqual(states, ['VALIDATED', 'VALIDATED']);
  } finally {
    await f.db.close();
  }
});

test('tokenizer failures after completed chunks retry within a durable bound and preserve reviewable partials', async () => {
  const f = await fixture({
    tokenizer: (_count, generations) => generations < 1,
  });
  try {
    assert.equal(await f.finish(), 'NEEDS_REVIEW');
    assert.equal(f.calls, 1);
    assert.equal(
      (await f.db.query('SELECT * FROM analysis_items')).rows.length,
      1,
    );
    assert.equal(
      (
        await f.db.query(
          'SELECT count_failures FROM analysis_chunks WHERE ordinal=1',
        )
      ).rows[0].count_failures,
      3,
    );
  } finally {
    await f.db.close();
  }
});

test('global generation repair ceiling is not multiplied by the number of chunks', async () => {
  const f = await fixture({
    response: () => ({ items: [{ kind: 'INVALID' }] }),
  });
  try {
    assert.equal(await f.finish(), 'NEEDS_REVIEW');
    assert.equal(f.calls, 5);
    assert.equal(
      (
        await f.db.query('SELECT repair_count FROM analysis_runs WHERE id=$1', [
          f.run,
        ])
      ).rows[0].repair_count,
      3,
    );
    assert.deepEqual(
      (
        await f.db.query('SELECT calls FROM analysis_chunks ORDER BY ordinal')
      ).rows.map((x) => x.calls),
      [4, 1],
    );
    const usage = (
      await f.db.query(
        'SELECT token_input,token_output FROM analysis_runs WHERE id=$1',
        [f.run],
      )
    ).rows[0];
    assert.equal(Number(usage.token_input), 500);
    assert.equal(Number(usage.token_output), 25);
  } finally {
    await f.db.close();
  }
});

test('finalization resumes after a child batch commits and root staging fails', async () => {
  const f = await fixture({
    response: (call, segments, candidate) => ({
      items: Array.from({ length: 6 }, (_, index) =>
        candidate(segments.at(-1), `Candidate ${call}/${index}`),
      ),
    }),
  });
  try {
    const stage = f.output.stage.bind(f.output);
    let fail = true;
    f.output.stage = async (...args) => {
      if (fail) {
        fail = false;
        throw new Error('Synthetic finalization outage');
      }
      return stage(...args);
    };
    let verdict;
    for (let i = 0; i < 10; i++) {
      verdict = await f.bound.runTurn(f.run);
      if (verdict === 'RECONCILIATION_REQUIRED') break;
    }
    assert.equal(verdict, 'RECONCILIATION_REQUIRED');
    assert.equal(f.calls, 2);
    assert.equal(
      (await f.db.query('SELECT state FROM analysis_runs WHERE id=$1', [f.run]))
        .rows[0].state,
      'RUNNING',
    );
    assert.equal(
      (await f.db.query('SELECT * FROM analysis_chunk_review_batches')).rows
        .length,
      1,
    );
    await f.db.query(
      "UPDATE analysis_runs SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [f.run],
    );
    assert.equal(await f.finish(), 'VALIDATED');
    assert.equal(f.calls, 2);
    assert.equal(
      (await f.db.query('SELECT * FROM analysis_items')).rows.length,
      12,
    );
    assert.equal(
      (await f.db.query('SELECT * FROM analysis_chunk_review_batches')).rows
        .length,
      1,
    );
  } finally {
    await f.db.close();
  }
});

test('all review batches are discoverable with authorization before pagination and fresh content checks', async () => {
  const f = await fixture({
    response: (call, segments, candidate) => ({
      items: Array.from({ length: 6 }, (_, index) =>
        candidate(segments.at(-1), `Candidate ${call}/${index}`),
      ),
    }),
  });
  try {
    assert.equal(await f.finish(), 'VALIDATED');
    const meetingId = (
      await f.db.query('SELECT meeting_id FROM analysis_runs WHERE id=$1', [
        f.run,
      ])
    ).rows[0].meeting_id;
    const user = randomUUID(),
      family = randomUUID();
    await f.db.query(
      "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic reviewer','OWNER','unusable',clock_timestamp())",
      [user, user + '@example.invalid'],
    );
    await f.db.query(
      "INSERT INTO auth_sessions(id,user_id,refresh_hash,token_version,expires_at,updated_at) VALUES($1,$2,$3,0,clock_timestamp()+interval '1 day',clock_timestamp())",
      [family, user, 'synthetic-' + family],
    );
    const actor = { actorId: user, familyId: family, tokenVersion: 0 };
    const content = new ProtectedReviewContent(
      f.content,
      f.output,
      Buffer.alloc(32, 9),
    );
    const review = new ProtectedReviewService(f.runner, content, {
      authorize: async () => true,
      duplicateComplete: async () => true,
    });
    const inventory = new ProtectedAnalysisInventory(f.runner, review);
    assert.equal(await inventory.run(actor, f.run), null);
    assert.equal(await inventory.items(actor, meetingId, { limit: '5' }), null);
    await f.db.query(
      "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'REVIEWER')",
      [meetingId, user],
    );
    assert.equal(await inventory.items(actor, meetingId, { limit: '5' }), null);
    await f.db.query(
      'UPDATE meeting_access SET can_read_transcript=true WHERE meeting_id=$1 AND user_id=$2',
      [meetingId, user],
    );
    const run = await inventory.run(actor, f.run);
    assert.equal(run.reviewBatchCount, 1);
    const ids = new Set();
    let cursor;
    do {
      const page = await inventory.items(actor, meetingId, {
        limit: '5',
        runId: f.run,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of page.items) {
        assert(!ids.has(item.id));
        ids.add(item.id);
        assert.equal(item.title, undefined);
        assert.equal(item.body, undefined);
        assert.equal((await inventory.detail(actor, item.id)).id, item.id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(ids.size, 12);
    await f.db.query(
      'UPDATE meeting_access SET can_read_transcript=false WHERE meeting_id=$1 AND user_id=$2',
      [meetingId, user],
    );
    assert.equal(await inventory.items(actor, meetingId, { limit: '5' }), null);
    assert.equal(await inventory.detail(actor, [...ids][0]), null);
  } finally {
    await f.db.close();
  }
});

test('budget exhaustion preserves completed extraction and settles truthful partial coverage', async () => {
  const f = await fixture({ outputBudget: 64 });
  try {
    assert.equal(await f.finish(), 'NEEDS_REVIEW');
    assert.equal(f.calls, 1);
    assert.deepEqual(
      (
        await f.db.query('SELECT state FROM analysis_chunks ORDER BY ordinal')
      ).rows.map((x) => x.state),
      ['COMPLETE', 'PARTIAL'],
    );
    assert.equal(
      (
        await f.db.query('SELECT * FROM analysis_items WHERE run_id=$1', [
          f.run,
        ])
      ).rows.length,
      1,
    );
  } finally {
    await f.db.close();
  }
});

test('lost claimed chunk recovers with a fresh fence; completed chunks are not requested again', async () => {
  const f = await fixture();
  try {
    await f.bound.runTurn(f.run);
    assert.equal(f.calls, 1);
    const planner = new TranscriptChunkPlanner(f.limits);
    const settingsHash = hash([
      'analysis-chunks-v1',
      planner.fingerprint,
      f.limits.maxRunInputTokens,
      f.limits.maxRunOutputTokens,
      64,
      10,
    ]);
    const store = new PostgresAnalysisChunksStore(f.runner, f.envelope, 10, {
      settingsHash,
      maxInputTokens: f.limits.maxRunInputTokens,
      maxOutputTokens: f.limits.maxRunOutputTokens,
    });
    const identity = await store.claim(f.run);
    assert.equal(typeof identity, 'object');
    const reserved = await store.reserve(identity, 1, 100, 64);
    assert(reserved);
    await f.db.query(
      "UPDATE analysis_runs SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [f.run],
    );
    assert.equal(await f.finish(), 'VALIDATED');
    assert.equal(f.calls, 2);
    assert.equal(
      f.requested.filter((ids) => ids.includes(f.source[0].segmentId)).length,
      1,
    );
    await assert.rejects(
      store.finish(reserved, 1, [], true, null),
      /lease-lost/,
    );
    assert.equal(
      (
        await f.db.query('SELECT repair_count FROM analysis_runs WHERE id=$1', [
          f.run,
        ])
      ).rows[0].repair_count,
      1,
    );
  } finally {
    await f.db.close();
  }
});

test('overflow child batch sealed with a distinct chunkEnvelope still decrypts and indexes duplicate fingerprints', async () => {
  const chunkKey = Buffer.alloc(32, 0x77);
  const distinctChunkEnvelope = new AnalysisContentEnvelope(
    {
      activeVersion: () => 'chunk-v1',
      keyFor: (v) => (v === 'chunk-v1' ? chunkKey : undefined),
    },
    100000,
  );
  const duplicateIndex = new PostgresDuplicateIndexStore(
    Buffer.alloc(32, 0x55),
  );
  const f = await fixture({
    chunkEnvelope: distinctChunkEnvelope,
    maxBatchItems: 1,
    onItemSettled: async (tx, settled, rootContent) => {
      const title =
        settled.title ??
        (await rootContent.open(tx, {
          runId: settled.runId,
          attemptId: settled.attemptId,
          expectedVersion: settled.expectedVersion,
          contentRef: settled.titleRef,
          purpose: 'TITLE',
        }));
      assert.ok(title, 'Title must open using the matching envelope');
      await duplicateIndex.indexAndScanItem(tx, {
        itemId: settled.itemId,
        meetingId: settled.meetingId,
        departmentId: null,
        kind: settled.kind,
        itemVersion: settled.itemVersion,
        title,
      });
    },
  });
  try {
    assert.equal(await f.finish(), 'VALIDATED');
    const items = (await f.db.query('SELECT id FROM analysis_items')).rows;
    const fingerprints = (
      await f.db.query('SELECT item_id FROM analysis_item_title_fingerprints')
    ).rows;
    const childBatches = (
      await f.db.query('SELECT child_run_id FROM analysis_chunk_review_batches')
    ).rows;
    assert.ok(
      childBatches.length >= 1,
      'Must materialize at least one overflow review batch',
    );
    assert.equal(
      fingerprints.length,
      items.length,
      'Both root and distinct-envelope overflow batch items must be indexed',
    );
  } finally {
    await f.db.close();
  }
});
