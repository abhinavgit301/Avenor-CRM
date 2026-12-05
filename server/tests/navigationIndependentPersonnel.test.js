import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createIndependentPersonnelClient } from '../experimental/navigation-identity/independentPersonnel.js';
import { InvalidIdentityToken } from '../experimental/navigation-identity/tokens.js';

test('independent personnel checks use mTLS and fresh, bound provider state', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-personnel-test-'));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
  const run = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Personnel Test CA', '-days', '1');
  for (const name of ['server', 'client', 'other']) {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    writeFileSync(path.join(directory, `${name}.ext`), name === 'server'
      ? 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'
      : 'extendedKeyUsage=clientAuth\n');
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
  const file = (name) => readFileSync(path.join(directory, name));
  const fingerprint = (name) => new X509Certificate(file(name)).fingerprint256.replaceAll(':', '').toLowerCase();
  let requests = 0;
  let respond = (request) => ({
    ...request, status: 'active', sessionStatus: 'active', revision: 'a'.repeat(64),
    roles: [{ role: 'CRE', scope: 'team-1' }],
  });
  server = https.createServer({
    key: file('server.key'), cert: file('server.crt'), ca: file('ca.crt'),
    requestCert: true, rejectUnauthorized: true,
  }, async (request, response) => {
    if (!request.socket.authorized
      || request.socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase() !== fingerprint('client.crt')) {
      response.writeHead(403).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    requests += 1;
    const result = respond(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'application/json' });
    if (result === null) {
      response.flushHeaders();
      return;
    }
    response.end(typeof result === 'string' ? result : JSON.stringify(result));
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sessionId = randomBytes(32).toString('base64url');
  const generation = randomBytes(32).toString('hex');
  const identity = {
    publicKey: keys.publicKey, keyId: 'independent-key', issuer: 'independent-issuer',
    audience: 'navigation-controller', expectedGeneration: generation,
  };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: identity.issuer, aud: identity.audience, sub: 'synthetic-person-1', iat: now - 3,
    exp: now + 50, jti: randomUUID(), generation, sid: sessionId,
    cnf: { jkt: randomBytes(32).toString('base64url') }, purpose: 'navigation-delegation',
  };
  const sign = (value) => jwt.sign(value, keys.privateKey, { algorithm: 'RS256', keyid: identity.keyId });
  const token = sign(claims);
  const config = {
    endpoint: `https://127.0.0.1:${server.address().port}/v1/personnel/status`,
    ca: file('ca.crt'), cert: file('client.crt'), key: file('client.key'),
    serverFingerprint: fingerprint('server.crt'), identity,
  };
  const client = createIndependentPersonnelClient(config);
  assert.deepEqual(await client.verify(token), {
    principal: claims.sub, sessionId, revision: 'a'.repeat(64), roles: [{ role: 'CRE', scope: 'team-1' }],
  });
  respond = (request) => ({
    ...request, status: 'active', sessionStatus: 'active', revision: 'b'.repeat(64),
    roles: [{ role: 'CCM', scope: 'team-2' }],
  });
  assert.deepEqual((await client.verify(token)).roles, [{ role: 'CCM', scope: 'team-2' }]);
  for (const change of [{ status: 'blocked' }, { sessionStatus: 'revoked' }]) {
    respond = (request) => ({
      ...request, status: 'active', sessionStatus: 'active', revision: 'c'.repeat(64), roles: [], ...change,
    });
    await assert.rejects(client.verify(token), (error) => error.reason === 'denied');
  }
  for (const change of [
    { requestId: 'other' }, { principal: 'other' }, { sessionId: 'other' },
    { revision: 'invalid' }, { roles: [{ role: 'CRE', scope: null }, { role: 'CRE', scope: null }] },
    { unexpected: true },
  ]) {
    respond = (request) => ({
      ...request, status: 'active', sessionStatus: 'active', revision: 'd'.repeat(64), roles: [], ...change,
    });
    await assert.rejects(client.verify(token), (error) => error.reason === 'invalid response');
  }
  respond = () => 'x'.repeat(8193);
  await assert.rejects(client.verify(token), (error) => error.reason === 'invalid response');

  const before = requests;
  await assert.rejects(client.verify(sign({ ...claims, aud: 'wrong-audience' })), InvalidIdentityToken);
  assert.equal(requests, before);
  await assert.rejects(createIndependentPersonnelClient({ ...config, serverFingerprint: '0'.repeat(64) }).verify(token));
  await assert.rejects(createIndependentPersonnelClient({
    ...config, cert: file('other.crt'), key: file('other.key'),
  }).verify(token), (error) => error.reason === 'unavailable');
  await assert.rejects(createIndependentPersonnelClient({ ...config, ca: file('other.crt') }).verify(token),
    (error) => error.reason === 'unavailable');
  assert.throws(() => createIndependentPersonnelClient({ ...config, cert: '' }),
    (error) => error.reason === 'invalid configuration');
  assert.throws(() => createIndependentPersonnelClient({ ...config, endpoint: config.endpoint.replace('https:', 'http:') }),
    (error) => error.reason === 'invalid configuration');

  let currentTime = Date.now();
  t.mock.method(Date, 'now', () => currentTime);
  respond = (request) => {
    currentTime += 60_000;
    return { ...request, status: 'active', sessionStatus: 'active', revision: 'e'.repeat(64), roles: [] };
  };
  await assert.rejects(client.verify(token), InvalidIdentityToken);
  t.mock.restoreAll();

  respond = () => null;
  await assert.rejects(client.verify(token), (error) => error.reason === 'unavailable');
});
