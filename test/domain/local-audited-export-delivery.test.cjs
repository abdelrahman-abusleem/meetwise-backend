const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { mkdtemp, writeFile, symlink, rm, mkdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  LocalAuditedExportDelivery,
} = require('../../libs/meetings/src/infrastructure/export/local-audited-export-delivery.ts');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mw-audited-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actor = {
    actorId: randomUUID(),
    familyId: randomUUID(),
    exportId: randomUUID(),
    tokenVersion: 0,
  };
  const bytes = Buffer.from('synthetic artifact');
  const path = join(root, actor.exportId);
  await writeFile(path, bytes);
  let calls = 0;
  const config = {
    rootDirectory: root,
    maxBytes: 1024,
    audit: {
      async authorizeAndAudit(identity, artifact) {
        calls++;
        assert.deepEqual(identity, actor);
        assert.deepEqual(artifact, {
          byteSize: String(bytes.length),
          contentSha256: createHash('sha256').update(bytes).digest('hex'),
        });
        return {
          ...artifact,
          auditId: randomUUID(),
          exportId: actor.exportId,
          storageRef: actor.exportId,
          kind: 'SUMMARY',
          format: 'JSON',
          contentType: 'application/json',
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
    },
  };
  return { root, actor, bytes, path, config, calls: () => calls };
}

test('delivery returns the exact audited bytes even if the path changes after audit', async (t) => {
  const f = await fixture(t);
  const base = f.config.audit;
  f.config.audit = {
    async authorizeAndAudit(...args) {
      const metadata = await base.authorizeAndAudit(...args);
      await writeFile(f.path, 'different content');
      return metadata;
    },
  };
  const result = await new LocalAuditedExportDelivery(f.config).deliver(
    f.actor,
  );
  assert.deepEqual(Buffer.from(result.bytes), f.bytes);
  assert.equal(f.calls(), 1);
});

test('denial or audit failure cannot release bytes', async (t) => {
  const f = await fixture(t);
  for (const value of [null, 'throw']) {
    f.config.audit = {
      async authorizeAndAudit() {
        if (value === 'throw') throw new Error('audit unavailable');
        return null;
      },
    };
    const delivery = new LocalAuditedExportDelivery(f.config);
    if (value === 'throw')
      await assert.rejects(delivery.deliver(f.actor), /audit unavailable/);
    else assert.equal(await delivery.deliver(f.actor), null);
  }
});

test('mismatched audited identity or digest fails closed', async (t) => {
  const f = await fixture(t);
  const base = f.config.audit;
  for (const change of [
    { exportId: randomUUID() },
    { storageRef: '../outside' },
    { byteSize: '1' },
    { contentSha256: '0'.repeat(64) },
  ]) {
    f.config.audit = {
      async authorizeAndAudit(...args) {
        return { ...(await base.authorizeAndAudit(...args)), ...change };
      },
    };
    await assert.rejects(
      new LocalAuditedExportDelivery(f.config).deliver(f.actor),
      /audit-mismatch/,
    );
  }
});

test('invalid identities and missing files never reach the audit', async (t) => {
  const f = await fixture(t);
  const delivery = new LocalAuditedExportDelivery(f.config);
  for (const actor of [
    { ...f.actor, exportId: '../outside' },
    { ...f.actor, familyId: 'bad' },
    { ...f.actor, tokenVersion: -1 },
    { ...f.actor, exportId: randomUUID() },
  ])
    assert.equal(await delivery.deliver(actor), null);
  assert.equal(f.calls(), 0);
});

test('symlinks, directory artifacts, empty and oversized files fail before audit', async (t) => {
  const f = await fixture(t);
  const delivery = new LocalAuditedExportDelivery(f.config);
  await rm(f.path);
  const target = join(f.root, 'other');
  await writeFile(target, f.bytes);
  await symlink(target, f.path);
  await assert.rejects(delivery.deliver(f.actor), { code: 'ELOOP' });
  await rm(f.path);
  await mkdir(f.path);
  await assert.rejects(delivery.deliver(f.actor), /unsafe/);
  await rm(f.path, { recursive: true });
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(1025)]) {
    await writeFile(f.path, bytes);
    await assert.rejects(delivery.deliver(f.actor), /unsafe/);
  }
  assert.equal(f.calls(), 0);
});

test('explicit limit and canonical operator root are mandatory', async (t) => {
  const f = await fixture(t);
  for (const config of [
    { ...f.config, maxBytes: 0 },
    { ...f.config, rootDirectory: 'relative' },
  ])
    assert.throws(
      () => new LocalAuditedExportDelivery(config),
      /config-invalid/,
    );
  const alias = join(f.root, 'alias');
  await symlink(f.root, alias);
  await assert.rejects(
    new LocalAuditedExportDelivery({
      ...f.config,
      rootDirectory: alias,
    }).deliver(f.actor),
    /unsafe/,
  );
  assert.equal(f.calls(), 0);
});
