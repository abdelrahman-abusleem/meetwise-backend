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
import { CaptureLifecycleService } from './capture-lifecycle.service';

@Controller('meetings')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class CaptureLifecycleController {
  constructor(private readonly capture: CaptureLifecycleService) {}

  @Get(':meetingId/capture')
  @Header('Cache-Control', 'no-store')
  getStatus(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.capture.getStatus(actor, meetingId);
  }

  @Post(':meetingId/capture-consent')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  recordConsent(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.capture.recordConsent(actor, meetingId, body, idempotencyKey);
  }

  @Post(':meetingId/capture/stop')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  requestStop(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.capture.requestStop(actor, meetingId, body, idempotencyKey);
  }
}
