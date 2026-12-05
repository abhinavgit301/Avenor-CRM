import { createHash, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import tls from 'node:tls';

const MAX_RESPONSE_BYTES = 8192;
const MAX_REQUEST_BYTES = 16384;
const TIMEOUT_MS = 3000;

export class NavigationProofClientError extends Error {
  constructor(reason, cause) {
    super(`Navigation proof service ${reason}.`, cause ? { cause } : undefined);
    this.name = 'NavigationProofClientError';
    this.reason = reason;
  }
}

function isPem(value) {
  return (typeof value === 'string' && value.length > 0) || (Buffer.isBuffer(value) && value.length > 0);
}

export function createNavigationProofClient({ endpoint, ca, cert, key, serverFingerprint }) {
  let url;
  try {
    url = new URL(endpoint);
  } catch (error) {
    if (error instanceof TypeError) throw new NavigationProofClientError('invalid configuration', error);
    throw error;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/' || !isPem(ca) || !isPem(cert) || !isPem(key)
    || typeof serverFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(serverFingerprint)) {
    throw new NavigationProofClientError('invalid configuration');
  }
  const expectedFingerprint = Buffer.from(serverFingerprint, 'hex');

  function request(path, body) {
    const payload = JSON.stringify(body);
    if (typeof payload !== 'string' || Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
      return Promise.reject(new NavigationProofClientError('invalid request'));
    }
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
      const outgoing = https.request(new URL(path, url), {
        method: 'POST', ca, cert, key, agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        checkServerIdentity(host, certificate) {
          const error = tls.checkServerIdentity(host, certificate);
          if (error) return error;
          if (!certificate.raw || !timingSafeEqual(
            createHash('sha256').update(certificate.raw).digest(), expectedFingerprint,
          )) return new NavigationProofClientError('server identity mismatch');
          return undefined;
        },
      }, (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            finish(new NavigationProofClientError('invalid response'));
            response.destroy();
          } else chunks.push(chunk);
        });
        response.once('error', (error) => finish(new NavigationProofClientError('unavailable', error)));
        response.once('aborted', () => finish(new NavigationProofClientError('unavailable')));
        response.once('end', () => {
          try {
            if (response.headers['content-type'] !== 'application/json') {
              throw new NavigationProofClientError('invalid response');
            }
            const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
            if (response.statusCode === 403 && result?.outcome === 'DENIED'
              && Object.keys(result).length === 1) throw new NavigationProofClientError('denied');
            if (response.statusCode !== 200 || !result || typeof result !== 'object' || Array.isArray(result)) {
              throw new NavigationProofClientError('unavailable');
            }
            if (path === '/v1/proofs/challenge') {
              if (Object.keys(result).sort().join(',') !== 'challenge,expiresAt,outcome'
                || result.outcome !== 'CHALLENGE' || typeof result.challenge !== 'string'
                || !/^[A-Za-z0-9_-]{43}$/.test(result.challenge)
                || !Number.isSafeInteger(result.expiresAt)) throw new NavigationProofClientError('invalid response');
              finish(null, { challenge: result.challenge, expiresAt: result.expiresAt });
            } else {
              const expected = path === '/v1/proofs/bind' ? 'BOUND' : 'RESERVED';
              if (Object.keys(result).join(',') !== 'outcome' || result.outcome !== expected) {
                throw new NavigationProofClientError('invalid response');
              }
              finish(null);
            }
          } catch (error) {
            if (error instanceof SyntaxError || error instanceof TypeError) {
              finish(new NavigationProofClientError('invalid response', error));
            } else finish(error);
          }
        });
      });
      timer = setTimeout(() => outgoing.destroy(new NavigationProofClientError('unavailable')), TIMEOUT_MS);
      outgoing.once('error', (error) => finish(
        error instanceof NavigationProofClientError ? error : new NavigationProofClientError('unavailable', error),
      ));
      outgoing.end(payload);
    });
  }
  return Object.freeze({
    issueChallenge(body) { return request('/v1/proofs/challenge', body); },
    reserve(body) { return request('/v1/proofs/reserve', body); },
    bind(body) { return request('/v1/proofs/bind', body); },
  });
}
