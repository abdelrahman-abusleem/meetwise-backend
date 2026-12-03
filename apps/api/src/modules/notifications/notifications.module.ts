import {
  BadRequestException,
  Controller,
  Get,
  Header,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  DatabaseModule,
  SystemRole,
} from '@meetwise/infrastructure/database';
import { AuthModule } from '../auth/auth.module';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const ROLES = [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER];
const ID = /^(?:[a-zA-Z0-9_-]{1,128}|fnv1a64:[a-f0-9]{16})$/;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

function pageQuery(input: Record<string, unknown>) {
  if (
    Object.keys(input).some(
      (key) => !['cursor', 'unread', 'limit'].includes(key),
    )
  )
    throw new BadRequestException('Invalid notification query');
  const { cursor, unread, limit } = input;
  if (
    (unread !== undefined && unread !== 'true' && unread !== 'false') ||
    (limit !== undefined &&
      (typeof limit !== 'string' ||
        !/^[1-9][0-9]{0,2}$/.test(limit) ||
        Number(limit) > MAX_LIMIT))
  )
    throw new BadRequestException('Invalid notification query');
  let after: string | undefined;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !/^[a-zA-Z0-9_-]{1,172}$/.test(cursor))
      throw new BadRequestException('Invalid cursor');
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    if (
      !ID.test(decoded) ||
      Buffer.from(decoded).toString('base64url') !== cursor
    )
      throw new BadRequestException('Invalid cursor');
    after = decoded;
  }
  return {
    after,
    unreadOnly: unread === 'true',
    limit: limit === undefined ? DEFAULT_LIMIT : Number(limit),
  };
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async list(actor: AuthenticatedUser, input: Record<string, unknown>) {
    const { after, unreadOnly, limit } = pageQuery(input);
    return this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const where: Prisma.NotificationWhereInput = {
        recipientUserId: actor.id,
        ...(unreadOnly ? { seenAt: null } : {}),
      };
      if (after !== undefined) {
        const anchor = await tx.notification.findFirst({
          where: { id: after, recipientUserId: actor.id },
          select: { id: true, createdAt: true },
        });
        if (!anchor) throw new BadRequestException('Invalid cursor');
        where.OR = [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ];
      }
      const rows = await tx.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: { id: true, kind: true, seenAt: true },
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      await this.assertLive(tx, actor);
      return {
        items: page.map((row) => ({
          id: row.id,
          kind: row.kind,
          read: row.seenAt !== null,
        })),
        nextCursor:
          rows.length > limit && last
            ? Buffer.from(last.id).toString('base64url')
            : null,
      };
    });
  }

  async markRead(actor: AuthenticatedUser, id: string): Promise<void> {
    if (!ID.test(id)) throw new NotFoundException();
    await this.db.$transaction(async (tx) => {
      await this.authority.assertActiveSystemActor(tx, actor, ROLES);
      const updated = await tx.$executeRaw`
        UPDATE notifications SET state='READ',seen_at=clock_timestamp()
        WHERE id=${id} AND recipient_user_id=${actor.id}::uuid
          AND seen_at IS NULL`;
      if (updated === 0) {
        const existing = await tx.notification.findFirst({
          where: { id, recipientUserId: actor.id, state: 'READ' },
          select: { id: true },
        });
        if (!existing) throw new NotFoundException();
      }
      await this.assertLive(tx, actor);
    });
  }

  private async assertLive(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
  ) {
    const session = await tx.authSession.findUnique({
      where: { id: actor.familyId },
      select: { expiresAt: true },
    });
    if (!session || session.expiresAt.getTime() <= Date.now())
      throw new UnauthorizedException('Invalid session');
  }
}

@Controller('notifications')
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: Record<string, unknown>,
  ) {
    return this.service.list(actor, query);
  }

  @Post(':notificationId/read')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  markRead(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('notificationId') id: string,
  ) {
    return this.service.markRead(actor, id);
  }
}

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [NotificationsController],
  providers: [NotificationsService],
})
export class NotificationsModule {}
