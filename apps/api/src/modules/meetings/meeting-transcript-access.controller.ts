import {
  Body,
  Controller,
  Delete,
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
import { MeetingTranscriptAccessService } from './meeting-transcript-access.service';

// Explicit MW-025 transcript access surface. Never implied by role assignment.
@Controller('meetings/:meetingId/transcript-access')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class MeetingTranscriptAccessController {
  constructor(
    private readonly transcriptAccess: MeetingTranscriptAccessService,
  ) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  grant(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.transcriptAccess.grant(actor, meetingId, body, key);
  }

  @Delete(':userId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revoke(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.transcriptAccess.revoke(actor, meetingId, userId, key);
  }
}
