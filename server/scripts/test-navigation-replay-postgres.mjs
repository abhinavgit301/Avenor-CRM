import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = process.env.NAVIGATION_LAB_PG_BIN;
if (!bin || !path.isAbsolute(bin)) throw new Error('Set NAVIGATION_LAB_PG_BIN to an absolute PostgreSQL bin directory.');
const suites = {
  replay: '../tests/navigationReplay.integration.test.js',
  'proof-service': '../tests/navigationProofService.integration.test.js',
  journal: '../tests/navigationTransactionalJournal.integration.test.js',
  retention: '../tests/navigationJournalRetention.integration.test.js',
  'auth-session': '../tests/authSession.integration.test.js',
  'customer-navigation': '../tests/customerNavigation.integration.test.js',
};
const suite = process.argv[2] || 'replay';
if (process.argv.length > 3 || !Object.hasOwn(suites, suite)) throw new Error('Select replay, proof-service, journal, retention, auth-session or customer-navigation.');
const executable = (name) => path.join(bin, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
const root = mkdtempSync(path.join(os.tmpdir(), 'navigation-replay-lab-'));
const data = path.join(root, 'data');
const passwordFile = path.join(root, 'password');
const log = path.join(root, 'postgres.log');
const password = randomBytes(32).toString('hex');
const cluster = `navigation_test_${randomBytes(16).toString('hex')}`;
let started = false;
let safeToRemove = true;

function run(file, args, stdio = ['ignore', 'pipe', 'pipe']) {
  execFileSync(file, args, { stdio, windowsHide: true });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

try {
  if (process.platform === 'win32') {
    const account = execFileSync('whoami', [], { encoding: 'utf8' }).trim();
    run('icacls', [root, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F']);
  } else {
    run('chmod', ['700', root]);
  }
  writeFileSync(passwordFile, password, { mode: 0o600 });
  run(executable('initdb'), [
    '-D', data, '-U', 'navigation_lab', '--auth=scram-sha-256', '--pwfile', passwordFile,
    '--encoding=UTF8', '--no-locale',
  ]);
  unlinkSync(passwordFile);
  const port = await freePort();
  run(executable('pg_ctl'), [
    '-D', data, '-l', log, '-o', `-h 127.0.0.1 -p ${port} -c cluster_name=${cluster}`, '-w', 'start',
  ], 'ignore');
  started = true;
  const testEnv = {
    ...process.env,
    NAVIGATION_REPLAY_LAB_PORT: String(port), NAVIGATION_REPLAY_LAB_CLUSTER: cluster,
    NAVIGATION_REPLAY_LAB_DATA: data, NAVIGATION_REPLAY_LAB_PASSWORD: password,
  };
  if (suite === 'retention') {
    execFileSync(executable('createdb'), [
      '-h', '127.0.0.1', '-p', String(port), '-U', 'navigation_lab', 'snapshot_test_navigation_journal',
    ], { env: { ...process.env, PGPASSWORD: password }, windowsHide: true });
    testEnv.NAVIGATION_JOURNAL_TEST_DATABASE_URL =
      `postgresql://navigation_lab:${password}@127.0.0.1:${port}/snapshot_test_navigation_journal`;
    testEnv.NAVIGATION_JOURNAL_TEST_IS_DISPOSABLE = 'yes';
    testEnv.NAVIGATION_JOURNAL_TEST_CLUSTER_NAME = cluster;
  }
  if (suite === 'customer-navigation') {
    execFileSync(executable('createdb'), [
      '-h', '127.0.0.1', '-p', String(port), '-U', 'navigation_lab', 'customer_navigation_test',
    ], { env: { ...process.env, PGPASSWORD: password }, windowsHide: true });
    testEnv.DATABASE_URL = `postgresql://navigation_lab:${password}@127.0.0.1:${port}/customer_navigation_test`;
    testEnv.ALLOW_LOCAL_PRISMA_SCHEMA_MUTATION = 'true';
    testEnv.NODE_ENV = 'test';
  }
  const runTest = (relativePath) => {
    const result = spawnSync(process.execPath, ['--test', fileURLToPath(new URL(relativePath, import.meta.url))], {
      stdio: 'inherit', env: testEnv,
    });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Lab test stopped by ${result.signal}.`);
    if (result.status !== 0) process.exitCode = result.status ?? 1;
    return result.status === 0;
  };
  if (runTest(suites[suite]) && suite === 'journal') {
    run(executable('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
    started = false;
    run(executable('pg_ctl'), [
      '-D', data, '-l', log, '-o', `-h 127.0.0.1 -p ${port} -c cluster_name=${cluster}`, '-w', 'start',
    ], 'ignore');
    started = true;
    runTest('../tests/navigationJournalRestart.integration.test.js');
  }
} finally {
  if (started || existsSync(path.join(data, 'postmaster.pid'))) {
    try {
      run(executable('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
    } catch (error) {
      safeToRemove = false;
      console.error(`Could not stop the disposable replay cluster at ${data}.`, error.message);
      process.exitCode = 1;
    }
  }
  if (safeToRemove) rmSync(root, { recursive: true, force: true });
}
