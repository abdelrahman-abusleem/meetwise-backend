const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const path = require('node:path');
const { runBounded } = require('./bounded-process.cjs');

const root = path.resolve(__dirname, '..');
const exportBuild = path.join(root, 'dist-export-adapters');

function buildPlan(scripts, infrastructureFiles) {
  const npm = (id, script, requires = [], extra = [], fixture = false) => ({
    id,
    npm: true,
    args: ['run', script, ...extra],
    requires,
    fixture,
  });
  const node = (id, args, requires = []) => ({
    id,
    npm: false,
    args,
    requires,
    fixture: false,
  });
  return [
    npm('schema', 'schema:validate:offline'),
    node('prisma-client', [
      'node_modules/prisma/build/index.js',
      'generate',
      '--config',
      'prisma.offline.config.ts',
    ], ['schema']),
    npm('lint', 'lint'),
    ...Object.keys(scripts)
      .filter((key) => /^typecheck:[a-z0-9-]+$/.test(key))
      .sort()
      .map((key) => npm(key, key, ['prisma-client'])),
    node('export-adapter-build', [
      'node_modules/typescript/bin/tsc',
      '-p',
      'test/tsconfig.export-adapters.json',
    ], ['prisma-client']),
    npm('build', 'build', ['prisma-client']),
    npm('meetings', 'test:meetings', ['export-adapter-build']),
    npm('jest', 'test', ['prisma-client'], ['--', '--runInBand']),
    npm('security', 'test:security', ['prisma-client']),
    npm('persistence', 'test:persistence:offline'),
    node('infrastructure', ['--test', ...infrastructureFiles]),
    node('embedded-postgres', [
      '--require',
      './test/register-meeting-tests.cjs',
      '--test',
      'test/embedded/analysis-success-settlement.test.cjs',
      'test/embedded/meeting-transfers.test.cjs',
      'test/embedded/chunked-analysis.test.cjs',
      'test/embedded/calendar-sync.test.cjs',
      'test/embedded/speaker-identity.test.cjs',
      'test/embedded/duplicate-review.test.cjs',
      'test/embedded/vexa-capture-lifecycle.test.cjs',
      'test/embedded/transcript-access-authority.test.cjs',
      'test/embedded/sales-standalone-and-x4.test.cjs',
      'test/embedded/failure-injection-matrix.test.cjs',
      'test/domain/analysis-redrive.test.cjs',
      'libs/meetings/test/domain/duplicate-detection.policy.test.cjs',
      'libs/meetings/test/application/calendar/calendar-occurrence-sync.test.cjs',
    ], ['prisma-client']),
    npm('security-integration', 'test:integration:security', ['prisma-client'], [], true),
    npm('postgres-redis-e2e', 'test:e2e', ['prisma-client'], [], true),
  ];
}

async function runPlan(plan, execute) {
  // Validate the entire ordered plan before starting any subprocess. Duplicate
  // IDs could otherwise overwrite a failed result with a later passing one.
  const seen = new Set();
  for (const stage of plan) {
    if (
      !stage ||
      typeof stage.id !== 'string' ||
      !stage.id.trim() ||
      seen.has(stage.id) ||
      !Array.isArray(stage.requires) ||
      stage.requires.some((id) => !seen.has(id))
    ) {
      return { passed: false, stages: {} };
    }
    seen.add(stage.id);
  }
  const results = new Map();
  for (const stage of plan) {
    if (stage.requires.some((id) => results.get(id) !== 'PASS')) {
      results.set(stage.id, 'BLOCKED');
      continue;
    }
    try {
      const result = await execute(stage);
      results.set(
        stage.id,
        result && result.status === 0 && !result.error &&
          !result.signal && !result.cleanupError
          ? 'PASS'
          : 'FAIL',
      );
    } catch {
      results.set(stage.id, 'FAIL');
    }
  }
  return {
    passed: results.size > 0 && [...results.values()].every((v) => v === 'PASS'),
    stages: Object.fromEntries(results),
  };
}

const GROUPS = Object.freeze({
  build: ['schema', 'prisma-client', 'build'],
  typecheck: [],
  lint: ['lint'],
  unit: ['export-adapter-build', 'meetings', 'jest', 'persistence', 'infrastructure', 'embedded-postgres'],
  e2e: ['postgres-redis-e2e'],
  security: ['security', 'security-integration'],
});

function qualityPlan(plan, group) {
  const groups = Object.fromEntries(
    Object.entries(GROUPS).map(([name, ids]) => [name, [...ids]]),
  );
  groups.typecheck = plan
    .filter((stage) => stage.id.startsWith('typecheck:'))
    .map((stage) => stage.id);
  const assigned = Object.values(groups).flat();
  if (
    new Set(assigned).size !== assigned.length ||
    assigned.length !== plan.length ||
    plan.some((stage) => !assigned.includes(stage.id)) ||
    groups.typecheck.length === 0 ||
    !Object.hasOwn(groups, group)
  )
    throw new Error('Quality check stage assignment invalid');
  const required = new Set(groups[group]);
  // ESLint resolves Prisma types even when it runs in a separate job.
  if (group === 'lint') required.add('prisma-client');
  // The E2E bootstrap and recovery tests launch the actual compiled CLIs.
  if (group === 'e2e') required.add('build');
  for (const stage of [...plan].reverse()) {
    if (required.has(stage.id))
      for (const dependency of stage.requires) required.add(dependency);
  }
  const selected = plan.filter((stage) => required.has(stage.id));
  if (!selected.length) throw new Error('Quality check is empty');
  return selected;
}

async function main() {
  if (process.versions.node.split('.')[0] !== '24') {
    throw new Error('Phase 7 verification requires Node.js 24');
  }
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !path.isAbsolute(npmCli)) {
    throw new Error('Run npm run verify:phase7 after installing locked dependencies');
  }
  const files = readdirSync(path.join(root, 'test/infrastructure'))
    .filter((name) => name.endsWith('.test.cjs'))
    .sort()
    .map((name) => path.join('test/infrastructure', name));
  if (!files.length) throw new Error('Infrastructure tests are missing');
  const { scripts } = require('../package.json');
  const completePlan = buildPlan(scripts, files);
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--quality'))
    throw new Error('Invalid verification arguments');
  const plan = args.length ? qualityPlan(completePlan, args[1]) : completePlan;
  // Do not inherit application secrets or production connection settings.
  const env = {};
  for (const name of [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'DOCKER_CONFIG',
  ]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  Object.assign(env, {
    CI: 'true',
    DATABASE_URL: 'postgresql://test:unused@127.0.0.1:1/meetwise_verification',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '1',
    MEETWISE_EXPORT_ADAPTER_BUILD: exportBuild,
  });
  const report = await runPlan(plan, async (stage) => {
    console.log('Verification stage: ' + stage.id);
    const args = stage.npm ? [npmCli, ...stage.args] : stage.args;
    const options = { cwd: root, env, stdio: 'inherit', windowsHide: true };
    // Fixture runners already own bounded test execution and cleanup. Do not
    // terminate their outer process before it can remove its owned containers.
    if (stage.fixture) return spawnSync(process.execPath, args, options);
    return runBounded(process.execPath, args, { ...options, timeout: 600000 });
  });
  for (const [id, outcome] of Object.entries(report.stages))
    console.log(id + ': ' + outcome);
  if (!report.passed) process.exitCode = 1;
  console.log(
    report.passed
      ? 'All listed verification stages passed; release gates remain separate.'
      : 'Verification incomplete: failed or blocked stages remain.',
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Verification failed');
    process.exitCode = 1;
  });
}
module.exports = { buildPlan, runPlan, qualityPlan };

