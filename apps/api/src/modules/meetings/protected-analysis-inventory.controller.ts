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
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  PreconditionFailedException,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type {
  DuplicateChoice,
  DuplicateSource,
} from '../../../../../libs/meetings/src/domain/duplicate-detection.policy';
import { PostgresDuplicateReviewStore } from '../../../../../libs/meetings/src/infrastructure/analysis/postgres-duplicate-review.store';
import { ProtectedAnalysisInventory } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-analysis-inventory';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const IF_MATCH = /^"(0|[1-9]\d{0,9})"$/;
const DECISION_FIELDS = new Set([
  'choice',
  'candidateRef',
  'source',
  'externalUrl',
  'reason',
]);
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const context = (actor: AuthenticatedUser) => ({
  actorId: actor.id,
  familyId: actor.familyId,
  tokenVersion: actor.tokenVersion,
});

@Controller()
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class ProtectedAnalysisInventoryController {
  constructor(
    private readonly inventory: ProtectedAnalysisInventory,
    @Optional()
    @Inject(PostgresDuplicateReviewStore)
    private readonly duplicates?: PostgresDuplicateReviewStore | null,
  ) {}

  @Get('analysis-runs/:runId')
  @Header('Cache-Control', 'no-store')
  run(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('runId', new ParseUUIDPipe()) runId: string,
  ) {
    return this.safe(() => this.inventory.run(context(actor), runId));
  }

  @Get('meetings/:meetingId/analysis-items')
  @Header('Cache-Control', 'no-store')
  items(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (
      Object.keys(query).some(
        (key) => !['limit', 'cursor', 'runId'].includes(key),
      )
    )
      throw new BadRequestException();
    return this.safe(() =>
      this.inventory.items(context(actor), meetingId, query),
    );
  }

  @Get('analysis-items/:itemId')
  @Header('Cache-Control', 'no-store')
  detail(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
  ) {
    return this.safe(() => this.inventory.detail(context(actor), itemId));
  }

  @Get('analysis-items/:itemId/duplicates')
  @Header('Cache-Control', 'no-store')
  duplicatesList(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (Object.keys(query).some((key) => !['limit', 'cursor'].includes(key)))
      throw new BadRequestException();
    if (!this.duplicates)
      throw new ServiceUnavailableException(
        'Duplicate review service unavailable',
      );
    const store = this.duplicates;
    return this.safe(() =>
      store.listScopedCandidates(context(actor), itemId, query),
    );
  }

  @Post('analysis-items/:itemId/duplicates/decision')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  decideDuplicate(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof key !== 'string' ||
      !IDEMPOTENCY_KEY.test(key) ||
      typeof ifMatch !== 'string' ||
      !IF_MATCH.test(ifMatch)
    )
      throw new BadRequestException();
    const expectedVersion = Number(ifMatch.slice(1, -1));
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion > 2147483647)
      throw new BadRequestException();
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some((k) => !DECISION_FIELDS.has(k)))
      throw new BadRequestException();
    if (
      record.choice !== 'LINK_EXISTING' &&
      record.choice !== 'CREATE_NEW' &&
      record.choice !== 'KEEP_INTERNAL'
    )
      throw new BadRequestException();
    if (!this.duplicates)
      throw new ServiceUnavailableException(
        'Duplicate review service unavailable',
      );
    const store = this.duplicates;
    return this.safe(() =>
      store.decideDuplicate(
        context(actor),
        itemId,
        expectedVersion,
        {
          choice: record.choice as DuplicateChoice,
          candidateRef: (record.candidateRef ?? null) as string | null,
          source: (record.source ?? null) as DuplicateSource | null,
          externalUrl: (record.externalUrl ?? null) as string | null,
          reason: (record.reason ?? null) as string | null,
        },
        digest(key),
      ),
    );
  }

  private async safe<T>(work: () => Promise<T | null>) {
    try {
      const result = await work();
      if (result === null) throw new NotFoundException();
      return result;
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof PreconditionFailedException ||
        error instanceof ServiceUnavailableException
      )
        throw error;
      const code = error instanceof Error ? error.message : '';
      if (code === 'duplicate-review-not-authorized')
        throw new NotFoundException();
      if (
        error instanceof SyntaxError ||
        error instanceof RangeError ||
        code === 'analysis-inventory-request-invalid' ||
        code === 'duplicate-review-invalid'
      )
        throw new BadRequestException();
      if (code === 'duplicate-review-stale-version')
        throw new PreconditionFailedException('Stale item version');
      if (
        code === 'duplicate-review-conflict' ||
        code === 'duplicate-review-evidence-invalid'
      )
        throw new ConflictException('Duplicate decision conflict');
      throw new ServiceUnavailableException('Analysis service unavailable');
    }
  }
}
