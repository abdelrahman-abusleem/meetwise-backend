import {
  Body,
  Controller,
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
import { MeetingTransfersService } from './meeting-transfers.service';

@Controller('meetings/:meetingId/transfers')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class MeetingTransfersController {
  constructor(private readonly transfers: MeetingTransfersService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  transfer(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('if-match') version: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.transfers.transfer(actor, meetingId, body, version, key);
  }
}
