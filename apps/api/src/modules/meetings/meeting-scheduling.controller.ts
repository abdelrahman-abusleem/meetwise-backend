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
import { MeetingSchedulingService } from './meeting-scheduling.service';

@Controller('meetings/:meetingId/schedule')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class MeetingSchedulingController {
  constructor(private readonly scheduling: MeetingSchedulingService) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  apply(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.scheduling.apply(actor, meetingId, body, key);
  }
}
