import {
  BadRequestException,
  Body,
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
  Query,
  ServiceUnavailableException,
  StreamableFile,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  composeProtectedTranscriptExportRuntime,
  type ProtectedTranscriptExportRuntimeConfig,
} from '../../../../../libs/meetings/src/infrastructure/export/protected-transcript-export-runtime';
import { PostgresTranscriptReadStore } from '../../../../../libs/meetings/src/infrastructure/export/postgres-transcript-read.store';
import type { PinnedTranscriptIdentity } from '../../../../../libs/meetings/src/infrastructure/export/postgres-transcript-export-snapshot';
import type { WorkerBindingFactory } from '../../../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import { AuthModule } from '../auth/auth.module';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';

type Runtime = ReturnType<typeof composeProtectedTranscriptExportRuntime>;
export interface ProtectedTranscriptHttpConfig extends ProtectedTranscriptExportRuntimeConfig {
  // Explicit server-side authorized revision selection. Never accept a
  // transcript ID, grant, requester, or expiry from the request body.
  selectPin(
    actor: AuthenticatedUser,
    meetingId: string,
  ): Promise<PinnedTranscriptIdentity | null>;
}

export const PROTECTED_TRANSCRIPT_HTTP = Symbol(
  'meetwise.protected-transcript-export.http',
);
interface HttpBinding {
  readonly runtime: Runtime;
  readonly selectPin: ProtectedTranscriptHttpConfig['selectPin'];
  readonly transcriptReader: PostgresTranscriptReadStore;
}
function bind(config: ProtectedTranscriptHttpConfig): HttpBinding {
  if (!config || typeof config.selectPin !== 'function')
    throw new Error('protected-export-pin-selector-required');
  return Object.freeze({
    runtime: composeProtectedTranscriptExportRuntime(config),
    selectPin: config.selectPin.bind(config),
    transcriptReader: new PostgresTranscriptReadStore(
      config.runner,
      config.transcriptEncryption,
      config.maxTranscriptBytes,
    ),
  });
}
const identity = (actor: AuthenticatedUser, exportId: string) => ({
  actorId: actor.id,
  familyId: actor.familyId,
  tokenVersion: actor.tokenVersion,
  exportId,
});

@Controller()
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class ProtectedTranscriptExportsController {
  constructor(
    @Inject(PROTECTED_TRANSCRIPT_HTTP)
    private readonly binding: HttpBinding,
  ) {}

  @Get('meetings/:meetingId/transcript')
  @Header('Cache-Control', 'no-store')
  async readTranscript(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (Object.keys(query).some((k) => !['limit', 'cursor'].includes(k)))
      throw new BadRequestException();
    const page = await this.safe(() =>
      this.binding.transcriptReader.readPage(
        {
          id: actor.id,
          familyId: actor.familyId,
          tokenVersion: actor.tokenVersion,
        },
        meetingId,
        query,
      ),
    );
    if (!page) throw new NotFoundException();
    return page;
  }

  @Post('meetings/:meetingId/exports')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async create(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      typeof key !== 'string' ||
      !/^[\x21-\x7e]{1,128}$/.test(key)
    )
      throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (
      typeof input.content !== 'string' ||
      typeof input.format !== 'string' ||
      !['TRANSCRIPT', 'SUMMARY', 'ANALYSIS'].includes(input.content) ||
      !['JSON', 'CSV', 'PDF'].includes(input.format)
    )
      throw new BadRequestException();
    if (
      input.content !== 'TRANSCRIPT' ||
      (input.format !== 'JSON' && input.format !== 'CSV')
    )
      throw new UnprocessableEntityException(
        'Export format or content unavailable',
      );
    const format = input.format;
    const result = await this.safe(async () => {
      const pin = await this.binding.selectPin(actor, meetingId);
      if (!pin || pin.meetingId !== meetingId) return null;
      const created = await this.binding.runtime.requests.create({
        actorId: actor.id,
        familyId: actor.familyId,
        tokenVersion: actor.tokenVersion,
        pin,
        format,
        idempotencyKey: createHash('sha256').update(key).digest('hex'),
      });
      if (!created) return null;
      return this.binding.runtime.requests.metadata(
        identity(actor, created.exportId),
      );
    });
    if (!result) throw new NotFoundException();
    return result;
  }

  @Get('exports/:exportId')
  @Header('Cache-Control', 'no-store')
  async metadata(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('exportId', new ParseUUIDPipe()) exportId: string,
  ) {
    const result = await this.safe(() =>
      this.binding.runtime.requests.metadata(identity(actor, exportId)),
    );
    if (!result) throw new NotFoundException();
    return result;
  }

  @Get('exports/:exportId/download')
  @Header('Cache-Control', 'no-store')
  async download(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('exportId', new ParseUUIDPipe()) exportId: string,
  ) {
    const result = await this.safe(() =>
      this.binding.runtime.delivery.deliver(identity(actor, exportId)),
    );
    if (!result) throw new NotFoundException();
    const extension = result.metadata.format.toLowerCase();
    return new StreamableFile(result.bytes, {
      type: result.metadata.contentType,
      disposition: `attachment; filename="export-${exportId}.${extension}"`,
      length: result.bytes.byteLength,
    });
  }

  private async safe<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Error && error.message === 'transcript-read-invalid')
        throw new BadRequestException();
      throw new ServiceUnavailableException('Export service unavailable');
    }
  }
}

// Deliberately not imported by MeetingsModule. Activation requires the
// approved source/purpose/expiry/key bindings and HTTP release review.
@Module({})
export class ProtectedTranscriptExportsModule {
  static registerAsync(
    options: WorkerBindingFactory<ProtectedTranscriptHttpConfig>,
  ): DynamicModule {
    const configToken = Symbol('meetwise.protected-transcript-http.config');
    return {
      module: ProtectedTranscriptExportsModule,
      imports: [AuthModule, ...(options.imports ?? [])],
      controllers: [ProtectedTranscriptExportsController],
      providers: [
        {
          provide: configToken,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
        {
          provide: PROTECTED_TRANSCRIPT_HTTP,
          inject: [configToken],
          useFactory: bind,
        },
      ],
    };
  }
}
