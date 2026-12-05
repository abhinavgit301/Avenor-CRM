import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, webcrypto, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { startBrowserIngress } from '../experimental/navigation-identity/browserIngress.js';
import { createBrowserCredentialClient } from '../experimental/navigation-identity/browserClient.js';
import { startIdentityIssuer } from '../experimental/navigation-identity/issuer.js';
import { startNavigationWorker } from '../experimental/navigation-worker/worker.js';

const databaseUrl = process.env.NAVIGATION_BROWSER_TEST_DATABASE_URL;
const origin = 'https://browser.example.test';
const credentialId = 'test_browser_credential_123';

function request(port, ca, route, body, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port, path: route, method: 'POST', ca,
      headers: { origin: options.origin ?? origin, 'content-type': 'application/json', ...(options.cookie ? { cookie: options.cookie } : {}) },
      timeout: 5000,
    }, (res) => {
      let output = '';
      res.setEncoding('utf8');
      res.on('data', (data) => { output += data; });
      res.on('end', () => resolve({
        status: res.statusCode, body: output ? JSON.parse(output) : null,
        cookie: res.headers['set-cookie']?.[0]?.split(';')[0], headers: res.headers,
      }));
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out.')));
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function proof(key, purpose, challenge) {
  return sign('sha256', Buffer.from(`navigation-browser-v1\n${purpose}\n${challenge}`),
    { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

function thumbprint(key) {
  const { crv, kty, x, y } = key.export({ format: 'jwk' });
  return createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}

function enrollmentPurpose(key, identifier, credentialId, code) {
  const hash = createHash('sha256').update(code).digest('hex');
  return `enroll\n${thumbprint(key)}\n${identifier.trim().toLowerCase()}\n${credentialId}\n${hash}`;
}

test('direct HTTPS browser ingress requires credentials and an enrolled proof key', {
  skip: !databaseUrl, timeout: 60000,
}, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_browser');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_BROWSER_TEST_IS_DISPOSABLE, 'yes');
  assert.match(process.env.NAVIGATION_BROWSER_TEST_CLUSTER_NAME || '', /^navigation_test_[a-f0-9]{32}$/);
  const admin = new pg.Client({ connectionString: databaseUrl });
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-browser-'));
  let server;
  let unavailable;
  let pageServer;
  let browserContext;
  let issuer;
  let worker;
  let untrustedServer;
  let created = false;
  try {
    await admin.connect();
    const identity = await admin.query("SELECT current_database() AS database, current_setting('cluster_name') AS cluster, current_setting('server_version_num') AS version");
    assert.deepEqual(identity.rows[0], {
      database: 'snapshot_test_navigation_browser',
      cluster: process.env.NAVIGATION_BROWSER_TEST_CLUSTER_NAME, version: '180006',
    });
    const objects = await admin.query("SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')");
    assert.equal(objects.rows[0].count, 0);
    await admin.query('CREATE TABLE public.users (id text PRIMARY KEY, username text, email text, password text NOT NULL, status text NOT NULL)');
    created = true;
    await admin.query(readFileSync(new URL('../experimental/navigation-identity/browserCredentials.sql', import.meta.url), 'utf8'));
    await admin.query('CREATE TABLE public.navigation_consumed_assertions ("tokenId" uuid PRIMARY KEY, "consumedAt" timestamptz NOT NULL DEFAULT clock_timestamp())');
    const hash = await bcrypt.hash('correct-password', 10);
    await admin.query("INSERT INTO public.users VALUES ('real-user', 'real-login', NULL, $1, 'active'), ('inactive-user', 'inactive-login', NULL, $1, 'inactive'), ('enroll-user', 'enroll-login', NULL, $1, 'active'), ('engine-user', 'engine-login', NULL, $1, 'active')", [hash]);
    await admin.query('ALTER TABLE public.users ADD COLUMN role text, ADD COLUMN "ccmId" text');
    await admin.query("UPDATE public.users SET role = 'CRE', \"ccmId\" = 'test-ccm' WHERE id = 'engine-user'");
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const attacker = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      credentialId, 'real-user', keys.publicKey.export({ type: 'spki', format: 'pem' }), thumbprint(keys.publicKey),
    ]);
    const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
    execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'tls.key', '-out', 'tls.crt',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { cwd: directory, stdio: 'pipe' });
    const config = {
      port: 0, databaseUrl, tlsKeyPath: path.join(directory, 'tls.key'),
      certPath: path.join(directory, 'tls.crt'), allowedOrigin: origin,
      sessionIssuer: 'test-auth-middleware', sessionAudience: 'test-identity-issuer',
    };
    const ca = readFileSync(config.certPath);
    server = await startBrowserIngress(config);
    let port = server.address().port;
    const post = (route, body, options) => request(port, ca, route, body, options);
    const login = async (identifier = 'real-login', password = 'correct-password', key = keys.privateKey, options = {}) => {
      const challenge = (await post('/challenge', {})).body.challenge;
      return post('/login', { identifier, password, credentialId, challenge, signature: proof(key, 'login', challenge) }, options);
    };
    const signedRequest = async (route, cookie, key = keys.privateKey) => {
      const response = await post('/session/challenge', {}, { cookie });
      if (response.status !== 200) return response;
      const challenge = response.body.challenge;
      return post(route, { challenge, signature: proof(key, route.slice(1), challenge) }, { cookie });
    };

    assert.equal((await post('/challenge', {}, { origin: 'https://evil.example.test' })).status, 403);
    assert.equal((await post('/login', { userId: 'real-user', role: 'ADMIN' })).status, 400);
    assert.equal((await post('/assertion', {})).status, 400);
    assert.equal((await login('real-login', 'wrong')).status, 401);
    assert.equal((await login('inactive-login')).status, 401);
    assert.equal((await login('real-login', 'correct-password', attacker.privateKey)).status, 401);
    const fixedCookie = `__Host-navigation-session=${randomBytes(32).toString('base64url')}`;
    const loggedIn = await login('real-login', 'correct-password', keys.privateKey, { cookie: fixedCookie });
    assert.equal(loggedIn.status, 200);
    assert.notEqual(loggedIn.cookie, fixedCookie);
    assert.equal(loggedIn.headers['access-control-allow-origin'], origin);
    assert.equal((await signedRequest('/session', loggedIn.cookie)).status, 200);
    const challenge = (await post('/session/challenge', {}, { cookie: loggedIn.cookie })).body.challenge;
    const command = { challenge, signature: proof(keys.privateKey, 'session', challenge) };
    const concurrent = await Promise.all([post('/session', command, { cookie: loggedIn.cookie }), post('/session', command, { cookie: loggedIn.cookie })]);
    assert.deepEqual(concurrent.map((result) => result.status).sort(), [200, 401]);
    assert.equal((await signedRequest('/session', loggedIn.cookie, attacker.privateKey)).status, 401);
    assert.equal((await signedRequest('/session', loggedIn.cookie)).status, 200);

    const second = await login();
    assert.equal(second.status, 200);
    await admin.query('UPDATE public.navigation_browser_credentials SET "revokedAt" = now() WHERE id = $1', [credentialId]);
    assert.equal((await signedRequest('/session', second.cookie)).status, 401);
    await admin.query('UPDATE public.navigation_browser_credentials SET "revokedAt" = NULL WHERE id = $1', [credentialId]);
    const third = await login();
    assert.equal(third.status, 200);
    assert.equal((await signedRequest('/logout', third.cookie)).status, 200);
    assert.equal((await post('/session/challenge', {}, { cookie: third.cookie })).status, 401);
    assert.equal((await login()).status, 429);

    for (let i = 0; i < 6; i += 1) {
      const result = await login('unknown-login', 'wrong');
      assert.equal(result.status, i < 5 ? 401 : 429);
    }
    await new Promise((resolve) => server.close(resolve));
    server = await startBrowserIngress(config);
    port = server.address().port;
    assert.equal((await post('/session/challenge', {}, { cookie: third.cookie })).status, 401);
    const loginChallenge = (await post('/challenge', {})).body.challenge;
    const loginRequest = { identifier: 'real-login', password: 'correct-password', credentialId, challenge: loginChallenge,
      signature: proof(keys.privateKey, 'login', loginChallenge) };
    const fourth = await post('/login', loginRequest);
    assert.equal(fourth.status, 200);
    assert.equal((await post('/login', loginRequest)).status, 401);
    await admin.query('UPDATE public.navigation_browser_sessions SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [fourth.body.sessionId]);
    assert.equal((await post('/session/challenge', {}, { cookie: fourth.cookie })).status, 401);
    await admin.query("UPDATE public.users SET status = 'inactive' WHERE id = 'real-user'");
    const fifth = await login();
    assert.equal(fifth.status, 401);
    await admin.query("UPDATE public.users SET status = 'active' WHERE id = 'real-user'");
    const browserKey = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const browserPublic = createPublicKey({ key: Buffer.from(await webcrypto.subtle.exportKey('spki', browserKey.publicKey)), format: 'der', type: 'spki' });
    const browserId = 'test_browser_credential_456';
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      browserId, 'real-user', browserPublic.export({ type: 'spki', format: 'pem' }), thumbprint(browserPublic),
    ]);
    const realFetch = globalThis.fetch;
    let browserCookie;
    try {
      globalThis.fetch = async (target, options) => {
        const result = await post(new URL(target).pathname, JSON.parse(options.body), { cookie: browserCookie });
        if (result.cookie) browserCookie = result.cookie;
        return { ok: result.status >= 200 && result.status < 300, json: async () => result.body };
      };
      const browser = createBrowserCredentialClient(origin, browserId, browserKey.privateKey);
      assert.equal((await browser.login('real-login', 'correct-password')).outcome, 'AUTHENTICATED');
      assert.equal((await browser.session()).outcome, 'AUTHENTICATED');
      assert.equal((await browser.logout()).outcome, 'LOGGED_OUT');
      assert.equal((await browser.login('real-login', 'correct-password')).outcome, 'AUTHENTICATED');
      await admin.query('UPDATE public.navigation_browser_credentials SET "publicKey" = $2 WHERE id = $1', [
        browserId, attacker.publicKey.export({ type: 'spki', format: 'pem' }),
      ]);
      await assert.rejects(browser.session(), /DENIED/);
    } finally {
      globalThis.fetch = realFetch;
    }
    await new Promise((resolve) => server.close(resolve));
    server = await startBrowserIngress(config);
    port = server.address().port;
    const operatorFile = path.join(directory, 'operator-url');
    writeFileSync(operatorFile, databaseUrl);
    const operator = (...args) => execFileSync(process.execPath, [
      fileURLToPath(new URL('../experimental/navigation-identity/enrollmentOperator.js', import.meta.url)), ...args,
    ], {
      encoding: 'utf8', timeout: 5000,
      env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
        NAVIGATION_ENROLLMENT_OPERATOR_DATABASE_URL_FILE: operatorFile,
      },
    }).trim();
    const code = operator('grant', 'enroll-user');
    const { crv, kty, x, y } = attacker.publicKey.export({ format: 'jwk' });
    const publicKey = { crv, kty, x, y };
    const enrollId = 'new_browser_credential_123';
    const enrollment = async (overrides = {}) => {
      const challenge = (await post('/challenge', {})).body.challenge;
      const body = {
        identifier: 'enroll-login', password: 'correct-password', credentialId: enrollId,
        code, publicKey, challenge, ...overrides,
      };
      return {
        ...body,
        signature: overrides.signature || proof(attacker.privateKey,
          enrollmentPurpose(attacker.publicKey, body.identifier, body.credentialId, body.code), challenge),
      };
    };
    assert.equal((await post('/enroll', await enrollment({ code: randomBytes(32).toString('base64url') }))).status, 401);
    assert.equal((await post('/enroll', await enrollment({ password: 'wrong-password' }))).status, 401);
    assert.equal((await post('/enroll', await enrollment({ signature: proof(keys.privateKey, 'login', 'different') }))).status, 401);
    const concurrentEnrollment = await Promise.all([
      enrollment().then((body) => post('/enroll', body)),
      enrollment().then((body) => post('/enroll', body)),
    ]);
    assert.deepEqual(concurrentEnrollment.map((result) => result.status).sort(), [200, 401]);
    const enrolled = await admin.query('SELECT "userId", "thumbprint", "enrolledAt", "revokedAt" FROM public.navigation_browser_credentials WHERE id = $1', [enrollId]);
    assert.equal(enrolled.rows[0].userId, 'enroll-user');
    assert.equal(enrolled.rows[0].thumbprint, thumbprint(attacker.publicKey));
    assert.ok(enrolled.rows[0].enrolledAt);
    assert.equal(enrolled.rows[0].revokedAt, null);
    assert.equal(operator('revoke', 'enroll-user', enrollId), 'REVOKED');
    assert.ok((await admin.query('SELECT "revokedAt" FROM public.navigation_browser_credentials WHERE id = $1', [enrollId])).rows[0].revokedAt);
    const recoveryCode = operator('grant', 'enroll-user');
    await new Promise((resolve) => server.close(resolve));
    server = await startBrowserIngress(config);
    port = server.address().port;
    assert.equal((await post('/enroll', await enrollment({ code: recoveryCode }))).status, 401);
    const recoveryKey = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    let recoveryCookie;
    try {
      globalThis.fetch = async (target, options) => {
        const result = await post(new URL(target).pathname, JSON.parse(options.body), { cookie: recoveryCookie });
        if (result.cookie) recoveryCookie = result.cookie;
        return { ok: result.status >= 200 && result.status < 300, json: async () => result.body };
      };
      const browser = createBrowserCredentialClient(origin, 'recovery_credential_456', recoveryKey.privateKey, recoveryKey.publicKey);
      assert.equal((await browser.enroll('enroll-login', 'correct-password', recoveryCode)).outcome, 'ENROLLED');
      assert.equal((await browser.login('enroll-login', 'correct-password')).outcome, 'AUTHENTICATED');
      await assert.rejects(browser.enroll('enroll-login', 'correct-password', recoveryCode), /DENIED/);
    } finally {
      globalThis.fetch = realFetch;
    }
    const currentCode = operator('grant', 'enroll-user');
    assert.equal((await post('/enroll', await enrollment({ code: currentCode }))).status, 401);
    const wrongUser = await enrollment({ code: currentCode, identifier: 'real-login' });
    assert.equal((await post('/enroll', wrongUser)).status, 401);
    await new Promise((resolve) => server.close(resolve));
    server = await startBrowserIngress(config);
    port = server.address().port;
    const rebound = await enrollment({ code: currentCode });
    assert.equal((await post('/enroll', { ...rebound, credentialId: 'different_credential_123' })).status, 401);
    const newKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const newJwk = newKey.publicKey.export({ format: 'jwk' });
    const replacementChallenge = (await post('/challenge', {})).body.challenge;
    assert.equal((await post('/enroll', {
      identifier: 'enroll-login', password: 'correct-password', credentialId: enrollId,
      code: currentCode, challenge: replacementChallenge,
      publicKey: { crv: newJwk.crv, kty: newJwk.kty, x: newJwk.x, y: newJwk.y },
      signature: proof(newKey.privateKey,
        enrollmentPurpose(newKey.publicKey, 'enroll-login', enrollId, currentCode), replacementChallenge),
    })).status, 401);
    assert.equal((await admin.query('SELECT "thumbprint" FROM public.navigation_browser_credentials WHERE id = $1', [enrollId])).rows[0].thumbprint, thumbprint(attacker.publicKey));
    await admin.query(`UPDATE public.navigation_browser_enrollment_grants
      SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE "userId" = 'enroll-user'`);
    const expiredChallenge = (await post('/challenge', {})).body.challenge;
    assert.equal((await post('/enroll', {
      identifier: 'enroll-login', password: 'correct-password', credentialId: 'expired_credential_123',
      code: currentCode, challenge: expiredChallenge,
      publicKey: { crv: newJwk.crv, kty: newJwk.kty, x: newJwk.x, y: newJwk.y },
      signature: proof(newKey.privateKey,
        enrollmentPurpose(newKey.publicKey, 'enroll-login', 'expired_credential_123', currentCode), expiredChallenge),
    })).status, 401);

    await new Promise((resolve) => server.close(resolve));
    const pageKey = readFileSync(config.tlsKeyPath);
    const pageCert = readFileSync(config.certPath);
    const pageRequests = [];
    pageServer = https.createServer({ key: pageKey, cert: pageCert }, (req, res) => {
      pageRequests.push(req.url);
      if (req.url === '/client.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.end(readFileSync(new URL('../experimental/navigation-identity/browserClient.js', import.meta.url)));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Disposable browser test</title>');
      }
    });
    await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
    const browserOrigin = `https://127.0.0.1:${pageServer.address().port}`;
    server = await startBrowserIngress({ ...config, allowedOrigin: browserOrigin });
    port = server.address().port;
    const auth = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path.join(directory, 'assertion.pem'), auth.publicKey.export({ type: 'spki', format: 'pem' }));
    writeFileSync(path.join(directory, 'signing.pem'), signing.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const reservation = net.createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const issuerPort = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    const issuerOrigin = `https://127.0.0.1:${issuerPort}`;
    issuer = await startIdentityIssuer({
      port: 0, databaseUrl, tlsKeyPath: config.tlsKeyPath, certPath: config.certPath, caPath: config.certPath,
      clientFingerprint: new X509Certificate(pageCert).fingerprint256.replaceAll(':', '').toLowerCase(),
      assertionKeyPath: path.join(directory, 'assertion.pem'), assertionKeyId: 'assertion-key',
      assertionIssuer: 'test-auth-middleware', assertionAudience: 'test-identity-issuer',
      signingKeyPath: path.join(directory, 'signing.pem'), signingKeyId: 'delegation-key',
      issuer: 'test-identity-issuer', audience: 'test-worker', sessionIssuer: 'test-auth-middleware',
      browserPort: issuerPort, browserIssuerOrigin: issuerOrigin, browserAllowedOrigin: browserOrigin,
    });
    writeFileSync(path.join(directory, 'issuer-public.pem'), signing.publicKey.export({ type: 'spki', format: 'pem' }));
    const workerReservation = net.createServer();
    await new Promise((resolve) => workerReservation.listen(0, '127.0.0.1', resolve));
    const workerPort = workerReservation.address().port;
    await new Promise((resolve) => workerReservation.close(resolve));
    const workerOrigin = `https://127.0.0.1:${workerPort}`;
    const authorityPath = path.join(directory, 'authority.json');
    const now = Date.now();
    writeFileSync(authorityPath, `${JSON.stringify({
      version: 1, incarnation: 'a'.repeat(64), revision: 'b'.repeat(64), state: 'open',
      issuedAtMs: now - 1000, expiresAtMs: now + 59000,
    })}\n`);
    worker = await startNavigationWorker({
      port: 0, databaseUrl, authorityPath, keyPath: config.tlsKeyPath, certPath: config.certPath,
      caPath: config.certPath, clientFingerprint: new X509Certificate(pageCert).fingerprint256.replaceAll(':', '').toLowerCase(),
      identityKeyPath: path.join(directory, 'issuer-public.pem'), identityKeyId: 'delegation-key',
      identityIssuer: 'test-identity-issuer', identityAudience: 'test-worker', sessionIssuer: 'test-auth-middleware',
      browserPort: workerPort, browserOrigin: workerOrigin, browserAllowedOrigin: browserOrigin,
    });
    execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'untrusted.key', '-out', 'untrusted.crt',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { cwd: directory, stdio: 'pipe' });
    let untrustedRequests = 0;
    untrustedServer = https.createServer({ key: readFileSync(path.join(directory, 'untrusted.key')),
      cert: readFileSync(path.join(directory, 'untrusted.crt')) }, (_req, res) => {
      untrustedRequests += 1;
      res.end('unexpected');
    });
    await new Promise((resolve) => untrustedServer.listen(0, '127.0.0.1', resolve));
    const engineCode = operator('grant', 'engine-user');
    const chrome = process.env.NAVIGATION_TEST_CHROME || (process.platform === 'win32'
      ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : '/usr/bin/chromium');
    if (process.platform !== 'linux') {
      throw new Error('The browser integration test requires disposable Linux and certutil for an isolated trust store.');
    }
    const home = path.join(directory, 'browser-home');
    const nss = path.join(home, '.pki', 'nssdb');
    mkdirSync(nss, { recursive: true });
    const certutil = process.env.NAVIGATION_TEST_CERTUTIL || 'certutil';
    execFileSync(certutil, ['-N', '-d', `sql:${nss}`, '--empty-password'], { stdio: 'pipe' });
    execFileSync(certutil, ['-A', '-d', `sql:${nss}`, '-n', 'Disposable browser test CA',
      '-t', 'C,,', '-i', config.certPath], { stdio: 'pipe' });
    const { chromium } = await import('playwright-core');
    browserContext = await chromium.launchPersistentContext(path.join(directory, 'chrome-profile'), {
      executablePath: chrome, headless: true, env: { ...process.env, HOME: home },
      args: process.env.NAVIGATION_TEST_BROWSER_NO_SANDBOX === 'yes' ? ['--no-sandbox'] : [],
      ignoreHTTPSErrors: false,
    });
    const page = await browserContext.newPage();
    const browserRequests = [];
    page.on('request', (request) => browserRequests.push(request.url()));
    await page.goto(browserOrigin);
    const evaluate = (expression) => page.evaluate(expression);
    const issuedAt = Math.floor(Date.now() / 1000);
    const identityAssertion = jwt.sign({
      iss: 'test-auth-middleware', aud: 'test-identity-issuer', sub: 'engine-user',
      iat: issuedAt, exp: issuedAt + 60, jti: randomUUID(),
    }, auth.privateKey, { algorithm: 'RS256', keyid: 'assertion-key' });
    const browserResult = await evaluate(`(async () => {
      const { createBrowserCredentialClient } = await import('/client.js');
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      let nonexportable = false;
      try { await crypto.subtle.exportKey('pkcs8', pair.privateKey); } catch { nonexportable = true; }
      const client = createBrowserCredentialClient(${JSON.stringify(`https://127.0.0.1:${port}`)},
        'engine_browser_credential_123', pair.privateKey, pair.publicKey);
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('navigation-test', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('keys');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('keys', 'readwrite');
        transaction.objectStore('keys').put(pair, 'browser-key');
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
      db.close();
      const enrolled = await client.enroll('engine-login', 'correct-password', ${JSON.stringify(engineCode)});
      const login = await client.login('engine-login', 'correct-password');
      const session = await client.session();
      const issuance = await client.issue(${JSON.stringify(issuerOrigin)}, 'test-identity-issuer', ${JSON.stringify(identityAssertion)});
      const workerResult = await client.workerRequest(${JSON.stringify(workerOrigin)}, 'test-worker', issuance.token,
        { operation: 'registerLease', ttlMs: 1000 });
      let replayRejected = false;
      try { await client.issue(${JSON.stringify(issuerOrigin)}, 'test-identity-issuer', ${JSON.stringify(identityAssertion)}); }
      catch { replayRejected = true; }
      let untrustedRejected = false;
      try { await fetch(${JSON.stringify(`https://127.0.0.1:${untrustedServer.address().port}`)}); }
      catch { untrustedRejected = true; }
      return { nonexportable, enrolled, login, session, issuance, workerResult, replayRejected, untrustedRejected };
    })()`);
    assert.equal(browserResult.nonexportable, true);
    assert.deepEqual(browserResult.enrolled, { outcome: 'ENROLLED' });
    assert.equal(browserResult.login.outcome, 'AUTHENTICATED');
    assert.match(browserResult.login.sessionId, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(browserResult.session, browserResult.login);
    assert.equal(browserResult.issuance.outcome, 'ISSUED');
    assert.deepEqual(browserResult.workerResult, { outcome: 'AUTHORIZATION_UNAVAILABLE' });
    assert.ok(browserRequests.includes(`${workerOrigin}/navigation/challenge`));
    assert.ok(browserRequests.includes(`${workerOrigin}/navigation/prove`));
    assert.ok(!pageRequests.includes('/navigation/challenge') && !pageRequests.includes('/navigation/prove'));
    const claims = jwt.verify(browserResult.issuance.token, signing.publicKey, {
      algorithms: ['RS256'], issuer: 'test-identity-issuer', audience: 'test-worker',
    });
    assert.equal(claims.sub, 'engine-user');
    assert.equal(claims.purpose, 'navigation-delegation');
    assert.equal(claims.sid, browserResult.login.sessionId);
    assert.equal(browserResult.replayRejected, true);
    assert.equal(browserResult.untrustedRejected, true);
    assert.equal(untrustedRequests, 0);
    await page.reload();
    let restored;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        restored = await evaluate(`(async () => {
          const { createBrowserCredentialClient } = await import('/client.js');
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('navigation-test', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          const pair = await new Promise((resolve, reject) => {
            const request = db.transaction('keys').objectStore('keys').get('browser-key');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          db.close();
          const client = createBrowserCredentialClient(${JSON.stringify(`https://127.0.0.1:${port}`)},
            'engine_browser_credential_123', pair.privateKey, pair.publicKey);
          return { session: await client.session(), logout: await client.logout(), extractable: pair.privateKey.extractable };
        })()`);
        break;
      } catch (error) {
        if (!/context was destroyed|Cannot find context|navigation/i.test(error.message) || attempt === 29) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.deepEqual(restored, { session: browserResult.login, logout: { outcome: 'LOGGED_OUT' }, extractable: false });
    unavailable = await startBrowserIngress({ ...config, databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unavailable' });
    const unavailablePort = unavailable.address().port;
    const c = (await request(unavailablePort, ca, '/challenge', {})).body.challenge;
    assert.equal((await request(unavailablePort, ca, '/login', {
      identifier: 'real-login', password: 'correct-password', credentialId, challenge: c, signature: proof(keys.privateKey, 'login', c),
    })).status, 503);
  } finally {
    if (browserContext) await browserContext.close();
    if (pageServer?.listening) await new Promise((resolve) => pageServer.close(resolve));
    if (issuer?.listening) await new Promise((resolve) => issuer.close(resolve));
    if (worker?.listening) await new Promise((resolve) => worker.close(resolve));
    if (untrustedServer?.listening) await new Promise((resolve) => untrustedServer.close(resolve));
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (unavailable?.listening) await new Promise((resolve) => unavailable.close(resolve));
    if (created) await admin.query('DROP TABLE IF EXISTS public.navigation_issuer_challenges, public.navigation_browser_sessions, public.navigation_browser_enrollment_grants, public.navigation_browser_credentials, public.navigation_consumed_assertions; DROP TABLE public.users');
    await admin.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
