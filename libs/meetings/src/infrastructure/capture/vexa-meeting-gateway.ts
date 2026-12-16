import type { BotJoinDispatchPayload } from '../../application/bot-join-provider.port';

export interface VexaGatewayConfig {
  readonly baseUrl: string;
  readonly botToken: string;
  readonly transcriptToken: string;
  readonly botName: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxSegments: number;
  readonly maxTranscriptTextBytes: number;
}
export interface VexaStartIdentity extends BotJoinDispatchPayload {
  readonly nativeMeetingId: string;
}
export interface VexaBoundSession {
  readonly meetingId: string;
  readonly botSessionId: string;
  readonly attempt: number;
  readonly nativeMeetingId: string;
  readonly providerMeetingId: number;
}
export interface VexaCaptureAdmission {
  // Must atomically consume a durable one-shot dispatch claim, rechecking
  // the exact session/generation, consent and provider binding. A lost POST
  // response does not allow another claim. No default admission is supplied.
  consumeStart(identity: VexaStartIdentity): Promise<boolean>;
  // Revalidate persisted provider ID, account and current permitted purpose.
  authorizeRead(
    session: VexaBoundSession,
    purpose: 'STATUS' | 'TRANSCRIPT',
  ): Promise<boolean>;
  // Revalidate that a durable stop command exists on this connection before
  // issuing DELETE /bots/google_meet/:id.
  authorizeStop?(
    target: Readonly<{ nativeMeetingId: string }>,
  ): Promise<boolean>;
}
type Observation =
  | 'JOINING'
  | 'WAITING_FOR_HOST'
  | 'ADMITTED'
  | 'STOPPING'
  | 'COMPLETED'
  | 'FAILED';
export type VexaStartResult =
  | Readonly<{
      kind: 'ACCEPTED';
      session: VexaBoundSession;
      observation: Observation;
    }>
  | Readonly<{ kind: 'REFUSED' | 'UNKNOWN' }>;
export interface VexaSegmentCandidate {
  readonly providerSegmentId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly speakerLabel: string | null;
  readonly language: string | null;
}
export type VexaTranscriptCandidate =
  | Readonly<{
      kind: 'CANDIDATE';
      session: VexaBoundSession;
      segments: readonly VexaSegmentCandidate[];
    }>
  | Readonly<{ kind: 'UNAVAILABLE' }>;

export type VexaStopResult =
  | Readonly<{ kind: 'STOPPED' | 'ALREADY_ABSENT' | 'UNKNOWN' }>
  | Readonly<{ kind: 'FAILED'; code: string }>;

export type VexaReconcileResult =
  | Readonly<{
      kind: 'FOUND_BOUND';
      providerMeetingId: number;
      observation: Observation;
    }>
  | Readonly<{ kind: 'CONFIRMED_ABSENT' | 'UNCERTAIN' }>;

const INVALID = 'vexa-gateway-invalid';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const NATIVE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
const UNKNOWN = Object.freeze({ kind: 'UNKNOWN' as const });
const REFUSED = Object.freeze({ kind: 'REFUSED' as const });
const UNAVAILABLE = Object.freeze({ kind: 'UNAVAILABLE' as const });
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function positive(value: unknown, limit: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= limit
  );
}
function text(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    Buffer.byteLength(value, 'utf8') <= limit
  );
}
function token(value: unknown): value is string {
  return text(value, 8192) && /^[\x21-\x7e]+$/.test(value);
}
function base(value: string): string {
  const url = new URL(value);
  if (
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error(INVALID);
  return url.origin;
}
export function vexaNativeMeetingId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 256) return null;
  const match =
    /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/.exec(value);
  return match?.[1] ?? null;
}
function observation(status: unknown): Observation | null {
  switch (status) {
    case 'requested':
    case 'joining':
    case 'connecting':
      return 'JOINING';
    case 'awaiting_admission':
      return 'WAITING_FOR_HOST';
    case 'active':
      return 'ADMITTED';
    case 'stopping':
      return 'STOPPING';
    case 'completed':
      return 'COMPLETED';
    case 'failed':
      return 'FAILED';
    default:
      return null;
  }
}
function validBinding(session: VexaBoundSession): boolean {
  return (
    !!session &&
    UUID.test(session.meetingId) &&
    UUID.test(session.botSessionId) &&
    positive(session.attempt, 2147483647) &&
    NATIVE.test(session.nativeMeetingId) &&
    positive(session.providerMeetingId, Number.MAX_SAFE_INTEGER)
  );
}
function exactRecord(
  row: Record<string, unknown> | null,
  session: VexaBoundSession,
): boolean {
  return (
    row?.id === session.providerMeetingId &&
    row.platform === 'google_meet' &&
    row.native_meeting_id === session.nativeMeetingId
  );
}
function millis(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    return null;
  const result = Math.round(value * 1000);
  return Number.isSafeInteger(result) ? result : null;
}

// REST candidate for the documented Vexa record-ID API. Do not wire this to
// the legacy observation-only BotJoinProviderPort: that port drops the
// provider record ID. Deployment requires a separately verified admission
// implementation, provider version, encrypted inbox and completion proof.
export class VexaMeetingGateway {
  private readonly config: VexaGatewayConfig;
  private readonly origin: string;

  constructor(
    config: VexaGatewayConfig,
    private readonly admission: VexaCaptureAdmission,
    private readonly transport: typeof fetch = fetch,
  ) {
    if (
      !config ||
      !token(config.botToken) ||
      !token(config.transcriptToken) ||
      !text(config.botName, 80) ||
      !positive(config.timeoutMs, 120000) ||
      !positive(config.maxResponseBytes, 16 * 1024 * 1024) ||
      !positive(config.maxSegments, 10000) ||
      !positive(config.maxTranscriptTextBytes, config.maxResponseBytes) ||
      typeof admission?.consumeStart !== 'function' ||
      typeof admission.authorizeRead !== 'function' ||
      typeof transport !== 'function'
    )
      throw new Error(INVALID);
    try {
      this.origin = base(config.baseUrl);
    } catch {
      throw new Error(INVALID);
    }
    this.config = Object.freeze({ ...config });
  }

  private async request(
    path: string,
    scope: 'BOT' | 'TRANSCRIPT',
    body?: string,
    methodOverride?: 'GET' | 'POST' | 'DELETE',
  ): Promise<{
    status: number;
    row: Record<string, unknown> | null;
    raw?: unknown;
  }> {
    const signal = AbortSignal.timeout(this.config.timeoutMs);
    const method = methodOverride ?? (body === undefined ? 'GET' : 'POST');
    const response = await this.transport(this.origin + path, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        'x-api-key':
          scope === 'BOT' ? this.config.botToken : this.config.transcriptToken,
      },
      ...(body === undefined ? {} : { body }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status, row: null };
    }
    if (response.status === 204) {
      await response.body?.cancel();
      return { status: 204, row: null };
    }
    const reader = response.body?.getReader();
    if (!reader) {
      if (method === 'DELETE') return { status: response.status, row: null };
      throw new Error(INVALID);
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    try {
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > this.config.maxResponseBytes) throw new Error(INVALID);
        chunks.push(Buffer.from(chunk.value));
      }
      signal.throwIfAborted();
      if (bytes === 0 && method === 'DELETE') {
        return { status: response.status, row: null };
      }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return { status: response.status, row: object(value), raw: value };
    } catch {
      await reader.cancel().catch(() => undefined);
      throw new Error(INVALID);
    } finally {
      reader.releaseLock();
    }
  }

  async start(input: BotJoinDispatchPayload): Promise<VexaStartResult> {
    const nativeMeetingId = vexaNativeMeetingId(input?.joinUrl);
    if (
      !input ||
      !nativeMeetingId ||
      !UUID.test(input.meetingId) ||
      !UUID.test(input.botSessionId) ||
      !positive(input.attempt, 2147483647) ||
      !token(input.idempotencyKey)
    )
      return REFUSED;
    const identity = Object.freeze({
      meetingId: input.meetingId,
      botSessionId: input.botSessionId,
      attempt: input.attempt,
      idempotencyKey: input.idempotencyKey,
      joinUrl: input.joinUrl,
      nativeMeetingId,
    });
    // Do not catch a local claim failure as a remote response. The caller
    // must reconcile its own durable state; no request has been sent here.
    if ((await this.admission.consumeStart(identity)) !== true) return REFUSED;
    try {
      const response = await this.request(
        '/bots',
        'BOT',
        JSON.stringify({
          platform: 'google_meet',
          native_meeting_id: nativeMeetingId,
          bot_name: this.config.botName,
          task: 'transcribe',
          transcribe_enabled: true,
          recording_enabled: false,
          voice_agent_enabled: false,
        }),
      );
      const row = response.row;
      const state = observation(row?.status);
      if (
        response.status !== 201 ||
        !row ||
        !positive(row.id, Number.MAX_SAFE_INTEGER) ||
        row.platform !== 'google_meet' ||
        row.native_meeting_id !== nativeMeetingId ||
        !state ||
        state === 'COMPLETED' ||
        state === 'FAILED' ||
        state === 'STOPPING'
      )
        return UNKNOWN;
      return Object.freeze({
        kind: 'ACCEPTED',
        session: Object.freeze({
          meetingId: identity.meetingId,
          botSessionId: identity.botSessionId,
          attempt: identity.attempt,
          nativeMeetingId,
          providerMeetingId: row.id,
        }),
        observation: state,
      });
    } catch {
      // An ambiguous effect, including conflict, is never retry permission.
      return UNKNOWN;
    }
  }

  async observe(session: VexaBoundSession): Promise<Observation | 'UNCERTAIN'> {
    if (!validBinding(session)) return 'UNCERTAIN';
    const binding = Object.freeze({ ...session });
    if ((await this.admission.authorizeRead(binding, 'STATUS')) !== true)
      return 'UNCERTAIN';
    try {
      const response = await this.request(
        '/meetings/' + binding.providerMeetingId,
        'TRANSCRIPT',
      );
      if (
        response.status !== 200 ||
        !exactRecord(response.row, binding) ||
        (await this.admission.authorizeRead(binding, 'STATUS')) !== true
      )
        return 'UNCERTAIN';
      return observation(response.row?.status) ?? 'UNCERTAIN';
    } catch {
      return 'UNCERTAIN';
    }
  }

  // A completed provider response is still a candidate, not proof that
  // capture was complete. Mutable/live segments are never finalized here.
  async readCompletedCandidate(
    session: VexaBoundSession,
  ): Promise<VexaTranscriptCandidate> {
    if (!validBinding(session)) return UNAVAILABLE;
    const binding = Object.freeze({ ...session });
    if ((await this.admission.authorizeRead(binding, 'TRANSCRIPT')) !== true)
      return UNAVAILABLE;
    try {
      const response = await this.request(
        '/transcripts/by-id/' + binding.providerMeetingId,
        'TRANSCRIPT',
      );
      const row = response.row;
      if (
        response.status !== 200 ||
        !exactRecord(row, binding) ||
        row?.status !== 'completed' ||
        !Array.isArray(row.segments) ||
        !row.segments.length ||
        row.segments.length > this.config.maxSegments
      )
        return UNAVAILABLE;
      const seen = new Set<string>();
      const segments: VexaSegmentCandidate[] = [];
      let textBytes = 0;
      for (const raw of row.segments as unknown[]) {
        const segment = object(raw);
        if (
          !segment ||
          segment.completed !== true ||
          !text(segment.segment_id, 256) ||
          seen.has(segment.segment_id) ||
          !text(segment.text, this.config.maxTranscriptTextBytes)
        )
          return UNAVAILABLE;
        const startMs = millis(segment.start);
        const endMs = millis(segment.end);
        if (startMs === null || endMs === null || endMs < startMs)
          return UNAVAILABLE;
        textBytes += Buffer.byteLength(segment.text, 'utf8');
        if (textBytes > this.config.maxTranscriptTextBytes) return UNAVAILABLE;
        seen.add(segment.segment_id);
        segments.push(
          Object.freeze({
            providerSegmentId: segment.segment_id,
            startMs,
            endMs,
            text: segment.text,
            speakerLabel: text(segment.speaker, 256) ? segment.speaker : null,
            language: text(segment.language, 32) ? segment.language : null,
          }),
        );
      }
      segments.sort(
        (left, right) =>
          left.startMs - right.startMs ||
          left.endMs - right.endMs ||
          left.providerSegmentId.localeCompare(right.providerSegmentId),
      );
      if ((await this.admission.authorizeRead(binding, 'TRANSCRIPT')) !== true)
        return UNAVAILABLE;
      return Object.freeze({
        kind: 'CANDIDATE',
        session: binding,
        segments: Object.freeze(segments),
      });
    } catch {
      return UNAVAILABLE;
    }
  }

  /**
   * Issues verified Vexa stop endpoint: DELETE /bots/google_meet/{native_meeting_id}.
   * Never fabricates a stop outcome on network/5xx errors (returns UNKNOWN).
   */
  async stop(
    target: Readonly<{ nativeMeetingId: string }>,
  ): Promise<VexaStopResult> {
    if (!target || !NATIVE.test(target.nativeMeetingId)) {
      return Object.freeze({ kind: 'FAILED' as const, code: 'INVALID_TARGET' });
    }
    if (
      typeof this.admission.authorizeStop !== 'function' ||
      (await this.admission.authorizeStop({
        nativeMeetingId: target.nativeMeetingId,
      })) !== true
    ) {
      return Object.freeze({
        kind: 'FAILED' as const,
        code: 'STOP_NOT_AUTHORIZED',
      });
    }
    try {
      const response = await this.request(
        '/bots/google_meet/' + target.nativeMeetingId,
        'BOT',
        undefined,
        'DELETE',
      );
      if (
        response.status === 200 ||
        response.status === 202 ||
        response.status === 204
      )
        return Object.freeze({ kind: 'STOPPED' as const });
      if (response.status === 404)
        return Object.freeze({ kind: 'ALREADY_ABSENT' as const });
      // P0-5: 401/403 may be temporary credential rotation; return UNKNOWN so
      // the stop command remains retryable instead of permanently abandoned.
      if (response.status === 400 || response.status === 422)
        return Object.freeze({
          kind: 'FAILED' as const,
          code: 'HTTP_' + response.status,
        });
      return UNKNOWN;
    } catch {
      return UNKNOWN;
    }
  }

  /**
   * Read-only reconciliation for UNKNOWN start dispatches via GET /meetings.
   * Guards against reused meeting links and truncated/paginated responses:
   * fails closed to UNCERTAIN on any pagination indicator or malformed
   * matching entry (missing/invalid id, timestamp, or status).
   */
  async reconcileUnknown(
    target: Readonly<{ nativeMeetingId: string; claimedAt: Date }>,
  ): Promise<VexaReconcileResult> {
    if (
      !target ||
      !NATIVE.test(target.nativeMeetingId) ||
      !(target.claimedAt instanceof Date) ||
      !Number.isFinite(target.claimedAt.getTime())
    ) {
      return Object.freeze({ kind: 'UNCERTAIN' as const });
    }
    try {
      const response = await this.request('/meetings', 'TRANSCRIPT');
      if (response.status !== 200)
        return Object.freeze({ kind: 'UNCERTAIN' as const });
      if (
        response.row &&
        (Boolean(response.row.next_cursor) ||
          Boolean(response.row.nextCursor) ||
          Boolean(response.row.has_more) ||
          Boolean(response.row.hasMore) ||
          Boolean(response.row.next) ||
          Boolean(response.row.next_page) ||
          Boolean(response.row.cursor))
      ) {
        return Object.freeze({ kind: 'UNCERTAIN' as const });
      }
      const rawList = Array.isArray(response.raw)
        ? response.raw
        : Array.isArray(response.row?.meetings)
          ? (response.row.meetings as unknown[])
          : null;
      if (!rawList) return Object.freeze({ kind: 'UNCERTAIN' as const });
      const floorMs = target.claimedAt.getTime() - 60_000;
      const matches: { id: number; state: Observation }[] = [];
      for (const item of rawList) {
        const entry = object(item);
        if (!entry) return Object.freeze({ kind: 'UNCERTAIN' as const });
        if (
          entry.platform !== 'google_meet' ||
          entry.native_meeting_id !== target.nativeMeetingId
        )
          continue;
        // P0-4: Any matching google_meet + native_meeting_id entry MUST have a
        // valid positive id, valid ISO timestamp, and valid status; otherwise
        // fail closed to UNCERTAIN instead of bypassing the reuse guard.
        if (!positive(entry.id, Number.MAX_SAFE_INTEGER))
          return Object.freeze({ kind: 'UNCERTAIN' as const });
        const tsRaw =
          typeof entry.created_at === 'string'
            ? entry.created_at
            : typeof entry.start_time === 'string'
              ? entry.start_time
              : null;
        if (tsRaw === null)
          return Object.freeze({ kind: 'UNCERTAIN' as const });
        const parsedMs = Date.parse(tsRaw);
        if (!Number.isFinite(parsedMs))
          return Object.freeze({ kind: 'UNCERTAIN' as const });
        if (parsedMs < floorMs) continue;
        const state = observation(entry.status);
        if (!state) return Object.freeze({ kind: 'UNCERTAIN' as const });
        matches.push({ id: entry.id, state });
      }
      if (matches.length === 0)
        return Object.freeze({ kind: 'CONFIRMED_ABSENT' as const });
      const [unique] = matches;
      if (matches.length === 1 && unique) {
        return Object.freeze({
          kind: 'FOUND_BOUND' as const,
          providerMeetingId: unique.id,
          observation: unique.state,
        });
      }
      return Object.freeze({ kind: 'UNCERTAIN' as const });
    } catch {
      return Object.freeze({ kind: 'UNCERTAIN' as const });
    }
  }
}
