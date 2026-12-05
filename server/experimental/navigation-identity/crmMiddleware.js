import { createHash, createPrivateKey, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import tls from 'node:tls';
import jwt from 'jsonwebtoken';
import { authMiddleware } from '../../src/middleware/authMiddleware.js';
import { MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS } from '../navigation-worker/protocol.js';
import { validIdentitySetting } from './tokens.js';

async function requestDelegation(subject) {
  const {
    NAVIGATION_ASSERTION_SIGNING_KEY: keyPath,
    NAVIGATION_ASSERTION_KEY_ID: keyId,
    NAVIGATION_ASSERTION_ISSUER: issuer,
    NAVIGATION_ASSERTION_AUDIENCE: audience,
    NAVIGATION_ISSUER_TLS_CLIENT_KEY: tlsKeyPath,
    NAVIGATION_ISSUER_TLS_CLIENT_CERT: certPath,
    NAVIGATION_ISSUER_TLS_CA: caPath,
    NAVIGATION_ISSUER_SERVER_SHA256: fingerprint,
    NAVIGATION_ISSUER_PORT: portValue,
  } = process.env;
  const port = Number(portValue);
  if (![keyPath, keyId, issuer, audience, tlsKeyPath, certPath, caPath].every(validIdentitySetting)
    || !/^[0-9a-f]{64}$/.test(fingerprint)
    || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Navigation middleware identity configuration is incomplete.');
  }
  const [privatePem, tlsKey, cert, ca] = await Promise.all([
    readFile(keyPath), readFile(tlsKeyPath), readFile(certPath), readFile(caPath),
  ]);
  const privateKey = createPrivateKey(privatePem);
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'rsa'
    || !Number.isInteger(privateKey.asymmetricKeyDetails?.modulusLength)
    || privateKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('An RSA assertion signing key of at least 2048 bits is required.');
  }
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({
    iss: issuer, aud: audience, sub: subject, iat: now, exp: now + 30, jti: randomUUID(),
  }, privateKey, { algorithm: 'RS256', keyid: keyId });
  const request = Buffer.from(`${JSON.stringify({ operation: 'issue', identityAssertion: assertion })}\n`);
  if (request.length > MAX_MESSAGE_BYTES) throw new Error('Navigation issuer request is too large.');
  const expected = Buffer.from(fingerprint, 'hex');
  return new Promise((resolve, reject) => {
    let response = Buffer.alloc(0);
    let settled = false;
    const socket = tls.connect({
      host: '127.0.0.1', port, key: tlsKey, cert, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      checkServerIdentity(host, certificate) {
        const error = tls.checkServerIdentity(host, certificate);
        if (error) return error;
        if (!certificate.raw || !timingSafeEqual(createHash('sha256').update(certificate.raw).digest(), expected)) {
          return new Error('Unexpected navigation issuer identity.');
        }
        return undefined;
      },
    });
    const timer = setTimeout(() => finish(new Error('Navigation issuer request timed out.')), REQUEST_TIMEOUT_MS);
    function finish(error, token) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(token);
    }
    socket.once('secureConnect', () => socket.write(request));
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > MAX_MESSAGE_BYTES) return finish(new Error('Navigation issuer response is too large.'));
      const newline = response.indexOf(10);
      if (newline < 0) return;
      try {
        if (newline !== response.length - 1) throw new Error('Unexpected issuer response data.');
        const result = JSON.parse(response.subarray(0, newline).toString('utf8'));
        if (!result || Object.keys(result).sort().join(',') !== 'outcome,token'
          || result.outcome !== 'ISSUED' || typeof result.token !== 'string'
          || !result.token || Buffer.byteLength(result.token, 'utf8') > 2048) {
          throw new Error('Navigation issuer did not issue a token.');
        }
        finish(null, result.token);
      } catch {
        finish(new Error('Navigation issuer rejected the request or returned an invalid response.'));
      }
    });
    socket.once('error', () => finish(new Error('Navigation issuer is unavailable.')));
    socket.once('close', () => finish(new Error('Navigation issuer closed without a response.')));
  });
}

export async function navigationDelegationMiddleware(req, res, next) {
  let authenticated = false;
  let subject;
  await authMiddleware(req, res, () => {
    authenticated = true;
    subject = req.user?.id;
  });
  if (!authenticated) return undefined;
  if (!validIdentitySetting(subject)) {
    console.error('Navigation middleware received an invalid authenticated subject.');
    return res.status(503).json({ message: 'Navigation identity is unavailable.' });
  }
  try {
    const token = await requestDelegation(subject);
    res.locals.navigationDelegationToken = token;
  } catch (error) {
    console.error(`Navigation middleware identity request failed: ${error.name}.`);
    return res.status(503).json({ message: 'Navigation identity is unavailable.' });
  }
  return next();
}
