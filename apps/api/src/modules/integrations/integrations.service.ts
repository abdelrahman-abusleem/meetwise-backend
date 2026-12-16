import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  Prisma,
  PrismaService,
  SystemRole,
} from '@meetwise/infrastructure/database';
import type { AuthenticatedUser } from '../auth/auth.types';
import { ActorAuthorityService } from '../auth/services/actor-authority.service';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const PROVIDERS = new Set(['JIRA', 'GITHUB', 'VEXA', 'GOOGLE_CALENDAR']);
const CREATE_FIELDS = new Set([
  'provider',
  'departmentId',
  'displayName',
  'baseUrl',
  'targetKey',
  'credentialAlias',
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const JIRA_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.lan',
  '.corp',
  '.intranet',
];

function isUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const obj = error as Record<string, unknown>;
  if (obj.code === '23505' || obj.code === 'P2002') return true;
  const meta = obj.meta as Record<string, unknown> | undefined;
  if (meta?.code === '23505') return true;
  const cause = meta?.driverAdapterError as
    { cause?: { originalCode?: unknown } } | undefined;
  return cause?.cause?.originalCode === '23505';
}

function validateSafeProviderUrl(raw: string, provider: string): string {
  if (!raw.startsWith('https://') || raw.length > 512 || hasControlChar(raw)) {
    throw new BadRequestException('Invalid provider baseUrl');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('Invalid provider baseUrl');
  }
  const host = url.hostname.toLowerCase();
  const bareHost =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search !== '' ||
    url.hash !== '' ||
    isIP(bareHost) !== 0 ||
    !bareHost.includes('.') ||
    bareHost.endsWith('.') ||
    bareHost.startsWith('.') ||
    bareHost === 'localhost' ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => bareHost.endsWith(suffix))
  ) {
    throw new BadRequestException('SSRF-unsafe provider baseUrl rejected');
  }
  if (provider === 'GITHUB' && host !== 'api.github.com') {
    throw new BadRequestException('GITHUB baseUrl must use api.github.com');
  }
  if (provider === 'JIRA' && !JIRA_HOST.test(host)) {
    throw new BadRequestException('JIRA baseUrl must use <site>.atlassian.net');
  }
  if (provider === 'GOOGLE_CALENDAR' && host !== 'www.googleapis.com') {
    throw new BadRequestException(
      'GOOGLE_CALENDAR baseUrl must use www.googleapis.com',
    );
  }
  return url.origin;
}

export interface MaskedIntegrationConnectionView {
  readonly id: string;
  readonly provider: string;
  readonly departmentId: string | null;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly targetKey: string | null;
  readonly credentialConfigured: boolean;
  readonly status: string;
  readonly lastTestedAt: string | null;
  readonly lastTestStatus: string | null;
  readonly createdAt: string;
}

export interface IntegrationTestView {
  readonly connectionId: string;
  readonly provider: string;
  readonly status: 'CONFIGURED' | 'UNCONFIGURED_CREDENTIALS' | 'DISABLED';
  readonly testedAt: string;
}

/**
 * Masked integration connection registry (OWNER / MANAGER scoped).
 *
 * - Never stores or returns raw provider tokens or secrets.
 * - Enforces strict HTTPS + SSRF host allowlists per provider.
 * - Truthfully reports credential readiness on connection test without
 *   fabricating live external provider calls.
 */
@Injectable()
export class IntegrationsService {
  constructor(
    private readonly db: PrismaService,
    private readonly authority: ActorAuthorityService,
  ) {}

  async list(
    actor: AuthenticatedUser,
    query: Readonly<{ limit?: unknown; cursor?: unknown }> = {},
  ): Promise<
    Readonly<{
      items: readonly MaskedIntegrationConnectionView[];
      nextCursor: string | null;
    }>
  > {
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
                  provider: string;
                  departmentId: string | null;
                  displayName: string;
                  baseUrl: string;
                  targetKey: string | null;
                  credentialAlias: string | null;
                  status: string;
                  lastTestedAt: Date | null;
                  lastTestStatus: string | null;
                  createdAt: Date;
                }[]
              >`
                SELECT id, provider, department_id AS "departmentId",
                  display_name AS "displayName", base_url AS "baseUrl",
                  target_key AS "targetKey", credential_alias AS "credentialAlias",
                  status, last_tested_at AS "lastTestedAt",
                  last_test_status AS "lastTestStatus", created_at AS "createdAt"
                FROM integration_connections
                WHERE created_at < ${new Date(after.createdAt)}
                  OR (created_at = ${new Date(after.createdAt)} AND id < ${after.id}::uuid)
                ORDER BY created_at DESC, id DESC
                LIMIT ${limit + 1}
              `
            : await tx.$queryRaw<
                {
                  id: string;
                  provider: string;
                  departmentId: string | null;
                  displayName: string;
                  baseUrl: string;
                  targetKey: string | null;
                  credentialAlias: string | null;
                  status: string;
                  lastTestedAt: Date | null;
                  lastTestStatus: string | null;
                  createdAt: Date;
                }[]
              >`
                SELECT id, provider, department_id AS "departmentId",
                  display_name AS "displayName", base_url AS "baseUrl",
                  target_key AS "targetKey", credential_alias AS "credentialAlias",
                  status, last_tested_at AS "lastTestedAt",
                  last_test_status AS "lastTestStatus", created_at AS "createdAt"
                FROM integration_connections
                ORDER BY created_at DESC, id DESC
                LIMIT ${limit + 1}
              `;

          await this.assertSessionLive(tx, actor);

          const hasMore = rows.length > limit;
          const items = rows.slice(0, limit).map((r) => this.toMaskedView(r));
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
      throw new ServiceUnavailableException('Integrations service unavailable');
    }
  }

  async create(
    actor: AuthenticatedUser,
    body: unknown,
    idempotencyKeyRaw: unknown,
  ): Promise<MaskedIntegrationConnectionView> {
    if (
      typeof idempotencyKeyRaw !== 'string' ||
      !IDEMPOTENCY_KEY.test(idempotencyKeyRaw)
    )
      throw new BadRequestException('Valid Idempotency-Key is required');
    const parsed = this.parseCreateBody(body);
    const keyHash = digest(idempotencyKeyRaw);
    const payloadHash = digest([
      'integration-connection-v1',
      parsed.provider,
      parsed.departmentId,
      parsed.displayName,
      parsed.baseUrl,
      parsed.targetKey,
      parsed.credentialAlias,
    ]);

    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, [
            SystemRole.OWNER,
            SystemRole.MANAGER,
          ]);

          const [prior] = await tx.$queryRaw<
            {
              id: string;
              provider: string;
              departmentId: string | null;
              displayName: string;
              baseUrl: string;
              targetKey: string | null;
              credentialAlias: string | null;
              status: string;
              lastTestedAt: Date | null;
              lastTestStatus: string | null;
              createdAt: Date;
              payloadHash: string;
            }[]
          >`
            SELECT id, provider, department_id AS "departmentId",
              display_name AS "displayName", base_url AS "baseUrl",
              target_key AS "targetKey", credential_alias AS "credentialAlias",
              status, last_tested_at AS "lastTestedAt",
              last_test_status AS "lastTestStatus", created_at AS "createdAt",
              payload_hash AS "payloadHash"
            FROM integration_connections
            WHERE created_by_id = ${actor.id}::uuid AND key_hash = ${keyHash}
          `;
          if (prior) {
            if (prior.payloadHash !== payloadHash)
              throw new ConflictException('Idempotency key payload conflict');
            await this.assertSessionLive(tx, actor);
            return this.toMaskedView(prior);
          }

          if (parsed.departmentId !== null) {
            const [dept] = await tx.$queryRaw<{ status: string }[]>`
              SELECT status FROM departments
              WHERE id = ${parsed.departmentId}::uuid FOR SHARE
            `;
            if (!dept)
              throw new UnprocessableEntityException('Department not found');
            if (dept.status !== 'ACTIVE')
              throw new ConflictException('Department is not active');
          }

          const id = randomUUID();
          const [inserted] = await tx.$queryRaw<
            {
              id: string;
              provider: string;
              departmentId: string | null;
              displayName: string;
              baseUrl: string;
              targetKey: string | null;
              credentialAlias: string | null;
              status: string;
              lastTestedAt: Date | null;
              lastTestStatus: string | null;
              createdAt: Date;
            }[]
          >`
            INSERT INTO integration_connections(
              id, provider, department_id, display_name, base_url, target_key,
              credential_alias, status, created_by_id, key_hash, payload_hash
            )
            VALUES(
              ${id}::uuid, ${parsed.provider}, ${parsed.departmentId}::uuid,
              ${parsed.displayName}, ${parsed.baseUrl}, ${parsed.targetKey},
              ${parsed.credentialAlias}, 'ACTIVE', ${actor.id}::uuid,
              ${keyHash}, ${payloadHash}
            )
            RETURNING id, provider, department_id AS "departmentId",
              display_name AS "displayName", base_url AS "baseUrl",
              target_key AS "targetKey", credential_alias AS "credentialAlias",
              status, last_tested_at AS "lastTestedAt",
              last_test_status AS "lastTestStatus", created_at AS "createdAt"
          `;

          await this.assertSessionLive(tx, actor);
          return this.toMaskedView(inserted);
        },
        { timeout: 10000, maxWait: 5000 },
      );
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException ||
        error instanceof UnprocessableEntityException
      )
        throw error;
      if (isUniqueConflict(error))
        throw new ConflictException('Idempotency key conflict');
      throw new ServiceUnavailableException('Integrations service unavailable');
    }
  }

  async testConnection(
    actor: AuthenticatedUser,
    connectionId: string,
  ): Promise<IntegrationTestView> {
    if (!UUID.test(connectionId)) throw new BadRequestException();
    try {
      return await this.db.$transaction(
        async (tx) => {
          await this.authority.assertActiveSystemActor(tx, actor, [
            SystemRole.OWNER,
            SystemRole.MANAGER,
          ]);
          const [conn] = await tx.$queryRaw<
            {
              id: string;
              provider: string;
              status: string;
              credentialAlias: string | null;
            }[]
          >`
            SELECT id, provider, status, credential_alias AS "credentialAlias"
            FROM integration_connections
            WHERE id = ${connectionId}::uuid
            FOR UPDATE
          `;
          if (!conn) throw new NotFoundException();

          const nextStatus:
            'CONFIGURED' | 'UNCONFIGURED_CREDENTIALS' | 'DISABLED' =
            conn.status !== 'ACTIVE'
              ? 'DISABLED'
              : conn.credentialAlias !== null
                ? 'CONFIGURED'
                : 'UNCONFIGURED_CREDENTIALS';

          const [updated] = await tx.$queryRaw<{ testedAt: Date }[]>`
            UPDATE integration_connections
            SET last_tested_at = CURRENT_TIMESTAMP,
              last_test_status = ${nextStatus},
              updated_at = CURRENT_TIMESTAMP
            WHERE id = ${connectionId}::uuid
            RETURNING last_tested_at AS "testedAt"
          `;

          await this.assertSessionLive(tx, actor);
          return Object.freeze({
            connectionId: conn.id,
            provider: conn.provider,
            status: nextStatus,
            testedAt: (updated?.testedAt ?? new Date()).toISOString(),
          });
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
      throw new ServiceUnavailableException('Integrations service unavailable');
    }
  }

  private parseCreateBody(body: unknown): Readonly<{
    provider: string;
    departmentId: string | null;
    displayName: string;
    baseUrl: string;
    targetKey: string | null;
    credentialAlias: string | null;
  }> {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException();
    const record = body as Record<string, unknown>;
    if (Object.keys(record).some((k) => !CREATE_FIELDS.has(k)))
      throw new BadRequestException();
    if (typeof record.provider !== 'string' || !PROVIDERS.has(record.provider))
      throw new BadRequestException('Invalid provider');
    if (
      typeof record.displayName !== 'string' ||
      hasControlChar(record.displayName) ||
      !record.displayName.trim() ||
      record.displayName.trim().length > 120
    )
      throw new BadRequestException('Invalid displayName');
    if (typeof record.baseUrl !== 'string')
      throw new BadRequestException('Invalid baseUrl');
    const baseUrl = validateSafeProviderUrl(record.baseUrl, record.provider);

    let departmentId: string | null = null;
    if (record.departmentId !== undefined && record.departmentId !== null) {
      if (
        typeof record.departmentId !== 'string' ||
        !UUID.test(record.departmentId)
      )
        throw new BadRequestException('Invalid departmentId');
      departmentId = record.departmentId;
    }

    let targetKey: string | null = null;
    if (record.targetKey !== undefined && record.targetKey !== null) {
      if (
        typeof record.targetKey !== 'string' ||
        hasControlChar(record.targetKey) ||
        !record.targetKey.trim() ||
        record.targetKey.trim().length > 200
      )
        throw new BadRequestException('Invalid targetKey');
      targetKey = record.targetKey.trim();
    }

    let credentialAlias: string | null = null;
    if (
      record.credentialAlias !== undefined &&
      record.credentialAlias !== null
    ) {
      if (
        typeof record.credentialAlias !== 'string' ||
        hasControlChar(record.credentialAlias) ||
        !record.credentialAlias.trim() ||
        record.credentialAlias.trim().length > 120
      )
        throw new BadRequestException('Invalid credentialAlias');
      credentialAlias = record.credentialAlias.trim();
    }

    return Object.freeze({
      provider: record.provider,
      departmentId,
      displayName: record.displayName.trim(),
      baseUrl,
      targetKey,
      credentialAlias,
    });
  }

  private async assertSessionLive(
    tx: Prisma.TransactionClient,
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

  private toMaskedView(row: {
    id: string;
    provider: string;
    departmentId: string | null;
    displayName: string;
    baseUrl: string;
    targetKey: string | null;
    credentialAlias: string | null;
    status: string;
    lastTestedAt: Date | null;
    lastTestStatus: string | null;
    createdAt: Date;
  }): MaskedIntegrationConnectionView {
    return Object.freeze({
      id: row.id,
      provider: row.provider,
      departmentId: row.departmentId,
      displayName: row.displayName,
      baseUrl: row.baseUrl,
      targetKey: row.targetKey,
      credentialConfigured: row.credentialAlias !== null,
      status: row.status,
      lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null,
      lastTestStatus: row.lastTestStatus,
      createdAt: row.createdAt.toISOString(),
    });
  }
}
