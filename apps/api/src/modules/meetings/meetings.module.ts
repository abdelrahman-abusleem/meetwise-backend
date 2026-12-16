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
import { MeetingUpdateService } from './meeting-update.service';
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
import { CaptureLifecycleController } from './capture-lifecycle.controller';
import { CaptureLifecycleService } from './capture-lifecycle.service';
import { MeetingTranscriptAccessController } from './meeting-transcript-access.controller';
import { MeetingTranscriptAccessService } from './meeting-transcript-access.service';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [
    MeetingsController,
    CancellationDecisionsController,
    MeetingSchedulingController,
    MeetingAssignmentsController,
    MeetingTranscriptAccessController,
    MeetingTransfersController,
    SpeakerIdentityController,
    CaptureLifecycleController,
  ],
  providers: [
    MeetingCreateService,
    MeetingCreateStore,
    MeetingReadService,
    MeetingListService,
    MeetingUpdateService,
    MeetingSchedulingService,
    MeetingAssignmentsService,
    MeetingTranscriptAccessService,
    MeetingTransfersService,
    CancellationRequestService,
    CancellationRequestStore,
    CancellationDecisionService,
    CancellationDecisionStore,
    SpeakerIdentityService,
    CaptureLifecycleService,
  ],
})
export class MeetingsModule {}
