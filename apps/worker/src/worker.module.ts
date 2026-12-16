import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';

import { ConfigModule } from '@meetwise/infrastructure/config';
import {
  DatabaseModule,
  PrismaService,
} from '@meetwise/infrastructure/database';
import { MailModule } from '@meetwise/infrastructure/mail';
import { QueueModule } from '@meetwise/infrastructure/queue';
import { RedisModule } from '@meetwise/infrastructure/redis';
import { SecurityModule } from '@meetwise/security';

import { CalendarWorkerModule } from './calendar/calendar-worker.module';
import { AuthProcessor } from './processors/auth.processor';
import { SystemProcessor } from './processors/system.processor';
import {
  Phase7RuntimeModule,
  type Phase7RuntimeBindings,
} from './phase7-runtime.module';
import { TranscriptWorkerModule } from './transcript-worker.module';
import { TranscriptFileKeys } from '../../../libs/meetings/src/infrastructure/transcript-file-keys';
import { TranscriptEnvelope } from '../../../libs/meetings/src/infrastructure/transcript-envelope';
import type { Phase7RuntimeConfig } from '../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import { buildWorkerPhase7Factories } from './phase7/worker-phase7.composition';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    RedisModule,
    QueueModule,
    MailModule,
    SecurityModule,
  ],
  controllers: [],
  providers: [SystemProcessor, AuthProcessor],
})
export class WorkerModule {
  static registerPhase7(bindings: Phase7RuntimeBindings): DynamicModule {
    return {
      module: WorkerModule,
      imports: [Phase7RuntimeModule.register(bindings)],
    };
  }

  // Production composition. Loading and validation happen before Nest starts;
  // live capture stays unbound until the owner decision MW-032 is resolved.
  static registerProduction(config: Phase7RuntimeConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        Phase7RuntimeModule.register(buildWorkerPhase7Factories(config)),
        ...(config.secrets.googleCalendar
          ? [CalendarWorkerModule.register(config.secrets.googleCalendar)]
          : []),
      ],
    };
  }

  static registerTranscriptKeyring(
    file: string,
    intervalMs: number,
  ): DynamicModule {
    if (
      !file ||
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1 ||
      intervalMs > 2147483647
    )
      throw new Error('Transcript worker configuration invalid');
    return {
      module: WorkerModule,
      imports: [
        TranscriptWorkerModule.registerAsync({
          imports: [DatabaseModule],
          inject: [PrismaService],
          useFactory: (database: PrismaService) => {
            const keys = new TranscriptFileKeys(() => file);
            // Validate the explicit keyring at startup, not after dequeue.
            keys.activeVersion();
            return {
              database,
              encryption: new TranscriptEnvelope(keys),
              intervalMs,
            };
          },
        }),
      ],
    };
  }
}
