import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import bcrypt from 'bcrypt';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import { startBrowserIngress } from '../experimental/navigation-identity/browserIngress.js';
import { readSession, startIdentityIssuer } from '../experimental/navigation-identity/issuer.js';
import { startNavigationWorker } from '../experimental/navigation-worker/worker.js';
import { canonicalWorkerRequest } from '../experimental/navigation-worker/protocol.js';

const databaseUrl = process.env.NAVIGATION_LAB_TEST_DATABASE_URL;
const cluster = process.env.NAVIGATION_LAB_TEST_CLUSTER_NAME;
const roles = ['navigation_lab_crm', 'navigation_lab_browser', 'navigation_lab_auth', 'navigation_lab_issuer', 'navigation_lab_worker'];
const hash = (value) => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(32).toString('base64url');

test('disposable lab roles enforce separate database privileges', { skip: !databaseUrl, timeout: 60000 }, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_lab');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_LAB_TEST_IS_DISPOSABLE, 'yes');
  assert.match(cluster || '', /^navigation_test_[a-f0-9]{32}$/);
  const admin = new pg.Client({ connectionString: databaseUrl });
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-lab-roles-'));
  const clients = [];
  let server;
  let issuerServer;
  let ingressServer;
  let agent;
  let created = false;
  let rolesCreated = false;
  try {
    await admin.connect();
    const identity = await admin.query("SELECT current_database() AS database, current_setting('cluster_name') AS cluster, current_setting('server_version_num') AS version");
    assert.deepEqual(identity.rows[0], { database: 'snapshot_test_navigation_lab', cluster, version: '180006' });
    const existing = await admin.query("SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')");
    assert.equal(existing.rows[0].count, 0);
    await admin.query(`
      CREATE TABLE public.users (id text PRIMARY KEY, username text, email text, password text, status text,
        role text, "ccmId" text, "gmId" text);
      CREATE TABLE public.navigation_consumed_assertions ("tokenId" uuid PRIMARY KEY, "consumedAt" timestamptz NOT NULL DEFAULT clock_timestamp());
      CREATE TABLE public.navigation_change_journal (id integer);
      CREATE TABLE public.navigation_contexts (id uuid, "ownerId" text, list text);
      CREATE TABLE public.navigation_context_entries ("contextId" uuid, "rowId" text, "customerId" text, "vehicleId" text);
      CREATE TABLE public.vehicles (id text, "customerId" text, "ccmId" text);
      CREATE TABLE public.master_call_lists (id text, "vehicleId" text, "ccmId" text, "ownerUserId" text);
    `);
    created = true;
    await admin.query(readFileSync(new URL('../experimental/navigation-identity/browserCredentials.sql', import.meta.url), 'utf8'));
    await admin.query(readFileSync(new URL('../experimental/navigation-identity/navigation-lab-roles.sql', import.meta.url), 'utf8'));
    rolesCreated = true;
    const roleClients = {};
    const passwords = {};
    for (const role of roles) {
      const password = randomBytes(24).toString('hex');
      passwords[role] = password;
      await admin.query(`ALTER ROLE "${role}" PASSWORD '${password}'`);
      const client = new pg.Client({
        host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: role, password,
      });
      await client.connect();
      clients.push(client);
      roleClients[role] = client;
    }
    const { navigation_lab_crm: crm, navigation_lab_browser: browser, navigation_lab_auth: auth,
      navigation_lab_issuer: issuer, navigation_lab_worker: worker } = roleClients;
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = key.publicKey.export({ format: 'jwk' });
    const thumbprint = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
    const pem = key.publicKey.export({ type: 'spki', format: 'pem' });
    const sessionId = id();
    const passwordHash = await bcrypt.hash('disposable-password', 10);
    await admin.query("INSERT INTO public.users VALUES ('user-1', 'login', NULL, $1, 'active', 'CRE', 'ccm', NULL, false)", [passwordHash]);
    await browser.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      'lab_browser_credential', 'user-1', pem, thumbprint,
    ]);
    await browser.query(`INSERT INTO public.navigation_browser_sessions
      (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      VALUES ($1, $2, 'user-1', 'lab_browser_credential', $3, $4, 'authority', 'issuer',
        'navigation-delegation', clock_timestamp() + interval '5 minutes')`, [sessionId, hash(id()), thumbprint, hash(pem)]);
    assert.equal((await auth.query("SELECT password FROM public.users WHERE username = 'login'")).rows[0].password, passwordHash);
    for (const client of [issuer, worker]) {
      await client.query('BEGIN');
      try {
        assert.equal((await readSession(client, { sessionIssuer: 'authority', issuer: 'issuer' }, sessionId)).userId, 'user-1');
      } finally {
        await client.query('ROLLBACK');
      }
    }
    const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
    execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'tls.key', '-out', 'tls.crt',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { cwd: directory, stdio: 'pipe' });
    const browserUrl = new URL(databaseUrl);
    browserUrl.username = 'navigation_lab_browser';
    browserUrl.password = passwords.navigation_lab_browser;
    const certificate = readFileSync(path.join(directory, 'tls.crt'));
    ingressServer = await startBrowserIngress({
      port: 0, databaseUrl: browserUrl.toString(), tlsKeyPath: path.join(directory, 'tls.key'),
      certPath: path.join(directory, 'tls.crt'), allowedOrigin: 'https://browser.example.test',
      sessionIssuer: 'authority', sessionAudience: 'issuer',
    });
    const ingressRequest = (route, body) => new Promise((resolve, reject) => {
      const request = https.request({
        host: '127.0.0.1', port: ingressServer.address().port, ca: certificate, method: 'POST', path: route,
        headers: { origin: 'https://browser.example.test', 'content-type': 'application/json' },
      }, (response) => {
        let output = '';
        response.setEncoding('utf8').on('data', (data) => { output += data; });
        response.on('end', () => resolve(JSON.parse(output)));
      });
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });
    const loginChallenge = await ingressRequest('/challenge', {});
    assert.match(loginChallenge.challenge, /^[A-Za-z0-9_-]{43}$/);
    const loginSignature = sign('sha256', Buffer.from(`navigation-browser-v1\nlogin\n${loginChallenge.challenge}`),
      { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const login = await ingressRequest('/login', {
      identifier: 'login', password: 'disposable-password', credentialId: 'lab_browser_credential',
      challenge: loginChallenge.challenge, signature: loginSignature,
    });
    assert.equal(login.outcome, 'AUTHENTICATED');
    const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path.join(directory, 'issuer.pem'), signing.publicKey.export({ type: 'spki', format: 'pem' }));
    writeFileSync(path.join(directory, 'issuer-private.pem'), signing.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const assertionKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path.join(directory, 'assertion.pem'), assertionKey.publicKey.export({ type: 'spki', format: 'pem' }));
    const issuerUrl = new URL(databaseUrl);
    issuerUrl.username = 'navigation_lab_issuer';
    issuerUrl.password = passwords.navigation_lab_issuer;
    issuerServer = await startIdentityIssuer({
      port: 0, databaseUrl: issuerUrl.toString(),
      tlsKeyPath: path.join(directory, 'tls.key'), certPath: path.join(directory, 'tls.crt'), caPath: path.join(directory, 'tls.crt'),
      clientFingerprint: new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase(),
      assertionKeyPath: path.join(directory, 'assertion.pem'), assertionKeyId: 'assertion-key',
      assertionIssuer: 'authority', assertionAudience: 'issuer',
      signingKeyPath: path.join(directory, 'issuer-private.pem'), signingKeyId: 'delegation-key',
      issuer: 'issuer', audience: 'worker', sessionIssuer: 'authority',
    });
    const issuerRequest = (body) => new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: '127.0.0.1', port: issuerServer.address().port, ca: certificate, cert: certificate,
        key: readFileSync(path.join(directory, 'tls.key')), rejectUnauthorized: true,
      });
      let output = '';
      socket.setTimeout(5000, () => socket.destroy(new Error('Issuer request timed out.')));
      socket.once('secureConnect', () => socket.write(`${JSON.stringify(body)}\n`));
      socket.setEncoding('utf8').on('data', (data) => { output += data; });
      socket.once('end', () => {
        try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
      });
      socket.once('error', reject);
    });
    const issuerChallengeResult = await issuerRequest({ operation: 'challenge', sessionId, audience: 'issuer' });
    assert.equal(issuerChallengeResult.outcome, 'CHALLENGE');
    const issuerTimestamp = Math.floor(Date.now() / 1000);
    const identityAssertion = jwt.sign({
      iss: 'authority', aud: 'issuer', sub: 'user-1', iat: issuerTimestamp, exp: issuerTimestamp + 60, jti: randomUUID(),
    }, assertionKey.privateKey, { algorithm: 'RS256', keyid: 'assertion-key' });
    const issuerBodyHash = hash(JSON.stringify({ identityAssertion, sessionId }));
    const issuerMessage = ['navigation-issuer-proof-v1', 'POST', '/navigation/issue', issuerBodyHash, 'issuer',
      sessionId, issuerChallengeResult.challenge, String(issuerTimestamp), thumbprint].join('\n');
    const issuerSignature = sign('sha256', Buffer.from(issuerMessage), {
      key: key.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    const issuance = await issuerRequest({
      operation: 'issue', sessionId, challenge: issuerChallengeResult.challenge, identityAssertion,
      method: 'POST', target: '/navigation/issue', bodyHash: issuerBodyHash, audience: 'issuer',
      timestamp: issuerTimestamp, signature: issuerSignature,
    });
    assert.equal(issuance.outcome, 'ISSUED');
    const now = Date.now();
    writeFileSync(path.join(directory, 'authority.json'), `${JSON.stringify({
      version: 1, incarnation: 'a'.repeat(64), revision: 'b'.repeat(64), state: 'open',
      issuedAtMs: now - 1000, expiresAtMs: now + 59000,
    })}\n`);
    const reserve = net.createServer();
    await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
    const port = reserve.address().port;
    await new Promise((resolve) => reserve.close(resolve));
    const workerOrigin = `https://127.0.0.1:${port}`;
    const workerUrl = new URL(databaseUrl);
    workerUrl.username = 'navigation_lab_worker';
    workerUrl.password = passwords.navigation_lab_worker;
    server = await startNavigationWorker({
      port: 0, browserPort: port, browserOrigin: workerOrigin, browserAllowedOrigin: 'https://browser.example.test',
      databaseUrl: workerUrl.toString(), authorityPath: path.join(directory, 'authority.json'),
      keyPath: path.join(directory, 'tls.key'), certPath: path.join(directory, 'tls.crt'), caPath: path.join(directory, 'tls.crt'),
      clientFingerprint: new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase(),
      identityKeyPath: path.join(directory, 'issuer.pem'), identityKeyId: 'delegation-key',
      identityIssuer: 'issuer', identityAudience: 'worker', sessionIssuer: 'authority',
    });
    agent = new https.Agent({ ca: certificate, keepAlive: true, maxSockets: 1 });
    const send = (route, body) => new Promise((resolve, reject) => {
      const request = https.request({ host: '127.0.0.1', port, agent, method: 'POST', path: route,
        headers: { origin: 'https://browser.example.test', 'content-type': 'application/json' },
      }, (response) => {
        let output = '';
        response.setEncoding('utf8').on('data', (data) => { output += data; });
        response.on('end', () => resolve(JSON.parse(output)));
      });
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });
    const token = issuance.token;
    const tokenId = jwt.decode(token).jti;
    const request = { operation: 'registerLease', ttlMs: 1000 };
    const workerChallenge = await send('/navigation/challenge', { operation: 'challenge', token, request });
    assert.equal(workerChallenge.outcome, 'CHALLENGE');
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = id();
    const message = ['navigation-worker-https-proof-v1', 'POST', `${workerOrigin}/navigation/prove`,
      'worker', request.operation, hash(canonicalWorkerRequest(request)), hash(token), tokenId, sessionId,
      workerChallenge.challenge, nonce, String(timestamp), workerChallenge.channelBinding, thumbprint].join('\n');
    const signature = sign('sha256', Buffer.from(message), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    assert.deepEqual(await send('/navigation/prove', {
      operation: 'prove', token, request, challenge: workerChallenge.challenge, nonce, timestamp, signature,
    }), { outcome: 'AUTHORIZATION_UNAVAILABLE' });
    const challenge = id();
    const values = [challenge, sessionId, 'user-1', 'lab_browser_credential', thumbprint, 'worker',
      'registerLease', hash('token'), hash('body'), hash('channel')];
    await worker.query(`INSERT INTO public.navigation_issuer_challenges
      (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation, "tokenHash", "bodyHash", "channelHash", "expiresAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp() + interval '30 seconds')`, values);
    await worker.query('UPDATE public.navigation_issuer_challenges SET "reservedAt" = clock_timestamp(), "requestHash" = $2 WHERE id = $1', [challenge, hash('proof')]);
    await assert.rejects(worker.query('UPDATE public.navigation_issuer_challenges SET "reservedAt" = NULL, "requestHash" = NULL WHERE id = $1', [challenge]), /irreversible/);
    await assert.rejects(issuer.query('UPDATE public.navigation_issuer_challenges SET "reservedAt" = NULL WHERE id = $1', [challenge]), /Issuer cannot change worker challenges/);
    await assert.rejects(worker.query(`INSERT INTO public.navigation_issuer_challenges
      (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation, "expiresAt")
      VALUES ($1,$2,'user-1','lab_browser_credential',$3,'issuer','issue',clock_timestamp() + interval '30 seconds')`,
    [id(), sessionId, thumbprint]), /Worker cannot change issuer challenges/);
    const issuerChallenge = id();
    await issuer.query(`INSERT INTO public.navigation_issuer_challenges
      (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation, "expiresAt")
      VALUES ($1,$2,'user-1','lab_browser_credential',$3,'issuer','issue',clock_timestamp() + interval '30 seconds')`,
    [issuerChallenge, sessionId, thumbprint]);
    await issuer.query('UPDATE public.navigation_issuer_challenges SET "reservedAt" = clock_timestamp(), "requestHash" = $2 WHERE id = $1', [issuerChallenge, hash('issuer-proof')]);
    await assert.rejects(issuer.query('UPDATE public.navigation_issuer_challenges SET "reservedAt" = NULL WHERE id = $1', [issuerChallenge]), /irreversible/);
    await issuer.query('UPDATE public.navigation_issuer_challenges SET "issuedAt" = clock_timestamp(), "delegationId" = $2, "delegationHash" = $3 WHERE id = $1', [issuerChallenge, randomUUID(), hash('delegation')]);
    await assert.rejects(issuer.query('UPDATE public.navigation_issuer_challenges SET "issuedAt" = NULL WHERE id = $1', [issuerChallenge]), /irreversible/);
    for (const query of [
      'SELECT password FROM public.users',
      'SELECT "cookieHash" FROM public.navigation_browser_sessions',
      "UPDATE public.users SET status = 'active'",
      'DELETE FROM public.navigation_issuer_challenges',
      'SELECT * FROM public.navigation_consumed_assertions',
      'CREATE TABLE public.worker_escape (id int)',
    ]) await assert.rejects(worker.query(query), /permission denied/);
    await assert.rejects(worker.query('UPDATE public.users SET "_navigationLabLock" = true'), /check constraint/);
    await assert.rejects(crm.query('SELECT * FROM public.navigation_browser_credentials'), /permission denied/);
    await assert.rejects(auth.query('SELECT * FROM public.navigation_issuer_challenges'), /permission denied/);
    await assert.rejects(issuer.query('DELETE FROM public.navigation_consumed_assertions'), /permission denied/);
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM pg_roles WHERE rolname = ANY($1::text[]) AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)", [roles])).rows[0].count, 0);
  } finally {
    if (agent) agent.destroy();
    if (server?.browserServer?.listening) {
      server.browserServer.closeAllConnections();
      await new Promise((resolve) => server.browserServer.close(resolve));
    }
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (issuerServer?.listening) await new Promise((resolve) => issuerServer.close(resolve));
    if (ingressServer?.listening) await new Promise((resolve) => ingressServer.close(resolve));
    for (const client of clients) await client.end();
    if (rolesCreated) {
      for (const role of roles) await admin.query(`DROP OWNED BY "${role}"`);
      for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
    }
    if (created) await admin.query(`DROP TABLE IF EXISTS public.navigation_issuer_challenges, public.navigation_browser_sessions,
      public.navigation_browser_enrollment_grants, public.navigation_browser_credentials, public.navigation_consumed_assertions,
      public.navigation_change_journal, public.navigation_contexts, public.navigation_context_entries, public.vehicles,
      public.master_call_lists, public.users; DROP FUNCTION IF EXISTS public.navigation_lab_restrict_worker_challenge()`);
    await admin.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
