import { createHash } from 'node:crypto';
import { MAX_MESSAGE_BYTES } from '../navigation-worker/protocol.js';
import { validTicketOperation } from './ticketCore.js';

const MAX_DEPTH = 16;

function bounded(value) {
  if (Buffer.byteLength(value, 'utf8') > MAX_MESSAGE_BYTES) throw new Error('Operation request is too large.');
  return value;
}

function canonicalJson(value, depth, ancestors) {
  if (depth > MAX_DEPTH) throw new Error('Operation request is too deeply nested.');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new Error('Operation request contains an invalid number.');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new Error('Operation request contains invalid Unicode.');
    return bounded(JSON.stringify(value));
  }
  if (!value || typeof value !== 'object' || ancestors.has(value)) {
    throw new Error('Operation request contains a non-JSON value.');
  }

  ancestors.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Object.getOwnPropertySymbols(value).length) throw new Error('Operation request contains a non-JSON property.');
    if (Array.isArray(value)) {
      if (Object.keys(descriptors).length !== value.length + 1) {
        throw new Error('Operation request contains an invalid array.');
      }
      const items = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = descriptors[index];
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
          throw new Error('Operation request contains an invalid array.');
        }
        items.push(canonicalJson(descriptor.value, depth + 1, ancestors));
        bounded(items.join(','));
      }
      return bounded(`[${items.join(',')}]`);
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      throw new Error('Operation request contains a non-JSON object.');
    }
    const entries = [];
    for (const key of Object.keys(descriptors).sort()) {
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || !key.isWellFormed()) {
        throw new Error('Operation request contains a non-JSON property.');
      }
      entries.push(`${bounded(JSON.stringify(key))}:${canonicalJson(descriptor.value, depth + 1, ancestors)}`);
      bounded(entries.join(','));
    }
    return bounded(`{${entries.join(',')}}`);
  } finally {
    ancestors.delete(value);
  }
}

// This only binds bytes to a ticket; it does not validate or authorize the operation.
export function fingerprintOperationRequest(operation, operationVersion, body) {
  if (!validTicketOperation(operation, operationVersion)
    || !body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid operation request.');
  }
  const canonical = canonicalJson({ operation, operationVersion, body }, 0, new Set());
  return createHash('sha256').update('navigation-operation-request:v1\n', 'utf8').update(canonical, 'utf8').digest('hex');
}
