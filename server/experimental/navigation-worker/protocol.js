export const MAX_MESSAGE_BYTES = 4096;
export const REQUEST_TIMEOUT_MS = 6000;
export const MAX_ACTIVE_REQUESTS = 2;
export const MAX_CONNECTIONS = 8;

export function canonicalWorkerRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort().join(',');
  if (keys === 'operation,ttlMs' && value.operation === 'registerLease'
    && Number.isSafeInteger(value.ttlMs) && value.ttlMs >= 1 && value.ttlMs <= 900000) {
    return JSON.stringify({ operation: value.operation, ttlMs: value.ttlMs });
  }
  if (keys === 'contextId,operation,rowId' && value.operation === 'authorizeMasterRow'
    && typeof value.contextId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.contextId)
    && typeof value.rowId === 'string' && value.rowId.length > 0
    && Buffer.byteLength(value.rowId, 'utf8') <= 1024 && !value.rowId.includes('\u0000')) {
    return JSON.stringify({ operation: value.operation, contextId: value.contextId, rowId: value.rowId });
  }
  return null;
}

export function validateCommand(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (value.operation === 'status') return keys.length === 1 && keys[0] === 'operation';
  if (value.operation === 'challenge' || value.operation === 'prove') {
    const expected = value.operation === 'challenge'
      ? 'operation,request,token' : 'challenge,operation,request,signature,timestamp,token';
    return keys.join(',') === expected
      && typeof value.token === 'string' && value.token.length > 0 && value.token.length <= 2048
      && canonicalWorkerRequest(value.request) !== null
      && (value.operation === 'challenge'
        || (typeof value.challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.challenge)
          && typeof value.signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(value.signature)
          && Number.isSafeInteger(value.timestamp)));
  }
  if (value.operation === 'registerLease') {
    return keys.length === 3 && keys[0] === 'operation' && keys[1] === 'token' && keys[2] === 'ttlMs'
      && typeof value.token === 'string' && value.token.length > 0 && value.token.length <= 2048
      && Number.isSafeInteger(value.ttlMs) && value.ttlMs >= 1 && value.ttlMs <= 900000;
  }
  if (value.operation === 'authorizeMasterRow') {
    return keys.length === 4 && keys[0] === 'contextId' && keys[1] === 'operation'
      && keys[2] === 'rowId' && keys[3] === 'token'
      && typeof value.token === 'string' && value.token.length > 0 && value.token.length <= 2048
      && typeof value.contextId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.contextId)
      && typeof value.rowId === 'string' && value.rowId.length > 0
      && Buffer.byteLength(value.rowId, 'utf8') <= 1024 && !value.rowId.includes('\u0000');
  }
  return false;
}

export function validateResponse(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 1
    && ['DISABLED', 'IDENTITY_VERIFICATION_UNAVAILABLE', 'IDENTITY_DENIED', 'AUTHORIZATION_UNAVAILABLE', 'AUTHORIZATION_DENIED',
      'INVALID_REQUEST', 'BUSY', 'TEMPORARY_UNAVAILABLE'].includes(value.outcome);
}
