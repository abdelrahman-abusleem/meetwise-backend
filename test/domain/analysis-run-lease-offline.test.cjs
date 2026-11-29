const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  PostgresAnalysisRunLeaseStore,
} = require('../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store.ts');
const id = randomUUID(),
  attemptId = randomUUID();
const query = { runId: id, attemptId, expectedVersion: 0 };
function fixture({ rows, audit = 1, failAudit = false } = {}) {
  const calls = [];
  let depth = 0,
    rolledBack = false;
  const client = {
    async $queryRaw(strings, ...values) {
      calls.push({ sql: strings.join('?'), values, depth });
      return rows ?? [{ id, status: 'RUNNING', repairCount: 0, version: 1 }];
    },
    async $executeRaw(strings, ...values) {
      assert.equal(depth, 1);
      calls.push({ sql: strings.join('?'), values, depth });
      if (failAudit) throw new Error('synthetic-audit-failure');
      return audit;
    },
  };
  const runner = {
    ...client,
    async $transaction(work) {
      depth++;
      try {
        return await work(client);
      } catch (error) {
        rolledBack = true;
        throw error;
      } finally {
        depth--;
      }
    },
  };
  return {
    runner,
    calls,
    rolledBack: () => rolledBack,
    store: new PostgresAnalysisRunLeaseStore({ runner, leaseSeconds: 60 }),
  };
}
test('construction requires a complete runner and an explicit technical lease bound', () => {
  const f = fixture();
  for (const options of [
    null,
    {},
    { runner: f.runner },
    { runner: f.runner, leaseSeconds: 0 },
    { runner: f.runner, leaseSeconds: 1.2 },
    { runner: f.runner, leaseSeconds: 2 ** 31 },
  ]) {
    assert.throws(
      () => new PostgresAnalysisRunLeaseStore(options),
      /analysis-run-postgres-config-required/,
    );
  }
  assert.equal(f.calls.length, 0);
});
test('claim mutates and audits in one transaction with a fresh database-time lease', async () => {
  const f = fixture();
  const result = await f.store.claimQueuedRun(query);
  assert.equal(result.claimed, true);
  assert.deepEqual(result.run, { id, status: 'RUNNING', repairCount: 0 });
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[0].depth, 1);
  assert.match(f.calls[0].sql, /FOR UPDATE/);
  assert.match(f.calls[1].sql, /clock_timestamp\(\)/);
  assert.match(f.calls[1].sql, /state = 'QUEUED'/);
  assert(f.calls[1].values.includes(attemptId));
  assert.match(f.calls[2].sql, /INSERT INTO analysis_run_audit/);
});
test('CAS loss returns a refusal and records no successful audit', async () => {
  const f = fixture({ rows: [] });
  assert.deepEqual(await f.store.claimQueuedRun(query), {
    claimed: false,
    refusal: 'CLAIM_RACE_LOST',
    run: null,
  });
  assert.equal(f.calls.length, 1);
});
test('repair requires an exact increment and active attempt checked at database write time', async () => {
  const f = fixture({
    rows: [{ id, status: 'RUNNING', repairCount: 3, version: 1 }],
  });
  const result = await f.store.persistRepairCall({
    ...query,
    expectedRepairCount: 2,
    repairCountAfter: 3,
  });
  assert.equal(result.persisted, true);
  assert.equal(result.run.repairCount, 3);
  assert.match(f.calls[0].sql, /FOR UPDATE/);
  assert.match(f.calls[1].sql, /leased_until > clock_timestamp\(\)/);
  assert.match(f.calls[1].sql, /attempt_id =/);
  assert(!f.calls[1].sql.includes('leased_until ='));
});
test('repair CAS loss is explicit and has no audit', async () => {
  const f = fixture({ rows: [] });
  assert.deepEqual(
    await f.store.persistRepairCall({
      ...query,
      expectedRepairCount: 0,
      repairCountAfter: 1,
    }),
    { persisted: false, refusal: 'REPAIR_RACE_LOST', run: null },
  );
  assert.equal(f.calls.length, 1);
});
for (const change of [
  (q) => ({ ...q, runId: 'invalid' }),
  (q) => ({ ...q, attemptId: '' }),
  (q) => ({ ...q, expectedVersion: -1 }),
])
  test(
    'invalid identity/version refuses before SQL ' + change.toString(),
    async () => {
      const f = fixture();
      await assert.rejects(
        f.store.claimQueuedRun(change(query)),
        /analysis-run-postgres-command-invalid/,
      );
      assert.equal(f.calls.length, 0);
    },
  );
for (const [before, after] of [
  [3, 4],
  [0, 2],
  [1, 1],
  [-1, 0],
  [0, '1'],
])
  test(
    'invalid repair increment ' + before + '/' + after + ' refuses before SQL',
    async () => {
      const f = fixture();
      await assert.rejects(
        f.store.persistRepairCall({
          ...query,
          expectedRepairCount: before,
          repairCountAfter: after,
        }),
        /analysis-run-postgres-command-invalid/,
      );
      assert.equal(f.calls.length, 0);
    },
  );
for (const row of [
  { id: randomUUID(), status: 'RUNNING', repairCount: 0, version: 1 },
  { id, status: 'QUEUED', repairCount: 0, version: 1 },
  { id, status: 'RUNNING', repairCount: 4, version: 1 },
  { id, status: 'RUNNING', repairCount: 0, version: 2 },
])
  test('corrupt mutation result refuses before audit', async () => {
    const f = fixture({ rows: [row] });
    await assert.rejects(
      f.store.claimQueuedRun(query),
      /analysis-run-postgres-row-invalid/,
    );
    assert(
      !f.calls.some((call) =>
        call.sql.includes('INSERT INTO analysis_run_audit'),
      ),
    );
    assert(f.rolledBack());
  });
for (const options of [{ audit: 0 }, { failAudit: true }])
  test('audit failure aborts the transaction', async () => {
    const f = fixture(options);
    await assert.rejects(
      f.store.claimQueuedRun(query),
      /analysis-run-postgres-audit-required|synthetic-audit-failure/,
    );
    assert(f.rolledBack());
  });
test('missing run facts are explicit without fabricated state', async () => {
  const f = fixture({ rows: [] });
  assert.deepEqual(await f.store.getRunStateFacts(query), {
    runExists: false,
    status: null,
    repairCount: null,
    version: null,
    claimEligible: false,
    leaseCurrent: false,
  });
});
test('stored facts are mapped from current SQL facts and contain no extra adapter fields', async () => {
  const f = fixture({
    rows: [
      {
        id,
        status: 'RUNNING',
        repairCount: 2,
        version: 4,
        claimEligible: false,
        leaseCurrent: true,
        private: 'synthetic',
      },
    ],
  });
  assert.deepEqual(await f.store.getRunStateFacts(query), {
    runExists: true,
    status: 'RUNNING',
    repairCount: 2,
    version: 4,
    claimEligible: false,
    leaseCurrent: true,
  });
  assert.equal(f.calls[0].depth, 0);
});
test('nonboolean lease facts fail closed', async () => {
  const f = fixture({
    rows: [
      {
        id,
        status: 'RUNNING',
        repairCount: 0,
        version: 1,
        claimEligible: false,
        leaseCurrent: 'true',
      },
    ],
  });
  await assert.rejects(
    f.store.getRunStateFacts(query),
    /analysis-run-postgres-row-invalid/,
  );
});
