import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createNavigationExecutor } from '../experimental/navigation-executor/executor.js';
import { startNavigationExecutorServer } from '../experimental/navigation-executor/server.js';
import { requestNavigationWorker } from '../experimental/navigation-worker/client.js';

const databaseUrl = 'postgresql://test:test@127.0.0.1:1/navigation_test';

function mockClient(t, query) {
  const calls = [];
  t.mock.method(pg.Client.prototype, 'connect', async function () {
    calls.push({ client: this, operation: 'connect' });
  });
  t.mock.method(pg.Client.prototype, 'query', async function (sql) {
    calls.push({ client: this, operation: sql });
    return query(sql);
  });
  t.mock.method(pg.Client.prototype, 'end', async function () {
    calls.push({ client: this, operation: 'end' });
  });
  return calls;
}

test('executor diagnostic owns a read-only transaction and never returns database data', async (t) => {
  const calls = mockClient(t, (sql) => (
    sql.startsWith('SELECT') ? { rows: [{ read_only: true, secret: 'not returned' }] } : { rows: [] }
  ));
  const executor = createNavigationExecutor({ databaseUrl });
  assert.deepEqual(await executor.execute({ operation: 'status' }), { outcome: 'DISABLED' });
  assert.deepEqual(calls.map(({ operation }) => operation), [
    'connect', 'BEGIN READ ONLY', "SET LOCAL statement_timeout = '2s'", "SET LOCAL lock_timeout = '1s'",
    "SELECT current_setting('transaction_read_only') = 'on' AS read_only", 'ROLLBACK', 'end',
  ]);
  assert.equal(new Set(calls.map(({ client }) => client)).size, 1);
});

test('each diagnostic uses its own connection', async (t) => {
  const calls = mockClient(t, (sql) => (
    sql.startsWith('SELECT') ? { rows: [{ read_only: true }] } : { rows: [] }
  ));
  const executor = createNavigationExecutor({ databaseUrl });
  await Promise.all([executor.execute({ operation: 'status' }), executor.execute({ operation: 'status' })]);
  assert.equal(new Set(calls.filter(({ operation }) => operation === 'connect').map(({ client }) => client)).size, 2);
  assert.equal(calls.filter(({ operation }) => operation === 'end').length, 2);
});

test('executor rejects arbitrary commands before connecting', async (t) => {
  const calls = mockClient(t, () => { throw new Error('Unexpected database query.'); });
  const executor = createNavigationExecutor({ databaseUrl });
  for (const command of [
    null, [], {}, { operation: 'status', sql: 'COMMIT' }, { operation: 'query', sql: 'SELECT 1' },
    { operation: 'COMMIT' }, { operation: 'next', contextId: 'other-user' },
    { operation: 'previous', permitId: 'permit', fence: '1', proof: {} },
    { operation: 'consumePermit', permitId: 'permit' },
    { operation: 'issuePolicyPermit', token: 'token' },
    { operation: 'status', callback() {} },
  ]) await assert.rejects(executor.execute(command), /Invalid navigation executor command/);
  assert.equal(calls.length, 0);
});

test('proof operations fail closed when the service is absent or misconfigured', async () => {
  const executor = createNavigationExecutor({ databaseUrl });
  await assert.rejects(executor.issueProofChallenge({}), /not configured/);
  await assert.rejects(executor.reserveProof({}), /not configured/);
  assert.throws(() => createNavigationExecutor({
    databaseUrl, proofService: { endpoint: 'http://127.0.0.1/' },
  }), { reason: 'invalid configuration' });
});

test('executor fails closed and closes its connection when diagnostic verification fails', async (t) => {
  const calls = mockClient(t, (sql) => (
    sql.startsWith('SELECT') ? { rows: [{ read_only: false }] } : { rows: [] }
  ));
  const executor = createNavigationExecutor({ databaseUrl });
  await assert.rejects(executor.execute({ operation: 'status' }), /could not verify a read-only transaction/);
  assert.deepEqual(calls.slice(-2).map(({ operation }) => operation), ['ROLLBACK', 'end']);
});

test('executor propagates database errors and rolls back before closing', async (t) => {
  const calls = mockClient(t, (sql) => {
    if (sql.startsWith('SELECT')) throw new Error('database unavailable');
    return { rows: [] };
  });
  const executor = createNavigationExecutor({ databaseUrl });
  await assert.rejects(executor.execute({ operation: 'status' }), /database unavailable/);
  assert.deepEqual(calls.slice(-2).map(({ operation }) => operation), ['ROLLBACK', 'end']);
});

test('executor does not report success when rollback cannot be confirmed', async (t) => {
  const calls = mockClient(t, (sql) => {
    if (sql === 'ROLLBACK') throw new Error('rollback failed');
    return sql.startsWith('SELECT') ? { rows: [{ read_only: true }] } : { rows: [] };
  });
  const log = t.mock.method(console, 'error', () => {});
  const executor = createNavigationExecutor({ databaseUrl });
  await assert.rejects(executor.execute({ operation: 'status' }), /rollback failed/);
  assert.equal(calls.at(-1).operation, 'end');
  assert.equal(log.mock.calls.length, 1);
});

test('diagnostic TLS transport pins clients and rejects protected or arbitrary commands', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-executor-test-'));
  let server;
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
  const run = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Executor Test CA', '-days', '1');
  for (const name of ['server', 'client', 'other']) {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    writeFileSync(path.join(directory, `${name}.ext`), name === 'server'
      ? 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'
      : 'extendedKeyUsage=clientAuth\n');
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
  const file = (name) => path.join(directory, name);
  const fingerprint = (name) => new X509Certificate(readFileSync(file(name))).fingerprint256.replaceAll(':', '').toLowerCase();
  const calls = mockClient(t, (sql) => (
    sql.startsWith('SELECT') ? { rows: [{ read_only: true }] } : { rows: [] }
  ));
  t.mock.method(console, 'error', () => {});
  server = await startNavigationExecutorServer({
    databaseUrl, keyPath: file('server.key'), certPath: file('server.crt'), caPath: file('ca.crt'),
    clientFingerprint: fingerprint('client.crt'), port: 0,
  });
  assert.equal(server.address().address, '127.0.0.1');
  const config = {
    port: server.address().port, key: readFileSync(file('client.key')), cert: readFileSync(file('client.crt')),
    ca: readFileSync(file('ca.crt')), serverFingerprint: fingerprint('server.crt'),
  };
  assert.deepEqual(await requestNavigationWorker(config, { operation: 'status' }), { outcome: 'DISABLED' });
  const connections = calls.filter(({ operation }) => operation === 'connect').length;
  const request = (port, text) => new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1', port, key: config.key, cert: config.cert, ca: config.ca,
      rejectUnauthorized: true,
    });
    let response = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('Diagnostic request timed out.')));
    socket.once('secureConnect', () => socket.write(text));
    socket.on('data', (data) => { response += data.toString('utf8'); });
    socket.once('error', reject);
    socket.once('close', () => response ? resolve(JSON.parse(response)) : reject(new Error('No response.')));
  });
  assert.deepEqual(await request(config.port, '{"operation":"status","sql":"COMMIT"}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, '{"operation":"next"}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, '{"operation":"previous","permitId":"permit","proof":{}}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, '{"operation":"consumePermit","permitId":"permit"}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, '{"operation":"issuePolicyPermit","token":"token"}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, '{"operation":"proofStatus","proof":{}}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, '{"operation":"status"}\n{}\n'), { outcome: 'INVALID_REQUEST' });
  assert.deepEqual(await request(config.port, `${'x'.repeat(4097)}\n`), { outcome: 'INVALID_REQUEST' });
  assert.equal(calls.filter(({ operation }) => operation === 'connect').length, connections);
  await assert.rejects(requestNavigationWorker({
    ...config, key: readFileSync(file('other.key')), cert: readFileSync(file('other.crt')),
  }, { operation: 'status' }));
  assert.equal(calls.filter(({ operation }) => operation === 'connect').length, connections);

  child = spawn(process.execPath, [
    fileURLToPath(new URL('../experimental/navigation-executor/start.js', import.meta.url)),
  ], {
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      NAVIGATION_EXECUTOR_DATABASE_URL: databaseUrl,
      NAVIGATION_EXECUTOR_TLS_KEY: file('server.key'),
      NAVIGATION_EXECUTOR_TLS_CERT: file('server.crt'),
      NAVIGATION_EXECUTOR_TLS_CA: file('ca.crt'),
      NAVIGATION_EXECUTOR_DIAGNOSTIC_CLIENT_SHA256: fingerprint('client.crt'),
      NAVIGATION_EXECUTOR_PORT: '0',
      NAVIGATION_EXECUTOR_PROOF_URL: 'https://127.0.0.1:1/',
      NAVIGATION_EXECUTOR_PROOF_CA: file('ca.crt'),
      NAVIGATION_EXECUTOR_PROOF_CERT: file('client.crt'),
      NAVIGATION_EXECUTOR_PROOF_KEY: file('client.key'),
      NAVIGATION_EXECUTOR_PROOF_SERVER_SHA256: fingerprint('server.crt'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  const childPort = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Executor startup timed out.')), 10000);
    child.stdout.setEncoding('utf8').on('data', (data) => {
      output += data;
      const match = output.match(/^READY (\d+)\r?\n/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Executor exited at startup (${code}): ${stderr}`)); });
  });
  assert.deepEqual(await request(childPort, '{"operation":"next"}\n'), { outcome: 'INVALID_REQUEST' });
});
