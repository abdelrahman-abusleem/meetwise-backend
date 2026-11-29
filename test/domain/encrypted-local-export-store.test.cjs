const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash, randomBytes } = require('node:crypto');
const { mkdtemp, readFile, writeFile, chmod, symlink, rm, readdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { EncryptedLocalExportStore } = require('../../libs/meetings/src/infrastructure/export/encrypted-local-export-store.ts');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mw-encrypted-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = new Map([['v1', randomBytes(32)]]);
  let active = 'v1';
  const config = {
    rootDirectory: root,
    maxBytes: 1024,
    keys: { activeVersion: () => active, keyFor: (version) => keys.get(version) },
  };
  const claim = {
    exportId: randomUUID(),
    attemptId: randomUUID(),
    meetingId: randomUUID(),
    requesterId: randomUUID(),
    kind: 'ANALYSIS',
    format: 'JSON',
    sourceFingerprint: 'a'.repeat(64),
  };
  const bytes = Buffer.from('synthetic private export');
  return { root, config, keys, rotate: () => { active = 'v2'; keys.set(active, randomBytes(32)); }, claim, bytes, file: join(root, claim.exportId), store: new EncryptedLocalExportStore(config) };
}

test('encrypted durable export converges without plaintext, overwrite or temporary residue', async (t) => {
  const f = await fixture(t);
  const expected = {
    outcome: 'VERIFIED',
    exportId: f.claim.exportId,
    storageRef: f.claim.exportId,
    artifact: { byteSize: String(f.bytes.length), contentSha256: createHash('sha256').update(f.bytes).digest('hex') },
  };
  const results = await Promise.all([f.store.publish(f.claim, f.bytes), f.store.publish(f.claim, f.bytes)]);
  assert.deepEqual(results, [expected, expected]);
  const stored = await readFile(f.file, 'utf8');
  assert(!stored.includes(f.bytes.toString()));
  assert.deepEqual(await f.store.read(f.claim), f.bytes);
  assert.deepEqual(await f.store.publish(f.claim, f.bytes), expected);
  assert.equal((await f.store.publish(f.claim, Buffer.from('different'))).outcome, 'UNKNOWN_EFFECT');
  assert.equal(await readFile(f.file, 'utf8'), stored);
  assert.deepEqual(await readdir(f.root), [f.claim.exportId]);
});

test('encrypted artifacts authenticate exact context and reject copied or modified ciphertext', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.store.publish(f.claim, f.bytes)).outcome, 'VERIFIED');
  for (const changes of [
    { attemptId: randomUUID() }, { meetingId: randomUUID() }, { requesterId: randomUUID() },
    { sourceFingerprint: 'b'.repeat(64) }, { kind: 'SUMMARY' }, { format: 'CSV' },
  ]) await assert.rejects(f.store.read({ ...f.claim, ...changes }), /unavailable/);
  const other = { ...f.claim, exportId: randomUUID() };
  const stored = await readFile(f.file, 'utf8');
  await writeFile(join(f.root, other.exportId), stored, { mode: 0o600 });
  await assert.rejects(f.store.read(other), /unavailable/);
  const changed = { ...JSON.parse(stored), tag: Buffer.alloc(16).toString('base64') };
  await writeFile(f.file, JSON.stringify(changed), { mode: 0o600 });
  await assert.rejects(f.store.read(f.claim), /unavailable/);
  assert.equal((await f.store.publish(f.claim, f.bytes)).outcome, 'UNKNOWN_EFFECT');
});

test('explicit key rotation preserves old artifacts only while the old key is available', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.store.publish(f.claim, f.bytes)).outcome, 'VERIFIED');
  f.rotate();
  assert.deepEqual(await f.store.read(f.claim), f.bytes);
  const other = { ...f.claim, exportId: randomUUID(), attemptId: randomUUID() };
  assert.equal((await f.store.publish(other, f.bytes)).outcome, 'VERIFIED');
  assert.equal(JSON.parse(await readFile(join(f.root, other.exportId), 'utf8')).keyVersion, 'v2');
  f.keys.delete('v1');
  await assert.rejects(f.store.read(f.claim), /unavailable/);
  assert.deepEqual(await f.store.read(other), f.bytes);
});

test('missing keys, unsafe roots, symlinks, invalid identities and size limits fail closed', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.store.publish(f.claim, Buffer.alloc(1025))).outcome, 'DECLINED');
  assert.equal((await f.store.publish(f.claim, Buffer.alloc(0))).outcome, 'DECLINED');
  await assert.rejects(f.store.publish({ ...f.claim, exportId: '../outside' }, f.bytes), /unavailable/);
  assert.equal(await f.store.read(f.claim), null);
  await chmod(f.root, 0o755);
  assert.equal((await f.store.publish(f.claim, f.bytes)).outcome, 'UNKNOWN_EFFECT');
  await chmod(f.root, 0o700);
  const target = join(f.root, 'target');
  await writeFile(target, 'not an artifact', { mode: 0o600 });
  await symlink(target, f.file);
  await assert.rejects(f.store.read(f.claim), /unavailable/);
  assert.equal((await f.store.publish(f.claim, f.bytes)).outcome, 'UNKNOWN_EFFECT');
  assert.equal(await readFile(target, 'utf8'), 'not an artifact');
  await rm(f.file);
  f.keys.clear();
  assert.equal((await f.store.publish(f.claim, f.bytes)).outcome, 'UNKNOWN_EFFECT');
  assert.equal(await f.store.read(f.claim), null);
});
