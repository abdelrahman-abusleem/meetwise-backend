import {
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService, SystemRole } from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

export interface DepartmentSummaryView {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly createdAt: string;
  readonly myRole: string | null;
}

@Injectable()
export class DepartmentsDirectoryService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async list(
    actor: AuthenticatedUser,
  ): Promise<Readonly<{ items: readonly DepartmentSummaryView[] }>> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, [
            SystemRole.OWNER,
            SystemRole.MANAGER,
            SystemRole.MEMBER,
          ]);
          const user = await tx.user.findUniqueOrThrow({
            where: { id: actor.id },
            select: { role: true },
          });
          const isGlobal =
            user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;

          const rows = isGlobal
            ? await tx.$queryRaw<
                {
                  id: string;
                  kind: string;
                  status: string;
                  createdAt: Date;
                  myRole: string | null;
                }[]
              >`
                SELECT d.id, d.kind::text AS kind, d.status::text AS status,
                  d.created_at AS "createdAt", m.role::text AS "myRole"
                FROM departments d
                LEFT JOIN department_memberships m
                  ON m.department_id = d.id
                  AND m.user_id = ${actor.id}::uuid
                  AND m.revoked_at IS NULL
                ORDER BY d.kind ASC, d.id ASC
              `
            : await tx.$queryRaw<
                {
                  id: string;
                  kind: string;
                  status: string;
                  createdAt: Date;
                  myRole: string | null;
                }[]
              >`
                SELECT d.id, d.kind::text AS kind, d.status::text AS status,
                  d.created_at AS "createdAt", m.role::text AS "myRole"
                FROM departments d
                JOIN department_memberships m
                  ON m.department_id = d.id
                  AND m.user_id = ${actor.id}::uuid
                  AND m.revoked_at IS NULL
                ORDER BY d.kind ASC, d.id ASC
              `;

          const [live] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM auth_sessions
            WHERE id = ${actor.familyId}::uuid
              AND user_id = ${actor.id}::uuid
              AND token_version = ${actor.tokenVersion}
              AND revoked_at IS NULL
              AND expires_at > clock_timestamp()
          `;
          if (!live) throw new UnauthorizedException();

          return Object.freeze({
            items: Object.freeze(
              rows.map((r) =>
                Object.freeze({
                  id: r.id,
                  kind: r.kind,
                  status: r.status,
                  createdAt: r.createdAt.toISOString(),
                  myRole: r.myRole,
                }),
              ),
            ),
          });
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      throw new ServiceUnavailableException('Departments service unavailable');
    }
  }
}
