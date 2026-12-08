import { ExternalExecutionRuntime } from './external-execution-runtime';

const EXECUTION_ID = '22222222-2222-2222-2222-222222222222';

interface RecordedClaim {
  readonly expected?: { status: string; attemptCount: number };
}

function runtimeWith() {
  const claims: RecordedClaim[] = [];
  const repository = {
    getExecutionFacts: () =>
      Promise.resolve({
        executionExists: true,
        status: 'RETRYABLE_FAILED',
        attemptCount: 1,
        operation: 'CREATE',
        destination: 'github',
        targetKey: 'org/repo',
        storedExternalId: null,
      }),
    markExpiredUnknown: () => Promise.resolve(false),
    claimExecution: (
      _context: unknown,
      expected?: { status: string; attemptCount: number },
    ) => {
      claims.push({ expected });
      return Promise.resolve({
        claimed: false,
        refusal: 'CLAIM_RACE_LOST' as const,
        run: null,
        dispatchPayload: null,
      });
    },
    settleDispatchOutcome: () => Promise.resolve({ settled: true }),
    prepareReconciliation: () => Promise.resolve(null),
    confirmReconciliation: () => Promise.resolve(true),
  };
  const providers = { select: () => null };
  // The runtime boundary is exercised through the same structural ports the
  // production store implements; the fake only records the fenced claim.
  const runtime = new ExternalExecutionRuntime(
    repository as unknown as ConstructorParameters<
      typeof ExternalExecutionRuntime
    >[0],
    providers,
  );
  return { runtime, claims };
}

describe('external execution runtime retry fence', () => {
  it('refuses a retry whose authorized ordinal no longer matches the row', async () => {
    const { runtime, claims } = runtimeWith();
    await expect(runtime.retryProvenNoEffect(EXECUTION_ID, 2)).resolves.toBe(
      'REFUSED',
    );
    expect(claims).toHaveLength(0);
  });

  it('claims with the exact fenced state and ordinal for a matching retry', async () => {
    const { runtime, claims } = runtimeWith();
    await expect(runtime.retryProvenNoEffect(EXECUTION_ID, 1)).resolves.toBe(
      'DEFER',
    );
    expect(claims).toHaveLength(1);
    expect(claims[0]?.expected).toEqual({
      status: 'RETRYABLE_FAILED',
      attemptCount: 1,
    });
  });

  it('never enters the retry branch from ordinary queue redelivery', async () => {
    const { runtime, claims } = runtimeWith();
    await expect(runtime.runTurn(EXECUTION_ID)).resolves.toBe('RETRY_REQUIRED');
    expect(claims).toHaveLength(0);
  });
});
