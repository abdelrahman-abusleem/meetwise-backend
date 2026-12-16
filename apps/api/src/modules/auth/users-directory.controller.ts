import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SystemRole } from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from './auth.types';
import { CurrentUser } from './decorators/current-user.decorator';
import { RequireSystemRoles } from './decorators/system-roles.decorator';
import { AccessTokenGuard } from './guards/access-token.guard';
import { AuthOriginGuard } from './guards/auth-origin.guard';
import { SystemRolesGuard } from './guards/system-roles.guard';
import { UsersDirectoryService } from './users-directory.service';

@Controller('users')
@UseGuards(AuthOriginGuard, AccessTokenGuard)
export class UsersDirectoryController {
  constructor(private readonly users: UsersDirectoryService) {}

  @Get()
  @UseGuards(SystemRolesGuard)
  @RequireSystemRoles(SystemRole.OWNER, SystemRole.MANAGER)
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: Record<string, unknown>,
  ) {
    if (Object.keys(query).some((k) => !['limit', 'cursor'].includes(k)))
      throw new BadRequestException();
    return this.users.list(actor, query);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  getById(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.users.getById(actor, id);
  }

  @Patch(':id')
  @UseGuards(SystemRolesGuard)
  @RequireSystemRoles(SystemRole.OWNER, SystemRole.MANAGER)
  @Header('Cache-Control', 'no-store')
  patch(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.users.patch(actor, id, body);
  }
}
