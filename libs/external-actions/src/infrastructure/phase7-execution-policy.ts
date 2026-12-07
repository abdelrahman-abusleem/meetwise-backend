import type { ExecutionSnapshotIdentity } from './postgres-external-execution.store';
import type { ExecutionContentPolicy } from './protected-execution-admission';

type Read = Parameters<ExecutionContentPolicy['authorize']>[0];

const CORRUPT = 'phase7-execution-policy-corrupt';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const value: unknown = rows[0];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(CORRUPT);
  return value as Record<string, unknown>;
}

// Deployment-owned execution authority. Dispatch stays closed unless the
// operator-configured provider binding still exists, the approved route is
// enabled and current, the meeting is still TECH/SALES and active, and the
// department still matches. No consent, credential or plaintext is written.
export class Phase7ExecutionContentPolicy implements ExecutionContentPolicy {
  constructor(
    private readonly registry: {
      select(identity: ExecutionSnapshotIdentity): unknown;
    },
  ) {
    if (typeof registry?.select !== 'function') throw new Error(CORRUPT);
  }

  async authorize(
    read: Read,
    identity: ExecutionSnapshotIdentity,
  ): Promise<boolean> {
    if (
      !identity ||
      ![
        identity.executionId,
        identity.snapshotId,
        identity.itemId,
        identity.meetingId,
        identity.departmentId,
        identity.connectionId,
        identity.routeId,
      ].every((value) => typeof value === 'string' && UUID.test(value)) ||
      !Number.isSafeInteger(identity.itemVersion) ||
      identity.itemVersion < 0 ||
      (identity.destination !== 'github' && identity.destination !== 'jira')
    )
      return false;
    // The binding inventory is the credential gate: a stored route without a
    // configured provider is not executable.
    if (!this.registry.select(identity)) return false;
    const meeting = one(
      await read.$queryRaw`SELECT id,kind,lifecycle,department_id AS "departmentId" FROM meetings WHERE id=${identity.meetingId}::uuid FOR SHARE`,
    );
    if (
      !meeting ||
      meeting.id !== identity.meetingId ||
      typeof meeting.kind !== 'string' ||
      typeof meeting.lifecycle !== 'string' ||
      (meeting.kind !== 'TECH' && meeting.kind !== 'SALES') ||
      meeting.lifecycle === 'CANCELLED' ||
      meeting.departmentId !== identity.departmentId
    )
      return false;
    const department = one(
      await read.$queryRaw`SELECT id FROM departments WHERE id=${identity.departmentId}::uuid AND kind::text=${meeting.kind} AND status='ACTIVE' FOR SHARE`,
    );
    if (!department || department.id !== identity.departmentId) return false;
    const route = one(
      await read.$queryRaw`SELECT id FROM external_execution_routes WHERE id=${identity.routeId}::uuid AND department_id=${identity.departmentId}::uuid AND connection_id=${identity.connectionId}::uuid AND destination=${identity.destination} AND target_key=${identity.targetKey} AND enabled FOR SHARE`,
    );
    return !!route && route.id === identity.routeId;
  }
}
