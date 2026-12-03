const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AnalysisRunService,
} = require('../../libs/meetings/src/application/analysis-run.service.ts');
const runId = 'synthetic-run';
const query = { runId, attemptId: 'synthetic-attempt' };
function service(row, status = 'QUEUED') {
  const calls = [];
  const repository = {
    async getRunStateFacts() {
      return {
        runExists: true,
        status,
        version: 0,
        repairCount: 0,
        claimEligible: true,
        leaseCurrent: true,
      };
    },
    async claimQueuedRun(request) {
      calls.push(request);
      return { claimed: true, refusal: null, leaseAcquired: true, run: row };
    },
    async settleRun(request) {
      calls.push(request);
      return { settled: true, refusal: null, run: row };
    },
    async getReanalysisSourceFacts() {
      return {
        sourceRunExists: true,
        status: 'VALIDATED',
        version: 0,
        freshInputSnapshotReady: true,
      };
    },
    async createReanalysisRun(request) {
      calls.push(request);
      return {
        created: true,
        refusal: null,
        run: row,
        outboxRecorded: true,
        auditRecorded: true,
      };
    },
  };
  return { instance: new AnalysisRunService(repository), calls };
}
for (const count of [-1, 4, 1.5, NaN, Infinity, '1', null, undefined]) {
  for (const operation of ['claim', 'settle']) {
    test(
      operation + ' rejects malformed repair count ' + String(count),
      async () => {
        const row = {
          id: runId,
          status: operation === 'claim' ? 'RUNNING' : 'VALIDATED',
          repairCount: count,
        };
        const f = service(row, operation === 'claim' ? 'QUEUED' : 'RUNNING');
        await assert.rejects(
          operation === 'claim'
            ? f.instance.claimRun(query)
            : f.instance.settleRun({
                ...query,
                outcome: 'VALIDATED',
                schemaValidated: true,
                allEvidenceValid: true,
              }),
          (error) => error.message === 'analysis-run-row-mapping-corrupt',
        );
        assert.equal(f.calls.length, 1);
      },
    );
  }
}
for (const id of ['', ' ', '\n', null, undefined, 1]) {
  test('reanalysis rejects malformed new run ID ' + String(id), async () => {
    const f = service({ id, status: 'QUEUED', repairCount: 0 });
    await assert.rejects(
      f.instance.requestReanalysis({ runId }),
      (error) => error.message === 'analysis-run-row-mapping-corrupt',
    );
  });
}
for (const count of [0, 3]) {
  test(
    'accepted claim projects immutable safe fields at repair count ' + count,
    async () => {
      const row = {
        id: runId,
        status: 'RUNNING',
        repairCount: count,
        privateContent: 'synthetic-private',
      };
      const f = service(row);
      const result = await f.instance.claimRun(query);
      assert.equal(result.ok, true);
      assert.deepEqual(result.run, {
        id: runId,
        status: 'RUNNING',
        repairCount: count,
      });
      assert(Object.isFrozen(result.run));
      assert(Object.isFrozen(result));
      row.repairCount = 99;
      assert.equal(result.run.repairCount, count);
    },
  );
  for (const outcome of ['VALIDATED', 'NEEDS_REVIEW', 'FAILED']) {
    test(
      'settles ' + outcome + ' with valid repair count ' + count,
      async () => {
        const f = service(
          { id: runId, status: outcome, repairCount: count },
          'RUNNING',
        );
        const result = await f.instance.settleRun({
          ...query,
          outcome,
          schemaValidated: true,
          allEvidenceValid: true,
          repairPhaseConcluded: true,
          failureReason: 'synthetic-protected-reference',
        });
        assert.equal(result.ok, true);
        assert.equal(result.run.repairCount, count);
      },
    );
  }
}
test('reanalysis still accepts a distinct identified queued run', async () => {
  const f = service({ id: 'new-run', status: 'QUEUED', repairCount: 0 });
  const result = await f.instance.requestReanalysis({ runId });
  assert.equal(result.ok, true);
  assert.equal(result.run.id, 'new-run');
  assert(Object.isFrozen(result.run));
});
