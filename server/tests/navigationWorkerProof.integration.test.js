import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import { startNavigationWorker } from '../experimental/navigation-worker/worker.js';
import { canonicalWorkerRequest } from '../experimental/navigation-worker/protocol.js';

const databaseUrl = process.env.NAVIGATION_POP_TEST_DATABASE_URL;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(32).toString('base64url');

function certificates(directory) {
  const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
  const run = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Worker Test CA', '-days', '1');
  for (const name of ['server', 'client', 'other']) {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    writeFileSync(path.join(directory, `${name}.ext`), name === 'server'
      ? 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' : 'extendedKeyUsage=clientAuth\n');
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
}

async function connect(port, directory, name = 'client') {
  const socket = tls.connect({
    host: '127.0.0.1', port, ca: readFileSync(path.join(directory, 'ca.crt')),
    cert: readFileSync(path.join(directory, `${name}.crt`)), key: readFileSync(path.join(directory, `${name}.key`)),
    rejectUnauthorized: true,
  });
  socket.setTimeout(8000, () => socket.destroy(new Error('Worker connection timed out.')));
  await once(socket, 'secureConnect');
  let buffer = '';
  let resolveLine;
  let rejectLine;
  socket.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    const newline = buffer.indexOf('\n');
    if (newline >= 0 && resolveLine) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const resolve = resolveLine;
      resolveLine = null;
      rejectLine = null;
      resolve(JSON.parse(line));
    }
  });
  socket.on('error', (error) => { if (rejectLine) rejectLine(error); });
  socket.on('close', () => { if (rejectLine) rejectLine(new Error('Worker connection closed.')); });
  return {
    socket,
    send(value) {
      return new Promise((resolve, reject) => {
        resolveLine = resolve;
        rejectLine = reject;
        socket.write(`${JSON.stringify(value)}\n`);
      });
    },
  };
}

function httpsClient(port, ca) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ca });
  const client = {
    agent,
    socket: null,
    send(command, options = {}) {
      return new Promise((resolve, reject) => {
        const request = https.request({
          host: '127.0.0.1', port, agent, method: options.method || 'POST',
          ...(options.servername ? { servername: options.servername } : {}),
          path: options.path || (command.operation === 'challenge' ? '/navigation/challenge' : '/navigation/prove'),
          headers: { origin: 'https://browser.example.test', 'content-type': 'application/json', ...options.headers },
        }, (response) => {
          let output = '';
          response.setEncoding('utf8').on('data', (data) => { output += data; });
          response.on('end', () => {
            const body = output ? JSON.parse(output) : null;
            if (body?.outcome !== 'CHALLENGE' && !options.keep) agent.destroy();
            resolve(options.full ? { status: response.statusCode, body } : body);
          });
        });
        request.on('socket', (socket) => { client.socket = socket; });
        request.setTimeout(8000, () => request.destroy(new Error('HTTPS request timed out.')));
        request.on('error', reject);
        request.end(JSON.stringify(command));
      });
    },
  };
  return client;
}

test('worker HTTPS verifies proof on its originating TLS channel and never dispatches', { skip: !databaseUrl, timeout: 60000 }, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_pop');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_POP_TEST_IS_DISPOSABLE, 'yes');
  assert.match(process.env.NAVIGATION_POP_TEST_CLUSTER_NAME || '', /^navigation_test_[a-f0-9]{32}$/);
  const admin = new pg.Client({ connectionString: databaseUrl });
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-worker-proof-'));
  let server;
  let created = false;
  let hidden = false;
  const sockets = [];
  const agents = [];
  try {
    await admin.connect();
    const identity = await admin.query("SELECT current_database() AS database, current_setting('cluster_name') AS cluster, current_setting('server_version_num') AS version");
    assert.deepEqual(identity.rows[0], {
      database: 'snapshot_test_navigation_pop', cluster: process.env.NAVIGATION_POP_TEST_CLUSTER_NAME, version: '180006',
    });
    const existing = await admin.query("SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')");
    assert.equal(existing.rows[0].count, 0);
    await admin.query('CREATE TABLE public.users (id text PRIMARY KEY, status text NOT NULL, role text, "ccmId" text)');
    created = true;
    await admin.query(readFileSync(new URL('../experimental/navigation-identity/browserCredentials.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO public.users VALUES ('user-1', 'active', 'CRE', 'ccm-1')");
    const browser = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const attacker = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = browser.publicKey.export({ format: 'jwk' });
    const jkt = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
    const pem = browser.publicKey.export({ type: 'spki', format: 'pem' });
    const sessionId = id();
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', ['browser_credential_123', 'user-1', pem, jkt]);
    await admin.query(`
      INSERT INTO public.navigation_browser_sessions
        (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      VALUES ($1, $2, 'user-1', 'browser_credential_123', $3, $4, 'test-authority',
        'test-issuer', 'navigation-delegation', clock_timestamp() + interval '5 minutes')
    `, [sessionId, sha256(id()), jkt, sha256(pem)]);
    const otherSessionId = id();
    await admin.query(`
      INSERT INTO public.navigation_browser_sessions
        (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      VALUES ($1, $2, 'user-1', 'browser_credential_123', $3, $4, 'test-authority',
        'test-issuer', 'navigation-delegation', clock_timestamp() + interval '5 minutes')
    `, [otherSessionId, sha256(id()), jkt, sha256(pem)]);
    certificates(directory);
    writeFileSync(path.join(directory, 'issuer.pem'), signer.publicKey.export({ type: 'spki', format: 'pem' }));
    const authorityPath = path.join(directory, 'authority.json');
    const now = Date.now();
    writeFileSync(authorityPath, `${JSON.stringify({
      version: 1, incarnation: 'a'.repeat(64), revision: 'b'.repeat(64), state: 'open',
      issuedAtMs: now - 1000, expiresAtMs: now + 59000,
    })}\n`);
    const config = {
      port: 0, databaseUrl, authorityPath, keyPath: path.join(directory, 'server.key'),
      certPath: path.join(directory, 'server.crt'), caPath: path.join(directory, 'ca.crt'),
      clientFingerprint: new X509Certificate(readFileSync(path.join(directory, 'client.crt'))).fingerprint256.replaceAll(':', '').toLowerCase(),
      identityKeyPath: path.join(directory, 'issuer.pem'), identityKeyId: 'delegation-key',
      identityIssuer: 'test-issuer', identityAudience: 'test-worker', sessionIssuer: 'test-authority',
    };
    const reservation = net.createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const browserPort = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    const origin = `https://127.0.0.1:${browserPort}`;
    Object.assign(config, { browserPort, browserOrigin: origin, browserAllowedOrigin: 'https://browser.example.test' });
    server = await startNavigationWorker(config);
    await assert.rejects(async () => {
      const unauthorized = await connect(server.address().port, directory, 'other');
      sockets.push(unauthorized.socket);
      await unauthorized.send({ operation: 'status' });
    });
    const untrusted = httpsClient(browserPort, undefined);
    agents.push(untrusted.agent);
    await assert.rejects(untrusted.send({ operation: 'challenge' }), /certificate/i);
    const wrongCertificateHost = httpsClient(browserPort, readFileSync(path.join(directory, 'ca.crt')));
    agents.push(wrongCertificateHost.agent);
    await assert.rejects(wrongCertificateHost.send({ operation: 'challenge' }, { servername: 'wrong.example.test' }),
      /Hostname\/IP does not match/i);
    const token = (confirmation = jkt, overrides = {}) => {
      const issued = Math.floor(Date.now() / 1000);
      return jwt.sign({ iss: 'test-issuer', aud: 'test-worker', sub: 'user-1', sid: sessionId,
        cnf: { jkt: confirmation }, purpose: 'navigation-delegation',
        iat: issued, exp: issued + 60, jti: randomUUID(), ...overrides,
      }, signer.privateKey, { algorithm: 'RS256', keyid: 'delegation-key' });
    };
    const request = { operation: 'registerLease', ttlMs: 1000 };
    const open = async () => {
      const client = httpsClient(browserPort, readFileSync(path.join(directory, 'ca.crt')));
      agents.push(client.agent);
      return client;
    };
    const begin = async (client, delegation = token(), body = request) => {
      const response = await client.send({ operation: 'challenge', token: delegation, request: body });
      assert.equal(response.outcome, 'CHALLENGE');
      assert.equal(client.socket.getProtocol(), 'TLSv1.3');
      assert.equal(response.channelBinding, sha256(client.socket.exportKeyingMaterial(32, 'EXPORTER-navigation-worker-v1')));
      return { ...response, token: delegation, request: body };
    };
    const proof = (context, key = browser.privateKey, overrides = {}) => {
      const fields = {
        operation: 'prove', challenge: context.challenge, token: context.token,
        request: context.request, nonce: id(), timestamp: Math.floor(Date.now() / 1000), ...overrides,
      };
      const message = ['navigation-worker-https-proof-v1', 'POST', `${origin}/navigation/prove`,
        'test-worker', fields.request.operation, sha256(canonicalWorkerRequest(fields.request)),
        sha256(fields.token), jwt.decode(fields.token).jti, jwt.decode(fields.token).sid, fields.challenge,
        fields.nonce, String(fields.timestamp), context.channelBinding, jkt].join('\n');
      return { ...fields, signature: sign('sha256', Buffer.from(message), {
        key, dsaEncoding: 'ieee-p1363',
      }).toString('base64url') };
    };

    let client = await open();
    assert.deepEqual(await client.send({ operation: 'registerLease', token: token(), ttlMs: 1000 }), { outcome: 'INVALID_REQUEST' });
    assert.equal((await client.send({}, { full: true, headers: { host: '127.0.0.1:1' } })).status, 403);
    assert.equal((await client.send({}, { full: true, headers: { origin: 'https://evil.example.test' } })).status, 403);
    assert.equal((await client.send({}, { full: true, headers: { 'x-forwarded-for': '127.0.0.1' } })).status, 403);
    assert.equal((await client.send({}, { full: true, method: 'OPTIONS', headers: {
      'access-control-request-method': 'DELETE', 'access-control-request-headers': 'content-type',
    } })).status, 403);
    assert.equal((await client.send({}, { full: true, method: 'OPTIONS', path: '/navigation/challenge', headers: {
      'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
    } })).status, 204);
    const ipc = await connect(server.address().port, directory);
    sockets.push(ipc.socket);
    assert.deepEqual(await ipc.send({ operation: 'challenge', token: token(), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(id()), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(jkt, { aud: 'wrong' }), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(jkt, { purpose: 'other' }), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(jkt, { purpose: undefined }), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(jkt, { sid: id() }), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(jkt, { sub: 'other-user' }), request }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    let context = await begin(client);
    const missing = proof(context);
    delete missing.signature;
    assert.deepEqual(await client.send(missing), { outcome: 'INVALID_REQUEST' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send(proof(context, browser.privateKey, {
      timestamp: Math.floor(Date.now() / 1000) - 31,
    })), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send(proof(context, attacker.privateKey)), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send({ ...proof(context), token: token() }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send(proof(context, browser.privateKey, {
      token: token(jkt, { sid: otherSessionId }),
    })), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send({ ...proof(context), request: { operation: 'registerLease', ttlMs: 2000 } }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send({ ...proof(context), request: { operation: 'authorizeMasterRow', contextId: randomUUID(), rowId: 'row-1' } }), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    await admin.query('UPDATE public.navigation_issuer_challenges SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [context.challenge]);
    assert.deepEqual(await client.send(proof(context)), { outcome: 'IDENTITY_DENIED' });

    const first = await open();
    const second = await open();
    const firstContext = await begin(first);
    await begin(second, firstContext.token);
    const captured = proof(firstContext);
    const concurrent = await Promise.all([first.send(captured), second.send(captured)]);
    assert.deepEqual(concurrent.map((item) => item.outcome).sort(), ['AUTHORIZATION_UNAVAILABLE', 'IDENTITY_DENIED']);
    const replay = await open();
    assert.deepEqual(await replay.send(captured), { outcome: 'IDENTITY_DENIED' });
    const forward = await connect(server.address().port, directory);
    sockets.push(forward.socket);
    const { nonce: _nonce, ...ipcProof } = captured;
    assert.deepEqual(await forward.send(ipcProof), { outcome: 'IDENTITY_DENIED' });

    client = await open();
    context = await begin(client);
    const duplicate = proof(context);
    const sameChannel = await Promise.all([
      client.send(duplicate, { keep: true }), client.send(duplicate, { keep: true }),
    ]);
    assert.deepEqual(sameChannel.map((item) => item.outcome).sort(), ['AUTHORIZATION_UNAVAILABLE', 'IDENTITY_DENIED']);
    client.agent.destroy();

    client = await open();
    context = await begin(client);
    const beforeRestart = proof(context);
    client.agent.destroy();
    for (const agent of agents) agent.destroy();
    await new Promise((resolve) => server.browserServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    server = await startNavigationWorker(config);
    client = await open();
    assert.deepEqual(await client.send(beforeRestart), { outcome: 'IDENTITY_DENIED' });
    client = await open();
    context = await begin(client);
    assert.deepEqual(await client.send(proof(context)), { outcome: 'AUTHORIZATION_UNAVAILABLE' });
    const rotatedSigner = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path.join(directory, 'rotated-issuer.pem'), rotatedSigner.publicKey.export({ type: 'spki', format: 'pem' }));
    for (const agent of agents) agent.destroy();
    await new Promise((resolve) => server.browserServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    const originalKeyPath = config.identityKeyPath;
    config.identityKeyPath = path.join(directory, 'rotated-issuer.pem');
    config.identityKeyId = 'rotated-key';
    server = await startNavigationWorker(config);
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(), request }), { outcome: 'IDENTITY_DENIED' });
    const rotationTime = Math.floor(Date.now() / 1000);
    const rotatedToken = jwt.sign({
      iss: 'test-issuer', aud: 'test-worker', sub: 'user-1', sid: sessionId, cnf: { jkt },
      purpose: 'navigation-delegation', iat: rotationTime, exp: rotationTime + 60, jti: randomUUID(),
    }, rotatedSigner.privateKey, { algorithm: 'RS256', keyid: 'rotated-key' });
    client = await open();
    await begin(client, rotatedToken);
    for (const agent of agents) agent.destroy();
    await new Promise((resolve) => server.browserServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    config.identityKeyPath = originalKeyPath;
    config.identityKeyId = 'delegation-key';
    server = await startNavigationWorker(config);
    await admin.query('ALTER TABLE public.navigation_issuer_challenges RENAME TO navigation_issuer_challenges_hidden');
    hidden = true;
    client = await open();
    assert.deepEqual(await client.send({ operation: 'challenge', token: token(), request }), { outcome: 'TEMPORARY_UNAVAILABLE' });
    await admin.query('ALTER TABLE public.navigation_issuer_challenges_hidden RENAME TO navigation_issuer_challenges');
    hidden = false;
    client = await open();
    context = await begin(client);
    await admin.query('UPDATE public.navigation_browser_credentials SET "revokedAt" = clock_timestamp() WHERE id = $1', ['browser_credential_123']);
    assert.deepEqual(await client.send(proof(context)), { outcome: 'IDENTITY_DENIED' });
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const agent of agents) agent.destroy();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (hidden) await admin.query('ALTER TABLE public.navigation_issuer_challenges_hidden RENAME TO navigation_issuer_challenges');
    if (created) await admin.query('DROP TABLE IF EXISTS public.navigation_issuer_challenges, public.navigation_browser_sessions, public.navigation_browser_enrollment_grants, public.navigation_browser_credentials; DROP TABLE public.users');
    await admin.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
