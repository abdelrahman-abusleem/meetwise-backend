const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  AnalysisExecutionRedrive,
  ANALYSIS_EXECUTION_JOB,
} = require('../../libs/meetings/src/infrastructure/nest/analysis-execution.module.ts');

test('MW-015 AnalysisExecutionRedrive retries both unversioned and versioned (-v0) failed unclaimed jobs', async () => {
  for (const suffix of ['', '-v0']) {
    const runId = randomUUID();
    const expectedJobId = `analysis-run-${runId}${suffix}`;
    let retriedState = null;

    const read = {
      $queryRaw: async () => [{ id: runId }],
    };
    const queue = {
      getJob: async (id) => {
        if (id !== expectedJobId) return undefined;
        return {
          id: expectedJobId,
          name: ANALYSIS_EXECUTION_JOB,
          failedReason: 'analysis-runtime-unavailable',
          data: { runId },
          getState: async () => 'failed',
          retry: async (state) => {
            retriedState = state;
          },
        };
      },
    };

    const redrive = new AnalysisExecutionRedrive(read, queue);
    const result = await redrive.redriveUnclaimed(runId);
    assert.equal(result, 'OFFERED');
    assert.equal(retriedState, 'failed');
  }
});
