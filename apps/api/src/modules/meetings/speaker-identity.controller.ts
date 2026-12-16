import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { SpeakerIdentityService } from './speaker-identity.service';

@Controller('meetings')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class SpeakerIdentityController {
  constructor(private readonly speakers: SpeakerIdentityService) {}

  @Get(':meetingId/participants')
  @Header('Cache-Control', 'no-store')
  listParticipants(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.speakers.listParticipants(actor, meetingId, limit, cursor);
  }

  @Post(':meetingId/participants')
  @Header('Cache-Control', 'no-store')
  @HttpCode(201)
  addParticipant(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.speakers.addParticipant(actor, meetingId, body, idempotencyKey);
  }

  @Get(':meetingId/speakers')
  @Header('Cache-Control', 'no-store')
  listSpeakers(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.speakers.listSpeakers(actor, meetingId, limit, cursor);
  }

  @Patch(':meetingId/speakers/:mappingId')
  @Header('Cache-Control', 'no-store')
  correctSpeaker(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('mappingId', new ParseUUIDPipe()) mappingId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.speakers.correctSpeaker(
      actor,
      meetingId,
      mappingId,
      body,
      idempotencyKey,
      ifMatch,
    );
  }
}
