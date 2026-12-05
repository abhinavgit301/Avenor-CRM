import { createPublicKey, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import jwt from 'jsonwebtoken';

export const MAX_IDENTITY_LIFETIME_SECONDS = 60;
export const NAVIGATION_DELEGATION_PURPOSE = 'navigation-delegation';
const CLOCK_ERROR_BOUND_MS = 2000;

export class InvalidIdentityToken extends Error {
  constructor() {
    super('Invalid identity token.');
    this.name = 'InvalidIdentityToken';
  }
}

export function validIdentitySetting(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

export async function loadIdentityPublicKey(path) {
  const pem = await readFile(path, 'utf8');
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n/.test(pem)) throw new Error('An RSA public key is required.');
  const key = createPublicKey(pem);
  if (key.type !== 'public' || key.asymmetricKeyType !== 'rsa'
    || !Number.isInteger(key.asymmetricKeyDetails?.modulusLength)
    || key.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('An RSA public key of at least 2048 bits is required.');
  }
  return key;
}

export function verifyIdentityToken(token, { publicKey, keyId, issuer, audience, requireConfirmation = false }) {
  return verifyToken(token, { publicKey, keyId, issuer, audience, requireConfirmation }, null);
}

export function verifyGenerationBoundIdentityToken(token, config) {
  // The expected generation must come from the trusted controller, not the token or request.
  if (!config || !validGeneration(config.expectedGeneration)) {
    throw new InvalidIdentityToken();
  }
  return verifyToken(token, config, config.expectedGeneration);
}

export function signGenerationBoundDelegation(
  { subject, sessionId, thumbprint, assertionExpiresAt, sessionExpiresAt },
  { privateKey, keyId, issuer, audience, expectedGeneration },
) {
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  if (!validGeneration(expectedGeneration)
    || ![subject, keyId, issuer, audience].every(validIdentitySetting)
    || !validBrowserId(sessionId) || !validBrowserId(thumbprint)
    || !Number.isSafeInteger(assertionExpiresAt) || !Number.isSafeInteger(sessionExpiresAt)
    || assertionExpiresAt <= now + 4 || sessionExpiresAt <= now + 4
    || privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'rsa'
    || !Number.isInteger(privateKey.asymmetricKeyDetails?.modulusLength)
    || privateKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('Invalid generation-bound delegation parameters.');
  }
  const tokenId = randomUUID();
  const expiresAt = Math.min(now + MAX_IDENTITY_LIFETIME_SECONDS, assertionExpiresAt, sessionExpiresAt);
  const token = jwt.sign({
    iss: issuer, aud: audience, sub: subject, iat: now, exp: expiresAt, jti: tokenId,
    sid: sessionId, cnf: { jkt: thumbprint }, purpose: NAVIGATION_DELEGATION_PURPOSE,
    generation: expectedGeneration,
  }, privateKey, { algorithm: 'RS256', keyid: keyId });
  if (Buffer.byteLength(token, 'utf8') > 2048) throw new Error('Generation-bound delegation is too large.');
  return { token, tokenId, expiresAt };
}

function validGeneration(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function verifyToken(token, { publicKey, keyId, issuer, audience, requireConfirmation = false }, generation) {
  if (typeof token !== 'string' || Buffer.byteLength(token, 'utf8') > 2048) throw new InvalidIdentityToken();
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || !decoded.header || decoded.header.alg !== 'RS256'
    || decoded.header.typ !== 'JWT' || decoded.header.kid !== keyId
    || Object.keys(decoded.header).some((key) => !['alg', 'typ', 'kid'].includes(key))) {
    throw new InvalidIdentityToken();
  }

  let claims;
  try {
    claims = jwt.verify(token, publicKey, { algorithms: ['RS256'], issuer, audience });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) throw new InvalidIdentityToken();
    throw error;
  }
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  if (!claims || typeof claims !== 'object'
    || Object.keys(claims).some((key) => ![
      'iss', 'aud', 'sub', 'iat', 'exp', 'jti', ...(requireConfirmation ? ['sid', 'cnf', 'purpose'] : []),
      ...(generation === null ? [] : ['generation']),
    ].includes(key))
    || claims.iss !== issuer || claims.aud !== audience
    || (generation !== null && claims.generation !== generation)
    || !validIdentitySetting(claims.sub)
    || typeof claims.jti !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claims.jti)
    || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
    || claims.iat > now || claims.exp <= now || claims.exp <= claims.iat
    || claims.exp - claims.iat > MAX_IDENTITY_LIFETIME_SECONDS
    || (generation !== null && (claims.iat * 1000 > nowMs - CLOCK_ERROR_BOUND_MS
      || claims.exp * 1000 <= nowMs + CLOCK_ERROR_BOUND_MS))
    || (requireConfirmation && (claims.purpose !== NAVIGATION_DELEGATION_PURPOSE || !validBrowserId(claims.sid)
      || !claims.cnf || typeof claims.cnf !== 'object' || Array.isArray(claims.cnf)
      || Object.keys(claims.cnf).join(',') !== 'jkt' || !validBrowserId(claims.cnf.jkt)))) {
    throw new InvalidIdentityToken();
  }
  return {
    subject: claims.sub, expiresAt: claims.exp, tokenId: claims.jti,
    ...(requireConfirmation ? { sessionId: claims.sid, thumbprint: claims.cnf.jkt } : {}),
    ...(generation === null ? {} : { generation }),
  };
}

export function validBrowserId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value;
}
