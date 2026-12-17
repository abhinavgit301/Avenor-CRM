import jwt from 'jsonwebtoken';
import { prisma } from '../config/prisma.js';
import { loadAuthUser } from '../utils/authUserCache.js';
import { isAuthSessionActive, requestAuthToken } from '../utils/authSessions.js';
import { resolveCcmScopeIds, resolveGmCcmIds } from '../utils/gmScope.js';
import { getJwtSecret } from './securityMiddleware.js';

function normalizeRole(role) {
  const value = String(role || '').toUpperCase();

  if (value === 'ADMIN') return 'Admin';
  if (value === 'GM') return 'GM';
  if (value === 'CCM') return 'CCM';
  if (value === 'CRE') return 'CRE';
  if (value === 'FREE_SERVICE_CRE' || value === 'FREE-SERVICE CRE') return 'FREE_SERVICE_CRE';

  return value;
}

export async function authMiddleware(req, res, next) {
  const token = requestAuthToken(req);

  if (!token) {
    return res.status(401).json({ message: 'Authentication required.' });
  }

  const secret = getJwtSecret();
  let decoded;
  try {
    decoded = jwt.verify(token, secret);
  } catch (_error) {
    return res.status(401).json({ message: 'Token is invalid or expired.' });
  }
  try {
    if (!await isAuthSessionActive(decoded)) {
      return res.status(401).json({ message: 'Session is invalid or expired.' });
    }
  } catch (error) {
    console.error(`Authentication session verification failed: ${error.name}.`);
    return res.status(503).json({ message: 'Session verification is unavailable.' });
  }
  try {
    const user = await loadAuthUser(decoded.sub, () => prisma.user.findUnique({
      where: { id: decoded.sub },
    }));

    if (!user) {
      return res.status(401).json({ message: 'User not found.' });
    }

    if (user.status !== 'active') {
      return res.status(401).json({ message: 'Account is inactive.' });
    }

    const normalizedRole = normalizeRole(user.role);
    const allowedCcmIds = normalizedRole === 'GM'
      ? await resolveGmCcmIds({ ...user, role: normalizedRole }, prisma)
      : normalizedRole === 'CCM'
        ? await resolveCcmScopeIds({ ...user, role: normalizedRole }, prisma)
        : undefined;

    req.user = {
      ...user,
      role: normalizedRole,
      ...(allowedCcmIds ? { allowedCcmIds } : {}),
    };
    req.authClaims = { sub: decoded.sub, jti: decoded.jti, exp: decoded.exp };

    return next();
  } catch (_error) {
    return res.status(401).json({ message: 'Token is invalid or expired.' });
  }
}

export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const userRole = normalizeRole(req.user.role);
    const allowed = allowedRoles.map((role) => normalizeRole(role));

    if (!allowed.includes(userRole)) {
      return res.status(403).json({ message: 'You do not have permission to access this area.' });
    }

    return next();
  };
}
