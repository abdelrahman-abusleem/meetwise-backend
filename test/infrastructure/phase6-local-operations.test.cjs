const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  localConfig,
  writeLocalEnv,
} = require('../../scripts/init-local-env.cjs');
const {
  createBackup,
  verifyBackup,
  rehearseRestore,
} = require('../../scripts/local-postgres-backup.cjs');

const containerId = 'a'.repeat(64);
const fixture = Buffer.from('PGDMPsynthetic fixture bytes');
function dockerFixture(args, input, output) {
  if (args[0] === 'inspect') return Buffer.from(containerId + '|postgres|true');
  if (args.includes('pg_dump')) fs.writeSync(output, fixture);
  if (args.includes('pg_restore')) {
    assert.equal(fs.readFileSync(input).compare(fixture), 0);
  }
  return Buffer.alloc(0);
}

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-local-ops-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('explicit local configuration generates independent secrets and never replaces .env', (t) => {
  const root = folder(t);
  assert.throws(() => localConfig(undefined));
  assert.throws(() => localConfig(299));
  assert.throws(() => localConfig(600, () => Buffer.alloc(32)));
  writeLocalEnv(root, 600);
  const file = path.join(root, '.env');
  const original = fs.readFileSync(file, 'utf8');
  const settings = Object.fromEntries(
    original.split('\n').filter((line) => line.includes('=')).map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1)];
    }),
  );
  const secrets = ['POSTGRES_PASSWORD', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'PASSWORD_RESET_SECRET'].map((key) => settings[key]);
  assert.equal(new Set(secrets).size, 4);
  assert(secrets.every((value) => /^[a-f0-9]{64}$/.test(value)));
  assert.equal(settings.PASSWORD_RESET_TTL_SECONDS, '600');
  assert.throws(() => writeLocalEnv(root, 900), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('backup bundle is published only after dump and archive verification; tamper is refused', (t) => {
  const root = folder(t), directory = path.join(root, 'backup');
  const metadata = createBackup(containerId, directory, dockerFixture);
  assert.deepEqual(verifyBackup(directory), metadata);
  assert.throws(() => createBackup(containerId, directory, dockerFixture));
  fs.appendFileSync(path.join(directory, 'database.pgdump'), 'changed');
  assert.throws(() => verifyBackup(directory));
  const failed = path.join(root, 'failed');
  assert.throws(() => createBackup(containerId, failed, (args, input, output) => {
    if (args.includes('pg_restore')) throw Error('synthetic archive failure');
    return dockerFixture(args, input, output);
  }));
  assert(!fs.existsSync(path.join(failed, 'manifest.json')));
});

test('restore rehearsal rejects unspecified consent and uses only a fresh generated target', (t) => {
  const directory = path.join(folder(t), 'backup');
  createBackup(containerId, directory, dockerFixture);
  const calls = [];
  const run = (args, input, output) => {
    calls.push(args);
    return dockerFixture(args, input, output);
  };
  assert.throws(() => rehearseRestore(containerId, directory, undefined, run));
  assert.equal(calls.length, 0);
  const target = rehearseRestore(containerId, directory, '--synthetic-only', run);
  assert.match(target, /^mw_restore_[a-f0-9]{24}$/);
  assert(calls.some((args) => args.includes('createdb') && args.at(-1) === target));
  assert(calls.some((args) => args.includes('pg_restore') && args.includes('--single-transaction') && args.at(-1) === target));
  assert(calls.every((args) => !args.includes('--clean') && !args.includes('--create') && !args.includes('dropdb')));
  assert.throws(() => createBackup('short-id', path.join(directory, 'other'), run));
  assert.throws(() => createBackup(containerId, path.join(directory, 'other'), () => Buffer.from(containerId + '|api|true')));
});
