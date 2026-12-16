import { Module } from '@nestjs/common';
import { DatabaseModule } from '@meetwise/infrastructure/database';
import { AuthModule } from '../auth/auth.module';
import { MeetingsController } from './meetings.controller';
import { MeetingSchedulingController } from './meeting-scheduling.controller';
import { MeetingSchedulingService } from './meeting-scheduling.service';
import { MeetingCreateService } from './meeting-create.service';
import { MeetingCreateStore } from './meeting-create.store';
import { MeetingReadService } from './meeting-read.service';
import { MeetingListService } from './meeting-list.service';
import { MeetingAssignmentsController } from './meeting-assignments.controller';
import { MeetingAssignmentsService } from './meeting-assignments.service';
import { MeetingTransfersController } from './meeting-transfers.controller';
import { MeetingTransfersService } from './meeting-transfers.service';
import { CancellationRequestService } from './cancellation-request.service';
import { CancellationRequestStore } from './cancellation-request.store';
import { CancellationDecisionsController } from './cancellation-decisions.controller';
import { CancellationDecisionService } from './cancellation-decision.service';
import { CancellationDecisionStore } from './cancellation-decision.store';
import { SpeakerIdentityController } from './speaker-identity.controller';
import { SpeakerIdentityService } from './speaker-identity.service';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [
    MeetingsController,
    CancellationDecisionsController,
    MeetingSchedulingController,
    MeetingAssignmentsController,
    MeetingTransfersController,
    SpeakerIdentityController,
  ],
  providers: [
    MeetingCreateService,
    MeetingCreateStore,
    MeetingReadService,
    MeetingListService,
    MeetingSchedulingService,
    MeetingAssignmentsService,
    MeetingTransfersService,
    CancellationRequestService,
    CancellationRequestStore,
    CancellationDecisionService,
    CancellationDecisionStore,
    SpeakerIdentityService,
  ],
})
export class MeetingsModule {}
