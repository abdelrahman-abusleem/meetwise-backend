import { randomBytes } from 'node:crypto';
import { decrypt, encrypt } from '../envelope-crypto';
export interface ReviewRejectionIdentity {
  readonly itemId: string;
  readonly actorId: string;
  readonly expectedVersion: number;
  readonly reasonRef: string;
}

export interface ReviewRejectionKeys {
  activeVersion(): string;
  keyFor(version: string): Buffer | undefined;
}

export interface ReviewRejectionCiphertext {
  readonly version: 1;
  readonly keyVersion: string;
  readonly nonce: string;
  readonly tag: string;
  readonly ciphertext: string;
  readonly wrapNonce: string;
  readonly wrapTag: string;
  readonly wrappedKey: string;
}

const fields = [
  'version',
  'keyVersion',
  'nonce',
  'tag',
  'ciphertext',
  'wrapNonce',
  'wrapTag',
  'wrappedKey',
];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KEY_VERSION = /^[a-zA-Z0-9_.-]{1,128}$/;
const UNAVAILABLE = 'review-rejection-content-unavailable';

export function requireRejectionBinding(
  binding: ReviewRejectionIdentity,
): void {
  if (
    !binding ||
    ![binding.itemId, binding.actorId, binding.reasonRef].every(
      (id) => typeof id === 'string' && UUID.test(id),
    ) ||
    !Number.isSafeInteger(binding.expectedVersion) ||
    binding.expectedVersion < 0 ||
    binding.expectedVersion > 2147483647
  )
    throw new Error(UNAVAILABLE);
}

function aad(
  binding: ReviewRejectionIdentity,
  keyVersion: string,
  layer: 'data' | 'key',
): Buffer {
  requireRejectionBinding(binding);
  return Buffer.from(
    JSON.stringify([
      'meetwise-review-rejection',
      1,
      binding.itemId,
      binding.actorId,
      binding.expectedVersion,
      binding.reasonRef,
      keyVersion,
      layer,
    ]),
  );
}

// Provide a locally preloaded key ring from outside the database. No
// network I/O, default key, or automatic retention policy is introduced.
export class ReviewRejectionEnvelope {
  constructor(
    private readonly keys: ReviewRejectionKeys,
    private readonly maxBytes: number,
  ) {
    if (
      !keys ||
      typeof keys.activeVersion !== 'function' ||
      typeof keys.keyFor !== 'function' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0
    )
      throw new Error(UNAVAILABLE);
  }

  seal(
    reason: string,
    binding: ReviewRejectionIdentity,
  ): ReviewRejectionCiphertext {
    let dek: Buffer | undefined;
    let plaintext: Buffer | undefined;
    try {
      requireRejectionBinding(binding);
      if (!this.validReason(reason)) throw new Error();
      const keyVersion = this.keys.activeVersion();
      const kek = this.key(keyVersion);
      dek = randomBytes(32);
      plaintext = Buffer.from(reason, 'utf8');
      const encrypted = encrypt(
        plaintext,
        dek,
        aad(binding, keyVersion, 'data'),
      );
      const wrapped = encrypt(dek, kek, aad(binding, keyVersion, 'key'));
      return Object.freeze({
        version: 1,
        keyVersion,
        ...encrypted,
        wrapNonce: wrapped.nonce,
        wrapTag: wrapped.tag,
        wrappedKey: wrapped.ciphertext,
      });
    } catch {
      throw new Error(UNAVAILABLE);
    } finally {
      dek?.fill(0);
      plaintext?.fill(0);
    }
  }

  open(value: unknown, binding: ReviewRejectionIdentity): string {
    let dek: Buffer | undefined;
    let plaintext: Buffer | undefined;
    try {
      requireRejectionBinding(binding);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error();
      const input = value as Record<string, unknown>;
      if (
        Object.keys(input).length !== fields.length ||
        !fields.every((name) => Object.hasOwn(input, name)) ||
        input.version !== 1 ||
        typeof input.keyVersion !== 'string' ||
        typeof input.ciphertext !== 'string' ||
        input.ciphertext.length > Math.ceil(this.maxBytes / 3) * 4
      )
        throw new Error();
      const keyVersion = input.keyVersion;
      dek = decrypt(
        input.wrappedKey,
        input.wrapNonce,
        input.wrapTag,
        this.key(keyVersion),
        aad(binding, keyVersion, 'key'),
      );
      if (dek.length !== 32) throw new Error();
      plaintext = decrypt(
        input.ciphertext,
        input.nonce,
        input.tag,
        dek,
        aad(binding, keyVersion, 'data'),
      );
      const reason = plaintext.toString('utf8');
      if (!this.validReason(reason) || plaintext.length > this.maxBytes)
        throw new Error();
      return reason;
    } catch {
      throw new Error(UNAVAILABLE);
    } finally {
      dek?.fill(0);
      plaintext?.fill(0);
    }
  }

  private key(version: string): Buffer {
    if (typeof version !== 'string' || !KEY_VERSION.test(version))
      throw new Error(UNAVAILABLE);
    const key = this.keys.keyFor(version);
    if (!Buffer.isBuffer(key) || key.length !== 32)
      throw new Error(UNAVAILABLE);
    return key;
  }

  private validReason(reason: unknown): reason is string {
    return (
      typeof reason === 'string' &&
      reason.trim().length > 0 &&
      Buffer.byteLength(reason, 'utf8') <= this.maxBytes
    );
  }
}
