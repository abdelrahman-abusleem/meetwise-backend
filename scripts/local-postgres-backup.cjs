'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const INVALID = 'Local PostgreSQL backup operation refused';
const DUMP = 'database.pgdump';
const MANIFEST = 'manifest.json';
const CONTAINER = /^[a-f0-9]{64}$/;
const MAX_DUMP = 64 * 1024 * 1024 * 1024;
const TIMEOUT = 30 * 60 * 1000;

function assert(condition) {
  if (!condition) throw new Error(INVALID);
}

function docker(args, input = 'ignore', output = 'pipe') {
  const env = {};
  // Explicit local default Docker context; never honor DOCKER_HOST or an
  // inherited remote context. No credentials are passed as process arguments.
  for (const key of [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT',
    'TEMP', 'TMP', 'TMPDIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const result = spawnSync('docker', ['--context', 'default', ...args], {
    env,
    stdio: [input, output, 'ignore'],
    timeout: TIMEOUT,
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  assert(result.status === 0 && !result.error && !result.signal);
  return result.stdout;
}

function verifyTarget(containerId, run) {
  assert(typeof containerId === 'string' && CONTAINER.test(containerId));
  const format =
    '{{.Id}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Running}}';
  const output = run(['inspect', '--type', 'container', '--format', format, containerId]);
  assert(Buffer.isBuffer(output));
  assert(output.toString('utf8').trim() === containerId + '|postgres|true');
}

function archiveDigest(file) {
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink());
  assert(stat.size > 5 && stat.size <= MAX_DUMP);
  const fd = fs.openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    let first = true;
    while (true) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      if (first) assert(buffer.subarray(0, 5).toString('ascii') === 'PGDMP');
      first = false;
      total += size;
      assert(total <= MAX_DUMP);
      hash.update(buffer.subarray(0, size));
    }
    assert(total === stat.size);
    return { bytes: total, sha256: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

function requirePrivateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  assert(stat.isDirectory() && !stat.isSymbolicLink());
  if (process.platform !== 'win32') assert((stat.mode & 0o077) === 0);
}

function createBackup(containerId, directory, run = docker) {
  verifyTarget(containerId, run);
  // This creates a NEW bundle only. A failure may leave a private incomplete
  // directory, but never publishes a valid manifest or overwrites a backup.
  fs.mkdirSync(directory, { mode: 0o700 });
  requirePrivateDirectory(directory);
  const dump = path.join(directory, DUMP);
  const fd = fs.openSync(dump, 'wx', 0o600);
  try {
    run(
      ['exec', containerId, 'pg_dump', '-U', 'postgres', '-Fc',
        '--no-owner', '--no-privileges', '-d', 'meetwise'],
      'ignore',
      fd,
    );
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const digest = archiveDigest(dump);
  const input = fs.openSync(dump, 'r');
  try {
    run(['exec', '-i', containerId, 'pg_restore', '--list'], input, 'ignore');
  } finally {
    fs.closeSync(input);
  }
  const metadata = {
    format: 'meetwise-local-pg-backup-v1',
    database: 'meetwise',
    createdAt: new Date().toISOString(),
    ...digest,
  };
  fs.writeFileSync(
    path.join(directory, MANIFEST),
    JSON.stringify(metadata, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  return metadata;
}

function verifyBackup(directory) {
  requirePrivateDirectory(directory);
  const manifest = path.join(directory, MANIFEST);
  const stat = fs.lstatSync(manifest);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4096);
  const metadata = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert(metadata && typeof metadata === 'object' && !Array.isArray(metadata));
  assert(Object.keys(metadata).sort().join(',') === 'bytes,createdAt,database,format,sha256');
  assert(metadata.format === 'meetwise-local-pg-backup-v1');
  assert(metadata.database === 'meetwise');
  assert(typeof metadata.createdAt === 'string' && Number.isFinite(Date.parse(metadata.createdAt)));
  const digest = archiveDigest(path.join(directory, DUMP));
  assert(metadata.bytes === digest.bytes && metadata.sha256 === digest.sha256);
  return metadata;
}

function rehearseRestore(containerId, directory, confirmation, run = docker) {
  // Only synthetic fixtures, never activate a restored database or restore
  // over an existing name. Real restores need key recovery/deletion-journal
  // quarantine and explicit operator approval; this command cannot do that.
  assert(confirmation === '--synthetic-only');
  verifyBackup(directory);
  verifyTarget(containerId, run);
  const target = 'mw_restore_' + randomBytes(12).toString('hex');
  run(['exec', containerId, 'createdb', '-U', 'postgres', '--template=template0', target], 'ignore', 'ignore');
  const fd = fs.openSync(path.join(directory, DUMP), 'r');
  try {
    run(
      ['exec', '-i', containerId, 'pg_restore', '-U', 'postgres',
        '--single-transaction', '--exit-on-error', '--no-owner',
        '--no-privileges', '-d', target],
      fd,
      'ignore',
    );
  } finally {
    fs.closeSync(fd);
  }
  return target;
}

if (require.main === module) {
  const [command, first, second, confirmation, ...extra] = process.argv.slice(2);
  try {
    assert(extra.length === 0);
    if (command === 'backup' && first && second && !confirmation) {
      createBackup(first, path.resolve(second));
      console.log('Local backup created and archive structure checked.');
    } else if (command === 'verify' && first && !second && !confirmation) {
      verifyBackup(path.resolve(first));
      console.log('Backup archive checksum matches manifest.');
    } else if (command === 'rehearse' && first && second) {
      const target = rehearseRestore(first, path.resolve(second), confirmation);
      console.log('Synthetic restore rehearsal database: ' + target);
    } else {
      throw new Error(INVALID);
    }
  } catch {
    console.error(
      'Backup operation refused or failed. No existing database was selected for restore; inspect only the new private bundle or rehearsal database.',
    );
    process.exitCode = 1;
  }
}

module.exports = { createBackup, verifyBackup, rehearseRestore };
