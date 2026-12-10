import type {
  AnalysisExecutionIdentity,
  AnalysisOutputAdmission,
} from './analysis-execution-runtime';
import type {
  ProtectedSettlementIdentity,
  ProtectedSettlementItem,
  ProtectedSettlementOutput,
} from './postgres-analysis-success-settlement.store';
import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';
import type {
  AnalysisContentPart,
  PostgresAnalysisOutputContentStore,
} from './postgres-analysis-output-content.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
type Verdict = 'VALIDATED' | 'NEEDS_REVIEW' | 'REPAIR' | 'FAILED';
interface SourceSegment {
  readonly segmentId: string;
  readonly text: string;
}
export interface AnalysisOutputSchema {
  readonly schemaVersion: string;
  readonly allowedKinds: readonly string[];
  readonly maxItems: number;
  readonly maxEvidencePerItem: number;
  readonly maxTextBytes: number;
  // Explicit current-purpose authority and authenticated exact revision.
  readSource(
    read: Read,
    identity: ProtectedSettlementIdentity,
  ): Promise<readonly SourceSegment[] | null>;
}
export interface AnalysisCandidate {
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly evidence: readonly { segmentId: string; quote: string }[];
}
const INVALID = 'analysis-output-admission-invalid';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KIND = /^[A-Z][A-Z0-9_]{0,63}$/;
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function exact(value: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

// The canonical extraction shape is versioned and explicitly configured.
// Unknown fields never become executable instructions, destinations or IDs.
export class PostgresAnalysisOutputAdmission implements AnalysisOutputAdmission {
  private readonly kinds: ReadonlySet<string>;

  constructor(
    private readonly store: PostgresAnalysisOutputContentStore,
    private readonly schema: AnalysisOutputSchema,
  ) {
    if (
      !store ||
      typeof store.stagePrepared !== 'function' ||
      typeof store.readManifest !== 'function' ||
      typeof store.open !== 'function' ||
      !schema ||
      typeof schema.schemaVersion !== 'string' ||
      !schema.schemaVersion.trim() ||
      !Array.isArray(schema.allowedKinds) ||
      !schema.allowedKinds.length ||
      !schema.allowedKinds.every(
        (kind) => typeof kind === 'string' && KIND.test(kind),
      ) ||
      !Number.isSafeInteger(schema.maxItems) ||
      schema.maxItems < 1 ||
      !Number.isSafeInteger(schema.maxEvidencePerItem) ||
      schema.maxEvidencePerItem < 1 ||
      schema.maxItems * (2 + schema.maxEvidencePerItem) > 1000 ||
      !Number.isSafeInteger(schema.maxTextBytes) ||
      schema.maxTextBytes < 1 ||
      typeof schema.readSource !== 'function'
    )
      throw new Error(INVALID);
    this.kinds = new Set(schema.allowedKinds);
  }

  private text(value: unknown): value is string {
    return (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      Buffer.byteLength(value, 'utf8') <= this.schema.maxTextBytes
    );
  }

  private async source(read: Read, identity: ProtectedSettlementIdentity) {
    const rows = await this.schema.readSource(
      {
        $queryRaw: (query, ...values) => read.$queryRaw(query, ...values),
      },
      identity,
    );
    if (!rows) return null;
    if (!Array.isArray(rows) || rows.length > 10000) throw new Error(INVALID);
    const map = new Map<string, string>();
    for (const row of rows as readonly SourceSegment[]) {
      if (
        !row ||
        typeof row.segmentId !== 'string' ||
        !UUID.test(row.segmentId) ||
        typeof row.text !== 'string' ||
        map.has(row.segmentId)
      )
        throw new Error(INVALID);
      map.set(row.segmentId, row.text);
    }
    return map;
  }

  private candidate(
    value: unknown,
    source: ReadonlyMap<string, string>,
  ): AnalysisCandidate | null {
    const row = record(value);
    if (
      !row ||
      !exact(row, ['kind', 'title', 'body', 'evidence']) ||
      typeof row.kind !== 'string' ||
      !this.kinds.has(row.kind) ||
      !this.text(row.title) ||
      !this.text(row.body) ||
      !Array.isArray(row.evidence) ||
      !row.evidence.length ||
      row.evidence.length > this.schema.maxEvidencePerItem
    )
      return null;
    const evidence: { segmentId: string; quote: string }[] = [];
    for (const value of row.evidence as unknown[]) {
      const entry = record(value);
      if (
        !entry ||
        !exact(entry, ['segmentId', 'quote']) ||
        typeof entry.segmentId !== 'string' ||
        !UUID.test(entry.segmentId) ||
        !this.text(entry.quote) ||
        !source.get(entry.segmentId)?.includes(entry.quote) ||
        evidence.some(
          (prior) =>
            prior.segmentId === entry.segmentId && prior.quote === entry.quote,
        )
      )
        return null;
      evidence.push({ segmentId: entry.segmentId, quote: entry.quote });
    }
    return { kind: row.kind, title: row.title, body: row.body, evidence };
  }

  async stage(
    identity: AnalysisExecutionIdentity,
    response: unknown,
    incompleteCoverage = false,
  ): Promise<Verdict> {
    if (identity.schemaVersion !== this.schema.schemaVersion)
      throw new Error(INVALID);
    const state: { verdict: Verdict; prepared: boolean } = {
      verdict: 'FAILED',
      prepared: false,
    };
    const staged = await this.store.stagePrepared(identity, async (read) => {
      state.prepared = true;
      const source = await this.source(read, identity);
      if (!source) return null;
      const root = record(response);
      if (
        !root ||
        !exact(root, ['items']) ||
        !Array.isArray(root.items) ||
        root.items.length > this.schema.maxItems
      ) {
        state.verdict = identity.repairCount < 3 ? 'REPAIR' : 'FAILED';
        return null;
      }
      const valid: AnalysisCandidate[] = [];
      for (const raw of root.items as unknown[]) {
        const item = this.candidate(raw, source);
        if (item) valid.push(item);
      }
      if (valid.length !== root.items.length) {
        if (identity.repairCount < 3) {
          state.verdict = 'REPAIR';
          return null;
        }
        if (!valid.length) return null;
      }
      const outcome =
        valid.length === root.items.length && !incompleteCoverage
          ? 'VALIDATED'
          : 'NEEDS_REVIEW';
      const parts: AnalysisContentPart[] = [];
      for (const item of valid) {
        parts.push(
          { purpose: 'TITLE', text: item.title },
          { purpose: 'BODY', text: item.body },
        );
        for (const evidence of item.evidence)
          parts.push({ purpose: 'QUOTE', text: evidence.quote });
      }
      state.verdict = outcome;
      return {
        parts,
        manifest: (refs) => {
          let index = 0;
          const next = () => {
            const ref = refs[index++];
            if (!ref) throw new Error(INVALID);
            return ref.contentRef;
          };
          const items = valid.map((item) => ({
            kind: item.kind,
            titleRef: next(),
            bodyRef: next(),
            schemaValidated: true,
            evidence: item.evidence.map((entry) => ({
              segmentId: entry.segmentId,
              quoteRef: next(),
              verified: true,
            })),
          }));
          if (index !== refs.length) throw new Error(INVALID);
          return JSON.stringify({
            outcome,
            schemaValidated: outcome === 'VALIDATED',
            repairPhaseConcluded: true,
            items,
          });
        },
      };
    });
    if (
      !state.prepared ||
      (!staged && state.verdict !== 'REPAIR' && state.verdict !== 'FAILED')
    )
      throw new Error('analysis-output-lease-lost');
    return state.verdict;
  }

  validateChunk(
    response: unknown,
    segments: readonly SourceSegment[],
    retained = false,
  ): Readonly<{
    items: readonly AnalysisCandidate[];
    complete: boolean;
  }> {
    const root = record(response);
    if (
      !root ||
      !exact(root, ['items']) ||
      !Array.isArray(root.items) ||
      root.items.length > this.schema.maxItems * (retained ? 4 : 1)
    )
      return { items: [], complete: false };
    const source = new Map(
      segments.map((segment) => [segment.segmentId, segment.text]),
    );
    const items: AnalysisCandidate[] = [];
    for (const raw of root.items as unknown[]) {
      const item = this.candidate(raw, source);
      if (item) items.push(item);
    }
    return { items, complete: items.length === root.items.length };
  }

  withStore(
    store: PostgresAnalysisOutputContentStore,
  ): PostgresAnalysisOutputAdmission {
    return new PostgresAnalysisOutputAdmission(store, this.schema);
  }

  async resolve(
    read: Read,
    identity: ProtectedSettlementIdentity,
  ): Promise<ProtectedSettlementOutput | null> {
    const source = await this.source(read, identity);
    if (!source) return null;
    const manifest = await this.store.readManifest(read, identity);
    if (!manifest) return null;
    // This structure was generated locally, encrypted and authenticated
    // against this exact attempt and version; it is not provider JSON.
    const raw: unknown = JSON.parse(manifest);
    const output = record(raw);
    if (
      !output ||
      !exact(output, [
        'outcome',
        'schemaValidated',
        'repairPhaseConcluded',
        'items',
      ]) ||
      (output.outcome !== 'VALIDATED' && output.outcome !== 'NEEDS_REVIEW') ||
      output.schemaValidated !== (output.outcome === 'VALIDATED') ||
      output.repairPhaseConcluded !== true ||
      !Array.isArray(output.items) ||
      output.items.length > this.schema.maxItems
    )
      throw new Error(INVALID);
    const items: ProtectedSettlementItem[] = [];
    const seen = new Set<string>();
    const open = async (ref: unknown, purpose: 'TITLE' | 'BODY' | 'QUOTE') => {
      if (typeof ref !== 'string' || !UUID.test(ref) || seen.has(ref))
        throw new Error(INVALID);
      seen.add(ref);
      const text = await this.store.open(read, {
        ...identity,
        contentRef: ref,
        purpose,
      });
      if (!this.text(text)) throw new Error(INVALID);
      return { ref, text };
    };
    for (const raw of output.items as unknown[]) {
      const item = record(raw);
      if (
        !item ||
        !exact(item, [
          'kind',
          'titleRef',
          'bodyRef',
          'schemaValidated',
          'evidence',
        ]) ||
        typeof item.kind !== 'string' ||
        !this.kinds.has(item.kind) ||
        item.schemaValidated !== true ||
        !Array.isArray(item.evidence) ||
        !item.evidence.length ||
        item.evidence.length > this.schema.maxEvidencePerItem
      )
        throw new Error(INVALID);
      const title = await open(item.titleRef, 'TITLE');
      const body = await open(item.bodyRef, 'BODY');
      const evidence: ProtectedSettlementItem['evidence'][number][] = [];
      for (const value of item.evidence as unknown[]) {
        const entry = record(value);
        if (
          !entry ||
          !exact(entry, ['segmentId', 'quoteRef', 'verified']) ||
          typeof entry.segmentId !== 'string' ||
          entry.verified !== true
        )
          throw new Error(INVALID);
        const quote = await open(entry.quoteRef, 'QUOTE');
        if (!source.get(entry.segmentId)?.includes(quote.text)) return null;
        evidence.push({
          segmentId: entry.segmentId,
          quoteRef: quote.ref,
          verified: true,
        });
      }
      items.push({
        kind: item.kind,
        titleRef: title.ref,
        bodyRef: body.ref,
        schemaValidated: true,
        evidence,
      });
    }
    return {
      ...identity,
      outcome: output.outcome,
      schemaValidated: output.schemaValidated,
      repairPhaseConcluded: true,
      items,
    };
  }
}
