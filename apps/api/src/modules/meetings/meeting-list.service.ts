import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

export interface MeetingListRow {
  readonly id: string;
  readonly kind: 'TECH' | 'SALES' | 'GENERAL';
  readonly departmentId: string | null;
  readonly visibility: 'DEPARTMENT' | 'PRIVATE' | 'COMPANY';
  readonly title: string;
  readonly lifecycle:
    'DRAFT' | 'SCHEDULED' | 'IN_PROGRESS' | 'ENDED' | 'CANCELLED';
  readonly scheduledAt: string | null;
  readonly createdAt: string;
}

export interface MeetingListPage {
  readonly rows: readonly MeetingListRow[];
  readonly nextCursor: string | null;
}

interface RawRow {
  id: string;
  kind: string;
  departmentId: string | null;
  visibility: string;
  title: string;
  lifecycle: string;
  scheduledAt: Date | null;
  createdAt: Date;
}

const KINDS = ['TECH', 'SALES', 'GENERAL'];
const LIFECYCLES = ['DRAFT', 'SCHEDULED', 'IN_PROGRESS', 'ENDED', 'CANCELLED'];
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CURSOR = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z)\|([a-f0-9-]{36})$/;
const MAX_LIMIT = 100;

@Injectable()
export class MeetingListService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  // Listing is metadata-only. Pagination happens inside the scoped predicate:
  // rows the actor can never view are excluded in SQL, never filtered after a
  // leaky fetch (permission matrix §5).
  async list(
    actor: AuthenticatedUser,
    query: {
      limit?: string | undefined;
      cursor?: string | undefined;
      kind?: string | undefined;
      departmentId?: string | undefined;
      lifecycle?: string | undefined;
    },
  ): Promise<MeetingListPage> {
    const limit = this.limit(query.limit);
    const cursor = this.cursor(query.cursor);
    // `undefined` cursor means first page; `null` means unparsable.
    if (limit === null || cursor === null) {
      throw new BadRequestException('Invalid meeting list query');
    }
    if (
      query.kind !== undefined &&
      query.kind !== '' &&
      !KINDS.includes(query.kind)
    ) {
      throw new BadRequestException('Invalid meeting list query');
    }
    if (
      query.lifecycle !== undefined &&
      query.lifecycle !== '' &&
      !LIFECYCLES.includes(query.lifecycle)
    ) {
      throw new BadRequestException('Invalid meeting list query');
    }
    if (
      query.departmentId !== undefined &&
      query.departmentId !== '' &&
      !UUID.test(query.departmentId)
    ) {
      throw new BadRequestException('Invalid meeting list query');
    }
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
            select: { role: true, isActive: true },
          });
          const companyWide =
            user.role === SystemRole.OWNER || user.role === SystemRole.MANAGER;

          // Conditions compose into a single WHERE so that a company-wide
          // actor (no scope) never leaves a dangling clause behind.
          const conditions: Prisma.Sql[] = [];
          if (!companyWide) {
            conditions.push(
              Prisma.sql`(
                visibility='COMPANY'
                OR EXISTS (
                  SELECT 1 FROM meeting_access a
                  WHERE a.meeting_id = meetings.id AND a.user_id = ${actor.id}::uuid
                )
                OR (
                  meetings.department_id IS NOT NULL AND visibility='DEPARTMENT'
                  AND EXISTS (
                    SELECT 1 FROM department_memberships dm
                    WHERE dm.department_id = meetings.department_id
                      AND dm.user_id = ${actor.id}::uuid
                      AND dm.role IN ('MEMBER','ADMIN')
                      AND dm.revoked_at IS NULL
                  )
                )
                OR (
                  meetings.department_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM department_memberships da
                    WHERE da.department_id = meetings.department_id
                      AND da.user_id = ${actor.id}::uuid
                      AND da.role = 'ADMIN'
                      AND da.revoked_at IS NULL
                  )
                )
              )`,
            );
          }
          if (query.kind !== undefined && query.kind !== '') {
            conditions.push(Prisma.sql`kind = ${query.kind}`);
          }
          if (query.lifecycle !== undefined && query.lifecycle !== '') {
            conditions.push(Prisma.sql`lifecycle = ${query.lifecycle}`);
          }
          if (query.departmentId !== undefined && query.departmentId !== '') {
            conditions.push(
              Prisma.sql`department_id = ${query.departmentId}::uuid`,
            );
          }
          if (cursor) {
            conditions.push(
              Prisma.sql`(created_at, id) < (${new Date(
                cursor.createdAt,
              )}::timestamptz, ${cursor.id}::uuid)`,
            );
          }
          const whereClause =
            conditions.length > 0
              ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
              : Prisma.empty;
          const rows = await tx.$queryRaw<RawRow[]>`
            SELECT id,kind,department_id AS "departmentId",visibility,title,lifecycle,
              scheduled_at AS "scheduledAt",created_at AS "createdAt"
            FROM meetings
            ${whereClause}
            ORDER BY created_at DESC, id DESC
            LIMIT ${limit + 1}
          `;
          const page = rows.slice(0, limit);
          const last = page.length > 0 ? page[page.length - 1] : undefined;
          const next =
            rows.length > limit && last
              ? encodeCursor(last.createdAt, last.id)
              : null;
          return {
            rows: page.map((row) => this.row(row)),
            nextCursor: next,
          };
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        [
          'P1001',
          'P1002',
          'P1008',
          'P1017',
          'P2024',
          'P2028',
          'P2034',
        ].includes(error.code)
      )
        throw new ServiceUnavailableException('Meeting service is unavailable');
      throw error;
    }
  }

  private row(row: RawRow): MeetingListRow {
    if (
      typeof row.id !== 'string' ||
      !UUID.test(row.id) ||
      !KINDS.includes(row.kind) ||
      !['DEPARTMENT', 'PRIVATE', 'COMPANY'].includes(row.visibility) ||
      !LIFECYCLES.includes(row.lifecycle) ||
      typeof row.title !== 'string' ||
      !(row.createdAt instanceof Date) ||
      (row.scheduledAt !== null && !(row.scheduledAt instanceof Date))
    )
      throw new Error('meeting-list-row-mapping-corrupt');
    return {
      id: row.id,
      kind: row.kind as MeetingListRow['kind'],
      departmentId: row.departmentId,
      visibility: row.visibility as MeetingListRow['visibility'],
      title: row.title,
      lifecycle: row.lifecycle as MeetingListRow['lifecycle'],
      scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private limit(value: string | undefined): number | null {
    if (value === undefined || value === '') return 25;
    if (!/^[1-9][0-9]{0,2}$/.test(value)) return null;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > MAX_LIMIT) return null;
    return parsed;
  }

  private cursor(
    value: string | undefined,
  ): { createdAt: string; id: string } | null | undefined {
    if (value === undefined) return undefined;
    if (value === '') return null;
    let decoded: string;
    try {
      decoded = Buffer.from(value, 'base64url').toString('utf8');
    } catch {
      return null;
    }
    const match = CURSOR.exec(decoded);
    if (!match || !UUID.test(match[2]) || Number.isNaN(Date.parse(match[1])))
      return null;
    return { createdAt: match[1], id: match[2] };
  }
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString(
    'base64url',
  );
}
