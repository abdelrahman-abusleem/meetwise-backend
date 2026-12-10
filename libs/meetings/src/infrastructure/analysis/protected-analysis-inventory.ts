import type { AnalysisRunSqlRunner } from './postgres-analysis-run-lease.store';
import type { ProtectedReviewService } from './protected-review-content';
import {
  PostgresReviewAuthorityStore,
  type ReviewAuthorityContext,
} from './postgres-review-authority.store';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVALID = 'analysis-inventory-invalid';
const REQUEST_INVALID = 'analysis-inventory-request-invalid';
type Actor = Omit<ReviewAuthorityContext, 'meetingId'>;
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(INVALID);
  return value as Row;
}
function number(value: unknown): number {
  const result =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 0)
    throw new Error(INVALID);
  return result;
}
export class ProtectedAnalysisInventory {
  private readonly authority = new PostgresReviewAuthorityStore();
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly review: ProtectedReviewService,
  ) {}

  async run(actor: Actor, runId: string) {
    if (!UUID.test(runId)) throw new Error(REQUEST_INVALID);
    return this.runner.$transaction(async (tx) => {
      const located =
        await tx.$queryRaw`SELECT meeting_id AS "meetingId" FROM analysis_runs WHERE id=${runId}::uuid`;
      if (located.length !== 1) return null;
      const meetingId = row(located[0]).meetingId;
      if (typeof meetingId !== 'string' || !UUID.test(meetingId))
        throw new Error(INVALID);
      const context = { ...actor, meetingId };
      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        return null;
      const rows =
        await tx.$queryRaw`SELECT r.id,r.meeting_id AS "meetingId",r.state,r.version,r.transcript_revision AS "transcriptRevision",
        r.repair_count AS "repairCount",r.model_id AS "modelVersion",r.prompt_version AS "promptVersion",r.analysis_language AS "analysisOutputLanguage",
        r.token_input::text AS "inputTokens",r.token_output::text AS "outputTokens",
        (SELECT count(*)::int FROM analysis_chunk_review_batches b WHERE b.parent_run_id=r.id) AS "reviewBatchCount",
        (SELECT count(*)::int FROM analysis_chunks c WHERE c.run_id=r.id AND c.state='COMPLETE') AS "completeChunks",
        (SELECT count(*)::int FROM analysis_chunks c WHERE c.run_id=r.id AND c.state='PARTIAL') AS "partialChunks",
        (SELECT count(*)::int FROM analysis_chunks c WHERE c.run_id=r.id AND c.state IN ('PENDING','CALLING')) AS "pendingChunks",
        (SELECT COALESCE(sum(input_reserved),0)::text FROM analysis_chunks c WHERE c.run_id=r.id) AS "reservedInputTokens",
        (SELECT COALESCE(sum(output_reserved),0)::text FROM analysis_chunks c WHERE c.run_id=r.id) AS "reservedOutputTokens"
        FROM analysis_runs r WHERE r.id=${runId}::uuid AND r.meeting_id=${meetingId}::uuid`;
      if (rows.length !== 1) return null;
      const result = row(rows[0]);
      for (const key of [
        'version',
        'transcriptRevision',
        'repairCount',
        'inputTokens',
        'outputTokens',
        'reviewBatchCount',
        'completeChunks',
        'partialChunks',
        'pendingChunks',
        'reservedInputTokens',
        'reservedOutputTokens',
      ])
        result[key] = number(result[key]);
      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        return null;
      return { ...result, costEstimate: null };
    });
  }

  async items(
    actor: Actor,
    meetingId: string,
    query: Readonly<{ limit?: unknown; cursor?: unknown; runId?: unknown }>,
  ) {
    if (!UUID.test(meetingId)) throw new Error(REQUEST_INVALID);
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    if (
      (query.limit !== undefined &&
        (typeof query.limit !== 'string' ||
          !/^[1-9][0-9]{0,2}$/.test(query.limit))) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (query.runId !== undefined &&
        (typeof query.runId !== 'string' || !UUID.test(query.runId)))
    )
      throw new Error(REQUEST_INVALID);
    let after: { createdAt: string; id: string } | null = null;
    if (query.cursor !== undefined) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.length > 256 ||
        !/^[a-zA-Z0-9_-]+$/.test(query.cursor)
      )
        throw new Error(REQUEST_INVALID);
      const parsed: unknown = JSON.parse(
        Buffer.from(query.cursor, 'base64url').toString('utf8'),
      );
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(REQUEST_INVALID);
      const value = row(parsed);
      if (
        Object.keys(value).sort().join(',') !== 'createdAt,id' ||
        typeof value.id !== 'string' ||
        !UUID.test(value.id) ||
        typeof value.createdAt !== 'string' ||
        new Date(value.createdAt).toISOString() !== value.createdAt
      )
        throw new Error(REQUEST_INVALID);
      after = { id: value.id, createdAt: value.createdAt };
    }
    const runId = query.runId;
    return this.runner.$transaction(async (tx) => {
      const context = { ...actor, meetingId };
      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        return null;
      // Scope is checked before cursor/filter/pagination. No decrypted content
      // or encrypted storage references are returned by this inventory.
      const rows =
        await tx.$queryRaw`SELECT i.id,i.run_id AS "runId",i.item_version AS version,i.kind,i.status,i.created_at AS "createdAt",b.parent_run_id AS "parentRunId"
        FROM analysis_items i JOIN analysis_runs r ON r.id=i.run_id
        LEFT JOIN analysis_chunk_review_batches b ON b.child_run_id=i.run_id
        WHERE i.meeting_id=${meetingId}::uuid AND r.state IN ('VALIDATED','NEEDS_REVIEW')
          AND (${runId ?? null}::uuid IS NULL OR i.run_id=${runId ?? null}::uuid OR b.parent_run_id=${runId ?? null}::uuid)
          AND (${after?.createdAt ?? null}::timestamptz IS NULL OR (i.created_at,i.id)>(${after?.createdAt ?? null}::timestamptz,${after?.id ?? null}::uuid))
        ORDER BY i.created_at,i.id LIMIT ${limit + 1}::integer`;
      if (rows.length > limit + 1) throw new Error(INVALID);
      const result = rows.slice(0, limit).map((value) => {
        const item = row(value);
        if (
          !(item.createdAt instanceof Date) ||
          !Number.isFinite(item.createdAt.getTime()) ||
          typeof item.id !== 'string' ||
          !UUID.test(item.id)
        )
          throw new Error(INVALID);
        return {
          id: item.id,
          runId: item.runId,
          parentRunId: item.parentRunId,
          kind: item.kind,
          status: item.status,
          version: number(item.version),
          createdAt: item.createdAt.toISOString(),
        };
      });
      const last = result.at(-1);
      const nextCursor =
        rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({ createdAt: last.createdAt, id: last.id }),
            ).toString('base64url')
          : null;
      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        return null;
      return { items: result, nextCursor };
    });
  }

  async detail(actor: Actor, itemId: string) {
    if (!UUID.test(itemId)) throw new Error(REQUEST_INVALID);
    const located = await this.runner
      .$queryRaw`SELECT meeting_id AS "meetingId" FROM analysis_items WHERE id=${itemId}::uuid`;
    if (located.length !== 1) return null;
    const meetingId = row(located[0]).meetingId;
    if (typeof meetingId !== 'string' || !UUID.test(meetingId))
      throw new Error(INVALID);
    return this.review.read({ ...actor, meetingId, itemId });
  }
}
