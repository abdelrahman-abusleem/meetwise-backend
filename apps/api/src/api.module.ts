import {
  type DynamicModule,
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';

import { ConfigModule } from '@meetwise/infrastructure/config';
import {
  createPrismaSqlRunner,
  DatabaseModule,
  PrismaService,
} from '@meetwise/infrastructure/database';
import { HealthModule } from '@meetwise/infrastructure/health';
import { QueueModule } from '@meetwise/infrastructure/queue';
import { RedisModule } from '@meetwise/infrastructure/redis';

import { ApiController } from './api.controller';
import { ApiService } from './api.service';
import { CalendarModule } from './modules/calendar/calendar.module';
import { HttpLoggingMiddleware } from './middleware/http-logging.middleware';
import { SystemQueueService } from './services/system-queue.service';
import { SystemSettingsModule } from './modules/system-settings/system-settings.module';
import { SetupModule } from './modules/setup/setup.module';
import { AuthModule } from './modules/auth/auth.module';
import { DepartmentMembershipsModule } from './modules/departments/department-memberships.module';
import { MeetingsModule } from './modules/meetings/meetings.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { ExecutionsModule } from './modules/executions/executions.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import {
  ProtectedTranscriptExportsModule,
  type ProtectedTranscriptHttpConfig,
} from './modules/meetings/protected-transcript-exports.module';
import {
  ProtectedAnalysisReviewModule,
  type ProtectedAnalysisReviewConfig,
} from './modules/meetings/protected-analysis-review.module';
import {
  VexaCompletionWebhooksModule,
  type VexaCompletionWebhookConfig,
} from './modules/meetings/vexa-completion-webhooks.module';
import type { WorkerBindingFactory } from '../../../libs/meetings/src/infrastructure/nest/worker-composition.module';
import type { Phase7RuntimeConfig } from '../../../libs/meetings/src/infrastructure/nest/phase7-runtime-config';
import { buildApiPhase7Bindings } from './phase7/api-phase7.composition';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    RedisModule,
    QueueModule,
    HealthModule,
    SystemSettingsModule,
    SetupModule,
    AuthModule,
    DepartmentMembershipsModule,
    MeetingsModule,
    NotificationsModule,
    ExecutionsModule,
    IntegrationsModule,
  ],
  controllers: [ApiController],
  providers: [ApiService, SystemQueueService],
})
export class ApiModule implements NestModule {
  static registerPhase7(
    exports: WorkerBindingFactory<ProtectedTranscriptHttpConfig>,
    review?: WorkerBindingFactory<ProtectedAnalysisReviewConfig>,
    vexa?: WorkerBindingFactory<VexaCompletionWebhookConfig>,
  ): DynamicModule {
    return {
      module: ApiModule,
      imports: [
        ProtectedTranscriptExportsModule.registerAsync(exports),
        ...(review
          ? [ProtectedAnalysisReviewModule.registerAsync(review)]
          : []),
        ...(vexa ? [VexaCompletionWebhooksModule.registerAsync(vexa)] : []),
      ],
    };
  }

  // Production composition. Loading and validation happen before Nest starts;
  // every binding is built from the exact same validated operator snapshot.
  static registerProduction(config: Phase7RuntimeConfig): DynamicModule {
    if (config?.role !== 'api')
      throw new Error('phase7-api-runtime-config-invalid');
    const database = {
      imports: [DatabaseModule],
      inject: [PrismaService],
    };
    const bindingsCache = new WeakMap<
      PrismaService,
      ReturnType<typeof buildApiPhase7Bindings>
    >();
    const getBindings = (prisma: PrismaService) => {
      let cached = bindingsCache.get(prisma);
      if (!cached) {
        cached = buildApiPhase7Bindings(config, createPrismaSqlRunner(prisma));
        bindingsCache.set(prisma, cached);
      }
      return cached;
    };
    return {
      module: ApiModule,
      imports: [
        ...(config.secrets.googleCalendar
          ? [CalendarModule.register(config.secrets.googleCalendar)]
          : []),
        ProtectedTranscriptExportsModule.registerAsync({
          ...database,
          useFactory: (prisma: PrismaService) => getBindings(prisma).exports,
        }),
        ProtectedAnalysisReviewModule.registerAsync({
          ...database,
          useFactory: (prisma: PrismaService) => getBindings(prisma).review,
        }),
        ...(config.secrets.vexa
          ? [
              VexaCompletionWebhooksModule.registerAsync({
                ...database,
                useFactory: (prisma: PrismaService) => {
                  const bindings = getBindings(prisma).vexa;
                  if (!bindings)
                    throw new Error('phase7-vexa-webhook-bindings-missing');
                  return bindings;
                },
              }),
            ]
          : []),
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(HttpLoggingMiddleware)
      .exclude(
        {
          path: 'health/live',
          method: RequestMethod.GET,
        },
        {
          path: 'health/ready',
          method: RequestMethod.GET,
        },
      )
      .forRoutes('{*splat}');
  }
}
