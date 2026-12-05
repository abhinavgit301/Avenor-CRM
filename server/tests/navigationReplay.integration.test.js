import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { operationChallengeFingerprint, operationProofMessage } from '../experimental/navigation-identity/operationProof.js';
import {
  bindReservedOperationProof,
  issueOperationProofChallenge,
  ProofReservationError,
  requireCommittedOperationProof,
  reserveOperationProof,
} from '../experimental/navigation-identity/proofReservation.js';
import { claimOperationRecord, completeOperationRecord } from '../experimental/navigation-executor/operationRecords.js';
import { buildMasterCallListNeighborsSql, buildMasterCallListPageSql } from '../src/utils/masterCallListSql.js';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const dataDirectory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const password = process.env.NAVIGATION_REPLAY_LAB_PASSWORD;
const enabled = Boolean(port && cluster && dataDirectory && password);
const randomId = () => randomBytes(32).toString('base64url');

async function waitForBlock(observer, waiter, blocker) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await observer.query('SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked', [
      blocker.processID, waiter.processID,
    ]);
    if (result.rows[0].blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected the competing transaction to block.');
}

test('real PostgreSQL serializes replay and selects master-list neighbors', { skip: !enabled, timeout: 60000 }, async () => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  assert.match(port, /^\d{1,5}$/);
  const pool = new pg.Pool({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_lab', password,
    max: 24, ssl: false, connectionTimeoutMillis: 5000,
    application_name: 'navigation-replay-lab',
  });
  let observer;
  let owner;
  let competitor;
  try {
    observer = await pool.connect();
    const identity = await observer.query(`
      SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
             current_setting('data_directory') AS directory, pg_is_in_recovery() AS standby,
             host(inet_server_addr()) AS address
    `);
    assert.equal(identity.rows[0].database, 'postgres');
    assert.equal(identity.rows[0].cluster, cluster);
    assert.equal(path.resolve(identity.rows[0].directory), path.resolve(dataDirectory));
    assert.equal(identity.rows[0].standby, false);
    assert.equal(identity.rows[0].address, '127.0.0.1');
    const existing = await observer.query(`
      SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    `);
    assert.equal(existing.rows[0].count, 0);
    await observer.query(`
      CREATE TABLE public.navigation_proof_challenges (
        challenge text PRIMARY KEY, binding_hash text NOT NULL, purpose text NOT NULL, principal text NOT NULL,
        expires_at timestamptz NOT NULL,
        reserved_at timestamptz, request_hash text, reserved_xid xid8,
        executor_xid xid8, binding_xid xid8, execution_verified_at timestamptz
      );
      CREATE TABLE public.navigation_operation_records (
        generation text NOT NULL, operation_id text NOT NULL, principal text NOT NULL,
        session_id text NOT NULL, operation text NOT NULL, operation_version integer NOT NULL,
        fingerprint text NOT NULL, expires_at bigint NOT NULL, result bytea, claim_xid xid8 NOT NULL,
        PRIMARY KEY (generation, operation_id)
      );
      CREATE TABLE public.test_effects (id text PRIMARY KEY);
      CREATE TABLE public.test_policy (principal text PRIMARY KEY, active boolean NOT NULL);
      INSERT INTO public.test_policy VALUES ('user-1', true);
    `);

    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const thumbprint = createHash('sha256')
      .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
      .digest('base64url');
    const proof = {
      generation: 'a'.repeat(64), purpose: 'executor', audience: 'navigation-executor',
      principal: 'user-1', sessionId: randomId(), thumbprint,
      operation: 'createContext', operationVersion: 1, fingerprint: 'b'.repeat(64),
      tokenHash: 'c'.repeat(64), target: 'https://executor.example.test/navigation/prove',
      channelHash: 'd'.repeat(64), challenge: randomId(), nonce: randomId(), timestamp: 1800000000,
    };
    const signature = sign('sha256', operationProofMessage(proof), {
      key: keys.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    const { nonce, timestamp, ...challengeBinding } = proof;
    await observer.query(
      `INSERT INTO public.navigation_proof_challenges (challenge, binding_hash, purpose, principal, expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 minute')`,
      [proof.challenge, operationChallengeFingerprint(challengeBinding), proof.purpose, proof.principal],
    );
    const attempts = await Promise.all(Array.from({ length: 100 }, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        try {
          await reserveOperationProof(client, proof, signature, keys.publicKey);
          await client.query('COMMIT');
          return 'committed';
        } catch (error) {
          await client.query('ROLLBACK');
          if (error instanceof ProofReservationError) return 'rejected';
          throw error;
        }
      } finally {
        client.release();
      }
    }));
    assert.equal(attempts.filter((item) => item === 'committed').length, 1);
    assert.equal(attempts.filter((item) => item === 'rejected').length, 99);
    await observer.query('BEGIN');
    const executorXid = (await observer.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
    await assert.rejects(requireCommittedOperationProof(observer, proof, signature, keys.publicKey), ProofReservationError);
    const bindingAttempts = await Promise.all(Array.from({ length: 20 }, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        try {
          await bindReservedOperationProof(client, proof, signature, keys.publicKey, executorXid);
          await client.query('COMMIT');
          return 'committed';
        } catch (error) {
          await client.query('ROLLBACK');
          if (error instanceof ProofReservationError) return 'rejected';
          throw error;
        }
      } finally {
        client.release();
      }
    }));
    assert.equal(bindingAttempts.filter((item) => item === 'committed').length, 1);
    assert.equal(bindingAttempts.filter((item) => item === 'rejected').length, 19);
    const binder = await pool.connect();
    try {
      await binder.query('BEGIN');
      await assert.rejects(bindReservedOperationProof(binder, proof, signature, keys.publicKey, executorXid), ProofReservationError);
      await assert.rejects(requireCommittedOperationProof(binder, proof, signature, keys.publicKey), ProofReservationError);
      await binder.query('ROLLBACK');
    } finally {
      binder.release();
    }
    const altered = { ...proof, nonce: randomId() };
    const alteredSignature = sign('sha256', operationProofMessage(altered), {
      key: keys.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    await assert.rejects(
      requireCommittedOperationProof(observer, altered, alteredSignature, keys.publicKey),
      ProofReservationError,
    );
    await requireCommittedOperationProof(observer, proof, signature, keys.publicKey);
    await assert.rejects(requireCommittedOperationProof(observer, proof, signature, keys.publicKey), ProofReservationError);
    await observer.query('ROLLBACK');
    await observer.query('BEGIN');
    await assert.rejects(requireCommittedOperationProof(observer, proof, signature, keys.publicKey), ProofReservationError);
    await assert.rejects(
      bindReservedOperationProof(observer, proof, signature, keys.publicKey,
        (await observer.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid),
      ProofReservationError,
    );
    await observer.query('ROLLBACK');

    const committedProof = { ...proof, challenge: randomId(), nonce: randomId() };
    const { nonce: committedNonce, timestamp: committedTimestamp, ...committedChallenge } = committedProof;
    const committedSignature = sign('sha256', operationProofMessage(committedProof), {
      key: keys.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    await observer.query(
      `INSERT INTO public.navigation_proof_challenges (challenge, binding_hash, purpose, principal, expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 minute')`,
      [committedProof.challenge, operationChallengeFingerprint(committedChallenge), committedProof.purpose, committedProof.principal],
    );
    await reserveOperationProof(observer, committedProof, committedSignature, keys.publicKey);
    await observer.query('BEGIN');
    const committedXid = (await observer.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
    const secondBinder = await pool.connect();
    try {
      await secondBinder.query('BEGIN');
      await bindReservedOperationProof(secondBinder, committedProof, committedSignature, keys.publicKey, committedXid);
      await secondBinder.query('ROLLBACK');
      await assert.rejects(requireCommittedOperationProof(observer, committedProof, committedSignature, keys.publicKey),
        ProofReservationError);
      await secondBinder.query('BEGIN');
      await bindReservedOperationProof(secondBinder, committedProof, committedSignature, keys.publicKey, committedXid);
      await secondBinder.query('COMMIT');
    } finally {
      secondBinder.release();
    }
    await requireCommittedOperationProof(observer, committedProof, committedSignature, keys.publicKey);
    await observer.query('COMMIT');
    await observer.query('BEGIN');
    await assert.rejects(requireCommittedOperationProof(observer, committedProof, committedSignature, keys.publicKey),
      ProofReservationError);
    await observer.query('ROLLBACK');

    const uncommitted = { ...proof, challenge: randomId() };
    const { nonce: otherNonce, timestamp: otherTimestamp, ...uncommittedChallenge } = uncommitted;
    const uncommittedSignature = sign('sha256', operationProofMessage(uncommitted), {
      key: keys.privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    await observer.query('BEGIN');
    await observer.query(
      `INSERT INTO public.navigation_proof_challenges (challenge, binding_hash, purpose, principal, expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 minute')`,
      [uncommitted.challenge, operationChallengeFingerprint(uncommittedChallenge), uncommitted.purpose, uncommitted.principal],
    );
    await reserveOperationProof(observer, uncommitted, uncommittedSignature, keys.publicKey);
    await assert.rejects(
      requireCommittedOperationProof(observer, uncommitted, uncommittedSignature, keys.publicKey),
      ProofReservationError,
    );
    await observer.query('ROLLBACK');

    const { challenge: originalChallenge, nonce: originalNonce, timestamp: originalTimestamp, ...issueBinding } = proof;
    const limits = { maximumTotal: 20, maximumPerPrincipal: 3 };
    const authorityExpiry = Math.floor(Date.now() / 1000) + 60;
    const issueAttempts = await Promise.all(Array.from({ length: 30 }, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        try {
          await issueOperationProofChallenge(client, { ...issueBinding, principal: 'quota-user' }, authorityExpiry, limits);
          await client.query('COMMIT');
          return 'committed';
        } catch (error) {
          await client.query('ROLLBACK');
          if (error instanceof ProofReservationError) return 'rejected';
          throw error;
        }
      } finally {
        client.release();
      }
    }));
    assert.equal(issueAttempts.filter((item) => item === 'committed').length, 3);
    assert.equal(issueAttempts.filter((item) => item === 'rejected').length, 27);
    const totalAttempts = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        try {
          await issueOperationProofChallenge(
            client, { ...issueBinding, principal: `total-user-${index}` }, authorityExpiry,
            { maximumTotal: 7, maximumPerPrincipal: 1 },
          );
          await client.query('COMMIT');
          return 'committed';
        } catch (error) {
          await client.query('ROLLBACK');
          if (error instanceof ProofReservationError) return 'rejected';
          throw error;
        }
      } finally {
        client.release();
      }
    }));
    assert.equal(totalAttempts.filter((item) => item === 'committed').length, 2);
    assert.equal(totalAttempts.filter((item) => item === 'rejected').length, 8);
    await observer.query('BEGIN');
    await issueOperationProofChallenge(
      observer, { ...issueBinding, purpose: 'worker', principal: 'worker-user' }, authorityExpiry,
      { maximumTotal: 1, maximumPerPrincipal: 1 },
    );
    await observer.query('COMMIT');
    await observer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await assert.rejects(
      issueOperationProofChallenge(observer, { ...issueBinding, principal: 'isolation-user' }, authorityExpiry, limits),
      ProofReservationError,
    );
    await observer.query('ROLLBACK');
    await assert.rejects(
      issueOperationProofChallenge(observer, { ...issueBinding, principal: 'autocommit-user' }, authorityExpiry, limits),
      ProofReservationError,
    );
    assert.equal((await observer.query(
      "SELECT count(*)::int AS count FROM public.navigation_proof_challenges WHERE principal = 'autocommit-user'",
    )).rows[0].count, 0);

    const binding = {
      generation: proof.generation, principal: proof.principal, sessionId: proof.sessionId,
      operation: proof.operation, operationVersion: proof.operationVersion, fingerprint: proof.fingerprint,
    };
    const autocommitTicket = { operationId: randomBytes(32).toString('hex'), expiresAt: 2000000000 };
    await assert.rejects(claimOperationRecord(observer, binding, autocommitTicket), /outcome is unknown/);
    assert.equal((await observer.query(
      'SELECT count(*)::int AS count FROM public.navigation_operation_records WHERE operation_id = $1',
      [autocommitTicket.operationId],
    )).rows[0].count, 0);
    await observer.query('BEGIN');
    await claimOperationRecord(observer, binding, autocommitTicket);
    await observer.query('COMMIT');
    await observer.query('BEGIN');
    await assert.rejects(completeOperationRecord(observer, binding, autocommitTicket, Buffer.from('later transaction')),
      /cannot be completed/);
    await observer.query('ROLLBACK');
    await assert.rejects(completeOperationRecord(observer, binding, autocommitTicket, Buffer.from('not committed')),
      /cannot be completed/);
    assert.equal((await observer.query(
      'SELECT result FROM public.navigation_operation_records WHERE operation_id = $1',
      [autocommitTicket.operationId],
    )).rows[0].result, null);
    const prepareExecutorProof = async (client) => {
      const currentProof = { ...proof, challenge: randomId(), nonce: randomId() };
      const { nonce: proofNonce, timestamp: proofTimestamp, ...challengeFields } = currentProof;
      const currentSignature = sign('sha256', operationProofMessage(currentProof), {
        key: keys.privateKey, dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      await observer.query(
        `INSERT INTO public.navigation_proof_challenges (challenge, binding_hash, purpose, principal, expires_at)
         VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 minute')`,
        [currentProof.challenge, operationChallengeFingerprint(challengeFields),
          currentProof.purpose, currentProof.principal],
      );
      await reserveOperationProof(observer, currentProof, currentSignature, keys.publicKey);
      const xid = (await client.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
      await bindReservedOperationProof(observer, currentProof, currentSignature, keys.publicKey, xid);
      await requireCommittedOperationProof(client, currentProof, currentSignature, keys.publicKey);
      return { proof: currentProof, signature: currentSignature };
    };
    owner = await pool.connect();
    competitor = await pool.connect();
    for (const shouldCommit of [true, false]) {
      const effectId = shouldCommit ? 'committed' : 'rolled-back';
      const ticket = { operationId: randomBytes(32).toString('hex'), expiresAt: 2000000000 };
      await owner.query('BEGIN');
      const ownerProof = await prepareExecutorProof(owner);
      assert.deepEqual(await claimOperationRecord(owner, binding, ticket), { state: 'claimed' });
      await owner.query('INSERT INTO public.test_effects VALUES ($1)', [effectId]);
      await completeOperationRecord(owner, binding, ticket, Buffer.from('original'));
      await competitor.query('BEGIN');
      await competitor.query("SET LOCAL lock_timeout = '5s'");
      const competitorProof = await prepareExecutorProof(competitor);
      await assert.rejects(
        requireCommittedOperationProof(competitor, competitorProof.proof, competitorProof.signature, keys.publicKey),
        ProofReservationError,
      );
      const waiting = claimOperationRecord(competitor, binding, ticket);
      await waitForBlock(observer, competitor, owner);
      await owner.query(shouldCommit ? 'COMMIT' : 'ROLLBACK');
      const result = await waiting;
      if (shouldCommit) {
        assert.equal(result.state, 'replayed');
        assert.deepEqual(result.result, Buffer.from('original'));
      } else {
        assert.deepEqual(result, { state: 'claimed' });
        await competitor.query('INSERT INTO public.test_effects VALUES ($1)', [effectId]);
        await completeOperationRecord(competitor, binding, ticket, Buffer.from('retry'));
      }
      await competitor.query('COMMIT');
      assert.equal((await observer.query('SELECT count(*)::int AS count FROM public.test_effects WHERE id = $1', [effectId])).rows[0].count, 1);
      await owner.query('BEGIN');
      await assert.rejects(
        requireCommittedOperationProof(owner, ownerProof.proof, ownerProof.signature, keys.publicKey),
        ProofReservationError,
      );
      await owner.query('ROLLBACK');
    }

    const policyTicket = { operationId: randomBytes(32).toString('hex'), expiresAt: 2000000000 };
    await owner.query('BEGIN');
    await prepareExecutorProof(owner);
    const allowed = await owner.query(
      'SELECT principal FROM public.test_policy WHERE principal = $1 AND active FOR SHARE', [binding.principal],
    );
    assert.equal(allowed.rowCount, 1);
    await claimOperationRecord(owner, binding, policyTicket);
    await owner.query('INSERT INTO public.test_effects VALUES ($1)', ['before-revocation']);
    await completeOperationRecord(owner, binding, policyTicket, Buffer.from('protected result'));
    await competitor.query('BEGIN');
    await competitor.query("SET LOCAL lock_timeout = '5s'");
    const revoke = competitor.query('UPDATE public.test_policy SET active = false WHERE principal = $1', [binding.principal]);
    await waitForBlock(observer, competitor, owner);
    await owner.query('COMMIT');
    await revoke;
    await competitor.query('COMMIT');

    await owner.query('BEGIN');
    await prepareExecutorProof(owner);
    const revoked = await owner.query(
      'SELECT principal FROM public.test_policy WHERE principal = $1 AND active FOR SHARE', [binding.principal],
    );
    assert.equal(revoked.rowCount, 0);
    await owner.query('ROLLBACK');
    assert.equal((await observer.query(
      'SELECT count(*)::int AS count FROM public.test_effects WHERE id = $1', ['before-revocation'],
    )).rows[0].count, 1);
    await observer.query('UPDATE public.test_policy SET active = true WHERE principal = $1', [binding.principal]);
    await competitor.query('BEGIN');
    await competitor.query('UPDATE public.test_policy SET active = false WHERE principal = $1', [binding.principal]);
    await owner.query('BEGIN');
    await owner.query("SET LOCAL lock_timeout = '5s'");
    await prepareExecutorProof(owner);
    const waitingForPolicy = owner.query(
      'SELECT principal FROM public.test_policy WHERE principal = $1 AND active FOR SHARE', [binding.principal],
    );
    await waitForBlock(observer, owner, competitor);
    await competitor.query('COMMIT');
    assert.equal((await waitingForPolicy).rowCount, 0);
    await owner.query('ROLLBACK');

    await observer.query(`
      CREATE TABLE public.users (id text PRIMARY KEY, role text, status text, "ccmId" text, "gmId" text);
      CREATE TABLE public.vehicles (
        id text PRIMARY KEY, "ccmId" text, vin text, "registrationNumber" text, "physicalVehicleId" text
      );
      CREATE TABLE public.workshop_visits (
        id text PRIMARY KEY, "physicalVehicleId" text, "visitDate" timestamp, "createdAt" timestamp,
        "importedDetails" jsonb, "repairOrderNo" text
      );
      CREATE TABLE public.allocations (
        id text PRIMARY KEY, "ccmId" text, status text, "creId" text, "vehicleId" text, "serviceType" text
      );
      CREATE TABLE public.master_call_lists (
        id text PRIMARY KEY, "ccmId" text, vin text, "ownerUserId" text, "createdAt" timestamp,
        "customerName" text, "vehicleId" text, "mobileNumber" text, "registrationNumber" text
      );
      INSERT INTO public.users VALUES ('team-a', 'CCM', 'active', 'ccm-a', 'gm-1');
      INSERT INTO public.vehicles VALUES ('v-q', 'ccm-a', 'VIN-Q', NULL, NULL);
      INSERT INTO public.allocations VALUES ('q1', 'ccm-a', 'assigned', NULL, 'v-q', 'Paid');
      INSERT INTO public.master_call_lists
        (id, "ccmId", vin, "ownerUserId", "createdAt", "customerName", "vehicleId")
      VALUES
        ('m1', 'ccm-a', 'VIN-1', 'cre-1', '2026-01-03', 'One', NULL),
        ('m2', 'ccm-a', 'VIN-2', 'cre-2', '2026-01-03', 'Two', NULL),
        ('m3', 'ccm-a', 'VIN-3', 'cre-1', '2026-01-01', 'Three', NULL),
        ('m4', 'ccm-b', 'VIN-4', 'cre-3', '2026-01-04', 'Four', NULL);
    `);
    const options = { timeZone: 'Asia/Kolkata', idCollation: 'icu' };
    const ccm = { id: 'manager', role: 'CCM', ccmId: 'ccm-a' };
    const cre = { id: 'cre-1', role: 'CRE', ccmId: 'ccm-a' };
    const neighbors = async (user, anchorId, extra = {}) => {
      const sql = buildMasterCallListNeighborsSql({ user, anchorId, options, ...extra });
      const result = await observer.query(sql.text, sql.values);
      assert.equal(result.rows.length, 1);
      return result.rows[0];
    };
    const page = buildMasterCallListPageSql({ user: ccm, options, pagination: { limit: 50, offset: 0 } });
    assert.deepEqual((await observer.query(page.text, page.values)).rows.map((row) => row.id),
      ['m1', 'm2', 'm3', 'allocation:q1']);
    assert.deepEqual(await neighbors(ccm, 'm2'), {
      forbidden: false, anchor_count: 1, previous_id: 'm1', previous_is_queue: false,
      next_id: 'm3', next_is_queue: false,
    });
    assert.deepEqual(await neighbors(ccm, 'm3'), {
      forbidden: false, anchor_count: 1, previous_id: 'm2', previous_is_queue: false,
      next_id: 'allocation:q1', next_is_queue: true,
    });
    assert.deepEqual(await neighbors(ccm, 'm1'), {
      forbidden: false, anchor_count: 1, previous_id: null, previous_is_queue: null,
      next_id: 'm2', next_is_queue: false,
    });
    assert.deepEqual(await neighbors(ccm, 'allocation:q1'), {
      forbidden: false, anchor_count: 1, previous_id: 'm3', previous_is_queue: false,
      next_id: null, next_is_queue: null,
    });
    assert.equal((await neighbors(cre, 'm1')).next_id, 'm3');
    assert.equal((await neighbors(cre, 'm2')).anchor_count, 0);
    assert.equal((await neighbors(ccm, 'm4')).anchor_count, 0);
    assert.equal((await neighbors({ id: 'gm-1', role: 'GM' }, 'm4', { requestedCcmId: 'ccm-b' })).forbidden, true);
    assert.deepEqual(await neighbors(ccm, 'm2', { filters: { search: 'TWO' } }), {
      forbidden: false, anchor_count: 1, previous_id: null, previous_is_queue: null,
      next_id: null, next_is_queue: null,
    });
    assert.equal((await neighbors(ccm, 'm1', { filters: { creId: 'cre-1' } })).next_id, 'm3');
    const hostileAnchor = "m1' OR true --";
    const hostileQuery = buildMasterCallListNeighborsSql({ user: ccm, anchorId: hostileAnchor, options });
    assert.ok(hostileQuery.values.includes(hostileAnchor));
    assert.equal(hostileQuery.text.includes(hostileAnchor), false);
    assert.equal((await observer.query(hostileQuery.text, hostileQuery.values)).rows[0].anchor_count, 0);
    assert.throws(() => buildMasterCallListNeighborsSql({ user: ccm, anchorId: 'm1', filters: { dueCategory: '6m' } }),
      /Unsupported master list navigation request/);
    assert.throws(() => buildMasterCallListNeighborsSql({ user: ccm, anchorId: 'm1', options: { fixture: {} } }),
      /Unsupported master list navigation request/);
    await observer.query(`UPDATE public.master_call_lists SET "ownerUserId" = 'cre-2' WHERE id = 'm3'`);
    assert.equal((await neighbors(cre, 'm1')).next_id, null);
    assert.equal((await neighbors(cre, 'm3')).anchor_count, 0);
    await observer.query(`DELETE FROM public.master_call_lists WHERE id = 'm2'`);
    assert.equal((await neighbors(ccm, 'm1')).next_id, 'm3');
    assert.equal((await neighbors(ccm, 'm2')).anchor_count, 0);
    await observer.query(`UPDATE public.master_call_lists SET "ccmId" = 'ccm-b' WHERE id = 'm3'`);
    assert.equal((await neighbors(ccm, 'm3')).anchor_count, 0);
    assert.equal((await neighbors(ccm, 'm1')).next_id, 'allocation:q1');
    await observer.query(`
      INSERT INTO public.master_call_lists
        (id, "ccmId", vin, "ownerUserId", "createdAt", "customerName")
      VALUES ('allocation:q1', 'ccm-a', 'VIN-DUPLICATE', NULL, '2026-01-05', 'Duplicate')
    `);
    assert.deepEqual(await neighbors(ccm, 'allocation:q1'), {
      forbidden: false, anchor_count: 2, previous_id: null, previous_is_queue: null,
      next_id: null, next_is_queue: null,
    });
  } finally {
    owner?.release(true);
    competitor?.release(true);
    observer?.release(true);
    await pool.end();
  }
});
