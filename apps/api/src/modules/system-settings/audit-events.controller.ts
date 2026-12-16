import {
  BadRequestException,
  Controller,
  Get,
  Header,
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
import { AuditEventsService } from './audit-events.service';

@Controller('audit-events')
@UseGuards(AccessTokenGuard, SystemRolesGuard, AuthOriginGuard)
@RequireSystemRoles(SystemRole.OWNER, SystemRole.MANAGER)
export class AuditEventsController {
  constructor(private readonly audits: AuditEventsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: Record<string, unknown>,
  ) {
    if (
      Object.keys(query).some(
        (k) => !['limit', 'cursor', 'meetingId'].includes(k),
      )
    )
      throw new BadRequestException();
    return this.audits.list(actor, query);
  }
}
