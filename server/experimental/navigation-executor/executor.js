import { createPublicKey } from 'node:crypto';
import pg from 'pg';
import { verifyOperationProof } from '../navigation-identity/operationProof.js';
import { requireCommittedOperationProof } from '../navigation-identity/proofReservation.js';
import { createNavigationProofClient } from './proofClient.js';

export function isExecutorStatusCommand(command) {
  return Boolean(command && typeof command === 'object' && !Array.isArray(command)
    && Object.keys(command).join(',') === 'operation' && command.operation === 'status');
}

function proofStatusRequest(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)
    || Object.keys(command).sort().join(',') !== 'operation,proof' || command.operation !== 'proofStatus') {
    return null;
  }
  const proof = structuredClone(command.proof);
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)
    || Object.keys(proof).sort().join(',') !== 'binding,publicKey,signature,token'
    || typeof proof.publicKey !== 'string' || Buffer.byteLength(proof.publicKey) > 1024
    || typeof proof.signature !== 'string' || typeof proof.token !== 'string'
    || proof.binding?.purpose !== 'executor') {
    throw new Error('Invalid navigation executor command.');
  }
  const publicKey = createPublicKey(proof.publicKey);
  verifyOperationProof(proof.binding, proof.signature, publicKey);
  return { proof, publicKey };
}

export function createNavigationExecutor({ databaseUrl, proofService }) {
  if (typeof databaseUrl !== 'string' || !databaseUrl) {
    throw new Error('Navigation executor database configuration is required.');
  }

  const proofs = proofService ? createNavigationProofClient(proofService) : null;

  return Object.freeze({
    // These methods reserve proofs only; they do not authenticate the browser or authorize execution.
    async issueProofChallenge(request) {
      if (!proofs) throw new Error('Navigation proof service is not configured.');
      return proofs.issueChallenge(request);
    },
    async reserveProof(request) {
      if (!proofs) throw new Error('Navigation proof service is not configured.');
      await proofs.reserve(request);
    },
    async execute(command) {
      const proofRequest = isExecutorStatusCommand(command) ? null : proofStatusRequest(command);
      if (!isExecutorStatusCommand(command) && !proofRequest) {
        throw new Error('Invalid navigation executor command.');
      }
      if (proofRequest && !proofs) throw new Error('Navigation proof service is not configured.');

      if (proofRequest) await proofs.reserve(proofRequest.proof);

      const client = new pg.Client({
        connectionString: databaseUrl,
        application_name: 'navigation-executor-diagnostic',
        connectionTimeoutMillis: 2000,
        query_timeout: 3000,
      });
      client.on('error', (error) => console.error(`Navigation executor database connection failed: ${error.name}.`));
      let transaction = false;
      try {
        await client.connect();
        await client.query(proofRequest ? 'BEGIN' : 'BEGIN READ ONLY');
        transaction = true;
        await client.query("SET LOCAL statement_timeout = '2s'");
        await client.query("SET LOCAL lock_timeout = '1s'");
        if (proofRequest) {
          const result = await client.query('SELECT pg_current_xact_id()::text AS xid');
          const xid = result.rows[0]?.xid;
          if (result.rows.length !== 1 || typeof xid !== 'string' || !Number.isInteger(client.processID)) {
            throw new Error('Navigation executor transaction identity is unavailable.');
          }
          await proofs.bind({ ...proofRequest.proof, executorPid: client.processID, executorXid: xid });
          await requireCommittedOperationProof(
            client, proofRequest.proof.binding, proofRequest.proof.signature, proofRequest.publicKey,
          );
        } else {
          const result = await client.query("SELECT current_setting('transaction_read_only') = 'on' AS read_only");
          if (result.rows.length !== 1 || result.rows[0].read_only !== true) {
            throw new Error('Navigation executor could not verify a read-only transaction.');
          }
        }
        await client.query('ROLLBACK');
        transaction = false;
        return { outcome: 'DISABLED' };
      } finally {
        if (transaction) {
          try {
            await client.query('ROLLBACK');
          } catch {
            console.error('Navigation executor could not confirm diagnostic rollback; connection will be closed.');
          }
        }
        await client.end();
      }
    },
  });
}
