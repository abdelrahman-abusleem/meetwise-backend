import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService, SystemRole } from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from './auth.types';
import { ActorAuthorityService } from './services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PATCH_FIELDS = new Set(['name', 'isActive', 'role']);
const ROLES = new Set<string>([
  SystemRole.OWNER,
  SystemRole.MANAGER,
  SystemRole.MEMBER,
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface UserDirectoryView {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: string;
  readonly isActive: boolean;
  readonly mustChangePassword: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UserDirectoryPage {
  readonly items: readonly UserDirectoryView[];
  readonly nextCursor: string | null;
}

/**
 * Operational user directory and safe administrative mutation service.
 *
 * - GET /users: OWNER / MANAGER only, cursor-paginated allowlisted metadata.
 * - GET /users/:id: self OR OWNER / MANAGER (anti-enumeration 404 otherwise).
 * - PATCH /users/:id:
 *   - OWNER may update name, isActive, and role across users with an atomic
 *     last-active-OWNER lock guard preventing demoting/deactivating the last OWNER.
 *   - MANAGER may only update MEMBER users (never OWNER/MANAGER and never
 *     escalate role above MEMBER).
 *   - Deactivating a user or changing their role atomically increments
 *     token_version and revokes all active auth_sessions.
 */
@Injectable()
export class UsersDirectoryService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async list(
    actor: AuthenticatedUser,
    query: Readonly<{ limit?: unknown; cursor?: unknown }> = {},
  ): Promise<UserDirectoryPage> {
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (
      (query.limit !== undefined &&
        (typeof query.limit !== 'string' ||
          !/^[1-9][0-9]{0,2}$/.test(query.limit))) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new BadRequestException();

    let after: { createdAt: string; id: string } | null = null;
    if (query.cursor !== undefined) {
      if (
        typeof query.cursor !== 'string' ||
        query.cursor.length > 256 ||
        !/^[a-zA-Z0-9_-]+$/.test(query.cursor)
      )
        throw new BadRequestException();
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.from(query.cursor, 'base64url').toString('utf8'),
        );
      } catch {
        throw new BadRequestException();
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new BadRequestException();
      const obj = parsed as Record<string, unknown>;
      if (
        Object.keys(obj).sort().join(',') !== 'createdAt,id' ||
        typeof obj.id !== 'string' ||
        !UUID.test(obj.id) ||
        typeof obj.createdAt !== 'string'
      )
        throw new BadRequestException();
      const dt = new Date(obj.createdAt);
      if (Number.isNaN(dt.getTime()) || dt.toISOString() !== obj.createdAt)
        throw new BadRequestException();
      after = { createdAt: obj.createdAt, id: obj.id };
    }

    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, [
            SystemRole.OWNER,
            SystemRole.MANAGER,
          ]);
          const rows = after
            ? await tx.$queryRaw<
                {
                  id: string;
                  email: string;
                  name: string;
                  role: string;
                  isActive: boolean;
                  mustChangePassword: boolean;
                  createdAt: Date;
                  updatedAt: Date;
                }[]
              >`
                SELECT id, email, name, role::text AS role,
                  is_active AS "isActive",
                  must_change_password AS "mustChangePassword",
                  created_at AS "createdAt", updated_at AS "updatedAt"
                FROM users
                WHERE created_at < ${new Date(after.createdAt)}
                  OR (created_at = ${new Date(after.createdAt)} AND id < ${after.id}::uuid)
                ORDER BY created_at DESC, id DESC
                LIMIT ${limit + 1}
              `
            : await tx.$queryRaw<
                {
                  id: string;
                  email: string;
                  name: string;
                  role: string;
                  isActive: boolean;
                  mustChangePassword: boolean;
                  createdAt: Date;
                  updatedAt: Date;
                }[]
              >`
                SELECT id, email, name, role::text AS role,
                  is_active AS "isActive",
                  must_change_password AS "mustChangePassword",
                  created_at AS "createdAt", updated_at AS "updatedAt"
                FROM users
                ORDER BY created_at DESC, id DESC
                LIMIT ${limit + 1}
              `;

          await this.assertSessionLive(tx, actor);

          const hasMore = rows.length > limit;
          const items = rows.slice(0, limit).map((r) => this.toView(r));
          const last = items.at(-1);
          const nextCursor =
            hasMore && last
              ? Buffer.from(
                  JSON.stringify({ createdAt: last.createdAt, id: last.id }),
                  'utf8',
                ).toString('base64url')
              : null;

          return Object.freeze({ items: Object.freeze(items), nextCursor });
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      )
        throw error;
      throw new ServiceUnavailableException('Users directory unavailable');
    }
  }

  async getById(
    actor: AuthenticatedUser,
    targetId: string,
  ): Promise<UserDirectoryView> {
    if (!UUID.test(targetId)) throw new BadRequestException();
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(
            tx,
            actor,
            [SystemRole.OWNER, SystemRole.MANAGER, SystemRole.MEMBER],
            targetId,
          );
          const me = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true },
          });
          const isAdmin =
            me.role === SystemRole.OWNER || me.role === SystemRole.MANAGER;
          if (!isAdmin && targetId !== actor.id) throw new NotFoundException();

          const [target] = await tx.$queryRaw<
            {
              id: string;
              email: string;
              name: string;
              role: string;
              isActive: boolean;
              mustChangePassword: boolean;
              createdAt: Date;
              updatedAt: Date;
            }[]
          >`
            SELECT id, email, name, role::text AS role,
              is_active AS "isActive",
              must_change_password AS "mustChangePassword",
              created_at AS "createdAt", updated_at AS "updatedAt"
            FROM users WHERE id = ${targetId}::uuid
          `;
          if (!target) throw new NotFoundException();
          await this.assertSessionLive(tx, actor);
          return this.toView(target);
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof NotFoundException ||
        error instanceof UnauthorizedException
      )
        throw error;
      throw new ServiceUnavailableException('Users directory unavailable');
    }
  }

  async patch(
    actor: AuthenticatedUser,
    targetId: string,
    body: unknown,
  ): Promise<UserDirectoryView> {
    if (!UUID.test(targetId)) throw new BadRequestException();
    const parsed = this.parsePatchBody(body);

    try {
      const needsAuthMutation =
        parsed.isActive === false || parsed.role !== undefined;

      return await this.db.$transaction(
        async (tx) => {
          if (needsAuthMutation) {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(70421001)`;
          }
          // P1-4: Canonical lock order: auth_sessions (ORDER BY id ASC) BEFORE users!
          // Pre-lock target's active sessions before assertActiveSystemActor locks users,
          // avoiding any users -> auth_sessions AB-BA deadlock with concurrent target requests.
          const lockedTargetSessionIds: string[] = needsAuthMutation
            ? (
                await tx.$queryRaw<{ id: string; userId: string }[]>`
                  SELECT id, user_id AS "userId"
                  FROM auth_sessions
                  WHERE (id = ${actor.familyId}::uuid AND user_id = ${actor.id}::uuid)
                     OR (user_id = ${targetId}::uuid AND revoked_at IS NULL)
                  ORDER BY id ASC
                  FOR UPDATE
                `
              )
                .filter((row) => row.userId === targetId)
                .map((row) => row.id)
            : [];
          await this.authority.assertActiveSystemActor(
            tx,
            actor,
            [SystemRole.OWNER, SystemRole.MANAGER],
            targetId,
          );
          const me = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true },
          });
          const [target] = await tx.$queryRaw<
            {
              id: string;
              email: string;
              name: string;
              role: string;
              isActive: boolean;
              mustChangePassword: boolean;
              createdAt: Date;
              updatedAt: Date;
            }[]
          >`
            SELECT id, email, name, role::text AS role,
              is_active AS "isActive",
              must_change_password AS "mustChangePassword",
              created_at AS "createdAt", updated_at AS "updatedAt"
            FROM users WHERE id = ${targetId}::uuid
          `;
          if (!target) throw new NotFoundException();

          if (me.role === SystemRole.MANAGER) {
            if (target.role !== SystemRole.MEMBER) {
              throw new ForbiddenException(
                'MANAGER may only manage MEMBER accounts',
              );
            }
            if (
              parsed.role !== undefined &&
              parsed.role !== SystemRole.MEMBER
            ) {
              throw new ForbiddenException(
                'MANAGER cannot escalate user roles',
              );
            }
          }

          const nextName = parsed.name ?? target.name;
          const nextActive = parsed.isActive ?? target.isActive;
          const nextRole = parsed.role ?? target.role;

          // Atomic last-OWNER guard (P1-4 / P2-2): serialized by pg_advisory_xact_lock(70421001),
          // so no extra FOR NO KEY UPDATE on other OWNER users rows is needed (zero AB-BA deadlock).
          if (
            target.role === SystemRole.OWNER &&
            target.isActive === true &&
            (!nextActive || nextRole !== SystemRole.OWNER)
          ) {
            const [ownerCount] = await tx.$queryRaw<{ count: number }[]>`
              SELECT COUNT(*)::integer AS count FROM users
              WHERE role = 'OWNER' AND is_active = true
            `;
            if ((ownerCount?.count ?? 0) <= 1) {
              throw new ConflictException(
                'Cannot deactivate or demote the last active OWNER',
              );
            }
          }

          const revokeSessions =
            (target.isActive && !nextActive) || target.role !== nextRole;

          const [updated] = await tx.$queryRaw<
            {
              id: string;
              email: string;
              name: string;
              role: string;
              isActive: boolean;
              mustChangePassword: boolean;
              createdAt: Date;
              updatedAt: Date;
            }[]
          >`
            UPDATE users
            SET name = ${nextName},
              is_active = ${nextActive},
              role = ${nextRole}::"SystemRole",
              token_version = CASE WHEN ${revokeSessions} THEN token_version + 1 ELSE token_version END,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = ${targetId}::uuid
            RETURNING id, email, name, role::text AS role,
              is_active AS "isActive",
              must_change_password AS "mustChangePassword",
              created_at AS "createdAt", updated_at AS "updatedAt"
          `;
          if (!updated) throw new NotFoundException();

          if (revokeSessions && lockedTargetSessionIds.length > 0) {
            await tx.$executeRaw`
              UPDATE auth_sessions
              SET revoked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
              WHERE id = ANY(${lockedTargetSessionIds}::uuid[])
                AND revoked_at IS NULL
            `;
          }

          if (!revokeSessions || targetId !== actor.id) {
            await this.assertSessionLive(tx, actor);
          }

          return this.toView(updated);
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof ForbiddenException ||
        error instanceof NotFoundException ||
        error instanceof UnauthorizedException
      )
        throw error;
      throw new ServiceUnavailableException('Users directory unavailable');
    }
  }

  private parsePatchBody(
    body: unknown,
  ): Readonly<{ name?: string; isActive?: boolean; role?: string }> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException();
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0 || keys.some((k) => !PATCH_FIELDS.has(k)))
      throw new BadRequestException();

    let name: string | undefined;
    if (record.name !== undefined) {
      if (typeof record.name !== 'string' || hasControlChar(record.name))
        throw new BadRequestException();
      const trimmed = record.name.trim();
      if (!trimmed || trimmed.length > 120) throw new BadRequestException();
      name = trimmed;
    }

    let isActive: boolean | undefined;
    if (record.isActive !== undefined) {
      if (typeof record.isActive !== 'boolean') throw new BadRequestException();
      isActive = record.isActive;
    }

    let role: string | undefined;
    if (record.role !== undefined) {
      if (typeof record.role !== 'string' || !ROLES.has(record.role))
        throw new BadRequestException();
      role = record.role;
    }

    return { name, isActive, role };
  }

  private async assertSessionLive(
    tx: { $queryRaw: PrismaService['$queryRaw'] },
    actor: AuthenticatedUser,
  ): Promise<void> {
    const [live] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM auth_sessions
      WHERE id = ${actor.familyId}::uuid
        AND user_id = ${actor.id}::uuid
        AND token_version = ${actor.tokenVersion}
        AND revoked_at IS NULL
        AND expires_at > clock_timestamp()
    `;
    if (!live) throw new UnauthorizedException();
  }

  private toView(row: {
    id: string;
    email: string;
    name: string;
    role: string;
    isActive: boolean;
    mustChangePassword: boolean;
    createdAt: Date;
    updatedAt: Date;
  }): UserDirectoryView {
    return Object.freeze({
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      isActive: row.isActive,
      mustChangePassword: row.mustChangePassword,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }
}
