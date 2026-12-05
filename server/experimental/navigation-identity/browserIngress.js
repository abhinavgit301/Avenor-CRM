import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import bcrypt from 'bcrypt';
import pg from 'pg';
import { DUMMY_PASSWORD_HASH } from '../../src/utils/passwordAuth.js';
import { validIdentitySetting } from './tokens.js';

const CHALLENGE_MS = 30 * 1000;
const WINDOW_MS = 60 * 1000;
const MAX_STATE = 10000;
const MAX_REQUEST = 4096;
const COOKIE = '__Host-navigation-session';

function randomId() {
  return randomBytes(32).toString('base64url');
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === keys;
}

function sessionCookie(req) {
  const cookies = (req.headers.cookie || '').split(';').map((part) => part.trim());
  const matches = cookies.filter((part) => part.startsWith(`${COOKIE}=`));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

async function databaseQuery(url, text, params) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000, query_timeout: 3000 });
  try {
    await client.connect();
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}

function verifyProof(publicKey, purpose, challenge, signature) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  const key = createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return false;
  return verify('sha256', Buffer.from(`navigation-browser-v1\n${purpose}\n${challenge}`),
    { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
}

function enrolledPublicKey(jwk) {
  if (!exactKeys(jwk, 'crv,kty,x,y') || jwk.kty !== 'EC' || jwk.crv !== 'P-256'
    || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) || !/^[A-Za-z0-9_-]{43}$/.test(jwk.y)
    || Buffer.from(jwk.x, 'base64url').toString('base64url') !== jwk.x
    || Buffer.from(jwk.y, 'base64url').toString('base64url') !== jwk.y) {
    return null;
  }
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
    return {
      pem: key.export({ type: 'spki', format: 'pem' }),
      thumbprint: createHash('sha256').update(canonical).digest('base64url'),
    };
  } catch (error) {
    if (error instanceof TypeError || error.code === 'ERR_CRYPTO_INVALID_JWK') return null;
    throw error;
  }
}

async function consumeEnrollment(url, user, code, credentialId, key) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000, query_timeout: 3000 });
  let transaction = false;
  try {
    await client.connect();
    await client.query('BEGIN');
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const current = await client.query(
      "SELECT id FROM public.users WHERE id = $1 AND status = 'active' AND password = $2 FOR UPDATE",
      [user.id, user.password],
    );
    if (current.rowCount !== 1) return false;
    const grant = await client.query(`
      DELETE FROM public.navigation_browser_enrollment_grants
      WHERE "codeHash" = $1 AND "userId" = $2 AND "expiresAt" > clock_timestamp()
      RETURNING "userId"
    `, [createHash('sha256').update(code).digest('hex'), user.id]);
    if (grant.rowCount !== 1) return false;
    const inserted = await client.query(`
      INSERT INTO public.navigation_browser_credentials (id, "userId", "publicKey", "thumbprint")
      VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING
    `, [credentialId, user.id, key.pem, key.thumbprint]);
    if (inserted.rowCount !== 1) return false;
    await client.query('COMMIT');
    transaction = false;
    return true;
  } finally {
    if (transaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        console.error('Browser enrollment rollback could not be confirmed.');
      }
    }
    await client.end();
  }
}

async function createSession(url, user, credentialId, credential, sessionId, cookieHash, oldCookieHash, issuer, audience) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000, query_timeout: 3000 });
  let transaction = false;
  try {
    await client.connect();
    await client.query('BEGIN');
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [1312905555, 2]);
    const count = await client.query('SELECT count(*)::int AS count FROM public.navigation_browser_sessions');
    if (count.rows[0].count >= MAX_STATE) throw new Error('Browser session store is full.');
    const currentUser = await client.query(`
      SELECT id FROM public.users WHERE id = $1 AND status = 'active' AND password = $2 FOR SHARE
    `, [user.id, user.password]);
    if (currentUser.rowCount !== 1) return false;
    const currentKey = await client.query(`
      SELECT id FROM public.navigation_browser_credentials
      WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
        AND "publicKey" = $3 AND "thumbprint" = $4 FOR SHARE
    `, [credentialId, user.id, credential.publicKey, credential.thumbprint]);
    if (currentKey.rowCount !== 1) return false;
    if (oldCookieHash) {
      await client.query(`
        UPDATE public.navigation_browser_sessions SET "revokedAt" = clock_timestamp()
        WHERE "cookieHash" = $1 AND "revokedAt" IS NULL
      `, [oldCookieHash]);
    }
    await client.query(`
      INSERT INTO public.navigation_browser_sessions
        (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'navigation-delegation', clock_timestamp() + interval '5 minutes')
    `, [sessionId, cookieHash, user.id, credentialId, credential.thumbprint,
      createHash('sha256').update(credential.publicKey).digest('hex'), issuer, audience]);
    await client.query('COMMIT');
    transaction = false;
    return true;
  } finally {
    if (transaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        console.error('Browser session rollback could not be confirmed.');
      }
    }
    await client.end();
  }
}

async function findSession(config, cookie) {
  if (!cookie) return null;
  const result = await databaseQuery(config.databaseUrl, `
    SELECT s.id, s."userId", c."publicKey", s."keyHash"
    FROM public.navigation_browser_sessions s
    JOIN public.users u ON u.id = s."userId"
    JOIN public.navigation_browser_credentials c ON c.id = s."credentialId" AND c."userId" = u.id
    WHERE s."cookieHash" = $1 AND s."revokedAt" IS NULL AND s."expiresAt" > clock_timestamp()
      AND u.status = 'active' AND c."revokedAt" IS NULL AND c."thumbprint" = s."thumbprint"
      AND s.issuer = $2 AND s.audience = $3 AND s.purpose = 'navigation-delegation'
  `, [createHash('sha256').update(cookie).digest('hex'), config.sessionIssuer, config.sessionAudience]);
  if (result.rowCount !== 1) return null;
  const session = result.rows[0];
  if (createHash('sha256').update(session.publicKey).digest('hex') !== session.keyHash) return null;
  return session;
}

export async function startBrowserIngress(config) {
  let allowedOrigin;
  try {
    const parsed = new URL(config.allowedOrigin);
    if (parsed.protocol !== 'https:' || parsed.origin !== config.allowedOrigin || parsed.username || parsed.password) {
      throw new Error('Invalid origin.');
    }
    allowedOrigin = parsed.origin;
  } catch {
    throw new Error('A single exact HTTPS browser origin is required.');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535
    || typeof config.databaseUrl !== 'string' || !config.databaseUrl
    || ![config.sessionIssuer, config.sessionAudience].every(validIdentitySetting)
    || !isIP(config.listenAddress || '127.0.0.1')) {
    throw new Error('Browser ingress configuration is incomplete.');
  }
  const [key, cert] = await Promise.all([readFile(config.tlsKeyPath), readFile(config.certPath)]);
  const challenges = new Map();
  const rates = new Map();
  let active = 0;

  function prune(map, now) {
    for (const [id, value] of map) if (value.expiresAt <= now) map.delete(id);
  }

  function admit(bucket, now, limit) {
    const existing = rates.get(bucket);
    if (existing && existing.expiresAt > now) {
      existing.count += 1;
      return existing.count <= limit;
    }
    prune(rates, now);
    if (rates.size >= MAX_STATE) return false;
    rates.set(bucket, { count: 1, expiresAt: now + WINDOW_MS });
    return true;
  }

  function reply(res, status, body, headers = {}) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
      ...headers,
    });
    res.end(JSON.stringify(body));
  }

  const server = https.createServer({ key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 6000 }, async (req, res) => {
    res.on('error', () => console.error('Browser ingress response failed.'));
    if (req.headers.origin !== allowedOrigin) {
      res.writeHead(403, { 'Cache-Control': 'no-store', Vary: 'Origin' });
      res.end();
      return;
    }
    if (req.method === 'OPTIONS') {
      if (req.headers['access-control-request-method'] !== 'POST'
        || (req.headers['access-control-request-headers'] || '').toLowerCase() !== 'content-type') {
        reply(res, 403, { outcome: 'DENIED' });
        return;
      }
      reply(res, 204, {}, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'content-type' });
      return;
    }
    if (req.method !== 'POST' || !['/challenge', '/login', '/enroll', '/session/challenge', '/session', '/logout'].includes(req.url)
      || req.headers['content-type'] !== 'application/json') {
      reply(res, 400, { outcome: 'INVALID_REQUEST' });
      return;
    }
    const now = Date.now();
    if (!admit(`ip:${req.socket.remoteAddress}`, now, 60)) {
      reply(res, 429, { outcome: 'RATE_LIMITED' });
      return;
    }
    let chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_REQUEST) {
          reply(res, 413, { outcome: 'INVALID_REQUEST' });
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        reply(res, 400, { outcome: 'INVALID_REQUEST' });
        return;
      } finally {
        chunks = [];
      }
      prune(challenges, now);
      if (req.url === '/challenge' || req.url === '/session/challenge') {
        if (!exactKeys(body, '') || challenges.size >= MAX_STATE) {
          reply(res, 503, { outcome: 'TEMPORARY_UNAVAILABLE' });
          return;
        }
        const sessionId = req.url === '/session/challenge' ? sessionCookie(req) : null;
        if (req.url === '/session/challenge' && !(await findSession(config, sessionId))) {
          reply(res, 401, { outcome: 'DENIED' });
          return;
        }
        const challenge = randomId();
        challenges.set(challenge, { sessionId, expiresAt: Date.now() + CHALLENGE_MS });
        reply(res, 200, { challenge });
        return;
      }
      if (req.url === '/login' || req.url === '/enroll') {
        const enrolling = req.url === '/enroll';
        if (!exactKeys(body, enrolling
          ? 'challenge,code,credentialId,identifier,password,publicKey,signature'
          : 'challenge,credentialId,identifier,password,signature')
          || typeof body.identifier !== 'string' || !body.identifier.trim()
          || Buffer.byteLength(body.identifier, 'utf8') > 255 || body.identifier.includes('\u0000')
          || typeof body.password !== 'string' || !body.password || Buffer.byteLength(body.password, 'utf8') > 1024
          || typeof body.credentialId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(body.credentialId)
          || typeof body.challenge !== 'string'
          || (enrolling && (typeof body.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.code)))) {
          reply(res, 400, { outcome: 'INVALID_REQUEST' });
          return;
        }
        const identifier = body.identifier.trim().toLowerCase();
        const bucket = createHash('sha256').update(identifier).digest('hex');
        if (!admit(`account:${bucket}`, now, 5) || active >= 2) {
          reply(res, 429, { outcome: 'RATE_LIMITED' });
          return;
        }
        const challenge = challenges.get(body.challenge);
        challenges.delete(body.challenge);
        if (!challenge || challenge.sessionId !== null || challenge.expiresAt <= Date.now()) {
          reply(res, 401, { outcome: 'DENIED' });
          return;
        }
        active += 1;
        try {
          const users = await databaseQuery(config.databaseUrl, `
            SELECT id, password, status FROM public.users WHERE username = $1 OR email = $1 LIMIT 2
          `, [identifier]);
          const user = users.rowCount === 1 ? users.rows[0] : null;
          const valid = await bcrypt.compare(body.password, user?.status === 'active' ? user.password : DUMMY_PASSWORD_HASH);
          if (!valid || !user || user.status !== 'active') {
            reply(res, 401, { outcome: 'DENIED' });
            return;
          }
          if (enrolling) {
            const key = enrolledPublicKey(body.publicKey);
            const codeHash = createHash('sha256').update(body.code).digest('hex');
            const purpose = key && `enroll\n${key.thumbprint}\n${identifier}\n${body.credentialId}\n${codeHash}`;
            if (!key || !verifyProof(key.pem, purpose, body.challenge, body.signature)
              || !(await consumeEnrollment(config.databaseUrl, user, body.code, body.credentialId, key))) {
              reply(res, 401, { outcome: 'DENIED' });
              return;
            }
            if (!res.destroyed) reply(res, 200, { outcome: 'ENROLLED' });
            return;
          }
          const credentials = await databaseQuery(config.databaseUrl, `
            SELECT c."publicKey", c."thumbprint" FROM public.navigation_browser_credentials c
            JOIN public.users u ON u.id = c."userId"
            WHERE c.id = $1 AND c."userId" = $2 AND c."revokedAt" IS NULL
              AND u.status = 'active' AND u.password = $3
          `, [body.credentialId, user.id, user.password]);
          if (credentials.rowCount !== 1 || !verifyProof(credentials.rows[0].publicKey, 'login', body.challenge, body.signature)) {
            reply(res, 401, { outcome: 'DENIED' });
            return;
          }
          if (res.destroyed) return;
          const oldCookie = sessionCookie(req);
          const sessionId = randomId();
          const publicId = randomId();
          if (!(await createSession(config.databaseUrl, user, body.credentialId, credentials.rows[0], publicId,
            createHash('sha256').update(sessionId).digest('hex'),
            oldCookie ? createHash('sha256').update(oldCookie).digest('hex') : null,
            config.sessionIssuer, config.sessionAudience))) {
            reply(res, 401, { outcome: 'DENIED' });
            return;
          }
          if (res.destroyed) return;
          reply(res, 200, { outcome: 'AUTHENTICATED', sessionId: publicId }, {
            'Set-Cookie': `${COOKIE}=${sessionId}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300`,
          });
        } finally {
          active -= 1;
        }
        return;
      }
      if (!exactKeys(body, 'challenge,signature') || typeof body.challenge !== 'string') {
        reply(res, 400, { outcome: 'INVALID_REQUEST' });
        return;
      }
      const sessionId = sessionCookie(req);
      const challenge = challenges.get(body.challenge);
      challenges.delete(body.challenge);
      if (!sessionId || !challenge
        || challenge.sessionId !== sessionId || challenge.expiresAt <= Date.now()) {
        reply(res, 401, { outcome: 'DENIED' });
        return;
      }
      const session = await findSession(config, sessionId);
      if (!session) {
        reply(res, 401, { outcome: 'DENIED' });
        return;
      }
      if (!verifyProof(session.publicKey, req.url.slice(1), body.challenge, body.signature)) {
        reply(res, 401, { outcome: 'DENIED' });
        return;
      }
      if (req.url === '/logout') {
        const revoked = await databaseQuery(config.databaseUrl, `
          UPDATE public.navigation_browser_sessions SET "revokedAt" = clock_timestamp()
          WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
            AND "expiresAt" > clock_timestamp()
        `, [session.id, session.userId]);
        if (revoked.rowCount !== 1) {
          reply(res, 401, { outcome: 'DENIED' });
          return;
        }
        reply(res, 200, { outcome: 'LOGGED_OUT' }, {
          'Set-Cookie': `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
        });
      } else {
        reply(res, 200, { outcome: 'AUTHENTICATED', sessionId: session.id });
      }
    } catch (error) {
      console.error(`Browser ingress failed: ${error.name}.`);
      if (!res.headersSent && !res.destroyed) reply(res, 503, { outcome: 'TEMPORARY_UNAVAILABLE' });
    }
  });
  server.maxConnections = 32;
  server.requestTimeout = 6000;
  server.headersTimeout = 6000;
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.listenAddress || '127.0.0.1', resolve);
  });
  server.on('error', () => {
    console.error('Browser ingress listener failed.');
    if (server.listening) server.close();
  });
  return server;
}
