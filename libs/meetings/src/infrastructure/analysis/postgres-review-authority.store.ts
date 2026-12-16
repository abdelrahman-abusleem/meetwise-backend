import type { AnalysisRunSqlClient } from './postgres-analysis-run-lease.store';

export interface ReviewAuthorityContext {
  readonly actorId: string;
  readonly familyId: string;
  readonly tokenVersion: number;
  readonly meetingId: string;
}
export interface AssignedReviewFacts {
  readonly role: 'REVIEWER' | 'APPROVER';
  readonly systemRole: 'OWNER' | 'MANAGER' | 'MEMBER';
  readonly canReadTranscript: boolean;
  readonly meetingKind: 'GENERAL' | 'TECH' | 'SALES';
  readonly departmentId: string | null;
}
export interface ExtendedReviewFacts extends AssignedReviewFacts {
  readonly meetingLifecycle: string;
  readonly departmentStatus: string | null;
  readonly canApproveMeetings: boolean;
}
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
function row(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1)
    throw new Error('review-authority-corrupt');
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('review-authority-corrupt');
  return value as Record<string, unknown>;
}

// Transaction-scoped facts only: explicit assignment is necessary, not sufficient.
// The caller must additionally validate current eligibility, purpose and protected
// content access. It must use the SAME transaction for the protected mutation.
export class PostgresReviewAuthorityStore {
  async lockFacts(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    input: ReviewAuthorityContext,
  ): Promise<Readonly<AssignedReviewFacts> | null> {
    const extended = await this.lockExtendedFacts(read, input);
    if (!extended) return null;
    return Object.freeze({
      role: extended.role,
      systemRole: extended.systemRole,
      canReadTranscript: extended.canReadTranscript,
      meetingKind: extended.meetingKind,
      departmentId: extended.departmentId,
    });
  }

  async lockExtendedFacts(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    input: ReviewAuthorityContext,
  ): Promise<Readonly<ExtendedReviewFacts> | null> {
    if (
      !input ||
      ![input.actorId, input.familyId, input.meetingId].every(id) ||
      !Number.isInteger(input.tokenVersion) ||
      input.tokenVersion < 0 ||
      input.tokenVersion > 2147483647
    )
      return null;
    const { actorId, familyId, tokenVersion, meetingId } = input;
    const session = row(
      await read.$queryRaw`SELECT id FROM auth_sessions WHERE id=${familyId}::uuid AND user_id=${actorId}::uuid FOR UPDATE`,
    );
    if (!session) return null;
    if (session.id !== familyId) throw new Error('review-authority-corrupt');
    const user = row(
      await read.$queryRaw`SELECT id,role::text AS role,is_active AS "active",must_change_password AS "mustChange",token_version AS "version" FROM users WHERE id=${actorId}::uuid FOR NO KEY UPDATE`,
    );
    if (!user) return null;
    if (
      user.id !== actorId ||
      !['OWNER', 'MANAGER', 'MEMBER'].includes(user.role as string) ||
      typeof user.active !== 'boolean' ||
      typeof user.mustChange !== 'boolean'
    )
      throw new Error('review-authority-corrupt');
    if (
      user.active !== true ||
      user.mustChange !== false ||
      user.version !== tokenVersion
    )
      return null;
    const meeting = row(
      await read.$queryRaw`SELECT id,kind,department_id AS "departmentId",lifecycle FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE`,
    );
    if (!meeting) return null;
    if (
      meeting.id !== meetingId ||
      !['GENERAL', 'TECH', 'SALES'].includes(meeting.kind as string) ||
      typeof meeting.lifecycle !== 'string' ||
      (meeting.kind === 'GENERAL'
        ? meeting.departmentId !== null
        : !id(meeting.departmentId))
    )
      throw new Error('review-authority-corrupt');
    // Canonical lock order: departments FOR SHARE -> department_memberships FOR SHARE -> meeting_access FOR UPDATE.
    let departmentStatus: string | null = null;
    let canApproveMeetings = false;
    if (meeting.departmentId !== null) {
      const department = row(
        await read.$queryRaw`SELECT id,status::text AS status FROM departments WHERE id=${meeting.departmentId}::uuid FOR SHARE`,
      );
      if (!department || typeof department.status !== 'string')
        throw new Error('review-authority-corrupt');
      departmentStatus = department.status;
      const member = row(
        await read.$queryRaw`SELECT id,can_approve_meetings AS "canApproveMeetings" FROM department_memberships WHERE department_id=${meeting.departmentId}::uuid AND user_id=${actorId}::uuid AND revoked_at IS NULL FOR SHARE`,
      );
      if (!member) {
        if (user.role !== 'OWNER' && user.role !== 'MANAGER') return null;
      } else {
        if (typeof member.canApproveMeetings !== 'boolean')
          throw new Error('review-authority-corrupt');
        canApproveMeetings = member.canApproveMeetings;
      }
    }
    const grant = row(
      await read.$queryRaw`SELECT meeting_id AS "meetingId",user_id AS "actorId",role,can_read_transcript AS "canReadTranscript" FROM meeting_access WHERE meeting_id=${meetingId}::uuid AND user_id=${actorId}::uuid FOR UPDATE`,
    );
    if (!grant) return null;
    if (
      grant.meetingId !== meetingId ||
      grant.actorId !== actorId ||
      typeof grant.canReadTranscript !== 'boolean'
    )
      throw new Error('review-authority-corrupt');
    if (grant.role !== 'REVIEWER' && grant.role !== 'APPROVER') return null;
    // Check expiration using database time after every potentially blocking lock.
    const current = row(
      await read.$queryRaw`SELECT id FROM auth_sessions WHERE id=${familyId}::uuid AND user_id=${actorId}::uuid AND token_version=${tokenVersion} AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
    );
    if (!current) return null;
    if (current.id !== familyId) throw new Error('review-authority-corrupt');
    return Object.freeze({
      role: grant.role,
      systemRole: user.role as AssignedReviewFacts['systemRole'],
      canReadTranscript: grant.canReadTranscript,
      meetingKind: meeting.kind as AssignedReviewFacts['meetingKind'],
      departmentId: meeting.departmentId as string | null,
      meetingLifecycle: meeting.lifecycle,
      departmentStatus,
      canApproveMeetings,
    });
  }
}
