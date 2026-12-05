import { createHash, verify } from 'node:crypto';
import { MAX_MESSAGE_BYTES } from '../navigation-worker/protocol.js';
import { validTicketOperation } from '../navigation-ticket/ticketCore.js';
import { validBrowserId, validIdentitySetting } from './tokens.js';

export class InvalidOperationProof extends Error {
  constructor() {
    super('Invalid operation proof.');
    this.name = 'InvalidOperationProof';
  }
}

function isHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isTarget(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.href === value && !url.username && !url.password && !value.includes('#');
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

function challengeFields(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
    || Object.keys(binding).sort().join(',') !==
      'audience,challenge,channelHash,fingerprint,generation,operation,operationVersion,principal,purpose,sessionId,target,thumbprint,tokenHash'
    || !isHash(binding.generation)
    || !['worker', 'executor'].includes(binding.purpose)
    || !validIdentitySetting(binding.audience) || !binding.audience.isWellFormed()
    || !validIdentitySetting(binding.principal) || !binding.principal.isWellFormed()
    || !validBrowserId(binding.sessionId) || !validBrowserId(binding.thumbprint)
    || !validTicketOperation(binding.operation, binding.operationVersion)
    || !isHash(binding.fingerprint) || !isHash(binding.tokenHash) || !isHash(binding.channelHash)
    || !validBrowserId(binding.challenge) || !isTarget(binding.target)) {
    throw new InvalidOperationProof();
  }
  return [
    binding.generation, binding.purpose, binding.audience,
    binding.principal, binding.sessionId, binding.thumbprint, binding.operation,
    binding.operationVersion, binding.fingerprint, binding.tokenHash, binding.target,
    binding.channelHash, binding.challenge,
  ];
}

function boundedMessage(fields) {
  const message = Buffer.from(JSON.stringify(fields), 'utf8');
  if (message.length > MAX_MESSAGE_BYTES) throw new InvalidOperationProof();
  return message;
}

// All expected bindings must come from verified credentials, request and connection state.
export function operationChallengeFingerprint(binding) {
  const message = boundedMessage(['navigation-operation-challenge-v1', ...challengeFields(binding)]);
  return createHash('sha256').update(message).digest('hex');
}

export function operationProofMessage(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)
    || Object.keys(binding).sort().join(',') !==
      'audience,challenge,channelHash,fingerprint,generation,nonce,operation,operationVersion,principal,purpose,sessionId,target,thumbprint,timestamp,tokenHash'
    || !validBrowserId(binding.nonce)
    || !Number.isSafeInteger(binding.timestamp) || binding.timestamp <= 0) {
    throw new InvalidOperationProof();
  }
  const { nonce, timestamp, ...challengeBinding } = binding;
  return boundedMessage(['navigation-operation-proof-v1', ...challengeFields(challengeBinding), nonce, timestamp]);
}

export function verifyOperationProof(binding, signature, publicKey) {
  const message = operationProofMessage(binding);
  if (publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ec'
    || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    throw new InvalidOperationProof();
  }
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) throw new InvalidOperationProof();
  const jwk = publicKey.export({ format: 'jwk' });
  const thumbprint = createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest('base64url');
  if (thumbprint !== binding.thumbprint
    || !verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, bytes)) {
    throw new InvalidOperationProof();
  }
}
