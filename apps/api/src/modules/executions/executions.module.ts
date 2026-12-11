import { Module } from '@nestjs/common';
import { DatabaseModule } from '@meetwise/infrastructure/database';
import { AuthModule } from '../auth/auth.module';
import { ExecutionsController } from './executions.controller';
import { ExecutionsService } from './executions.service';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [ExecutionsController],
  providers: [ExecutionsService],
})
export class ExecutionsModule {}
