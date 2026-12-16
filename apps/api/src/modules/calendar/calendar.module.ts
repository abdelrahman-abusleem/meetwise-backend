import { Module, type DynamicModule } from '@nestjs/common';
import {
  DatabaseModule,
  PrismaService,
} from '@meetwise/infrastructure/database';
import { AuthModule } from '../auth/auth.module';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';
import type { GoogleCalendarConfig } from '../../../../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth';
import { CalendarController } from './calendar.controller';
import { CalendarHttpService } from './calendar-http.service';

@Module({})
export class CalendarModule {
  static register(config: GoogleCalendarConfig): DynamicModule {
    return {
      module: CalendarModule,
      imports: [AuthModule, DatabaseModule],
      controllers: [CalendarController],
      providers: [
        {
          provide: CalendarHttpService,
          inject: [PrismaService, ActorAuthorityService],
          useFactory: (db: PrismaService, authority: ActorAuthorityService) =>
            new CalendarHttpService(db, authority, config),
        },
      ],
    };
  }
}
