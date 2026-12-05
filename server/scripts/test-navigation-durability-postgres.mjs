import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = process.env.NAVIGATION_LAB_PG_BIN;
if (!bin || !path.isAbsolute(bin)) throw new Error('Set NAVIGATION_LAB_PG_BIN to an absolute PostgreSQL bin directory.');
const executable = (name) => path.join(bin, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
const root = mkdtempSync(path.join(os.tmpdir(), 'navigation-durability-lab-'));
const primary = path.join(root, 'primary');
const standby = path.join(root, 'standby');
const passwordFile = path.join(root, 'password');
const passfile = path.join(root, 'replication.pass');
const password = randomBytes(32).toString('hex');
const cluster = `navigation_test_${randomBytes(16).toString('hex')}`;
let safeToRemove = true;

function run(file, args, stdio = ['ignore', 'pipe', 'pipe'], env = process.env) {
  execFileSync(file, args, { stdio, env, windowsHide: true });
}

async function freePorts() {
  const servers = [net.createServer(), net.createServer()];
  try {
    for (const server of servers) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    }
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.filter((server) => server.listening).map((server) => (
      new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    )));
  }
}

try {
  if (process.platform === 'win32') {
    const account = execFileSync('whoami', [], { encoding: 'utf8' }).trim();
    run('icacls', [root, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F']);
  } else {
    run('chmod', ['700', root]);
  }
  writeFileSync(passwordFile, password, { mode: 0o600 });
  writeFileSync(passfile, `127.0.0.1:*:*:navigation_lab:${password}\n`, { mode: 0o600 });
  run(executable('initdb'), [
    '-D', primary, '-U', 'navigation_lab', '--auth=scram-sha-256', '--pwfile', passwordFile,
    '--encoding=UTF8', '--no-locale',
  ]);
  unlinkSync(passwordFile);
  const [primaryPort, standbyPort] = await freePorts();
  run(executable('pg_ctl'), [
    '-D', primary, '-l', path.join(root, 'primary.log'), '-o',
    `-h 127.0.0.1 -p ${primaryPort} -c cluster_name=${cluster} -c synchronous_standby_names=navigation_standby`,
    '-w', 'start',
  ], 'ignore');
  run(executable('pg_basebackup'), [
    '-h', '127.0.0.1', '-p', String(primaryPort), '-U', 'navigation_lab', '-D', standby,
    '--wal-method=stream', '--checkpoint=fast', '--write-recovery-conf',
  ], ['ignore', 'pipe', 'pipe'], { ...process.env, PGPASSFILE: passfile });
  const libpqPath = passfile.replaceAll('\\', '/').replaceAll("'", "\\'");
  const conninfo = `host=127.0.0.1 port=${primaryPort} user=navigation_lab application_name=navigation_standby passfile='${libpqPath}'`;
  appendFileSync(path.join(standby, 'postgresql.auto.conf'),
    `\nprimary_conninfo = '${conninfo.replaceAll('\\', '\\\\').replaceAll("'", "''")}'\n`);
  const standbyOptions = `-h 127.0.0.1 -p ${standbyPort} -c cluster_name=${cluster}_standby`;
  run(executable('pg_ctl'), [
    '-D', standby, '-l', path.join(root, 'standby.log'), '-o', standbyOptions, '-w', 'start',
  ], 'ignore');
  const testFile = fileURLToPath(new URL('../tests/navigationDurability.integration.test.js', import.meta.url));
  const result = spawnSync(process.execPath, ['--test', testFile], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NAVIGATION_DURABILITY_LAB_PRIMARY_PORT: String(primaryPort),
      NAVIGATION_DURABILITY_LAB_STANDBY_PORT: String(standbyPort),
      NAVIGATION_DURABILITY_LAB_CLUSTER: cluster, NAVIGATION_DURABILITY_LAB_PASSWORD: password,
      NAVIGATION_DURABILITY_LAB_PRIMARY_DATA: primary, NAVIGATION_DURABILITY_LAB_STANDBY_DATA: standby,
      NAVIGATION_DURABILITY_LAB_PG_CTL: executable('pg_ctl'), NAVIGATION_DURABILITY_LAB_ROOT: root,
      NAVIGATION_DURABILITY_LAB_STANDBY_OPTIONS: standbyOptions,
    },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Durability test stopped by ${result.signal}.`);
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  for (const directory of [standby, primary]) {
    if (!existsSync(path.join(directory, 'postmaster.pid'))) continue;
    try {
      run(executable('pg_ctl'), ['-D', directory, '-m', 'fast', '-w', 'stop']);
    } catch (error) {
      safeToRemove = false;
      console.error(`Could not stop the disposable cluster at ${directory}.`, error.message);
      process.exitCode = 1;
    }
  }
  if (safeToRemove) rmSync(root, { recursive: true, force: true });
}
