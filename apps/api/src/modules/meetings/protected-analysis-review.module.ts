import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AnalysisRunSqlRunner } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import {
  ProtectedReviewContent,
  ProtectedReviewService,
  type ReviewContentPolicy,
} from '../../../../../libs/meetings/src/infrastructure/analysis/protected-review-content';
import { PostgresInternalApprovalStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-internal-approval.store';
import { ProtectedReviewRejection } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-review-rejection';
import type { ReviewRejectionEnvelope } from '../../../../../libs/meetings/src/infrastructure/analysis/review-rejection-envelope';
import { PostgresExternalCreateApprovalStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-external-create-approval.store';
import type { WorkerBindingFactory } from '../../../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import { AuthModule } from '../auth/auth.module';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';

export interface ProtectedAnalysisReviewConfig {
  readonly runner: AnalysisRunSqlRunner;
  readonly content: ProtectedReviewContent;
  readonly policy: ReviewContentPolicy;
  readonly rejection?: Readonly<{
    envelope: ReviewRejectionEnvelope;
    maxReasonBytes: number;
  }>;
}

const TOKEN = Symbol('meetwise.protected-analysis-review.http');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function bind(config: ProtectedAnalysisReviewConfig) {
  const review = new ProtectedReviewService(
    config.runner,
    config.content,
    config.policy,
  );
  const admission = review.admission();
  return Object.freeze({
    review,
    rejection: config.rejection
      ? new ProtectedReviewRejection(
          config.runner,
          config.rejection.envelope,
          config.policy,
          config.rejection.maxReasonBytes,
        )
      : null,
    internal: new PostgresInternalApprovalStore(config.runner, admission),
    external: new PostgresExternalCreateApprovalStore(config.runner, admission),
  });
}
type Binding = ReturnType<typeof bind>;
const context = (
  actor: AuthenticatedUser,
  meetingId: string,
  itemId: string,
) => ({
  actorId: actor.id,
  familyId: actor.familyId,
  tokenVersion: actor.tokenVersion,
  meetingId,
  itemId,
});
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

@Controller('meetings/:meetingId/analysis/items/:itemId')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class ProtectedAnalysisReviewController {
  constructor(@Inject(TOKEN) private readonly binding: Binding) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async detail(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
  ) {
    const item = await this.safe(() =>
      this.binding.review.read(context(actor, meetingId, itemId)),
    );
    if (!item) throw new NotFoundException();
    return item;
  }

  @Post('approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async approve(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof key !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(key)
    )
      throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (
      typeof input.expectedVersion !== 'number' ||
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 0 ||
      input.expectedVersion > 2147483647
    )
      throw new BadRequestException();
    const choice = input.choice;
    const routeId = input.routeId;
    if (
      choice === 'KEEP_INTERNAL'
        ? Object.keys(input).sort().join(',') !== 'choice,expectedVersion'
        : choice !== 'CREATE_NEW' ||
          Object.keys(input).sort().join(',') !==
            'choice,expectedVersion,routeId' ||
          typeof routeId !== 'string' ||
          !UUID.test(routeId)
    )
      throw new BadRequestException();
    const command = {
      ...context(actor, meetingId, itemId),
      expectedVersion: input.expectedVersion,
      requestHash: hash(key),
      requestDigest: hash(
        JSON.stringify([
          'meetwise-approval-http-v1',
          meetingId,
          itemId,
          input.expectedVersion,
          choice,
          routeId ?? null,
        ]),
      ),
    };
    if (choice === 'KEEP_INTERNAL')
      return this.safe(() =>
        this.binding.internal.approve({ ...command, choice }),
      );
    if (typeof routeId !== 'string' || choice !== 'CREATE_NEW')
      throw new BadRequestException();
    return this.safe(() =>
      this.binding.external.approve({ ...command, choice, routeId }),
    );
  }

  @Post('reject')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async reject(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() body: unknown,
  ) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (
      Object.keys(input).sort().join(',') !== 'expectedVersion,reason' ||
      typeof input.expectedVersion !== 'number' ||
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 0 ||
      input.expectedVersion > 2147483647 ||
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      Buffer.byteLength(input.reason, 'utf8') > 16384
    )
      throw new BadRequestException();
    const rejection = this.binding.rejection;
    if (!rejection) throw new ServiceUnavailableException();
    const command = {
      ...context(actor, meetingId, itemId),
      expectedVersion: input.expectedVersion,
      reason: input.reason,
    };
    return this.safe(() => rejection.reject(command));
  }

  private async safe<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (
        code === 'internal-approval-not-authorized' ||
        code === 'external-create-approval-not-authorized' ||
        code === 'review-rejection-not-authorized'
      )
        throw new NotFoundException();
      if (code === 'review-rejection-invalid') throw new BadRequestException();
      if (
        [
          'review-rejection-conflict',
          'review-rejection-reason-unverified',
          'internal-approval-conflict',
          'external-create-approval-conflict',
          'internal-approval-evidence-invalid',
          'external-create-approval-evidence-invalid',
          'internal-approval-snapshot-unverified',
          'external-create-approval-snapshot-unverified',
          'internal-approval-policy-refused',
          'external-create-approval-policy-refused',
        ].includes(code)
      )
        throw new ConflictException('Approval unavailable');
      throw new ServiceUnavailableException('Review service unavailable');
    }
  }
}

@Module({})
export class ProtectedAnalysisReviewModule {
  static registerAsync(
    options: WorkerBindingFactory<ProtectedAnalysisReviewConfig>,
  ): DynamicModule {
    const configToken = Symbol('meetwise.protected-analysis-review.config');
    return {
      module: ProtectedAnalysisReviewModule,
      imports: [AuthModule, ...(options.imports ?? [])],
      controllers: [ProtectedAnalysisReviewController],
      providers: [
        {
          provide: configToken,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        { provide: TOKEN, inject: [configToken], useFactory: bind },
      ],
    };
  }
}
