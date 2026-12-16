import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  executionAttemptLimit,
  EXTERNAL_EXECUTION_MAX_ATTEMPTS_ENV,
} from '../../../../external-actions/src/infrastructure/external-execution.constants';
import type { GoogleCalendarConfig } from '../calendar/google-calendar-oauth';
import type { ChunkedAnalysisConfig } from '../analysis/chunked-analysis-runtime';

export type Phase7RuntimeRole = 'api' | 'worker';

export interface Phase7KeyRing {
  readonly activeVersion: string;
  readonly keys: Readonly<Record<string, string>>;
}

export interface Phase7GeminiSecrets {
  readonly chunking?: ChunkedAnalysisConfig;
  readonly apiKey: string;
  readonly modelId: string;
  readonly templateVersion: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly allowedKinds: readonly string[];
  readonly maxItems: number;
  readonly maxEvidencePerItem: number;
  readonly maxOutputTokens: number;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  readonly analysisLanguage: string;
  readonly maxTextBytes: number;
}

export type Phase7ProviderRoute = Readonly<{
  routeId: string;
  connectionId: string;
  departmentId: string;
  destination: 'github' | 'jira';
  targetKey: string;
  token: string;
  creatorId: string;
  correlationKey: Buffer;
  timeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  apiVersion?: string;
  site?: string;
  email?: string;
  issueTypeId?: string;
}>;

export interface Phase7VexaConnection {
  readonly connectionId: string;
  readonly baseUrl: string;
  readonly botToken: string;
  readonly transcriptToken: string;
  readonly botName: string;
  readonly webhookSecret: Buffer;
  readonly providerUserId: number;
  readonly transcriptionProvider: 'vexa' | 'customer';
  readonly webhookReplayWindowSeconds: number;
  readonly webhookMaxBodyBytes: number;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxSegments: number;
  readonly maxTranscriptTextBytes: number;
}

export interface Phase7VexaSecrets {
  readonly defaultConnectionId: string;
  readonly connections: readonly Phase7VexaConnection[];
}

export interface Phase7Secrets {
  readonly analysisOutput: Phase7KeyRing;
  readonly analysisFailure: Phase7KeyRing;
  readonly reviewRevision: Phase7KeyRing;
  readonly reviewRejection: Phase7KeyRing;
  readonly export: Phase7KeyRing;
  readonly commitmentKey: Buffer;
  readonly bulkApprovalKey: Buffer;
  readonly gemini: Phase7GeminiSecrets;
  readonly providerRoutes: readonly Phase7ProviderRoute[];
  readonly googleCalendar?: GoogleCalendarConfig;
  readonly vexa?: Phase7VexaSecrets;
}

export interface Phase7DispatchCadence {
  readonly pageSize: number;
  readonly intervalMs: number;
}

export interface Phase7RuntimeConfig {
  readonly role: Phase7RuntimeRole;
  readonly transcriptKeyringFile: string;
  readonly secretsFile: string;
  readonly secrets: Phase7Secrets;
  readonly exportRoot: string;
  readonly exportMaxBytes: number;
  readonly exportTtlSeconds: number;
  readonly maxTranscriptBytes: number;
  readonly maxReviewTextBytes: number;
  readonly maxReviewReasonBytes: number;
  readonly bulkApprovalTtlMs: number;
  readonly notificationFromAddress: string;
  readonly notificationChannels: readonly ('IN_APP' | 'SMTP')[];
  readonly notificationRetry: Readonly<{
    maxAttempts: number;
    backoffMs: number;
    multiplier: number;
    maxDelayMs: number;
  }> | null;
  readonly transcriptIntervalMs: number;
  readonly outbox: Readonly<{
    batchLimit: number;
    leaseSeconds: number;
    intervalMs: number;
    jobName: string;
  }>;
  readonly protectedExport: Phase7DispatchCadence & { leaseSeconds: number };
  readonly initialAnalysis: Phase7DispatchCadence;
  readonly analysisExecution: Phase7DispatchCadence & { leaseSeconds: number };
  readonly externalExecution: Phase7DispatchCadence & {
    leaseSeconds: number;
    maxAttempts: number;
    reconcileUnknown: boolean;
  };
  readonly notificationDispatch: Phase7DispatchCadence | null;
  readonly vexaDispatch: Phase7DispatchCadence;
}

export type Phase7Environment = Readonly<Record<string, string | undefined>>;

const INVALID = 'phase7-runtime-config-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const KEY_VERSION = /^[a-zA-Z0-9_.-]{1,128}$/;
const MODEL = /^gemini-[a-z0-9][a-z0-9.-]{0,100}$/;
const KIND = /^[A-Z][A-Z0-9_]{0,63}$/;
const LANGUAGE = /^[a-zA-Z][a-zA-Z0-9-]{0,34}$/;
const REPO = /^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/;
const PROJECT = /^[A-Z][A-Z0-9]{1,9}$/;
const SITE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
const NUMBER = /^[1-9][0-9]{0,15}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^:\s@]+@[^:\s@]+\.[^:\s@]+$/;

function fail(): never {
  throw new Error(INVALID);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail();
  // Secret material must not contain control characters; the literal range is
  // intentional and not a regex-control-character mistake.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail();
  return value;
}

function positive(value: unknown, max: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > max
  )
    fail();
  return value;
}

function booleanString(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fail();
}

function absolutePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    !isAbsolute(value) ||
    value.startsWith('\\\\')
  )
    fail();
  return resolve(value);
}

function base64Key(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length > 128) fail();
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== value) fail();
  return decoded;
}

function keyRing(value: unknown): Phase7KeyRing {
  const ring = object(value);
  const activeVersion = ring.activeVersion;
  if (
    typeof activeVersion !== 'string' ||
    !KEY_VERSION.test(activeVersion) ||
    !ring.keys ||
    typeof ring.keys !== 'object' ||
    Array.isArray(ring.keys)
  )
    fail();
  const keys = ring.keys as Record<string, unknown>;
  if (!Object.hasOwn(keys, activeVersion)) fail();
  const validated: Record<string, string> = {};
  for (const [version, key] of Object.entries(keys)) {
    if (!KEY_VERSION.test(version)) fail();
    base64Key(key);
    validated[version] = key as string;
  }
  return Object.freeze({
    activeVersion,
    keys: Object.freeze(validated),
  });
}

// Strict operator-managed file read. Never follow links, never accept a
// group/world-readable file on POSIX, never read an unbounded document.
export function readPhase7SecretJson(file: string): Record<string, unknown> {
  let descriptor: number | undefined;
  try {
    const path = absolutePath(file);
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) fail();
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const after = fstatSync(descriptor);
    if (
      !after.isFile() ||
      after.size < 2 ||
      after.size > 262_144 ||
      after.ino !== before.ino ||
      after.dev !== before.dev ||
      (process.platform !== 'win32' && (after.mode & 0o077) !== 0)
    )
      fail();
    const parsed: unknown = JSON.parse(readFileSync(descriptor, 'utf8'));
    return object(parsed);
  } catch {
    throw new Error(INVALID);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function readPhase7KeyRing(file: string): Phase7KeyRing {
  return keyRing(readPhase7SecretJson(file));
}

function gemini(value: unknown, env: Phase7Environment): Phase7GeminiSecrets {
  const config = object(value);
  const allowedKinds = config.allowedKinds;
  if (
    !Array.isArray(allowedKinds) ||
    allowedKinds.length < 1 ||
    allowedKinds.length > 50
  )
    fail();
  const kinds = allowedKinds.map((kind) => {
    if (typeof kind !== 'string' || !KIND.test(kind)) fail();
    return kind;
  });
  if (new Set(kinds).size !== kinds.length) fail();
  const maxItems = positive(config.maxItems, 1000);
  const maxEvidencePerItem = positive(config.maxEvidencePerItem, 1000);
  if (maxItems * (2 + maxEvidencePerItem) > 1000) fail();
  const maxTextBytes = positive(config.maxTextBytes, 30_000);
  if (typeof config.apiKey !== 'string' || /\s/.test(config.apiKey)) fail();
  if (typeof env.PHASE7_GEMINI_API_KEY === 'string') {
    // The environment may supply the secret so that the operator file can be
    // shared without a provider credential. The file remains authoritative
    // for all non-secret model settings.
    if (!env.PHASE7_GEMINI_API_KEY.trim()) throw new Error(INVALID);
  }
  const modelId = text(config.modelId, 128);
  if (!MODEL.test(modelId)) fail();
  const analysisLanguage = text(config.analysisLanguage, 35);
  if (!LANGUAGE.test(analysisLanguage)) fail();
  const requestBytes = positive(config.maxRequestBytes, 8 * 1024 * 1024);
  const outputTokens = positive(config.maxOutputTokens, 65_536);
  const rawChunks =
    config.chunking === undefined ? {} : object(config.chunking);
  const chunkBytes = positive(
    rawChunks.maxChunkBytes ?? Math.min(32768, Math.floor(requestBytes / 2)),
    4 * 1024 * 1024,
  );
  const overlap =
    rawChunks.overlapBytes ?? Math.min(2048, Math.floor(chunkBytes / 8));
  if (
    !Number.isSafeInteger(overlap) ||
    (overlap as number) < 0 ||
    (overlap as number) > chunkBytes / 4 ||
    chunkBytes < 32
  )
    fail();
  const maxChunks = positive(rawChunks.maxChunks ?? 128, 1000);
  const chunking: ChunkedAnalysisConfig = Object.freeze({
    maxChunkBytes: chunkBytes,
    overlapBytes: overlap as number,
    maxChunks,
    maxInputTokens: positive(rawChunks.maxInputTokens ?? 16384, 2_000_000),
    maxCountRequests: positive(rawChunks.maxCountRequests ?? 512, 4000),
    maxRunInputTokens: positive(
      rawChunks.maxRunInputTokens ?? 4_000_000,
      2147483646,
    ),
    maxRunOutputTokens: positive(
      rawChunks.maxRunOutputTokens ?? outputTokens * maxChunks,
      2147483646,
    ),
  });
  return Object.freeze({
    chunking,
    apiKey:
      typeof env.PHASE7_GEMINI_API_KEY === 'string' &&
      env.PHASE7_GEMINI_API_KEY.trim()
        ? env.PHASE7_GEMINI_API_KEY
        : config.apiKey,
    modelId,
    templateVersion: text(config.templateVersion, 128),
    promptVersion: text(config.promptVersion, 128),
    schemaVersion: text(config.schemaVersion, 128),
    allowedKinds: Object.freeze(kinds),
    maxItems,
    maxEvidencePerItem,
    maxOutputTokens: positive(config.maxOutputTokens, 65_536),
    maxRequestBytes: positive(config.maxRequestBytes, 8 * 1024 * 1024),
    maxResponseBytes: positive(config.maxResponseBytes, 8 * 1024 * 1024),
    timeoutMs: positive(config.timeoutMs, 300_000),
    analysisLanguage,
    maxTextBytes,
  });
}

function providerRoutes(value: unknown): readonly Phase7ProviderRoute[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 1000) fail();
  const seen = new Set<string>();
  return Object.freeze(
    value.map((entry) => {
      const route = object(entry);
      if (
        typeof route.routeId !== 'string' ||
        !UUID.test(route.routeId) ||
        typeof route.connectionId !== 'string' ||
        !UUID.test(route.connectionId) ||
        typeof route.departmentId !== 'string' ||
        !UUID.test(route.departmentId) ||
        seen.has(route.routeId)
      )
        fail();
      seen.add(route.routeId);
      if (route.destination !== 'github' && route.destination !== 'jira')
        fail();
      const token = route.token;
      if (
        typeof token !== 'string' ||
        !token.trim() ||
        token.length > 8192 ||
        /\s/.test(token)
      )
        fail();
      const base = {
        routeId: route.routeId,
        connectionId: route.connectionId,
        departmentId: route.departmentId,
        targetKey:
          route.destination === 'github'
            ? text(route.targetKey, 140)
            : text(route.targetKey, 10),
        token,
        creatorId: text(route.creatorId, 256),
        correlationKey: base64Key(route.correlationKey),
        timeoutMs: positive(route.timeoutMs, 120_000),
        maxRequestBytes: positive(route.maxRequestBytes, 1024 * 1024),
        maxResponseBytes: positive(route.maxResponseBytes, 8 * 1024 * 1024),
      };
      if (
        route.destination === 'github'
          ? !REPO.test(base.targetKey) ||
            base.targetKey.endsWith('/.') ||
            base.targetKey.endsWith('/..') ||
            !NUMBER.test(base.creatorId)
          : !PROJECT.test(base.targetKey) || !NUMBER.test(base.creatorId)
      )
        fail();
      if (route.destination === 'github') {
        const apiVersion = text(route.apiVersion, 32);
        if (!DATE.test(apiVersion)) fail();
        return Object.freeze({
          ...base,
          destination: 'github' as const,
          apiVersion,
        });
      }
      const site = text(route.site, 253);
      const email = text(route.email, 254);
      const issueTypeId = text(route.issueTypeId, 32);
      if (!SITE.test(site) || !EMAIL.test(email) || !NUMBER.test(issueTypeId))
        fail();
      return Object.freeze({
        ...base,
        destination: 'jira' as const,
        site,
        email,
        issueTypeId,
      });
    }),
  );
}

function googleCalendar(value: unknown): GoogleCalendarConfig | undefined {
  if (value === undefined) return undefined;
  const input = object(value);
  const redirectUri = text(input.redirectUri, 2048);
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    fail();
  }
  if (
    redirect.protocol !== 'https:' ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash ||
    redirect.pathname !== '/calendar/oauth/google/callback'
  )
    fail();
  const clientId = text(input.clientId, 512);
  const clientSecret = text(input.clientSecret, 512);
  if (/\s/.test(clientId) || /\s/.test(clientSecret)) fail();
  return Object.freeze({
    clientId,
    clientSecret,
    keyring: keyRing(input.keyring),
    redirectUri,
  });
}

function vexa(value: unknown): Phase7VexaSecrets | undefined {
  if (value === undefined) return undefined;
  const input = object(value);
  const rawConnections = input.connections;
  if (
    !Array.isArray(rawConnections) ||
    rawConnections.length < 1 ||
    rawConnections.length > 100
  )
    fail();
  const seen = new Set<string>();
  const connections: Phase7VexaConnection[] = rawConnections.map((entry) => {
    const conn = object(entry);
    const connectionId = conn.connectionId;
    if (
      typeof connectionId !== 'string' ||
      !UUID.test(connectionId) ||
      seen.has(connectionId)
    )
      fail();
    seen.add(connectionId);
    const baseUrl = text(conn.baseUrl, 2048);
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(baseUrl);
    } catch {
      fail();
    }
    if (
      (parsedUrl.protocol !== 'https:' &&
        !(
          parsedUrl.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)
        )) ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.search ||
      parsedUrl.hash ||
      parsedUrl.pathname !== '/'
    )
      fail();
    const botToken = text(conn.botToken, 8192);
    const transcriptToken = text(conn.transcriptToken, 8192);
    if (
      !/^[\x21-\x7e]+$/.test(botToken) ||
      !/^[\x21-\x7e]+$/.test(transcriptToken)
    )
      fail();
    const botName = text(conn.botName, 80);
    if (Buffer.byteLength(botName, 'utf8') > 80) fail();
    if (
      typeof conn.webhookSecret !== 'string' ||
      conn.webhookSecret.length > 2048
    )
      fail();
    const webhookSecret = Buffer.from(conn.webhookSecret, 'base64');
    if (
      webhookSecret.length < 32 ||
      webhookSecret.length > 1024 ||
      webhookSecret.toString('base64') !== conn.webhookSecret
    )
      fail();
    const providerUserId = positive(
      conn.providerUserId,
      Number.MAX_SAFE_INTEGER,
    );
    if (
      conn.transcriptionProvider !== 'vexa' &&
      conn.transcriptionProvider !== 'customer'
    )
      fail();
    const maxResponseBytes = positive(
      conn.maxResponseBytes ?? 4 * 1024 * 1024,
      16 * 1024 * 1024,
    );
    return Object.freeze({
      connectionId,
      baseUrl: parsedUrl.origin,
      botToken,
      transcriptToken,
      botName,
      webhookSecret,
      providerUserId,
      transcriptionProvider: conn.transcriptionProvider,
      webhookReplayWindowSeconds: positive(
        conn.webhookReplayWindowSeconds ?? 300,
        900,
      ),
      webhookMaxBodyBytes: positive(
        conn.webhookMaxBodyBytes ?? 262_144,
        2 * 1024 * 1024,
      ),
      timeoutMs: positive(conn.timeoutMs ?? 15_000, 120_000),
      maxResponseBytes,
      maxSegments: positive(conn.maxSegments ?? 1000, 1000),
      maxTranscriptTextBytes: positive(
        conn.maxTranscriptTextBytes ??
          Math.min(maxResponseBytes, 4 * 1024 * 1024),
        Math.min(maxResponseBytes, 4 * 1024 * 1024),
      ),
    });
  });
  const defaultConnectionId =
    input.defaultConnectionId === undefined
      ? connections[0].connectionId
      : input.defaultConnectionId;
  if (typeof defaultConnectionId !== 'string' || !seen.has(defaultConnectionId))
    fail();
  return Object.freeze({
    defaultConnectionId,
    connections: Object.freeze(connections),
  });
}

function secrets(value: Record<string, unknown>, env: Phase7Environment) {
  return Object.freeze({
    analysisOutput: keyRing(value.analysisOutput),
    analysisFailure: keyRing(value.analysisFailure),
    reviewRevision: keyRing(value.reviewRevision),
    reviewRejection: keyRing(value.reviewRejection),
    export: keyRing(value.export),
    commitmentKey: base64Key(value.commitmentKey),
    bulkApprovalKey: base64Key(value.bulkApprovalKey),
    gemini: gemini(value.gemini, env),
    providerRoutes: providerRoutes(value.providerRoutes),
    googleCalendar: googleCalendar(value.googleCalendar),
    vexa: vexa(value.vexa),
  }) satisfies Phase7Secrets;
}

function cadence(
  env: Phase7Environment,
  prefix: string,
  defaults: Readonly<{ pageSize: number; intervalMs: number }>,
  maxPageSize = 1000,
): Phase7DispatchCadence {
  const pageSize =
    env[prefix + '_PAGE_SIZE'] === undefined
      ? defaults.pageSize
      : positive(Number(env[prefix + '_PAGE_SIZE']), maxPageSize);
  const intervalMs =
    env[prefix + '_INTERVAL_MS'] === undefined
      ? defaults.intervalMs
      : positive(Number(env[prefix + '_INTERVAL_MS']), 2_147_483_647);
  return Object.freeze({ pageSize, intervalMs });
}

function notificationRetry(
  env: Phase7Environment,
): Phase7RuntimeConfig['notificationRetry'] {
  const attempts = env.PHASE7_NOTIFICATION_RETRY_MAX_ATTEMPTS;
  if (attempts === undefined) return null;
  if (attempts === '0') return null;
  return Object.freeze({
    maxAttempts: positive(Number(attempts), 100),
    backoffMs: positive(
      Number(env.PHASE7_NOTIFICATION_RETRY_BACKOFF_MS),
      86_400_000,
    ),
    multiplier: positive(Number(env.PHASE7_NOTIFICATION_RETRY_MULTIPLIER), 100),
    maxDelayMs: positive(
      Number(env.PHASE7_NOTIFICATION_RETRY_MAX_DELAY_MS),
      86_400_000,
    ),
  });
}

function notificationChannels(
  env: Phase7Environment,
): readonly ('IN_APP' | 'SMTP')[] {
  const raw = env.PHASE7_NOTIFICATION_CHANNELS ?? 'IN_APP';
  const values = raw.split(',').map((value) => value.trim());
  if (
    values.length < 1 ||
    values.length > 2 ||
    values.some((value) => value !== 'IN_APP' && value !== 'SMTP') ||
    new Set(values).size !== values.length
  )
    fail();
  return Object.freeze(values as ('IN_APP' | 'SMTP')[]);
}

export function loadPhase7RuntimeConfig(
  env: Phase7Environment,
  role: Phase7RuntimeRole,
): Phase7RuntimeConfig {
  if (role !== 'api' && role !== 'worker') fail();
  if (booleanString(env.PHASE7_RUNTIME_ENABLED) !== true) fail();
  const transcriptKeyringFile = absolutePath(env.TRANSCRIPT_KEYRING_FILE);
  const secretsFile = absolutePath(env.PHASE7_SECRETS_FILE);
  // Validate the transcript ring now so that a malformed ring fails startup
  // rather than the first transcript/export operation.
  readPhase7KeyRing(transcriptKeyringFile);
  const secret = readPhase7SecretJson(secretsFile);
  const parsedSecrets = secrets(secret, env);
  const exportRoot = absolutePath(env.PHASE7_EXPORT_ROOT);
  try {
    const root = statSync(exportRoot);
    if (!root.isDirectory()) fail();
    if (process.platform !== 'win32' && (root.mode & 0o077) !== 0) fail();
  } catch {
    throw new Error(INVALID);
  }
  if (!env.SMTP_FROM || !env.SMTP_FROM.trim()) throw new Error(INVALID);
  const externalCadence = cadence(env, 'PHASE7_EXECUTION', {
    pageSize: 50,
    intervalMs: 5000,
  });
  const notificationDispatch =
    env.PHASE7_NOTIFICATION_DISPATCH_ENABLED === undefined ||
    env.PHASE7_NOTIFICATION_DISPATCH_ENABLED === 'true'
      ? cadence(env, 'PHASE7_NOTIFICATION', {
          pageSize: 50,
          intervalMs: 5000,
        })
      : null;
  return Object.freeze({
    role,
    transcriptKeyringFile,
    secretsFile,
    secrets: parsedSecrets,
    exportRoot,
    exportMaxBytes:
      env.PHASE7_EXPORT_MAX_BYTES === undefined
        ? 100 * 1024 * 1024
        : positive(Number(env.PHASE7_EXPORT_MAX_BYTES), 2_147_483_647),
    exportTtlSeconds:
      env.PHASE7_EXPORT_TTL_SECONDS === undefined
        ? 86_400
        : positive(Number(env.PHASE7_EXPORT_TTL_SECONDS), 31_536_000),
    maxTranscriptBytes:
      env.PHASE7_MAX_TRANSCRIPT_BYTES === undefined
        ? 16 * 1024 * 1024
        : positive(Number(env.PHASE7_MAX_TRANSCRIPT_BYTES), 64 * 1024 * 1024),
    maxReviewTextBytes: parsedSecrets.gemini.maxTextBytes,
    maxReviewReasonBytes: 4096,
    bulkApprovalTtlMs: 120_000,
    notificationFromAddress: env.SMTP_FROM,
    notificationChannels: notificationChannels(env),
    notificationRetry: notificationRetry(env),
    transcriptIntervalMs:
      env.TRANSCRIPT_DISPATCH_INTERVAL_MS === undefined
        ? 5000
        : positive(Number(env.TRANSCRIPT_DISPATCH_INTERVAL_MS), 2_147_483_647),
    outbox: Object.freeze({
      ...cadence(env, 'PHASE7_OUTBOX', {
        pageSize: 100,
        intervalMs: 1000,
      }),
      batchLimit:
        env.PHASE7_OUTBOX_BATCH_LIMIT === undefined
          ? 100
          : positive(Number(env.PHASE7_OUTBOX_BATCH_LIMIT), 1000),
      leaseSeconds:
        env.PHASE7_OUTBOX_LEASE_SECONDS === undefined
          ? 60
          : positive(Number(env.PHASE7_OUTBOX_LEASE_SECONDS), 2_147_483_647),
      jobName: 'phase7.outbox.v1',
    }),
    protectedExport: Object.freeze({
      ...cadence(env, 'PHASE7_EXPORT', {
        pageSize: 50,
        intervalMs: 5000,
      }),
      leaseSeconds:
        env.PHASE7_EXPORT_LEASE_SECONDS === undefined
          ? 120
          : positive(Number(env.PHASE7_EXPORT_LEASE_SECONDS), 2_147_483_647),
    }),
    initialAnalysis: cadence(env, 'PHASE7_ANALYSIS', {
      pageSize: 50,
      intervalMs: 5000,
    }),
    analysisExecution: Object.freeze({
      ...cadence(env, 'PHASE7_ANALYSIS_EXECUTION', {
        pageSize: 50,
        intervalMs: 5000,
      }),
      leaseSeconds:
        env.PHASE7_ANALYSIS_LEASE_SECONDS === undefined
          ? 120
          : positive(Number(env.PHASE7_ANALYSIS_LEASE_SECONDS), 2_147_483_647),
    }),
    externalExecution: Object.freeze({
      ...externalCadence,
      leaseSeconds:
        env.PHASE7_EXECUTION_LEASE_SECONDS === undefined
          ? 120
          : positive(Number(env.PHASE7_EXECUTION_LEASE_SECONDS), 2_147_483_647),
      maxAttempts: executionAttemptLimit(
        env[EXTERNAL_EXECUTION_MAX_ATTEMPTS_ENV],
      ),
      reconcileUnknown:
        env.PHASE7_EXECUTION_RECONCILE_UNKNOWN === undefined
          ? true
          : booleanString(env.PHASE7_EXECUTION_RECONCILE_UNKNOWN),
    }),
    notificationDispatch,
    vexaDispatch: cadence(
      env,
      'PHASE7_VEXA',
      {
        pageSize: 25,
        intervalMs: 5000,
      },
      100,
    ),
  });
}
