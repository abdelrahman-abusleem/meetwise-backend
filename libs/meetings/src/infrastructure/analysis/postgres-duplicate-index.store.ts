import { randomUUID } from 'node:crypto';
import {
  computeTitleFingerprints,
  type DuplicateChoice,
} from '../../domain/duplicate-detection.policy';
import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INVALID = 'duplicate-review-invalid';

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

export interface VisibleDuplicateCandidateRow {
  readonly id: string;
  readonly itemId: string;
  readonly itemVersion: number;
  readonly source: string;
  readonly candidateRef: string;
  readonly score: number;
  readonly computedAt: Date;
  readonly safePreview: string;
}

export async function isGlobalActor(
  read: Read,
  actorId: string,
): Promise<boolean> {
  if (!UUID.test(actorId)) return false;
  const rows = asRows<{ role: string }>(
    await read.$queryRaw`
      SELECT role::text AS role FROM users WHERE id = ${actorId}::uuid
    `,
  );
  return rows[0]?.role === 'OWNER' || rows[0]?.role === 'MANAGER';
}

/**
 * Single authoritative TM-22 visibility check for an internal analysis item:
 * excludes REJECTED items, CANCELLED meetings, inactive departments, cross-dept
 * items, and PRIVATE meetings where the actor lacks current transcript access.
 */
export async function isInternalCandidateVisibleToActor(
  read: Read,
  actorId: string,
  globalActor: boolean,
  targetDepartmentId: string | null,
  candidateItemId: string,
): Promise<boolean> {
  if (!UUID.test(actorId) || !UUID.test(candidateItemId)) return false;
  if (targetDepartmentId !== null && !UUID.test(targetDepartmentId))
    return false;
  const rows = asRows<{ visible: boolean }>(
    await read.$queryRaw`
      SELECT EXISTS (
        SELECT 1
        FROM analysis_items ci
        JOIN meetings cm ON cm.id = ci.meeting_id
        WHERE ci.id = ${candidateItemId}::uuid
          AND ci.status <> 'REJECTED'
          AND cm.lifecycle <> 'CANCELLED'
          AND cm.department_id IS NOT DISTINCT FROM ${targetDepartmentId}::uuid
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
 * Single authoritative TM-22 scoped candidate query helper used by both
 * listScopedCandidates (pagination + total count) and isDuplicateGateSatisfied.
 * Consistently excludes REJECTED internal candidates, CANCELLED meetings,
 * disabled departments, cross-department matches, and hidden PRIVATE meetings.
 */
export async function queryVisibleDuplicateCandidates(
  read: Read,
  params: Readonly<{
    itemId: string;
    itemVersion: number;
    actorId: string;
    globalActor: boolean;
    targetDepartmentId: string | null;
    limit: number;
    after: Readonly<{ computedAt: string; id: string }> | null;
  }>,
): Promise<
  Readonly<{ total: number; rows: readonly VisibleDuplicateCandidateRow[] }>
> {
  const {
    itemId,
    itemVersion,
    actorId,
    globalActor,
    targetDepartmentId,
    limit,
    after,
  } = params;

  const visibleRows = asRows<VisibleDuplicateCandidateRow & { total: number }>(
    await read.$queryRaw`
      WITH scoped AS (
        SELECT c.id, c.item_id AS "itemId", c.item_version AS "itemVersion",
          c.source, c.candidate_ref AS "candidateRef", c.score,
          c.computed_at AS "computedAt", c.safe_preview AS "safePreview"
        FROM duplicate_candidates c
        LEFT JOIN analysis_items ci
          ON ci.id = c.candidate_item_id AND ci.meeting_id = c.candidate_meeting_id
        LEFT JOIN meetings cm ON cm.id = c.candidate_meeting_id
        WHERE c.item_id = ${itemId}::uuid
          AND c.item_version = ${itemVersion}::integer
          AND (
            c.source <> 'INTERNAL'
            OR (
              ci.id IS NOT NULL
              AND ci.status <> 'REJECTED'
              AND cm.id IS NOT NULL
              AND cm.lifecycle <> 'CANCELLED'
              AND cm.department_id IS NOT DISTINCT FROM ${targetDepartmentId}::uuid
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
            )
          )
      ),
      counted AS (SELECT COUNT(*)::integer AS total FROM scoped)
      SELECT s.id, s."itemId", s."itemVersion", s.source, s."candidateRef",
        s.score, s."computedAt", s."safePreview", counted.total
      FROM counted
      LEFT JOIN scoped s ON (
        ${after?.computedAt ?? null}::timestamptz IS NULL
        OR (s."computedAt", s.id) > (${after?.computedAt ?? null}::timestamptz, ${after?.id ?? null}::uuid)
      )
      ORDER BY s."computedAt", s.id
      LIMIT ${limit}::integer
    `,
  );

  const total = Number(visibleRows[0]?.total ?? 0);
  const rows = visibleRows.filter((r) => r.id !== null);
  return Object.freeze({ total, rows });
}

/**
 * Authoritative MW-021 approval gate check for KEEP_INTERNAL and CREATE_NEW
 * approvals (single-item and bulk):
 *  - If an explicit duplicate_decisions row exists for (itemId, itemVersion):
 *      - LINK_EXISTING blocks BOTH KEEP_INTERNAL and CREATE_NEW (must use LINK_EXISTING path).
 *      - KEEP_INTERNAL blocks CREATE_NEW, allows KEEP_INTERNAL.
 *      - CREATE_NEW allows CREATE_NEW (and KEEP_INTERNAL).
 *  - If no duplicate_decisions row exists:
 *      - Blocks if ANY actor-visible non-REJECTED duplicate candidate exists.
 *      - Permits if zero actor-visible candidates exist (zero TM-22 oracle!).
 */
export async function isDuplicateGateSatisfied(
  read: Read,
  itemId: string,
  itemVersion: number,
  actor: Readonly<{ actorId: string; systemRole?: string }>,
  requestedApprovalChoice: 'KEEP_INTERNAL' | 'CREATE_NEW',
): Promise<boolean> {
  if (
    !UUID.test(itemId) ||
    !UUID.test(actor.actorId) ||
    !Number.isSafeInteger(itemVersion) ||
    itemVersion < 0 ||
    itemVersion > 2147483647 ||
    (requestedApprovalChoice !== 'KEEP_INTERNAL' &&
      requestedApprovalChoice !== 'CREATE_NEW')
  )
    return false;

  const existingDecision = asRows<{ choice: DuplicateChoice }>(
    await read.$queryRaw`
      SELECT choice FROM duplicate_decisions
      WHERE item_id = ${itemId}::uuid AND item_version = ${itemVersion}::integer
    `,
  )[0];
  if (existingDecision) {
    if (existingDecision.choice === 'LINK_EXISTING') return false;
    if (existingDecision.choice === 'KEEP_INTERNAL')
      return requestedApprovalChoice === 'KEEP_INTERNAL';
    return existingDecision.choice === 'CREATE_NEW';
  }

  const targetMeeting = asRows<{ departmentId: string | null }>(
    await read.$queryRaw`
      SELECT m.department_id AS "departmentId"
      FROM analysis_items i
      JOIN meetings m ON m.id = i.meeting_id
      WHERE i.id = ${itemId}::uuid
    `,
  )[0];
  if (!targetMeeting) return false;

  const globalActor =
    actor.systemRole !== undefined
      ? actor.systemRole === 'OWNER' || actor.systemRole === 'MANAGER'
      : await isGlobalActor(read, actor.actorId);

  const visible = await queryVisibleDuplicateCandidates(read, {
    itemId,
    itemVersion,
    actorId: actor.actorId,
    globalActor,
    targetDepartmentId: targetMeeting.departmentId,
    limit: 1,
    after: null,
  });
  return visible.total === 0;
}

/**
 * Keyed HMAC-SHA256 exact/normalized title indexer & internal duplicate scanner.
 * Stores ZERO plaintext titles in SQL.
 */
export class PostgresDuplicateIndexStore {
  private readonly key: Buffer;

  constructor(commitmentKey: Uint8Array) {
    if (
      !(commitmentKey instanceof Uint8Array) ||
      commitmentKey.byteLength !== 32
    )
      throw new Error(INVALID);
    this.key = Buffer.from(commitmentKey);
  }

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
      WHERE EXCLUDED.item_version >= analysis_item_title_fingerprints.item_version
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
        JOIN analysis_items i ON i.id = fp.item_id AND i.meeting_id = fp.meeting_id
        JOIN meetings m ON m.id = fp.meeting_id
        WHERE fp.item_id <> ${input.itemId}::uuid
          AND fp.kind = ${input.kind}
          AND i.status <> 'REJECTED'
          AND m.lifecycle <> 'CANCELLED'
          AND fp.department_id IS NOT DISTINCT FROM ${input.departmentId}::uuid
          AND (
            fp.exact_fingerprint = ${exactFingerprint}
            OR fp.normalized_fingerprint = ${normalizedFingerprint}
          )
        ORDER BY (m.visibility <> 'PRIVATE') DESC, fp.updated_at DESC, fp.item_id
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
}
