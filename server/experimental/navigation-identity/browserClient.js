export function createBrowserCredentialClient(authorityOrigin, credentialId, privateKey, publicKey) {
  const origin = new URL(authorityOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== authorityOrigin
    || !/^[A-Za-z0-9_-]{16,128}$/.test(credentialId)
    || privateKey?.type !== 'private' || privateKey.extractable
    || privateKey.algorithm.name !== 'ECDSA' || privateKey.algorithm.namedCurve !== 'P-256') {
    throw new Error('Invalid browser credential configuration.');
  }
  async function post(path, body) {
    const response = await fetch(`${authorityOrigin}${path}`, {
      method: 'POST', credentials: 'include', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(`Authority rejected request: ${result.outcome}`);
    return result;
  }
  async function proof(purpose, challenge) {
    const message = new TextEncoder().encode(`navigation-browser-v1\n${purpose}\n${challenge}`);
    const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, message));
    return btoa(String.fromCharCode(...signature)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }
  async function digest(value) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  async function keyThumbprint() {
    if (publicKey?.type !== 'public' || publicKey.algorithm.name !== 'ECDSA'
      || publicKey.algorithm.namedCurve !== 'P-256') throw new Error('A P-256 public key is required.');
    const exported = await crypto.subtle.exportKey('jwk', publicKey);
    const canonical = JSON.stringify({ crv: exported.crv, kty: exported.kty, x: exported.x, y: exported.y });
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }
  async function authenticatedRequest(path) {
    const { challenge } = await post('/session/challenge', {});
    return post(path, { challenge, signature: await proof(path.slice(1), challenge) });
  }
  function canonicalWorkerRequest(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid worker request.');
    const keys = Object.keys(request).sort().join(',');
    if (keys === 'operation,ttlMs' && request.operation === 'registerLease'
      && Number.isSafeInteger(request.ttlMs) && request.ttlMs >= 1 && request.ttlMs <= 900000) {
      return JSON.stringify({ operation: request.operation, ttlMs: request.ttlMs });
    }
    if (keys === 'contextId,operation,rowId' && request.operation === 'authorizeMasterRow'
      && typeof request.contextId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.contextId)
      && typeof request.rowId === 'string' && request.rowId.length > 0
      && new TextEncoder().encode(request.rowId).length <= 1024 && !request.rowId.includes('\u0000')) {
      return JSON.stringify({ operation: request.operation, contextId: request.contextId, rowId: request.rowId });
    }
    throw new Error('Invalid worker request.');
  }
  return {
    async enroll(identifier, password, code) {
      if (publicKey?.type !== 'public' || publicKey.algorithm.name !== 'ECDSA'
        || publicKey.algorithm.namedCurve !== 'P-256') throw new Error('A P-256 public key is required.');
      if (typeof identifier !== 'string' || typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
        throw new Error('Invalid enrollment request.');
      }
      const exported = await crypto.subtle.exportKey('jwk', publicKey);
      const jwk = { crv: exported.crv, kty: exported.kty, x: exported.x, y: exported.y };
      const canonical = JSON.stringify(jwk);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
      const thumbprint = btoa(String.fromCharCode(...hash)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      const codeHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))),
        (byte) => byte.toString(16).padStart(2, '0')).join('');
      const { challenge } = await post('/challenge', {});
      return post('/enroll', {
        identifier, password, code, credentialId, publicKey: jwk, challenge,
        signature: await proof(`enroll\n${thumbprint}\n${identifier.trim().toLowerCase()}\n${credentialId}\n${codeHash}`, challenge),
      });
    },
    async login(identifier, password) {
      const { challenge } = await post('/challenge', {});
      return post('/login', { identifier, password, credentialId, challenge, signature: await proof('login', challenge) });
    },
    async issue(issuerOrigin, audience, identityAssertion) {
      const issuer = new URL(issuerOrigin);
      if (issuer.protocol !== 'https:' || issuer.origin !== issuerOrigin || issuer.username || issuer.password
        || typeof audience !== 'string' || !audience || /[\u0000-\u001f\u007f]/.test(audience)
        || typeof identityAssertion !== 'string' || !identityAssertion || identityAssertion.length > 2048) {
        throw new Error('Invalid issuer request.');
      }
      const send = async (target, body) => {
        const response = await fetch(`${issuerOrigin}${target}`, {
          method: 'POST', credentials: 'include', redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(`Issuer rejected request: ${result.outcome}`);
        return result;
      };
      const { sessionId } = await authenticatedRequest('/session');
      const thumbprint = await keyThumbprint();
      const { challenge } = await send('/navigation/challenge', { operation: 'challenge', sessionId, audience });
      const timestamp = Math.floor(Date.now() / 1000);
      const bodyHash = await digest(JSON.stringify({ identityAssertion, sessionId }));
      const target = `${issuerOrigin}/navigation/issue`;
      const message = ['navigation-issuer-proof-v1', 'POST', target, bodyHash, audience,
        sessionId, challenge, String(timestamp), thumbprint].join('\n');
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(message),
      ));
      const signature = btoa(String.fromCharCode(...signatureBytes))
        .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      return send('/navigation/issue', {
        operation: 'issue', sessionId, challenge, identityAssertion, method: 'POST',
        target, bodyHash, audience, timestamp, signature,
      });
    },
    async workerRequest(workerOrigin, audience, token, request) {
      const worker = new URL(workerOrigin);
      if (worker.protocol !== 'https:' || worker.origin !== workerOrigin || worker.username || worker.password
        || typeof audience !== 'string' || !audience || /[\u0000-\u001f\u007f]/.test(audience)
        || typeof token !== 'string' || !token || token.length > 2048) throw new Error('Invalid worker configuration.');
      const canonical = canonicalWorkerRequest(request);
      let claims;
      try {
        const parts = token.split('.');
        if (parts.length !== 3) throw new Error('Invalid token.');
        claims = JSON.parse(atob(parts[1].replaceAll('-', '+').replaceAll('_', '/')));
      } catch {
        throw new Error('Invalid worker delegation token.');
      }
      const thumbprint = await keyThumbprint();
      if (claims.aud !== audience || claims.cnf?.jkt !== thumbprint
        || typeof claims.jti !== 'string' || !/^[0-9a-f-]{36}$/i.test(claims.jti)
        || typeof claims.sid !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(claims.sid)) {
        throw new Error('Invalid worker delegation binding.');
      }
      const send = async (target, body) => {
        const response = await fetch(`${workerOrigin}${target}`, {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(`Worker rejected request: ${result.outcome}`);
        return result;
      };
      const challenge = await send('/navigation/challenge', { operation: 'challenge', token, request });
      if (challenge.outcome !== 'CHALLENGE' || !/^[A-Za-z0-9_-]{43}$/.test(challenge.challenge)
        || !/^[a-f0-9]{64}$/.test(challenge.channelBinding)) throw new Error('Invalid worker challenge.');
      const timestamp = Math.floor(Date.now() / 1000);
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      const message = ['navigation-worker-https-proof-v1', 'POST', `${workerOrigin}/navigation/prove`,
        audience, request.operation, await digest(canonical), await digest(token), claims.jti, claims.sid,
        challenge.challenge, nonce, String(timestamp), challenge.channelBinding, thumbprint].join('\n');
      const bytes = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(message),
      ));
      const signature = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      return send('/navigation/prove', {
        operation: 'prove', token, request, challenge: challenge.challenge, timestamp, nonce, signature,
      });
    },
    session() { return authenticatedRequest('/session'); },
    logout() { return authenticatedRequest('/logout'); },
  };
}
