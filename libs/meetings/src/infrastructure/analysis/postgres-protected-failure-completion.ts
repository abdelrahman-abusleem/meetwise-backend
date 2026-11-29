import type {
  RunClaimRequest,
  RunSettleResult,
} from '../../application/analysis-run.repository';
import type { AnalysisFailureEnvelope } from './analysis-failure-envelope';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import { PostgresAnalysisFailureReasonStore } from './postgres-analysis-failure-reason.store';
import { PostgresAnalysisFailureSettlementStore } from './postgres-analysis-failure-settlement.store';

class SettlementRaceLost extends Error {}

// Bounded internal worker command. The two existing stores share the same
// transaction; a lost lease after encryption rolls back the staged content.
export class PostgresProtectedFailureCompletion {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly envelope: AnalysisFailureEnvelope,
  ) {
    if (!runner || typeof runner.$transaction !== 'function' || !envelope)
      throw new Error('analysis-failure-completion-config-required');
  }

  async complete(
    attempt: RunClaimRequest,
    reason: string,
  ): Promise<RunSettleResult> {
    if (!attempt || typeof attempt !== 'object')
      throw new Error('analysis-failure-completion-invalid');
    const context = Object.freeze({
      runId: attempt.runId,
      attemptId: attempt.attemptId,
      expectedVersion: attempt.expectedVersion,
    });
    try {
      return await this.runner.$transaction(async (tx) => {
        const scoped = this.scopedRunner(tx);
        const contents = new PostgresAnalysisFailureReasonStore(
          scoped,
          this.envelope,
        );
        const reasonRef = await contents.saveReason(context, reason);
        if (reasonRef === null) throw new SettlementRaceLost();
        const settlement = new PostgresAnalysisFailureSettlementStore(
          scoped,
          contents,
        );
        const result = await settlement.settleRun({
          ...context,
          outcome: 'FAILED',
          failureReason: reasonRef,
        });
        if (!result.settled) throw new SettlementRaceLost();
        return result;
      });
    } catch (error) {
      if (error instanceof SettlementRaceLost)
        return { settled: false, refusal: 'SETTLE_RACE_LOST', run: null };
      throw error;
    }
  }

  private scopedRunner(tx: AnalysisRunSqlClient): AnalysisRunSqlRunner {
    return {
      $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values),
      $executeRaw: (query, ...values) => tx.$executeRaw(query, ...values),
      $transaction: (work) => work(tx),
    };
  }
}
