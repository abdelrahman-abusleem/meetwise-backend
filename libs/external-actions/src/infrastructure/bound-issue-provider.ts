import type { ExecutionProviderBindings } from './external-execution-runtime';
import type { ExecutionSnapshotIdentity } from './postgres-external-execution.store';
import { createHmac } from 'node:crypto';
import type {
  DispatchAttemptOutcome,
  DispatchInstruction,
  ExternalExecutionProviderPort,
  LookupInstruction,
  UnknownLookupOutcome,
} from '../application/external-execution-provider.port';

interface SharedConfig {
  readonly token: string;
  readonly targetKey: string;
  readonly correlationKey: Buffer;
  readonly timeoutMs: number;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
}
export type IssueProviderConfig = SharedConfig &
  (
    | {
        readonly destination: 'github';
        readonly apiVersion: string;
        readonly creatorId: string;
      }
    | {
        readonly destination: 'jira';
        readonly site: string;
        readonly email: string;
        readonly issueTypeId: string;
        readonly creatorId: string;
      }
  );

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPO = /^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/;
const PROJECT = /^[A-Z][A-Z0-9]{1,9}$/;
const NUMBER = /^[1-9][0-9]{0,15}$/;
const SITE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
const INVALID = 'issue-provider-config-invalid';
const UNKNOWN = Object.freeze({ k: 'UNKNOWN_EFFECT' as const });
const UNCERTAIN = Object.freeze({ k: 'UNCERTAIN' as const });

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function bounded(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function string(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= max;
}

function paragraph(text: string) {
  return { type: 'paragraph', content: [{ type: 'text', text }] };
}

// Explicitly bound GitHub/Jira Cloud CREATE adapter. No model-selected host,
// credential, project, issue type or additional fields. Never retry a POST.
export class BoundIssueProvider implements ExternalExecutionProviderPort {
  private readonly config: IssueProviderConfig;
  private readonly base: string;

  constructor(
    config: IssueProviderConfig,
    private readonly transport: typeof fetch = fetch,
  ) {
    if (
      !config ||
      !string(config.token, 8192) ||
      /\s/.test(config.token) ||
      !Buffer.isBuffer(config.correlationKey) ||
      config.correlationKey.length !== 32 ||
      !bounded(config.timeoutMs, 120000) ||
      !bounded(config.maxRequestBytes, 1024 * 1024) ||
      !bounded(config.maxResponseBytes, 8 * 1024 * 1024) ||
      !string(config.creatorId, 256) ||
      typeof transport !== 'function'
    )
      throw new Error(INVALID);
    if (config.destination === 'github') {
      if (
        !REPO.test(config.targetKey) ||
        config.targetKey.endsWith('/.') ||
        config.targetKey.endsWith('/..') ||
        !/^\d{4}-\d{2}-\d{2}$/.test(config.apiVersion) ||
        !NUMBER.test(config.creatorId)
      )
        throw new Error(INVALID);
      this.base = 'https://api.github.com/repos/' + config.targetKey;
    } else if (config.destination === 'jira') {
      if (
        !SITE.test(config.site) ||
        !PROJECT.test(config.targetKey) ||
        !NUMBER.test(config.issueTypeId) ||
        !string(config.email, 254) ||
        !/^[^:\s@]+@[^:\s@]+\.[^:\s@]+$/.test(config.email)
      )
        throw new Error(INVALID);
      this.base = 'https://' + config.site;
    } else {
      throw new Error(INVALID);
    }
    this.config = Object.freeze({
      ...config,
      correlationKey: Buffer.from(config.correlationKey),
    });
  }

  private matches(instruction: LookupInstruction): boolean {
    return (
      !!instruction &&
      UUID.test(instruction.executionId) &&
      instruction.operation === 'CREATE' &&
      instruction.destination === this.config.destination &&
      instruction.targetKey === this.config.targetKey
    );
  }

  private marker(executionId: string): string {
    return (
      'meetwise-execution:' +
      createHmac('sha256', this.config.correlationKey)
        .update(
          JSON.stringify([
            'meetwise-issue-v1',
            this.base,
            this.config.targetKey,
            executionId,
          ]),
        )
        .digest('hex')
    );
  }

  private label(marker: string): string {
    return 'mw-' + marker.slice('meetwise-execution:'.length);
  }

  private async request(path: string, body?: string) {
    const config = this.config;
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
    };
    if (config.destination === 'github') {
      headers.authorization = 'Bearer ' + config.token;
      headers['x-github-api-version'] = config.apiVersion;
      headers.accept = 'application/vnd.github+json';
    } else {
      headers.authorization =
        'Basic ' +
        Buffer.from(config.email + ':' + config.token).toString('base64');
    }
    const signal = AbortSignal.timeout(config.timeoutMs);
    const response = await this.transport(this.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, data: null };
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('issue-response-unavailable');
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > config.maxResponseBytes)
          throw new Error('issue-response-unavailable');
        chunks.push(Buffer.from(part.value));
      }
      signal.throwIfAborted();
      const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return { status: response.status, data };
    } catch {
      await reader.cancel().catch(() => undefined);
      throw new Error('issue-response-unavailable');
    } finally {
      reader.releaseLock();
    }
  }

  private githubRef(data: unknown, marker: string) {
    const row = record(data);
    const creator = record(row?.user);
    if (
      !row ||
      !Number.isSafeInteger(row.number) ||
      typeof row.number !== 'number' ||
      row.number < 1 ||
      Object.hasOwn(row, 'pull_request') ||
      typeof row.body !== 'string' ||
      !row.body.split('\n').includes(marker) ||
      typeof creator?.id !== 'number' ||
      String(creator.id) !== this.config.creatorId
    )
      return null;
    const externalId = String(row.number);
    const externalUrl =
      'https://github.com/' + this.config.targetKey + '/issues/' + externalId;
    if (row.html_url !== externalUrl) return null;
    return { externalId, externalUrl };
  }

  private jiraRef(data: unknown) {
    const row = record(data);
    if (
      !row ||
      typeof row.id !== 'string' ||
      !NUMBER.test(row.id) ||
      typeof row.key !== 'string' ||
      !row.key.startsWith(this.config.targetKey + '-') ||
      !NUMBER.test(row.key.slice(this.config.targetKey.length + 1))
    )
      return null;
    return { externalId: row.id, externalUrl: this.base + '/browse/' + row.key };
  }

  async executeDispatch(
    instruction: DispatchInstruction,
  ): Promise<DispatchAttemptOutcome> {
    if (
      !this.matches(instruction) ||
      !UUID.test(instruction.approvedSnapshotId)
    )
      return { k: 'PERMANENT_DENIED', reason: 'route-mismatch' };
    const payload = record(instruction.approvedPayload);
    if (
      !payload ||
      Object.keys(payload).length !== 2 ||
      !string(payload.title, 200) ||
      !string(payload.body, 30000) ||
      payload.body.includes('meetwise-execution:')
    )
      return { k: 'PERMANENT_DENIED', reason: 'approved-payload-invalid' };
    const marker = this.marker(instruction.executionId);
    const config = this.config;
    const body = JSON.stringify(
      config.destination === 'github'
        ? { title: payload.title, body: payload.body + '\n\n' + marker }
        : {
            fields: {
              project: { key: config.targetKey },
              issuetype: { id: config.issueTypeId },
              summary: payload.title,
              description: {
                type: 'doc',
                version: 1,
                content: [
                  ...payload.body
                    .split(/\r?\n/)
                    .filter(Boolean)
                    .map(paragraph),
                  paragraph(marker),
                ],
              },
              labels: [this.label(marker)],
            },
          },
    );
    if (Buffer.byteLength(body, 'utf8') > config.maxRequestBytes)
      return { k: 'PERMANENT_DENIED', reason: 'approved-payload-too-large' };
    try {
      const response = await this.request(
        config.destination === 'github' ? '/issues' : '/rest/api/3/issue',
        body,
      );
      // Even HTTP errors may be observed after a remote write. No status alone
      // grants a retry, and an invalid success response remains ambiguous.
      if (response.status !== 201) return UNKNOWN;
      const ref =
        config.destination === 'github'
          ? this.githubRef(response.data, marker)
          : this.jiraRef(response.data);
      return ref ? { k: 'CONFIRMED', ...ref } : UNKNOWN;
    } catch {
      return UNKNOWN;
    }
  }

  async lookupExternalByCorrelation(
    instruction: LookupInstruction,
  ): Promise<UnknownLookupOutcome> {
    if (!this.matches(instruction)) return UNCERTAIN;
    const marker = this.marker(instruction.executionId);
    const config = this.config;
    try {
      if (config.destination === 'github') {
        const response = await this.request(
          '/issues?state=all&per_page=100&page=1',
        );
        if (
          response.status !== 200 ||
          !Array.isArray(response.data) ||
          response.data.length >= 100
        )
          return UNCERTAIN;
        const matches = (response.data as unknown[])
          .map((row) => this.githubRef(row, marker))
          .filter((ref) => ref !== null);
        return matches.length === 1 && matches[0]
          ? { k: 'FOUND', ...matches[0] }
          : UNCERTAIN;
      }
      const response = await this.request(
        '/rest/api/3/search/jql',
        JSON.stringify({
          jql:
            'project = "' +
            config.targetKey +
            '" AND labels = "' +
            this.label(marker) +
            '"',
          fields: ['description', 'labels', 'creator', 'project'],
          maxResults: 100,
        }),
      );
      const root = record(response.data);
      if (
        response.status !== 200 ||
        !root ||
        root.isLast !== true ||
        !Array.isArray(root.issues)
      )
        return UNCERTAIN;
      const matches = [];
      for (const value of root.issues as unknown[]) {
        const issue = record(value);
        const fields = record(issue?.fields);
        const creator = record(fields?.creator);
        const project = record(fields?.project);
        const description = record(fields?.description);
        const blocks = description?.content;
        if (
          creator?.accountId !== config.creatorId ||
          project?.key !== config.targetKey ||
          !Array.isArray(fields?.labels) ||
          !fields.labels.includes(this.label(marker)) ||
          !Array.isArray(blocks) ||
          !blocks.some((value: unknown) => {
            const block = record(value);
            return (
              block?.type === 'paragraph' &&
              Array.isArray(block.content) &&
              block.content.length === 1 &&
              record(block.content[0])?.text === marker
            );
          })
        )
          continue;
        const ref = this.jiraRef(issue);
        if (ref) matches.push(ref);
      }
      return matches.length === 1 && matches[0]
        ? { k: 'FOUND', ...matches[0] }
        : UNCERTAIN;
    } catch {
      return UNCERTAIN;
    }
  }
}

export interface IssueRouteBinding {
  readonly routeId: string;
  readonly connectionId: string;
  readonly departmentId: string;
  readonly config: IssueProviderConfig;
}

// Deployment-owned binding inventory. A stored route cannot silently use a
// different connection's credentials even if both target the same project.
export class BoundIssueProviderRegistry implements ExecutionProviderBindings {
  private readonly routes = new Map<
    string,
    Readonly<{
      connectionId: string;
      departmentId: string;
      destination: 'github' | 'jira';
      targetKey: string;
      provider: BoundIssueProvider;
    }>
  >();

  constructor(
    bindings: readonly IssueRouteBinding[],
    transport: typeof fetch = fetch,
  ) {
    if (!Array.isArray(bindings) || bindings.length > 1000)
      throw new Error(INVALID);
    for (const binding of bindings as readonly IssueRouteBinding[]) {
      if (
        !binding ||
        !UUID.test(binding.routeId) ||
        !UUID.test(binding.connectionId) ||
        !UUID.test(binding.departmentId) ||
        this.routes.has(binding.routeId)
      )
        throw new Error(INVALID);
      const provider = new BoundIssueProvider(binding.config, transport);
      this.routes.set(
        binding.routeId,
        Object.freeze({
          connectionId: binding.connectionId,
          departmentId: binding.departmentId,
          destination: binding.config.destination,
          targetKey: binding.config.targetKey,
          provider,
        }),
      );
    }
  }

  select(identity: ExecutionSnapshotIdentity): BoundIssueProvider | null {
    if (!identity) return null;
    const route = this.routes.get(identity.routeId);
    return route &&
      route.connectionId === identity.connectionId &&
      route.departmentId === identity.departmentId &&
      route.destination === identity.destination &&
      route.targetKey === identity.targetKey
      ? route.provider
      : null;
  }
}
