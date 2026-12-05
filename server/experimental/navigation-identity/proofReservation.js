import { createHash, randomBytes } from 'node:crypto';
import {
  operationChallengeFingerprint,
  operationProofMessage,
  verifyOperationProof,
} from './operationProof.js';

export class ProofReservationError extends Error {
  constructor() {
    super('Proof challenge is unavailable.');
    this.name = 'ProofReservationError';
  }
}

// Call only after independently authenticating the caller, token, session and channel.
export async function issueOperationProofChallenge(transaction, binding, authorityExpiresAt, limits) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
    || Object.hasOwn(binding, 'challenge')
    || !Number.isSafeInteger(authorityExpiresAt) || authorityExpiresAt <= 0
    || !limits || !Number.isSafeInteger(limits.maximumTotal) || limits.maximumTotal < 1
    || limits.maximumTotal > 10000 || !Number.isSafeInteger(limits.maximumPerPrincipal)
    || limits.maximumPerPrincipal < 1 || limits.maximumPerPrincipal > limits.maximumTotal) {
    throw new ProofReservationError();
  }
  const challenge = randomBytes(32).toString('base64url');
  const completeBinding = { ...binding, challenge };
  const challengeHash = operationChallengeFingerprint(completeBinding);
  const scope = completeBinding.purpose === 'executor' ? 1 : 2;
  const lock = await transaction.query(
    `SELECT pg_advisory_xact_lock($1, $2), pg_current_xact_id()::text AS xid,
            current_setting('transaction_isolation') AS isolation`,
    [1312904784, scope],
  );
  const xid = lock.rows[0]?.xid;
  if (lock.rows.length !== 1 || typeof xid !== 'string' || !/^\d+$/.test(xid)
    || lock.rows[0].isolation !== 'read committed') throw new ProofReservationError();
  const counts = await transaction.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE "principal" = $2)::int AS principal
     FROM "navigation_proof_challenges" WHERE "purpose" = $1`,
    [completeBinding.purpose, completeBinding.principal],
  );
  const count = counts.rows[0];
  if (counts.rows.length !== 1 || !Number.isInteger(count?.total) || !Number.isInteger(count?.principal)
    || count.total >= limits.maximumTotal || count.principal >= limits.maximumPerPrincipal) {
    throw new ProofReservationError();
  }
  const issued = await transaction.query(
    `INSERT INTO "navigation_proof_challenges"
      ("challenge", "binding_hash", "purpose", "principal", "expires_at")
     SELECT $1, $2, $3, $4, LEAST(clock_timestamp() + interval '30 seconds', to_timestamp($5))
     WHERE pg_current_xact_id() = $6::xid8 AND to_timestamp($5) > clock_timestamp() + interval '2 seconds'
     RETURNING "challenge", floor(extract(epoch FROM "expires_at"))::bigint::text AS "expires_at"`,
    [challenge, challengeHash, completeBinding.purpose, completeBinding.principal, authorityExpiresAt, xid],
  );
  if (issued.rows.length !== 1 || issued.rows[0].challenge !== challenge
    || !/^\d+$/.test(issued.rows[0].expires_at)) throw new ProofReservationError();
  const expiresAt = Number(issued.rows[0].expires_at);
  if (!Number.isSafeInteger(expiresAt)) throw new ProofReservationError();
  return { challenge, expiresAt };
}

function proofHashes(binding, signature, publicKey) {
  verifyOperationProof(binding, signature, publicKey);
  const { nonce, timestamp, ...challengeBinding } = binding;
  const challengeHash = operationChallengeFingerprint(challengeBinding);
  const requestHash = createHash('sha256').update(operationProofMessage(binding)).digest('hex');
  return { challengeHash, requestHash };
}

// Use only in a separately committed proof-service transaction after caller, delegation and session checks.
export async function reserveOperationProof(transaction, binding, signature, publicKey) {
  const { challengeHash, requestHash } = proofHashes(binding, signature, publicKey);
  const reserved = await transaction.query(
    `UPDATE "navigation_proof_challenges"
     SET "reserved_at" = clock_timestamp(), "request_hash" = $3, "reserved_xid" = pg_current_xact_id()
     WHERE "challenge" = $1 AND "binding_hash" = $2
       AND "reserved_at" IS NULL AND "expires_at" > clock_timestamp() + interval '2 seconds'
     RETURNING "challenge"`,
    [binding.challenge, challengeHash, requestHash],
  );
  if (reserved.rows.length !== 1) throw new ProofReservationError();
  return { requestHash };
}

// The proof service must authenticate the executor and verify the actual target database transaction.
// This claim must commit separately before the executor uses the proof.
export async function bindReservedOperationProof(transaction, binding, signature, publicKey, executorXid) {
  const { challengeHash, requestHash } = proofHashes(binding, signature, publicKey);
  if (binding.purpose !== 'executor' || typeof executorXid !== 'string'
    || !/^[1-9][0-9]{0,19}$/.test(executorXid) || BigInt(executorXid) < 3n
    || BigInt(executorXid) > 18446744073709551615n) throw new ProofReservationError();
  const result = await transaction.query(
    `UPDATE "navigation_proof_challenges"
     SET "executor_xid" = $4::xid8, "binding_xid" = pg_current_xact_id()
     WHERE "challenge" = $1 AND "binding_hash" = $2 AND "request_hash" = $3
       AND "reserved_at" IS NOT NULL AND "reserved_xid" IS NOT NULL
       AND "reserved_xid" <> pg_current_xact_id()
       AND $4::xid8 <> pg_current_xact_id() AND "executor_xid" IS NULL
       AND "expires_at" > clock_timestamp() + interval '2 seconds'
     RETURNING "challenge"`,
    [binding.challenge, challengeHash, requestHash, executorXid],
  );
  if (result.rows.length !== 1) throw new ProofReservationError();
}

// A reservation is not a grant; current authentication and authorization remain mandatory.
export async function requireCommittedOperationProof(transaction, binding, signature, publicKey) {
  const { challengeHash, requestHash } = proofHashes(binding, signature, publicKey);
  if (binding.purpose !== 'executor') throw new ProofReservationError();
  const result = await transaction.query(
    `UPDATE "navigation_proof_challenges" SET "execution_verified_at" = clock_timestamp()
     WHERE "challenge" = $1 AND "binding_hash" = $2 AND "request_hash" = $3
       AND "reserved_at" IS NOT NULL AND "expires_at" > clock_timestamp() + interval '2 seconds'
       AND "executor_xid" = pg_current_xact_id()
       AND "binding_xid" IS NOT NULL AND "binding_xid" <> pg_current_xact_id()
       AND "execution_verified_at" IS NULL
     RETURNING "challenge"`,
    [binding.challenge, challengeHash, requestHash],
  );
  if (result.rows.length !== 1) throw new ProofReservationError();
}
