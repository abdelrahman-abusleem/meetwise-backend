const assert = require('node:assert/strict');

const additions = Object.freeze({
  aggregate_type: 'Meeting',
  event_version: 1,
  correlation_id: null,
  causation_id: null,
  attempts: 0,
  next_retry_at: null,
  locked_by: null,
  locked_until: null,
});

function expectedCancellationUpgradeSnapshot(before) {
  assert(
    before && typeof before === 'object' && !Array.isArray(before),
    'Invalid legacy preservation snapshot',
  );
  assert(Object.hasOwn(before, 'outbox'), 'Legacy outbox snapshot is required');
  assert(
    before.outbox === null || Array.isArray(before.outbox),
    'Invalid legacy outbox snapshot',
  );
  return {
    ...before,
    outbox:
      before.outbox?.map((row) => {
        assert(
          row && typeof row === 'object' && !Array.isArray(row),
          'Invalid legacy outbox row',
        );
        for (const field of Object.keys(additions)) {
          assert(
            !Object.hasOwn(row, field),
            'Unexpected dispatch field in legacy snapshot',
          );
        }
        return { ...row, ...additions };
      }) ?? null,
  };
}

module.exports = { expectedCancellationUpgradeSnapshot };
