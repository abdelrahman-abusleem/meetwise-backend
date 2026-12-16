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
  PreconditionFailedException,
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
import { BulkApprovalPreview } from '../../../../../libs/meetings/src/infrastructure/analysis/bulk-approval-preview';
import { PostgresBulkApprovalStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-bulk-approval.store';
import {
  protectedBulkAdmission,
  MAX_BULK_REVIEW_ITEMS,
  type BulkReviewScope,
} from '../../../../../libs/meetings/src/infrastructure/analysis/protected-bulk-approval';
import { PostgresInternalApprovalStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-internal-approval.store';
import {
  ProtectedReviewEdit,
  type ProtectedEditValidation,
} from '../../../../../libs/meetings/src/infrastructure/analysis/protected-review-edit';
import type { ReviewRevisionEnvelope } from '../../../../../libs/meetings/src/infrastructure/analysis/review-revision-envelope';
import { ProtectedReviewRejection } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-review-rejection';
import type { ReviewRejectionEnvelope } from '../../../../../libs/meetings/src/infrastructure/analysis/review-rejection-envelope';
import { PostgresExternalCreateApprovalStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-external-create-approval.store';
import { PostgresDuplicateReviewStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store';
import type { WorkerBindingFactory } from '../../../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import { AuthModule } from '../auth/auth.module';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { ProtectedAnalysisInventory } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-analysis-inventory';
import { ProtectedAnalysisInventoryController } from './protected-analysis-inventory.controller';

export interface ProtectedAnalysisReviewConfig {
  readonly runner: AnalysisRunSqlRunner;
  readonly content: ProtectedReviewContent;
  readonly policy: ReviewContentPolicy;
  readonly duplicates?: PostgresDuplicateReviewStore;
  readonly bulk?: Readonly<{
    key: Uint8Array;
    ttlMs: number;
    scope: BulkReviewScope;
  }>;
  readonly edit?: Readonly<{
    envelope: ReviewRevisionEnvelope;
    validation: ProtectedEditValidation;
    maxTextBytes: number;
  }>;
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
    bulk: config.bulk
      ? new PostgresBulkApprovalStore(
          config.runner,
          new BulkApprovalPreview(config.bulk.key, config.bulk.ttlMs),
          protectedBulkAdmission(
            config.content,
            admission,
            config.policy,
            config.bulk.scope,
          ),
        )
      : null,
    edit: config.edit
      ? new ProtectedReviewEdit(
          config.runner,
          config.content,
          config.edit.envelope,
          config.policy,
          config.edit.validation,
          config.edit.maxTextBytes,
          config.duplicates
            ? async (tx, revised) => {
                const rows = (await tx.$queryRaw`
                  SELECT department_id AS "departmentId"
                  FROM meetings WHERE id = ${revised.meetingId}::uuid
                `) as { departmentId: string | null }[];
                const departmentId = rows[0]?.departmentId ?? null;
                await config.duplicates!.indexAndScanItem(tx, {
                  ...revised,
                  departmentId,
                });
              }
            : undefined,
        )
      : null,
    duplicates: config.duplicates ?? null,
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
    if (choice === 'LINK_EXISTING') {
      const allowedKeys = new Set([
        'choice',
        'expectedVersion',
        'candidateRef',
        'source',
        'externalUrl',
        'reason',
      ]);
      if (
        Object.keys(input).some((k) => !allowedKeys.has(k)) ||
        typeof input.candidateRef !== 'string' ||
        !input.candidateRef.trim()
      )
        throw new BadRequestException();
      const duplicates = this.binding.duplicates;
      if (!duplicates) throw new ServiceUnavailableException();
      const source =
        input.source === 'EXTERNAL_JIRA' ||
        input.source === 'EXTERNAL_GITHUB' ||
        input.source === 'INTERNAL'
          ? input.source
          : input.source === undefined
            ? ('INTERNAL' as const)
            : null;
      if (!source) throw new BadRequestException();
      const externalUrl =
        input.externalUrl === undefined || input.externalUrl === null
          ? null
          : typeof input.externalUrl === 'string'
            ? input.externalUrl
            : undefined;
      if (externalUrl === undefined) throw new BadRequestException();
      const reason =
        input.reason === undefined || input.reason === null
          ? null
          : typeof input.reason === 'string'
            ? input.reason
            : undefined;
      if (reason === undefined) throw new BadRequestException();
      const actorContext = {
        actorId: actor.id,
        familyId: actor.familyId,
        tokenVersion: actor.tokenVersion,
      };
      const requestHash = hash(key);
      const requestDigest = hash(
        JSON.stringify([
          'meetwise-approval-http-v1',
          meetingId,
          itemId,
          input.expectedVersion,
          choice,
          source,
          input.candidateRef,
          externalUrl,
          reason,
        ]),
      );
      return this.safe(() =>
        duplicates.approveLinkExisting(
          actorContext,
          meetingId,
          itemId,
          input.expectedVersion as number,
          requestHash,
          requestDigest,
          {
            candidateRef: input.candidateRef as string,
            source,
            externalUrl,
            reason,
          },
        ),
      );
    }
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

  @Post('edit')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async edit(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() body: unknown,
  ) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (
      Object.keys(input).sort().join(',') !== 'body,expectedVersion,title' ||
      typeof input.expectedVersion !== 'number' ||
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 0 ||
      input.expectedVersion >= 2147483647 ||
      typeof input.title !== 'string' ||
      !input.title.trim() ||
      typeof input.body !== 'string' ||
      !input.body.trim() ||
      Buffer.byteLength(input.title, 'utf8') > 30000 ||
      Buffer.byteLength(input.body, 'utf8') > 30000
    )
      throw new BadRequestException();
    const edit = this.binding.edit;
    if (!edit) throw new ServiceUnavailableException();
    const command = {
      ...context(actor, meetingId, itemId),
      expectedVersion: input.expectedVersion,
      title: input.title,
      body: input.body,
    };
    return this.safe(() => edit.edit(command));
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
        code === 'review-rejection-not-authorized' ||
        code === 'review-edit-not-authorized' ||
        code === 'duplicate-review-not-authorized'
      )
        throw new NotFoundException();
      if (
        code === 'review-rejection-invalid' ||
        code === 'review-edit-invalid' ||
        code === 'duplicate-review-invalid'
      )
        throw new BadRequestException();
      if (code === 'duplicate-review-stale-version')
        throw new PreconditionFailedException('Stale item version');
      if (
        [
          'review-edit-conflict',
          'review-edit-snapshot-unverified',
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
          'duplicate-review-conflict',
          'duplicate-review-evidence-invalid',
        ].includes(code)
      )
        throw new ConflictException('Approval unavailable');
      throw new ServiceUnavailableException('Review service unavailable');
    }
  }
}

@Controller('meetings/:meetingId/analysis/approve-remaining')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class ProtectedBulkApprovalController {
  constructor(@Inject(TOKEN) private readonly binding: Binding) {}

  @Post('preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async preview(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
  ) {
    if (
      body !== undefined &&
      (!body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).length !== 0)
    )
      throw new BadRequestException();
    const bulk = this.binding.bulk;
    if (!bulk) throw new ServiceUnavailableException();
    return this.safe(() => bulk.preview(this.actor(actor, meetingId)));
  }

  @Post('confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async confirm(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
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
      Object.keys(input).sort().join(',') !==
        'acceptedIds,confirmPartial,token' ||
      typeof input.token !== 'string' ||
      input.token.length > 100 ||
      !Array.isArray(input.acceptedIds) ||
      input.acceptedIds.length > MAX_BULK_REVIEW_ITEMS ||
      !input.acceptedIds.every(
        (id: unknown): id is string => typeof id === 'string' && UUID.test(id),
      ) ||
      new Set(input.acceptedIds).size !== input.acceptedIds.length ||
      typeof input.confirmPartial !== 'boolean'
    )
      throw new BadRequestException();
    const bulk = this.binding.bulk;
    if (!bulk) throw new ServiceUnavailableException();
    const confirmation = {
      token: input.token,
      acceptedIds: input.acceptedIds,
      confirmPartial: input.confirmPartial,
      idempotencyKey: key,
    };
    return this.safe(() =>
      bulk.confirm(this.actor(actor, meetingId), confirmation),
    );
  }

  private actor(actor: AuthenticatedUser, meetingId: string) {
    return {
      actorId: actor.id,
      familyId: actor.familyId,
      tokenVersion: actor.tokenVersion,
      meetingId,
    };
  }

  private async safe<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (
        code === 'bulk-approval-not-authorized' ||
        code === 'bulk-preview-not-authorized' ||
        code === 'internal-approval-not-authorized'
      )
        throw new NotFoundException();
      if (code === 'bulk-approval-invalid' || code === 'bulk-preview-invalid')
        throw new BadRequestException();
      if (
        [
          'bulk-approval-conflict',
          'bulk-approval-scope-too-large',
          'bulk-preview-stale',
          'bulk-preview-PREVIEW_STALE',
          'bulk-preview-STALE_ITEM_VERSION',
          'bulk-preview-MEETING_VERSION_MISMATCH',
          'bulk-preview-UNPREVIEWED_ACCEPTANCE',
          'bulk-preview-CONFIRM_PARTIAL_REQUIRED',
          'internal-approval-conflict',
          'internal-approval-evidence-invalid',
          'internal-approval-snapshot-unverified',
          'internal-approval-policy-refused',
        ].includes(code)
      )
        throw new ConflictException('Bulk approval unavailable');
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
      controllers: [
        ProtectedAnalysisInventoryController,
        ProtectedAnalysisReviewController,
        ProtectedBulkApprovalController,
      ],
      providers: [
        {
          provide: configToken,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        { provide: TOKEN, inject: [configToken], useFactory: bind },
        {
          provide: ProtectedAnalysisInventory,
          inject: [configToken, TOKEN],
          useFactory: (
            config: ProtectedAnalysisReviewConfig,
            binding: Binding,
          ) => new ProtectedAnalysisInventory(config.runner, binding.review),
        },
        {
          provide: PostgresDuplicateReviewStore,
          inject: [configToken],
          useFactory: (config: ProtectedAnalysisReviewConfig) =>
            config.duplicates ?? null,
        },
      ],
    };
  }
}
