import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function encrypt(plaintext: Buffer, key: Buffer, associated: Buffer) {
  const nonce = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(associated);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}
function decode(value: unknown, size?: number): Buffer {
  if (typeof value !== 'string') throw new Error();
  const result = Buffer.from(value, 'base64');
  if (
    result.toString('base64') !== value ||
    (size !== undefined && result.length !== size)
  )
    throw new Error();
  return result;
}
export function decrypt(
  content: unknown,
  nonce: unknown,
  tag: unknown,
  key: Buffer,
  associated: Buffer,
): Buffer {
  const cipher = createDecipheriv('aes-256-gcm', key, decode(nonce, 12));
  cipher.setAAD(associated);
  cipher.setAuthTag(decode(tag, 16));
  return Buffer.concat([cipher.update(decode(content)), cipher.final()]);
}
