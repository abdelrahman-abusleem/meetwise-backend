import { randomUUID } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import type {
  ProtectedFailureIdentity,
  ProtectedFailureVerifier,
} from './postgres-analysis-failure-settlement.store';
import {
  AnalysisFailureEnvelope,
  requireFailureBinding,
} from './analysis-failure-envelope';

type Attempt = Omit<ProtectedFailureIdentity, 'reasonRef'>;
const CORRUPT = 'analysis-failure-content-corrupt';

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}

// Internal worker adapter, not a user-facing read API. The verifier is
// invoked under the same SQL transaction as FAILED settlement.
export class PostgresAnalysisFailureReasonStore implements ProtectedFailureVerifier {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly envelope: AnalysisFailureEnvelope,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !envelope ||
      typeof envelope.seal !== 'function' ||
      typeof envelope.open !== 'function'
    )
      throw new Error(CORRUPT);
  }

  async saveReason(attempt: Attempt, reason: string): Promise<string | null> {
    const binding = Object.freeze({
      runId: attempt.runId,
      attemptId: attempt.attemptId,
      expectedVersion: attempt.expectedVersion,
      reasonRef: randomUUID(),
    });
    requireFailureBinding(binding);
    const { runId, attemptId, expectedVersion } = binding;
    return this.runner.$transaction(async (tx) => {
      const locked = one(
        await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${runId}::uuid FOR UPDATE`,
      );
      if (!locked) return null;
      if (locked.id !== runId) throw new Error(CORRUPT);
      const current = one(
        await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${runId}::uuid AND state='RUNNING' AND attempt_id=${attemptId}::uuid AND version=${expectedVersion} AND leased_until>clock_timestamp()`,
      );
      if (!current) return null;
      if (current.id !== runId) throw new Error(CORRUPT);
      const existing = one(
        await tx.$queryRaw`SELECT id, encrypted_reason AS "encryptedReason" FROM analysis_failure_contents WHERE run_id=${runId}::uuid AND attempt_id=${attemptId}::uuid AND expected_version=${expectedVersion} FOR SHARE`,
      );
      if (existing) {
        if (typeof existing.id !== 'string') throw new Error(CORRUPT);
        const old = { ...binding, reasonRef: existing.id };
        if (this.envelope.open(existing.encryptedReason, old) !== reason)
          throw new Error('analysis-failure-content-conflict');
        return existing.id;
      }
      const sealed = this.envelope.seal(reason, binding);
      const inserted = one(
        await tx.$queryRaw`
        INSERT INTO analysis_failure_contents(id,run_id,attempt_id,expected_version,encrypted_reason)
        SELECT ${binding.reasonRef}::uuid,id,${attemptId}::uuid,${expectedVersion},${JSON.stringify(sealed)}::jsonb
        FROM analysis_runs WHERE id=${runId}::uuid AND state='RUNNING'
          AND attempt_id=${attemptId}::uuid AND version=${expectedVersion}
          AND leased_until>clock_timestamp()
        RETURNING id`,
      );
      if (!inserted) return null;
      if (inserted.id !== binding.reasonRef) throw new Error(CORRUPT);
      return binding.reasonRef;
    });
  }

  async verify(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    identity: ProtectedFailureIdentity,
  ): Promise<boolean> {
    requireFailureBinding(identity);
    const { runId, attemptId, expectedVersion, reasonRef } = identity;
    const stored = one(
      await read.$queryRaw`SELECT id,encrypted_reason AS "encryptedReason" FROM analysis_failure_contents WHERE id=${reasonRef}::uuid AND run_id=${runId}::uuid AND attempt_id=${attemptId}::uuid AND expected_version=${expectedVersion} FOR SHARE`,
    );
    if (!stored) return false;
    if (stored.id !== reasonRef) throw new Error(CORRUPT);
    try {
      this.envelope.open(stored.encryptedReason, identity);
      return true;
    } catch {
      return false;
    }
  }
}
