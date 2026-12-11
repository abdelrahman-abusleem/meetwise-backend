import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';
import {
  EXTERNAL_EXECUTION_RETRY_JOB,
  retryJobId,
} from '../../../../../libs/external-actions/src/infrastructure/external-execution.constants';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const IF_MATCH = /^"(0|[1-9]\d{0,9})"$/;
const REASON_CODE = /^[a-z][a-z0-9-]{0,79}$/;
const STATUSES = [
  'PENDING',
  'DISPATCHING',
  'SUCCEEDED',
  'RETRYABLE_FAILED',
  'PERMANENT_FAILED',
  'UNKNOWN',
  'CANCELLED',
] as const;

export type ExecutionState = (typeof STATUSES)[number];

export interface ExecutionStatusView {
  readonly id: string;
  readonly destination: 'github' | 'jira';
  readonly status: ExecutionState;
  readonly version: number;
  readonly externalId: string | null;
  readonly externalUrl: string | null;
  readonly retryAllowed: boolean;
}

export interface OperationAccepted {
  readonly operationId: string;
  readonly status: string;
  readonly requestId: string;
}

export interface ResetUnknownRequest {
  readonly resolution: 'REMOTE_FOUND' | 'PROVEN_NO_EFFECT' | 'KEEP_UNKNOWN';
  readonly reason: string;
  readonly externalId?: string;
  readonly externalUrl?: string;
}

interface RawExecution {
  id: string;
  operation: string;
  destination: string;
  targetKey: string;
  status: string;
  attemptCount: number;
  externalId: string | null;
  externalUrl: string | null;
  version: number;
  meetingId: string;
}

interface AuthorityFacts {
  readonly systemRole: SystemRole;
  readonly departmentAdmin: boolean;
  readonly approverAssigned: boolean;
}

@Injectable()
export class ExecutionsService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
    @InjectQueue('external-execution') private readonly queue: Queue<unknown>,
  ) {}

  // Status reads are metadata of the meeting's approved work. The matrix row
  // "Read execution status & external URL" applies to every role, but only
  // with meeting visibility: the remote URL is never a preview channel.
  async status(
    actor: AuthenticatedUser,
    executionId: string,
  ): Promise<ExecutionStatusView> {
    if (!UUID.test(executionId)) throw new BadRequestException();
    try {
      return await this.db.$transaction(
        async (tx) => {
          const { execution } = await this.authorize(tx, actor, executionId);
          return this.view(execution);
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  // Retry of a proven no-effect action. The matrix allows OWNER, system
  // MANAGER, the meeting department's ADMIN and an assigned APPROVER. UNKNOWN
  // is never retried (MW-034); it is resolved with provider evidence or an
  // audited operator resolution below. If-Match is the row version; the job id
  // is one per attempt ordinal, so duplicate submissions collapse.
  async retry(
    actor: AuthenticatedUser,
    executionId: string,
    idempotencyKey: unknown,
    ifMatch: unknown,
  ): Promise<OperationAccepted> {
    if (!UUID.test(executionId)) throw new BadRequestException();
    if (
      typeof idempotencyKey !== 'string' ||
      !IDEMPOTENCY_KEY.test(idempotencyKey) ||
      typeof ifMatch !== 'string' ||
      !IF_MATCH.test(ifMatch)
    )
      throw new BadRequestException(
        'Valid Idempotency-Key and quoted If-Match are required',
      );
    const expectedVersion = Number(ifMatch.slice(1, -1));
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion > 2147483647)
      throw new BadRequestException('Invalid execution version');

    const pending: {
      executionId: string | null;
      attemptCount: number;
    } = { executionId: null, attemptCount: 0 };
    try {
      await this.db.$transaction(
        async (tx) => {
          const { execution, authority } = await this.authorize(
            tx,
            actor,
            executionId,
            true,
          );
          if (
            authority.systemRole !== SystemRole.OWNER &&
            authority.systemRole !== SystemRole.MANAGER &&
            !authority.departmentAdmin &&
            !authority.approverAssigned
          )
            throw new ForbiddenException(
              'Retry requires department administration or an assigned approver',
            );
          if (execution.version !== expectedVersion)
            throw new PreconditionFailedException('Stale execution version');
          if (execution.status !== 'RETRYABLE_FAILED')
            throw new ConflictException(
              'Only a proven no-effect execution can be retried',
            );
          pending.executionId = execution.id;
          pending.attemptCount = execution.attemptCount;
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
    if (pending.executionId === null)
      throw new ConflictException('Execution changed during retry');
    const targetExecutionId = pending.executionId;
    const attemptCount = pending.attemptCount;
    // Queue publication happens only after the authorization transaction
    // commits; the durable attempt ordinal is the fence the worker re-checks.
    await this.queue.add(
      EXTERNAL_EXECUTION_RETRY_JOB,
      {
        executionId: targetExecutionId,
        expectedAttemptCount: attemptCount,
      },
      {
        jobId: retryJobId(targetExecutionId, attemptCount),
        attempts: 1,
        removeOnComplete: false,
        removeOnFail: false,
      },
    );
    return {
      operationId: targetExecutionId,
      status: 'RETRY_ACCEPTED',
      requestId: idempotencyKey,
    };
  }

  // Audited operator resolution of an UNKNOWN outcome (MW-034 policy). The
  // reconciliation ledger records every state change; a replay that finds the
  // requested outcome already settled is acknowledged instead of re-applied.
  async resolveUnknown(
    actor: AuthenticatedUser,
    executionId: string,
    idempotencyKey: unknown,
    body: unknown,
  ): Promise<OperationAccepted> {
    if (!UUID.test(executionId)) throw new BadRequestException();
    if (
      typeof idempotencyKey !== 'string' ||
      !IDEMPOTENCY_KEY.test(idempotencyKey)
    )
      throw new BadRequestException('Valid Idempotency-Key is required');
    const request = this.resetRequest(body);
    try {
      return await this.db.$transaction(
        async (tx) => {
          const { execution, authority } = await this.authorize(
            tx,
            actor,
            executionId,
            true,
          );
          const operator =
            authority.systemRole === SystemRole.OWNER ||
            authority.systemRole === SystemRole.MANAGER ||
            authority.departmentAdmin;
          if (!operator)
            throw new ForbiddenException(
              'Resolution requires an operator role with department access',
            );
          if (request.resolution === 'KEEP_UNKNOWN') {
            if (execution.status !== 'UNKNOWN')
              throw new ConflictException('Execution is not unknown');
            return {
              operationId: execution.id,
              status: 'UNKNOWN',
              requestId: idempotencyKey,
            };
          }
          const target =
            request.resolution === 'REMOTE_FOUND'
              ? 'SUCCEEDED'
              : 'RETRYABLE_FAILED';
          if (execution.status !== 'UNKNOWN') {
            // Idempotent replay: acknowledge only when the ledger already
            // records exactly this resolution for this attempt ordinal.
            const reconciled = (
              await tx.$queryRaw<
                { resolution: string; externalId: string | null }[]
              >`
                SELECT resolution,external_id AS "externalId"
                FROM execution_reconciliations
                WHERE execution_id=${execution.id}::uuid
                  AND attempt_number=${execution.attemptCount}
              `
            )[0];
            const expectedResolution =
              request.resolution === 'REMOTE_FOUND'
                ? 'FOUND'
                : 'PROVEN_NO_EFFECT';
            if (
              execution.status === target &&
              reconciled?.resolution === expectedResolution &&
              (request.resolution !== 'REMOTE_FOUND' ||
                reconciled.externalId === request.externalId)
            )
              return {
                operationId: execution.id,
                status: target,
                requestId: idempotencyKey,
              };
            throw new ConflictException('Execution already settled');
          }
          if (execution.attemptCount < 1)
            throw new ConflictException('Execution has no attempt to resolve');
          const found = request.resolution === 'REMOTE_FOUND';
          const changed = (
            await tx.$queryRaw<{ id: string }[]>`
              UPDATE executions
              SET status=${found ? 'SUCCEEDED' : 'RETRYABLE_FAILED'},
                version=version+1,
                external_id=${found ? (request.externalId ?? null) : null},
                external_url=${found ? (request.externalUrl ?? null) : null}
              WHERE id=${execution.id}::uuid AND status='UNKNOWN'
                AND attempt_count=${execution.attemptCount}
              RETURNING id
            `
          )[0];
          if (!changed) throw new ConflictException('Resolution race lost');
          await tx.$executeRaw`
            INSERT INTO execution_reconciliations(execution_id,attempt_number,resolution,external_id,external_url,reason_code)
            VALUES(${execution.id}::uuid,${execution.attemptCount},
              ${found ? 'FOUND' : 'PROVEN_NO_EFFECT'},
              ${found ? (request.externalId ?? null) : null},
              ${found ? (request.externalUrl ?? null) : null},
              ${found ? 'provider-correlation-found' : request.reason})
          `;
          return {
            operationId: execution.id,
            status: target,
            requestId: idempotencyKey,
          };
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  private resetRequest(body: unknown): ResetUnknownRequest {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('Invalid resolution request');
    const record = body as Record<string, unknown>;
    const resolution = record.resolution;
    if (
      resolution !== 'REMOTE_FOUND' &&
      resolution !== 'PROVEN_NO_EFFECT' &&
      resolution !== 'KEEP_UNKNOWN'
    )
      throw new UnprocessableEntityException('Unsupported resolution');
    const reason = record.reason;
    if (typeof reason !== 'string' || reason.trim() === '')
      throw new BadRequestException('A reason is required');
    if (reason.length > 256)
      throw new BadRequestException('Reason is too long');
    const externalId = record.externalId;
    const externalUrl = record.externalUrl;
    if (
      externalId !== undefined &&
      (typeof externalId !== 'string' ||
        externalId.trim() === '' ||
        externalId.length > 256)
    )
      throw new BadRequestException('Invalid external identifier');
    if (
      externalUrl !== undefined &&
      (typeof externalUrl !== 'string' || externalUrl.length > 2048)
    )
      throw new BadRequestException('Invalid external URL');
    if (resolution === 'REMOTE_FOUND') {
      if (typeof externalId !== 'string')
        throw new UnprocessableEntityException(
          'REMOTE_FOUND requires an external identifier',
        );
      return {
        resolution,
        reason,
        externalId,
        ...(externalUrl === undefined ? {} : { externalUrl }),
      };
    }
    if (externalId !== undefined || externalUrl !== undefined)
      throw new UnprocessableEntityException(
        'Only REMOTE_FOUND carries external references',
      );
    if (resolution === 'PROVEN_NO_EFFECT' && !REASON_CODE.test(reason))
      throw new UnprocessableEntityException(
        'PROVEN_NO_EFFECT requires a machine-readable reason code',
      );
    return { resolution, reason };
  }

  private async authorize(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    executionId: string,
    lock = false,
  ): Promise<Readonly<{ execution: RawExecution; authority: AuthorityFacts }>> {
    await this.authority.assertActiveSystemActor(tx, actor, [
      SystemRole.OWNER,
      SystemRole.MANAGER,
      SystemRole.MEMBER,
    ]);
    const user = await tx.user.findUniqueOrThrow({
      where: { id: actor.id },
      select: { role: true, isActive: true },
    });
    const execution = (
      await tx.$queryRaw<RawExecution[]>`
        SELECT e.id,e.operation,e.destination,e.target_key AS "targetKey",
          e.status,e.attempt_count AS "attemptCount",
          e.external_id AS "externalId",e.external_url AS "externalUrl",
          e.version,i.meeting_id AS "meetingId"
        FROM executions e
        JOIN analysis_items i ON i.id = e.analysis_item_id
        WHERE e.id = ${executionId}::uuid
        ${lock ? Prisma.sql`FOR UPDATE OF e` : Prisma.empty}
      `
    )[0];
    if (!execution) throw new NotFoundException();
    const meeting = (
      await tx.$queryRaw<
        { id: string; departmentId: string | null; visibility: string }[]
      >`
        SELECT id,department_id AS "departmentId",visibility
        FROM meetings WHERE id=${execution.meetingId}::uuid
      `
    )[0];
    if (!meeting) throw new NotFoundException();
    const memberships =
      meeting.departmentId === null
        ? []
        : await tx.$queryRaw<{ role: string }[]>`
            SELECT role FROM department_memberships
            WHERE department_id=${meeting.departmentId}::uuid
              AND user_id=${actor.id}::uuid AND revoked_at IS NULL
          `;
    const access = await tx.$queryRaw<{ role: string }[]>`
      SELECT role FROM meeting_access
      WHERE meeting_id=${meeting.id}::uuid AND user_id=${actor.id}::uuid
    `;
    const visible =
      meeting.visibility === 'COMPANY' ||
      (meeting.visibility === 'DEPARTMENT' && memberships.length > 0) ||
      user.role === SystemRole.OWNER ||
      user.role === SystemRole.MANAGER ||
      access.length > 0 ||
      memberships.some((row) => row.role === 'ADMIN');
    if (!visible) throw new NotFoundException();
    return {
      execution,
      authority: {
        systemRole: user.role,
        departmentAdmin: memberships.some((row) => row.role === 'ADMIN'),
        approverAssigned: access.some((row) => row.role === 'APPROVER'),
      },
    };
  }

  private view(row: RawExecution): ExecutionStatusView {
    if (
      typeof row?.id !== 'string' ||
      !UUID.test(row.id) ||
      row.operation !== 'CREATE' ||
      (row.destination !== 'github' && row.destination !== 'jira') ||
      typeof row.targetKey !== 'string' ||
      row.targetKey.trim() === '' ||
      !STATUSES.includes(row.status as ExecutionState) ||
      typeof row.attemptCount !== 'number' ||
      !Number.isSafeInteger(row.attemptCount) ||
      row.attemptCount < 0 ||
      !Number.isSafeInteger(row.version) ||
      row.version < 0 ||
      (row.externalId !== null && typeof row.externalId !== 'string') ||
      (row.externalUrl !== null && typeof row.externalUrl !== 'string')
    )
      throw new Error('external-execution-row-mapping-corrupt');
    return {
      id: row.id,
      destination: row.destination,
      status: row.status as ExecutionState,
      version: row.version,
      externalId: row.externalId,
      externalUrl: row.externalUrl,
      retryAllowed: row.status === 'RETRYABLE_FAILED',
    };
  }

  private mapFailure(error: unknown): unknown {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException ||
      error instanceof ConflictException ||
      error instanceof BadRequestException ||
      error instanceof PreconditionFailedException ||
      error instanceof UnprocessableEntityException ||
      error instanceof UnauthorizedException
    )
      return error;
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'].includes(
        error.code,
      )
    )
      return new ServiceUnavailableException('Meeting service is unavailable');
    return error;
  }
}
