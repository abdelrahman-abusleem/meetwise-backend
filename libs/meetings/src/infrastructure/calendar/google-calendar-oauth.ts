import { createHash } from 'node:crypto';
import { decrypt, encrypt } from '../envelope-crypto';
import type { Phase7KeyRing } from '../nest/phase7-runtime-config';

export const GOOGLE_CALENDAR_SCOPE =
  'https://www.googleapis.com/auth/calendar.events.readonly';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
type SecretPurpose = 'cursor' | 'refresh' | 'pkce';

export interface GoogleCalendarConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly keyring: Phase7KeyRing;
}

export class GoogleCalendarSecretCipher {
  constructor(private readonly keyring: Phase7KeyRing) {}

  seal(value: string, purpose: SecretPurpose, identity: string): string {
    const version = this.keyring.activeVersion;
    const key = this.keyring.keys[version];
    if (!key) throw new Error('calendar-key-unavailable');
    const associated = Buffer.from(
      JSON.stringify([version, purpose, identity]),
    );
    const encrypted = encrypt(
      Buffer.from(value),
      Buffer.from(key, 'base64'),
      associated,
    );
    return JSON.stringify({ version, ...encrypted });
  }

  open(value: string, purpose: SecretPurpose, identity: string): string {
    try {
      const raw: unknown = JSON.parse(value);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error();
      const envelope: Record<string, unknown> = Object.fromEntries(
        Object.entries(raw),
      );
      const version = envelope.version;
      if (
        typeof version !== 'string' ||
        !Object.hasOwn(this.keyring.keys, version)
      )
        throw new Error();
      const key = this.keyring.keys[version];
      if (!key) throw new Error();
      const associated = Buffer.from(
        JSON.stringify([version, purpose, identity]),
      );
      return decrypt(
        envelope.ciphertext,
        envelope.nonce,
        envelope.tag,
        Buffer.from(key, 'base64'),
        associated,
      ).toString('utf8');
    } catch {
      throw new Error('calendar-secret-unavailable');
    }
  }
}

function token(value: unknown): string {
  if (typeof value !== 'string' || !/^[!-~]{1,8192}$/.test(value))
    throw new Error('calendar-provider-invalid-response');
  return value;
}

export async function readCalendarJson(
  response: Response,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const body = response.body?.getReader();
  if (!body) throw new Error('calendar-provider-invalid-response');
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await body.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error();
      chunks.push(value);
    }
    const raw: unknown = JSON.parse(
      Buffer.concat(chunks, bytes).toString('utf8'),
    );
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error();
    return Object.fromEntries(Object.entries(raw));
  } catch {
    void body.cancel().catch(() => undefined);
    throw new Error('calendar-provider-invalid-response');
  } finally {
    body.releaseLock();
  }
}

export class GoogleCalendarGrantRevoked extends Error {}

export class GoogleCalendarOAuth {
  constructor(
    private readonly config: GoogleCalendarConfig,
    private readonly request: typeof fetch = fetch,
  ) {}

  authorizationUrl(state: string, verifier: string): string {
    const url = new URL(GOOGLE_AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      scope: GOOGLE_CALENDAR_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return url.toString();
  }

  async authorize(code: string, verifier: string): Promise<string> {
    const result = await this.fetchToken({
      code,
      code_verifier: verifier,
      redirect_uri: this.config.redirectUri,
      grant_type: 'authorization_code',
    });
    if (result.scope !== GOOGLE_CALENDAR_SCOPE)
      throw new Error('calendar-authorization-unavailable');
    return token(result.refresh_token);
  }

  async accessToken(refreshToken: string): Promise<string> {
    const result = await this.fetchToken({
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    if (
      (result.scope !== undefined && result.scope !== GOOGLE_CALENDAR_SCOPE) ||
      typeof result.token_type !== 'string' ||
      result.token_type.toLowerCase() !== 'bearer'
    )
      throw new Error('calendar-authorization-unavailable');
    return token(result.access_token);
  }

  private async fetchToken(
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.request(GOOGLE_TOKEN_URL, {
        body: new URLSearchParams({
          ...params,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }),
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error('calendar-provider-unavailable');
    }
    if (!response.ok) {
      // A 400 invalid_grant indicates a revoked/expired consent or code.
      if (response.status === 400) {
        const error = await readCalendarJson(response, 32_768);
        if (
          error.error === 'invalid_grant' &&
          params.grant_type === 'refresh_token'
        )
          throw new GoogleCalendarGrantRevoked(
            'calendar-authorization-unavailable',
          );
        if (error.error === 'invalid_grant')
          throw new Error('calendar-authorization-unavailable');
      }
      throw new Error('calendar-provider-unavailable');
    }
    return readCalendarJson(response, 32_768);
  }
}
