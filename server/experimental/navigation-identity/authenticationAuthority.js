import { createHash, createPrivateKey, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import tls from 'node:tls';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { DUMMY_PASSWORD_HASH } from '../../src/utils/passwordAuth.js';
import { MAX_ACTIVE_REQUESTS, MAX_CONNECTIONS, MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS } from '../navigation-worker/protocol.js';
import { validIdentitySetting } from './tokens.js';

async function authenticate(connectionString, identifier, password) {
  const client = new pg.Client({
    connectionString, application_name: 'navigation-authentication-authority',
    connectionTimeoutMillis: 2000, query_timeout: 3000,
  });
  try {
    await client.connect();
    const found = await client.query(`
      SELECT id, password, status FROM public.users
      WHERE username = $1 OR email = $1 LIMIT 2
    `, [identifier]);
    const user = found.rowCount === 1 ? found.rows[0] : null;
    const hash = user?.status === 'active' ? user.password : DUMMY_PASSWORD_HASH;
    const matches = await bcrypt.compare(password, hash);
    if (found.rowCount > 1) throw new Error('Ambiguous login identifier.');
    if (!matches || !user || user.status !== 'active') return null;
    const current = await client.query(`
      SELECT id FROM public.users WHERE id = $1 AND status = 'active' AND password = $2
    `, [user.id, user.password]);
    if (current.rowCount !== 1 || !validIdentitySetting(current.rows[0].id)) return null;
    return current.rows[0].id;
  } finally {
    await client.end();
  }
}

export async function startAuthenticationAuthority(config) {
  if (config.allowUnsafeBearer !== true) {
    throw new Error('Legacy bearer authentication authority is disabled.');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535
    || typeof config.databaseUrl !== 'string' || !config.databaseUrl
    || !/^[0-9a-f]{64}$/.test(config.clientFingerprint)
    || ![config.signingKeyId, config.issuer, config.audience].every(validIdentitySetting)) {
    throw new Error('Authentication authority configuration is incomplete.');
  }
  const [tlsKey, cert, ca, signingPem] = await Promise.all([
    readFile(config.tlsKeyPath), readFile(config.certPath), readFile(config.caPath), readFile(config.signingKeyPath),
  ]);
  const signingKey = createPrivateKey(signingPem);
  if (signingKey.type !== 'private' || signingKey.asymmetricKeyType !== 'rsa'
    || !Number.isInteger(signingKey.asymmetricKeyDetails?.modulusLength)
    || signingKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('An RSA signing key of at least 2048 bits is required.');
  }
  const expectedClient = Buffer.from(config.clientFingerprint, 'hex');
  let active = 0;
  const server = tls.createServer({
    key: tlsKey, cert, ca, requestCert: true, rejectUnauthorized: true,
    minVersion: 'TLSv1.2', handshakeTimeout: REQUEST_TIMEOUT_MS,
  }, (socket) => {
    const deadline = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
    deadline.unref();
    socket.once('close', () => clearTimeout(deadline));
    socket.on('error', () => console.error('Navigation authentication authority connection failed.'));
    const certificate = socket.getPeerCertificate();
    if (!socket.authorized || !certificate.raw
      || !timingSafeEqual(createHash('sha256').update(certificate.raw).digest(), expectedClient)) {
      console.error('Navigation authentication authority rejected a client identity.');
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
      let request;
      try {
        if (newline !== input.length - 1) throw new SyntaxError('Unexpected trailing data.');
        request = JSON.parse(input.subarray(0, newline).toString('utf8'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (!request || typeof request !== 'object' || Array.isArray(request)
        || Object.keys(request).sort().join(',') !== 'identifier,operation,password'
        || request.operation !== 'authenticate'
        || typeof request.identifier !== 'string' || !request.identifier.trim()
        || Buffer.byteLength(request.identifier, 'utf8') > 255 || request.identifier.includes('\u0000')
        || typeof request.password !== 'string' || !request.password
        || Buffer.byteLength(request.password, 'utf8') > 1024) {
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (active >= MAX_ACTIVE_REQUESTS) {
        socket.end('{"outcome":"BUSY"}\n');
        return;
      }
      active += 1;
      try {
        const subject = await authenticate(config.databaseUrl, request.identifier.trim().toLowerCase(), request.password);
        if (!subject) {
          if (!socket.destroyed) socket.end('{"outcome":"AUTHENTICATION_DENIED"}\n');
          return;
        }
        if (socket.destroyed) return;
        const now = Math.floor(Date.now() / 1000);
        const assertion = jwt.sign({
          iss: config.issuer, aud: config.audience, sub: subject,
          iat: now, exp: now + 30, jti: randomUUID(),
        }, signingKey, { algorithm: 'RS256', keyid: config.signingKeyId });
        socket.end(`${JSON.stringify({ outcome: 'AUTHENTICATED', assertion })}\n`);
      } catch (error) {
        console.error(`Navigation authentication authority failed: ${error.name}.`);
        if (!socket.destroyed) socket.end('{"outcome":"TEMPORARY_UNAVAILABLE"}\n');
      } finally {
        active -= 1;
      }
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('tlsClientError', () => console.error('Navigation authentication authority rejected a TLS connection.'));
  await new Promise((resolve, reject) => {
    const startupError = (error) => reject(error);
    server.once('error', startupError);
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', startupError);
      resolve();
    });
  });
  server.on('error', () => {
    console.error('Navigation authentication authority listener failed.');
    if (server.listening) server.close();
  });
  return server;
}
