import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import tls from 'node:tls';
import {
  validIdentitySetting,
  verifyGenerationBoundIdentityToken,
} from './tokens.js';

const MAX_RESPONSE_BYTES = 8192;
const REQUEST_TIMEOUT_MS = 3000;
const ID = /^[A-Za-z0-9._:-]{1,255}$/;
const REVISION = /^[0-9a-f]{64}$/;

export class IndependentPersonnelError extends Error {
  constructor(reason, cause) {
    super(`Independent personnel ${reason}.`, cause ? { cause } : undefined);
    this.name = 'IndependentPersonnelError';
    this.reason = reason;
  }
}

function isPem(value) {
  return (typeof value === 'string' && value.length > 0) || (Buffer.isBuffer(value) && value.length > 0);
}

function parseResponse(body, request) {
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new IndependentPersonnelError('invalid response', error);
    }
    throw error;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'principal,requestId,revision,roles,sessionId,sessionStatus,status'
    || value.requestId !== request.requestId || value.principal !== request.principal
    || value.sessionId !== request.sessionId || typeof value.revision !== 'string' || !REVISION.test(value.revision)
    || !['active', 'blocked'].includes(value.status)
    || !['active', 'revoked'].includes(value.sessionStatus)
    || !Array.isArray(value.roles) || value.roles.length > 64) {
    throw new IndependentPersonnelError('invalid response');
  }
  const seen = new Set();
  const roles = value.roles.map((assignment) => {
    if (!assignment || typeof assignment !== 'object' || Array.isArray(assignment)
      || Object.keys(assignment).sort().join(',') !== 'role,scope'
      || typeof assignment.role !== 'string' || !ID.test(assignment.role)
      || !(assignment.scope === null || (typeof assignment.scope === 'string' && ID.test(assignment.scope)))) {
      throw new IndependentPersonnelError('invalid response');
    }
    const key = JSON.stringify([assignment.role, assignment.scope]);
    if (seen.has(key)) throw new IndependentPersonnelError('invalid response');
    seen.add(key);
    return Object.freeze({ role: assignment.role, scope: assignment.scope });
  });
  if (value.status !== 'active' || value.sessionStatus !== 'active') {
    throw new IndependentPersonnelError('denied');
  }
  return Object.freeze({
    principal: value.principal,
    sessionId: value.sessionId,
    revision: value.revision,
    roles: Object.freeze(roles),
  });
}

// Identity state is not an authorization grant or a fence against later revocation.
export function createIndependentPersonnelClient({ endpoint, ca, cert, key, serverFingerprint, identity }) {
  let url;
  try {
    url = new URL(endpoint);
  } catch (error) {
    if (error instanceof TypeError) throw new IndependentPersonnelError('invalid configuration', error);
    throw error;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/v1/personnel/status'
    || !isPem(ca) || !isPem(cert) || !isPem(key)
    || typeof serverFingerprint !== 'string' || !REVISION.test(serverFingerprint)
    || !identity || !validIdentitySetting(identity.issuer) || !validIdentitySetting(identity.audience)
    || !validIdentitySetting(identity.keyId) || typeof identity.expectedGeneration !== 'string'
    || !REVISION.test(identity.expectedGeneration)
    || identity.publicKey?.type !== 'public' || identity.publicKey.asymmetricKeyType !== 'rsa'
    || !Number.isInteger(identity.publicKey.asymmetricKeyDetails?.modulusLength)
    || identity.publicKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new IndependentPersonnelError('invalid configuration');
  }
  const expectedFingerprint = Buffer.from(serverFingerprint, 'hex');
  const tokenConfig = {
    publicKey: identity.publicKey,
    keyId: identity.keyId,
    issuer: identity.issuer,
    audience: identity.audience,
    expectedGeneration: identity.expectedGeneration,
    requireConfirmation: true,
  };

  return Object.freeze({
    async verify(token) {
      const verified = verifyGenerationBoundIdentityToken(token, tokenConfig);
      if (!ID.test(verified.subject)) throw new IndependentPersonnelError('invalid identity');
      const request = {
        requestId: randomBytes(32).toString('hex'),
        principal: verified.subject,
        sessionId: verified.sessionId,
      };
      const payload = JSON.stringify(request);
      return new Promise((resolve, reject) => {
        let settled = false;
        let timer;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value);
        };
        const outgoing = https.request(url, {
          method: 'POST', ca, cert, key, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
          checkServerIdentity(host, certificate) {
            const error = tls.checkServerIdentity(host, certificate);
            if (error) return error;
            if (!certificate.raw || !timingSafeEqual(
              createHash('sha256').update(certificate.raw).digest(), expectedFingerprint,
            )) return new IndependentPersonnelError('server identity mismatch');
            return undefined;
          },
        }, (response) => {
          if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json') {
            finish(new IndependentPersonnelError('unavailable'));
            response.destroy();
            return;
          }
          const chunks = [];
          let size = 0;
          response.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              finish(new IndependentPersonnelError('invalid response'));
              response.destroy();
            } else {
              chunks.push(chunk);
            }
          });
          response.once('error', (error) => finish(new IndependentPersonnelError('unavailable', error)));
          response.once('aborted', () => finish(new IndependentPersonnelError('unavailable')));
          response.once('end', () => {
            try {
              const personnel = parseResponse(Buffer.concat(chunks), request);
              verifyGenerationBoundIdentityToken(token, tokenConfig);
              finish(null, personnel);
            } catch (error) {
              finish(error);
            }
          });
        });
        timer = setTimeout(() => outgoing.destroy(new IndependentPersonnelError('unavailable')), REQUEST_TIMEOUT_MS);
        outgoing.once('error', (error) => {
          finish(error instanceof IndependentPersonnelError ? error : new IndependentPersonnelError('unavailable', error));
        });
        try {
          outgoing.end(payload);
        } catch (error) {
          finish(new IndependentPersonnelError('unavailable', error));
          outgoing.destroy();
        }
      });
    },
  });
}
