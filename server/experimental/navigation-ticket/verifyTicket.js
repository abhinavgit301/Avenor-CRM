import jwt from 'jsonwebtoken';
import {
  CLOCK_ERROR_BOUND_MS, MAX_TICKET_BYTES, MAX_TICKET_LIFETIME_SECONDS, validTicketBinding, validTicketKey,
} from './ticketCore.js';

export class InvalidOperationTicket extends Error {
  constructor() {
    super('Invalid operation ticket.');
    this.name = 'InvalidOperationTicket';
  }
}

// Expected binding and key status must come from trusted, current server-side state.
export function verifyOperationTicket(ticket, expected, key) {
  if (!validTicketBinding(expected) || !validTicketKey(key, 'public')
    || !['active', 'verify-only'].includes(key.status) || key.generation !== expected.generation
    || typeof ticket !== 'string' || Buffer.byteLength(ticket, 'utf8') > MAX_TICKET_BYTES) {
    throw new InvalidOperationTicket();
  }
  const decoded = jwt.decode(ticket, { complete: true });
  if (!decoded || !decoded.header || decoded.header.alg !== 'RS256' || decoded.header.typ !== 'JWT'
    || decoded.header.kid !== key.keyId
    || Object.keys(decoded.header).some((name) => !['alg', 'typ', 'kid'].includes(name))) {
    throw new InvalidOperationTicket();
  }
  let claims;
  try {
    claims = jwt.verify(ticket, key.publicKey, { algorithms: ['RS256'] });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) throw new InvalidOperationTicket();
    throw error;
  }
  const nowMs = Date.now();
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)
    || Object.keys(claims).sort().join(',') !==
      'exp,fingerprint,generation,iat,operation,operationId,operationVersion,principal,sessionId,version'
    || claims.version !== 1 || typeof claims.operationId !== 'string' || !/^[0-9a-f]{64}$/.test(claims.operationId)
    || !validTicketBinding(claims)
    || ['generation', 'principal', 'sessionId', 'operation', 'operationVersion', 'fingerprint']
      .some((name) => claims[name] !== expected[name])
    || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
    || claims.iat < key.issuanceStart || claims.iat >= key.issuanceEnd
    || claims.iat * 1000 > nowMs - CLOCK_ERROR_BOUND_MS
    || claims.exp * 1000 <= nowMs + CLOCK_ERROR_BOUND_MS
    || claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TICKET_LIFETIME_SECONDS) {
    throw new InvalidOperationTicket();
  }
  return { operationId: claims.operationId, expiresAt: claims.exp };
}
