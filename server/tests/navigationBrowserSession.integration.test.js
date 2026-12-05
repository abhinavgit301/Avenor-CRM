import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { startBrowserIngress } from '../experimental/navigation-identity/browserIngress.js';

const databaseUrl = process.env.NAVIGATION_BROWSER_SESSION_TEST_DATABASE_URL;
const origin = 'https://browser.example.test';
const credentialId = 'persistent_browser_key_123';

function request(port, ca, route, body, cookie) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port, path: route, method: 'POST', ca,
      headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      timeout: 5000,
    }, (res) => {
      let output = '';
      res.setEncoding('utf8');
      res.on('data', (data) => { output += data; });
      res.on('end', () => resolve({
        status: res.statusCode, body: JSON.parse(output),
        cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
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

test('browser session state is persisted and revocation fails closed', { skip: !databaseUrl, timeout: 30000 }, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_browser_sessions');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_BROWSER_SESSION_TEST_IS_DISPOSABLE, 'yes');
  assert.match(process.env.NAVIGATION_BROWSER_SESSION_TEST_CLUSTER_NAME || '', /^navigation_test_[a-f0-9]{32}$/);
  const admin = new pg.Client({ connectionString: databaseUrl });
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-browser-session-'));
  let server;
  let created = false;
  let renamed = false;
  try {
    await admin.connect();
    const identity = await admin.query("SELECT current_database() AS database, current_setting('cluster_name') AS cluster, current_setting('server_version_num') AS version");
    assert.deepEqual(identity.rows[0], {
      database: 'snapshot_test_navigation_browser_sessions',
      cluster: process.env.NAVIGATION_BROWSER_SESSION_TEST_CLUSTER_NAME, version: '180006',
    });
    const objects = await admin.query("SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')");
    assert.equal(objects.rows[0].count, 0);
    await admin.query('CREATE TABLE public.users (id text PRIMARY KEY, username text, email text, password text NOT NULL, status text NOT NULL)');
    created = true;
    await admin.query(readFileSync(new URL('../experimental/navigation-identity/browserCredentials.sql', import.meta.url), 'utf8'));
    await admin.query("INSERT INTO public.users VALUES ('user-1', 'user-login', NULL, $1, 'active')", [await bcrypt.hash('test-password', 10)]);
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { crv, kty, x, y } = key.publicKey.export({ format: 'jwk' });
    const thumbprint = createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      credentialId, 'user-1', key.publicKey.export({ type: 'spki', format: 'pem' }), thumbprint,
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
    const post = (route, body, cookie) => request(port, ca, route, body, cookie);
    const login = async (cookie) => {
      const { challenge } = (await post('/challenge', {})).body;
      return post('/login', {
        identifier: 'user-login', password: 'test-password', credentialId, challenge,
        signature: proof(key.privateKey, 'login', challenge),
      }, cookie);
    };
    const perform = async (route, cookie, signingKey = key.privateKey) => {
      const response = await post('/session/challenge', {}, cookie);
      if (response.status !== 200) return response;
      const { challenge } = response.body;
      return post(route, { challenge, signature: proof(signingKey, route.slice(1), challenge) }, cookie);
    };

    const first = await login();
    assert.equal(first.status, 200);
    const initial = await admin.query('SELECT id, "userId", "credentialId", "thumbprint", "revokedAt" FROM public.navigation_browser_sessions');
    assert.equal(initial.rowCount, 1);
    assert.notEqual(first.cookie.split('=')[1], initial.rows[0].id);
    assert.equal(initial.rows[0].userId, 'user-1');
    assert.equal(initial.rows[0].credentialId, credentialId);
    assert.equal(initial.rows[0].thumbprint, thumbprint);
    assert.equal((await perform('/session', first.cookie)).status, 200);
    await new Promise((resolve) => server.close(resolve));
    server = await startBrowserIngress(config);
    port = server.address().port;
    assert.equal((await perform('/session', first.cookie)).body.sessionId, first.body.sessionId);
    const second = await login(first.cookie);
    assert.equal(second.status, 200);
    assert.ok((await admin.query('SELECT "revokedAt" FROM public.navigation_browser_sessions WHERE id = $1', [initial.rows[0].id])).rows[0].revokedAt);
    assert.equal((await post('/session/challenge', {}, first.cookie)).status, 401);
    await admin.query('UPDATE public.navigation_browser_sessions SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE "revokedAt" IS NULL');
    assert.equal((await perform('/session', second.cookie)).status, 401);
    const third = await login();
    assert.equal(third.status, 200);
    await admin.query('ALTER TABLE public.navigation_browser_sessions RENAME TO navigation_browser_sessions_hidden');
    renamed = true;
    assert.equal((await perform('/session', third.cookie)).status, 503);
    await admin.query('ALTER TABLE public.navigation_browser_sessions_hidden RENAME TO navigation_browser_sessions');
    renamed = false;
    assert.equal((await perform('/logout', third.cookie)).status, 200);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.navigation_browser_sessions WHERE "revokedAt" IS NULL AND "expiresAt" > clock_timestamp()')).rows[0].count, 0);
    assert.equal((await post('/session/challenge', {}, third.cookie)).status, 401);

    const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const otherJwk = otherKey.publicKey.export({ format: 'jwk' });
    const otherThumbprint = createHash('sha256').update(JSON.stringify({
      crv: otherJwk.crv, kty: otherJwk.kty, x: otherJwk.x, y: otherJwk.y,
    })).digest('base64url');
    await admin.query("INSERT INTO public.users VALUES ('user-2', 'other-login', NULL, $1, 'active')", [await bcrypt.hash('test-password', 10)]);
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      'other_browser_key_123', 'user-2', otherKey.publicKey.export({ type: 'spki', format: 'pem' }), otherThumbprint,
    ]);
    const otherChallenge = (await post('/challenge', {})).body.challenge;
    const other = await post('/login', {
      identifier: 'other-login', password: 'test-password', credentialId: 'other_browser_key_123',
      challenge: otherChallenge, signature: proof(otherKey.privateKey, 'login', otherChallenge),
    });
    assert.equal(other.status, 200);
    await admin.query('UPDATE public.navigation_browser_credentials SET "revokedAt" = clock_timestamp() WHERE id = $1', ['other_browser_key_123']);
    assert.equal((await perform('/session', other.cookie, otherKey.privateKey)).status, 401);

    await admin.query('ALTER TABLE public.navigation_browser_sessions RENAME TO navigation_browser_sessions_hidden');
    renamed = true;
    assert.equal((await login()).status, 503);
    await admin.query('ALTER TABLE public.navigation_browser_sessions_hidden RENAME TO navigation_browser_sessions');
    renamed = false;
    await admin.query(`
      INSERT INTO public.navigation_browser_sessions
        (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      SELECT lpad(md5(n::text), 43, 'A'), md5(n::text) || md5(n::text), 'user-1', $1, $2, repeat('a', 64),
        'test-auth-middleware', 'test-identity-issuer', 'navigation-delegation', clock_timestamp() - interval '1 second'
      FROM generate_series(1, 10000 - (SELECT count(*)::int FROM public.navigation_browser_sessions)) n
    `, [credentialId, thumbprint]);
    assert.equal((await login()).status, 503);
    await new Promise((resolve) => server.close(resolve));
    server = await startBrowserIngress(config);
    port = server.address().port;
    assert.equal((await post('/session/challenge', {}, second.cookie)).status, 401);
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (renamed) await admin.query('ALTER TABLE public.navigation_browser_sessions_hidden RENAME TO navigation_browser_sessions');
    if (created) await admin.query('DROP TABLE IF EXISTS public.navigation_issuer_challenges, public.navigation_browser_sessions, public.navigation_browser_enrollment_grants, public.navigation_browser_credentials; DROP TABLE public.users');
    await admin.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
