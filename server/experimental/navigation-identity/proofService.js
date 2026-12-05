import { createHash, createPublicKey, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import pg from 'pg';
import { createIndependentPersonnelClient, IndependentPersonnelError } from './independentPersonnel.js';
import { InvalidOperationProof } from './operationProof.js';
import {
  bindReservedOperationProof, issueOperationProofChallenge, ProofReservationError, reserveOperationProof,
} from './proofReservation.js';
import { InvalidIdentityToken, verifyGenerationBoundIdentityToken } from './tokens.js';

const MAX_BODY_BYTES = 16384;
const MAX_ACTIVE = 32;

class InvalidProofRequest extends Error {}

function exactKeys(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === expected;
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new InvalidProofRequest();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw new InvalidProofRequest();
    throw error;
  }
}

function deny(error) {
  return error instanceof InvalidProofRequest || error instanceof InvalidIdentityToken
    || error instanceof InvalidOperationProof || error instanceof ProofReservationError
    || (error instanceof IndependentPersonnelError && error.reason === 'denied');
}

async function requireLiveExecutorTransaction(client, databaseUser, pid, xid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647
    || typeof xid !== 'string' || !/^[1-9][0-9]{0,19}$/.test(xid)
    || BigInt(xid) < 3n || BigInt(xid) > 18446744073709551615n) throw new InvalidProofRequest();
  const live = await client.query(`
    SELECT 1
    FROM pg_catalog.pg_stat_activity a
    JOIN pg_catalog.pg_roles r ON r.oid = a.usesysid
    JOIN pg_catalog.pg_locks l ON l.pid = a.pid
    WHERE a.pid = $1 AND a.datid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
      AND a.backend_type = 'client backend' AND a.usename = $2 AND a.usename <> current_user
      AND NOT r.rolsuper AND a.xact_start IS NOT NULL AND a.backend_xid IS NOT NULL
      AND NOT pg_has_role(r.oid, current_user, 'MEMBER')
      AND NOT has_schema_privilege(r.oid, 'public', 'CREATE')
      AND NOT has_any_column_privilege(r.oid, 'public.navigation_proof_challenges', 'INSERT')
      AND NOT has_table_privilege(r.oid, 'public.navigation_proof_challenges', 'DELETE')
      AND NOT has_table_privilege(r.oid, 'public.navigation_proof_challenges', 'TRUNCATE')
      AND NOT has_table_privilege(r.oid, 'public.navigation_proof_challenges', 'TRIGGER')
      AND NOT has_any_column_privilege(r.oid, 'public.navigation_proof_nonces', 'INSERT')
      AND NOT has_any_column_privilege(r.oid, 'public.navigation_proof_nonces', 'UPDATE')
      AND NOT has_table_privilege(r.oid, 'public.navigation_proof_nonces', 'DELETE')
      AND NOT has_table_privilege(r.oid, 'public.navigation_proof_nonces', 'TRUNCATE')
      AND NOT has_table_privilege(r.oid, 'public.navigation_proof_nonces', 'TRIGGER')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute c
        WHERE c.attrelid = 'public.navigation_proof_challenges'::regclass
          AND c.attnum > 0 AND NOT c.attisdropped AND c.attname <> 'execution_verified_at'
          AND has_column_privilege(r.oid, c.attrelid, c.attname, 'UPDATE')
      )
      AND a.state IN ('active', 'idle in transaction')
      AND a.backend_xid::text = (($3::numeric % 4294967296)::bigint)::text
      AND pg_current_xact_id()::text::numeric >= $3::numeric
      AND pg_current_xact_id()::text::numeric - $3::numeric < 2147483648
      AND l.locktype = 'transactionid' AND l.mode = 'ExclusiveLock' AND l.granted
      AND l.transactionid = a.backend_xid
  `, [pid, databaseUser, xid]);
  if (live.rowCount !== 1) throw new ProofReservationError();
}

export async function startProofService(config) {
  if (!config || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535
    || typeof config.databaseUrl !== 'string' || !config.databaseUrl
    || typeof config.executorFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(config.executorFingerprint)
    || (config.executorDatabaseUser !== undefined
      && (typeof config.executorDatabaseUser !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(config.executorDatabaseUser)))
    || typeof config.target !== 'string') throw new Error('Invalid proof service configuration.');
  const target = new URL(config.target);
  if (target.protocol !== 'https:' || target.href !== config.target || target.username || target.password
    || target.hash) throw new Error('Invalid proof service target.');
  const personnel = createIndependentPersonnelClient(config.personnel);
  const identityConfig = { ...config.personnel.identity, requireConfirmation: true };
  const databaseUrl = config.databaseUrl;
  const expectedFingerprint = Buffer.from(config.executorFingerprint, 'hex');
  let active = 0;

  const server = https.createServer({
    key: config.key, cert: config.cert, ca: config.ca,
    requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2', handshakeTimeout: 5000,
  }, async (request, response) => {
    const reply = (status, outcome, fields = {}) => {
      if (!response.destroyed) response.writeHead(status, {
        'content-type': 'application/json', 'cache-control': 'no-store',
      }).end(JSON.stringify({ outcome, ...fields }));
    };
    const certificate = request.socket.getPeerCertificate();
    if (!request.socket.authorized || !certificate.raw || !timingSafeEqual(
      createHash('sha256').update(certificate.raw).digest(), expectedFingerprint,
    )) {
      request.resume();
      reply(403, 'DENIED');
      return;
    }
    const issuing = request.url === '/v1/proofs/challenge';
    const bindingTransaction = request.url === '/v1/proofs/bind';
    if (request.method !== 'POST' || (!issuing && !bindingTransaction && request.url !== '/v1/proofs/reserve')
      || request.headers['content-type'] !== 'application/json') {
      request.resume();
      reply(400, 'INVALID_REQUEST');
      return;
    }
    if (active >= MAX_ACTIVE) {
      request.resume();
      reply(503, 'UNAVAILABLE');
      return;
    }
    active += 1;
    try {
      if (bindingTransaction && !config.executorDatabaseUser) throw new Error('Executor database identity is not configured.');
      const body = await readBody(request);
      if (!exactKeys(body, issuing ? 'binding,token' : bindingTransaction
        ? 'binding,executorPid,executorXid,publicKey,signature,token' : 'binding,publicKey,signature,token')
        || typeof body.token !== 'string' || (!issuing && (typeof body.publicKey !== 'string'
        || Buffer.byteLength(body.publicKey) > 1024 || typeof body.signature !== 'string'))) {
        throw new InvalidProofRequest();
      }
      const identity = verifyGenerationBoundIdentityToken(body.token, identityConfig);
      const current = await personnel.verify(body.token);
      const binding = body.binding;
      const now = Math.floor(Date.now() / 1000);
      if (!binding || binding.purpose !== 'executor' || binding.audience !== identityConfig.audience
        || binding.generation !== identity.generation || binding.principal !== identity.subject
        || binding.sessionId !== identity.sessionId || binding.thumbprint !== identity.thumbprint
        || binding.tokenHash !== createHash('sha256').update(body.token).digest('hex')
        || binding.target !== target.href || (!issuing && (!Number.isSafeInteger(binding.timestamp)
        || binding.timestamp > now - 2 || binding.timestamp < now - 30))
        || current.principal !== identity.subject || current.sessionId !== identity.sessionId
        || current.roles.length === 0) throw new InvalidProofRequest();
      let publicKey;
      if (!issuing) {
        try {
          publicKey = createPublicKey(body.publicKey);
        } catch (error) {
          if (error instanceof TypeError || (typeof error.code === 'string'
            && (error.code.startsWith('ERR_OSSL_') || error.code.startsWith('ERR_CRYPTO_')))) {
            throw new InvalidProofRequest();
          }
          throw error;
        }
      }
      const client = new pg.Client({
        connectionString: databaseUrl, application_name: 'navigation-proof-service',
        connectionTimeoutMillis: 2000, query_timeout: 3000,
      });
      client.on('error', (error) => console.error(`Proof service database connection failed: ${error.name}.`));
      let transaction = false;
      let challenge;
      try {
        await client.connect();
        await client.query('BEGIN');
        transaction = true;
        await client.query('SET LOCAL search_path = pg_catalog, public, pg_temp');
        await client.query("SET LOCAL statement_timeout = '2s'");
        await client.query("SET LOCAL lock_timeout = '1s'");
        verifyGenerationBoundIdentityToken(body.token, identityConfig);
        if (issuing) {
          challenge = await issueOperationProofChallenge(client, binding, identity.expiresAt, {
            maximumTotal: 10000, maximumPerPrincipal: 100,
          });
        } else if (bindingTransaction) {
          await requireLiveExecutorTransaction(client, config.executorDatabaseUser, body.executorPid, body.executorXid);
          await bindReservedOperationProof(client, binding, body.signature, publicKey, body.executorXid);
          await requireLiveExecutorTransaction(client, config.executorDatabaseUser, body.executorPid, body.executorXid);
        } else {
          await reserveOperationProof(client, binding, body.signature, publicKey);
          await client.query('SELECT pg_advisory_xact_lock($1, $2)', [1312904784, 3]);
          const nonce = await client.query(`
            INSERT INTO public.navigation_proof_nonces (generation, thumbprint, nonce)
            SELECT $1, $2, $3
            WHERE (SELECT count(*) FROM public.navigation_proof_nonces) < 10000
            ON CONFLICT DO NOTHING
            RETURNING nonce
          `, [binding.generation, binding.thumbprint, binding.nonce]);
          if (nonce.rows.length !== 1) throw new ProofReservationError();
        }
        verifyGenerationBoundIdentityToken(body.token, identityConfig);
        await client.query('COMMIT');
        transaction = false;
      } finally {
        if (transaction) {
          try {
            await client.query('ROLLBACK');
          } catch (error) {
            console.error(`Proof service rollback could not be confirmed: ${error.name}.`);
          }
        }
        await client.end();
      }
      verifyGenerationBoundIdentityToken(body.token, identityConfig);
      if (issuing) reply(200, 'CHALLENGE', challenge);
      else if (bindingTransaction) reply(200, 'BOUND');
      else reply(200, 'RESERVED');
    } catch (error) {
      if (deny(error)) reply(403, 'DENIED');
      else {
        console.error(`Proof service unavailable: ${error.name}.`);
        reply(503, 'UNAVAILABLE');
      }
    } finally {
      active -= 1;
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxConnections = 64;
  server.on('tlsClientError', () => console.error('Proof service rejected a TLS connection.'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {
    console.error('Proof service listener failed.');
    if (server.listening) server.close();
  });
  return server;
}
