import type { AnalysisRunSqlClient } from '../analysis/postgres-analysis-run-lease.store';
import type { AnalysisSourceAuthority } from '../analysis/compose-gemini-analysis-runtime';
import {
  PostgresReviewAuthorityStore,
  type ReviewAuthorityContext,
} from '../analysis/postgres-review-authority.store';
import { isDuplicateGateSatisfied } from '../analysis/postgres-duplicate-index.store';
import type {
  ProtectedReviewItem,
  ReviewContentPolicy,
} from '../analysis/protected-review-content';
import type { ProtectedEditValidation } from '../analysis/protected-review-edit';
import type { BulkReviewScope } from '../analysis/protected-bulk-approval';
import type { TranscriptPurposeAuthority } from '../export/postgres-transcript-export-requests';
import type { PinnedTranscriptIdentity } from '../export/postgres-transcript-export-snapshot';
import type { TranscriptExportExpiryAuthority } from '../export/protected-transcript-export-runtime';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
type Runner = Read & {
  $transaction<T>(work: (tx: Read) => Promise<T>): Promise<T>;
};

export interface Phase7AuthenticatedActor {
  readonly id: string;
  readonly familyId: string;
  readonly tokenVersion: number;
}

const INVALID = 'phase7-authority-invalid';
const CORRUPT = 'phase7-authority-corrupt';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const hash = (value: unknown): value is string =>
  typeof value === 'string' && HASH.test(value);

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}

function validPin(pin: PinnedTranscriptIdentity | null | undefined): boolean {
  return (
    !!pin &&
    id(pin.meetingId) &&
    id(pin.transcriptId) &&
    Number.isSafeInteger(pin.revision) &&
    pin.revision >= 1 &&
    pin.revision <= 2_147_483_647 &&
    hash(pin.snapshotHash)
  );
}

async function activeActor(
  read: Read,
  actor: Phase7AuthenticatedActor,
): Promise<boolean> {
  if (
    !actor ||
    !id(actor.id) ||
    !id(actor.familyId) ||
    !Number.isSafeInteger(actor.tokenVersion) ||
    actor.tokenVersion < 0
  )
    return false;
  const session = one(
    await read.$queryRaw`SELECT id,token_version AS "tokenVersion" FROM auth_sessions WHERE id=${actor.familyId}::uuid AND user_id=${actor.id}::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`,
  );
  if (!session) return false;
  if (
    session.id !== actor.familyId ||
    session.tokenVersion !== actor.tokenVersion
  )
    throw new Error(CORRUPT);
  const user = one(
    await read.$queryRaw`SELECT id,token_version AS "tokenVersion",is_active AS "active",must_change_password AS "mustChange" FROM users WHERE id=${actor.id}::uuid FOR NO KEY UPDATE`,
  );
  if (!user) return false;
  if (
    user.id !== actor.id ||
    typeof user.tokenVersion !== 'number' ||
    typeof user.active !== 'boolean' ||
    typeof user.mustChange !== 'boolean'
  )
    throw new Error(CORRUPT);
  return (
    user.active === true &&
    user.mustChange === false &&
    user.tokenVersion === actor.tokenVersion
  );
}

async function exactCompleteTranscript(
  read: Read,
  pin: PinnedTranscriptIdentity,
): Promise<boolean> {
  if (!validPin(pin)) return false;
  const row = one(
    await read.$queryRaw`SELECT id FROM transcripts WHERE id=${pin.transcriptId}::uuid AND meeting_id=${pin.meetingId}::uuid AND revision=${pin.revision}::integer AND snapshot_hash=${pin.snapshotHash} AND state='COMPLETE' AND NOT is_partial FOR SHARE`,
  );
  return !!row && row.id === pin.transcriptId;
}

// System-owned analysis admission. There is no actor to impersonate; the
// exact sealed source must still be current and the meeting must not have been
// cancelled after capture started (MW-043).
export class PostgresAnalysisSourceAuthority implements AnalysisSourceAuthority {
  async authorize(
    read: Read,
    pin: PinnedTranscriptIdentity,
    _purpose: 'ADMIT' | 'MODEL' | 'SETTLE',
  ): Promise<boolean> {
    void _purpose;
    if (!validPin(pin)) return false;
    const meeting = one(
      await read.$queryRaw`SELECT id,lifecycle FROM meetings WHERE id=${pin.meetingId}::uuid FOR SHARE`,
    );
    if (!meeting || meeting.id !== pin.meetingId) return false;
    if (typeof meeting.lifecycle !== 'string') throw new Error(CORRUPT);
    if (meeting.lifecycle === 'CANCELLED') return false;
    return exactCompleteTranscript(read, pin);
  }
}

// Purpose-specific export authority. The request adapter already locks the
// export scope; this revalidates exact protected content under the same lock.
export class PostgresTranscriptPurposeAuthority implements TranscriptPurposeAuthority {
  async authorize(
    read: Read,
    pin: PinnedTranscriptIdentity,
    requesterId: string,
    purpose: 'REQUEST' | 'METADATA' | 'GENERATE' | 'DOWNLOAD',
    actor?: Readonly<{
      actorId: string;
      familyId: string;
      tokenVersion: number;
      exportId: string;
    }>,
  ): Promise<boolean> {
    if (
      !validPin(pin) ||
      !id(requesterId) ||
      !['REQUEST', 'METADATA', 'GENERATE', 'DOWNLOAD'].includes(purpose)
    )
      return false;
    if (
      purpose === 'DOWNLOAD' &&
      (!actor ||
        actor.actorId !== requesterId ||
        !id(actor.exportId) ||
        !id(actor.familyId))
    )
      return false;
    const meeting = one(
      await read.$queryRaw`SELECT id,kind,visibility,lifecycle,department_id AS "departmentId" FROM meetings WHERE id=${pin.meetingId}::uuid FOR UPDATE`,
    );
    if (
      !meeting ||
      meeting.id !== pin.meetingId ||
      meeting.lifecycle === 'CANCELLED'
    )
      return false;
    if (meeting.kind === 'GENERAL') {
      if (
        meeting.departmentId !== null ||
        (meeting.visibility !== 'PRIVATE' && meeting.visibility !== 'COMPANY')
      )
        return false;
    } else if (meeting.kind === 'TECH' || meeting.kind === 'SALES') {
      if (
        (meeting.visibility !== 'PRIVATE' &&
          meeting.visibility !== 'DEPARTMENT') ||
        !id(meeting.departmentId)
      )
        return false;
      const departmentId = meeting.departmentId;
      const department = one(
        await read.$queryRaw`SELECT id FROM departments WHERE id=${departmentId}::uuid AND kind::text=${meeting.kind} AND status='ACTIVE' FOR SHARE`,
      );
      if (!department || department.id !== departmentId) return false;
      const member = one(
        await read.$queryRaw`SELECT id FROM department_memberships WHERE department_id=${departmentId}::uuid AND user_id=${requesterId}::uuid AND revoked_at IS NULL FOR UPDATE`,
      );
      if (!member) return false;
    } else {
      return false;
    }
    const access = one(
      await read.$queryRaw`SELECT user_id AS "userId",can_read_transcript AS "canReadTranscript" FROM meeting_access WHERE meeting_id=${pin.meetingId}::uuid AND user_id=${requesterId}::uuid FOR UPDATE`,
    );
    if (
      !access ||
      access.userId !== requesterId ||
      access.canReadTranscript !== true
    )
      return false;
    return exactCompleteTranscript(read, pin);
  }
}

// Review roles are independent of system role. Editorial changes are made by
// the assigned REVIEWER; APPROVER may read and decide. Duplicate review
// decisions (MW-021) are enforced before approval via isDuplicateGateSatisfied.
export class PostgresReviewContentPolicy implements ReviewContentPolicy {
  private readonly authority = new PostgresReviewAuthorityStore();

  async authorize(
    read: Read,
    context: ReviewAuthorityContext & { readonly itemId?: string },
    purpose: 'READ' | 'APPROVE' | 'REJECT' | 'EDIT',
  ): Promise<boolean> {
    const facts = await this.authority.lockFacts(read, context);
    if (!facts?.canReadTranscript) return false;
    if (purpose !== 'READ') {
      const meeting = one(
        await read.$queryRaw`SELECT lifecycle FROM meetings WHERE id=${context.meetingId}::uuid`,
      );
      if (!meeting || meeting.lifecycle === 'CANCELLED') return false;
    }
    if (facts.departmentId !== null) {
      const department = one(
        await read.$queryRaw`SELECT status FROM departments WHERE id=${facts.departmentId}::uuid FOR SHARE`,
      );
      if (!department || department.status !== 'ACTIVE') return false;
      if (purpose === 'APPROVE') {
        const member = one(
          await read.$queryRaw`SELECT can_approve_meetings AS "canApproveMeetings" FROM department_memberships WHERE department_id=${facts.departmentId}::uuid AND user_id=${context.actorId}::uuid AND revoked_at IS NULL FOR SHARE`,
        );
        if (!member || member.canApproveMeetings !== true) return false;
      }
    }
    if (purpose === 'APPROVE') return facts.role === 'APPROVER';
    if (purpose === 'EDIT') return facts.role === 'REVIEWER';
    if (purpose === 'READ' || purpose === 'REJECT')
      return facts.role === 'REVIEWER' || facts.role === 'APPROVER';
    return false;
  }

  async duplicateComplete(read: Read, command: unknown): Promise<boolean> {
    if (!command || typeof command !== 'object') return false;
    const record = command as Record<string, unknown>;
    const itemId = record.itemId;
    const expectedVersion = record.expectedVersion;
    const actorId = record.actorId;
    const choice = record.choice;
    if (
      typeof itemId !== 'string' ||
      typeof actorId !== 'string' ||
      typeof expectedVersion !== 'number' ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 ||
      (choice !== 'KEEP_INTERNAL' && choice !== 'CREATE_NEW')
    )
      return false;
    return isDuplicateGateSatisfied(
      read,
      itemId,
      expectedVersion,
      { actorId },
      choice,
    );
  }
}

// Reviewer edit validation. It does not accept a client-selected reference or
// evidence override; only the title/body patch is validated against the
// current locked item.
export class PostgresReviewEditValidation implements ProtectedEditValidation {
  constructor(
    private readonly allowedKinds: readonly string[],
    private readonly maxTextBytes: number,
  ) {
    if (
      !Array.isArray(allowedKinds) ||
      allowedKinds.length < 1 ||
      !Number.isSafeInteger(maxTextBytes) ||
      maxTextBytes < 1 ||
      maxTextBytes > 30_000
    )
      throw new Error(INVALID);
  }

  async validate(
    read: Read,
    original: ProtectedReviewItem,
    proposed: Readonly<{ title: string; body: string }>,
  ): Promise<boolean> {
    if (
      !original ||
      !id(original.itemId) ||
      !id(original.runId) ||
      !this.allowedKinds.includes(original.kind) ||
      typeof proposed?.title !== 'string' ||
      typeof proposed.body !== 'string' ||
      !proposed.title.trim() ||
      !proposed.body.trim() ||
      proposed.title.length > 200 ||
      Buffer.byteLength(proposed.body, 'utf8') > this.maxTextBytes ||
      !Array.isArray(original.evidence) ||
      original.evidence.length < 1 ||
      // Control characters are rejected by policy; the literal range is
      // intentional and not a regex-control-character mistake.
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(
        proposed.title + proposed.body,
      ) ||
      proposed.body.includes('meetwise-execution:')
    )
      return false;
    const current = one(
      await read.$queryRaw`SELECT item_version AS "itemVersion",status FROM analysis_items WHERE id=${original.itemId}::uuid AND run_id=${original.runId}::uuid FOR UPDATE`,
    );
    if (!current) return false;
    return (
      current.itemVersion === original.version &&
      (current.status === 'PENDING' || current.status === 'NEEDS_EDITS')
    );
  }
}

// Bulk approval inherits single-approval admission. The extra scope check
// ensures a current APPROVER with transcript access is acting on this meeting.
export class PostgresBulkReviewScope implements BulkReviewScope {
  private readonly authority = new PostgresReviewAuthorityStore();

  async authorize(read: Read, actor: ReviewAuthorityContext): Promise<boolean> {
    const facts = await this.authority.lockFacts(read, actor);
    if (!facts || facts.role !== 'APPROVER' || facts.canReadTranscript !== true)
      return false;
    const meeting = one(
      await read.$queryRaw`SELECT lifecycle FROM meetings WHERE id=${actor.meetingId}::uuid`,
    );
    if (!meeting || meeting.lifecycle === 'CANCELLED') return false;
    if (facts.departmentId !== null) {
      const department = one(
        await read.$queryRaw`SELECT status FROM departments WHERE id=${facts.departmentId}::uuid FOR SHARE`,
      );
      if (!department || department.status !== 'ACTIVE') return false;
      const member = one(
        await read.$queryRaw`SELECT can_approve_meetings AS "canApproveMeetings" FROM department_memberships WHERE department_id=${facts.departmentId}::uuid AND user_id=${actor.actorId}::uuid AND revoked_at IS NULL FOR SHARE`,
      );
      if (!member || member.canApproveMeetings !== true) return false;
    }
    return true;
  }

  async duplicateReady(
    read: Read,
    item: ReviewAuthorityContext & {
      readonly itemId: string;
      readonly expectedVersion: number;
    },
  ): Promise<boolean> {
    return isDuplicateGateSatisfied(
      read,
      item.itemId,
      item.expectedVersion,
      { actorId: item.actorId },
      'KEEP_INTERNAL',
    );
  }
}

// Expiry is selected server-side at first execution. The duration is an
// operator policy input, never a queue or request field.
export class PostgresTranscriptExportExpiryAuthority implements TranscriptExportExpiryAuthority {
  constructor(
    private readonly runner: Runner,
    private readonly ttlSeconds: number,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < 1 ||
      ttlSeconds > 31_536_000
    )
      throw new Error(INVALID);
  }

  async expiresAt(exportId: string): Promise<string | null> {
    if (!id(exportId)) throw new Error(INVALID);
    return this.runner.$transaction(async (tx) => {
      const row = one(
        await tx.$queryRaw`SELECT expires_at AS "expiresAt" FROM export_requests WHERE id=${exportId}::uuid AND kind='TRANSCRIPT' FOR UPDATE`,
      );
      if (!row) return null;
      if (row.expiresAt !== null) {
        if (
          !(row.expiresAt instanceof Date) ||
          !Number.isFinite(row.expiresAt.getTime())
        )
          throw new Error(CORRUPT);
        return row.expiresAt.toISOString();
      }
      const updated = one(
        await tx.$queryRaw`UPDATE export_requests SET expires_at=clock_timestamp()+make_interval(secs=>${this.ttlSeconds}::double precision) WHERE id=${exportId}::uuid AND expires_at IS NULL RETURNING expires_at AS "expiresAt"`,
      );
      if (!updated || !(updated.expiresAt instanceof Date))
        throw new Error(CORRUPT);
      return updated.expiresAt.toISOString();
    });
  }
}

// Server-selected current head. A caller can never submit a transcript ID,
// revision, hash or expiry. The request adapter re-locks and rechecks the exact
// selected pin before committing.
export class PostgresTranscriptPinSelector {
  constructor(private readonly runner: Runner) {
    if (typeof runner?.$transaction !== 'function') throw new Error(INVALID);
  }

  async selectPin(
    actor: Phase7AuthenticatedActor,
    meetingId: string,
  ): Promise<PinnedTranscriptIdentity | null> {
    if (!id(meetingId)) return null;
    return this.runner.$transaction(async (tx) => {
      if (!(await activeActor(tx, actor))) return null;
      const meeting = one(
        await tx.$queryRaw`SELECT id,kind,visibility,lifecycle,department_id AS "departmentId" FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE`,
      );
      if (
        !meeting ||
        meeting.id !== meetingId ||
        meeting.lifecycle === 'CANCELLED'
      )
        return null;
      if (meeting.kind === 'GENERAL') {
        if (
          meeting.departmentId !== null ||
          (meeting.visibility !== 'PRIVATE' && meeting.visibility !== 'COMPANY')
        )
          return null;
      } else if (meeting.kind === 'TECH' || meeting.kind === 'SALES') {
        if (
          (meeting.visibility !== 'PRIVATE' &&
            meeting.visibility !== 'DEPARTMENT') ||
          !id(meeting.departmentId)
        )
          return null;
        const departmentId = meeting.departmentId;
        const department = one(
          await tx.$queryRaw`SELECT id FROM departments WHERE id=${departmentId}::uuid AND kind::text=${meeting.kind} AND status='ACTIVE' FOR SHARE`,
        );
        if (!department || department.id !== departmentId) return null;
        const member = one(
          await tx.$queryRaw`SELECT id FROM department_memberships WHERE department_id=${departmentId}::uuid AND user_id=${actor.id}::uuid AND revoked_at IS NULL FOR UPDATE`,
        );
        if (!member) return null;
      } else {
        return null;
      }
      const access = one(
        await tx.$queryRaw`SELECT user_id AS "userId",can_read_transcript AS "canReadTranscript" FROM meeting_access WHERE meeting_id=${meetingId}::uuid AND user_id=${actor.id}::uuid FOR UPDATE`,
      );
      if (
        !access ||
        access.userId !== actor.id ||
        access.canReadTranscript !== true
      )
        return null;
      const head = one(
        await tx.$queryRaw`SELECT id,revision,snapshot_hash AS "snapshotHash" FROM transcripts WHERE meeting_id=${meetingId}::uuid AND state='COMPLETE' AND NOT is_partial ORDER BY revision DESC LIMIT 1 FOR SHARE`,
      );
      const transcriptId = head?.id;
      const revision = head?.revision;
      const snapshotHash = head?.snapshotHash;
      if (
        !id(transcriptId) ||
        typeof revision !== 'number' ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !hash(snapshotHash)
      )
        return null;
      return Object.freeze({
        meetingId,
        transcriptId,
        revision,
        snapshotHash,
      });
    });
  }
}

export { INVALID as PHASE7_AUTHORITY_INVALID };
