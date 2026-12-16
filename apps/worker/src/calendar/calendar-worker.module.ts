import {
  Logger,
  Module,
  type DynamicModule,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  DatabaseModule,
  PrismaService,
} from '@meetwise/infrastructure/database';
import { CalendarOccurrenceSync } from '../../../../libs/meetings/src/application/calendar/calendar-occurrence-sync';
import {
  GoogleCalendarOAuth,
  GoogleCalendarGrantRevoked,
  GoogleCalendarSecretCipher,
  type GoogleCalendarConfig,
} from '../../../../libs/meetings/src/infrastructure/calendar/google-calendar-oauth';
import { GoogleCalendarOccurrenceReader } from '../../../../libs/meetings/src/infrastructure/calendar/google-calendar-occurrence-reader';
import { PostgresCalendarSyncRepository } from '../../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';

const POLL_INTERVAL_MS = 15_000;
const MAX_CONNECTIONS_PER_TURN = 5;

class CalendarPolling implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CalendarPolling.name);
  private readonly repository: PostgresCalendarSyncRepository;
  private readonly sync: CalendarOccurrenceSync;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly db: PrismaService,
    config: GoogleCalendarConfig,
  ) {
    const oauth = new GoogleCalendarOAuth(config);
    this.repository = new PostgresCalendarSyncRepository(
      db,
      new GoogleCalendarSecretCipher(config.keyring),
    );
    const reader = new GoogleCalendarOccurrenceReader(async (snapshot) =>
      oauth.accessToken(await this.repository.refreshToken(snapshot)),
    );
    this.sync = new CalendarOccurrenceSync(this.repository, reader);
  }

  onModuleInit(): void {
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.turn()
        .catch(() => {
          this.logger.warn('Calendar synchronization attempt failed');
        })
        .finally(() => {
          this.running = undefined;
          this.schedule(POLL_INTERVAL_MS);
        });
    }, delay);
    this.timer.unref();
  }

  private async turn(): Promise<void> {
    for (let processed = 0; processed < MAX_CONNECTIONS_PER_TURN; processed++) {
      if (this.stopped) return;
      const [claim] = await this.db.$queryRaw<
        { id: string; version: number }[]
      >`
        WITH due AS (
          SELECT c.id
          FROM calendar_connections c JOIN users u ON u.id=c.owner_id
          WHERE u.is_active AND NOT u.must_change_password
            AND c.next_sync_at<=now()
            AND (c.sync_leased_until IS NULL OR c.sync_leased_until<=now())
            AND c.refresh_token_ciphertext IS NOT NULL
          ORDER BY c.next_sync_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED
        )
        UPDATE calendar_connections c
        SET next_sync_at=now()+interval '10 minutes',
          sync_leased_until=now()+interval '5 minutes',
          version=c.version+1
        FROM due WHERE c.id=due.id RETURNING c.id,c.version
      `;
      if (!claim) return;
      try {
        await this.sync.sync(claim.id, claim.version);
      } catch (error) {
        if (error instanceof GoogleCalendarGrantRevoked) {
          await this.repository.revokeIfCurrent(claim.id, claim.version);
        } else {
          this.logger.warn('Calendar synchronization attempt failed');
        }
      }
    }
  }
}

@Module({})
export class CalendarWorkerModule {
  static register(config: GoogleCalendarConfig): DynamicModule {
    return {
      module: CalendarWorkerModule,
      imports: [DatabaseModule],
      providers: [
        {
          provide: CalendarPolling,
          inject: [PrismaService],
          useFactory: (db: PrismaService) => new CalendarPolling(db, config),
        },
      ],
    };
  }
}
