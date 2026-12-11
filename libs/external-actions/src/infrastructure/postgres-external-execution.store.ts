import { randomUUID } from 'node:crypto';
import type {
  DispatchSettleResult,
  ExecutionClaimResult,
  ExecutionContractView,
  ExecutionFacts,
  ExecutionQueryContext,
  ExecutionSettleRequest,
  ExecutionState,
  UnknownResolutionRequest,
  UnknownResolutionResult,
} from '../application/execution-request.repository';
import type {
  AnalysisRunSqlClient as Sql,
  AnalysisRunSqlRunner as Runner,
} from '../../../meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';

type Read = Pick<Sql, '$queryRaw'>;
export interface ExecutionSnapshotIdentity {
  readonly executionId: string;
  readonly snapshotId: string;
  readonly itemId: string;
  readonly itemVersion: number;
  readonly meetingId: string;
  readonly departmentId: string;
  readonly connectionId: string;
  readonly routeId: string;
  readonly destination: 'github' | 'jira';
  readonly targetKey: string;
  readonly bodyRef: string;
  readonly fingerprint: string;
}
export type FencedExecutionClaim =
  | Extract<ExecutionClaimResult, { claimed: false }>
  | (Extract<ExecutionClaimResult, { claimed: true }> & {
      readonly binding: ExecutionSnapshotIdentity;
    });

export interface ExecutionDispatchAdmission {
  // Revalidate current route, consent, immutable approved content and
  // credential availability locally. No HTTP, credential or plaintext writes.
  load(
    read: Read,
    identity: ExecutionSnapshotIdentity,
  ): Promise<Readonly<{ payload: unknown }> | null>;
}
const INVALID = 'execution-postgres-invalid';
const CORRUPT = 'execution-postgres-corrupt';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const CODE = /^[a-z][a-z0-9-]{0,79}$/;
const states: ReadonlySet<string> = new Set([
  'PENDING',
  'DISPATCHING',
  'SUCCEEDED',
  'RETRYABLE_FAILED',
  'PERMANENT_FAILED',
  'UNKNOWN',
  'CANCELLED',
]);
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
const integer = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value < 2147483647;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(CORRUPT);
  return row as Record<string, unknown>;
}
function written(count: number): void {
  if (count !== 1) throw new Error(CORRUPT);
}
function instant(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime()))
    return value.toISOString();
  if (typeof value === 'string' && Number.isFinite(Date.parse(value)))
    return new Date(value).toISOString();
  throw new Error(CORRUPT);
}
function view(row: Record<string, unknown>): ExecutionContractView {
  if (
    !id(row.id) ||
    !text(row.status) ||
    !states.has(row.status) ||
    !integer(row.attemptCount) ||
    row.operation !== 'CREATE' ||
    (row.destination !== 'github' && row.destination !== 'jira') ||
    !text(row.targetKey) ||
    !(row.externalId === null || text(row.externalId)) ||
    !(row.externalUrl === null || text(row.externalUrl))
  )
    throw new Error(CORRUPT);
  return Object.freeze({
    id: row.id,
    status: row.status as ExecutionState,
    attemptCount: row.attemptCount,
    operation: row.operation,
    destination: row.destination,
    targetKey: row.targetKey,
    storedExternalId: row.externalId,
    storedExternalUrl: row.externalUrl,
  });
}

export class PostgresExternalExecutionStore {
  constructor(
    private readonly runner: Runner,
    private readonly admission: ExecutionDispatchAdmission,
    private readonly config: {
      readonly leaseSeconds: number;
      readonly maxAttempts: number;
    },
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof runner.$queryRaw !== 'function' ||
      typeof admission?.load !== 'function' ||
      !config ||
      !integer(config.leaseSeconds) ||
      config.leaseSeconds < 1 ||
      !integer(config.maxAttempts) ||
      config.maxAttempts < 1
    )
      throw new Error(INVALID);
  }

  async getExecutionFacts(
    context: ExecutionQueryContext,
  ): Promise<ExecutionFacts> {
    if (!id(context?.executionId)) throw new Error(INVALID);
    const row = one(
      await this.runner
        .$queryRaw`SELECT id,status,attempt_count AS "attemptCount",operation,destination,target_key AS "targetKey",external_id AS "externalId",external_url AS "externalUrl" FROM executions WHERE id=${context.executionId}::uuid`,
    );
    if (!row)
      return {
        executionExists: false,
        status: null,
        attemptCount: null,
        operation: null,
        destination: null,
        targetKey: null,
        storedExternalId: null,
        storedExternalUrl: null,
      };
    const { id: executionId, ...facts } = view(row);
    if (executionId !== context.executionId) throw new Error(CORRUPT);
    return { executionExists: true, ...facts };
  }

  private async lockIdentity(
    tx: Sql,
    executionId: string,
  ): Promise<
    | ExecutionSnapshotIdentity
    | 'SNAPSHOT_DIVERGED'
    | 'GENERAL_EXECUTION_FORBIDDEN'
    | 'CONNECTION_UNAVAILABLE'
  > {
    const source = one(
      await tx.$queryRaw`
        SELECT e.approved_snapshot_id AS "snapshotId",e.analysis_item_id AS "itemId",
          e.approved_revision AS "itemVersion",e.route_id AS "routeId",e.connection_id AS "connectionId",
          e.destination,e.target_key AS "targetKey",i.meeting_id AS "meetingId",m.department_id AS "departmentId",
          m.kind AS "meetingKind",r.enabled,d.status::text AS "departmentStatus",
          s.body_encrypted_ref AS "bodyRef",s.fingerprint
        FROM executions e JOIN approved_payload_snapshots s ON s.id=e.approved_snapshot_id
        JOIN approval_decisions a ON a.id=s.approval_decision_id
        JOIN analysis_items i ON i.id=s.item_id AND i.item_version=s.approved_revision
        JOIN meetings m ON m.id=i.meeting_id
        JOIN external_execution_routes r ON r.id=e.route_id AND r.department_id=m.department_id
        JOIN departments d ON d.id=r.department_id
        WHERE e.id=${executionId}::uuid AND i.status='APPROVED' AND i.schema_fields_validated
          AND a.duplicate_decision='CREATE_NEW'
          AND EXISTS(SELECT 1 FROM outbox_events o WHERE o.aggregate_id=e.id AND o.aggregate_type='Execution'
            AND o.type='execution.requested.v1' AND o.aggregate_version=0 AND o.event_version=1)
          AND EXISTS(SELECT 1 FROM item_evidence v WHERE v.item_id=i.id)
          AND NOT EXISTS(SELECT 1 FROM item_evidence v WHERE v.item_id=i.id AND v.verification_status<>'VERIFIED')
        FOR SHARE OF s,a,i,m,r,d
      `,
    );
    if (!source) return 'SNAPSHOT_DIVERGED';
    if (source.meetingKind !== 'TECH') return 'GENERAL_EXECUTION_FORBIDDEN';
    if (source.enabled !== true || source.departmentStatus !== 'ACTIVE')
      return 'CONNECTION_UNAVAILABLE';
    if (
      !id(source.snapshotId) ||
      !id(source.itemId) ||
      !integer(source.itemVersion) ||
      !id(source.routeId) ||
      !id(source.connectionId) ||
      !id(source.meetingId) ||
      !id(source.departmentId) ||
      !id(source.bodyRef) ||
      !text(source.fingerprint) ||
      !HASH.test(source.fingerprint) ||
      (source.destination !== 'github' && source.destination !== 'jira') ||
      !text(source.targetKey)
    )
      throw new Error(CORRUPT);
    return Object.freeze({
      executionId,
      snapshotId: source.snapshotId,
      itemId: source.itemId,
      itemVersion: source.itemVersion,
      meetingId: source.meetingId,
      departmentId: source.departmentId,
      connectionId: source.connectionId,
      routeId: source.routeId,
      destination: source.destination,
      targetKey: source.targetKey,
      bodyRef: source.bodyRef,
      fingerprint: source.fingerprint,
    });
  }

  async claimExecution(
    context: ExecutionQueryContext,
    expected?: Readonly<{
      status: 'PENDING' | 'RETRYABLE_FAILED';
      attemptCount: number;
    }>,
  ): Promise<FencedExecutionClaim> {
    if (!id(context?.executionId)) throw new Error(INVALID);
    const executionId = context.executionId;
    return this.runner.$transaction(async (tx) => {
      const refused = (
        refusal:
          | 'CLAIM_RACE_LOST'
          | 'CONNECTION_UNAVAILABLE'
          | 'SNAPSHOT_DIVERGED'
          | 'GENERAL_EXECUTION_FORBIDDEN',
      ): Extract<ExecutionClaimResult, { claimed: false }> => ({
        claimed: false,
        refusal,
        run: null,
        dispatchPayload: null,
      });
      let retryActor: string | undefined;
      if (expected?.status === 'RETRYABLE_FAILED') {
        // Operator mutations lock the actor before the execution. Preserve
        // that order and re-read eligibility once the actor lock is held.
        const sponsor = one(
          await tx.$queryRaw`
            SELECT u.id FROM users u
            WHERE EXISTS (
              SELECT 1 FROM dispatchable_execution_retries r
              WHERE r.execution_id=${executionId}::uuid AND r.actor_id=u.id
                AND r.attempt_number=${expected.attemptCount}
            )
            ORDER BY u.id LIMIT 1 FOR SHARE OF u
          `,
        );
        if (!sponsor) return refused('CLAIM_RACE_LOST');
        if (!id(sponsor.id)) throw new Error(CORRUPT);
        retryActor = sponsor.id;
      }
      const current = one(
        await tx.$queryRaw`SELECT id,status,attempt_count AS "attemptCount",version FROM executions WHERE id=${executionId}::uuid FOR UPDATE`,
      );
      if (
        !current ||
        (current.status !== 'PENDING' && current.status !== 'RETRYABLE_FAILED')
      )
        return refused('CLAIM_RACE_LOST');
      if (!integer(current.attemptCount) || !integer(current.version))
        throw new Error(CORRUPT);
      if (
        expected &&
        (current.status !== expected.status ||
          current.attemptCount !== expected.attemptCount)
      )
        return refused('CLAIM_RACE_LOST');
      if (current.attemptCount >= this.config.maxAttempts)
        return refused('CLAIM_RACE_LOST');
      const identity = await this.lockIdentity(tx, executionId);
      if (typeof identity === 'string') return refused(identity);
      if (
        current.status === 'RETRYABLE_FAILED' &&
        (!retryActor ||
          !one(
            await tx.$queryRaw`
              SELECT actor_id AS id FROM dispatchable_execution_retries
              WHERE execution_id=${executionId}::uuid AND actor_id=${retryActor}::uuid
                AND attempt_number=${current.attemptCount} LIMIT 1
            `,
          ))
      )
        return refused('CLAIM_RACE_LOST');
      const approved = await this.admission.load(
        { $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values) },
        identity,
      );
      if (!approved || !Object.hasOwn(approved, 'payload'))
        return refused('SNAPSHOT_DIVERGED');
      const attemptId = randomUUID();
      const leaseToken = randomUUID();
      const attemptNumber = current.attemptCount + 1;
      const attempt = one(
        await tx.$queryRaw`
          INSERT INTO execution_attempts(id,execution_id,attempt_number,lease_token,leased_until)
          VALUES(${attemptId}::uuid,${executionId}::uuid,${attemptNumber},${leaseToken}::uuid,
            clock_timestamp()+make_interval(secs=>${this.config.leaseSeconds}::double precision))
          RETURNING leased_until AS "deadline"
        `,
      );
      if (!attempt) throw new Error(CORRUPT);
      const leaseExpiresAt = instant(attempt.deadline);
      const updated = one(
        await tx.$queryRaw`
          UPDATE executions SET status='DISPATCHING',attempt_count=${attemptNumber},version=version+1,
            active_attempt_id=${attemptId}::uuid,lease_token=${leaseToken}::uuid,leased_until=${leaseExpiresAt}::timestamptz
          WHERE id=${executionId}::uuid AND version=${current.version} AND status=${current.status}
          RETURNING id,status,attempt_count AS "attemptCount",operation,destination,target_key AS "targetKey",
            external_id AS "externalId",external_url AS "externalUrl"
        `,
      );
      if (!updated) throw new Error(CORRUPT);
      return {
        claimed: true,
        refusal: null,
        run: view(updated),
        binding: identity,
        dispatchPayload: {
          approvedSnapshotId: identity.snapshotId,
          payload: approved.payload,
        },
        fence: { attemptId, leaseToken, attemptNumber, leaseExpiresAt },
      };
    });
  }

  async settleDispatchOutcome(
    request: ExecutionSettleRequest,
  ): Promise<DispatchSettleResult> {
    const fence = request?.fence;
    if (
      !id(request?.executionId) ||
      !id(fence?.attemptId) ||
      !id(fence?.leaseToken) ||
      !integer(fence.attemptNumber) ||
      fence.attemptNumber < 1 ||
      typeof fence.leaseExpiresAt !== 'string' ||
      !Number.isFinite(Date.parse(fence.leaseExpiresAt))
    )
      throw new Error(INVALID);
    let status: ExecutionState;
    switch (request.command) {
      case 'CONFIRM_SUCCESS':
        status = 'SUCCEEDED';
        break;
      case 'RECORD_RETRYABLE_FAILURE':
        status = 'RETRYABLE_FAILED';
        break;
      case 'RECORD_PERMANENT_FAILURE':
        status = 'PERMANENT_FAILED';
        break;
      case 'MARK_UNKNOWN':
        status = 'UNKNOWN';
        break;
      default:
        throw new Error(INVALID);
    }
    const externalId = request.externalRef ?? null;
    const externalUrl = request.externalUrl ?? null;
    const reason = request.reason ?? null;
    if (
      (status === 'SUCCEEDED'
        ? !text(externalId) ||
          externalId.length > 256 ||
          (externalUrl !== null &&
            (!text(externalUrl) || externalUrl.length > 2048))
        : externalId !== null || externalUrl !== null) ||
      (status === 'RETRYABLE_FAILED' || status === 'PERMANENT_FAILED'
        ? !text(reason) || !CODE.test(reason)
        : reason !== null)
    )
      throw new Error(INVALID);
    return this.runner.$transaction(async (tx) => {
      const changed = one(
        await tx.$queryRaw`
          UPDATE executions SET status=${status},version=version+1,active_attempt_id=NULL,
            lease_token=NULL,leased_until=NULL,external_id=${externalId},external_url=${externalUrl}
          WHERE id=${request.executionId}::uuid AND status='DISPATCHING' AND attempt_count=${fence.attemptNumber}
            AND active_attempt_id=${fence.attemptId}::uuid AND lease_token=${fence.leaseToken}::uuid
            AND leased_until=${fence.leaseExpiresAt}::timestamptz AND leased_until>clock_timestamp()
          RETURNING id,status,attempt_count AS "attemptCount",operation,destination,target_key AS "targetKey",
            external_id AS "externalId",external_url AS "externalUrl"
        `,
      );
      if (!changed)
        return { settled: false, refusal: 'SETTLE_RACE_LOST', run: null };
      written(
        await tx.$executeRaw`
          UPDATE execution_attempts SET outcome=${status},settled_at=clock_timestamp(),reason_code=${reason}
          WHERE execution_id=${request.executionId}::uuid AND id=${fence.attemptId}::uuid
            AND attempt_number=${fence.attemptNumber} AND lease_token=${fence.leaseToken}::uuid AND outcome='DISPATCHING'
        `,
      );
      return { settled: true, refusal: null, run: view(changed) };
    });
  }

  // Expiry cannot establish that no external effect happened.
  async markExpiredUnknown(executionId: string): Promise<boolean> {
    if (!id(executionId)) throw new Error(INVALID);
    return this.runner.$transaction(async (tx) => {
      const expired = one(
        await tx.$queryRaw`SELECT active_attempt_id AS "attemptId",lease_token AS "leaseToken",attempt_count AS "attemptNumber" FROM executions WHERE id=${executionId}::uuid AND status='DISPATCHING' AND leased_until<=clock_timestamp() FOR UPDATE`,
      );
      if (!expired) return false;
      if (
        !id(expired.attemptId) ||
        !id(expired.leaseToken) ||
        !integer(expired.attemptNumber)
      )
        throw new Error(CORRUPT);
      written(
        await tx.$executeRaw`UPDATE executions SET status='UNKNOWN',version=version+1,active_attempt_id=NULL,lease_token=NULL,leased_until=NULL WHERE id=${executionId}::uuid AND status='DISPATCHING'`,
      );
      written(
        await tx.$executeRaw`UPDATE execution_attempts SET outcome='UNKNOWN',reason_code='lease-expired',settled_at=clock_timestamp() WHERE id=${expired.attemptId}::uuid AND execution_id=${executionId}::uuid AND lease_token=${expired.leaseToken}::uuid AND attempt_number=${expired.attemptNumber} AND outcome='DISPATCHING'`,
      );
      return true;
    });
  }

  private async unknownBinding(tx: Sql, executionId: string) {
    const current = one(
      await tx.$queryRaw`
        SELECT e.attempt_count AS "attemptCount",e.version
        FROM executions e JOIN execution_attempts a
          ON a.execution_id=e.id AND a.attempt_number=e.attempt_count
        WHERE e.id=${executionId}::uuid AND e.status='UNKNOWN' AND a.outcome='UNKNOWN'
        FOR UPDATE OF e
      `,
    );
    if (!current) return null;
    if (
      !integer(current.attemptCount) ||
      current.attemptCount < 1 ||
      !integer(current.version)
    )
      throw new Error(CORRUPT);
    const identity = await this.lockIdentity(tx, executionId);
    if (typeof identity === 'string') return null;
    const approved = await this.admission.load(
      { $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values) },
      identity,
    );
    if (!approved || !Object.hasOwn(approved, 'payload')) return null;
    return Object.freeze({
      identity,
      attemptCount: current.attemptCount,
      version: current.version,
    });
  }

  async prepareReconciliation(executionId: string) {
    if (!id(executionId)) throw new Error(INVALID);
    return this.runner.$transaction((tx) =>
      this.unknownBinding(tx, executionId),
    );
  }

  // Recheck current authority and the exact observation generation after
  // lookup. No network call is made in the settlement transaction.
  async confirmReconciliation(
    expected: NonNullable<
      Awaited<
        ReturnType<PostgresExternalExecutionStore['prepareReconciliation']>
      >
    >,
    externalRef: string,
    externalUrl?: string,
  ): Promise<boolean> {
    if (
      !id(expected?.identity.executionId) ||
      !integer(expected.attemptCount) ||
      !integer(expected.version) ||
      !text(externalRef) ||
      externalRef.length > 256 ||
      (externalUrl !== undefined &&
        (!text(externalUrl) || externalUrl.length > 2048))
    )
      throw new Error(INVALID);
    return this.runner.$transaction(async (tx) => {
      const current = await this.unknownBinding(
        tx,
        expected.identity.executionId,
      );
      if (
        !current ||
        current.attemptCount !== expected.attemptCount ||
        current.version !== expected.version ||
        JSON.stringify(current.identity) !== JSON.stringify(expected.identity)
      )
        return false;
      const result = await this.resolveLocked(tx, {
        executionId: current.identity.executionId,
        expectedAttemptCount: current.attemptCount,
        command: 'RESOLVE_UNKNOWN_FOUND',
        externalRef,
        ...(externalUrl === undefined ? {} : { externalUrl }),
      });
      return result.settled;
    });
  }

  // Called exclusively after trusted provider reconciliation; UNKNOWN cannot
  // be reclaimed, and a stale attempt number cannot resolve a newer attempt.
  async resolveUnknown(
    request: UnknownResolutionRequest,
  ): Promise<UnknownResolutionResult> {
    if (
      !id(request?.executionId) ||
      !integer(request.expectedAttemptCount) ||
      request.expectedAttemptCount < 1
    )
      throw new Error(INVALID);
    return this.runner.$transaction((tx) => this.resolveLocked(tx, request));
  }

  private async resolveLocked(
    tx: Sql,
    request: UnknownResolutionRequest,
  ): Promise<UnknownResolutionResult> {
    const found = request.command === 'RESOLVE_UNKNOWN_FOUND';
    if (!found && request.command !== 'RESOLVE_UNKNOWN_NOT_EXECUTED')
      throw new Error(INVALID);
    const externalId = request.externalRef ?? null;
    const externalUrl = request.externalUrl ?? null;
    if (
      found
        ? !text(externalId) ||
          externalId.length > 256 ||
          (externalUrl !== null &&
            (!text(externalUrl) || externalUrl.length > 2048))
        : externalId !== null ||
          externalUrl !== null ||
          !text(request.reason) ||
          !CODE.test(request.reason)
    )
      throw new Error(INVALID);
    const changed = one(
      await tx.$queryRaw`
        UPDATE executions SET status=${found ? 'SUCCEEDED' : 'RETRYABLE_FAILED'},version=version+1,external_id=${externalId},external_url=${externalUrl}
        WHERE id=${request.executionId}::uuid AND status='UNKNOWN' AND attempt_count=${request.expectedAttemptCount}
        RETURNING id,status,attempt_count AS "attemptCount",operation,destination,target_key AS "targetKey",
          external_id AS "externalId",external_url AS "externalUrl"
      `,
    );
    if (changed)
      written(
        await tx.$executeRaw`
          INSERT INTO execution_reconciliations(execution_id,attempt_number,resolution,external_id,external_url,reason_code)
          VALUES(${request.executionId}::uuid,${request.expectedAttemptCount},
            ${found ? 'FOUND' : 'PROVEN_NO_EFFECT'},${externalId},${externalUrl},
            ${found ? 'provider-correlation-found' : request.reason})
        `,
      );
    return changed
      ? { settled: true, refusal: null, run: view(changed) }
      : { settled: false, refusal: 'RESOLVE_RACE_LOST', run: null };
  }
}
