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
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { startBrowserIngress } from '../experimental/navigation-identity/browserIngress.js';
import { startIdentityIssuer } from '../experimental/navigation-identity/issuer.js';

const databaseUrl = process.env.NAVIGATION_ISSUER_TEST_DATABASE_URL;
const cluster = process.env.NAVIGATION_ISSUER_TEST_CLUSTER_NAME;
const audience = 'test-identity-issuer';
const sessionIssuer = 'test-auth-middleware';
const origin = 'https://browser.example.test';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const randomId = () => randomBytes(32).toString('base64url');

function certificates(directory) {
  const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
  const run = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Issuer Test CA', '-days', '1');
  for (const name of ['server', 'client']) {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    writeFileSync(path.join(directory, `${name}.ext`), name === 'server'
      ? 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'
      : 'extendedKeyUsage=clientAuth\n');
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
}

function httpsPost(port, ca, route, body, cookie) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      host: '127.0.0.1', port, path: route, method: 'POST', ca,
      headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    }, (response) => {
      let output = '';
      response.setEncoding('utf8').on('data', (data) => { output += data; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(output),
        cookie: response.headers['set-cookie']?.[0]?.split(';')[0] }));
    });
    request.setTimeout(5000, () => request.destroy(new Error('HTTPS request timed out.')));
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

function issuerRequest(port, directory, body) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1', port, ca: readFileSync(path.join(directory, 'ca.crt')),
      cert: readFileSync(path.join(directory, 'client.crt')), key: readFileSync(path.join(directory, 'client.key')),
      rejectUnauthorized: true,
    });
    let output = '';
    socket.setTimeout(10000, () => socket.destroy(new Error('Issuer request timed out.')));
    socket.once('secureConnect', () => socket.write(`${JSON.stringify(body)}\n`));
    socket.setEncoding('utf8').on('data', (data) => { output += data; });
    socket.once('end', () => {
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
    socket.once('error', reject);
  });
}

function thumbprint(key) {
  const { crv, kty, x, y } = key.export({ format: 'jwk' });
  return createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}

function assertion(key, subject = 'user-1') {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({ iss: sessionIssuer, aud: audience, sub: subject, iat: now, exp: now + 60, jti: randomUUID() },
    key, { algorithm: 'RS256', keyid: 'assertion-key' });
}

function command(sessionId, challenge, identityAssertion, browserKey, keyThumbprint, overrides = {}) {
  const fields = {
    operation: 'issue', sessionId, challenge, identityAssertion, method: 'POST', target: '/navigation/issue',
    bodyHash: sha256(JSON.stringify({ identityAssertion, sessionId })), audience,
    timestamp: Math.floor(Date.now() / 1000), ...overrides,
  };
  const message = [
    'navigation-issuer-proof-v1', fields.method, fields.target, fields.bodyHash, fields.audience,
    fields.sessionId, fields.challenge, String(fields.timestamp), keyThumbprint,
  ].join('\n');
  return { ...fields, signature: sign('sha256', Buffer.from(message), {
    key: browserKey, dsaEncoding: 'ieee-p1363',
  }).toString('base64url') };
}

async function commitDropProxy(databasePort, dropAt = 2) {
  let commits = 0;
  const server = net.createServer((incoming) => {
    const outgoing = net.connect(databasePort, '127.0.0.1');
    let first = true;
    let frontend = Buffer.alloc(0);
    let backend = Buffer.alloc(0);
    let dropCommit = false;
    incoming.on('data', (chunk) => {
      frontend = Buffer.concat([frontend, chunk]);
      while (frontend.length >= (first ? 4 : 5)) {
        const size = first ? frontend.readInt32BE(0) : 1 + frontend.readInt32BE(1);
        if (frontend.length < size) break;
        const frame = frontend.subarray(0, size);
        frontend = frontend.subarray(size);
        if (!first && frame[0] === 81 && frame.subarray(5).toString() === 'COMMIT\0') {
          commits += 1;
          if (commits === dropAt) dropCommit = true;
        }
        outgoing.write(frame);
        first = false;
      }
    });
    outgoing.on('data', (chunk) => {
      backend = Buffer.concat([backend, chunk]);
      while (backend.length >= 5) {
        const size = 1 + backend.readInt32BE(1);
        if (backend.length < size) break;
        const frame = backend.subarray(0, size);
        backend = backend.subarray(size);
        if (dropCommit && frame[0] === 67 && frame.subarray(5).toString() === 'COMMIT\0') {
          incoming.destroy();
          outgoing.destroy();
          return;
        }
        incoming.write(frame);
      }
    });
    incoming.on('error', () => outgoing.destroy());
    outgoing.on('error', () => incoming.destroy());
    incoming.on('close', () => outgoing.destroy());
    outgoing.on('close', () => incoming.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function waitForIssuerLock(admin) {
  for (let i = 0; i < 80; i += 1) {
    await admin.query('SELECT pg_stat_clear_snapshot()');
    const blocked = await admin.query(`SELECT pid FROM pg_stat_activity WHERE application_name = 'navigation-identity-issuer-prototype' AND wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock%'`);
    if (blocked.rows[0]) return blocked.rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Issuer did not block on the replay ledger lock.');
}

test('issuer independently checks persisted sessions and reserves proofs atomically', {
  skip: !databaseUrl, timeout: 90000,
}, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_issuer');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_ISSUER_TEST_IS_DISPOSABLE, 'yes');
  assert.match(cluster || '', /^navigation_test_[a-f0-9]{32}$/);
  const admin = new pg.Client({ connectionString: databaseUrl });
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-issuer-test-'));
  let created = false;
  let ingress;
  let issuer;
  let peer;
  let proxy;
  let proxyIssuer;
  let browserIssuer;
  let adminTransaction = false;
  try {
    await admin.connect();
    const identity = await admin.query("SELECT current_database() AS database, current_setting('cluster_name') AS cluster, current_setting('server_version_num') AS version");
    assert.deepEqual(identity.rows[0], { database: 'snapshot_test_navigation_issuer', cluster, version: '180006' });
    const existing = await admin.query("SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')");
    assert.equal(existing.rows[0].count, 0);
    await admin.query('CREATE TABLE public.users (id text PRIMARY KEY, username text, email text, password text NOT NULL, status text NOT NULL)');
    created = true;
    await admin.query(readFileSync(new URL('../experimental/navigation-identity/browserCredentials.sql', import.meta.url), 'utf8'));
    await admin.query('CREATE TABLE public.navigation_consumed_assertions ("tokenId" uuid PRIMARY KEY, "consumedAt" timestamptz NOT NULL DEFAULT clock_timestamp())');
    const browser = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const attacker = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const auth = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const delegation = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const browserPem = browser.publicKey.export({ type: 'spki', format: 'pem' });
    const jkt = thumbprint(browser.publicKey);
    await admin.query("INSERT INTO public.users VALUES ('user-1', 'user-login', NULL, $1, 'active'), ('user-2', 'other-login', NULL, $1, 'active')", [await bcrypt.hash('test-password', 10)]);
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      'browser_credential_123', 'user-1', browserPem, jkt,
    ]);
    certificates(directory);
    writeFileSync(path.join(directory, 'assertion.pem'), auth.publicKey.export({ type: 'spki', format: 'pem' }));
    writeFileSync(path.join(directory, 'signing.pem'), delegation.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const ca = readFileSync(path.join(directory, 'ca.crt'));
    ingress = await startBrowserIngress({
      port: 0, databaseUrl, tlsKeyPath: path.join(directory, 'server.key'), certPath: path.join(directory, 'server.crt'),
      allowedOrigin: origin, sessionIssuer, sessionAudience: audience,
    });
    const ingressPort = ingress.address().port;
    const initialChallenge = (await httpsPost(ingressPort, ca, '/challenge', {})).body.challenge;
    const loginSignature = sign('sha256', Buffer.from(`navigation-browser-v1\nlogin\n${initialChallenge}`),
      { key: browser.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const loggedIn = await httpsPost(ingressPort, ca, '/login', {
      identifier: 'user-login', password: 'test-password', credentialId: 'browser_credential_123',
      challenge: initialChallenge, signature: loginSignature,
    });
    assert.equal(loggedIn.status, 200);
    const sessionId = loggedIn.body.sessionId;
    const config = {
      port: 0, databaseUrl, tlsKeyPath: path.join(directory, 'server.key'),
      certPath: path.join(directory, 'server.crt'), caPath: path.join(directory, 'ca.crt'),
      clientFingerprint: new X509Certificate(readFileSync(path.join(directory, 'client.crt'))).fingerprint256.replaceAll(':', '').toLowerCase(),
      assertionKeyPath: path.join(directory, 'assertion.pem'), assertionKeyId: 'assertion-key',
      assertionIssuer: sessionIssuer, assertionAudience: audience, signingKeyPath: path.join(directory, 'signing.pem'),
      signingKeyId: 'delegation-key', issuer: audience, audience: 'test-worker', sessionIssuer,
    };
    const portReservation = net.createServer();
    await new Promise((resolve) => portReservation.listen(0, '127.0.0.1', resolve));
    const browserPort = portReservation.address().port;
    await new Promise((resolve) => portReservation.close(resolve));
    const browserOrigin = `https://127.0.0.1:${browserPort}`;
    browserIssuer = await startIdentityIssuer({
      ...config, browserPort, browserIssuerOrigin: browserOrigin, browserAllowedOrigin: origin,
    });
    const browserRequest = (route, body, cookie = loggedIn.cookie, trustedCa = ca) =>
      httpsPost(browserPort, trustedCa, route, body, cookie);
    await assert.rejects(browserRequest('/navigation/challenge', { operation: 'challenge', sessionId, audience },
      loggedIn.cookie, null), /certificate/i);
    const browserChallenge = { operation: 'challenge', sessionId, audience };
    assert.equal((await browserRequest('/navigation/challenge', browserChallenge, 'invalid=1')).status, 401);
    const issuedChallenge = await browserRequest('/navigation/challenge', browserChallenge);
    assert.equal(issuedChallenge.status, 200);
    const browserCommand = command(sessionId, issuedChallenge.body.challenge, assertion(auth.privateKey),
      browser.privateKey, jkt, { target: `${browserOrigin}/navigation/issue` });
    for (const change of [
      { target: '/navigation/issue' }, { method: 'GET' }, { bodyHash: 'a'.repeat(64) },
      { audience: 'wrong' }, { sessionId: randomId() },
      { timestamp: Math.floor(Date.now() / 1000) - 31 },
    ]) assert.equal((await browserRequest('/navigation/issue', { ...browserCommand, ...change })).status, 401);
    const parallel = await Promise.all([
      browserRequest('/navigation/issue', browserCommand), browserRequest('/navigation/issue', browserCommand),
    ]);
    assert.deepEqual(parallel.map((item) => item.status).sort(), [200, 401]);
    assert.equal(parallel.find((item) => item.status === 200).body.outcome, 'ISSUED');
    assert.equal((await browserRequest('/navigation/issue', browserCommand)).status, 401);
    await new Promise((resolve) => browserIssuer.close(resolve));
    browserIssuer = null;
    issuer = await startIdentityIssuer(config);
    peer = await startIdentityIssuer(config);
    const request = (body, target = issuer) => issuerRequest(target.address().port, directory, body);
    const challenge = async (id = sessionId, target = issuer) => {
      const result = await request({ operation: 'challenge', sessionId: id, audience }, target);
      assert.equal(result.outcome, 'CHALLENGE');
      return result.challenge;
    };
    const make = async (id = sessionId, token = assertion(auth.privateKey), key = browser.privateKey, target = issuer) =>
      command(id, await challenge(id, target), token, key, jkt);
    const addSession = async () => {
      const id = randomId();
      await admin.query(`
        INSERT INTO public.navigation_browser_sessions
          (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
        VALUES ($1, $2, 'user-1', 'browser_credential_123', $3, $4, $5, $6, 'navigation-delegation', clock_timestamp() + interval '5 minutes')
      `, [id, sha256(randomId()), jkt, sha256(browserPem), sessionIssuer, audience]);
      return id;
    };

    assert.deepEqual(await request({ operation: 'issue', identityAssertion: assertion(auth.privateKey) }), { outcome: 'INVALID_REQUEST' });
    assert.deepEqual(await request({ operation: 'issue', userId: 'user-2' }), { outcome: 'INVALID_REQUEST' });
    assert.deepEqual(await request({ operation: 'issue', sessionId, sessionValid: true }), { outcome: 'INVALID_REQUEST' });
    const valid = await make();
    assert.deepEqual(await request({ ...valid, signature: undefined }), { outcome: 'INVALID_REQUEST' });
    assert.deepEqual(await request({ ...valid, signature: sign('sha256', Buffer.from('wrong'), {
      key: attacker.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url') }), { outcome: 'IDENTITY_DENIED' });
    for (const overrides of [
      { method: 'GET' }, { target: '/other' }, { bodyHash: 'a'.repeat(64) }, { audience: 'other' },
      { timestamp: Math.floor(Date.now() / 1000) - 31 },
    ]) assert.deepEqual(await request(command(sessionId, valid.challenge, valid.identityAssertion,
      browser.privateKey, jkt, overrides)), { outcome: 'IDENTITY_DENIED' });
    assert.deepEqual(await request({ ...valid, operation: 'other' }), { outcome: 'INVALID_REQUEST' });
    assert.deepEqual(await request(await make(sessionId, assertion(auth.privateKey, 'user-2'))), { outcome: 'IDENTITY_DENIED' });
    const issued = await request(valid);
    assert.equal(issued.outcome, 'ISSUED');
    const claims = jwt.verify(issued.token, delegation.publicKey, { algorithms: ['RS256'], issuer: audience, audience: 'test-worker' });
    assert.equal(claims.sub, 'user-1');
    assert.equal(claims.purpose, 'navigation-delegation');
    assert.equal(claims.sid, sessionId);
    assert.equal(claims.cnf.jkt, jkt);
    assert.deepEqual(await request(valid), { outcome: 'IDENTITY_DENIED' });
    assert.deepEqual(await request(await make(sessionId, valid.identityAssertion)), { outcome: 'IDENTITY_DENIED' });
    const survivesRestart = await make();
    await new Promise((resolve) => issuer.close(resolve));
    issuer = await startIdentityIssuer(config);
    assert.deepEqual(await request(valid), { outcome: 'IDENTITY_DENIED' });
    assert.equal((await request(survivesRestart)).outcome, 'ISSUED');
    assert.equal((await request(await make())).outcome, 'ISSUED');

    const concurrent = await make();
    const results = await Promise.all([request(concurrent), request(concurrent, peer)]);
    assert.deepEqual(results.map((result) => result.outcome).sort(), ['IDENTITY_DENIED', 'ISSUED']);
    const wrongSession = await addSession();
    const wrongCommand = command(wrongSession, await challenge(), assertion(auth.privateKey), browser.privateKey, jkt);
    assert.deepEqual(await request(wrongCommand), { outcome: 'IDENTITY_DENIED' });
    assert.deepEqual(await request(command(sessionId, randomId(), assertion(auth.privateKey), browser.privateKey, jkt)),
      { outcome: 'IDENTITY_DENIED' });
    const expiredChallenge = await make();
    await admin.query('UPDATE public.navigation_issuer_challenges SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [expiredChallenge.challenge]);
    assert.deepEqual(await request(expiredChallenge), { outcome: 'IDENTITY_DENIED' });
    const revokedChallenge = await make();
    await admin.query('UPDATE public.navigation_issuer_challenges SET "revokedAt" = clock_timestamp() WHERE id = $1', [revokedChallenge.challenge]);
    assert.deepEqual(await request(revokedChallenge), { outcome: 'IDENTITY_DENIED' });
    for (const mutation of [
      '"userId" = \'user-2\'', '"credentialId" = \'wrong-credential\'',
      '"thumbprint" = \'' + 'A'.repeat(43) + '\'', "audience = 'other'",
    ]) {
      const altered = await make();
      await admin.query(`UPDATE public.navigation_issuer_challenges SET ${mutation} WHERE id = $1`, [altered.challenge]);
      assert.deepEqual(await request(altered), { outcome: 'IDENTITY_DENIED' });
    }

    for (const mutation of [
      '"expiresAt" = clock_timestamp() - interval \'1 second\'', '"revokedAt" = clock_timestamp()',
      '"userId" = \'user-2\'', '"thumbprint" = \'' + 'A'.repeat(43) + '\'',
      '"keyHash" = repeat(\'a\', 64)', "issuer = 'wrong'", "audience = 'wrong'",
    ]) {
      const id = await addSession();
      const pending = await make(id);
      await admin.query(`UPDATE public.navigation_browser_sessions SET ${mutation} WHERE id = $1`, [id]);
      assert.deepEqual(await request({ operation: 'challenge', sessionId: id, audience }), { outcome: 'IDENTITY_DENIED' });
      assert.deepEqual(await request(pending), { outcome: 'IDENTITY_DENIED' });
    }
    assert.deepEqual(await request({ operation: 'challenge', sessionId: randomId(), audience }), { outcome: 'IDENTITY_DENIED' });
    const inactive = await make();
    await admin.query("UPDATE public.users SET status = 'inactive' WHERE id = 'user-1'");
    assert.deepEqual(await request(inactive), { outcome: 'IDENTITY_DENIED' });
    await admin.query("UPDATE public.users SET status = 'active' WHERE id = 'user-1'");
    const otherPem = attacker.publicKey.export({ type: 'spki', format: 'pem' });
    const otherThumbprint = thumbprint(attacker.publicKey);
    const otherSession = randomId();
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      'other_browser_credential', 'user-2', otherPem, otherThumbprint,
    ]);
    await admin.query(`
      INSERT INTO public.navigation_browser_sessions
        (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      VALUES ($1, $2, 'user-2', 'other_browser_credential', $3, $4, $5, $6, 'navigation-delegation',
        clock_timestamp() + interval '5 minutes')
    `, [otherSession, sha256(randomId()), otherThumbprint, sha256(otherPem), sessionIssuer, audience]);
    const revokedKey = command(otherSession, await challenge(otherSession), assertion(auth.privateKey, 'user-2'),
      attacker.privateKey, otherThumbprint);
    await admin.query('UPDATE public.navigation_browser_credentials SET "revokedAt" = clock_timestamp() WHERE id = $1', ['other_browser_credential']);
    assert.deepEqual(await request(revokedKey), { outcome: 'IDENTITY_DENIED' });
    assert.deepEqual(await request({ operation: 'challenge', sessionId: otherSession, audience }), { outcome: 'IDENTITY_DENIED' });
    const corruptSession = randomId();
    await admin.query('INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint") VALUES ($1, $2, $3, $4)', [
      'corrupt_browser_credential', 'user-2', 'invalid public key', 'A'.repeat(43),
    ]);
    await admin.query(`
      INSERT INTO public.navigation_browser_sessions
        (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      VALUES ($1, $2, 'user-2', 'corrupt_browser_credential', $3, $4, $5, $6, 'navigation-delegation',
        clock_timestamp() + interval '5 minutes')
    `, [corruptSession, sha256(randomId()), 'A'.repeat(43), sha256('invalid public key'), sessionIssuer, audience]);
    assert.deepEqual(await request({ operation: 'challenge', sessionId: corruptSession, audience }), { outcome: 'IDENTITY_DENIED' });

    const delayed = await make();
    await admin.query('UPDATE public.navigation_issuer_challenges SET "expiresAt" = clock_timestamp() + interval \'500 milliseconds\' WHERE id = $1', [delayed.challenge]);
    await admin.query('BEGIN');
    adminTransaction = true;
    await admin.query('SELECT pg_advisory_xact_lock($1, $2)', [1312905555, 1]);
    const delayedRequest = request(delayed);
    await waitForIssuerLock(admin);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await admin.query('COMMIT');
    adminTransaction = false;
    assert.deepEqual(await delayedRequest, { outcome: 'IDENTITY_DENIED' });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.navigation_consumed_assertions WHERE "tokenId" = $1', [jwt.decode(delayed.identityAssertion).jti])).rows[0].count, 0);

    const terminated = await make();
    await admin.query('BEGIN');
    adminTransaction = true;
    await admin.query('SELECT pg_advisory_xact_lock($1, $2)', [1312905555, 1]);
    const terminatedRequest = request(terminated);
    const pid = await waitForIssuerLock(admin);
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await admin.query('COMMIT');
    adminTransaction = false;
    assert.deepEqual(await terminatedRequest, { outcome: 'TEMPORARY_UNAVAILABLE' });
    assert.deepEqual(await request(terminated), { outcome: 'IDENTITY_DENIED' });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.navigation_consumed_assertions WHERE "tokenId" = $1', [jwt.decode(terminated.identityAssertion).jti])).rows[0].count, 0);

    const reservationAmbiguous = await make();
    proxy = await commitDropProxy(Number(url.port), 1);
    const proxyUrl = new URL(databaseUrl);
    proxyUrl.port = String(proxy.address().port);
    proxyIssuer = await startIdentityIssuer({ ...config, databaseUrl: proxyUrl.toString() });
    assert.deepEqual(await request(reservationAmbiguous, proxyIssuer), { outcome: 'TEMPORARY_UNAVAILABLE' });
    const reservation = await admin.query('SELECT "reservedAt", "issuedAt" FROM public.navigation_issuer_challenges WHERE id = $1', [reservationAmbiguous.challenge]);
    assert.ok(reservation.rows[0].reservedAt);
    assert.equal(reservation.rows[0].issuedAt, null);
    assert.deepEqual(await request(reservationAmbiguous), { outcome: 'IDENTITY_DENIED' });
    await new Promise((resolve) => proxyIssuer.close(resolve));
    await new Promise((resolve) => proxy.close(resolve));
    proxyIssuer = null;
    proxy = null;

    const ambiguous = await make();
    proxy = await commitDropProxy(Number(url.port));
    proxyUrl.port = String(proxy.address().port);
    proxyIssuer = await startIdentityIssuer({ ...config, databaseUrl: proxyUrl.toString() });
    assert.deepEqual(await request(ambiguous, proxyIssuer), { outcome: 'TEMPORARY_UNAVAILABLE' });
    const recorded = await admin.query('SELECT "issuedAt", "delegationId", "delegationHash" FROM public.navigation_issuer_challenges WHERE id = $1', [ambiguous.challenge]);
    assert.ok(recorded.rows[0].issuedAt);
    assert.ok(recorded.rows[0].delegationId);
    assert.match(recorded.rows[0].delegationHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(await request(ambiguous), { outcome: 'IDENTITY_DENIED' });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.navigation_consumed_assertions WHERE "tokenId" = $1', [jwt.decode(ambiguous.identityAssertion).jti])).rows[0].count, 1);

    const full = await make();
    const changedKey = await make();
    await admin.query('INSERT INTO public.navigation_consumed_assertions ("tokenId") SELECT md5(\'capacity:\' || n::text)::uuid FROM generate_series(1, 10000) n ON CONFLICT DO NOTHING');
    assert.deepEqual(await request(full), { outcome: 'TEMPORARY_UNAVAILABLE' });
    assert.deepEqual(await request(full), { outcome: 'IDENTITY_DENIED' });
    await admin.query(`
      INSERT INTO public.navigation_issuer_challenges
        (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation, "expiresAt")
      SELECT lpad(md5(n::text), 43, 'A'), $1, 'user-1', 'browser_credential_123', $2, $3,
        'issue', clock_timestamp() - interval '1 second'
      FROM generate_series(1, 10000 - (SELECT count(*)::int FROM public.navigation_issuer_challenges)) n
    `, [sessionId, jkt, audience]);
    assert.deepEqual(await request({ operation: 'challenge', sessionId, audience }), { outcome: 'TEMPORARY_UNAVAILABLE' });

    await admin.query('UPDATE public.navigation_browser_credentials SET "publicKey" = $2 WHERE id = $1', [
      'browser_credential_123', attacker.publicKey.export({ type: 'spki', format: 'pem' }),
    ]);
    assert.deepEqual(await request({ operation: 'challenge', sessionId, audience }), { outcome: 'IDENTITY_DENIED' });
    assert.deepEqual(await request(changedKey), { outcome: 'IDENTITY_DENIED' });
    await admin.query('UPDATE public.navigation_browser_credentials SET "revokedAt" = clock_timestamp() WHERE id = $1', ['browser_credential_123']);
    assert.deepEqual(await request({ operation: 'challenge', sessionId, audience }), { outcome: 'IDENTITY_DENIED' });
    const unavailable = await startIdentityIssuer({ ...config, databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unavailable' });
    try {
      assert.deepEqual(await request({ operation: 'challenge', sessionId, audience }, unavailable), { outcome: 'TEMPORARY_UNAVAILABLE' });
    } finally {
      if (browserIssuer?.listening) await new Promise((resolve) => browserIssuer.close(resolve));
      if (adminTransaction) await admin.query('ROLLBACK');
      await new Promise((resolve) => unavailable.close(resolve));
    }
  } finally {
    for (const server of [proxyIssuer, issuer, peer, ingress, proxy]) {
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
    }
    if (created) await admin.query('DROP TABLE IF EXISTS public.navigation_issuer_challenges, public.navigation_browser_sessions, public.navigation_browser_enrollment_grants, public.navigation_browser_credentials, public.navigation_consumed_assertions; DROP TABLE public.users');
    await admin.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
