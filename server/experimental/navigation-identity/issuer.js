import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { MAX_ACTIVE_REQUESTS, MAX_CONNECTIONS, MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS } from '../navigation-worker/protocol.js';
import {
  InvalidIdentityToken, loadIdentityPublicKey, MAX_IDENTITY_LIFETIME_SECONDS, NAVIGATION_DELEGATION_PURPOSE,
  validIdentitySetting, verifyIdentityToken,
} from './tokens.js';

const MAX_CONSUMED_ASSERTIONS = 10000;
const MAX_CHALLENGES = 10000;
const SESSION_PURPOSE = NAVIGATION_DELEGATION_PURPOSE;

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value;
}

export class IdentityDenied extends Error {}

async function transaction(connectionString, action) {
  const client = new pg.Client({
    connectionString, application_name: 'navigation-identity-issuer-prototype',
    connectionTimeoutMillis: 2000, query_timeout: 3000,
  });
  client.on('error', (error) => console.error(`Navigation identity issuer database connection failed: ${error.name}.`));
  let transaction = false;
  try {
    await client.connect();
    await client.query('BEGIN');
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const result = await action(client);
    await client.query('COMMIT');
    transaction = false;
    return result;
  } finally {
    if (transaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        console.error('Navigation identity issuer could not confirm replay-store rollback.');
      }
    }
    await client.end();
  }
}

export async function readSession(client, config, sessionId, cookieHash = null) {
  const found = await client.query(`
    SELECT s."userId", s."credentialId", s."thumbprint", s."keyHash",
      c."publicKey", floor(extract(epoch FROM s."expiresAt"))::bigint AS expiry
    FROM public.navigation_browser_sessions s
    JOIN public.users u ON u.id = s."userId"
    JOIN public.navigation_browser_credentials c ON c.id = s."credentialId" AND c."userId" = u.id
    WHERE s.id = $1 AND s."revokedAt" IS NULL AND s."expiresAt" > clock_timestamp()
      AND u.status = 'active' AND c."revokedAt" IS NULL AND c."thumbprint" = s."thumbprint"
      AND s.issuer = $2 AND s.audience = $3 AND s.purpose = $4
      ${cookieHash === null ? '' : 'AND s."cookieHash" = $5'}
    FOR SHARE OF u, c, s
  `, [sessionId, config.sessionIssuer, config.issuer, SESSION_PURPOSE,
    ...(cookieHash === null ? [] : [cookieHash])]);
  if (found.rowCount !== 1) throw new IdentityDenied();
  const session = found.rows[0];
  if (!validIdentitySetting(session.userId) || !validId(session.thumbprint)
    || typeof session.publicKey !== 'string' || hash(session.publicKey) !== session.keyHash) throw new IdentityDenied();
  let key;
  try {
    key = createPublicKey(session.publicKey);
  } catch (error) {
    if (error instanceof TypeError || (typeof error?.code === 'string'
      && (error.code.startsWith('ERR_OSSL_') || error.code.startsWith('ERR_CRYPTO_')))) throw new IdentityDenied();
    throw error;
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new IdentityDenied();
  const { crv, kty, x, y } = key.export({ format: 'jwk' });
  const thumbprint = createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
  if (thumbprint !== session.thumbprint) throw new IdentityDenied();
  return { ...session, key, expiry: Number(session.expiry) };
}

async function createChallenge(config, command, cookieHash = null) {
  return transaction(config.databaseUrl, async (client) => {
    const session = await readSession(client, config, command.sessionId, cookieHash);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [1312905555, 3]);
    const count = await client.query('SELECT count(*)::int AS count FROM public.navigation_issuer_challenges');
    if (count.rows[0].count >= MAX_CHALLENGES) throw new Error('Navigation challenge store is full.');
    const challenge = randomBytes(32).toString('base64url');
    await client.query(`
      INSERT INTO public.navigation_issuer_challenges
        (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation, "expiresAt")
      VALUES ($1, $2, $3, $4, $5, $6, 'issue', clock_timestamp() + interval '30 seconds')
    `, [challenge, command.sessionId, session.userId, session.credentialId, session.thumbprint, config.issuer]);
    return { outcome: 'CHALLENGE', challenge };
  });
}

function verifyBrowserProof(command, session, config, expectedTarget) {
  const now = Math.floor(Date.now() / 1000);
  if (command.timestamp > now + 5 || command.timestamp < now - 30
    || command.bodyHash !== hash(JSON.stringify({ identityAssertion: command.identityAssertion, sessionId: command.sessionId }))
    || command.audience !== config.issuer || command.method !== 'POST' || command.target !== expectedTarget
    || !/^[A-Za-z0-9_-]{86}$/.test(command.signature)
    || Buffer.from(command.signature, 'base64url').toString('base64url') !== command.signature) throw new IdentityDenied();
  const message = [
    'navigation-issuer-proof-v1', command.method, command.target, command.bodyHash, command.audience,
    command.sessionId, command.challenge, String(command.timestamp), session.thumbprint,
  ].join('\n');
  if (!verify('sha256', Buffer.from(message), { key: session.key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(command.signature, 'base64url'))) throw new IdentityDenied();
}

async function lockChallenge(client, config, command, session) {
  const result = await client.query(`
    SELECT "reservedAt", "issuedAt", "requestHash"
    FROM public.navigation_issuer_challenges
    WHERE id = $1 AND "sessionId" = $2 AND "userId" = $3 AND "credentialId" = $4
      AND "thumbprint" = $5 AND audience = $6 AND operation = 'issue'
      AND "expiresAt" > clock_timestamp() AND "revokedAt" IS NULL
    FOR UPDATE
  `, [command.challenge, command.sessionId, session.userId, session.credentialId, session.thumbprint, config.issuer]);
  if (result.rowCount !== 1) throw new IdentityDenied();
  return result.rows[0];
}

async function reconcileIssuance(config, challenge, requestHash) {
  const client = new pg.Client({
    connectionString: config.databaseUrl, application_name: 'navigation-identity-issuer-reconciliation',
    connectionTimeoutMillis: 2000, query_timeout: 3000,
  });
  client.on('error', (error) => console.error(`Navigation issuance reconciliation connection failed: ${error.name}.`));
  try {
    await client.connect();
    const result = await client.query(`
      SELECT "requestHash", "issuedAt" FROM public.navigation_issuer_challenges WHERE id = $1
    `, [challenge]);
    const state = result.rowCount !== 1 ? 'missing'
      : result.rows[0].requestHash === null ? 'unreserved'
        : result.rows[0].requestHash !== requestHash ? 'mismatched'
        : result.rows[0].issuedAt ? 'issued' : 'reserved';
    console.error(`Navigation issuance reconciliation: ${state}; no token will be returned or retried.`);
  } catch (error) {
    console.error(`Navigation issuance reconciliation unavailable: ${error.name}.`);
  } finally {
    await client.end();
  }
}

async function issueDelegation(config, command, identity, signingKey, cookieHash = null, expectedTarget = '/navigation/issue') {
  const requestHash = hash(JSON.stringify([
    command.sessionId, command.challenge, command.timestamp, command.method, command.target,
    command.bodyHash, command.audience, command.identityAssertion, command.signature,
  ]));
  try {
    await transaction(config.databaseUrl, async (client) => {
      const session = await readSession(client, config, command.sessionId, cookieHash);
      if (session.userId !== identity.subject) throw new IdentityDenied();
      verifyBrowserProof(command, session, config, expectedTarget);
      const challenge = await lockChallenge(client, config, command, session);
      if (challenge.reservedAt !== null || challenge.issuedAt !== null) throw new IdentityDenied();
      await client.query(`
        UPDATE public.navigation_issuer_challenges SET "reservedAt" = clock_timestamp(), "requestHash" = $2
        WHERE id = $1
      `, [command.challenge, requestHash]);
    });
  } catch (error) {
    if (!(error instanceof IdentityDenied)) await reconcileIssuance(config, command.challenge, requestHash);
    throw error;
  }

  try {
    return await transaction(config.databaseUrl, async (client) => {
      const session = await readSession(client, config, command.sessionId, cookieHash);
      if (session.userId !== identity.subject) throw new IdentityDenied();
      verifyBrowserProof(command, session, config, expectedTarget);
      const challenge = await lockChallenge(client, config, command, session);
      if (challenge.reservedAt === null || challenge.issuedAt !== null || challenge.requestHash !== requestHash) throw new IdentityDenied();
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [1312905555, 1]);
      const count = await client.query('SELECT count(*)::int AS count FROM public.navigation_consumed_assertions');
      if (count.rows[0].count >= MAX_CONSUMED_ASSERTIONS) throw new Error('Navigation assertion replay store is full.');
      const consumed = await client.query(`
        INSERT INTO public.navigation_consumed_assertions ("tokenId") VALUES ($1::uuid) ON CONFLICT DO NOTHING
      `, [identity.tokenId]);
      if (consumed.rowCount !== 1) throw new IdentityDenied();
      verifyBrowserProof(command, session, config, expectedTarget);
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = Math.min(now + MAX_IDENTITY_LIFETIME_SECONDS, identity.expiresAt, session.expiry);
      if (expiresAt <= now) throw new IdentityDenied();
      const tokenId = randomUUID();
      const token = jwt.sign({
        iss: config.issuer, aud: config.audience, sub: session.userId,
        iat: now, exp: expiresAt, jti: tokenId, sid: command.sessionId, cnf: { jkt: session.thumbprint },
        purpose: NAVIGATION_DELEGATION_PURPOSE,
      }, signingKey, { algorithm: 'RS256', keyid: config.signingKeyId });
      const recorded = await client.query(`
        UPDATE public.navigation_issuer_challenges
        SET "issuedAt" = clock_timestamp(), "delegationId" = $2, "delegationHash" = $3
        WHERE id = $1 AND "requestHash" = $4 AND "issuedAt" IS NULL AND "revokedAt" IS NULL
          AND "expiresAt" > clock_timestamp()
      `, [command.challenge, tokenId, hash(token), requestHash]);
      if (recorded.rowCount !== 1) throw new IdentityDenied();
      return token;
    });
  } catch (error) {
    if (!(error instanceof IdentityDenied)) {
      console.error('Navigation issuance outcome is uncertain; the reserved challenge must not be retried.');
      await reconcileIssuance(config, command.challenge, requestHash);
    }
    throw error;
  }
}

function validCommand(command, issuer) {
  const keys = command && typeof command === 'object' && !Array.isArray(command)
    ? Object.keys(command).sort().join(',') : '';
  if (keys === 'audience,operation,sessionId' && command.operation === 'challenge'
    && validId(command.sessionId) && command.audience === issuer) return 'challenge';
  if (keys === 'audience,bodyHash,challenge,identityAssertion,method,operation,sessionId,signature,target,timestamp'
    && command.operation === 'issue' && validId(command.sessionId) && validId(command.challenge)
    && Number.isSafeInteger(command.timestamp) && typeof command.signature === 'string'
    && typeof command.bodyHash === 'string' && /^[a-f0-9]{64}$/.test(command.bodyHash)
    && typeof command.identityAssertion === 'string' && Buffer.byteLength(command.identityAssertion, 'utf8') <= 2048) return 'issue';
  return null;
}

function browserCookie(req) {
  const matches = (req.headers.cookie || '').split(';').map((part) => part.trim())
    .filter((part) => part.startsWith('__Host-navigation-session='));
  if (matches.length !== 1) return null;
  const value = matches[0].slice('__Host-navigation-session='.length);
  return validId(value) ? hash(value) : null;
}

export async function startIdentityIssuer(config) {
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535
    || typeof config.databaseUrl !== 'string' || !config.databaseUrl
    || !/^[0-9a-f]{64}$/.test(config.clientFingerprint)
    || ![config.assertionKeyId, config.assertionIssuer, config.assertionAudience,
      config.signingKeyId, config.issuer, config.audience, config.sessionIssuer].every(validIdentitySetting)) {
    throw new Error('Identity issuer configuration is incomplete.');
  }
  const [tlsKey, cert, ca, signingPem, assertionKey] = await Promise.all([
    readFile(config.tlsKeyPath), readFile(config.certPath), readFile(config.caPath),
    readFile(config.signingKeyPath), loadIdentityPublicKey(config.assertionKeyPath),
  ]);
  const signingKey = createPrivateKey(signingPem);
  if (signingKey.type !== 'private' || signingKey.asymmetricKeyType !== 'rsa'
    || !Number.isInteger(signingKey.asymmetricKeyDetails?.modulusLength)
    || signingKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('An RSA signing key of at least 2048 bits is required.');
  }
  if (createPublicKey(signingKey).export({ type: 'spki', format: 'der' })
    .equals(assertionKey.export({ type: 'spki', format: 'der' }))) {
    throw new Error('The identity assertion and delegation signing keys must differ.');
  }
  const expectedClient = Buffer.from(config.clientFingerprint, 'hex');
  let active = 0;
  let browserServer;
  if (config.browserPort !== undefined) {
    let issuerOrigin;
    let allowedOrigin;
    try {
      issuerOrigin = new URL(config.browserIssuerOrigin);
      allowedOrigin = new URL(config.browserAllowedOrigin);
      if (issuerOrigin.protocol !== 'https:' || issuerOrigin.origin !== config.browserIssuerOrigin
        || allowedOrigin.protocol !== 'https:' || allowedOrigin.origin !== config.browserAllowedOrigin
        || issuerOrigin.username || issuerOrigin.password || allowedOrigin.username || allowedOrigin.password
        || !Number.isInteger(config.browserPort) || config.browserPort < 1 || config.browserPort > 65535
        || Number(issuerOrigin.port || 443) !== config.browserPort
        || !isIP(config.browserListenAddress || '127.0.0.1')) throw new Error('Invalid browser issuer origin.');
    } catch {
      throw new Error('Browser issuer HTTPS configuration is incomplete.');
    }
    browserServer = https.createServer({ key: tlsKey, cert, minVersion: 'TLSv1.2', handshakeTimeout: REQUEST_TIMEOUT_MS }, async (req, res) => {
      res.on('error', () => console.error('Navigation issuer HTTPS response failed.'));
      const reply = (status, body) => {
        res.writeHead(status, {
          'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': allowedOrigin.origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin',
        });
        res.end(JSON.stringify(body));
      };
      if (req.headers.origin !== allowedOrigin.origin || req.headers.host !== issuerOrigin.host) {
        res.writeHead(403, { 'Cache-Control': 'no-store', Vary: 'Origin' });
        res.end();
        return;
      }
      if (req.method === 'OPTIONS') {
        if (req.headers['access-control-request-method'] !== 'POST'
          || (req.headers['access-control-request-headers'] || '').toLowerCase() !== 'content-type') {
          reply(403, { outcome: 'DENIED' });
        } else {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': allowedOrigin.origin, 'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'content-type',
            'Cache-Control': 'no-store', Vary: 'Origin',
          });
          res.end();
        }
        return;
      }
      if (req.method !== 'POST' || !['/navigation/challenge', '/navigation/issue'].includes(req.url)
        || req.headers['content-type'] !== 'application/json') {
        reply(400, { outcome: 'INVALID_REQUEST' });
        return;
      }
      const cookieHash = browserCookie(req);
      if (!cookieHash) {
        reply(401, { outcome: 'IDENTITY_DENIED' });
        return;
      }
      let bytes = 0;
      const chunks = [];
      try {
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > MAX_MESSAGE_BYTES) {
            reply(413, { outcome: 'INVALID_REQUEST' });
            return;
          }
          chunks.push(chunk);
        }
        let command;
        try { command = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          reply(400, { outcome: 'INVALID_REQUEST' });
          return;
        }
        const type = validCommand(command, config.issuer);
        if ((req.url === '/navigation/challenge' && type !== 'challenge')
          || (req.url === '/navigation/issue' && type !== 'issue')) {
          reply(400, { outcome: 'INVALID_REQUEST' });
          return;
        }
        if (active >= MAX_ACTIVE_REQUESTS) {
          reply(503, { outcome: 'BUSY' });
          return;
        }
        active += 1;
        try {
          if (type === 'challenge') {
            reply(200, await createChallenge(config, command, cookieHash));
          } else {
            const identity = verifyIdentityToken(command.identityAssertion, {
              publicKey: assertionKey, keyId: config.assertionKeyId,
              issuer: config.assertionIssuer, audience: config.assertionAudience,
            });
            const token = await issueDelegation(config, command, identity, signingKey, cookieHash,
              `${issuerOrigin.origin}/navigation/issue`);
            if (!res.destroyed) reply(200, { outcome: 'ISSUED', token });
          }
        } finally {
          active -= 1;
        }
      } catch (error) {
        if (error instanceof InvalidIdentityToken || error instanceof IdentityDenied) {
          if (!res.headersSent && !res.destroyed) reply(401, { outcome: 'IDENTITY_DENIED' });
        } else {
          console.error(`Navigation issuer HTTPS request failed: ${error.name}.`);
          if (!res.headersSent && !res.destroyed) reply(503, { outcome: 'TEMPORARY_UNAVAILABLE' });
        }
      }
    });
    browserServer.maxConnections = MAX_CONNECTIONS;
    browserServer.requestTimeout = REQUEST_TIMEOUT_MS;
    browserServer.headersTimeout = REQUEST_TIMEOUT_MS;
    browserServer.on('clientError', (_error, socket) => socket.destroy());
  }
  const server = tls.createServer({
    key: tlsKey, cert, ca, requestCert: true, rejectUnauthorized: true,
    minVersion: 'TLSv1.2', handshakeTimeout: REQUEST_TIMEOUT_MS,
  }, (socket) => {
    const deadline = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
    deadline.unref();
    socket.once('close', () => clearTimeout(deadline));
    socket.on('error', () => console.error('Navigation identity issuer connection failed.'));
    const certificate = socket.getPeerCertificate();
    if (!socket.authorized || !certificate.raw
      || !timingSafeEqual(createHash('sha256').update(certificate.raw).digest(), expectedClient)) {
      console.error('Navigation identity issuer rejected a client identity.');
      socket.destroy();
      return;
    }
    let input = Buffer.alloc(0);
    let handled = false;
    socket.on('data', async (chunk) => {
      if (handled) return;
      input = Buffer.concat([input, chunk]);
      if (input.length > MAX_MESSAGE_BYTES) {
        handled = true;
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      const newline = input.indexOf(10);
      if (newline < 0) return;
      handled = true;
      let command;
      try {
        if (newline !== input.length - 1) throw new SyntaxError('Unexpected trailing data.');
        command = JSON.parse(input.subarray(0, newline).toString('utf8'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      const type = validCommand(command, config.issuer);
      if (!type) {
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (active >= MAX_ACTIVE_REQUESTS) {
        socket.end('{"outcome":"BUSY"}\n');
        return;
      }
      active += 1;
      try {
        if (type === 'challenge') {
          const response = await createChallenge(config, command);
          if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
          return;
        }
        const identity = verifyIdentityToken(command.identityAssertion, {
          publicKey: assertionKey, keyId: config.assertionKeyId,
          issuer: config.assertionIssuer, audience: config.assertionAudience,
        });
        const token = await issueDelegation(config, command, identity, signingKey);
        if (!socket.destroyed) socket.end(`${JSON.stringify({ outcome: 'ISSUED', token })}\n`);
      } catch (error) {
        if (error instanceof InvalidIdentityToken || error instanceof IdentityDenied) {
          if (!socket.destroyed) socket.end('{"outcome":"IDENTITY_DENIED"}\n');
        } else {
          console.error(`Navigation identity issuer failed: ${error.name}.`);
          if (!socket.destroyed) socket.end('{"outcome":"TEMPORARY_UNAVAILABLE"}\n');
        }
      } finally {
        active -= 1;
      }
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('tlsClientError', () => console.error('Navigation identity issuer rejected a TLS connection.'));
  await new Promise((resolve, reject) => {
    const startupError = (error) => reject(error);
    server.once('error', startupError);
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', startupError);
      resolve();
    });
  });
  server.on('error', () => {
    console.error('Navigation identity issuer listener failed.');
    if (server.listening) server.close();
  });
  if (browserServer) {
    try {
      await new Promise((resolve, reject) => {
        browserServer.once('error', reject);
        browserServer.listen(config.browserPort, config.browserListenAddress || '127.0.0.1', resolve);
      });
    } catch (error) {
      server.close();
      throw error;
    }
    browserServer.on('error', () => {
      console.error('Navigation issuer HTTPS listener failed.');
      if (browserServer.listening) browserServer.close();
      if (server.listening) server.close();
    });
    server.once('close', () => { if (browserServer.listening) browserServer.close(); });
    server.browserServer = browserServer;
  }
  return server;
}
