import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { decrypt, encrypt } from '../envelope-crypto';
import type { ExportVerifiedWriter } from './fenced-export-generation';
import type { ExportExecutionClaim } from './postgres-export-execution.store';

export interface ExportEncryptionKeys {
  activeVersion(): string;
  keyFor(version: string): Buffer | undefined;
}

export interface EncryptedLocalExportConfig {
  readonly rootDirectory: string;
  readonly maxBytes: number;
  readonly keys: ExportEncryptionKeys;
}

const INVALID = 'encrypted-export-config-invalid';
const UNAVAILABLE = 'encrypted-export-unavailable';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const KEY_VERSION = /^[a-zA-Z0-9_.-]{1,128}$/;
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

function binding(claim: ExportExecutionClaim): ExportExecutionClaim {
  if (
    !claim ||
    ![
      claim.exportId,
      claim.attemptId,
      claim.meetingId,
      claim.requesterId,
    ].every((id) => typeof id === 'string' && UUID.test(id)) ||
    !['SUMMARY', 'TRANSCRIPT', 'ANALYSIS'].includes(claim.kind) ||
    !['JSON', 'CSV', 'PDF'].includes(claim.format) ||
    typeof claim.sourceFingerprint !== 'string' ||
    !DIGEST.test(claim.sourceFingerprint)
  )
    throw new Error(UNAVAILABLE);
  return Object.freeze({
    exportId: claim.exportId,
    attemptId: claim.attemptId,
    meetingId: claim.meetingId,
    requesterId: claim.requesterId,
    kind: claim.kind,
    format: claim.format,
    sourceFingerprint: claim.sourceFingerprint,
  });
}

function aad(
  claim: ExportExecutionClaim,
  keyVersion: string,
  layer: 'data' | 'key',
): Buffer {
  return Buffer.from(
    JSON.stringify([
      'meetwise-export-artifact-v1',
      claim.exportId,
      claim.attemptId,
      claim.meetingId,
      claim.requesterId,
      claim.kind,
      claim.format,
      claim.sourceFingerprint,
      keyVersion,
      layer,
    ]),
  );
}

// Internal artifact writer/reader. The root and ancestors must be owned by
// the operator, with no untrusted writers. Keys are supplied from outside SQL.
// read() requires an already authorized, DB-derived execution binding.
export class EncryptedLocalExportStore implements ExportVerifiedWriter {
  private readonly root: string;
  private readonly maxBytes: number;
  private readonly keys: ExportEncryptionKeys;

  constructor(config: EncryptedLocalExportConfig) {
    if (
      !config ||
      typeof config.rootDirectory !== 'string' ||
      !isAbsolute(config.rootDirectory) ||
      !Number.isSafeInteger(config.maxBytes) ||
      config.maxBytes <= 0 ||
      config.maxBytes > 2147483647 ||
      !config.keys ||
      typeof config.keys.activeVersion !== 'function' ||
      typeof config.keys.keyFor !== 'function' ||
      !constants.O_NOFOLLOW ||
      !constants.O_NONBLOCK ||
      !constants.O_DIRECTORY
    )
      throw new Error(INVALID);
    this.root = resolve(config.rootDirectory);
    this.maxBytes = config.maxBytes;
    this.keys = config.keys;
  }

  async publish(
    input: ExportExecutionClaim,
    bytes: Uint8Array,
  ): ReturnType<ExportVerifiedWriter['publish']> {
    const claim = binding(input);
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength === 0 ||
      bytes.byteLength > this.maxBytes
    )
      return { outcome: 'DECLINED' };
    const plaintext = Buffer.from(bytes);
    try {
      await this.checkRoot();
      const final = join(this.root, claim.exportId);
      let existing = await this.read(claim);
      if (existing === null) {
        await this.publishEnvelope(final, this.seal(claim, plaintext));
        existing = await this.read(claim);
      }
      if (!existing) return { outcome: 'UNKNOWN_EFFECT' };
      try {
        if (!existing.equals(plaintext)) return { outcome: 'UNKNOWN_EFFECT' };
        await this.syncDirectory();
        return {
          outcome: 'VERIFIED',
          exportId: claim.exportId,
          storageRef: claim.exportId,
          artifact: {
            byteSize: String(existing.length),
            contentSha256: createHash('sha256').update(existing).digest('hex'),
          },
        };
      } finally {
        existing.fill(0);
      }
    } catch {
      return { outcome: 'UNKNOWN_EFFECT' };
    } finally {
      plaintext.fill(0);
    }
  }

  async read(input: ExportExecutionClaim): Promise<Buffer | null> {
    const claim = binding(input);
    try {
      await this.checkRoot();
      const handle = await open(
        join(this.root, claim.exportId),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw error;
      });
      if (!handle) return null;
      try {
        const before = await handle.stat();
        const maxEncoded = Math.ceil(this.maxBytes / 3) * 4 + 2048;
        if (
          !before.isFile() ||
          (before.mode & 0o077) !== 0 ||
          before.size <= 0 ||
          before.size > maxEncoded
        )
          throw new Error(UNAVAILABLE);
        const encoded = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < encoded.length) {
          const part = await handle.read(
            encoded,
            offset,
            encoded.length - offset,
            offset,
          );
          if (!part.bytesRead) throw new Error(UNAVAILABLE);
          offset += part.bytesRead;
        }
        const after = await handle.stat();
        if (
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs
        )
          throw new Error(UNAVAILABLE);
        const value: unknown = JSON.parse(encoded.toString('utf8'));
        const plaintext = this.unseal(claim, value);
        // A successful retry must also prove the existing file can be synced.
        try {
          await handle.sync();
        } catch {
          plaintext.fill(0);
          throw new Error(UNAVAILABLE);
        }
        return plaintext;
      } finally {
        await handle.close();
      }
    } catch {
      throw new Error(UNAVAILABLE);
    }
  }

  private async checkRoot(): Promise<void> {
    const root = await lstat(this.root);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      (root.mode & 0o077) !== 0 ||
      (await realpath(this.root)) !== this.root
    )
      throw new Error(UNAVAILABLE);
  }

  private async syncDirectory(): Promise<void> {
    const directory = await open(
      this.root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  private async publishEnvelope(
    final: string,
    envelope: string,
  ): Promise<void> {
    const temporary = join(this.root, '.export-' + randomUUID());
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(envelope);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await link(temporary, final);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      }
    } finally {
      // Only the unique temporary file created by this call is removed.
      await unlink(temporary);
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

  private seal(claim: ExportExecutionClaim, bytes: Buffer): string {
    const keyVersion = this.keys.activeVersion();
    const kek = this.key(keyVersion);
    const dek = randomBytes(32);
    try {
      const encrypted = encrypt(bytes, dek, aad(claim, keyVersion, 'data'));
      const wrapped = encrypt(dek, kek, aad(claim, keyVersion, 'key'));
      return JSON.stringify({
        version: 1,
        keyVersion,
        ...encrypted,
        wrapNonce: wrapped.nonce,
        wrapTag: wrapped.tag,
        wrappedKey: wrapped.ciphertext,
      });
    } finally {
      dek.fill(0);
    }
  }

  private unseal(claim: ExportExecutionClaim, input: unknown): Buffer {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new Error(UNAVAILABLE);
    const value = input as Record<string, unknown>;
    if (
      Object.keys(value).length !== fields.length ||
      !fields.every((name) => Object.hasOwn(value, name)) ||
      value.version !== 1 ||
      typeof value.keyVersion !== 'string' ||
      typeof value.ciphertext !== 'string' ||
      value.ciphertext.length > Math.ceil(this.maxBytes / 3) * 4
    )
      throw new Error(UNAVAILABLE);
    const version = value.keyVersion;
    const dek = decrypt(
      value.wrappedKey,
      value.wrapNonce,
      value.wrapTag,
      this.key(version),
      aad(claim, version, 'key'),
    );
    try {
      if (dek.length !== 32) throw new Error(UNAVAILABLE);
      const bytes = decrypt(
        value.ciphertext,
        value.nonce,
        value.tag,
        dek,
        aad(claim, version, 'data'),
      );
      if (!bytes.length || bytes.length > this.maxBytes) {
        bytes.fill(0);
        throw new Error(UNAVAILABLE);
      }
      return bytes;
    } finally {
      dek.fill(0);
    }
  }
}
