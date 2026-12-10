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
import {
  MeetingAssignmentsService,
  type AssignmentRole,
} from './meeting-assignments.service';

// MW-044 assignment surface: department ADMIN within the department, delegated
// MEETING_ADMIN for reviewers, OWNER/MANAGER globally. No transcript grant.
@Controller('meetings/:meetingId')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class MeetingAssignmentsController {
  constructor(private readonly assignments: MeetingAssignmentsService) {}

  @Delete('approver-assignments/:userId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revokeApprover(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.assignments.revoke(actor, meetingId, 'APPROVER', userId, key);
  }

  @Delete('reviewer-assignments/:userId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revokeReviewer(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.assignments.revoke(actor, meetingId, 'REVIEWER', userId, key);
  }

  @Post('approver-assignments')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  assignApprover(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
  ) {
    return this.assign(actor, meetingId, 'APPROVER', body);
  }

  @Post('reviewer-assignments')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  assignReviewer(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Body() body: unknown,
  ) {
    return this.assign(actor, meetingId, 'REVIEWER', body);
  }

  private assign(
    actor: AuthenticatedUser,
    meetingId: string,
    role: AssignmentRole,
    body: unknown,
  ) {
    return this.assignments.assign(actor, meetingId, role, body);
  }
}
