import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { createPostgresPolicyFence } from '../experimental/navigation-controller/postgresPolicy.js';
import { createNavigationExecutor } from '../experimental/navigation-executor/executor.js';
import { createNavigationProofClient } from '../experimental/navigation-executor/proofClient.js';
import { operationProofMessage } from '../experimental/navigation-identity/operationProof.js';
import { createIndependentPersonnelClient } from '../experimental/navigation-identity/independentPersonnel.js';
import { bindReservedOperationProof, requireCommittedOperationProof } from '../experimental/navigation-identity/proofReservation.js';
import { startProofService } from '../experimental/navigation-identity/proofService.js';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const dataDirectory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const password = process.env.NAVIGATION_REPLAY_LAB_PASSWORD;
const enabled = Boolean(port && cluster && dataDirectory && password);
const randomId = () => randomBytes(32).toString('base64url');

test('authenticated proof service reserves once and rejects revoked synthetic identities', {
  skip: !enabled, timeout: 60000,
}, async (t) => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'navigation-proof-service-test-'));
  let provider;
  let service;
  const client = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_lab', password,
    ssl: false, connectionTimeoutMillis: 5000,
  });
  t.after(async () => {
    if (service?.listening) await new Promise((resolve) => service.close(resolve));
    if (provider?.listening) await new Promise((resolve) => provider.close(resolve));
    await client.end();
    rmSync(directory, { recursive: true, force: true });
  });
  await client.connect();
  const identity = await client.query(`
    SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
           current_setting('data_directory') AS directory, pg_is_in_recovery() AS standby,
           host(inet_server_addr()) AS address
  `);
  assert.equal(identity.rows[0].database, 'postgres');
  assert.equal(identity.rows[0].cluster, cluster);
  assert.equal(path.resolve(identity.rows[0].directory), path.resolve(dataDirectory));
  assert.equal(identity.rows[0].standby, false);
  assert.equal(identity.rows[0].address, '127.0.0.1');
  assert.equal((await client.query(`
    SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  `)).rows[0].count, 0);
  await client.query(readFileSync(new URL('../experimental/navigation-identity/proofService.sql', import.meta.url), 'utf8'));
  await client.query(readFileSync(new URL('../experimental/navigation-controller/policyFence.sql', import.meta.url), 'utf8'));
  await client.query(`CREATE ROLE navigation_proof_executor LOGIN PASSWORD '${password}'`);
  await client.query(`CREATE ROLE navigation_untrusted LOGIN PASSWORD '${password}'`);
  await client.query('GRANT SELECT, UPDATE (execution_verified_at) ON public.navigation_proof_challenges TO navigation_proof_executor');
  await client.query('GRANT EXECUTE ON FUNCTION public.navigation_policy_lock(text, text, text, text, text) TO navigation_proof_executor');
  await client.query('GRANT EXECUTE ON FUNCTION public.navigation_policy_consume(text, text, text, text, text, text, text, text, bigint, xid8, bigint) TO navigation_proof_executor');
  const executorDb = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_proof_executor', password,
    ssl: false, connectionTimeoutMillis: 5000,
  });
  t.after(() => executorDb.end());
  await executorDb.connect();
  const untrustedDb = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_untrusted', password,
    ssl: false, connectionTimeoutMillis: 5000,
  });
  t.after(() => untrustedDb.end());
  await untrustedDb.connect();
  await assert.rejects(untrustedDb.query('SELECT * FROM public.navigation_policy_principals'), { code: '42501' });
  await assert.rejects(untrustedDb.query("SELECT * FROM public.navigation_policy_lock('a', 'b', 'c', 'd', 'e')"),
    { code: '42501' });
  await assert.rejects(untrustedDb.query(`
    SELECT public.navigation_policy_consume('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 1,
      pg_current_xact_id(), 1)
  `), { code: '42501' });

  const openssl = process.env.OPENSSL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl');
  const run = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=Proof Test CA', '-days', '1');
  for (const name of ['provider', 'service', 'executor', 'other']) {
    run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    writeFileSync(path.join(directory, `${name}.ext`), ['provider', 'service'].includes(name)
      ? 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'
      : 'extendedKeyUsage=clientAuth\n');
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
  const file = (name) => readFileSync(path.join(directory, name));
  const fingerprint = (name) => new X509Certificate(file(name)).fingerprint256.replaceAll(':', '').toLowerCase();
  let status = 'active';
  let sessionStatus = 'active';
  let revokeAfterLookup = false;
  let revision = 'a'.repeat(64);
  let roles = [{ role: 'CRE', scope: 'team-1' }];
  let afterPersonnelResponse;
  let personnelUnavailable = false;
  provider = https.createServer({
    key: file('provider.key'), cert: file('provider.crt'), ca: file('ca.crt'),
    requestCert: true, rejectUnauthorized: true,
  }, async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    if (personnelUnavailable) {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      ...body, status, sessionStatus, revision, roles,
    }));
    const afterResponse = afterPersonnelResponse;
    afterPersonnelResponse = undefined;
    afterResponse?.();
    if (revokeAfterLookup) {
      revokeAfterLookup = false;
      sessionStatus = 'revoked';
    }
  });
  provider.on('tlsClientError', () => {});
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));

  const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const browser = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = browser.publicKey.export({ format: 'jwk' });
  const thumbprint = createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
  const generation = 'b'.repeat(64);
  const issuerConfig = {
    publicKey: issuer.publicKey, keyId: 'issuer-1', issuer: 'synthetic-issuer',
    audience: 'navigation-executor', expectedGeneration: generation,
  };
  const now = Math.floor(Date.now() / 1000);
  const sessionId = randomId();
  const token = jwt.sign({
    iss: issuerConfig.issuer, aud: issuerConfig.audience, sub: 'synthetic-user', iat: now - 3, exp: now + 50,
    jti: randomUUID(), generation, sid: sessionId, cnf: { jkt: thumbprint }, purpose: 'navigation-delegation',
  }, issuer.privateKey, { algorithm: 'RS256', keyid: issuerConfig.keyId });
  const target = 'https://executor.example.test/navigation/prove';
  const serviceConfig = {
    port: 0, databaseUrl: `postgresql://navigation_lab:${password}@127.0.0.1:${port}/postgres`,
    key: file('service.key'), cert: file('service.crt'), ca: file('ca.crt'),
    executorFingerprint: fingerprint('executor.crt'), target,
    executorDatabaseUser: 'navigation_proof_executor',
    personnel: {
      endpoint: `https://127.0.0.1:${provider.address().port}/v1/personnel/status`,
      ca: file('ca.crt'), cert: file('executor.crt'), key: file('executor.key'),
      serverFingerprint: fingerprint('provider.crt'), identity: issuerConfig,
    },
  };
  service = await startProofService(serviceConfig);
  const policy = createPostgresPolicyFence({
    databaseUrl: `postgresql://navigation_lab:${password}@127.0.0.1:${port}/postgres`,
    personnel: serviceConfig.personnel,
  });
  await client.query('INSERT INTO public.navigation_policy_principals (generation, principal) VALUES ($1, $2)',
    [generation, 'synthetic-user']);
  await client.query(`
    INSERT INTO public.navigation_policy_rules (generation, principal, operation, target, role, scope, allowed)
    VALUES ($1, $2, 'next', $3, 'CRE', 'team-1', true)
  `, [generation, 'synthetic-user', target]);
  const policyRequest = () => ({
    operation: 'next', target, fingerprint: randomBytes(32).toString('hex'), requestId: randomBytes(32).toString('hex'),
  });
  const permitRequest = policyRequest();
  const issuedPermits = await Promise.all(Array.from({ length: 5 }, () => policy.issuePermit(token, permitRequest)));
  assert.ok(issuedPermits.every((entry) => entry.decision === 'ALLOW' && entry.permitId === issuedPermits[0].permitId));
  assert.equal((await client.query('SELECT count(*)::int AS count FROM public.navigation_policy_permits')).rows[0].count, 1);
  await assert.rejects(policy.issuePermit(token, { ...permitRequest, fingerprint: 'f'.repeat(64) }),
    { reason: 'idempotency conflict' });
  const permit = issuedPermits[0];
  afterPersonnelResponse = () => { revision = 'c'.repeat(64); };
  await assert.rejects(policy.issuePermit(token, policyRequest()), { reason: 'denied' });
  assert.equal((await client.query('SELECT count(*)::int AS count FROM public.navigation_policy_permits')).rows[0].count, 1);
  revision = 'a'.repeat(64);
  afterPersonnelResponse = () => { roles = [...roles, { role: 'CCM', scope: 'team-2' }]; };
  await assert.rejects(policy.issuePermit(token, policyRequest()), { reason: 'denied' });
  roles = [{ role: 'CRE', scope: 'team-1' }];
  personnelUnavailable = true;
  await executorDb.query('BEGIN');
  await assert.rejects(policy.consumePermit(executorDb, token, permitRequest, permit.permitId, permit.fence),
    { reason: 'consumption unavailable' });
  await assert.rejects(policy.issuePermit(token, policyRequest()), { reason: 'unavailable' });
  await executorDb.query('ROLLBACK');
  personnelUnavailable = false;
  assert.equal((await client.query('SELECT state FROM public.navigation_policy_permits WHERE id = $1',
    [permit.permitId])).rows[0].state, 'issued');
  roles = [{ role: 'CRE', scope: 'team-1' }, { role: 'CCM', scope: 'team-2' }];
  afterPersonnelResponse = () => { roles = [...roles].reverse(); };
  assert.equal((await policy.issuePermit(token, policyRequest())).decision, 'ALLOW');
  roles = [{ role: 'CRE', scope: 'team-1' }];
  const personnelRaceRequest = policyRequest();
  const personnelRacePermit = await policy.issuePermit(token, personnelRaceRequest);
  let personnelLookups = 0;
  afterPersonnelResponse = () => {
    personnelLookups += 1;
    afterPersonnelResponse = () => { personnelLookups += 1; sessionStatus = 'revoked'; };
  };
  const personnelClient = createIndependentPersonnelClient(serviceConfig.personnel);
  await personnelClient.verify(token);
  await personnelClient.verify(token);
  await executorDb.query('BEGIN');
  try {
    await assert.rejects(policy.consumePermit(executorDb, token, personnelRaceRequest, personnelRacePermit.permitId,
      personnelRacePermit.fence), { reason: 'consumption unavailable' });
    await assert.rejects(executorDb.query(`
      SELECT public.navigation_policy_consume($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint,
        pg_current_xact_id(), $10::bigint)
    `, [personnelRacePermit.permitId, generation, 'synthetic-user', sessionId, personnelRaceRequest.requestId,
      personnelRaceRequest.operation, personnelRaceRequest.target, personnelRaceRequest.fingerprint,
      personnelRacePermit.fence, now + 50]), { code: '55000' });
  } finally {
    await executorDb.query('ROLLBACK');
  }
  assert.equal(personnelLookups, 2);
  assert.equal(sessionStatus, 'revoked');
  sessionStatus = 'active';
  assert.equal((await client.query('SELECT state FROM public.navigation_policy_permits WHERE id = $1',
    [personnelRacePermit.permitId])).rows[0].state, 'issued');
  const otherSessionToken = jwt.sign({
    iss: issuerConfig.issuer, aud: issuerConfig.audience, sub: 'synthetic-user', iat: now - 3, exp: now + 50,
    jti: randomUUID(), generation, sid: randomId(), cnf: { jkt: thumbprint }, purpose: 'navigation-delegation',
  }, issuer.privateKey, { algorithm: 'RS256', keyid: issuerConfig.keyId });
  assert.equal((await policy.issuePermit(otherSessionToken, policyRequest())).decision, 'ALLOW');
  await executorDb.query('BEGIN');
  await assert.rejects(policy.consumePermit(executorDb, otherSessionToken, permitRequest, permit.permitId, permit.fence),
    { reason: 'consumption unavailable' });
  await executorDb.query('ROLLBACK');
  const restartedPolicy = createPostgresPolicyFence({
    databaseUrl: `postgresql://navigation_lab:${password}@127.0.0.1:${port}/postgres`,
    personnel: serviceConfig.personnel,
  });
  assert.deepEqual(await restartedPolicy.issuePermit(token, permitRequest), permit);
  await assert.rejects(executorDb.query('UPDATE public.navigation_policy_principals SET blocked = false'),
    { code: '42501' });
  await assert.rejects(executorDb.query("UPDATE public.navigation_policy_permits SET state = 'revoked'"),
    { code: '42501' });
  await assert.rejects(policy.consumePermit(executorDb, token, permitRequest, permit.permitId, permit.fence),
    { reason: 'consumption unavailable' });
  await executorDb.query('BEGIN');
  await assert.rejects(policy.consumePermit(executorDb, token, permitRequest, permit.permitId, permit.fence),
    { reason: 'consumption unavailable' });
  await executorDb.query('ROLLBACK');
  assert.equal((await client.query('SELECT state FROM public.navigation_policy_permits WHERE id = $1', [permit.permitId])).rows[0].state, 'issued');
  await executorDb.query('BEGIN');
  await assert.rejects(executorDb.query(`
    SELECT public.navigation_policy_consume($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint,
      pg_current_xact_id(), $10::bigint)
  `, [permit.permitId, generation, 'synthetic-user', sessionId, permitRequest.requestId,
    permitRequest.operation, permitRequest.target, permitRequest.fingerprint, permit.fence, now + 50]), { code: '55000' });
  await executorDb.query('ROLLBACK');
  await assert.rejects(client.query("UPDATE public.navigation_policy_permits SET state = 'consumed' WHERE id = $1",
    [permit.permitId]), { code: '55000' });
  await assert.rejects(client.query(`
    INSERT INTO public.navigation_policy_permits
      (id, generation, principal, session_id, request_id, operation, target, fingerprint, fence, expires_at, state)
    SELECT $1, generation, principal, session_id, $2, operation, target, fingerprint, fence, expires_at, 'consumed'
    FROM public.navigation_policy_permits WHERE id = $3
  `, [randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), permit.permitId]),
  /Policy permits must start issued/);
  const revokedRequest = policyRequest();
  const revokedPermit = await policy.issuePermit(token, revokedRequest);
  assert.deepEqual(await policy.revokePermit(token, revokedPermit.permitId), { decision: 'REVOKED' });
  assert.deepEqual(await policy.revokePermit(token, revokedPermit.permitId), { decision: 'REVOKED' });
  await assert.rejects(client.query("UPDATE public.navigation_policy_permits SET state = 'issued' WHERE id = $1",
    [revokedPermit.permitId]), /Invalid policy permit transition/);
  await client.query('BEGIN');
  await assert.rejects(policy.consumePermit(client, token, revokedRequest, revokedPermit.permitId, revokedPermit.fence), { reason: 'consumption unavailable' });
  await client.query('ROLLBACK');
  const expiredRequest = policyRequest();
  const expiredPermit = { permitId: randomBytes(32).toString('hex'), fence: permit.fence };
  await client.query(`
    INSERT INTO public.navigation_policy_permits
      (id, generation, principal, session_id, request_id, operation, target, fingerprint, fence, expires_at, state)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint, clock_timestamp() - interval '1 second', 'issued')
  `, [expiredPermit.permitId, generation, 'synthetic-user', sessionId, expiredRequest.requestId,
    expiredRequest.operation, expiredRequest.target, expiredRequest.fingerprint, expiredPermit.fence]);
  await client.query('BEGIN');
  await assert.rejects(policy.consumePermit(client, token, expiredRequest, expiredPermit.permitId, expiredPermit.fence), { reason: 'consumption unavailable' });
  await client.query('ROLLBACK');
  const staleRequest = policyRequest();
  const stalePermit = await policy.issuePermit(token, staleRequest);
  await client.query('UPDATE public.navigation_policy_principals SET blocked = true WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  assert.deepEqual(await policy.issuePermit(token, policyRequest()), { decision: 'DENY' });
  await client.query('UPDATE public.navigation_policy_principals SET blocked = false WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  await client.query('BEGIN');
  await assert.rejects(policy.consumePermit(client, token, staleRequest, stalePermit.permitId, stalePermit.fence), { reason: 'consumption unavailable' });
  await client.query('ROLLBACK');
  const unauthorized = { ...policyRequest(), target: 'https://other.example.test/' };
  assert.deepEqual(await policy.issuePermit(token, unauthorized), { decision: 'DENY' });
  const changedRuleRequest = policyRequest();
  const changedRulePermit = await policy.issuePermit(token, changedRuleRequest);
  await client.query('UPDATE public.navigation_policy_rules SET allowed = false WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  await executorDb.query('BEGIN');
  await assert.rejects(policy.consumePermit(executorDb, token, changedRuleRequest, changedRulePermit.permitId,
    changedRulePermit.fence), { reason: 'consumption unavailable' });
  await executorDb.query('ROLLBACK');
  assert.deepEqual(await policy.issuePermit(token, policyRequest()), { decision: 'DENY' });
  await client.query('UPDATE public.navigation_policy_rules SET allowed = true WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  status = 'blocked';
  await assert.rejects(policy.issuePermit(token, policyRequest()), { reason: 'denied' });
  status = 'active';
  const worker = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_proof_executor', password,
    ssl: false, connectionTimeoutMillis: 5000,
  });
  await worker.connect();
  t.after(() => worker.end());
  const duplicateRequest = policyRequest();
  const duplicatePermit = await policy.issuePermit(token, duplicateRequest);
  await Promise.all([executorDb.query('BEGIN'), worker.query('BEGIN')]);
  const directConsume = (connection) => connection.query(`
    SELECT public.navigation_policy_consume($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint,
      pg_current_xact_id(), $10::bigint)
  `, [duplicatePermit.permitId, generation, 'synthetic-user', sessionId, duplicateRequest.requestId,
    duplicateRequest.operation, duplicateRequest.target, duplicateRequest.fingerprint, duplicatePermit.fence, now + 50]);
  const duplicateResults = await Promise.allSettled([
    directConsume(executorDb), directConsume(worker),
  ]);
  assert.ok(duplicateResults.every((result) => result.status === 'rejected' && result.reason.code === '55000'));
  await Promise.all([executorDb.query('ROLLBACK'), worker.query('ROLLBACK')]);
  assert.equal((await client.query('SELECT state FROM public.navigation_policy_permits WHERE id = $1',
    [duplicatePermit.permitId])).rows[0].state, 'issued');
  const waitForBlock = async (waiting, blocking) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = await untrustedDb.query('SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked',
        [blocking.processID, waiting.processID]);
      if (state.rows[0].blocked) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('Expected a policy transaction to block.');
  };
  await client.query('BEGIN');
  await client.query('UPDATE public.navigation_policy_principals SET blocked = true WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  await Promise.all([executorDb.query('BEGIN'), worker.query('BEGIN')]);
  const blockedAttempts = Promise.all([directConsume(executorDb), directConsume(worker)]);
  await Promise.all([waitForBlock(executorDb, client), waitForBlock(worker, client)]);
  await client.query('COMMIT');
  assert.ok((await blockedAttempts).every((result) => result.rows[0].navigation_policy_consume === false));
  await Promise.all([executorDb.query('ROLLBACK'), worker.query('ROLLBACK')]);
  await client.query('UPDATE public.navigation_policy_principals SET blocked = false WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  const concurrentRequest = policyRequest();
  const concurrentPermit = await policy.issuePermit(token, concurrentRequest);
  await worker.query('BEGIN');
  assert.equal((await worker.query('SELECT * FROM public.navigation_policy_lock($1, $2, $3, $4, $5)',
    [generation, 'synthetic-user', sessionId, concurrentRequest.operation, concurrentRequest.target])).rowCount, 1);
  const blockAfterCommit = client.query(
    'UPDATE public.navigation_policy_principals SET blocked = true WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user'],
  );
  await waitForBlock(client, worker);
  await worker.query('COMMIT');
  await blockAfterCommit;
  assert.equal((await client.query('SELECT state FROM public.navigation_policy_permits WHERE id = $1',
    [concurrentPermit.permitId])).rows[0].state, 'issued');
  await client.query('UPDATE public.navigation_policy_principals SET blocked = false WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  const revocationWinsRequest = policyRequest();
  const revocationWinsPermit = await policy.issuePermit(token, revocationWinsRequest);
  await client.query('BEGIN');
  await client.query('UPDATE public.navigation_policy_principals SET blocked = true WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  await worker.query('BEGIN');
  const waitingLock = worker.query('SELECT * FROM public.navigation_policy_lock($1, $2, $3, $4, $5)',
    [generation, 'synthetic-user', sessionId, revocationWinsRequest.operation, revocationWinsRequest.target]);
  await waitForBlock(worker, client);
  await client.query('COMMIT');
  assert.equal((await waitingLock).rowCount, 0);
  await assert.rejects(policy.consumePermit(worker, token, revocationWinsRequest, revocationWinsPermit.permitId,
    revocationWinsPermit.fence), { reason: 'consumption unavailable' });
  await worker.query('ROLLBACK');
  const pendingRequest = policyRequest();
  const waitingIssuance = policy.issuePermit(token, pendingRequest);
  assert.deepEqual(await waitingIssuance, { decision: 'DENY' });
  await client.query('UPDATE public.navigation_policy_principals SET blocked = false WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  await client.query('BEGIN');
  await client.query('UPDATE public.navigation_policy_principals SET blocked = true WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  const issuanceAfterBlock = policy.issuePermit(token, policyRequest());
  const issuanceDeadline = Date.now() + 5000;
  let issuanceBlocked = false;
  while (Date.now() < issuanceDeadline && !issuanceBlocked) {
    issuanceBlocked = (await worker.query(
      'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))) AS blocked',
      [client.processID],
    )).rows[0].blocked;
    if (!issuanceBlocked) await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(issuanceBlocked, true);
  await client.query('COMMIT');
  assert.deepEqual(await issuanceAfterBlock, { decision: 'DENY' });
  await client.query('UPDATE public.navigation_policy_principals SET blocked = false WHERE generation = $1 AND principal = $2',
    [generation, 'synthetic-user']);
  const permitRaceRequest = policyRequest();
  const permitRace = await policy.issuePermit(token, permitRaceRequest);
  await client.query('BEGIN');
  await client.query('SELECT id FROM public.navigation_policy_permits WHERE id = $1 FOR UPDATE', [permitRace.permitId]);
  const competingRevoke = policy.revokePermit(token, permitRace.permitId);
  let revokeBlocked = false;
  const revokeDeadline = Date.now() + 5000;
  while (Date.now() < revokeDeadline && !revokeBlocked) {
    revokeBlocked = (await worker.query(
      'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))) AS blocked',
      [client.processID],
    )).rows[0].blocked;
    if (!revokeBlocked) await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(revokeBlocked, true);
  await client.query('COMMIT');
  assert.deepEqual(await competingRevoke, { decision: 'REVOKED' });
  const crashRequest = policyRequest();
  const crashPermit = await policy.issuePermit(token, crashRequest);
  const crashing = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_proof_executor', password,
    ssl: false, connectionTimeoutMillis: 5000,
  });
  crashing.on('error', () => {});
  await crashing.connect();
  await crashing.query('BEGIN');
  assert.equal((await crashing.query('SELECT * FROM public.navigation_policy_lock($1, $2, $3, $4, $5)',
    [generation, 'synthetic-user', sessionId, crashRequest.operation, crashRequest.target])).rowCount, 1);
  assert.equal((await client.query('SELECT pg_terminate_backend($1, 5000) AS terminated',
    [crashing.processID])).rows[0].terminated, true);
  await crashing.end();
  assert.equal((await client.query('SELECT state FROM public.navigation_policy_permits WHERE id = $1',
    [crashPermit.permitId])).rows[0].state, 'issued');
  await worker.query('BEGIN');
  await assert.rejects(policy.consumePermit(worker, token, crashRequest, crashPermit.permitId, crashPermit.fence),
    { reason: 'consumption unavailable' });
  await worker.query('ROLLBACK');
  await client.query('UPDATE public.navigation_policy_sessions SET revoked = true WHERE generation = $1 AND principal = $2 AND session_id = $3',
    [generation, 'synthetic-user', sessionId]);
  assert.deepEqual(await policy.issuePermit(token, policyRequest()), { decision: 'DENY' });
  await worker.query('BEGIN');
  await assert.rejects(policy.consumePermit(worker, token, crashRequest, crashPermit.permitId, crashPermit.fence),
    { reason: 'consumption unavailable' });
  await worker.query('ROLLBACK');
  await assert.rejects(client.query(
    'UPDATE public.navigation_policy_sessions SET revoked = false WHERE generation = $1 AND principal = $2 AND session_id = $3',
    [generation, 'synthetic-user', sessionId]), /Invalid policy session transition/);
  const audit = await client.query('SELECT DISTINCT decision FROM public.navigation_policy_audit');
  assert.deepEqual(new Set(audit.rows.map((row) => row.decision)), new Set(['allow', 'deny', 'revoked']));
  const proofService = {
    endpoint: `https://127.0.0.1:${service.address().port}/`,
    ca: file('ca.crt'), cert: file('executor.crt'), key: file('executor.key'),
    serverFingerprint: fingerprint('service.crt'),
  };
  const executor = createNavigationExecutor({
    databaseUrl: `postgresql://navigation_lab:${password}@127.0.0.1:${port}/postgres`,
    proofService,
  });
  const proofClient = createNavigationProofClient(proofService);
  const send = (body, certificate = 'executor', endpoint = 'reserve') => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = https.request({
      host: '127.0.0.1', port: service.address().port, method: 'POST', path: `/v1/proofs/${endpoint}`,
      ca: file('ca.crt'), cert: file(`${certificate}.crt`), key: file(`${certificate}.key`),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    request.once('error', reject);
    request.end(payload);
  });
  const makeProof = async (nonce = randomId()) => {
    const challengeBinding = {
      generation, purpose: 'executor', audience: issuerConfig.audience, principal: 'synthetic-user',
      sessionId, thumbprint, operation: 'next', operationVersion: 1, fingerprint: 'c'.repeat(64),
      tokenHash: createHash('sha256').update(token).digest('hex'), target, channelHash: 'd'.repeat(64),
    };
    const issued = await executor.issueProofChallenge({ token, binding: challengeBinding });
    const binding = {
      ...challengeBinding, challenge: issued.challenge, nonce, timestamp: Math.floor(Date.now() / 1000) - 3,
    };
    return {
      token, binding, publicKey: browser.publicKey.export({ type: 'spki', format: 'pem' }),
      signature: sign('sha256', operationProofMessage(binding), {
        key: browser.privateKey, dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    };
  };
  const protectedExecutor = createNavigationExecutor({
    databaseUrl: `postgresql://navigation_proof_executor:${password}@127.0.0.1:${port}/postgres`,
    proofService,
  });
  const diagnosticProof = await makeProof();
  assert.deepEqual(await protectedExecutor.execute({ operation: 'proofStatus', proof: diagnosticProof }), {
    outcome: 'DISABLED',
  });
  const diagnosticRecord = (await client.query(
    'SELECT reserved_at, executor_xid, execution_verified_at FROM public.navigation_proof_challenges WHERE challenge = $1',
    [diagnosticProof.binding.challenge],
  )).rows[0];
  assert.ok(diagnosticRecord.reserved_at);
  assert.ok(diagnosticRecord.executor_xid);
  assert.equal(diagnosticRecord.execution_verified_at, null);
  await assert.rejects(protectedExecutor.execute({ operation: 'proofStatus', proof: diagnosticProof }), { reason: 'denied' });
  await assert.rejects(
    protectedExecutor.execute({ operation: 'proofStatus', proof: diagnosticProof, executorXid: '123' }),
    /Invalid navigation executor command/,
  );
  const blockedDiagnostic = await makeProof();
  status = 'blocked';
  await assert.rejects(protectedExecutor.execute({ operation: 'proofStatus', proof: blockedDiagnostic }), {
    reason: 'denied',
  });
  status = 'active';
  sessionStatus = 'revoked';
  await assert.rejects(protectedExecutor.execute({ operation: 'proofStatus', proof: blockedDiagnostic }), {
    reason: 'denied',
  });
  sessionStatus = 'active';
  const revokedDuringBinding = await makeProof();
  revokeAfterLookup = true;
  await assert.rejects(protectedExecutor.execute({ operation: 'proofStatus', proof: revokedDuringBinding }), {
    reason: 'denied',
  });
  sessionStatus = 'active';
  const revokedRecord = (await client.query(
    'SELECT reserved_at, executor_xid FROM public.navigation_proof_challenges WHERE challenge = $1',
    [revokedDuringBinding.binding.challenge],
  )).rows[0];
  assert.ok(revokedRecord.reserved_at);
  assert.equal(revokedRecord.executor_xid, null);
  const unavailableProof = await makeProof();
  await new Promise((resolve) => service.close(resolve));
  await assert.rejects(protectedExecutor.execute({ operation: 'proofStatus', proof: unavailableProof }), {
    reason: 'unavailable',
  });
  service = await startProofService({ ...serviceConfig, port: Number(new URL(proofService.endpoint).port) });
  assert.deepEqual(await protectedExecutor.execute({ operation: 'proofStatus', proof: unavailableProof }), {
    outcome: 'DISABLED',
  });
  const proof = await makeProof();
  await executor.reserveProof(proof);
  await assert.rejects(executor.reserveProof(proof), { reason: 'denied' });
  assert.deepEqual(await executor.execute({ operation: 'status' }), { outcome: 'DISABLED' });
  const live = await makeProof();
  await executor.reserveProof(live);
  await executorDb.query('BEGIN');
  const { xid } = (await executorDb.query('SELECT pg_current_xact_id()::text AS xid')).rows[0];
  const bindingRequest = { ...live, executorPid: executorDb.processID, executorXid: xid };
  await assert.rejects(createNavigationProofClient({
    ...proofService, cert: file('other.crt'), key: file('other.key'),
  }).bind(bindingRequest), { reason: 'denied' });
  await assert.rejects(proofClient.bind({ ...bindingRequest, executorXid: String(BigInt(xid) + 1n) }), { reason: 'denied' });
  await assert.rejects(proofClient.bind({
    ...bindingRequest, executorXid: String(BigInt(xid) + 4294967296n),
  }), { reason: 'denied' });
  await assert.rejects(proofClient.bind({ ...bindingRequest, executorPid: client.processID }), { reason: 'denied' });
  await assert.rejects(proofClient.bind({ ...bindingRequest, signature: proof.signature }), { reason: 'denied' });
  await client.query('GRANT UPDATE (executor_xid) ON public.navigation_proof_challenges TO navigation_proof_executor');
  await assert.rejects(proofClient.bind(bindingRequest), { reason: 'denied' });
  await client.query('REVOKE UPDATE (executor_xid) ON public.navigation_proof_challenges FROM navigation_proof_executor');
  await assert.rejects(
    bindReservedOperationProof(executorDb, live.binding, live.signature, browser.publicKey, xid),
    { code: '42501' },
  );
  await executorDb.query('ROLLBACK');
  await executorDb.query('BEGIN');
  const liveXid = (await executorDb.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
  const liveRequest = { ...bindingRequest, executorXid: liveXid };
  await new Promise((resolve) => service.close(resolve));
  service = await startProofService({ ...serviceConfig, port: Number(new URL(proofService.endpoint).port) });
  const bindRace = await Promise.allSettled(Array.from({ length: 5 }, () => proofClient.bind(liveRequest)));
  assert.equal(bindRace.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(bindRace.filter((result) => result.status === 'rejected' && result.reason.reason === 'denied').length, 4);
  await requireCommittedOperationProof(executorDb, live.binding, live.signature, browser.publicKey);
  await executorDb.query('ROLLBACK');
  await executorDb.query('BEGIN');
  await assert.rejects(
    requireCommittedOperationProof(executorDb, live.binding, live.signature, browser.publicKey),
    /Proof challenge is unavailable/,
  );
  await executorDb.query('ROLLBACK');
  const committed = await makeProof();
  await executor.reserveProof(committed);
  await executorDb.query('BEGIN');
  const commitXid = (await executorDb.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
  await proofClient.bind({ ...committed, executorPid: executorDb.processID, executorXid: commitXid });
  await requireCommittedOperationProof(executorDb, committed.binding, committed.signature, browser.publicKey);
  await executorDb.query('COMMIT');
  assert.ok((await client.query(
    'SELECT execution_verified_at FROM public.navigation_proof_challenges WHERE challenge = $1',
    [committed.binding.challenge],
  )).rows[0].execution_verified_at);
  await executorDb.query('BEGIN');
  await assert.rejects(
    requireCommittedOperationProof(executorDb, committed.binding, committed.signature, browser.publicKey),
    /Proof challenge is unavailable/,
  );
  await executorDb.query('ROLLBACK');
  const terminated = await makeProof();
  await executor.reserveProof(terminated);
  await executorDb.query('BEGIN');
  const terminatedXid = (await executorDb.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
  await executorDb.query('ROLLBACK');
  await assert.rejects(proofClient.bind({
    ...terminated, executorPid: executorDb.processID, executorXid: terminatedXid,
  }), { reason: 'denied' });
  const killedProof = await makeProof();
  await executor.reserveProof(killedProof);
  const killed = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_proof_executor', password,
    ssl: false, connectionTimeoutMillis: 5000,
  });
  killed.on('error', () => {});
  await killed.connect();
  await killed.query('BEGIN');
  const killedXid = (await killed.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
  assert.equal((await client.query('SELECT pg_terminate_backend($1, 5000) AS terminated', [killed.processID])).rows[0].terminated, true);
  await assert.rejects(proofClient.bind({
    ...killedProof, executorPid: killed.processID, executorXid: killedXid,
  }), { reason: 'denied' });
  await killed.end();
  const reusedNonce = await makeProof(proof.binding.nonce);
  assert.equal((await send(reusedNonce)).status, 403);
  assert.equal((await client.query(
    'SELECT reserved_at FROM public.navigation_proof_challenges WHERE challenge = $1', [reusedNonce.binding.challenge],
  )).rows[0].reserved_at, null);
  const competing = await makeProof();
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => executor.reserveProof(competing)));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected' && result.reason.reason === 'denied').length, 4);
  const sharedNonce = randomId();
  const distinct = await Promise.all(Array.from({ length: 5 }, () => makeProof(sharedNonce)));
  const nonceRace = await Promise.all(distinct.map((entry) => send(entry)));
  assert.equal(nonceRace.filter((result) => result.status === 200).length, 1);
  assert.equal(nonceRace.filter((result) => result.status === 403).length, 4);
  const expired = await makeProof();
  expired.binding.timestamp = Math.floor(Date.now() / 1000) - 31;
  assert.equal((await send(expired)).status, 403);
  const forged = await makeProof();
  const signature = Buffer.from(forged.signature, 'base64url');
  signature[0] ^= 1;
  forged.signature = signature.toString('base64url');
  assert.equal((await send(forged)).status, 403);
  const blocked = await makeProof();
  status = 'blocked';
  await assert.rejects(executor.reserveProof(blocked), { reason: 'denied' });
  status = 'active';
  sessionStatus = 'revoked';
  await assert.rejects(executor.reserveProof(blocked), { reason: 'denied' });
  sessionStatus = 'active';
  const wrongServer = createNavigationExecutor({
    databaseUrl: `postgresql://navigation_lab:${password}@127.0.0.1:${port}/postgres`,
    proofService: { ...proofService, serverFingerprint: fingerprint('provider.crt') },
  });
  await assert.rejects(wrongServer.reserveProof(blocked), { reason: 'server identity mismatch' });
  const wrongClient = createNavigationExecutor({
    databaseUrl: `postgresql://navigation_lab:${password}@127.0.0.1:${port}/postgres`,
    proofService: { ...proofService, cert: file('other.crt'), key: file('other.key') },
  });
  await assert.rejects(wrongClient.reserveProof(blocked), { reason: 'denied' });
  assert.equal((await send(blocked, 'other')).status, 403);
  const altered = { ...blocked, binding: { ...blocked.binding, principal: 'different-user' } };
  assert.equal((await send(altered)).status, 403);
  assert.equal((await client.query(
    'SELECT reserved_at FROM public.navigation_proof_challenges WHERE challenge = $1', [blocked.binding.challenge],
  )).rows[0].reserved_at, null);
  await new Promise((resolve) => service.close(resolve));
  service = await startProofService({ ...serviceConfig, port: Number(new URL(proofService.endpoint).port) });
  await assert.rejects(executor.reserveProof(proof), { reason: 'denied' });
});
