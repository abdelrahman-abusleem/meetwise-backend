import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaService } from '@meetwise/infrastructure/database';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request, { type Response } from 'supertest';
import { ApiModule } from '../src/api.module';
import { GlobalExceptionFilter } from '../src/filters/global-exception.filter';
import { PasswordHasherService } from '../src/modules/auth/services/password-hasher.service';
import {
  prepareSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';

describe('Authorized meeting listing (owned PostgreSQL/Redis/HTTP)', () => {
  let app: INestApplication,
    db: PrismaService,
    server: Server,
    hash: string,
    setting: string;
  let owner: { id: string; email: string },
    techMember: { id: string; email: string },
    techAdmin: { id: string; email: string },
    outsider: { id: string; email: string },
    grantee: { id: string; email: string };
  let tech: string, sales: string;
  let createdUsers: string[] = [],
    createdDepartments: string[] = [],
    createdMeetings: string[] = [],
    ids: Record<string, string> = {};
  const password = 'Synthetic-meeting-fixture-password-482!',
    origin = 'http://127.0.0.1:1';

  const login = async (email: string) => {
    const result: Response = await request(server)
      .post('/auth/login')
      .set('Origin', origin)
      .send({ email, password })
      .expect(200);
    const values: unknown = result.headers['set-cookie'];
    if (
      !Array.isArray(values) ||
      !values.every((value) => typeof value === 'string')
    )
      throw Error('Missing synthetic session cookies');
    return values.map((value: string) => value.split(';')[0]);
  };

  interface SeedSpec {
    readonly key: string;
    readonly kind: 'TECH' | 'SALES' | 'GENERAL';
    readonly departmentId: string | null;
    readonly visibility: 'DEPARTMENT' | 'PRIVATE' | 'COMPANY';
    readonly lifecycle?: 'SCHEDULED' | 'DRAFT';
  }

  const seedMeeting = async (spec: SeedSpec): Promise<string> => {
    const id = randomUUID();
    const adminId = owner.id;
    const title = 'Listed meeting ' + spec.key;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle,scheduled_at,time_zone)
        VALUES(${id}::uuid,${spec.kind},${spec.departmentId}::uuid,${spec.visibility},
          ${title},${adminId}::uuid,${adminId}::uuid,
          ${spec.lifecycle ?? 'DRAFT'},
          ${spec.lifecycle === 'SCHEDULED' ? new Date(Date.now() + 3600_000) : null}::timestamptz,
          'UTC')`;
      await tx.$executeRaw`
        INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript)
        VALUES(${id}::uuid,${adminId}::uuid,'MEETING_ADMIN',TRUE)`;
      if (spec.key === 'grantedPrivate') {
        await tx.$executeRaw`
          INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript)
          VALUES(${id}::uuid,${grantee.id}::uuid,'VIEWER',FALSE)`;
      }
    });
    createdMeetings.push(id);
    ids[spec.key] = id;
    return id;
  };

  beforeAll(async () => {
    await prepareSessionDatabase();
    const module = await Test.createTestingModule({
      imports: [ApiModule],
    }).compile();
    app = module.createNestApplication();
    app.useLogger(false);
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        validationError: { target: false, value: false },
      }),
    );
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    db = app.get(PrismaService);
    server = app.getHttpServer() as Server;
    hash = await app.get(PasswordHasherService).hash(password);
  }, SESSION_SETUP_TIMEOUT_MS);

  beforeEach(async () => {
    createdUsers = [];
    createdDepartments = [];
    createdMeetings = [];
    ids = {};
    setting = '';
    const user = async (role: 'OWNER' | 'MEMBER') => {
      const row = await db.user.create({
        data: {
          role,
          email: randomUUID() + '@example.invalid',
          name: 'Synthetic meeting user',
          passwordHash: hash,
        },
      });
      createdUsers.push(row.id);
      return { id: row.id, email: row.email };
    };
    owner = await user('OWNER');
    techMember = await user('MEMBER');
    techAdmin = await user('MEMBER');
    outsider = await user('MEMBER');
    grantee = await user('MEMBER');
    setting = (
      await db.systemSetting.create({
        data: { singletonKey: 'system', setupCompleted: true },
      })
    ).id;
    tech = (
      await db.department.create({ data: { kind: 'TECH', status: 'ACTIVE' } })
    ).id;
    createdDepartments.push(tech);
    sales = (
      await db.department.create({ data: { kind: 'SALES', status: 'ACTIVE' } })
    ).id;
    createdDepartments.push(sales);
    await db.departmentMembership.createMany({
      data: [
        {
          departmentId: tech,
          userId: techMember.id,
          role: 'MEMBER',
          canCreateMeetings: true,
        },
        {
          departmentId: tech,
          userId: techAdmin.id,
          role: 'ADMIN',
          canManageMeetings: true,
        },
      ],
    });
    await seedMeeting({
      key: 'techDepartment',
      kind: 'TECH',
      departmentId: tech,
      visibility: 'DEPARTMENT',
    });
    await seedMeeting({
      key: 'techPrivate',
      kind: 'TECH',
      departmentId: tech,
      visibility: 'PRIVATE',
    });
    await seedMeeting({
      key: 'grantedPrivate',
      kind: 'TECH',
      departmentId: tech,
      visibility: 'PRIVATE',
    });
    await seedMeeting({
      key: 'salesDepartment',
      kind: 'SALES',
      departmentId: sales,
      visibility: 'DEPARTMENT',
    });
    await seedMeeting({
      key: 'companyGeneral',
      kind: 'GENERAL',
      departmentId: null,
      visibility: 'COMPANY',
    });
    await seedMeeting({
      key: 'companyGeneralScheduled',
      kind: 'GENERAL',
      departmentId: null,
      visibility: 'COMPANY',
      lifecycle: 'SCHEDULED',
    });
  });

  afterEach(async () => {
    if (!db) return;
    if (createdMeetings.length) {
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM meeting_access WHERE meeting_id IN (${Prisma.join(createdMeetings.map((id) => Prisma.sql`${id}::uuid`))})`;
        await tx.$executeRaw`DELETE FROM meetings WHERE id IN (${Prisma.join(createdMeetings.map((id) => Prisma.sql`${id}::uuid`))})`;
      });
    }
    const ids = createdUsers;
    await db.membershipEvent.deleteMany({ where: { userId: { in: ids } } });
    await db.departmentMembership.deleteMany({
      where: { userId: { in: ids } },
    });
    await db.authSession.deleteMany({ where: { userId: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.department.deleteMany({
      where: { id: { in: createdDepartments } },
    });
    if (setting) await db.systemSetting.delete({ where: { id: setting } });
  });

  afterAll(async () => {
    await app?.close();
  });

  const list = (cookies: string[], query = '') =>
    request(server)
      .get('/meetings' + (query ? '?' + query : ''))
      .set('Cookie', cookies)
      .expect(200)
      .then((response: Response) => {
        const body: unknown = response.body;
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw Error('Meeting list response shape invalid');
        const page = body as {
          rows: { id: string; kind: string; visibility: string }[];
          nextCursor: string | null;
        };
        if (
          !Array.isArray(page.rows) ||
          !(page.nextCursor === null || typeof page.nextCursor === 'string')
        )
          throw Error('Meeting list page shape invalid');
        return page;
      });

  it('rejects anonymous listing and malformed queries', async () => {
    await request(server).get('/meetings').expect(401);
    const cookies = await login(owner.email);
    await request(server)
      .get('/meetings?limit=0')
      .set('Cookie', cookies)
      .expect(400);
    await request(server)
      .get('/meetings?limit=101')
      .set('Cookie', cookies)
      .expect(400);
    await request(server)
      .get('/meetings?kind=SECRET')
      .set('Cookie', cookies)
      .expect(400);
    await request(server)
      .get('/meetings?lifecycle=ARCHIVED')
      .set('Cookie', cookies)
      .expect(400);
    await request(server)
      .get('/meetings?departmentId=not-a-uuid')
      .set('Cookie', cookies)
      .expect(400);
    await request(server)
      .get('/meetings?cursor=garbage')
      .set('Cookie', cookies)
      .expect(400);
  });

  it('scopes the department listing to active memberships and explicit grants', async () => {
    const memberCookies = await login(techMember.email);
    const memberPage = await list(memberCookies);
    const memberIds = memberPage.rows.map((row) => row.id);
    const expectedForMember = createdMeetings.filter(
      (id) =>
        id !== ids.techPrivate && // PRIVATE without a grant
        id !== ids.grantedPrivate && // grant held by another user
        id !== ids.salesDepartment, // foreign department
    );
    expect(new Set(memberIds)).toEqual(new Set(expectedForMember));

    const outsiderCookies = await login(outsider.email);
    const outsiderPage = await list(outsiderCookies);
    expect(new Set(outsiderPage.rows.map((row) => row.id))).toEqual(
      new Set([ids.companyGeneral, ids.companyGeneralScheduled]),
    );

    const granteeCookies = await login(grantee.email);
    const granteePage = await list(granteeCookies);
    expect(new Set(granteePage.rows.map((row) => row.id))).toEqual(
      new Set([
        ids.grantedPrivate,
        ids.companyGeneral,
        ids.companyGeneralScheduled,
      ]),
    );
  });

  it('shows private department meetings to the department admin', async () => {
    const adminCookies = await login(techAdmin.email);
    const adminPage = await list(adminCookies);
    expect(new Set(adminPage.rows.map((row) => row.id))).toEqual(
      new Set([
        ids.techDepartment,
        ids.techPrivate,
        ids.grantedPrivate,
        ids.companyGeneral,
        ids.companyGeneralScheduled,
      ]),
    );
  });

  it('lists everything for company-wide authority without leaking filters', async () => {
    const ownerCookies = await login(owner.email);
    const ownerPage = await list(ownerCookies);
    expect(new Set(ownerPage.rows.map((row) => row.id))).toEqual(
      new Set(createdMeetings),
    );
    const techOnly = await list(ownerCookies, 'kind=TECH');
    expect(techOnly.rows.every((row) => row.kind === 'TECH')).toBe(true);
    expect(techOnly.rows).toHaveLength(3);
    const scheduledOnly = await list(ownerCookies, 'lifecycle=SCHEDULED');
    expect(scheduledOnly.rows).toHaveLength(1);
    const scheduledRow = scheduledOnly.rows[0];
    if (!scheduledRow) throw Error('Scheduled row missing');
    expect(scheduledRow.id).toBe(ids.companyGeneralScheduled);
    const techScoped = await list(ownerCookies, 'departmentId=' + tech);
    expect(techScoped.rows).toHaveLength(3);
  });

  it('never returns a foreign department page to a member', async () => {
    const memberCookies = await login(techMember.email);
    const foreign = await list(memberCookies, 'departmentId=' + sales);
    expect(foreign.rows).toEqual([]);
    expect(foreign.nextCursor).toBeNull();
  });

  it('paginates with the keyset cursor without duplicates or omissions', async () => {
    const ownerCookies = await login(owner.email);
    const collected = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = cursor
        ? `limit=2&cursor=${encodeURIComponent(cursor)}`
        : 'limit=2';
      const page = await list(ownerCookies, query);
      for (const row of page.rows) {
        expect(collected.has(row.id)).toBe(false);
        collected.add(row.id);
      }
      cursor = page.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor);
    expect(new Set(collected)).toEqual(new Set(createdMeetings));
  });

  it('rejects a revoked session family', async () => {
    const cookies = await login(owner.email);
    await db.authSession.updateMany({
      where: { userId: owner.id },
      data: { revokedAt: new Date() },
    });
    await request(server).get('/meetings').set('Cookie', cookies).expect(401);
  });
});
