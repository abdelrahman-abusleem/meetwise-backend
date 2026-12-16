import { createHash, randomUUID } from 'node:crypto';
import {
  DuplicateCandidateReviewPolicy,
  type DuplicateCandidateRecord,
} from '../../domain/duplicate-candidate-review.policy';
import {
  computeTitleFingerprints,
  validateDuplicateDecisionInput,
  type DuplicateChoice,
  type DuplicateDecisionInput,
  type DuplicateSource,
} from '../../domain/duplicate-detection.policy';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import {
  PostgresReviewAuthorityStore,
  type ReviewAuthorityContext,
} from './postgres-review-authority.store';
import type { ProtectedReviewContent } from './protected-review-content';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
type Actor = Omit<ReviewAuthorityContext, 'meetingId'>;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVALID = 'duplicate-review-invalid';
const DENIED = 'duplicate-review-not-authorized';
const CONFLICT = 'duplicate-review-conflict';
const STALE = 'duplicate-review-stale-version';
const EVIDENCE_INVALID = 'duplicate-review-evidence-invalid';

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function asRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error(INVALID);
  return value as T[];
}

export interface DuplicateItemIndexInput {
  readonly itemId: string;
  readonly meetingId: string;
  readonly departmentId: string | null;
  readonly kind: string;
  readonly itemVersion: number;
  readonly title: string;
}

export interface DuplicateDecisionResult {
  readonly kind: 'DECIDED' | 'REPLAYED';
  readonly decisionId: string;
  readonly itemId: string;
  readonly itemVersion: number;
  readonly choice: DuplicateChoice;
  readonly source: DuplicateSource;
  readonly candidateRef: string | null;
}

export interface LinkExistingApprovalResult {
  readonly kind: 'APPROVED' | 'REPLAYED';
  readonly approvalId: string;
  readonly snapshotId: string;
  readonly duplicateDecisionId: string;
  readonly externalReferenceId: string;
}

async function isGlobalActor(read: Read, actorId: string): Promise<boolean> {
  if (!UUID.test(actorId)) return false;
  const rows = asRows<{ role: string }>(
    await read.$queryRaw`SELECT role::text AS role FROM users WHERE id = ${actorId}::uuid`,
  );
  return rows[0]?.role === 'OWNER' || rows[0]?.role === 'MANAGER';
}

async function isMeetingActiveScope(
  read: Read,
  meetingId: string,
): Promise<boolean> {
  const rows = asRows<{ lifecycle: string; departmentId: string | null }>(
    await read.$queryRaw`
      SELECT lifecycle, department_id AS "departmentId"
      FROM meetings WHERE id = ${meetingId}::uuid
    `,
  );
  const meeting = rows[0];
  if (!meeting || meeting.lifecycle === 'CANCELLED') return false;
  if (meeting.departmentId === null) return true;
  const dept = asRows<{ status: string }>(
    await read.$queryRaw`
      SELECT status FROM departments
      WHERE id = ${meeting.departmentId}::uuid
      FOR SHARE
    `,
  )[0];
  return dept?.status === 'ACTIVE';
}

async function isInternalCandidateVisibleToActor(
  read: Read,
  actorId: string,
  globalActor: boolean,
  candidateItemId: string,
): Promise<boolean> {
  if (!UUID.test(candidateItemId)) return false;
  const rows = asRows<{ visible: boolean }>(
    await read.$queryRaw`
      SELECT EXISTS (
        SELECT 1
        FROM analysis_items ci
        JOIN meetings cm ON cm.id = ci.meeting_id
        WHERE ci.id = ${candidateItemId}::uuid
          AND ci.status <> 'REJECTED'
          AND cm.lifecycle <> 'CANCELLED'
          AND (
            cm.department_id IS NULL
            OR EXISTS (
              SELECT 1 FROM departments cd
              WHERE cd.id = cm.department_id AND cd.status = 'ACTIVE'
            )
          )
          AND (
            (
              EXISTS (
                SELECT 1 FROM meeting_access ma
                WHERE ma.meeting_id = cm.id
                  AND ma.user_id = ${actorId}::uuid
                  AND ma.can_read_transcript = true
              )
              AND (
                cm.department_id IS NULL
                OR ${globalActor}::boolean
                OR EXISTS (
                  SELECT 1 FROM department_memberships dm
                  WHERE dm.department_id = cm.department_id
                    AND dm.user_id = ${actorId}::uuid
                    AND dm.revoked_at IS NULL
                )
              )
            )
            OR (
              cm.visibility = 'DEPARTMENT'
              AND cm.department_id IS NOT NULL
              AND (
                ${globalActor}::boolean
                OR EXISTS (
                  SELECT 1 FROM department_memberships dm
                  WHERE dm.department_id = cm.department_id
                    AND dm.user_id = ${actorId}::uuid
                    AND dm.revoked_at IS NULL
                )
              )
            )
            OR cm.visibility = 'COMPANY'
          )
      ) AS visible
    `,
  );
  return rows[0]?.visible === true;
}

/**
 * Queries whether an analysis item version has unresolved duplicate candidates
 * visible to the current actor (TM-22: hidden PRIVATE meetings NEVER leak via
 * approval-block existence oracles or deadlock approvers).
 */
export async function hasUnresolvedDuplicateCandidates(
  read: Read,
  itemId: string,
  itemVersion: number,
  actor: Readonly<{ actorId: string; systemRole?: string }>,
): Promise<boolean> {
  if (
    !UUID.test(itemId) ||
    !UUID.test(actor.actorId) ||
    !Number.isSafeInteger(itemVersion) ||
    itemVersion < 0
  )
    return false;
  const globalActor =
    actor.systemRole !== undefined
      ? actor.systemRole === 'OWNER' || actor.systemRole === 'MANAGER'
      : await isGlobalActor(read, actor.actorId);
  const rows = asRows<{ unresolved: boolean }>(
    await read.$queryRaw`
      SELECT (
        EXISTS (
          SELECT 1
          FROM duplicate_candidates c
          LEFT JOIN meetings cm ON cm.id = c.candidate_meeting_id
          WHERE c.item_id = ${itemId}::uuid
            AND c.item_version = ${itemVersion}::integer
            AND (
              c.source <> 'INTERNAL'
              OR (
                cm.id IS NOT NULL
                AND cm.lifecycle <> 'CANCELLED'
                AND (
                  cm.department_id IS NULL
                  OR EXISTS (
                    SELECT 1 FROM departments cd
                    WHERE cd.id = cm.department_id AND cd.status = 'ACTIVE'
                  )
                )
                AND (
                  (
                    EXISTS (
                      SELECT 1 FROM meeting_access ma
                      WHERE ma.meeting_id = cm.id
                        AND ma.user_id = ${actor.actorId}::uuid
                        AND ma.can_read_transcript = true
                    )
                    AND (
                      cm.department_id IS NULL
                      OR ${globalActor}::boolean
                      OR EXISTS (
                        SELECT 1 FROM department_memberships dm
                        WHERE dm.department_id = cm.department_id
                          AND dm.user_id = ${actor.actorId}::uuid
                          AND dm.revoked_at IS NULL
                      )
                    )
                  )
                  OR (
                    cm.visibility = 'DEPARTMENT'
                    AND cm.department_id IS NOT NULL
                    AND (
                      ${globalActor}::boolean
                      OR EXISTS (
                        SELECT 1 FROM department_memberships dm
                        WHERE dm.department_id = cm.department_id
                          AND dm.user_id = ${actor.actorId}::uuid
                          AND dm.revoked_at IS NULL
                      )
                    )
                  )
                  OR cm.visibility = 'COMPANY'
                )
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM duplicate_decisions d
          WHERE d.item_id = ${itemId}::uuid AND d.item_version = ${itemVersion}::integer
        )
      ) AS unresolved
    `,
  );
  return rows[0]?.unresolved === true;
}

export class PostgresDuplicateReviewStore {
  private readonly authority = new PostgresReviewAuthorityStore();
  private readonly candidatePolicy = new DuplicateCandidateReviewPolicy();
  private readonly key: Buffer;

  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    commitmentKey: Uint8Array,
    private readonly content?: ProtectedReviewContent,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      !(commitmentKey instanceof Uint8Array) ||
      commitmentKey.byteLength !== 32
    )
      throw new Error(INVALID);
    this.key = Buffer.from(commitmentKey);
  }

  /**
   * Computes keyed HMAC-SHA256 exact & normalized title fingerprints (zero
   * plaintext persisted in SQL) and records internal duplicate candidates
   * within the same department (or GENERAL own-scope).
   */
  async indexAndScanItem(
    tx: AnalysisRunSqlClient,
    input: DuplicateItemIndexInput,
  ): Promise<number> {
    if (
      !UUID.test(input.itemId) ||
      !UUID.test(input.meetingId) ||
      (input.departmentId !== null && !UUID.test(input.departmentId)) ||
      !Number.isSafeInteger(input.itemVersion) ||
      input.itemVersion < 0 ||
      !input.title.trim()
    )
      return 0;

    const { exactFingerprint, normalizedFingerprint } =
      computeTitleFingerprints(input.title, this.key);

    await tx.$executeRaw`
      INSERT INTO analysis_item_title_fingerprints(
        item_id, meeting_id, department_id, kind, item_version,
        exact_fingerprint, normalized_fingerprint, updated_at
      )
      VALUES(
        ${input.itemId}::uuid, ${input.meetingId}::uuid, ${input.departmentId}::uuid,
        ${input.kind}, ${input.itemVersion}::integer,
        ${exactFingerprint}, ${normalizedFingerprint}, CURRENT_TIMESTAMP
      )
      ON CONFLICT(item_id) DO UPDATE SET
        item_version = EXCLUDED.item_version,
        exact_fingerprint = EXCLUDED.exact_fingerprint,
        normalized_fingerprint = EXCLUDED.normalized_fingerprint,
        updated_at = CURRENT_TIMESTAMP
    `;

    const matches = asRows<{
      candidateItemId: string;
      candidateMeetingId: string;
      exactMatch: boolean;
    }>(
      await tx.$queryRaw`
        SELECT fp.item_id AS "candidateItemId",
          fp.meeting_id AS "candidateMeetingId",
          (fp.exact_fingerprint = ${exactFingerprint}) AS "exactMatch"
        FROM analysis_item_title_fingerprints fp
        JOIN analysis_items i ON i.id = fp.item_id
        JOIN meetings m ON m.id = fp.meeting_id
        WHERE fp.item_id <> ${input.itemId}::uuid
          AND fp.kind = ${input.kind}
          AND i.status <> 'REJECTED'
          AND m.lifecycle <> 'CANCELLED'
          AND (
            (${input.departmentId}::uuid IS NOT NULL AND fp.department_id = ${input.departmentId}::uuid)
            OR (${input.departmentId}::uuid IS NULL AND fp.department_id IS NULL)
          )
          AND (
            fp.exact_fingerprint = ${exactFingerprint}
            OR fp.normalized_fingerprint = ${normalizedFingerprint}
          )
        ORDER BY fp.updated_at DESC, fp.item_id
        LIMIT 25
      `,
    );

    let inserted = 0;
    for (const match of matches) {
      const matchKind = match.exactMatch ? 'EXACT' : 'NORMALIZED';
      const score = match.exactMatch ? 1.0 : 0.92;
      const preview = match.exactMatch
        ? 'Internal item match (exact title)'
        : 'Internal item match (normalized title)';
      const count = await tx.$executeRaw`
        INSERT INTO duplicate_candidates(
          id, item_id, item_version, source, match_kind, candidate_ref,
          candidate_item_id, candidate_meeting_id, score, safe_preview
        )
        VALUES(
          ${randomUUID()}::uuid, ${input.itemId}::uuid, ${input.itemVersion}::integer,
          'INTERNAL', ${matchKind}, ${match.candidateItemId},
          ${match.candidateItemId}::uuid, ${match.candidateMeetingId}::uuid,
          ${score}, ${preview}
        )
        ON CONFLICT(item_id, item_version, source, candidate_ref) DO NOTHING
      `;
      if (count === 1) inserted++;
    }
    return inserted;
  }

  /**
   * Lists visibility-scoped duplicate candidates for an analysis item (TM-22).
   * Scope is checked on BOTH the target item AND every internal candidate
   * meeting in SQL BEFORE pagination or counting so PRIVATE items never leak.
   */
  async listScopedCandidates(
    actor: Actor,
    itemId: string,
    query: Readonly<{ limit?: unknown; cursor?: unknown }> = {},
  ): Promise<Readonly<{
    itemId: string;
    itemVersion: number;
    candidateCount: number;
    candidates: readonly DuplicateCandidateRecord[];
    decision: Readonly<{
      decisionId: string;
      choice: DuplicateChoice;
      source: DuplicateSource;
      candidateRef: string | null;
      decidedAt: string;
    }> | null;
    nextCursor: string | null;
  }> | null> {
    if (!UUID.test(itemId)) throw new Error(INVALID);
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    if (
      (query.limit !== undefined &&
        (typeof query.limit !== 'string' ||
          !/^[1-9][0-9]{0,2}$/.test(query.limit))) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new Error(INVALID);

    let after: { computedAt: string; id: string } | null = null;
    if (query.cursor !== undefined) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.length > 256 ||
        !/^[a-zA-Z0-9_-]+$/.test(query.cursor)
      )
        throw new Error(INVALID);
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.from(query.cursor, 'base64url').toString('utf8'),
        );
      } catch {
        throw new Error(INVALID);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(INVALID);
      const v = parsed as Record<string, unknown>;
      if (
        Object.keys(v).sort().join(',') !== 'computedAt,id' ||
        typeof v.id !== 'string' ||
        !UUID.test(v.id) ||
        typeof v.computedAt !== 'string' ||
        new Date(v.computedAt).toISOString() !== v.computedAt
      )
        throw new Error(INVALID);
      after = { computedAt: v.computedAt, id: v.id };
    }

    return this.runner.$transaction(async (tx) => {
      const target = asRows<{ meetingId: string; itemVersion: number }>(
        await tx.$queryRaw`
          SELECT meeting_id AS "meetingId", item_version AS "itemVersion"
          FROM analysis_items WHERE id = ${itemId}::uuid
        `,
      )[0];
      if (!target) return null;

      const context = { ...actor, meetingId: target.meetingId };
      const facts = await this.authority.lockFacts(tx, context);
      if (!facts?.canReadTranscript) return null;
      const globalActor =
        facts.systemRole === 'OWNER' || facts.systemRole === 'MANAGER';

      if (this.content) {
        const existingFp = asRows<{ itemVersion: number }>(
          await tx.$queryRaw`
            SELECT item_version AS "itemVersion"
            FROM analysis_item_title_fingerprints WHERE item_id = ${itemId}::uuid
          `,
        )[0];
        if (!existingFp || existingFp.itemVersion !== target.itemVersion) {
          const loaded = await this.content.load(tx, target.meetingId, itemId);
          if (loaded) {
            await this.indexAndScanItem(tx, {
              itemId,
              meetingId: target.meetingId,
              departmentId: facts.departmentId,
              kind: loaded.kind,
              itemVersion: loaded.version,
              title: loaded.title,
            });
          }
        }
      }

      const countRows = asRows<{ total: number | string }>(
        await tx.$queryRaw`
          SELECT COUNT(*)::integer AS total
          FROM duplicate_candidates c
          LEFT JOIN meetings cm ON cm.id = c.candidate_meeting_id
          WHERE c.item_id = ${itemId}::uuid
            AND c.item_version = ${target.itemVersion}::integer
            AND (
              c.source <> 'INTERNAL'
              OR (
                cm.id IS NOT NULL
                AND cm.lifecycle <> 'CANCELLED'
                AND (
                  cm.department_id IS NULL
                  OR EXISTS (
                    SELECT 1 FROM departments cd
                    WHERE cd.id = cm.department_id AND cd.status = 'ACTIVE'
                  )
                )
                AND (
                  (
                    EXISTS (
                      SELECT 1 FROM meeting_access ma
                      WHERE ma.meeting_id = cm.id
                        AND ma.user_id = ${actor.actorId}::uuid
                        AND ma.can_read_transcript = true
                    )
                    AND (
                      cm.department_id IS NULL
                      OR ${globalActor}::boolean
                      OR EXISTS (
                        SELECT 1 FROM department_memberships dm
                        WHERE dm.department_id = cm.department_id
                          AND dm.user_id = ${actor.actorId}::uuid
                          AND dm.revoked_at IS NULL
                      )
                    )
                  )
                  OR (
                    cm.visibility = 'DEPARTMENT'
                    AND cm.department_id IS NOT NULL
                    AND (
                      ${globalActor}::boolean
                      OR EXISTS (
                        SELECT 1 FROM department_memberships dm
                        WHERE dm.department_id = cm.department_id
                          AND dm.user_id = ${actor.actorId}::uuid
                          AND dm.revoked_at IS NULL
                      )
                    )
                  )
                  OR cm.visibility = 'COMPANY'
                )
              )
            )
        `,
      );
      const candidateCount = Number(countRows[0]?.total ?? 0);

      const rows = asRows<{
        id: string;
        itemId: string;
        itemVersion: number;
        source: string;
        candidateRef: string;
        score: number;
        computedAt: Date;
        safePreview: string;
      }>(
        await tx.$queryRaw`
          SELECT c.id, c.item_id AS "itemId", c.item_version AS "itemVersion",
            c.source, c.candidate_ref AS "candidateRef", c.score,
            c.computed_at AS "computedAt", c.safe_preview AS "safePreview"
          FROM duplicate_candidates c
          LEFT JOIN meetings cm ON cm.id = c.candidate_meeting_id
          WHERE c.item_id = ${itemId}::uuid
            AND c.item_version = ${target.itemVersion}::integer
            AND (
              c.source <> 'INTERNAL'
              OR (
                cm.id IS NOT NULL
                AND cm.lifecycle <> 'CANCELLED'
                AND (
                  cm.department_id IS NULL
                  OR EXISTS (
                    SELECT 1 FROM departments cd
                    WHERE cd.id = cm.department_id AND cd.status = 'ACTIVE'
                  )
                )
                AND (
                  (
                    EXISTS (
                      SELECT 1 FROM meeting_access ma
                      WHERE ma.meeting_id = cm.id
                        AND ma.user_id = ${actor.actorId}::uuid
                        AND ma.can_read_transcript = true
                    )
                    AND (
                      cm.department_id IS NULL
                      OR ${globalActor}::boolean
                      OR EXISTS (
                        SELECT 1 FROM department_memberships dm
                        WHERE dm.department_id = cm.department_id
                          AND dm.user_id = ${actor.actorId}::uuid
                          AND dm.revoked_at IS NULL
                      )
                    )
                  )
                  OR (
                    cm.visibility = 'DEPARTMENT'
                    AND cm.department_id IS NOT NULL
                    AND (
                      ${globalActor}::boolean
                      OR EXISTS (
                        SELECT 1 FROM department_memberships dm
                        WHERE dm.department_id = cm.department_id
                          AND dm.user_id = ${actor.actorId}::uuid
                          AND dm.revoked_at IS NULL
                      )
                    )
                  )
                  OR cm.visibility = 'COMPANY'
                )
              )
            )
            AND (
              ${after?.computedAt ?? null}::timestamptz IS NULL
              OR (c.computed_at, c.id) > (${after?.computedAt ?? null}::timestamptz, ${after?.id ?? null}::uuid)
            )
          ORDER BY c.computed_at, c.id
          LIMIT ${limit + 1}::integer
        `,
      );

      const candidates: DuplicateCandidateRecord[] = [];
      for (const row of rows.slice(0, limit)) {
        const record: DuplicateCandidateRecord = {
          id: row.id,
          itemId: row.itemId,
          itemVersion: row.itemVersion,
          source: row.source,
          candidateRef: row.candidateRef,
          score: row.score,
          computedAt: row.computedAt.toISOString(),
          safePreview: row.safePreview,
        };
        const failure = this.candidatePolicy.validateCandidateRecord(record, {
          itemId,
          currentItemVersion: target.itemVersion,
        });
        if (failure !== null) throw new Error(INVALID);
        candidates.push(Object.freeze(record));
      }

      const [decisionRow] = asRows<{
        id: string;
        choice: DuplicateChoice;
        source: DuplicateSource;
        candidateRef: string | null;
        decidedAt: Date;
      }>(
        await tx.$queryRaw`
          SELECT id, choice, source, candidate_ref AS "candidateRef",
            decided_at AS "decidedAt"
          FROM duplicate_decisions
          WHERE item_id = ${itemId}::uuid AND item_version = ${target.itemVersion}::integer
        `,
      );

      const last = candidates.at(-1);
      const nextCursor =
        rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({ computedAt: last.computedAt, id: last.id }),
            ).toString('base64url')
          : null;

      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        return null;

      return Object.freeze({
        itemId,
        itemVersion: target.itemVersion,
        candidateCount,
        candidates: Object.freeze(candidates),
        decision: decisionRow
          ? Object.freeze({
              decisionId: decisionRow.id,
              choice: decisionRow.choice,
              source: decisionRow.source,
              candidateRef: decisionRow.candidateRef,
              decidedAt: decisionRow.decidedAt.toISOString(),
            })
          : null,
        nextCursor,
      });
    });
  }

  /**
   * Records an explicit human duplicate-review decision (WARN & CONFIRM) for
   * an item version without performing an outbound execution.
   */
  async decideDuplicate(
    actor: Actor,
    itemId: string,
    expectedVersion: number,
    input: DuplicateDecisionInput,
    requestHash: string,
  ): Promise<DuplicateDecisionResult> {
    if (
      !UUID.test(itemId) ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 ||
      expectedVersion > 2147483647 ||
      !/^[a-f0-9]{64}$/.test(requestHash)
    )
      throw new Error(INVALID);
    const validated = validateDuplicateDecisionInput(input);
    if (!validated.ok) throw new Error(INVALID);
    const payloadHash = digest([
      'duplicate-decision-v1',
      itemId,
      expectedVersion,
      validated.choice,
      validated.candidateRef,
      validated.source,
      validated.externalUrl,
      validated.reason,
    ]);

    return this.runner.$transaction(async (tx) => {
      // Canonical lock order: read meetingId unlocked, lock actor/meeting via
      // authority FIRST, then lock analysis_items FOR UPDATE.
      const pointer = asRows<{ meetingId: string }>(
        await tx.$queryRaw`
          SELECT meeting_id AS "meetingId"
          FROM analysis_items WHERE id = ${itemId}::uuid
        `,
      )[0];
      if (!pointer) throw new Error(DENIED);
      const context = { ...actor, meetingId: pointer.meetingId };
      const facts = await this.authority.lockFacts(tx, context);
      if (!facts?.canReadTranscript || facts.role !== 'APPROVER')
        throw new Error(DENIED);
      if (!(await isMeetingActiveScope(tx, pointer.meetingId)))
        throw new Error(CONFLICT);

      const target = asRows<{
        meetingId: string;
        itemVersion: number;
        status: string;
      }>(
        await tx.$queryRaw`
          SELECT meeting_id AS "meetingId", item_version AS "itemVersion", status
          FROM analysis_items
          WHERE id = ${itemId}::uuid AND meeting_id = ${pointer.meetingId}::uuid
          FOR UPDATE
        `,
      )[0];
      if (!target) throw new Error(DENIED);

      const receipt = asRows<{
        id: string;
        itemId: string;
        itemVersion: number;
        choice: DuplicateChoice;
        source: DuplicateSource;
        candidateRef: string | null;
        payloadHash: string;
      }>(
        await tx.$queryRaw`
          SELECT id, item_id AS "itemId", item_version AS "itemVersion", choice,
            source, candidate_ref AS "candidateRef", payload_hash AS "payloadHash"
          FROM duplicate_decisions
          WHERE decided_by_id = ${actor.actorId}::uuid
            AND key_hash = ${requestHash}
        `,
      )[0];
      if (receipt) {
        if (receipt.itemId !== itemId || receipt.payloadHash !== payloadHash)
          throw new Error(CONFLICT);
        return Object.freeze({
          kind: 'REPLAYED' as const,
          decisionId: receipt.id,
          itemId,
          itemVersion: receipt.itemVersion,
          choice: receipt.choice,
          source: receipt.source,
          candidateRef: receipt.candidateRef,
        });
      }

      if (target.itemVersion !== expectedVersion) throw new Error(STALE);
      if (target.status !== 'PENDING' && target.status !== 'NEEDS_EDITS')
        throw new Error(CONFLICT);

      if (
        validated.choice === 'LINK_EXISTING' &&
        validated.source === 'INTERNAL'
      ) {
        if (
          !validated.candidateRef ||
          !UUID.test(validated.candidateRef) ||
          validated.candidateRef === itemId
        )
          throw new Error(INVALID);
        const globalActor =
          facts.systemRole === 'OWNER' || facts.systemRole === 'MANAGER';
        const visible = await isInternalCandidateVisibleToActor(
          tx,
          actor.actorId,
          globalActor,
          validated.candidateRef,
        );
        if (!visible) throw new Error(DENIED);
      }

      const existingForVersion = asRows<{ id: string }>(
        await tx.$queryRaw`
          SELECT id FROM duplicate_decisions
          WHERE item_id = ${itemId}::uuid AND item_version = ${expectedVersion}::integer
        `,
      )[0];
      if (existingForVersion) throw new Error(CONFLICT);

      const decisionId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO duplicate_decisions(
          id, item_id, item_version, choice, source, candidate_ref,
          decided_by_id, key_hash, payload_hash, reason
        )
        VALUES(
          ${decisionId}::uuid, ${itemId}::uuid, ${expectedVersion}::integer,
          ${validated.choice}, ${validated.source}, ${validated.candidateRef},
          ${actor.actorId}::uuid, ${requestHash}, ${payloadHash}, ${validated.reason}
        )
      `;
      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        throw new Error(DENIED);

      return Object.freeze({
        kind: 'DECIDED' as const,
        decisionId,
        itemId,
        itemVersion: expectedVersion,
        choice: validated.choice,
        source: validated.source,
        candidateRef: validated.candidateRef,
      });
    });
  }

  /**
   * Approves an item with LINK_EXISTING: atomically persists approval_decisions
   * (duplicate_decision='LINK_EXISTING'), immutable approved_payload_snapshots,
   * duplicate_decisions, and external_references with ZERO outbound executions.
   */
  async approveLinkExisting(
    actor: Actor,
    meetingId: string,
    itemId: string,
    expectedVersion: number,
    requestHash: string,
    requestDigest: string,
    input: Readonly<{
      candidateRef: string;
      source?: DuplicateSource;
      externalUrl?: string | null;
      reason?: string | null;
    }>,
  ): Promise<LinkExistingApprovalResult> {
    if (
      !UUID.test(meetingId) ||
      !UUID.test(itemId) ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 ||
      expectedVersion > 2147483647 ||
      !/^[a-f0-9]{64}$/.test(requestHash) ||
      !/^[a-f0-9]{64}$/.test(requestDigest) ||
      !this.content
    )
      throw new Error(INVALID);

    const validated = validateDuplicateDecisionInput({
      choice: 'LINK_EXISTING',
      candidateRef: input.candidateRef,
      source: input.source ?? 'INTERNAL',
      externalUrl: input.externalUrl ?? null,
      reason: input.reason ?? null,
    });
    if (!validated.ok || !validated.candidateRef) throw new Error(INVALID);
    const candidateRef = validated.candidateRef;

    return this.runner.$transaction(async (tx) => {
      const context = { ...actor, meetingId };
      const facts = await this.authority.lockFacts(tx, context);
      if (!facts || facts.role !== 'APPROVER' || !facts.canReadTranscript)
        throw new Error(DENIED);
      if (!(await isMeetingActiveScope(tx, meetingId)))
        throw new Error(CONFLICT);

      const current = asRows<{
        id: string;
        runId: string;
        version: number;
        status: string;
        titleRef: string;
        bodyRef: string;
        validated: boolean;
      }>(
        await tx.$queryRaw`
          SELECT id, run_id AS "runId", item_version AS "version",
            status, title_encrypted_ref AS "titleRef", body_encrypted_ref AS "bodyRef",
            schema_fields_validated AS "validated"
          FROM analysis_items
          WHERE id = ${itemId}::uuid AND meeting_id = ${meetingId}::uuid
          FOR UPDATE
        `,
      )[0];
      if (!current) throw new Error(DENIED);

      const replay = asRows<{
        approvalId: string;
        snapshotId: string | null;
        version: number;
        digest: string;
        choice: string;
      }>(
        await tx.$queryRaw`
          SELECT a.id AS "approvalId", s.id AS "snapshotId",
            a.approved_item_version AS "version", a.request_digest AS "digest",
            a.duplicate_decision AS "choice"
          FROM approval_decisions a
          LEFT JOIN approved_payload_snapshots s ON s.approval_decision_id = a.id
          WHERE a.item_id = ${itemId}::uuid
            AND a.approver_id = ${actor.actorId}::uuid
            AND a.request_hash = ${requestHash}
        `,
      )[0];
      if (replay) {
        if (
          replay.version !== expectedVersion ||
          replay.digest !== requestDigest ||
          replay.choice !== 'LINK_EXISTING' ||
          !replay.snapshotId
        )
          throw new Error(CONFLICT);
        const dup = asRows<{ id: string }>(
          await tx.$queryRaw`
            SELECT id FROM duplicate_decisions
            WHERE item_id = ${itemId}::uuid AND item_version = ${expectedVersion}::integer
          `,
        )[0];
        const ref = asRows<{ id: string }>(
          await tx.$queryRaw`
            SELECT id FROM external_references
            WHERE analysis_item_id = ${itemId}::uuid AND approved_revision = ${expectedVersion}::integer
            LIMIT 1
          `,
        )[0];
        if (!dup || !ref) throw new Error(CONFLICT);
        return Object.freeze({
          kind: 'REPLAYED' as const,
          approvalId: replay.approvalId,
          snapshotId: replay.snapshotId,
          duplicateDecisionId: dup.id,
          externalReferenceId: ref.id,
        });
      }

      if (current.version !== expectedVersion) throw new Error(STALE);
      if (current.status !== 'PENDING' || !current.validated)
        throw new Error(CONFLICT);

      const evidence = asRows<{ id: string; status: string }>(
        await tx.$queryRaw`
          SELECT id, verification_status AS "status"
          FROM item_evidence
          WHERE item_id = ${itemId}::uuid
          ORDER BY id
          FOR UPDATE
        `,
      );
      if (
        evidence.length === 0 ||
        !evidence.every((entry) => entry.status === 'VERIFIED')
      )
        throw new Error(EVIDENCE_INVALID);

      if (validated.source === 'INTERNAL') {
        if (!UUID.test(candidateRef) || candidateRef === itemId)
          throw new Error(INVALID);
        const globalActor =
          facts.systemRole === 'OWNER' || facts.systemRole === 'MANAGER';
        const visible = await isInternalCandidateVisibleToActor(
          tx,
          actor.actorId,
          globalActor,
          candidateRef,
        );
        if (!visible) throw new Error(DENIED);
      }

      const loaded = await this.content!.load(tx, meetingId, itemId);
      if (
        !loaded ||
        loaded.version !== expectedVersion ||
        loaded.status !== 'PENDING'
      )
        throw new Error(DENIED);

      let reviewerId: string | null = null;
      if (expectedVersion > 0) {
        const editorRow = asRows<{ editorId: string }>(
          await tx.$queryRaw`
            SELECT editor_id AS "editorId" FROM review_revisions
            WHERE item_id = ${itemId}::uuid AND version = ${expectedVersion}::integer
          `,
        )[0];
        if (!editorRow || !UUID.test(editorRow.editorId))
          throw new Error(CONFLICT);
        reviewerId = editorRow.editorId;
      }

      const approvalId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO approval_decisions(
          id, item_id, approved_item_version, reviewer_id, approver_id,
          decision, duplicate_decision, request_hash, request_digest
        )
        VALUES(
          ${approvalId}::uuid, ${itemId}::uuid, ${expectedVersion}::integer,
          ${reviewerId}::uuid, ${actor.actorId}::uuid,
          'APPROVED', 'LINK_EXISTING', ${requestHash}, ${requestDigest}
        )
      `;

      const snapshotId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO approved_payload_snapshots(
          id, approval_decision_id, item_id, approved_revision,
          body_encrypted_ref, fingerprint
        )
        VALUES(
          ${snapshotId}::uuid, ${approvalId}::uuid, ${itemId}::uuid,
          ${expectedVersion}::integer, ${loaded.bodyRef}::uuid, ${loaded.fingerprint}
        )
      `;

      const updated = await tx.$executeRaw`
        UPDATE analysis_items SET status = 'APPROVED'
        WHERE id = ${itemId}::uuid AND meeting_id = ${meetingId}::uuid
          AND item_version = ${expectedVersion}::integer
          AND status = 'PENDING'
          AND schema_fields_validated
      `;
      if (updated !== 1) throw new Error(CONFLICT);

      let duplicateDecisionId: string;
      const existingDup = asRows<{
        id: string;
        choice: string;
        source: DuplicateSource;
        candidateRef: string | null;
      }>(
        await tx.$queryRaw`
          SELECT id, choice, source, candidate_ref AS "candidateRef"
          FROM duplicate_decisions
          WHERE item_id = ${itemId}::uuid AND item_version = ${expectedVersion}::integer
        `,
      )[0];
      if (existingDup) {
        if (
          existingDup.choice !== 'LINK_EXISTING' ||
          existingDup.candidateRef !== validated.candidateRef ||
          existingDup.source !== validated.source
        )
          throw new Error(CONFLICT);
        duplicateDecisionId = existingDup.id;
      } else {
        duplicateDecisionId = randomUUID();
        const dupKeyHash = digest([
          'link-existing-approval-v1',
          actor.actorId,
          requestHash,
        ]);
        await tx.$executeRaw`
          INSERT INTO duplicate_decisions(
            id, item_id, item_version, approval_decision_id, choice, source,
            candidate_ref, decided_by_id, key_hash, payload_hash, reason
          )
          VALUES(
            ${duplicateDecisionId}::uuid, ${itemId}::uuid, ${expectedVersion}::integer,
            ${approvalId}::uuid, 'LINK_EXISTING', ${validated.source},
            ${validated.candidateRef}, ${actor.actorId}::uuid,
            ${dupKeyHash}, ${requestDigest}, ${validated.reason}
          )
        `;
      }

      const externalReferenceId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO external_references(
          id, analysis_item_id, approved_revision, duplicate_decision_id,
          source, external_ref, external_url, linked_by_id
        )
        VALUES(
          ${externalReferenceId}::uuid, ${itemId}::uuid, ${expectedVersion}::integer,
          ${duplicateDecisionId}::uuid, ${validated.source},
          ${validated.candidateRef}, ${validated.externalUrl}, ${actor.actorId}::uuid
        )
      `;

      if (!(await this.authority.lockFacts(tx, context))?.canReadTranscript)
        throw new Error(DENIED);

      return Object.freeze({
        kind: 'APPROVED' as const,
        approvalId,
        snapshotId,
        duplicateDecisionId,
        externalReferenceId,
      });
    });
  }
}
