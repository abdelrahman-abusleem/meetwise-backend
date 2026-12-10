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

describe('MW-044 meeting reviewer/approver assignment (owned PostgreSQL/HTTP)', () => {
  let app: INestApplication, db: PrismaService, server: Server, hash: string;
  let setting = '';
  let owner: { id: string; email: string },
    deptAdmin: { id: string; email: string },
    delegated: { id: string; email: string },
    approver: { id: string; email: string },
    reviewer: { id: string; email: string },
    outsider: { id: string; email: string };
  let tech = '';
  let assignable = '',
    delegatedMeeting = '',
    general = '';
  let createdUsers: string[] = [],
    createdDepartments: string[] = [],
    createdMeetings: string[] = [];
  const password = 'Synthetic-assignment-fixture-password-719!',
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

  const assign = (
    cookies: string[],
    meetingId: string,
    kind: 'approver' | 'reviewer',
    body: unknown,
  ) =>
    request(server)
      .post('/meetings/' + meetingId + '/' + kind + '-assignments')
      .set('Origin', origin)
      .set('Cookie', cookies)
      .send(body as object);

  const seedMeeting = async (input: {
    kind: 'TECH' | 'SALES' | 'GENERAL';
    departmentId: string | null;
    visibility: 'DEPARTMENT' | 'PRIVATE' | 'COMPANY';
    meetingAdminId: string;
  }) => {
    const id = randomUUID();
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO meetings(id,kind,department_id,visibility,title,created_by_id,meeting_admin_id,lifecycle)
        VALUES(${id}::uuid,${input.kind},${input.departmentId}::uuid,${input.visibility},
          ${'Synthetic assignment meeting ' + id.slice(0, 8)},
          ${owner.id}::uuid,${input.meetingAdminId}::uuid,'DRAFT')`;
      await tx.$executeRaw`
        INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript)
        VALUES(${id}::uuid,${input.meetingAdminId}::uuid,'MEETING_ADMIN',TRUE)`;
    });
    createdMeetings.push(id);
    return id;
  };

  const auditCount = async (
    meetingId: string,
    targetUserId: string,
    role: string,
  ) => {
    const rows = await db.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM meeting_assignment_audit
      WHERE meeting_id=${meetingId}::uuid
        AND target_user_id=${targetUserId}::uuid AND role=${role}`;
    return rows[0]?.count ?? 0;
  };

  const accessRows = async (meetingId: string, targetUserId: string) =>
    db.$queryRaw<{ role: string; canRead: boolean }[]>`
      SELECT role,can_read_transcript AS "canRead" FROM meeting_access
      WHERE meeting_id=${meetingId}::uuid AND user_id=${targetUserId}::uuid`;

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
    setting = '';
    const user = async (role: 'OWNER' | 'MEMBER') => {
      const row = await db.user.create({
        data: {
          role,
          email: randomUUID() + '@example.invalid',
          name: 'Synthetic assignment user',
          passwordHash: hash,
        },
      });
      createdUsers.push(row.id);
      return { id: row.id, email: row.email };
    };
    owner = await user('OWNER');
    deptAdmin = await user('MEMBER');
    delegated = await user('MEMBER');
    approver = await user('MEMBER');
    reviewer = await user('MEMBER');
    outsider = await user('MEMBER');
    setting = (
      await db.systemSetting.create({
        data: { singletonKey: 'system', setupCompleted: true },
      })
    ).id;
    tech = (
      await db.department.create({ data: { kind: 'TECH', status: 'ACTIVE' } })
    ).id;
    createdDepartments.push(tech);
    await db.departmentMembership.createMany({
      data: [
        {
          departmentId: tech,
          userId: deptAdmin.id,
          role: 'ADMIN',
          canManageMeetings: true,
        },
        {
          departmentId: tech,
          userId: delegated.id,
          role: 'MEMBER',
        },
        {
          departmentId: tech,
          userId: approver.id,
          role: 'MEMBER',
          canApproveMeetings: true,
        },
        {
          departmentId: tech,
          userId: reviewer.id,
          role: 'MEMBER',
        },
      ],
    });
    assignable = await seedMeeting({
      kind: 'TECH',
      departmentId: tech,
      visibility: 'DEPARTMENT',
      meetingAdminId: owner.id,
    });
    delegatedMeeting = await seedMeeting({
      kind: 'TECH',
      departmentId: tech,
      visibility: 'DEPARTMENT',
      meetingAdminId: delegated.id,
    });
    general = await seedMeeting({
      kind: 'GENERAL',
      departmentId: null,
      visibility: 'COMPANY',
      meetingAdminId: owner.id,
    });
  });

  afterEach(async () => {
    if (!db) return;
    if (createdMeetings.length) {
      const meetings = createdMeetings.map((id) => Prisma.sql`${id}::uuid`);
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM meeting_assignment_audit WHERE meeting_id IN (${Prisma.join(meetings)})`;
        // Fixture-only cleanup in the owned disposable database; production
        // receipts remain protected against mutation and deletion.
        await tx.$executeRaw`ALTER TABLE meeting_management_transfers DISABLE TRIGGER management_transfer_immutable`;
        await tx.$executeRaw`DELETE FROM meeting_management_transfers WHERE meeting_id IN (${Prisma.join(meetings)})`;
        await tx.$executeRaw`ALTER TABLE meeting_management_transfers ENABLE TRIGGER management_transfer_immutable`;
        await tx.$executeRaw`ALTER TABLE meeting_assignment_revocations DISABLE TRIGGER assignment_revocation_immutable`;
        await tx.$executeRaw`DELETE FROM meeting_assignment_revocations WHERE meeting_id IN (${Prisma.join(meetings)})`;
        await tx.$executeRaw`ALTER TABLE meeting_assignment_revocations ENABLE TRIGGER assignment_revocation_immutable`;
        await tx.$executeRaw`DELETE FROM notifications WHERE resource_id IN (${Prisma.join(createdMeetings)})`;
        await tx.$executeRaw`DELETE FROM outbox_events WHERE aggregate_id IN (${Prisma.join(meetings)})`;
        await tx.$executeRaw`DELETE FROM meeting_access WHERE meeting_id IN (${Prisma.join(meetings)})`;
        await tx.$executeRaw`DELETE FROM meetings WHERE id IN (${Prisma.join(meetings)})`;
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

  it('rejects anonymous assignment', async () => {
    await request(server)
      .post('/meetings/' + assignable + '/approver-assignments')
      .set('Origin', origin)
      .send({ userId: approver.id })
      .expect(401);
  });

  it('lets the department admin grant an eligible approver with one audit row', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, assignable, 'approver', { userId: approver.id })
      .expect(201)
      .expect((response: Response) => {
        const body: unknown = response.body;
        if (!body || typeof body !== 'object')
          throw Error('Assignment response invalid');
        const view = body as { operationId?: unknown; status?: unknown };
        if (view.operationId !== approver.id || view.status !== 'ASSIGNED')
          throw Error('Assignment response mismatch');
      });
    const rows = await accessRows(assignable, approver.id);
    if (rows.length !== 1 || rows[0]?.role !== 'APPROVER')
      throw Error('Approver grant missing');
    if (rows[0].canRead !== false)
      throw Error('Assignment must not grant transcript read');
    if ((await auditCount(assignable, approver.id, 'APPROVER')) !== 1)
      throw Error('Audit row missing');
    await assign(cookies, assignable, 'approver', {
      userId: approver.id,
    }).expect(201);
    if ((await accessRows(assignable, approver.id)).length !== 1)
      throw Error('Duplicate grant row');
    if ((await auditCount(assignable, approver.id, 'APPROVER')) !== 1)
      throw Error('Duplicate audit row');
  });

  it('refuses an approver without department approver eligibility', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, assignable, 'approver', {
      userId: reviewer.id,
    }).expect(422);
    if ((await accessRows(assignable, reviewer.id)).length !== 0)
      throw Error('Ineligible grant persisted');
    if ((await auditCount(assignable, reviewer.id, 'APPROVER')) !== 0)
      throw Error('Ineligible audit persisted');
  });

  it('refuses an approver from outside the meeting department', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, assignable, 'approver', {
      userId: outsider.id,
    }).expect(422);
  });

  it('lets a delegated meeting admin assign a reviewer only', async () => {
    const cookies = await login(delegated.email);
    await assign(cookies, delegatedMeeting, 'reviewer', {
      userId: reviewer.id,
    }).expect(201);
    if ((await auditCount(delegatedMeeting, reviewer.id, 'REVIEWER')) !== 1)
      throw Error('Reviewer audit missing');
    await assign(cookies, delegatedMeeting, 'approver', {
      userId: approver.id,
    }).expect(403);
    if ((await accessRows(delegatedMeeting, approver.id)).length !== 0)
      throw Error('Delegated approver grant persisted');
  });

  it('refuses department-scope assignment on a GENERAL meeting', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, general, 'reviewer', { userId: reviewer.id }).expect(
      403,
    );
  });

  it('lets a global role assign a reviewer on a GENERAL meeting', async () => {
    const cookies = await login(owner.email);
    await assign(cookies, general, 'reviewer', { userId: reviewer.id }).expect(
      201,
    );
    if ((await auditCount(general, reviewer.id, 'REVIEWER')) !== 1)
      throw Error('GENERAL reviewer audit missing');
  });

  it('hides the meeting from an uninvolved member', async () => {
    const cookies = await login(outsider.email);
    await assign(cookies, assignable, 'reviewer', {
      userId: reviewer.id,
    }).expect(404);
  });

  const revoke = (
    cookies: string[],
    meetingId: string,
    role: 'reviewer' | 'approver',
    targetId: string,
    key: string,
  ) =>
    request(server)
      .delete(
        '/meetings/' + meetingId + '/' + role + '-assignments/' + targetId,
      )
      .set('Origin', origin)
      .set('Cookie', cookies)
      .set('Idempotency-Key', key);

  it('audits revocation once and preserves a later regrant on replay', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, assignable, 'approver', {
      userId: approver.id,
    }).expect(201);
    await revoke(cookies, assignable, 'approver', approver.id, 'revoke').expect(
      200,
    );
    expect(await accessRows(assignable, approver.id)).toHaveLength(0);
    await assign(cookies, assignable, 'approver', {
      userId: approver.id,
    }).expect(201);
    await revoke(cookies, assignable, 'approver', approver.id, 'revoke').expect(
      200,
    );
    expect(await accessRows(assignable, approver.id)).toHaveLength(1);
    const audit = await db.$queryRaw<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM meeting_assignment_audit
      WHERE meeting_id=${assignable}::uuid AND action='meeting.assignment.revoked.v1'`;
    expect(audit[0]?.count).toBe(1);
  });

  it('revokes reviewer authority while preserving independent transcript permission', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, assignable, 'reviewer', {
      userId: reviewer.id,
    }).expect(201);
    await db.$executeRaw`UPDATE meeting_access SET can_read_transcript=true
      WHERE meeting_id=${assignable}::uuid AND user_id=${reviewer.id}::uuid`;
    await revoke(
      cookies,
      assignable,
      'reviewer',
      reviewer.id,
      'revoke-read',
    ).expect(200);
    expect(await accessRows(assignable, reviewer.id)).toEqual([
      { role: 'VIEWER', canRead: true },
    ]);
    await assign(cookies, assignable, 'reviewer', {
      userId: reviewer.id,
    }).expect(201);
    expect(await accessRows(assignable, reviewer.id)).toEqual([
      { role: 'REVIEWER', canRead: true },
    ]);
  });

  it('denies delegated approver revocation and hides out-of-scope revocation', async () => {
    const ownerCookies = await login(owner.email);
    await assign(ownerCookies, delegatedMeeting, 'approver', {
      userId: approver.id,
    }).expect(201);
    await revoke(
      await login(delegated.email),
      delegatedMeeting,
      'approver',
      approver.id,
      'delegated-deny',
    ).expect(403);
    await revoke(
      await login(outsider.email),
      assignable,
      'reviewer',
      reviewer.id,
      'outsider-deny',
    ).expect(404);
    await revoke(
      ownerCookies,
      assignable,
      'reviewer',
      owner.id,
      'manager-protected',
    ).expect(409);
  });

  const transfer = (
    cookies: string[],
    meetingId: string,
    targetId: string,
    key: string,
    version = 0,
  ) =>
    request(server)
      .post('/meetings/' + meetingId + '/transfers')
      .set('Origin', origin)
      .set('Cookie', cookies)
      .set('If-Match', '"' + version + '"')
      .set('Idempotency-Key', key)
      .send({ newMeetingAdminId: targetId, reason: 'Synthetic rotation' });

  it('transfers a fresh meeting with immutable creator, atomic audit and idempotent notifications', async () => {
    const cookies = await login(owner.email);
    const first = await transfer(
      cookies,
      assignable,
      deptAdmin.id,
      'transfer',
    ).expect(200);
    expect(first.body).toMatchObject({
      meetingId: assignable,
      meetingAdminId: deptAdmin.id,
      version: 1,
    });
    const replay = await transfer(
      cookies,
      assignable,
      deptAdmin.id,
      'transfer',
    ).expect(200);
    expect(replay.body).toEqual(first.body);
    const meeting = await db.meeting.findUniqueOrThrow({
      where: { id: assignable },
    });
    expect(meeting.createdById).toBe(owner.id);
    expect(meeting.meetingAdminId).toBe(deptAdmin.id);
    expect(await accessRows(assignable, owner.id)).toEqual([
      { role: 'VIEWER', canRead: true },
    ]);
    expect(await accessRows(assignable, deptAdmin.id)).toEqual([
      { role: 'MEETING_ADMIN', canRead: false },
    ]);
    const audits = await db.$queryRaw<
      { id: string }[]
    >`SELECT id FROM meeting_management_transfers WHERE meeting_id=${assignable}::uuid`;
    expect(audits).toHaveLength(1);
    expect(
      await db.notification.count({ where: { resourceId: assignable } }),
    ).toBe(2);
  });

  it('permits same-department administration but denies delegated or out-of-department transfer', async () => {
    await transfer(
      await login(delegated.email),
      delegatedMeeting,
      deptAdmin.id,
      'delegated',
    ).expect(404);
    await transfer(
      await login(outsider.email),
      assignable,
      deptAdmin.id,
      'outsider',
    ).expect(404);
    await transfer(
      await login(deptAdmin.email),
      assignable,
      owner.id,
      'same-target',
    ).expect(422);
    await transfer(
      await login(deptAdmin.email),
      delegatedMeeting,
      deptAdmin.id,
      'department',
    ).expect(200);
  });

  it('rejects ineligible target and existing approval role without changing it', async () => {
    const cookies = await login(owner.email);
    await transfer(cookies, assignable, outsider.id, 'ineligible').expect(422);
    await assign(cookies, assignable, 'reviewer', {
      userId: deptAdmin.id,
    }).expect(201);
    await transfer(cookies, assignable, deptAdmin.id, 'role-conflict').expect(
      409,
    );
    expect(await accessRows(assignable, deptAdmin.id)).toEqual([
      { role: 'REVIEWER', canRead: false },
    ]);
  });

  it('allows only one concurrent version-consuming transfer', async () => {
    const cookies = await login(owner.email);
    const responses = await Promise.all([
      transfer(cookies, assignable, deptAdmin.id, 'race-a'),
      transfer(cookies, assignable, deptAdmin.id, 'race-b'),
    ]);
    expect(responses.map((row) => row.status).sort()).toEqual([200, 412]);
    expect(
      await db.notification.count({ where: { resourceId: assignable } }),
    ).toBe(2);
  });

  it('requires global management for GENERAL and rejects terminal transfers', async () => {
    await transfer(
      await login(deptAdmin.email),
      general,
      deptAdmin.id,
      'general-deny',
    ).expect(404);
    await db.$executeRaw`UPDATE meetings SET lifecycle='ENDED' WHERE id=${assignable}::uuid`;
    await transfer(
      await login(owner.email),
      assignable,
      deptAdmin.id,
      'ended',
    ).expect(409);
  });

  it('rejects malformed requests', async () => {
    const cookies = await login(deptAdmin.email);
    await assign(cookies, assignable, 'reviewer', {}).expect(400);
    await assign(cookies, assignable, 'reviewer', {
      userId: 'not-a-uuid',
    }).expect(400);
    await assign(cookies, assignable, 'reviewer', {
      userId: randomUUID(),
    }).expect(422);
  });
});
