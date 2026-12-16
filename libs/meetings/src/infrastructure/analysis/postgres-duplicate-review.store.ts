import { createHash, randomUUID } from 'node:crypto';
import {
  DuplicateCandidateReviewPolicy,
  type DuplicateCandidateRecord,
} from '../../domain/duplicate-candidate-review.policy';
import {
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
  isDuplicateGateSatisfied,
  isInternalCandidateVisibleToActor,
  PostgresDuplicateIndexStore,
  queryVisibleDuplicateCandidates,
  type DuplicateItemIndexInput,
} from './postgres-duplicate-index.store';
import {
  PostgresReviewAuthorityStore,
  type AssignedReviewFacts,
  type ReviewAuthorityContext,
} from './postgres-review-authority.store';
import type { ProtectedReviewContent } from './protected-review-content';

export {
  isDuplicateGateSatisfied,
  PostgresDuplicateIndexStore,
  type DuplicateItemIndexInput,
};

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

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const obj = error as Record<string, unknown>;
  if (obj.code === '23505' || obj.code === 'P2002') return true;
  const meta = obj.meta as Record<string, unknown> | undefined;
  if (meta?.code === '23505') return true;
  const adapter = meta?.driverAdapterError as
    { cause?: { originalCode?: unknown } } | undefined;
  return adapter?.cause?.originalCode === '23505';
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

export class PostgresDuplicateReviewStore {
  private readonly authority = new PostgresReviewAuthorityStore();
  private readonly candidatePolicy = new DuplicateCandidateReviewPolicy();
  private readonly indexStore: PostgresDuplicateIndexStore;

  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    commitmentKey: Uint8Array,
    private readonly content?: ProtectedReviewContent,
  ) {
    if (typeof runner?.$transaction !== 'function') throw new Error(INVALID);
    this.indexStore = new PostgresDuplicateIndexStore(commitmentKey);
  }

  indexAndScanItem(
    tx: AnalysisRunSqlClient,
    input: DuplicateItemIndexInput,
  ): Promise<number> {
    return this.indexStore.indexAndScanItem(tx, input);
  }

  /**
   * Authorizes target meeting scope with full write-time checks:
   * - Locks auth_sessions, users, meetings, meeting_access via PostgresReviewAuthorityStore.
   * - Enforces active department (when scoped) and non-CANCELLED meeting on writes.
   * - Enforces active department_memberships (revoked_at IS NULL) for non-global
   *   actors on reads, and current can_approve_meetings = true (RC-06) on writes!
   */
  private async authorizeTarget(
    tx: Read,
    actor: Actor,
    meetingId: string,
    mode: 'READ' | 'APPROVE',
  ): Promise<Readonly<{ facts: AssignedReviewFacts; globalActor: boolean }>> {
    const facts = await this.authority.lockFacts(tx, { ...actor, meetingId });
    if (!facts?.canReadTranscript) throw new Error(DENIED);
    if (mode === 'APPROVE' && facts.role !== 'APPROVER')
      throw new Error(DENIED);

    const globalActor =
      facts.systemRole === 'OWNER' || facts.systemRole === 'MANAGER';

    const meeting = asRows<{ lifecycle: string }>(
      await tx.$queryRaw`
        SELECT lifecycle FROM meetings WHERE id = ${meetingId}::uuid
      `,
    )[0];
    if (!meeting) throw new Error(DENIED);

    let departmentStatus: string | null = null;
    if (facts.departmentId !== null) {
      const dept = asRows<{ status: string }>(
        await tx.$queryRaw`
          SELECT status FROM departments
          WHERE id = ${facts.departmentId}::uuid
          FOR SHARE
        `,
      )[0];
      if (!dept) throw new Error(DENIED);
      departmentStatus = dept.status;

      const membership = asRows<{ canApproveMeetings: boolean }>(
        await tx.$queryRaw`
          SELECT can_approve_meetings AS "canApproveMeetings"
          FROM department_memberships
          WHERE department_id = ${facts.departmentId}::uuid
            AND user_id = ${actor.actorId}::uuid
            AND revoked_at IS NULL
          FOR SHARE
        `,
      )[0];
      // Anti-enumeration (P1-2): check actor eligibility (404) BEFORE
      // revealing meeting CANCELLED or department DISABLED status (409).
      if (mode === 'APPROVE') {
        if (!membership || membership.canApproveMeetings !== true)
          throw new Error(DENIED);
      } else if (!globalActor && !membership) {
        throw new Error(DENIED);
      }
    }

    if (mode === 'APPROVE' && meeting.lifecycle === 'CANCELLED')
      throw new Error(CONFLICT);
    if (facts.departmentId !== null && departmentStatus !== 'ACTIVE')
      throw new Error(mode === 'APPROVE' ? CONFLICT : DENIED);

    return Object.freeze({ facts, globalActor });
  }

  /**
   * Strictly read-only, visibility-scoped duplicate candidate listing (TM-22).
   * Re-reads item_version AFTER locking scope to eliminate stale-version TOCTOU,
   * excludes REJECTED candidates, and redacts decision.candidateRef if the
   * requesting actor cannot see the referenced internal meeting.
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
        typeof v.computedAt !== 'string'
      )
        throw new Error(INVALID);
      const parsedDate = new Date(v.computedAt);
      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString() !== v.computedAt
      )
        throw new Error(INVALID);
      after = { computedAt: v.computedAt, id: v.id };
    }

    return this.runner.$transaction(async (tx) => {
      const pointer = asRows<{ meetingId: string }>(
        await tx.$queryRaw`
          SELECT meeting_id AS "meetingId"
          FROM analysis_items WHERE id = ${itemId}::uuid
        `,
      )[0];
      if (!pointer) return null;

      let authorized: Readonly<{
        facts: AssignedReviewFacts;
        globalActor: boolean;
      }>;
      try {
        authorized = await this.authorizeTarget(
          tx,
          actor,
          pointer.meetingId,
          'READ',
        );
      } catch (err) {
        if (err instanceof Error && err.message === DENIED) return null;
        throw err;
      }

      // Re-read current item_version AFTER acquiring scope locks.
      const lockedItem = asRows<{ itemVersion: number }>(
        await tx.$queryRaw`
          SELECT item_version AS "itemVersion"
          FROM analysis_items
          WHERE id = ${itemId}::uuid AND meeting_id = ${pointer.meetingId}::uuid
          FOR SHARE
        `,
      )[0];
      if (!lockedItem) return null;

      const scoped = await queryVisibleDuplicateCandidates(tx, {
        itemId,
        itemVersion: lockedItem.itemVersion,
        actorId: actor.actorId,
        globalActor: authorized.globalActor,
        targetDepartmentId: authorized.facts.departmentId,
        limit: limit + 1,
        after,
      });

      const candidates: DuplicateCandidateRecord[] = [];
      for (const row of scoped.rows.slice(0, limit)) {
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
          currentItemVersion: lockedItem.itemVersion,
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
          WHERE item_id = ${itemId}::uuid
            AND item_version = ${lockedItem.itemVersion}::integer
        `,
      );

      let safeDecisionRef: string | null = decisionRow?.candidateRef ?? null;
      if (
        decisionRow &&
        decisionRow.source === 'INTERNAL' &&
        safeDecisionRef !== null
      ) {
        const refVisible = await isInternalCandidateVisibleToActor(
          tx,
          actor.actorId,
          authorized.globalActor,
          authorized.facts.departmentId,
          safeDecisionRef,
        );
        if (!refVisible) safeDecisionRef = null;
      }

      const last = candidates.at(-1);
      const nextCursor =
        scoped.rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({ computedAt: last.computedAt, id: last.id }),
            ).toString('base64url')
          : null;

      if (
        !(
          await this.authority.lockFacts(tx, {
            ...actor,
            meetingId: pointer.meetingId,
          })
        )?.canReadTranscript
      )
        return null;

      return Object.freeze({
        itemId,
        itemVersion: lockedItem.itemVersion,
        candidateCount: scoped.total,
        candidates: Object.freeze(candidates),
        decision: decisionRow
          ? Object.freeze({
              decisionId: decisionRow.id,
              choice: decisionRow.choice,
              source: decisionRow.source,
              candidateRef: safeDecisionRef,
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

    try {
      return await this.runner.$transaction(async (tx) => {
        const pointer = asRows<{ meetingId: string }>(
          await tx.$queryRaw`
            SELECT meeting_id AS "meetingId"
            FROM analysis_items WHERE id = ${itemId}::uuid
          `,
        )[0];
        if (!pointer) throw new Error(DENIED);
        const { facts, globalActor } = await this.authorizeTarget(
          tx,
          actor,
          pointer.meetingId,
          'APPROVE',
        );
        if (validated.source !== 'INTERNAL' && facts.meetingKind !== 'TECH')
          throw new Error(INVALID);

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
          await this.authorizeTarget(tx, actor, pointer.meetingId, 'APPROVE');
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
          const visible = await isInternalCandidateVisibleToActor(
            tx,
            actor.actorId,
            globalActor,
            facts.departmentId,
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
            external_url, decided_by_id, key_hash, payload_hash, reason
          )
          VALUES(
            ${decisionId}::uuid, ${itemId}::uuid, ${expectedVersion}::integer,
            ${validated.choice}, ${validated.source}, ${validated.candidateRef},
            ${validated.externalUrl}, ${actor.actorId}::uuid,
            ${requestHash}, ${payloadHash}, ${validated.reason}
          )
        `;
        await this.authorizeTarget(tx, actor, pointer.meetingId, 'APPROVE');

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
    } catch (error) {
      if (isUniqueViolation(error)) throw new Error(CONFLICT);
      throw error;
    }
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
    const dupKeyHash = digest([
      'link-existing-approval-v1',
      actor.actorId,
      requestHash,
    ]);

    try {
      return await this.runner.$transaction(async (tx) => {
        const { facts, globalActor } = await this.authorizeTarget(
          tx,
          actor,
          meetingId,
          'APPROVE',
        );
        if (validated.source !== 'INTERNAL' && facts.meetingKind !== 'TECH')
          throw new Error(INVALID);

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
          if (!dup) throw new Error(CONFLICT);
          const ref = asRows<{ id: string }>(
            await tx.$queryRaw`
              SELECT id FROM external_references
              WHERE analysis_item_id = ${itemId}::uuid
                AND approved_revision = ${expectedVersion}::integer
                AND duplicate_decision_id = ${dup.id}::uuid
              LIMIT 1
            `,
          )[0];
          if (!ref) throw new Error(CONFLICT);
          await this.authorizeTarget(tx, actor, meetingId, 'APPROVE');
          return Object.freeze({
            kind: 'REPLAYED' as const,
            approvalId: replay.approvalId,
            snapshotId: replay.snapshotId,
            duplicateDecisionId: dup.id,
            externalReferenceId: ref.id,
          });
        }

        // Check cross-item Idempotency-Key reuse across approval_decisions AND duplicate_decisions.
        const approvalKeyCollision = asRows<{ itemId: string }>(
          await tx.$queryRaw`
            SELECT item_id AS "itemId" FROM approval_decisions
            WHERE approver_id = ${actor.actorId}::uuid AND request_hash = ${requestHash}
            LIMIT 1
          `,
        )[0];
        if (approvalKeyCollision) throw new Error(CONFLICT);

        const actorKeyCollision = asRows<{ itemId: string }>(
          await tx.$queryRaw`
            SELECT item_id AS "itemId" FROM duplicate_decisions
            WHERE decided_by_id = ${actor.actorId}::uuid AND key_hash = ${dupKeyHash}
          `,
        )[0];
        if (actorKeyCollision) throw new Error(CONFLICT);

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
          const visible = await isInternalCandidateVisibleToActor(
            tx,
            actor.actorId,
            globalActor,
            facts.departmentId,
            candidateRef,
          );
          if (!visible) throw new Error(DENIED);
        }

        const loaded = await this.content!.load(tx, meetingId, itemId);
        if (
          !loaded ||
          loaded.version !== expectedVersion ||
          loaded.status !== 'PENDING' ||
          loaded.runId !== current.runId ||
          loaded.titleRef !== current.titleRef ||
          loaded.bodyRef !== current.bodyRef
        )
          throw new Error(CONFLICT);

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
          externalUrl: string | null;
        }>(
          await tx.$queryRaw`
            SELECT id, choice, source, candidate_ref AS "candidateRef",
              external_url AS "externalUrl"
            FROM duplicate_decisions
            WHERE item_id = ${itemId}::uuid AND item_version = ${expectedVersion}::integer
          `,
        )[0];
        if (existingDup) {
          if (
            existingDup.choice !== 'LINK_EXISTING' ||
            existingDup.candidateRef !== candidateRef ||
            existingDup.source !== validated.source ||
            existingDup.externalUrl !== validated.externalUrl
          )
            throw new Error(CONFLICT);
          duplicateDecisionId = existingDup.id;
        } else {
          duplicateDecisionId = randomUUID();
          await tx.$executeRaw`
            INSERT INTO duplicate_decisions(
              id, item_id, item_version, approval_decision_id, choice, source,
              candidate_ref, external_url, decided_by_id, key_hash, payload_hash, reason
            )
            VALUES(
              ${duplicateDecisionId}::uuid, ${itemId}::uuid, ${expectedVersion}::integer,
              ${approvalId}::uuid, 'LINK_EXISTING', ${validated.source},
              ${candidateRef}, ${validated.externalUrl}, ${actor.actorId}::uuid,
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
            ${candidateRef}, ${validated.externalUrl}, ${actor.actorId}::uuid
          )
        `;

        await this.authorizeTarget(tx, actor, meetingId, 'APPROVE');

        return Object.freeze({
          kind: 'APPROVED' as const,
          approvalId,
          snapshotId,
          duplicateDecisionId,
          externalReferenceId,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new Error(CONFLICT);
      throw error;
    }
  }
}
