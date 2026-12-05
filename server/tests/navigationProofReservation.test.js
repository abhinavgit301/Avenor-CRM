import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import test from 'node:test';
import { operationChallengeFingerprint, operationProofMessage } from '../experimental/navigation-identity/operationProof.js';
import {
  bindReservedOperationProof,
  issueOperationProofChallenge,
  ProofReservationError,
  requireCommittedOperationProof,
  reserveOperationProof,
} from '../experimental/navigation-identity/proofReservation.js';

let PGlite = null;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('@electric-sql/pglite')) throw error;
}

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = keys.publicKey.export({ format: 'jwk' });
const thumbprint = createHash('sha256')
  .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
  .digest('base64url');
const id = () => randomBytes(32).toString('base64url');

function proof(challenge = id()) {
  return {
    generation: 'a'.repeat(64), purpose: 'executor', audience: 'navigation-executor',
    principal: 'user-1', sessionId: id(), thumbprint,
    operation: 'createContext', operationVersion: 1, fingerprint: 'b'.repeat(64),
    tokenHash: 'c'.repeat(64), target: 'https://executor.example.test/navigation/prove',
    channelHash: 'd'.repeat(64), challenge, nonce: id(), timestamp: 1800000000,
  };
}

function signature(binding) {
  return sign('sha256', operationProofMessage(binding), {
    key: keys.privateKey, dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
}

async function seed(db, binding, expired = false) {
  const { nonce, timestamp, ...challengeBinding } = binding;
  await db.query(
    `INSERT INTO navigation_proof_challenges (challenge, binding_hash, purpose, principal, expires_at)
     VALUES ($1, $2, $3, $4, clock_timestamp() + $5::interval)`,
    [binding.challenge, operationChallengeFingerprint(challengeBinding), binding.purpose, binding.principal,
      expired ? '-1 second' : '1 minute'],
  );
}

test('a committed proof reservation is single-use and independent of later operation rollback', { skip: !PGlite }, async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TEMP TABLE navigation_proof_challenges (
        challenge text PRIMARY KEY, binding_hash text NOT NULL, purpose text NOT NULL, principal text NOT NULL,
        expires_at timestamptz NOT NULL,
        reserved_at timestamptz, request_hash text, reserved_xid xid8,
        executor_xid xid8, binding_xid xid8, execution_verified_at timestamptz
      );
      CREATE TEMP TABLE test_effects (id text PRIMARY KEY);
    `);
    const binding = proof();
    await seed(db, binding);

    const mismatch = { ...binding, fingerprint: 'e'.repeat(64) };
    await assert.rejects(
      db.transaction((tx) => reserveOperationProof(tx, mismatch, signature(mismatch), keys.publicKey)),
      ProofReservationError,
    );
    const reservation = await db.transaction((tx) => reserveOperationProof(tx, binding, signature(binding), keys.publicKey));
    const requestHash = createHash('sha256').update(operationProofMessage(binding)).digest('hex');
    assert.deepEqual(reservation, { requestHash });
    const row = (await db.query('SELECT reserved_at, request_hash FROM navigation_proof_challenges WHERE challenge = $1', [binding.challenge])).rows[0];
    assert.ok(row.reserved_at);
    assert.equal(row.request_hash, requestHash);
    await assert.rejects(
      db.transaction((tx) => requireCommittedOperationProof(tx, binding, signature(binding), keys.publicKey)),
      ProofReservationError,
    );
    const changed = { ...binding, nonce: id() };
    await assert.rejects(
      db.transaction((tx) => requireCommittedOperationProof(tx, changed, signature(changed), keys.publicKey)),
      ProofReservationError,
    );
    const workerProof = { ...binding, purpose: 'worker' };
    await assert.rejects(
      db.transaction((tx) => requireCommittedOperationProof(tx, workerProof, signature(workerProof), keys.publicKey)),
      ProofReservationError,
    );

    await assert.rejects(db.transaction(async (tx) => {
      await tx.query('INSERT INTO test_effects VALUES ($1)', ['operation']);
      throw new Error('operation rolled back');
    }), /operation rolled back/);
    assert.equal((await db.query('SELECT * FROM test_effects')).rows.length, 0);
    await assert.rejects(
      db.transaction((tx) => reserveOperationProof(tx, binding, signature(binding), keys.publicKey)),
      ProofReservationError,
    );
    await db.query(
      "UPDATE navigation_proof_challenges SET expires_at = clock_timestamp() + interval '2 seconds' WHERE challenge = $1",
      [binding.challenge],
    );
    await assert.rejects(
      db.transaction((tx) => requireCommittedOperationProof(tx, binding, signature(binding), keys.publicKey)),
      ProofReservationError,
    );

    const rolledBack = proof();
    await seed(db, rolledBack);
    await assert.rejects(db.transaction(async (tx) => {
      await reserveOperationProof(tx, rolledBack, signature(rolledBack), keys.publicKey);
      await assert.rejects(
        bindReservedOperationProof(tx, rolledBack, signature(rolledBack), keys.publicKey, '12345'),
        ProofReservationError,
      );
      await assert.rejects(
        requireCommittedOperationProof(tx, rolledBack, signature(rolledBack), keys.publicKey),
        ProofReservationError,
      );
      throw new Error('reservation rolled back');
    }), /reservation rolled back/);
    assert.ok(await db.transaction((tx) => reserveOperationProof(tx, rolledBack, signature(rolledBack), keys.publicKey)));

    const expired = proof();
    await seed(db, expired, true);
    await assert.rejects(
      db.transaction((tx) => reserveOperationProof(tx, expired, signature(expired), keys.publicKey)),
      ProofReservationError,
    );
    await assert.rejects(
      db.transaction((tx) => requireCommittedOperationProof(tx, expired, signature(expired), keys.publicKey)),
      ProofReservationError,
    );
    const nearExpiry = proof();
    await seed(db, nearExpiry);
    await db.query(
      "UPDATE navigation_proof_challenges SET expires_at = clock_timestamp() + interval '2 seconds' WHERE challenge = $1",
      [nearExpiry.challenge],
    );
    await assert.rejects(
      db.transaction((tx) => reserveOperationProof(tx, nearExpiry, signature(nearExpiry), keys.publicKey)),
      ProofReservationError,
    );
  } finally {
    await db.close();
  }
});

test('challenge issuance binds authority expiry and fails closed at capacity', { skip: !PGlite }, async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TEMP TABLE navigation_proof_challenges (
        challenge text PRIMARY KEY, binding_hash text NOT NULL, purpose text NOT NULL, principal text NOT NULL,
        expires_at timestamptz NOT NULL, reserved_at timestamptz, request_hash text,
        reserved_xid xid8, executor_xid xid8, binding_xid xid8, execution_verified_at timestamptz
      )
    `);
    const { challenge, nonce, timestamp, ...binding } = proof();
    const limit = { maximumTotal: 2, maximumPerPrincipal: 1 };
    const authorityExpiresAt = Math.floor(Date.now() / 1000) + 10;
    const issued = await db.transaction((tx) => issueOperationProofChallenge(tx, binding, authorityExpiresAt, limit));
    assert.ok(issued.expiresAt <= authorityExpiresAt);
    const signed = { ...binding, challenge: issued.challenge, nonce: id(), timestamp: 1800000000 };
    await db.transaction((tx) => reserveOperationProof(tx, signed, signature(signed), keys.publicKey));
    await assert.rejects(
      db.transaction((tx) => issueOperationProofChallenge(tx, binding, authorityExpiresAt, limit)),
      ProofReservationError,
    );
    const worker = { ...binding, purpose: 'worker' };
    const workerExpiry = Math.floor(Date.now() / 1000) + 120;
    const workerChallenge = await db.transaction((tx) => issueOperationProofChallenge(tx, worker, workerExpiry, limit));
    const now = Number((await db.query('SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS now')).rows[0].now);
    assert.ok(workerChallenge.expiresAt <= now + 30);
    await assert.rejects(db.transaction(async (tx) => {
      await issueOperationProofChallenge(tx, { ...binding, principal: 'rollback-user' }, workerExpiry, limit);
      throw new Error('forced rollback');
    }), /forced rollback/);
    assert.equal((await db.query(
      "SELECT count(*)::int AS count FROM navigation_proof_challenges WHERE principal = 'rollback-user'",
    )).rows[0].count, 0);
    await assert.rejects(
      db.transaction((tx) => issueOperationProofChallenge(
        tx, { ...binding, principal: 'user-2' }, Math.floor(Date.now() / 1000) + 1, limit,
      )),
      ProofReservationError,
    );
    await assert.rejects(
      db.transaction((tx) => issueOperationProofChallenge(tx, binding, authorityExpiresAt, { ...limit, maximumTotal: 10001 })),
      ProofReservationError,
    );
  } finally {
    await db.close();
  }
});

test('proof reservation rejects forged signatures and propagates database errors', async () => {
  const binding = proof();
  const failure = new Error('database unavailable');
  const transaction = { query: async () => { throw failure; } };
  await assert.rejects(reserveOperationProof(transaction, binding, signature(binding), keys.publicKey), failure);
  for (const xid of ['', '0', '2', '01', '-1', '18446744073709551616']) {
    await assert.rejects(bindReservedOperationProof(transaction, binding, signature(binding), keys.publicKey, xid),
      ProofReservationError);
  }
  await assert.rejects(bindReservedOperationProof(transaction, binding, signature(binding), keys.publicKey, '3'), failure);
  const forged = Buffer.from(signature(binding), 'base64url');
  forged[0] ^= 1;
  await assert.rejects(
    reserveOperationProof(transaction, binding, forged.toString('base64url'), keys.publicKey),
    /Invalid operation proof/,
  );
});
