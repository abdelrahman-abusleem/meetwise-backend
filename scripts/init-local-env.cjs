'use strict';

const { randomBytes } = require('node:crypto');
const { openSync, writeFileSync, closeSync, unlinkSync } = require('node:fs');
const path = require('node:path');

function localConfig(ttlSeconds, random = randomBytes) {
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 300 ||
    ttlSeconds > 2147483647
  )
    throw new Error('Explicit password reset TTL (seconds) is required');
  const secret = () => random(32).toString('hex');
  const values = Array.from({ length: 4 }, secret);
  if (
    values.some((value) => !/^[a-f0-9]{64}$/.test(value)) ||
    new Set(values).size !== 4
  )
    throw new Error('Independent secret generation failed');
  const [database, access, refresh, reset] = values;
  return [
    '# Private development configuration; never commit.',
    'NODE_ENV=development',
    'APP_NAME=meetwise',
    'PORT=3000',
    'POSTGRES_PASSWORD=' + database,
    'DATABASE_URL=postgresql://postgres:' +
      database +
      '@127.0.0.1:6000/meetwise?schema=public',
    'REDIS_HOST=127.0.0.1',
    'REDIS_PORT=6379',
    'JWT_ACCESS_SECRET=' + access,
    'JWT_REFRESH_SECRET=' + refresh,
    'JWT_ACCESS_TTL_SECONDS=900',
    'JWT_REFRESH_TTL_SECONDS=604800',
    'PASSWORD_RESET_SECRET=' + reset,
    'PASSWORD_RESET_TTL_SECONDS=' + ttlSeconds,
    'SMTP_HOST=localhost',
    'SMTP_PORT=1025',
    'SMTP_SECURE=false',
    'SMTP_FROM=no-reply@meetwise.local',
    'WEB_APP_URL=http://localhost:3000',
    '',
  ].join('\n');
}

// Never replace an existing file, even a dangling symlink. No database or
// provider is contacted, and secrets are never written to stdout.
function writeLocalEnv(directory, ttlSeconds) {
  const config = localConfig(ttlSeconds);
  const file = path.join(directory, '.env');
  const fd = openSync(file, 'wx', 0o600);
  let written = false;
  try {
    writeFileSync(fd, config, { encoding: 'utf8' });
    written = true;
  } finally {
    closeSync(fd);
    if (!written) unlinkSync(file);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  try {
    if (
      args.length !== 2 ||
      args[0] !== '--password-reset-ttl' ||
      !/^[1-9][0-9]{0,9}$/.test(args[1])
    )
      throw new Error('Configuration input invalid');
    writeLocalEnv(path.resolve(__dirname, '..'), Number(args[1]));
    console.log('Private .env created. Review settings before starting services.');
  } catch {
    console.error(
      'Initialization refused: check the explicit TTL, permissions and existing .env.',
    );
    process.exitCode = 1;
  }
}

module.exports = { localConfig, writeLocalEnv };
