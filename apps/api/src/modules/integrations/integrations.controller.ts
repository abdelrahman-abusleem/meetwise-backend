import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SystemRole } from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequireSystemRoles } from '../auth/decorators/system-roles.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { SystemRolesGuard } from '../auth/guards/system-roles.guard';
import { IntegrationsService } from './integrations.service';

@Controller('integrations/connections')
@UseGuards(AccessTokenGuard, SystemRolesGuard, AuthOriginGuard)
@RequireSystemRoles(SystemRole.OWNER, SystemRole.MANAGER)
export class IntegrationsController {
  constructor(private readonly integrations: IntegrationsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: Record<string, unknown>,
  ) {
    if (Object.keys(query).some((k) => !['limit', 'cursor'].includes(k)))
      throw new BadRequestException();
    return this.integrations.list(actor, query);
  }

  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  create(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.integrations.create(actor, body, key);
  }

  @Post(':connectionId/test')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  testConnection(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('connectionId', new ParseUUIDPipe()) connectionId: string,
  ) {
    return this.integrations.testConnection(actor, connectionId);
  }
}
