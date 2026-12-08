import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { ExecutionsService } from './executions.service';

// Authorized external-action execution facts (contracts/openapi.yaml
// /executions). UNKNOWN is never retried; it is resolved with provider
// evidence or an audited operator resolution.
@Controller('executions')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class ExecutionsController {
  constructor(private readonly executions: ExecutionsService) {}

  @Get(':executionId')
  @Header('Cache-Control', 'no-store')
  status(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('executionId', new ParseUUIDPipe()) executionId: string,
  ) {
    return this.executions.status(actor, executionId);
  }

  @Post(':executionId/retry')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  retry(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('executionId', new ParseUUIDPipe()) executionId: string,
    @Headers('idempotency-key') idempotencyKey: unknown,
    @Headers('if-match') ifMatch: unknown,
  ) {
    return this.executions.retry(actor, executionId, idempotencyKey, ifMatch);
  }

  @Post(':executionId/resolve-unknown')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  resolveUnknown(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('executionId', new ParseUUIDPipe()) executionId: string,
    @Headers('idempotency-key') idempotencyKey: unknown,
    @Body() body: unknown,
  ) {
    return this.executions.resolveUnknown(
      actor,
      executionId,
      idempotencyKey,
      body,
    );
  }
}
