import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { DepartmentsDirectoryService } from './departments-directory.service';

@Controller('departments')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class DepartmentsDirectoryController {
  constructor(private readonly directory: DepartmentsDirectoryService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() actor: AuthenticatedUser) {
    return this.directory.list(actor);
  }
}
