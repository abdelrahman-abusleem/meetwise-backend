const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPlan, runPlan, qualityPlan } = require('../run-phase7-verification.cjs');

const plan = () =>
  buildPlan(
    { 'typecheck:api': 'tsc', 'typecheck:export-adapters': 'tsc', test: 'jest' },
    ['test/infrastructure/example.test.cjs'],
  );

test('verification plan uses the compiled export adapter before cross-process tests and includes disposable integration suites', () => {
  const stages = plan();
  const index = (id) => stages.findIndex((stage) => stage.id === id);
  assert(index('schema') < index('prisma-client'));
  assert(index('export-adapter-build') < index('meetings'));
  assert.deepEqual(stages[index('meetings')].requires, ['export-adapter-build']);
  for (const id of ['postgres-redis-e2e', 'security-integration'])
    assert.equal(stages[index(id)].fixture, true);
  for (const id of ['embedded-postgres', 'infrastructure', 'typecheck:api'])
    assert(index(id) >= 0);
});

test('all successful stages are required for a passing verification', async () => {
  const report = await runPlan(plan(), async () => ({ status: 0 }));
  assert.equal(report.passed, true);
  assert(Object.values(report.stages).every((value) => value === 'PASS'));
  assert.equal((await runPlan([], async () => ({ status: 0 }))).passed, false);
});

test('failed prerequisites block dependent work but independent checks continue', async () => {
  const executed = [];
  const report = await runPlan(plan(), async (stage) => {
    executed.push(stage.id);
    return { status: stage.id === 'prisma-client' ? 1 : 0 };
  });
  assert.equal(report.passed, false);
  assert.equal(report.stages['prisma-client'], 'FAIL');
  for (const id of ['meetings', 'build', 'jest', 'postgres-redis-e2e']) {
    assert.equal(report.stages[id], 'BLOCKED');
    assert(!executed.includes(id));
  }
  for (const id of ['lint', 'infrastructure', 'persistence'])
    assert.equal(report.stages[id], 'PASS');
});

test('timeouts, missing subprocess results, signals and cleanup errors never pass', async () => {
  for (const outcome of [
    null,
    { status: null },
    { status: 0, error: new Error('timeout') },
    { status: 0, signal: 'SIGTERM' },
    { status: 0, cleanupError: new Error('cleanup') },
  ]) {
    const report = await runPlan([{ id: 'stage', requires: [] }], async () => outcome);
    assert.equal(report.passed, false);
    assert.equal(report.stages.stage, 'FAIL');
  }
  const report = await runPlan([{ id: 'stage', requires: [] }], async () => {
    throw new Error('startup');
  });
  assert.equal(report.stages.stage, 'FAIL');
});

test('invalid verification plans fail before executing any stage', async () => {
  const valid = { id: 'first', requires: [] };
  for (const invalid of [
    [valid, { id: 'first', requires: [] }],
    [valid, { id: 'second', requires: ['missing'] }],
    [{ id: 'first', requires: ['first'] }],
    [{ id: 'first', requires: ['later'] }, { id: 'later', requires: [] }],
    [{ id: '', requires: [] }],
    [{ id: 'first', requires: null }],
  ]) {
    let calls = 0;
    const report = await runPlan(invalid, async () => {
      calls += 1;
      return { status: 0 };
    });
    assert.equal(report.passed, false);
    assert.equal(calls, 0);
    assert.deepEqual(report.stages, {});
  }
});

test('six required quality checks cover every full verification stage without removing prerequisites', () => {
  const full = plan();
  const groups = ['build', 'typecheck', 'lint', 'unit', 'e2e', 'security'];
  const covered = new Set();
  for (const group of groups) {
    const selected = qualityPlan(full, group);
    const prior = new Set();
    assert(selected.length > 0);
    for (const stage of selected) {
      assert(stage.requires.every((id) => prior.has(id)));
      prior.add(stage.id);
      covered.add(stage.id);
    }
  }
  assert.deepEqual([...covered].sort(), full.map((stage) => stage.id).sort());
  assert.deepEqual(qualityPlan(full, 'lint').map((stage) => stage.id), ['schema', 'prisma-client', 'lint']);
  assert.deepEqual(qualityPlan(full, 'e2e').map((stage) => stage.id), ['schema', 'prisma-client', 'build', 'postgres-redis-e2e']);
  assert.throws(() => qualityPlan(full, 'unknown'));
  assert.throws(() => qualityPlan([...full, { id: 'new-unassigned', requires: [] }], 'build'));
});
