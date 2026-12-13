import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { requestNavigationWorker } from '../experimental/navigation-worker/client.js';
import { canonicalWorkerRequest } from '../experimental/navigation-worker/protocol.js';
import { InvalidIdentityToken, verifyIdentityToken } from '../experimental/navigation-identity/tokens.js';

const databaseUrl = process.env.NAVIGATION_WORKER_TEST_DATABASE_URL;
const execFileAsync = promisify(execFile);

function certFingerprint(file) {
  return new X509Certificate(readFileSync(file)).fingerprint256.replaceAll(':', '').toLowerCase();
}

function makeCertificates(directory) {
  const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
  const run = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Navigation Test CA', '-days', '1');
  for (const name of ['server', 'client', 'other']) {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    writeFileSync(path.join(directory, `${name}.ext`), name === 'server'
      ? 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'
      : 'extendedKeyUsage=clientAuth\n');
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
}

function authorityFile(file, state) {
  const now = Date.now();
  writeFileSync(file, `${JSON.stringify({
    version: 1, incarnation: 'a'.repeat(64), revision: 'b'.repeat(64), state,
    issuedAtMs: now - 1000, expiresAtMs: now + 59000,
  })}\n`);
}

async function startWorker(directory, authorityPath, url, identityEnvironment = {}) {
  let browserPort;
  if (identityEnvironment.NAVIGATION_WORKER_IDENTITY_PUBLIC_KEY) {
    const reservation = net.createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    browserPort = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
  }
  const worker = spawn(process.execPath, [fileURLToPath(new URL('../experimental/navigation-worker/start.js', import.meta.url))], {
    env: {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      NAVIGATION_WORKER_DATABASE_URL: url,
      NAVIGATION_WORKER_AUTHORITY_PATH: authorityPath,
      NAVIGATION_WORKER_TLS_KEY: path.join(directory, 'server.key'),
      NAVIGATION_WORKER_TLS_CERT: path.join(directory, 'server.crt'),
      NAVIGATION_WORKER_TLS_CA: path.join(directory, 'ca.crt'),
      NAVIGATION_WORKER_CLIENT_SHA256: certFingerprint(path.join(directory, 'client.crt')),
      NAVIGATION_WORKER_PORT: '0',
      ...identityEnvironment,
      ...(browserPort ? {
        NAVIGATION_WORKER_BROWSER_PORT: String(browserPort),
        NAVIGATION_WORKER_BROWSER_ORIGIN: `https://127.0.0.1:${browserPort}`,
        NAVIGATION_WORKER_BROWSER_ALLOWED_ORIGIN: 'https://browser.example.test',
      } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  worker.stderr.setEncoding('utf8').on('data', (data) => { errors += data; });
  let port;
  try {
    port = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Worker startup timed out.')), 10000);
      worker.stdout.setEncoding('utf8').on('data', (data) => {
        output += data;
        const match = output.match(/^READY (\d+)\r?\n/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      worker.once('error', (error) => { clearTimeout(timer); reject(error); });
      worker.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Worker exited at startup (${code}): ${errors}`)); });
    });
  } catch (error) {
    if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
      worker.kill();
      await once(worker, 'exit');
    }
    throw error;
  }
  return { worker, port, browserPort, errors: () => errors };
}

async function requestDirectProof(config, token, body, createProof) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ca: config.ca });
  const send = (route, command) => new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: config.browserPort, agent, method: 'POST', path: route,
      headers: { origin: 'https://browser.example.test', 'content-type': 'application/json' },
    }, (res) => {
      let output = '';
      res.setEncoding('utf8').on('data', (data) => { output += data; });
      res.on('end', () => resolve(JSON.parse(output)));
    });
    req.on('error', reject);
    req.end(JSON.stringify(command));
  });
  try {
    const challenge = await send('/navigation/challenge', { operation: 'challenge', token, request: body });
    if (challenge.outcome !== 'CHALLENGE') return challenge;
    return await send('/navigation/prove', {
      operation: 'prove', token, request: body, challenge: challenge.challenge, ...createProof(challenge),
    });
  } finally {
    agent.destroy();
  }
}

async function startIssuer(directory, url, assertionKeyPath = path.join(directory, 'assertion-public.pem'), assertionKeyId = 'assertion-key') {
  const issuer = spawn(process.execPath, [fileURLToPath(new URL('../experimental/navigation-identity/start.js', import.meta.url))], {
    env: {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      NAVIGATION_ISSUER_PORT: '0',
      NAVIGATION_ISSUER_DATABASE_URL: url,
      NAVIGATION_ISSUER_TLS_KEY: path.join(directory, 'server.key'),
      NAVIGATION_ISSUER_TLS_CERT: path.join(directory, 'server.crt'),
      NAVIGATION_ISSUER_TLS_CA: path.join(directory, 'ca.crt'),
      NAVIGATION_ISSUER_CLIENT_SHA256: certFingerprint(path.join(directory, 'client.crt')),
      NAVIGATION_ASSERTION_PUBLIC_KEY: assertionKeyPath,
      NAVIGATION_ASSERTION_KEY_ID: assertionKeyId,
      NAVIGATION_ASSERTION_ISSUER: 'test-auth-middleware',
      NAVIGATION_ASSERTION_AUDIENCE: 'test-identity-issuer',
      NAVIGATION_ISSUER_SIGNING_KEY: path.join(directory, 'issuer-private.pem'),
      NAVIGATION_ISSUER_KEY_ID: 'delegation-key',
      NAVIGATION_ISSUER_NAME: 'test-identity-issuer',
      NAVIGATION_ISSUER_AUDIENCE: 'test-navigation-worker',
      NAVIGATION_SESSION_ISSUER: 'test-auth-middleware',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  issuer.stderr.setEncoding('utf8').on('data', (data) => { errors += data; });
  try {
    const port = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Identity issuer startup timed out.')), 10000);
      issuer.stdout.setEncoding('utf8').on('data', (data) => {
        output += data;
        const match = output.match(/^READY (\d+)\r?\n/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      issuer.once('error', (error) => { clearTimeout(timer); reject(error); });
      issuer.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Identity issuer exited (${code}): ${errors}`)); });
    });
    return { issuer, port };
  } catch (error) {
    if (issuer.pid && issuer.exitCode === null && issuer.signalCode === null) {
      issuer.kill();
      await once(issuer, 'exit');
    }
    throw error;
  }
}

async function startAuthenticationAuthority(directory, url, keyId = 'assertion-key') {
  const authority = spawn(process.execPath, [
    fileURLToPath(new URL('../experimental/navigation-identity/startAuthenticationAuthority.js', import.meta.url)),
  ], {
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      NAVIGATION_AUTHORITY_PORT: '0',
      NAVIGATION_AUTHORITY_DATABASE_URL: url,
      NAVIGATION_AUTHORITY_TLS_KEY: path.join(directory, 'server.key'),
      NAVIGATION_AUTHORITY_TLS_CERT: path.join(directory, 'server.crt'),
      NAVIGATION_AUTHORITY_TLS_CA: path.join(directory, 'ca.crt'),
      NAVIGATION_AUTHORITY_CLIENT_SHA256: certFingerprint(path.join(directory, 'client.crt')),
      NAVIGATION_AUTHORITY_SIGNING_KEY: path.join(directory, 'authority-private.pem'),
      NAVIGATION_AUTHORITY_KEY_ID: keyId,
      NAVIGATION_AUTHORITY_NAME: 'test-auth-middleware',
      NAVIGATION_AUTHORITY_AUDIENCE: 'test-identity-issuer',
      NAVIGATION_ENABLE_UNSAFE_BEARER_AUTHORITY: 'yes',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  authority.stderr.setEncoding('utf8').on('data', (data) => { errors += data; });
  try {
    const port = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Authentication authority startup timed out.')), 10000);
      authority.stdout.setEncoding('utf8').on('data', (data) => {
        output += data;
        const match = output.match(/^READY (\d+)\r?\n/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      authority.once('error', (error) => { clearTimeout(timer); reject(error); });
      authority.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Authentication authority exited (${code}): ${errors}`)); });
    });
    return { authority, port };
  } catch (error) {
    if (authority.pid && authority.exitCode === null && authority.signalCode === null) {
      authority.kill();
      await once(authority, 'exit');
    }
    throw error;
  }
}

function rawRequest(config, input) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1', port: config.port, ca: config.ca, cert: config.cert, key: config.key,
      rejectUnauthorized: true,
    });
    let output = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Raw request timed out.')); }, 8000);
    socket.once('secureConnect', () => socket.write(input));
    socket.setEncoding('utf8').on('data', (data) => { output += data; });
    socket.once('end', () => {
      clearTimeout(timer);
      if (output) resolve(output);
      else reject(new Error('Connection closed without a response.'));
    });
    socket.once('error', () => { clearTimeout(timer); reject(new Error('TLS connection rejected.')); });
    socket.once('close', () => {
      clearTimeout(timer);
      if (!output) reject(new Error('Connection closed without a response.'));
    });
  });
}

async function waitForWorkerQueries(client, count) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await client.query('SELECT pg_stat_clear_snapshot()');
    const result = await client.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE application_name = 'navigation-worker-prototype' AND wait_event_type = 'Lock'
    `);
    if (result.rows[0].count === count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected worker database transactions did not block.');
}

async function waitForWorkerDisconnect(client) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await client.query('SELECT pg_stat_clear_snapshot()');
    const result = await client.query(`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE application_name = 'navigation-worker-prototype'
    `);
    if (result.rows[0].count === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Worker database sessions did not terminate.');
}

test('isolated navigation worker accepts only authenticated bounded diagnostic commands', { timeout: 60000 }, async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-worker-test-'));
  const authorityPath = path.join(directory, 'authority.json');
  let worker;
  let admin;
  let tableCreated = false;
  try {
    makeCertificates(directory);
    authorityFile(authorityPath, 'open');
    if (databaseUrl) {
      const url = new URL(databaseUrl);
      assert.equal(url.hostname, '127.0.0.1');
      assert.equal(url.pathname, '/snapshot_test_navigation_worker');
      assert.equal([...url.searchParams].length, 0);
      assert.equal(process.env.NAVIGATION_WORKER_TEST_IS_DISPOSABLE, 'yes');
      assert.match(process.env.NAVIGATION_WORKER_TEST_CLUSTER_NAME || '', /^navigation_test_[a-f0-9]{32}$/);
      admin = new pg.Client({ connectionString: databaseUrl });
      await admin.connect();
      const identity = await admin.query(`
        SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
          current_setting('server_version_num') AS version, current_setting('transaction_read_only') AS read_only
      `);
      assert.deepEqual(identity.rows[0], {
        database: 'snapshot_test_navigation_worker', cluster: process.env.NAVIGATION_WORKER_TEST_CLUSTER_NAME,
        version: '180006', read_only: 'off',
      });
      const existing = await admin.query(`
        SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname IN ('navigation_change_journal', 'navigation_worker_commit_test')
      `);
      assert.equal(existing.rows[0].count, 0);
      await admin.query('CREATE TABLE public.navigation_change_journal (id integer)');
      tableCreated = true;
    }

    const started = await startWorker(directory, authorityPath, databaseUrl || 'postgresql://unused:unused@127.0.0.1:1/unavailable');
    worker = started.worker;
    const config = {
      port: started.port,
      ca: readFileSync(path.join(directory, 'ca.crt')),
      cert: readFileSync(path.join(directory, 'client.crt')),
      key: readFileSync(path.join(directory, 'client.key')),
      serverFingerprint: certFingerprint(path.join(directory, 'server.crt')),
    };

    await t.test('mutual TLS and exact peer identity are required', async () => {
      const other = { ...config, cert: readFileSync(path.join(directory, 'other.crt')), key: readFileSync(path.join(directory, 'other.key')) };
      await assert.rejects(rawRequest(other, '{"operation":"status"}\n'));
      await assert.rejects(rawRequest({ ...config, cert: undefined, key: undefined }, '{"operation":"status"}\n'));
      await assert.rejects(requestNavigationWorker({ ...config, serverFingerprint: '0'.repeat(64) }, { operation: 'status' }));
    });

    await t.test('invalid, oversized, SQL, Prisma and transaction commands are rejected', async () => {
      for (const input of [
        'not json\n',
        '{"operation":"status","sql":"SELECT 1"}\n',
        '{"operation":"queryRaw","sql":"SELECT 1"}\n',
        '{"operation":"customer.findMany"}\n',
        '{"operation":"COMMIT"}\n',
        '{"operation":"ROLLBACK"}\n',
        '{"operation":"transaction"}\n',
        '{"operation":"connect"}\n',
        '{"operation":"status"}\n{"operation":"status"}\n',
        `${'x'.repeat(4097)}\n`,
      ]) {
        assert.deepEqual(JSON.parse(await rawRequest(config, input)), { outcome: 'INVALID_REQUEST' });
      }
      await assert.rejects(requestNavigationWorker(config, { operation: 'status', sql: 'SELECT 1' }), /Invalid/);
    });

    await t.test('incomplete requests time out without a response', async () => {
      const socket = tls.connect({
        host: '127.0.0.1', port: config.port, ca: config.ca, cert: config.cert, key: config.key,
        rejectUnauthorized: true,
      });
      let output = '';
      socket.on('data', (data) => { output += data.toString(); });
      await once(socket, 'secureConnect', { signal: AbortSignal.timeout(8000) });
      socket.write('{"operation":');
      await once(socket, 'close', { signal: AbortSignal.timeout(8000) });
      assert.equal(output, '');
    });

    await t.test('protected operation fails closed without verification-only user identity', async () => {
      const response = await requestNavigationWorker(config, { operation: 'registerLease', token: 'legacy-hs256-token', ttlMs: 1000 });
      assert.deepEqual(response, { outcome: 'IDENTITY_VERIFICATION_UNAVAILABLE' });
      assert.equal(JSON.stringify(response).includes('legacy-hs256-token'), false);
      assert.equal(JSON.stringify(response).includes(databaseUrl || 'unused:unused'), false);
    });

    await t.test('caller identity and scope fields are rejected, not treated as authorization', async () => {
      for (const field of [
        { userId: 'other-user' }, { role: 'ADMIN' }, { ccmId: 'other-ccm' },
        { creId: 'other-cre' }, { scope: 'all' }, { contextId: randomUUID() },
        { vehicleId: 'other-ccm-vehicle' },
      ]) {
        const command = { operation: 'registerLease', token: 'unverified', ttlMs: 1000, ...field };
        assert.deepEqual(JSON.parse(await rawRequest(config, `${JSON.stringify(command)}\n`)), { outcome: 'INVALID_REQUEST' });
        await assert.rejects(requestNavigationWorker(config, command), /Invalid/);
      }
    });

    await t.test('legacy, forged, expired and self-issued tokens cannot enable a protected operation', async () => {
      const secret = 'disposable-test-jwt-secret-at-least-32-characters';
      const legacy = execFileSync(process.execPath, [
        '--input-type=module', '-e',
        `const { createToken } = await import(process.argv[1]);
         console.log(createToken({ id: 'real-user', role: 'CRE', ccmId: 'ccm-a' }));`,
        new URL('../src/controllers/authController.js', import.meta.url).href,
      ], {
        env: {
          SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, JWT_SECRET: secret,
          DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unavailable',
        },
        encoding: 'utf8',
      }).trim();
      const decoded = jwt.decode(legacy, { complete: true });
      assert.equal(decoded.header.alg, 'HS256');
      assert.equal(decoded.payload.sub, 'real-user');
      assert.equal(decoded.payload.iss, undefined);
      assert.equal(decoded.payload.aud, undefined);
      assert.equal(decoded.payload.exp - decoded.payload.iat, 8 * 60 * 60);
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const forged = jwt.sign({ sub: 'other-user', role: 'ADMIN', ccmId: 'other-ccm' }, secret, { expiresIn: '5m' });
      assert.equal(jwt.verify(forged, secret).sub, 'other-user');
      const tokens = [
        legacy,
        forged,
        jwt.sign({ sub: 'real-user' }, 'a-different-untrusted-test-signing-key', { expiresIn: '5m' }),
        jwt.sign({ sub: 'real-user' }, secret, { expiresIn: -1 }),
        jwt.sign({ sub: 'real-user' }, secret, { expiresIn: '5m', issuer: 'wrong-issuer', audience: 'wrong-audience' }),
        jwt.sign({ sub: 'real-user', scope: 'navigation' }, privateKey, {
          algorithm: 'RS256', expiresIn: '5m', issuer: 'self-asserted-issuer', audience: 'navigation-worker',
        }),
        'eyJhbGciOiJub25lIn0.eyJzdWIiOiJyZWFsLXVzZXIifQ.',
        'malformed',
      ];
      for (const token of tokens) {
        assert.deepEqual(await requestNavigationWorker(config, { operation: 'registerLease', token, ttlMs: 1000 }),
          { outcome: 'IDENTITY_VERIFICATION_UNAVAILABLE' });
      }
    });

    await t.test('CRM RS256 identity is independently verifiable with only a public key', () => {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const { privateKey: otherPrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const keyId = 'test-key-1';
      const issuer = 'crm-identity';
      const audience = 'navigation-worker';
      const now = Math.floor(Date.now() / 1000);
      const validToken = jwt.sign(
        { iss: issuer, aud: audience, sub: 'real-user', iat: now, exp: now + 30, jti: randomUUID() },
        privateKey,
        { algorithm: 'RS256', keyid: keyId },
      );

      const verified = verifyIdentityToken(validToken, { publicKey, keyId, issuer, audience });
      assert.equal(verified.subject, 'real-user');

      const badTokens = [
        jwt.sign({ iss: issuer, aud: audience, sub: 'real-user', iat: now, exp: now + 30, jti: randomUUID() }, otherPrivateKey, { algorithm: 'RS256', keyid: keyId }),
        jwt.sign({ iss: issuer, aud: audience, sub: 'real-user', iat: now - 120, exp: now - 60, jti: randomUUID() }, privateKey, { algorithm: 'RS256', keyid: keyId }),
        jwt.sign({ iss: 'wrong-issuer', aud: audience, sub: 'real-user', iat: now, exp: now + 30, jti: randomUUID() }, privateKey, { algorithm: 'RS256', keyid: keyId }),
        jwt.sign({ iss: issuer, aud: 'wrong-audience', sub: 'real-user', iat: now, exp: now + 30, jti: randomUUID() }, privateKey, { algorithm: 'RS256', keyid: keyId }),
        jwt.sign({ iss: issuer, aud: audience, sub: 'real-user', iat: now, exp: now + 30, jti: randomUUID() }, 'disposable-test-jwt-secret-at-least-32-characters', { algorithm: 'HS256', keyid: keyId }),
        'eyJhbGciOiJub25lIn0.eyJzdWIiOiJyZWFsLXVzZXIifQ.',
        'malformed',
      ];
      for (const badToken of badTokens) {
        assert.throws(() => verifyIdentityToken(badToken, { publicKey, keyId, issuer, audience }), InvalidIdentityToken);
      }
    });

    await t.test('an unreachable authorization database cannot produce a protected success', async () => {
      const unavailable = await startWorker(directory, authorityPath, 'postgresql://unused:unused@127.0.0.1:1/unavailable');
      try {
        const response = await requestNavigationWorker(
          { ...config, port: unavailable.port },
          { operation: 'registerLease', token: 'unverified', ttlMs: 1000 },
        );
        assert.deepEqual(response, { outcome: 'IDENTITY_VERIFICATION_UNAVAILABLE' });
      } finally {
        unavailable.worker.kill();
        await once(unavailable.worker, 'exit');
      }
    });

    await t.test('a separately launched CRM client receives no worker credential or connection', async () => {
      const script = `
        import { readFileSync } from 'node:fs';
        const { requestNavigationWorker } = await import(process.argv[1]);
        const response = await requestNavigationWorker({
          port: Number(process.argv[2]),
          ca: readFileSync(process.argv[3]), cert: readFileSync(process.argv[4]), key: readFileSync(process.argv[5]),
          serverFingerprint: process.argv[6],
        }, { operation: 'registerLease', token: 'test-token', ttlMs: 1000 });
        console.log(JSON.stringify({ credentialPresent: Object.hasOwn(process.env, 'NAVIGATION_WORKER_DATABASE_URL'), response }));
      `;
      const output = execFileSync(process.execPath, [
        '--input-type=module', '-e', script,
        new URL('../experimental/navigation-worker/client.js', import.meta.url).href,
        String(config.port), path.join(directory, 'ca.crt'), path.join(directory, 'client.crt'),
        path.join(directory, 'client.key'), config.serverFingerprint,
      ], { env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }, encoding: 'utf8' });
      assert.deepEqual(JSON.parse(output), {
        credentialPresent: false, response: { outcome: 'IDENTITY_VERIFICATION_UNAVAILABLE' },
      });
      assert.equal(output.includes(databaseUrl || 'unused:unused'), false);
    });

    await t.test('separate OS identity prevents the CRM from reading worker credentials', {
      skip: 'The test processes share an OS identity; operating-system credential isolation requires host provisioning.',
    }, () => {
      assert.fail('Separate OS identities and environment-access restrictions are not provisioned.');
    });

    await t.test('a worker restart does not reopen a closed authority', async () => {
      authorityFile(authorityPath, 'closed');
      worker.kill();
      await once(worker, 'exit');
      const restarted = await startWorker(directory, authorityPath, databaseUrl || 'postgresql://unused:unused@127.0.0.1:1/unavailable');
      worker = restarted.worker;
      config.port = restarted.port;
      assert.deepEqual(await requestNavigationWorker(config, { operation: 'status' }), { outcome: 'TEMPORARY_UNAVAILABLE' });
      assert.deepEqual(await requestNavigationWorker(config, { operation: 'registerLease', token: 'unverified', ttlMs: 1000 }),
        { outcome: 'IDENTITY_VERIFICATION_UNAVAILABLE' });
      assert.equal(JSON.parse(readFileSync(authorityPath, 'utf8')).state, 'closed');
      authorityFile(authorityPath, 'open');
    });

    if (admin) {
      await t.test('isolated issuer requires a signed identity assertion and a currently active user', async (issuerTest) => {
        const existing = await admin.query("SELECT to_regclass('public.users') AS name");
        assert.equal(existing.rows[0].name, null);
        assert.equal((await admin.query("SELECT to_regclass('public.navigation_consumed_assertions') AS name")).rows[0].name, null);
        const assertionKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const authorityKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const issuerKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const attackerKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
        writeFileSync(path.join(directory, 'assertion-public.pem'), assertionKeys.publicKey.export({ type: 'spki', format: 'pem' }));
        writeFileSync(path.join(directory, 'assertion-private.pem'), assertionKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
        writeFileSync(path.join(directory, 'authority-private.pem'), authorityKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
        writeFileSync(path.join(directory, 'authority-public.pem'), authorityKeys.publicKey.export({ type: 'spki', format: 'pem' }));
        writeFileSync(path.join(directory, 'issuer-private.pem'), issuerKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
        writeFileSync(path.join(directory, 'issuer-public.pem'), issuerKeys.publicKey.export({ type: 'spki', format: 'pem' }));
        await admin.query('CREATE TABLE public.users (id text PRIMARY KEY, status text NOT NULL, role text, "ccmId" text, "gmId" text, username text, email text, password text)');
        await admin.query('CREATE TABLE public.navigation_consumed_assertions ("tokenId" uuid PRIMARY KEY, "consumedAt" timestamptz NOT NULL DEFAULT clock_timestamp())');
        await admin.query(readFileSync(new URL('../experimental/navigation-identity/browserCredentials.sql', import.meta.url), 'utf8'));
        let issuer;
        let verifiedWorker;
        try {
          await admin.query("INSERT INTO public.users (id, status, role, \"ccmId\") VALUES ('real-user', 'active', 'CRE', 'ccm-a'), ('other-user', 'active', 'CRE', 'ccm-a'), ('inactive-user', 'inactive', 'CRE', 'ccm-a')");
          const passwordHash = await bcrypt.hash('authority-test-password', 10);
          await admin.query("UPDATE public.users SET username = 'real-login', password = $1 WHERE id = 'real-user'", [passwordHash]);
          await admin.query("UPDATE public.users SET username = 'inactive-login', password = $1 WHERE id = 'inactive-user'", [passwordHash]);
          const browserKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
          const browserPem = browserKeys.publicKey.export({ type: 'spki', format: 'pem' });
          const jwk = browserKeys.publicKey.export({ format: 'jwk' });
          const thumbprint = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
          const sessionId = randomBytes(32).toString('base64url');
          await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
            'worker_browser_credential', 'real-user', browserPem, thumbprint,
          ]);
          await admin.query(`
            INSERT INTO public.navigation_browser_sessions
              (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
            VALUES ($1, $2, 'real-user', 'worker_browser_credential', $3, $4, 'test-auth-middleware',
              'test-identity-issuer', 'navigation-delegation', clock_timestamp() + interval '5 minutes')
          `, [sessionId, createHash('sha256').update(randomBytes(32)).digest('hex'), thumbprint,
            createHash('sha256').update(browserPem).digest('hex')]);
          let startedIssuer = await startIssuer(directory, databaseUrl);
          issuer = startedIssuer.issuer;
          const issuerConfig = { ...config, port: startedIssuer.port };
          const makeAssertion = (subject, key = assertionKeys.privateKey, overrides = {}) => {
            const now = Math.floor(Date.now() / 1000);
            return jwt.sign({
              iss: 'test-auth-middleware', aud: 'test-identity-issuer', sub: subject,
              iat: now, exp: now + 60, jti: randomUUID(), ...overrides,
            }, key, { algorithm: 'RS256', keyid: 'assertion-key' });
          };
          const buildIssue = async (target, identityAssertion) => {
            const challengeResponse = JSON.parse(await rawRequest(target, `${JSON.stringify({
              operation: 'challenge', sessionId, audience: 'test-identity-issuer',
            })}\n`));
            if (challengeResponse.outcome !== 'CHALLENGE') return { denial: challengeResponse };
            const command = {
              operation: 'issue', identityAssertion, sessionId, challenge: challengeResponse.challenge,
              method: 'POST', target: '/navigation/issue', audience: 'test-identity-issuer',
              bodyHash: createHash('sha256').update(JSON.stringify({ identityAssertion, sessionId })).digest('hex'),
              timestamp: Math.floor(Date.now() / 1000),
            };
            const message = ['navigation-issuer-proof-v1', command.method, command.target, command.bodyHash,
              command.audience, command.sessionId, command.challenge, String(command.timestamp), thumbprint].join('\n');
            command.signature = sign('sha256', Buffer.from(message), {
              key: browserKeys.privateKey, dsaEncoding: 'ieee-p1363',
            }).toString('base64url');
            return { command };
          };
          const issueWithConfig = async (target, identityAssertion, extra = {}) => {
            const { command, denial } = await buildIssue(target, identityAssertion);
            if (denial) return denial;
            return JSON.parse(await rawRequest(target, `${JSON.stringify({ ...command, ...extra })}\n`));
          };
          const issue = (identityAssertion, extra = {}) => issueWithConfig(issuerConfig, identityAssertion, extra);
          const assertion = makeAssertion('real-user');
          await assert.rejects(rawRequest({
            ...issuerConfig, cert: readFileSync(path.join(directory, 'other.crt')),
            key: readFileSync(path.join(directory, 'other.key')),
          }, `${JSON.stringify({ operation: 'issue', identityAssertion: assertion })}\n`));
          assert.deepEqual(await issue(assertion, { userId: 'other-user' }), { outcome: 'INVALID_REQUEST' });
          assert.deepEqual(await issue(assertion, { role: 'ADMIN', ccmId: 'other-ccm' }), { outcome: 'INVALID_REQUEST' });
          assert.deepEqual(await issue(makeAssertion('real-user', attackerKeys.privateKey)), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('real-user', assertionKeys.privateKey, { aud: 'other' })), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('real-user', assertionKeys.privateKey, { iss: 'other' })), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('real-user', assertionKeys.privateKey, { role: 'ADMIN' })), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('real-user', assertionKeys.privateKey, {
            iat: Math.floor(Date.now() / 1000) - 30, exp: Math.floor(Date.now() / 1000) - 1,
          })), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('inactive-user')), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('missing-user')), { outcome: 'IDENTITY_DENIED' });
          const issued = await issue(assertion);
          assert.equal(issued.outcome, 'ISSUED');
          const claims = jwt.verify(issued.token, issuerKeys.publicKey, {
            algorithms: ['RS256'], issuer: 'test-identity-issuer', audience: 'test-navigation-worker',
          });
          assert.equal(claims.sub, 'real-user');
          assert.equal(claims.purpose, 'navigation-delegation');
          assert.equal(claims.role, undefined);
          assert.equal(claims.ccmId, undefined);
          assert.ok(claims.exp - claims.iat <= 60);
          assert.deepEqual(await issue(assertion), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await issue(makeAssertion('real-user', assertionKeys.privateKey, {
            jti: jwt.decode(assertion).jti,
          })), { outcome: 'IDENTITY_DENIED' });
          const concurrentAssertion = makeAssertion('real-user');
          const peer = await startIssuer(directory, databaseUrl);
          try {
            const concurrent = await Promise.all([
              issue(concurrentAssertion),
              issueWithConfig({ ...issuerConfig, port: peer.port }, concurrentAssertion),
            ]);
            assert.deepEqual(concurrent.map((result) => result.outcome).sort(), ['IDENTITY_DENIED', 'ISSUED']);
            const { command } = await buildIssue(issuerConfig, makeAssertion('real-user'));
            const duplicate = await Promise.all([
              rawRequest(issuerConfig, `${JSON.stringify(command)}\n`).then(JSON.parse),
              rawRequest({ ...issuerConfig, port: peer.port }, `${JSON.stringify(command)}\n`).then(JSON.parse),
            ]);
            assert.deepEqual(duplicate.map((result) => result.outcome).sort(), ['IDENTITY_DENIED', 'ISSUED']);
          } finally {
            peer.issuer.kill();
            await once(peer.issuer, 'exit');
          }
          const beforeRestart = await buildIssue(issuerConfig, makeAssertion('real-user'));
          issuer.kill();
          await once(issuer, 'exit');
          startedIssuer = await startIssuer(directory, databaseUrl);
          issuer = startedIssuer.issuer;
          issuerConfig.port = startedIssuer.port;
          assert.deepEqual(await issue(assertion), { outcome: 'IDENTITY_DENIED' });
          assert.equal(JSON.parse(await rawRequest(issuerConfig, `${JSON.stringify(beforeRestart.command)}\n`)).outcome, 'ISSUED');
          assert.equal((await issue(makeAssertion('real-user'))).outcome, 'ISSUED');
          const verificationEnvironment = {
            NAVIGATION_WORKER_IDENTITY_PUBLIC_KEY: path.join(directory, 'issuer-public.pem'),
            NAVIGATION_WORKER_IDENTITY_KEY_ID: 'delegation-key',
            NAVIGATION_WORKER_IDENTITY_ISSUER: 'test-identity-issuer',
            NAVIGATION_WORKER_IDENTITY_AUDIENCE: 'test-navigation-worker',
            NAVIGATION_SESSION_ISSUER: 'test-auth-middleware',
          };
          const startedVerified = await startWorker(directory, authorityPath, databaseUrl, verificationEnvironment);
          verifiedWorker = startedVerified.worker;
          const verifiedConfig = { ...config, port: startedVerified.port, browserPort: startedVerified.browserPort };
          const diagnosticToken = jwt.sign({
            iss: 'test-identity-issuer', aud: 'test-navigation-worker', sub: 'real-user',
            sid: sessionId, cnf: { jkt: thumbprint }, purpose: 'navigation-delegation',
            iat: claims.iat, exp: claims.exp, jti: randomUUID(),
          }, issuerKeys.privateKey, { algorithm: 'RS256', keyid: 'delegation-key' });
          const prove = (workerConfig, request) => requestDirectProof(workerConfig, diagnosticToken, request,
            ({ challenge, channelBinding }) => {
              const timestamp = Math.floor(Date.now() / 1000);
              const nonce = randomBytes(32).toString('base64url');
              const hash = (value) => createHash('sha256').update(value).digest('hex');
              const message = ['navigation-worker-https-proof-v1', 'POST',
                `https://127.0.0.1:${workerConfig.browserPort}/navigation/prove`, 'test-navigation-worker', request.operation,
                hash(canonicalWorkerRequest(request)), hash(diagnosticToken), jwt.decode(diagnosticToken).jti, sessionId,
                challenge, nonce, String(timestamp), channelBinding, thumbprint].join('\n');
              return { timestamp, nonce, signature: sign('sha256', Buffer.from(message), {
                key: browserKeys.privateKey, dsaEncoding: 'ieee-p1363',
              }).toString('base64url') };
            });
          assert.deepEqual(await requestNavigationWorker(verifiedConfig, {
            operation: 'registerLease', token: issued.token, ttlMs: 1000,
          }), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await requestNavigationWorker(verifiedConfig, {
            operation: 'registerLease', token: diagnosticToken, ttlMs: 1000,
          }), { outcome: 'IDENTITY_DENIED' });
          assert.deepEqual(await prove(verifiedConfig, { operation: 'registerLease', ttlMs: 1000 }),
            { outcome: 'AUTHORIZATION_UNAVAILABLE' });
          assert.deepEqual(await requestNavigationWorker(verifiedConfig, {
            operation: 'registerLease', token: assertion, ttlMs: 1000,
          }), { outcome: 'IDENTITY_DENIED' });

          await issuerTest.test('independent authority verifies credentials and issuer consumes its assertions', async () => {
            let startedAuthority = await startAuthenticationAuthority(directory, databaseUrl);
            let authority = startedAuthority.authority;
            const authorityConfig = { ...config, port: startedAuthority.port };
            const authorityIssuer = await startIssuer(directory, databaseUrl, path.join(directory, 'authority-public.pem'));
            const trustedIssuerConfig = { ...config, port: authorityIssuer.port };
            const auth = async (command) => JSON.parse(await rawRequest(
              authorityConfig, `${JSON.stringify(command)}\n`,
            ));
            const authenticate = (overrides = {}) => auth({
              operation: 'authenticate', identifier: 'real-login', password: 'authority-test-password', ...overrides,
            });
            const issueAuthority = (identityAssertion) => issueWithConfig(trustedIssuerConfig, identityAssertion);
            try {
              await assert.rejects(rawRequest({
                ...authorityConfig, cert: readFileSync(path.join(directory, 'other.crt')),
                key: readFileSync(path.join(directory, 'other.key')),
              }, `${JSON.stringify({ operation: 'authenticate', identifier: 'real-login', password: 'authority-test-password' })}\n`));
              await assert.rejects(rawRequest({ ...authorityConfig, cert: undefined, key: undefined },
                `${JSON.stringify({ operation: 'authenticate', identifier: 'real-login', password: 'authority-test-password' })}\n`));
              assert.deepEqual(await auth({ operation: 'sign', userId: 'other-user' }), { outcome: 'INVALID_REQUEST' });
              assert.deepEqual(await authenticate({ userId: 'other-user' }), { outcome: 'INVALID_REQUEST' });
              assert.deepEqual(await authenticate({ role: 'ADMIN', ccmId: 'other' }), { outcome: 'INVALID_REQUEST' });
              assert.deepEqual(await auth({ operation: 'authenticate', identifier: 'real-login' }), { outcome: 'INVALID_REQUEST' });
              assert.deepEqual(await authenticate({ password: 'wrong-password' }), { outcome: 'AUTHENTICATION_DENIED' });
              assert.deepEqual(await authenticate({ identifier: 'missing-login' }), { outcome: 'AUTHENTICATION_DENIED' });
              assert.deepEqual(await authenticate({ identifier: 'inactive-login' }), { outcome: 'AUTHENTICATION_DENIED' });
              await admin.query("UPDATE public.users SET username = 'real-login' WHERE id = 'other-user'");
              assert.deepEqual(await authenticate(), { outcome: 'TEMPORARY_UNAVAILABLE' });
              await admin.query("UPDATE public.users SET username = NULL WHERE id = 'other-user'");

              const authenticated = await authenticate({ identifier: ' REAL-LOGIN ' });
              assert.equal(authenticated.outcome, 'AUTHENTICATED');
              const identity = jwt.verify(authenticated.assertion, authorityKeys.publicKey, {
                algorithms: ['RS256'], issuer: 'test-auth-middleware', audience: 'test-identity-issuer',
              });
              assert.equal(identity.sub, 'real-user');
              assert.equal(identity.role, undefined);
              assert.ok(identity.exp - identity.iat <= 30);
              assert.equal(jwt.decode(authenticated.assertion, { complete: true }).header.kid, 'assertion-key');
              assert.deepEqual(await issue(authenticated.assertion), { outcome: 'IDENTITY_DENIED' });
              assert.deepEqual(await issueAuthority(makeAssertion('other-user')), { outcome: 'IDENTITY_DENIED' });
              assert.deepEqual(await issueAuthority(makeAssertion('real-user', authorityKeys.privateKey, { iss: 'wrong' })), { outcome: 'IDENTITY_DENIED' });
              assert.deepEqual(await issueAuthority(makeAssertion('real-user', authorityKeys.privateKey, { aud: 'wrong' })), { outcome: 'IDENTITY_DENIED' });
              assert.deepEqual(await issueAuthority(makeAssertion('real-user', authorityKeys.privateKey, {
                iat: Math.floor(Date.now() / 1000) - 30, exp: Math.floor(Date.now() / 1000) - 1,
              })), { outcome: 'IDENTITY_DENIED' });
              const results = await Promise.all([issueAuthority(authenticated.assertion), issueAuthority(authenticated.assertion)]);
              assert.deepEqual(results.map((result) => result.outcome).sort(), ['IDENTITY_DENIED', 'ISSUED']);
              const delegation = results.find((result) => result.outcome === 'ISSUED').token;
              assert.equal(jwt.verify(delegation, issuerKeys.publicKey, { algorithms: ['RS256'] }).sub, 'real-user');
              assert.deepEqual(await requestNavigationWorker(verifiedConfig, {
                operation: 'registerLease', token: delegation, ttlMs: 1000,
              }), { outcome: 'IDENTITY_DENIED' });
              assert.deepEqual(await requestNavigationWorker(verifiedConfig, {
                operation: 'registerLease', token: authenticated.assertion, ttlMs: 1000,
              }), { outcome: 'IDENTITY_DENIED' });

              await admin.query("UPDATE public.users SET status = 'inactive' WHERE id = 'real-user'");
              assert.deepEqual(await authenticate(), { outcome: 'AUTHENTICATION_DENIED' });
              await admin.query("UPDATE public.users SET status = 'active' WHERE id = 'real-user'");
              authority.kill();
              await once(authority, 'exit');
              await assert.rejects(authenticate());
              startedAuthority = await startAuthenticationAuthority(directory, databaseUrl);
              authority = startedAuthority.authority;
              authorityConfig.port = startedAuthority.port;
              assert.deepEqual(await issueAuthority(authenticated.assertion), { outcome: 'IDENTITY_DENIED' });
              const beforeRotation = await authenticate();
              assert.equal(beforeRotation.outcome, 'AUTHENTICATED');

              authority.kill();
              await once(authority, 'exit');
              const replacement = generateKeyPairSync('rsa', { modulusLength: 2048 });
              writeFileSync(path.join(directory, 'authority-private.pem'), replacement.privateKey.export({ type: 'pkcs8', format: 'pem' }));
              writeFileSync(path.join(directory, 'authority-rotated-public.pem'), replacement.publicKey.export({ type: 'spki', format: 'pem' }));
              startedAuthority = await startAuthenticationAuthority(directory, databaseUrl, 'rotated-key');
              authority = startedAuthority.authority;
              authorityConfig.port = startedAuthority.port;
              const rotated = await authenticate();
              assert.equal(rotated.outcome, 'AUTHENTICATED');
              assert.deepEqual(await issueAuthority(rotated.assertion), { outcome: 'IDENTITY_DENIED' });
              const rotatedIssuer = await startIssuer(directory, databaseUrl, path.join(directory, 'authority-rotated-public.pem'), 'rotated-key');
              try {
                const issueRotated = (identityAssertion) => issueWithConfig({ ...config, port: rotatedIssuer.port }, identityAssertion);
                assert.deepEqual(await issueRotated(beforeRotation.assertion), { outcome: 'IDENTITY_DENIED' });
                assert.equal((await issueRotated(rotated.assertion)).outcome, 'ISSUED');
              } finally {
                rotatedIssuer.issuer.kill();
                await once(rotatedIssuer.issuer, 'exit');
              }
            } finally {
              await admin.query("UPDATE public.users SET status = 'active' WHERE id = 'real-user'");
              await admin.query("UPDATE public.users SET username = NULL WHERE id = 'other-user'");
              if (authority.exitCode === null && authority.signalCode === null) {
                authority.kill();
                await once(authority, 'exit');
              }
              authorityIssuer.issuer.kill();
              await once(authorityIssuer.issuer, 'exit');
            }
            const unavailable = await startAuthenticationAuthority(directory, 'postgresql://unused:unused@127.0.0.1:1/unavailable', 'rotated-key');
            try {
              const result = await rawRequest({ ...config, port: unavailable.port }, `${JSON.stringify({
                operation: 'authenticate', identifier: 'real-login', password: 'authority-test-password',
              })}\n`);
              assert.deepEqual(JSON.parse(result), { outcome: 'TEMPORARY_UNAVAILABLE' });
            } finally {
              unavailable.authority.kill();
              await once(unavailable.authority, 'exit');
            }
          });

          await issuerTest.test('middleware derives its assertion from authenticated identity, not request claims', async () => {
            const script = `
              const { prisma } = await import(process.argv[1]);
              const { navigationDelegationMiddleware } = await import(process.argv[2]);
              const { default: jwt } = await import('jsonwebtoken');
              prisma.user.findUnique = async ({ where }) => ({
                id: where.id, status: 'active', role: 'CRE', ccmId: 'ccm-a',
              });
              const response = () => ({
                locals: {}, code: 200,
                status(value) { this.code = value; return this; },
                json(value) { this.body = value; return this; },
              });
              const req = {
                headers: { authorization: 'Bearer ' + jwt.sign({ sub: 'real-user' }, process.env.JWT_SECRET, { expiresIn: '5m' }) },
                cookies: {}, user: { id: 'other-user', role: 'ADMIN' },
                body: { userId: 'other-user', role: 'ADMIN', identityAssertion: 'forged' },
              };
              const res = response();
              let called = false;
              await navigationDelegationMiddleware(req, res, () => { called = true; });
              const invalid = response();
              let invalidCalled = false;
              await navigationDelegationMiddleware({ headers: {}, cookies: {}, user: { id: 'real-user' } },
                invalid, () => { invalidCalled = true; });
              await prisma.$disconnect();
              console.log(JSON.stringify({ called, code: res.code, token: res.locals.navigationDelegationToken,
                invalidCalled, invalidCode: invalid.code, invalidToken: invalid.locals.navigationDelegationToken || null }));
            `;
            const { stdout } = await execFileAsync(process.execPath, [
              '--input-type=module', '-e', script,
              new URL('../src/config/prisma.js', import.meta.url).href,
              new URL('../experimental/navigation-identity/crmMiddleware.js', import.meta.url).href,
            ], {
              encoding: 'utf8',
              timeout: 15000,
              env: {
                SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
                DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unavailable',
                JWT_SECRET: 'disposable-test-jwt-secret-at-least-32-characters',
                NAVIGATION_ASSERTION_SIGNING_KEY: path.join(directory, 'assertion-private.pem'),
                NAVIGATION_ASSERTION_KEY_ID: 'assertion-key',
                NAVIGATION_ASSERTION_ISSUER: 'test-auth-middleware',
                NAVIGATION_ASSERTION_AUDIENCE: 'test-identity-issuer',
                NAVIGATION_ISSUER_TLS_CLIENT_KEY: path.join(directory, 'client.key'),
                NAVIGATION_ISSUER_TLS_CLIENT_CERT: path.join(directory, 'client.crt'),
                NAVIGATION_ISSUER_TLS_CA: path.join(directory, 'ca.crt'),
                NAVIGATION_ISSUER_SERVER_SHA256: config.serverFingerprint,
                NAVIGATION_ISSUER_PORT: String(startedIssuer.port),
              },
            });
            const result = JSON.parse(stdout);
            assert.equal(result.called, false);
            assert.equal(result.code, 503);
            assert.equal(result.invalidCalled, false);
            assert.equal(result.invalidCode, 401);
            assert.equal(result.invalidToken, null);
            assert.equal(result.token, undefined);
          });

          await issuerTest.test('other code sharing the CRM OS identity cannot read the assertion signing key', {
            todo: 'The current process and OS identity cannot isolate the middleware key from other CRM code.',
          }, () => {
            assert.throws(() => readFileSync(path.join(directory, 'assertion-private.pem')));
          });

          await issuerTest.test('a forged subject signed by code sharing the CRM key cannot obtain a delegation', {
            todo: 'CRM code can access the assertion key and sign an arbitrary active user identity.',
          }, async () => {
            assert.deepEqual(await issue(makeAssertion('other-user')), { outcome: 'IDENTITY_DENIED' });
          });

          await issuerTest.test('master-row checks use one current database snapshot and never enable navigation', async () => {
            const names = ['navigation_contexts', 'navigation_context_entries', 'vehicles', 'master_call_lists'];
            for (const name of names) {
              const found = await admin.query('SELECT to_regclass($1) AS name', [`public.${name}`]);
              assert.equal(found.rows[0].name, null);
            }
            await admin.query(`
              CREATE TABLE public.navigation_contexts (id uuid PRIMARY KEY, "ownerId" text, list text);
              CREATE TABLE public.navigation_context_entries ("contextId" uuid, "rowId" text, "customerId" text, "vehicleId" text);
              CREATE TABLE public.vehicles (id text PRIMARY KEY, "customerId" text, "ccmId" text);
              CREATE TABLE public.master_call_lists (id text PRIMARY KEY, "vehicleId" text, "ccmId" text, "ownerUserId" text)
            `);
            const contextId = randomUUID();
            try {
              await admin.query('INSERT INTO public.navigation_contexts VALUES ($1, $2, $3)', [contextId, 'real-user', 'master']);
              await admin.query("INSERT INTO public.vehicles VALUES ('v1', 'customer-1', 'ccm-a'), ('v2', 'customer-1', 'ccm-b')");
              await admin.query("INSERT INTO public.master_call_lists VALUES ('row-1', 'v1', 'ccm-a', 'real-user'), ('row-2', 'v2', 'ccm-b', 'real-user')");
              await admin.query("INSERT INTO public.navigation_context_entries VALUES ($1, 'row-1', 'customer-1', 'v1'), ($1, 'row-2', 'customer-1', 'v2')", [contextId]);
              const check = (rowId = 'row-1', context = contextId) => prove(verifiedConfig, {
                operation: 'authorizeMasterRow', contextId: context, rowId,
              });
              await assert.rejects(requestNavigationWorker(verifiedConfig, {
                operation: 'authorizeMasterRow', token: diagnosticToken, contextId, rowId: 'row-1', role: 'ADMIN',
              }), /Invalid/);
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_UNAVAILABLE' });
              assert.deepEqual(await check('row-2'), { outcome: 'AUTHORIZATION_DENIED' });
              assert.deepEqual(await check('missing'), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.navigation_contexts SET \"ownerId\" = 'other-user' WHERE id = $1", [contextId]);
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.navigation_contexts SET \"ownerId\" = 'real-user' WHERE id = $1", [contextId]);
              await admin.query("UPDATE public.users SET \"ccmId\" = 'ccm-b' WHERE id = 'real-user'");
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.users SET \"ccmId\" = 'ccm-a', role = 'FREE_SERVICE_CRE' WHERE id = 'real-user'");
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.users SET role = 'CRE' WHERE id = 'real-user'");
              await admin.query("UPDATE public.master_call_lists SET \"ownerUserId\" = 'other-user' WHERE id = 'row-1'");
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.master_call_lists SET \"ownerUserId\" = 'real-user' WHERE id = 'row-1'");
              await admin.query("UPDATE public.master_call_lists SET \"ccmId\" = 'ccm-b' WHERE id = 'row-1'");
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.master_call_lists SET \"ccmId\" = 'ccm-a' WHERE id = 'row-1'");
              await admin.query("DELETE FROM public.master_call_lists WHERE id = 'row-1'");
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("INSERT INTO public.master_call_lists VALUES ('row-1', 'v1', 'ccm-a', 'real-user')");
              await admin.query("UPDATE public.navigation_context_entries SET \"customerId\" = 'wrong' WHERE \"rowId\" = 'row-1'");
              assert.deepEqual(await check(), { outcome: 'AUTHORIZATION_DENIED' });
              await admin.query("UPDATE public.navigation_context_entries SET \"customerId\" = 'customer-1' WHERE \"rowId\" = 'row-1'");
              for (const [change, restore] of [
                ["UPDATE public.users SET status = 'inactive' WHERE id = 'real-user'", "UPDATE public.users SET status = 'active' WHERE id = 'real-user'"],
                ["UPDATE public.users SET role = 'FREE_SERVICE_CRE' WHERE id = 'real-user'", "UPDATE public.users SET role = 'CRE' WHERE id = 'real-user'"],
                ["UPDATE public.users SET \"ccmId\" = 'ccm-b' WHERE id = 'real-user'", "UPDATE public.users SET \"ccmId\" = 'ccm-a' WHERE id = 'real-user'"],
                ["UPDATE public.master_call_lists SET \"ownerUserId\" = 'other-user' WHERE id = 'row-1'", "UPDATE public.master_call_lists SET \"ownerUserId\" = 'real-user' WHERE id = 'row-1'"],
              ]) {
                await admin.query('BEGIN');
                try {
                  await admin.query(change);
                  assert.deepEqual(await check(), { outcome: change.includes('public.users')
                    ? 'TEMPORARY_UNAVAILABLE' : 'AUTHORIZATION_UNAVAILABLE' });
                  await admin.query('COMMIT');
                } catch (error) {
                  await admin.query('ROLLBACK');
                  throw error;
                }
                assert.deepEqual(await check(), { outcome: change.includes("status = 'inactive'")
                  ? 'IDENTITY_DENIED' : 'AUTHORIZATION_DENIED' });
                await admin.query(restore);
              }
            } finally {
              await admin.query('DROP TABLE public.navigation_context_entries, public.navigation_contexts, public.master_call_lists, public.vehicles');
            }
          });

          await issuerTest.test('protected checks reject expired identity and unavailable authorization database', async () => {
            const now = Math.floor(Date.now() / 1000);
            const expired = jwt.sign({
              iss: 'test-identity-issuer', aud: 'test-navigation-worker', sub: 'real-user',
              iat: now - 30, exp: now - 1, jti: randomUUID(),
            }, issuerKeys.privateKey, { algorithm: 'RS256', keyid: 'delegation-key' });
            assert.deepEqual(await requestNavigationWorker(verifiedConfig, {
              operation: 'registerLease', token: expired, ttlMs: 1000,
            }), { outcome: 'IDENTITY_DENIED' });
            const unavailable = await startWorker(directory, authorityPath,
              'postgresql://unused:unused@127.0.0.1:1/unavailable', verificationEnvironment);
            try {
              assert.deepEqual(await prove({ ...config, port: unavailable.port, browserPort: unavailable.browserPort }, {
                operation: 'registerLease', ttlMs: 1000,
              }), { outcome: 'TEMPORARY_UNAVAILABLE' });
            } finally {
              unavailable.worker.kill();
              await once(unavailable.worker, 'exit');
            }
          });

          await admin.query("UPDATE public.users SET status = 'inactive' WHERE id = 'real-user'");
          assert.deepEqual(await issue(makeAssertion('real-user')), { outcome: 'IDENTITY_DENIED' });
          await issuerTest.test('missing replay state fails closed', async () => {
            await admin.query("UPDATE public.users SET status = 'active' WHERE id = 'real-user'");
            const pending = makeAssertion('real-user');
            await admin.query('ALTER TABLE public.navigation_consumed_assertions RENAME TO navigation_consumed_assertions_test_hidden');
            try {
              assert.deepEqual(await issue(pending), { outcome: 'TEMPORARY_UNAVAILABLE' });
            } finally {
              await admin.query('ALTER TABLE public.navigation_consumed_assertions_test_hidden RENAME TO navigation_consumed_assertions');
            }
            assert.equal((await issue(pending)).outcome, 'ISSUED');
          });

          await issuerTest.test('a full persistent replay ledger fails closed', async () => {
            await admin.query("UPDATE public.users SET status = 'active' WHERE id = 'real-user'");
            await admin.query(`
              INSERT INTO public.navigation_consumed_assertions ("tokenId")
              SELECT md5('capacity-' || n)::uuid
              FROM generate_series(1, 10000 - (SELECT count(*)::int FROM public.navigation_consumed_assertions)) n
            `);
            assert.deepEqual(await issue(makeAssertion('real-user')), { outcome: 'TEMPORARY_UNAVAILABLE' });
            const count = await admin.query('SELECT count(*)::int AS count FROM public.navigation_consumed_assertions');
            assert.equal(count.rows[0].count, 10000);
          });
        } finally {
          for (const process of [verifiedWorker, issuer]) {
            if (process && process.exitCode === null && process.signalCode === null) {
              process.kill();
              await once(process, 'exit');
            }
          }
          await admin.query('DROP TABLE public.navigation_issuer_challenges, public.navigation_browser_sessions, public.navigation_browser_enrollment_grants, public.navigation_browser_credentials, public.navigation_consumed_assertions, public.users');
        }
      });

      await t.test('worker owns a read-only database transaction and returns no client or credential', async () => {
        const response = await requestNavigationWorker(config, { operation: 'status' });
        assert.deepEqual(response, { outcome: 'DISABLED' });
        assert.equal(JSON.stringify(response).includes(databaseUrl), false);
        const sessions = await admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'navigation-worker-prototype'");
        assert.equal(sessions.rows[0].count, 0);
      });

      await t.test('a database write attempted by the diagnostic query is rejected and leaves no effects', async () => {
        await admin.query('DROP TABLE public.navigation_change_journal');
        tableCreated = false;
        try {
          await admin.query('CREATE TABLE public.navigation_worker_effect_test (id integer)');
          await admin.query(`
            CREATE FUNCTION public.navigation_worker_effect() RETURNS integer LANGUAGE plpgsql AS $$
            BEGIN INSERT INTO public.navigation_worker_effect_test VALUES (1); RETURN 1; END $$
          `);
          await admin.query('CREATE VIEW public.navigation_change_journal AS SELECT public.navigation_worker_effect() AS id');
          assert.deepEqual(await requestNavigationWorker(config, { operation: 'status' }), { outcome: 'TEMPORARY_UNAVAILABLE' });
          assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.navigation_worker_effect_test')).rows[0].count, 0);
          await waitForWorkerDisconnect(admin);
        } finally {
          await admin.query('DROP VIEW IF EXISTS public.navigation_change_journal');
          await admin.query('DROP FUNCTION IF EXISTS public.navigation_worker_effect()');
          await admin.query('DROP TABLE IF EXISTS public.navigation_worker_effect_test');
          await admin.query('CREATE TABLE public.navigation_change_journal (id integer)');
          tableCreated = true;
        }
      });

      await t.test('bounded transactions and worker termination fail closed', async () => {
        await admin.query('BEGIN');
        try {
          await admin.query('LOCK TABLE public.navigation_change_journal IN ACCESS EXCLUSIVE MODE');
          const first = requestNavigationWorker(config, { operation: 'status' });
          const second = requestNavigationWorker(config, { operation: 'status' });
          first.catch(() => {});
          second.catch(() => {});
          await waitForWorkerQueries(admin, 2);
          assert.deepEqual(await requestNavigationWorker(config, { operation: 'status' }), { outcome: 'BUSY' });
          worker.kill();
          await once(worker, 'exit');
          const outcomes = await Promise.allSettled([first, second]);
          assert.ok(outcomes.every((outcome) => outcome.status === 'rejected'));
          await waitForWorkerDisconnect(admin);
        } finally {
          await admin.query('ROLLBACK');
        }
      });

      await t.test('ambiguous commit cannot be blindly retried without an operation record', {
        todo: 'The candidate schema has no operation ID and committed-result reconciliation.',
      }, async () => {
        await admin.query('CREATE TABLE public.navigation_worker_commit_test (id uuid PRIMARY KEY, logical_operation text NOT NULL)');
        try {
          await admin.query('BEGIN');
          await admin.query('INSERT INTO public.navigation_worker_commit_test VALUES ($1, $2)', [randomUUID(), 'same-request']);
          await admin.query('COMMIT');
          // The committed response is lost; blindly re-executing the logical operation duplicates it.
          await admin.query('INSERT INTO public.navigation_worker_commit_test VALUES ($1, $2)', [randomUUID(), 'same-request']);
          const rows = await admin.query("SELECT count(*)::int AS count FROM public.navigation_worker_commit_test WHERE logical_operation = 'same-request'");
          assert.equal(rows.rows[0].count, 1, 'a blind retry duplicated a committed logical operation');
        } finally {
          await admin.query('DROP TABLE public.navigation_worker_commit_test');
        }
      });
    }
    assert.equal(started.errors().includes(databaseUrl || 'unused:unused'), false);
  } finally {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      worker.kill();
      await once(worker, 'exit');
    }
    if (admin) {
      if (tableCreated) await admin.query('DROP TABLE public.navigation_change_journal');
      await admin.end();
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
