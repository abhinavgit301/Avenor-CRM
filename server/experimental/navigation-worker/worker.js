import { createHash, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import pg from 'pg';
import { readNavigationAuthority, requireUnchangedNavigationAuthority } from '../../src/utils/navigationAuthority.js';
import { InvalidIdentityToken, loadIdentityPublicKey, validIdentitySetting, verifyIdentityToken } from '../navigation-identity/tokens.js';
import { IdentityDenied, readSession } from '../navigation-identity/issuer.js';
import { canonicalWorkerRequest, MAX_ACTIVE_REQUESTS, MAX_CONNECTIONS, MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS, validateCommand } from './protocol.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const EXPORTER_LABEL = 'EXPORTER-navigation-worker-v1';

async function workerTransaction(connectionString, action) {
  const client = new pg.Client({
    connectionString, application_name: 'navigation-worker-proof',
    connectionTimeoutMillis: 2000, query_timeout: 3000,
  });
  client.on('error', (error) => console.error(`Navigation worker proof database connection failed: ${error.name}.`));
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
      try { await client.query('ROLLBACK'); }
      catch { console.error('Navigation worker proof rollback could not be confirmed.'); }
    }
    await client.end();
  }
}

async function currentBrowserSession(client, config, identity) {
  const session = await readSession(client, { sessionIssuer: config.sessionIssuer, issuer: config.identityIssuer }, identity.sessionId);
  if (session.userId !== identity.subject || session.thumbprint !== identity.thumbprint) throw new IdentityDenied();
  return session;
}

async function workerChallenge(config, command, identity, channelHash) {
  return workerTransaction(config.databaseUrl, async (client) => {
    const session = await currentBrowserSession(client, config, identity);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [1312905555, 3]);
    const count = await client.query('SELECT count(*)::int AS count FROM public.navigation_issuer_challenges');
    if (count.rows[0].count >= 10000) throw new Error('Navigation challenge store is full.');
    const challenge = randomBytes(32).toString('base64url');
    await client.query(`
      INSERT INTO public.navigation_issuer_challenges
        (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation,
          "tokenHash", "bodyHash", "channelHash", "expiresAt")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp() + interval '30 seconds')
    `, [challenge, identity.sessionId, session.userId, session.credentialId, session.thumbprint,
      config.identityAudience, command.request.operation, hash(command.token),
      hash(canonicalWorkerRequest(command.request)), channelHash]);
    return challenge;
  });
}

async function consumeWorkerProof(config, command, identity, channelHash, identityConfig, target) {
  return workerTransaction(config.databaseUrl, async (client) => {
    const session = await currentBrowserSession(client, config, identity);
    const now = Math.floor(Date.now() / 1000);
    if (command.timestamp > now + 5 || command.timestamp < now - 30
      || Buffer.from(command.signature, 'base64url').toString('base64url') !== command.signature) throw new IdentityDenied();
    const tokenHash = hash(command.token);
    const bodyHash = hash(canonicalWorkerRequest(command.request));
    const message = [
      'navigation-worker-https-proof-v1', 'POST', target, config.identityAudience, command.request.operation, bodyHash,
      tokenHash, identity.tokenId, identity.sessionId, command.challenge, command.nonce,
      String(command.timestamp), channelHash, session.thumbprint,
    ].join('\n');
    if (!verify('sha256', Buffer.from(message), { key: session.key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(command.signature, 'base64url'))) throw new IdentityDenied();
    verifyIdentityToken(command.token, identityConfig);
    const result = await client.query(`
      UPDATE public.navigation_issuer_challenges SET "reservedAt" = clock_timestamp(), "requestHash" = $10
      WHERE id = $1 AND "sessionId" = $2 AND "userId" = $3 AND "credentialId" = $4
        AND "thumbprint" = $5 AND audience = $6 AND operation = $7 AND "tokenHash" = $8
        AND "bodyHash" = $9 AND "channelHash" = $11 AND "revokedAt" IS NULL
        AND "reservedAt" IS NULL AND "expiresAt" > clock_timestamp()
        AND clock_timestamp() < to_timestamp($12) AND clock_timestamp() <= to_timestamp($13 + 30)
    `, [command.challenge, identity.sessionId, session.userId, session.credentialId, session.thumbprint,
      config.identityAudience, command.request.operation, tokenHash, bodyHash, hash(message), channelHash,
      session.expiry, command.timestamp]);
    if (result.rowCount !== 1) throw new IdentityDenied();
    verifyIdentityToken(command.token, identityConfig);
  });
}

function fingerprintMatches(certificate, expected) {
  if (!certificate.raw) return false;
  const actual = createHash('sha256').update(certificate.raw).digest();
  return timingSafeEqual(actual, expected);
}

async function checkStatus(connectionString, authorityPath) {
  const authority = await readNavigationAuthority(authorityPath);
  const client = new pg.Client({
    connectionString,
    application_name: 'navigation-worker-prototype',
    connectionTimeoutMillis: 2000,
    query_timeout: 3000,
  });
  let connected = false;
  let transaction = false;
  try {
    await client.connect();
    connected = true;
    await client.query('BEGIN READ ONLY');
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query('SELECT id FROM public.navigation_change_journal LIMIT 1');
    await client.query('ROLLBACK');
    transaction = false;
    await requireUnchangedNavigationAuthority(authorityPath, authority);
    return { outcome: 'DISABLED' };
  } finally {
    if (connected && transaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        console.error('Navigation worker could not confirm transaction rollback; connection will be closed.');
      }
    }
    await client.end();
  }
}

async function checkAuthorization(connectionString, authorityPath, subject, command) {
  const authority = await readNavigationAuthority(authorityPath);
  const client = new pg.Client({
    connectionString, application_name: 'navigation-worker-prototype',
    connectionTimeoutMillis: 2000, query_timeout: 3000,
  });
  let connected = false;
  let transaction = false;
  try {
    await client.connect();
    connected = true;
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const result = command.operation === 'registerLease'
      ? await client.query(`
        SELECT EXISTS (
          SELECT 1 FROM public.users u
          WHERE u.id = $1 AND u.status = 'active'
            AND u.role::text IN ('ADMIN', 'GM', 'CCM', 'CRE')
            AND (u.role::text IN ('ADMIN', 'GM') OR NULLIF(btrim(u."ccmId"), '') IS NOT NULL)
        ) AS allowed
      `, [subject])
      : await client.query(`
        SELECT EXISTS (
          SELECT 1
          FROM public.users u
          JOIN public.navigation_contexts c ON c."ownerId" = u.id
          JOIN public.navigation_context_entries e ON e."contextId" = c.id
          JOIN public.vehicles v ON v.id = e."vehicleId" AND v."customerId" = e."customerId"
          JOIN public.master_call_lists m ON m.id = e."rowId"
            AND m."vehicleId" = v.id AND m."ccmId" = v."ccmId"
          WHERE u.id = $1 AND u.status = 'active'
            AND c.id = $2::uuid AND c.list = 'master' AND e."rowId" = $3
            AND (
              u.role::text = 'ADMIN'
              OR (u.role::text = 'GM' AND EXISTS (
                SELECT 1 FROM public.users team
                WHERE team.role::text = 'CCM' AND team.status = 'active'
                  AND team."ccmId" = v."ccmId" AND (team."gmId" = u.id OR team."gmId" IS NULL)
              ))
              OR (u.role::text = 'CCM' AND u."ccmId" = v."ccmId")
              OR (u.role::text = 'CRE' AND u."ccmId" = v."ccmId" AND m."ownerUserId" = u.id)
            )
        ) AS allowed
      `, [subject, command.contextId, command.rowId]);
    if (result.rows.length !== 1 || typeof result.rows[0].allowed !== 'boolean') {
      throw new Error('Navigation authorization returned an invalid result.');
    }
    await client.query('ROLLBACK');
    transaction = false;
    await requireUnchangedNavigationAuthority(authorityPath, authority);
    return result.rows[0].allowed;
  } finally {
    if (connected && transaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        console.error('Navigation worker could not confirm authorization rollback; connection will be closed.');
      }
    }
    await client.end();
  }
}

export async function startNavigationWorker(config) {
  const [key, cert, ca] = await Promise.all([
    readFile(config.keyPath), readFile(config.certPath), readFile(config.caPath),
  ]);
  if (!/^[0-9a-f]{64}$/.test(config.clientFingerprint)) throw new Error('Invalid client certificate fingerprint.');
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('Invalid worker port.');
  if (typeof config.databaseUrl !== 'string' || !config.databaseUrl
    || typeof config.authorityPath !== 'string' || !config.authorityPath) throw new Error('Worker configuration is incomplete.');
  const identitySettings = [config.identityKeyPath, config.identityKeyId, config.identityIssuer, config.identityAudience];
  if (identitySettings.some((value) => value !== undefined)
    && !identitySettings.every(validIdentitySetting)) throw new Error('Worker identity configuration is incomplete.');
  const identityKey = config.identityKeyPath ? await loadIdentityPublicKey(config.identityKeyPath) : null;
  if (identityKey && !validIdentitySetting(config.sessionIssuer)) throw new Error('Worker session issuer configuration is incomplete.');
  const clientFingerprint = Buffer.from(config.clientFingerprint, 'hex');
  let active = 0;
  let browserServer;
  if (config.browserPort !== undefined) {
    let browserOrigin;
    let allowedOrigin;
    try {
      browserOrigin = new URL(config.browserOrigin);
      allowedOrigin = new URL(config.browserAllowedOrigin);
      if (!identityKey || browserOrigin.protocol !== 'https:' || browserOrigin.origin !== config.browserOrigin
        || allowedOrigin.protocol !== 'https:' || allowedOrigin.origin !== config.browserAllowedOrigin
        || !Number.isInteger(config.browserPort) || config.browserPort < 1 || config.browserPort > 65535
        || Number(browserOrigin.port || 443) !== config.browserPort
        || !isIP(config.browserListenAddress || '127.0.0.1')) throw new Error('Invalid browser worker configuration.');
    } catch {
      throw new Error('Browser worker HTTPS configuration is incomplete.');
    }
    const identityConfig = {
      publicKey: identityKey, keyId: config.identityKeyId, issuer: config.identityIssuer,
      audience: config.identityAudience, requireConfirmation: true,
    };
    const target = `${browserOrigin.origin}/navigation/prove`;
    browserServer = https.createServer({ key, cert, minVersion: 'TLSv1.3', handshakeTimeout: REQUEST_TIMEOUT_MS }, async (req, res) => {
      res.on('error', () => console.error('Navigation worker HTTPS response failed.'));
      const reply = (status, body) => {
        res.writeHead(status, {
          'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': allowedOrigin.origin, Vary: 'Origin',
        });
        res.end(JSON.stringify(body));
      };
      if (req.headers.origin !== allowedOrigin.origin || req.headers.host !== browserOrigin.host
        || Object.keys(req.headers).some((name) => name === 'forwarded' || name === 'via' || name.startsWith('x-forwarded-'))) {
        res.writeHead(403, { 'Cache-Control': 'no-store', Vary: 'Origin' });
        res.end();
        return;
      }
      if (req.method === 'OPTIONS') {
        if (!['/navigation/challenge', '/navigation/prove'].includes(req.url)
          || req.headers['access-control-request-method'] !== 'POST'
          || (req.headers['access-control-request-headers'] || '').toLowerCase() !== 'content-type') {
          reply(403, { outcome: 'DENIED' });
        } else {
          res.writeHead(204, { 'Access-Control-Allow-Origin': allowedOrigin.origin,
            'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'content-type',
            'Cache-Control': 'no-store', Vary: 'Origin' });
          res.end();
        }
        return;
      }
      if (req.method !== 'POST' || !['/navigation/challenge', '/navigation/prove'].includes(req.url)
        || req.headers['content-type'] !== 'application/json') {
        reply(400, { outcome: 'INVALID_REQUEST' });
        return;
      }
      try {
        let bytes = 0;
        const chunks = [];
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
        const isChallenge = req.url === '/navigation/challenge' && command?.operation === 'challenge'
          && validateCommand(command);
        const isProof = req.url === '/navigation/prove' && command?.operation === 'prove'
          && typeof command.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(command.nonce)
          && Buffer.from(command.nonce, 'base64url').toString('base64url') === command.nonce
          && validateCommand(Object.fromEntries(Object.entries(command).filter(([key]) => key !== 'nonce')));
        if (!isChallenge && !isProof) {
          reply(400, { outcome: 'INVALID_REQUEST' });
          return;
        }
        if (active >= MAX_ACTIVE_REQUESTS) {
          reply(503, { outcome: 'BUSY' });
          return;
        }
        active += 1;
        try {
          const identity = verifyIdentityToken(command.token, identityConfig);
          const channelHash = hash(req.socket.exportKeyingMaterial(32, EXPORTER_LABEL));
          if (isChallenge) {
            const challenge = await workerChallenge(config, command, identity, channelHash);
            if (!res.destroyed) reply(200, { outcome: 'CHALLENGE', challenge, channelBinding: channelHash });
          } else {
            await consumeWorkerProof(config, command, identity, channelHash, identityConfig, target);
            const allowed = await checkAuthorization(config.databaseUrl, config.authorityPath, identity.subject, command.request);
            verifyIdentityToken(command.token, identityConfig);
            if (!res.destroyed) reply(200, { outcome: allowed ? 'AUTHORIZATION_UNAVAILABLE' : 'AUTHORIZATION_DENIED' });
          }
        } finally {
          active -= 1;
        }
      } catch (error) {
        if (error instanceof InvalidIdentityToken || error instanceof IdentityDenied) {
          if (!res.headersSent && !res.destroyed) reply(401, { outcome: 'IDENTITY_DENIED' });
        } else {
          console.error(`Navigation worker HTTPS proof check failed: ${error.name}.`);
          if (!res.headersSent && !res.destroyed) reply(503, { outcome: 'TEMPORARY_UNAVAILABLE' });
        }
      }
    });
    browserServer.maxConnections = MAX_CONNECTIONS;
    browserServer.requestTimeout = REQUEST_TIMEOUT_MS;
    browserServer.headersTimeout = REQUEST_TIMEOUT_MS;
    browserServer.keepAliveTimeout = REQUEST_TIMEOUT_MS;
    browserServer.on('clientError', (_error, socket) => socket.destroy());
  }
  const server = tls.createServer({
    key, cert, ca, requestCert: true, rejectUnauthorized: true,
    minVersion: 'TLSv1.2', handshakeTimeout: REQUEST_TIMEOUT_MS,
  }, (socket) => {
    const deadline = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
    deadline.unref();
    socket.once('close', () => clearTimeout(deadline));
    socket.on('error', () => console.error('Navigation worker connection failed.'));
    if (!socket.authorized || !fingerprintMatches(socket.getPeerCertificate(), clientFingerprint)) {
      console.error('Navigation worker rejected an unrecognized client identity.');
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
        if (newline !== input.length - 1) throw new Error('Unexpected trailing data.');
        command = JSON.parse(input.subarray(0, newline).toString('utf8'));
      } catch {
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (!validateCommand(command)) {
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (command.operation === 'challenge' || command.operation === 'prove') {
        socket.end('{"outcome":"IDENTITY_DENIED"}\n');
        return;
      }
      if (command.operation === 'registerLease' || command.operation === 'authorizeMasterRow') {
        socket.end(identityKey ? '{"outcome":"IDENTITY_DENIED"}\n' : '{"outcome":"IDENTITY_VERIFICATION_UNAVAILABLE"}\n');
        return;
      }
      if (command.operation !== 'status') {
        console.error('Navigation worker rejected an unsupported operation.');
        socket.end('{"outcome":"TEMPORARY_UNAVAILABLE"}\n');
        return;
      }
      if (active >= MAX_ACTIVE_REQUESTS) {
        socket.end('{"outcome":"BUSY"}\n');
        return;
      }
      active += 1;
      try {
        const result = await checkStatus(config.databaseUrl, config.authorityPath);
        if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`);
      } catch (error) {
        console.error(`Navigation worker status failed: ${error.name}.`);
        if (!socket.destroyed) socket.end('{"outcome":"TEMPORARY_UNAVAILABLE"}\n');
      } finally {
        active -= 1;
      }
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('tlsClientError', () => console.error('Navigation worker rejected a TLS connection.'));
  await new Promise((resolve, reject) => {
    const startupError = (error) => reject(error);
    server.once('error', startupError);
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', startupError);
      resolve();
    });
  });
  server.on('error', () => {
    console.error('Navigation worker listener failed.');
    if (server.listening) server.close();
  });
  if (browserServer) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        browserServer.once('error', onError);
        browserServer.listen(config.browserPort, config.browserListenAddress || '127.0.0.1', () => {
          browserServer.off('error', onError);
          resolve();
        });
      });
    } catch (error) {
      server.close();
      throw error;
    }
    browserServer.on('error', () => {
      console.error('Navigation worker HTTPS listener failed.');
      if (browserServer.listening) browserServer.close();
      if (server.listening) server.close();
    });
    server.once('close', () => { if (browserServer.listening) browserServer.close(); });
    server.browserServer = browserServer;
  }
  return server;
}
