import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadPhase7RuntimeConfig,
  readPhase7KeyRing,
  readPhase7SecretJson,
} from './phase7-runtime-config';

const KEY = Buffer.alloc(32, 7).toString('base64');
const UUID = (seed: number): string => {
  const hex = seed.toString(16).padStart(12, '0');
  return `00000000-0000-0000-0000-${hex}`;
};

function ring(): Record<string, unknown> {
  return { activeVersion: 'k1', keys: { k1: KEY } };
}

function validSecrets(overrides?: {
  providerRoutes?: unknown;
  gemini?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    analysisOutput: ring(),
    analysisFailure: ring(),
    reviewRevision: ring(),
    reviewRejection: ring(),
    export: ring(),
    commitmentKey: KEY,
    bulkApprovalKey: KEY,
    gemini: {
      apiKey: 'fixture-key',
      modelId: 'gemini-2.0-flash',
      templateVersion: 't1',
      promptVersion: 'p1',
      schemaVersion: 's1',
      allowedKinds: ['DECISION', 'ACTION_ITEM'],
      maxItems: 20,
      maxEvidencePerItem: 5,
      maxOutputTokens: 1024,
      maxRequestBytes: 16384,
      maxResponseBytes: 16384,
      timeoutMs: 5000,
      analysisLanguage: 'en',
      maxTextBytes: 4096,
      ...(overrides?.gemini ?? {}),
    },
    providerRoutes: overrides?.providerRoutes ?? [
      {
        routeId: UUID(1),
        connectionId: UUID(2),
        departmentId: UUID(3),
        destination: 'github',
        targetKey: 'org/repo',
        token: 'token-value',
        creatorId: '12345',
        correlationKey: KEY,
        timeoutMs: 10000,
        maxRequestBytes: 65536,
        maxResponseBytes: 65536,
        apiVersion: '2022-11-28',
      },
    ],
  };
}

describe('phase 7 runtime config', () => {
  let root: string;
  let transcriptKeyring: string;
  let secretsFile: string;
  let exportRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'phase7-config-'));
    transcriptKeyring = join(root, 'transcript.keys.json');
    secretsFile = join(root, 'secrets.json');
    exportRoot = join(root, 'exports');
    writeFileSync(transcriptKeyring, JSON.stringify(ring()), {
      mode: 0o600,
    });
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const env = (overrides?: Record<string, string | undefined>) => ({
    PHASE7_RUNTIME_ENABLED: 'true',
    TRANSCRIPT_KEYRING_FILE: transcriptKeyring,
    PHASE7_SECRETS_FILE: secretsFile,
    PHASE7_EXPORT_ROOT: exportRoot,
    SMTP_FROM: 'noreply@example.test',
    ...overrides,
  });

  const writeSecrets = (value: unknown): void => {
    writeFileSync(secretsFile, JSON.stringify(value), { mode: 0o600 });
  };

  it('loads a valid api snapshot with operator defaults', () => {
    writeSecrets(validSecrets());
    const config = loadPhase7RuntimeConfig(env(), 'api');
    expect(config.role).toBe('api');
    expect(config.secrets.commitmentKey.toString('base64')).toBe(KEY);
    expect(config.secrets.gemini.modelId).toBe('gemini-2.0-flash');
    expect(config.secrets.providerRoutes).toHaveLength(1);
    expect(config.notificationChannels).toEqual(['IN_APP']);
    expect(config.notificationDispatch).not.toBeNull();
    expect(config.exportMaxBytes).toBe(100 * 1024 * 1024);
    expect(config.exportTtlSeconds).toBe(86_400);
    expect(config.outbox.jobName).toBe('phase7.outbox.v1');
  });

  it('prefers the environment Gemini key over the operator file', () => {
    writeSecrets(validSecrets());
    const config = loadPhase7RuntimeConfig(
      env({ PHASE7_GEMINI_API_KEY: 'env-key' }),
      'api',
    );
    expect(config.secrets.gemini.apiKey).toBe('env-key');
  });

  it('fails closed when the feature flag is not exactly true', () => {
    writeSecrets(validSecrets());
    expect(() =>
      loadPhase7RuntimeConfig(env({ PHASE7_RUNTIME_ENABLED: 'false' }), 'api'),
    ).toThrow();
    expect(() =>
      loadPhase7RuntimeConfig(
        env({ PHASE7_RUNTIME_ENABLED: undefined }),
        'api',
      ),
    ).toThrow();
    expect(() =>
      loadPhase7RuntimeConfig(env({ PHASE7_RUNTIME_ENABLED: 'TRUE' }), 'api'),
    ).toThrow();
  });

  it('fails closed when the export root is missing', () => {
    writeSecrets(validSecrets());
    expect(() =>
      loadPhase7RuntimeConfig(
        env({ PHASE7_EXPORT_ROOT: join(root, 'missing') }),
        'api',
      ),
    ).toThrow();
  });

  it('fails closed for a malformed transcript keyring', () => {
    writeFileSync(transcriptKeyring, JSON.stringify({ activeVersion: 'k9' }), {
      mode: 0o600,
    });
    writeSecrets(validSecrets());
    expect(() => loadPhase7RuntimeConfig(env(), 'api')).toThrow();
  });

  it('fails closed when a ring lacks its active key version', () => {
    writeSecrets(validSecrets());
    writeFileSync(
      secretsFile,
      JSON.stringify({
        ...validSecrets(),
        analysisOutput: { activeVersion: 'k2', keys: { k1: KEY } },
      }),
      { mode: 0o600 },
    );
    expect(() => loadPhase7RuntimeConfig(env(), 'api')).toThrow();
  });

  it('fails closed for a github route with a non-numeric creator id', () => {
    writeSecrets(
      validSecrets({
        providerRoutes: [
          {
            routeId: UUID(1),
            connectionId: UUID(2),
            departmentId: UUID(3),
            destination: 'github',
            targetKey: 'org/repo',
            token: 'token-value',
            creatorId: 'not-a-number',
            correlationKey: KEY,
            timeoutMs: 10000,
            maxRequestBytes: 65536,
            maxResponseBytes: 65536,
            apiVersion: '2022-11-28',
          },
        ],
      }),
    );
    expect(() => loadPhase7RuntimeConfig(env(), 'api')).toThrow();
  });

  it('fails closed for a jira route with a bad email', () => {
    writeSecrets(
      validSecrets({
        providerRoutes: [
          {
            routeId: UUID(1),
            connectionId: UUID(2),
            departmentId: UUID(3),
            destination: 'jira',
            targetKey: 'MEET',
            token: 'token-value',
            creatorId: '123',
            correlationKey: KEY,
            timeoutMs: 10000,
            maxRequestBytes: 65536,
            maxResponseBytes: 65536,
            site: 'example.atlassian.net',
            email: 'not-an-email',
            issueTypeId: '10001',
          },
        ],
      }),
    );
    expect(() => loadPhase7RuntimeConfig(env(), 'api')).toThrow();
  });

  it('accepts an empty provider route list', () => {
    writeSecrets(validSecrets({ providerRoutes: [] }));
    const config = loadPhase7RuntimeConfig(env(), 'worker');
    expect(config.secrets.providerRoutes).toHaveLength(0);
    expect(config.role).toBe('worker');
  });

  it('disables notification dispatch only by explicit opt-out', () => {
    writeSecrets(validSecrets());
    expect(
      loadPhase7RuntimeConfig(
        env({ PHASE7_NOTIFICATION_DISPATCH_ENABLED: 'false' }),
        'api',
      ).notificationDispatch,
    ).toBeNull();
  });

  it('rejects unknown secret file shapes', () => {
    writeFileSync(secretsFile, '[]', { mode: 0o600 });
    expect(() => readPhase7SecretJson(secretsFile)).toThrow();
    writeFileSync(secretsFile, '{"a":1}', { mode: 0o600 });
    expect(() => readPhase7KeyRing(secretsFile)).toThrow();
  });
});
