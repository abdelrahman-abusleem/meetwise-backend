import { createHmac, timingSafeEqual } from 'node:crypto';
import { TextDecoder } from 'node:util';

const INVALID = 'vexa-webhook-verifier-invalid';
const REJECTED = Object.freeze({ kind: 'REJECTED' as const });
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type VerifiedWebhook = Readonly<{
  kind: 'VERIFIED';
  connectionId: string;
  signedAtSeconds: number;
  eventType: string;
  // Only a trusted ingress boundary may use the decoded event. Do not log it.
  payload: Readonly<Record<string, unknown>>;
}>;
export type VexaWebhookVerification =
  | VerifiedWebhook
  | Readonly<{ kind: 'REJECTED' }>;

// One verifier per configured provider connection. Only the documented
// timestamped raw-body signature is accepted; legacy Bearer auth is not a
// substitute. Authenticity does not establish capture completeness,
// authorization, or durable replay protection.
export class VexaWebhookSignatureVerifier {
  private readonly secret: Buffer;

  constructor(
    private readonly connectionId: string,
    secret: Buffer,
    private readonly replayWindowSeconds: number,
    private readonly maxBodyBytes: number,
  ) {
    if (
      !UUID.test(connectionId) ||
      !Buffer.isBuffer(secret) ||
      secret.length < 32 ||
      secret.length > 1024 ||
      !Number.isSafeInteger(replayWindowSeconds) ||
      replayWindowSeconds < 1 ||
      replayWindowSeconds > 900 ||
      !Number.isSafeInteger(maxBodyBytes) ||
      maxBodyBytes < 1 ||
      maxBodyBytes > 2 * 1024 * 1024
    )
      throw new Error(INVALID);
    this.secret = Buffer.from(secret);
  }

  verify(
    rawBody: unknown,
    signature: unknown,
    timestamp: unknown,
    nowSeconds: number,
  ): VexaWebhookVerification {
    if (
      !Buffer.isBuffer(rawBody) ||
      rawBody.length < 1 ||
      rawBody.length > this.maxBodyBytes ||
      typeof signature !== 'string' ||
      !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      typeof timestamp !== 'string' ||
      !/^[1-9][0-9]{0,15}$/.test(timestamp) ||
      !Number.isSafeInteger(nowSeconds) ||
      nowSeconds < 1
    )
      return REJECTED;
    const signedAtSeconds = Number(timestamp);
    if (
      !Number.isSafeInteger(signedAtSeconds) ||
      Math.abs(nowSeconds - signedAtSeconds) > this.replayWindowSeconds
    )
      return REJECTED;
    const digest = createHmac('sha256', this.secret)
      .update(timestamp + '.', 'ascii')
      .update(rawBody)
      .digest();
    if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), 'hex')))
      return REJECTED;
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const value: unknown = JSON.parse(decoder.decode(rawBody));
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return REJECTED;
      const payload = value as Record<string, unknown>;
      if (
        typeof payload.event_type !== 'string' ||
        ![
          'meeting.status_change',
          'meeting.started',
          'meeting.completed',
          'bot.failed',
        ].includes(payload.event_type)
      )
        return REJECTED;
      return Object.freeze({
        kind: 'VERIFIED',
        connectionId: this.connectionId,
        signedAtSeconds,
        eventType: payload.event_type,
        payload: Object.freeze(payload),
      });
    } catch {
      return REJECTED;
    }
  }
}
