import type {
  DispatchInstruction,
  ExternalExecutionProviderPort,
} from '../application/external-execution-provider.port';
import type { ExecutionSettleRequest } from '../application/execution-request.repository';
import type {
  ExecutionSnapshotIdentity,
  PostgresExternalExecutionStore,
} from './postgres-external-execution.store';

type Repository = Pick<
  PostgresExternalExecutionStore,
  | 'getExecutionFacts'
  | 'claimExecution'
  | 'settleDispatchOutcome'
  | 'markExpiredUnknown'
  | 'prepareReconciliation'
  | 'confirmReconciliation'
>;

export interface ExecutionProviderBindings {
  // Select only a preconfigured provider bound to this immutable connection,
  // route and target. No external I/O or user-provided endpoint selection.
  select(
    identity: ExecutionSnapshotIdentity,
  ): ExternalExecutionProviderPort | null;
}

export type ExecutionTurnVerdict =
  'ACK' | 'DEFER' | 'RETRY_REQUIRED' | 'RECONCILIATION_REQUIRED' | 'REFUSED';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Outcome = Pick<
  ExecutionSettleRequest,
  'command' | 'externalRef' | 'externalUrl' | 'reason'
>;
const unknownEffect: Outcome = { command: 'MARK_UNKNOWN' };

function outcome(value: unknown): Outcome {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return unknownEffect;
  const result = value as Record<string, unknown>;
  if (result.k === 'CONFIRMED') {
    if (
      typeof result.externalId !== 'string' ||
      !result.externalId.trim() ||
      result.externalId.length > 256 ||
      Array.from(result.externalId).some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      )
    )
      return unknownEffect;
    let url: string | undefined;
    if (result.externalUrl !== undefined) {
      if (
        typeof result.externalUrl !== 'string' ||
        result.externalUrl.length > 2048
      )
        return unknownEffect;
      try {
        const parsed = new URL(result.externalUrl);
        if (
          parsed.protocol !== 'https:' ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        )
          return unknownEffect;
        url = parsed.href;
      } catch {
        return unknownEffect;
      }
    }
    return {
      command: 'CONFIRM_SUCCESS',
      externalRef: result.externalId,
      ...(url ? { externalUrl: url } : {}),
    };
  }
  if (result.k === 'RETRYABLE_NO_EFFECT')
    return {
      command: 'RECORD_RETRYABLE_FAILURE',
      reason: 'provider-proven-no-effect',
    };
  if (result.k === 'PERMANENT_DENIED')
    return {
      command: 'RECORD_PERMANENT_FAILURE',
      reason: 'provider-permanent-denial',
    };
  return unknownEffect;
}

// The transaction containing the attempt must commit before any provider
// contact. A transport exception is UNKNOWN, never automatic permission to
// send a second request. Queue redelivery handles PENDING work only.
export class ExternalExecutionRuntime {
  constructor(
    private readonly repository: Repository,
    private readonly providers: ExecutionProviderBindings,
  ) {
    if (
      typeof repository?.getExecutionFacts !== 'function' ||
      typeof repository.claimExecution !== 'function' ||
      typeof repository.settleDispatchOutcome !== 'function' ||
      typeof repository.markExpiredUnknown !== 'function' ||
      typeof repository.prepareReconciliation !== 'function' ||
      typeof repository.confirmReconciliation !== 'function' ||
      typeof providers?.select !== 'function'
    )
      throw new Error('execution-runtime-config-invalid');
  }

  runTurn(executionId: string): Promise<ExecutionTurnVerdict> {
    return this.turn(executionId, false);
  }

  // Reserved for an explicitly authorized operator retry of proven no-effect
  // work. Ordinary queue redelivery cannot enter this branch. The operator's
  // observed attempt ordinal is a stale-retry fence: a retry enqueued for a
  // different attempt must be refused, not re-executed.
  retryProvenNoEffect(
    executionId: string,
    expectedAttemptCount?: number,
  ): Promise<ExecutionTurnVerdict> {
    return this.turn(executionId, true, expectedAttemptCount);
  }

  // Positive evidence only. Even a provider claiming NOT_FOUND_PROVEN is
  // insufficient here: search visibility and eventual consistency can lie.
  async reconcileUnknown(executionId: string): Promise<ExecutionTurnVerdict> {
    if (!UUID.test(executionId)) return 'REFUSED';
    const expected = await this.repository.prepareReconciliation(executionId);
    if (!expected) return 'RECONCILIATION_REQUIRED';
    let result: Outcome;
    try {
      const provider = this.providers.select(expected.identity);
      if (!provider) return 'RECONCILIATION_REQUIRED';
      const lookup = await provider.lookupExternalByCorrelation({
        executionId,
        operation: 'CREATE',
        destination: expected.identity.destination,
        targetKey: expected.identity.targetKey,
      });
      if (lookup.k !== 'FOUND') return 'RECONCILIATION_REQUIRED';
      result = outcome({ ...lookup, k: 'CONFIRMED' });
    } catch {
      return 'RECONCILIATION_REQUIRED';
    }
    if (result.command !== 'CONFIRM_SUCCESS' || !result.externalRef)
      return 'RECONCILIATION_REQUIRED';
    return (await this.repository.confirmReconciliation(
      expected,
      result.externalRef,
      result.externalUrl,
    ))
      ? 'ACK'
      : 'RECONCILIATION_REQUIRED';
  }

  private async turn(
    executionId: string,
    retry: boolean,
    expectedAttemptCount?: number,
  ): Promise<ExecutionTurnVerdict> {
    if (!UUID.test(executionId)) return 'REFUSED';
    const context = { executionId };
    const facts = await this.repository.getExecutionFacts(context);
    if (!facts.executionExists) return 'REFUSED';
    switch (facts.status) {
      case 'SUCCEEDED':
      case 'PERMANENT_FAILED':
      case 'CANCELLED':
        return 'ACK';
      case 'UNKNOWN':
        return 'RECONCILIATION_REQUIRED';
      case 'DISPATCHING':
        return (await this.repository.markExpiredUnknown(executionId))
          ? 'RECONCILIATION_REQUIRED'
          : 'DEFER';
      case 'RETRYABLE_FAILED':
        if (!retry) return 'RETRY_REQUIRED';
        if (
          expectedAttemptCount !== undefined &&
          facts.attemptCount !== expectedAttemptCount
        )
          return 'REFUSED';
        break;
      case 'PENDING':
        if (retry) return 'REFUSED';
        break;
      default:
        return 'REFUSED';
    }
    if (facts.attemptCount === null) return 'REFUSED';
    const claim = await this.repository.claimExecution(context, {
      status: retry ? 'RETRYABLE_FAILED' : 'PENDING',
      attemptCount: facts.attemptCount,
    });
    if (!claim.claimed) return 'DEFER';
    // Recheck that the claim was of the observed state, including its exact
    // attempt ordinal. A raced transition must not authorize another call.
    let result: Outcome;
    if (
      facts.attemptCount === null ||
      claim.run.attemptCount !== facts.attemptCount + 1
    ) {
      result = unknownEffect;
    } else {
      let provider: ExternalExecutionProviderPort | null = null;
      try {
        provider = this.providers.select(claim.binding);
      } catch {
        // No provider invocation happened.
      }
      if (!provider || typeof provider.executeDispatch !== 'function') {
        result = {
          command: 'RECORD_RETRYABLE_FAILURE',
          reason: 'provider-binding-unavailable',
        };
      } else {
        const instruction: DispatchInstruction = Object.freeze({
          executionId,
          operation: claim.run.operation,
          destination: claim.run.destination,
          targetKey: claim.run.targetKey,
          approvedSnapshotId: claim.dispatchPayload.approvedSnapshotId,
          approvedPayload: claim.dispatchPayload.payload,
        });
        try {
          result = outcome(await provider.executeDispatch(instruction));
        } catch {
          result = unknownEffect;
        }
      }
    }
    const settled = await this.repository.settleDispatchOutcome({
      ...context,
      fence: claim.fence,
      ...result,
    });
    if (!settled.settled) return 'RECONCILIATION_REQUIRED';
    if (settled.run.status === 'UNKNOWN') return 'RECONCILIATION_REQUIRED';
    if (settled.run.status === 'RETRYABLE_FAILED') return 'RETRY_REQUIRED';
    return 'ACK';
  }
}
