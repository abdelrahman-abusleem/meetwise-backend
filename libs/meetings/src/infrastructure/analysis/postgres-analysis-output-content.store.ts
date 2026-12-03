import { randomUUID } from 'node:crypto';
import {
  AnalysisContentEnvelope,
  type AnalysisContentIdentity,
  requireContentBinding,
} from './analysis-content-envelope';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

type Attempt = Omit<AnalysisContentIdentity, 'contentRef' | 'purpose'>;
type Purpose = Exclude<AnalysisContentIdentity['purpose'], 'MANIFEST'>;
export interface AnalysisContentPart {
  readonly purpose: Purpose;
  readonly text: string;
}

interface StagingPlan {
  readonly parts: readonly AnalysisContentPart[];
  readonly manifest?: (refs: readonly AnalysisContentIdentity[]) => string;
}

const CORRUPT = 'analysis-output-content-corrupt';
const MAX_PARTS = 1000;

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(CORRUPT);
  return row as Record<string, unknown>;
}

// Internal storage, not a content authorization or model validation policy.
// All parts are encrypted and committed together under the active lease.
export class PostgresAnalysisOutputContentStore {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly envelope: AnalysisContentEnvelope,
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

  async stage(
    attempt: Attempt,
    parts: readonly AnalysisContentPart[],
  ): Promise<readonly AnalysisContentIdentity[] | null> {
    return this.stagePrepared(attempt, () => Promise.resolve({ parts }));
  }

  async stagePrepared(
    attempt: Attempt,
    prepare: (
      read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    ) => Promise<StagingPlan | null>,
  ): Promise<readonly AnalysisContentIdentity[] | null> {
    if (!attempt || typeof prepare !== 'function') throw new Error(CORRUPT);
    requireContentBinding({
      ...attempt,
      contentRef: randomUUID(),
      purpose: 'MANIFEST',
    });
    const { runId, attemptId, expectedVersion } = attempt;
    return this.runner.$transaction(async (tx) => {
      const locked = one(
        await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${runId}::uuid FOR UPDATE`,
      );
      if (!locked) return null;
      if (locked.id !== runId) throw new Error(CORRUPT);
      const current = one(
        await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${runId}::uuid
          AND state='RUNNING' AND attempt_id=${attemptId}::uuid
          AND version=${expectedVersion} AND leased_until>clock_timestamp()`,
      );
      if (!current) return null;
      if (current.id !== runId) throw new Error(CORRUPT);
      const plan = await prepare({
        $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values),
      });
      if (!plan) return null;
      if (
        !Array.isArray(plan.parts) ||
        (!plan.parts.length && !plan.manifest) ||
        plan.parts.length > MAX_PARTS
      )
        throw new Error(CORRUPT);
      const seal = (
        purpose: AnalysisContentIdentity['purpose'],
        text: string,
      ) => {
        const identity = Object.freeze({
          runId,
          attemptId,
          expectedVersion,
          contentRef: randomUUID(),
          purpose,
        });
        return { identity, ciphertext: this.envelope.seal(text, identity) };
      };
      const sealed = plan.parts.map((part: AnalysisContentPart) => {
        if (!part || !['TITLE', 'BODY', 'QUOTE'].includes(part.purpose))
          throw new Error(CORRUPT);
        return seal(part.purpose, part.text);
      });
      const refs = Object.freeze(sealed.map(({ identity }) => identity));
      if (plan.manifest) sealed.push(seal('MANIFEST', plan.manifest(refs)));
      for (const { identity, ciphertext } of sealed) {
        const count = await tx.$executeRaw`
          INSERT INTO analysis_output_contents
            (id,run_id,attempt_id,expected_version,purpose,encrypted_content)
          VALUES (${identity.contentRef}::uuid,${runId}::uuid,${attemptId}::uuid,
            ${expectedVersion},${identity.purpose},${JSON.stringify(ciphertext)}::jsonb)
        `;
        if (count !== 1) throw new Error(CORRUPT);
      }
      const stillCurrent = one(
        await tx.$queryRaw`SELECT id FROM analysis_runs WHERE id=${runId}::uuid
          AND state='RUNNING' AND attempt_id=${attemptId}::uuid
          AND version=${expectedVersion} AND leased_until>clock_timestamp()`,
      );
      if (!stillCurrent || stillCurrent.id !== runId)
        throw new Error('analysis-output-lease-lost');
      return refs;
    });
  }

  async readManifest(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    attempt: Attempt,
  ): Promise<string | null> {
    const { runId, attemptId, expectedVersion } = attempt;
    const stored = one(
      await read.$queryRaw`SELECT id,encrypted_content AS "encryptedContent"
        FROM analysis_output_contents WHERE run_id=${runId}::uuid
          AND attempt_id=${attemptId}::uuid AND expected_version=${expectedVersion}
          AND purpose='MANIFEST' FOR SHARE`,
    );
    if (!stored) return null;
    if (typeof stored.id !== 'string') throw new Error(CORRUPT);
    return this.envelope.open(stored.encryptedContent, {
      runId,
      attemptId,
      expectedVersion,
      contentRef: stored.id,
      purpose: 'MANIFEST',
    });
  }

  // Caller must supply an authorized transaction-scoped reader. This does
  // not expose an endpoint or grant access based on possession of a UUID.
  async open(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    identity: AnalysisContentIdentity,
  ): Promise<string | null> {
    requireContentBinding(identity);
    const { runId, attemptId, expectedVersion, contentRef, purpose } = identity;
    const stored = one(
      await read.$queryRaw`SELECT id, encrypted_content AS "encryptedContent"
        FROM analysis_output_contents WHERE id=${contentRef}::uuid
          AND run_id=${runId}::uuid AND attempt_id=${attemptId}::uuid
          AND expected_version=${expectedVersion} AND purpose=${purpose} FOR SHARE`,
    );
    if (!stored) return null;
    if (stored.id !== contentRef) throw new Error(CORRUPT);
    return this.envelope.open(stored.encryptedContent, identity);
  }
}
