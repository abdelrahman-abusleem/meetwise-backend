import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { DatabaseModule } from '@meetwise/infrastructure/database';
import { AuthModule } from '../auth/auth.module';
import { ExecutionsController } from './executions.controller';
import { ExecutionsService } from './executions.service';

// The queue registration mirrors the worker's dispatch queue. A retry only
// becomes work when a Phase 7 worker with provider bindings is running; until
// then the durable execution row remains the source of truth.
@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    BullModule.registerQueue({ name: 'external-execution' }),
  ],
  controllers: [ExecutionsController],
  providers: [ExecutionsService],
})
export class ExecutionsModule {}
