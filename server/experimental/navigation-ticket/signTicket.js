import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { MAX_TICKET_BYTES, MAX_TICKET_LIFETIME_SECONDS, validTicketBinding, validTicketKey } from './ticketCore.js';

// This primitive does not authenticate requests or authorize operations.
export function signOperationTicket(binding, key, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  if (!validTicketBinding(binding) || !validTicketKey(key, 'private')
    || key.status !== 'active' || key.generation !== binding.generation
    || now < key.issuanceStart || now >= key.issuanceEnd
    || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 5 || ttlSeconds > MAX_TICKET_LIFETIME_SECONDS) {
    throw new Error('Invalid operation ticket parameters.');
  }
  const operationId = randomBytes(32).toString('hex');
  const ticket = jwt.sign({
    version: 1, operationId, generation: binding.generation, principal: binding.principal,
    sessionId: binding.sessionId, operation: binding.operation, operationVersion: binding.operationVersion,
    fingerprint: binding.fingerprint, iat: now, exp: now + ttlSeconds,
  }, key.privateKey, { algorithm: 'RS256', keyid: key.keyId });
  if (Buffer.byteLength(ticket, 'utf8') > MAX_TICKET_BYTES) throw new Error('Operation ticket is too large.');
  return { ticket, operationId };
}
