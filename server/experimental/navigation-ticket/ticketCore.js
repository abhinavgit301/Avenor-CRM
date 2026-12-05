import { validBrowserId, validIdentitySetting } from '../navigation-identity/tokens.js';

export const MAX_TICKET_LIFETIME_SECONDS = 24 * 60 * 60;
export const MAX_TICKET_BYTES = 4096;
export const CLOCK_ERROR_BOUND_MS = 2000;

export function validTicketOperation(operation, version) {
  return typeof operation === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(operation)
    && Number.isSafeInteger(version) && version > 0;
}

export function validTicketBinding(binding) {
  return Boolean(binding && typeof binding === 'object' && !Array.isArray(binding)
    && typeof binding.generation === 'string' && /^[0-9a-f]{64}$/.test(binding.generation)
    && validIdentitySetting(binding.principal) && validBrowserId(binding.sessionId)
    && validTicketOperation(binding.operation, binding.operationVersion)
    && typeof binding.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(binding.fingerprint));
}

export function validTicketKey(key, type) {
  const material = type === 'private' ? key?.privateKey : key?.publicKey;
  return Boolean(key && validIdentitySetting(key.keyId)
    && typeof key.generation === 'string' && /^[0-9a-f]{64}$/.test(key.generation)
    && Number.isSafeInteger(key.issuanceStart) && key.issuanceStart >= 0
    && Number.isSafeInteger(key.issuanceEnd) && key.issuanceEnd > key.issuanceStart
    && material?.type === type && material.asymmetricKeyType === 'rsa'
    && Number.isInteger(material.asymmetricKeyDetails?.modulusLength)
    && material.asymmetricKeyDetails.modulusLength >= 3072);
}
