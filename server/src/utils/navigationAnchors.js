import { createHash, createHmac } from 'node:crypto';

const CONTEXT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANCHOR = /^[A-Za-z0-9_-]{43}$/;

// Internal primitives only; callers must verify authorization, provenance, freshness and incarnation.
export function deriveNavigationAnchor(key, contextId, ordinal) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32
    || typeof contextId !== 'string' || !CONTEXT_ID.test(contextId)
    || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= 100000) {
    throw new Error('Invalid navigation anchor parameters.');
  }
  return createHmac('sha256', key)
    .update(`navigation-context-anchor:v1:${contextId.toLowerCase()}:${ordinal}`, 'ascii')
    .digest('base64url');
}

export function hashNavigationAnchor(anchor) {
  if (typeof anchor !== 'string' || !ANCHOR.test(anchor)
    || Buffer.from(anchor, 'base64url').toString('base64url') !== anchor) {
    throw new Error('Invalid navigation anchor.');
  }
  return createHash('sha256').update(anchor, 'ascii').digest('hex');
}
