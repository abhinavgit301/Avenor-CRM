import { prisma } from '../config/prisma.js';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function requestAuthToken(req) {
  const authorization = req.headers.authorization || '';
  return req.cookies?.token || authorization.replace('Bearer ', '');
}

function validSessionClaims(claims) {
  return claims && typeof claims.sub === 'string' && claims.sub.length > 0
    && typeof claims.jti === 'string' && SESSION_ID.test(claims.jti)
    && Number.isSafeInteger(claims.exp) && claims.exp > 0;
}

export async function createAuthSession(claims) {
  if (!validSessionClaims(claims)) throw new Error('Invalid authentication session claims.');
  const inserted = await prisma.$executeRaw`
    INSERT INTO public.auth_sessions (id, "userId", "expiresAt")
    VALUES (${claims.jti}::uuid, ${claims.sub}, to_timestamp(${claims.exp}::double precision))
  `;
  if (inserted !== 1) throw new Error('Authentication session could not be created.');
}

export async function isAuthSessionActive(claims) {
  if (!validSessionClaims(claims)) return false;
  const rows = await prisma.$queryRaw`
    SELECT 1 FROM public.auth_sessions
    WHERE id = ${claims.jti}::uuid AND "userId" = ${claims.sub}
      AND "expiresAt" = to_timestamp(${claims.exp}::double precision)
      AND "expiresAt" > clock_timestamp() AND "revokedAt" IS NULL
  `;
  return rows.length === 1;
}

export async function lockActiveAuthSession(transaction, claims) {
  if (!validSessionClaims(claims)) return false;
  const rows = await transaction.$queryRaw`
    SELECT 1 FROM public.auth_sessions
    WHERE id = ${claims.jti}::uuid AND "userId" = ${claims.sub}
      AND "expiresAt" = to_timestamp(${claims.exp}::double precision)
      AND "expiresAt" > clock_timestamp() AND "revokedAt" IS NULL
    FOR SHARE
  `;
  return rows.length === 1;
}

export async function revokeAuthSession(claims) {
  if (!validSessionClaims(claims)) return false;
  const updated = await prisma.$executeRaw`
    UPDATE public.auth_sessions SET "revokedAt" = clock_timestamp()
    WHERE id = ${claims.jti}::uuid AND "userId" = ${claims.sub}
      AND "expiresAt" = to_timestamp(${claims.exp}::double precision)
      AND "expiresAt" > clock_timestamp() AND "revokedAt" IS NULL
  `;
  return updated === 1;
}

export async function cleanupExpiredAuthSessions() {
  return prisma.$executeRaw`DELETE FROM public.auth_sessions WHERE "expiresAt" <= clock_timestamp()`;
}
