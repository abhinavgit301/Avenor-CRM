import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import { getJwtSecret } from '../middleware/securityMiddleware.js';
import { DUMMY_PASSWORD_HASH } from '../utils/passwordAuth.js';
import { createAuthSession, requestAuthToken, revokeAuthSession } from '../utils/authSessions.js';

function normalizeRole(role) {
  const value = String(role || '').toUpperCase();

  if (value === 'ADMIN') return 'Admin';
  if (value === 'GM') return 'GM';
  if (value === 'CCM') return 'CCM';
  if (value === 'CRE') return 'CRE';
  if (value === 'FREE_SERVICE_CRE' || value === 'FREE-SERVICE CRE') return 'FREE_SERVICE_CRE';

  return value;
}

export function createToken(user, sessionId) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: normalizeRole(user.role),
      ccmId: user.ccmId || null,
    },
    getJwtSecret(),
    {
      expiresIn: '8h',
      ...(sessionId ? { jwtid: sessionId } : {}),
    },
  );
}

export function sanitizeUser(user) {
  return {
    id: user.id,
    name: user.name,
    username: user.username || user.email?.split('@')[0] || '',
    phone: user.phone || null,
    role: normalizeRole(user.role),
    ccmId: user.ccmId,
    gmId: user.gmId || null,
    dealerCode: user.dealerCode || null,
    freeServiceEnabled: user.freeServiceEnabled === true,
    warrantyEnabled: user.warrantyEnabled === true,
    status: user.status,
  };
}

export async function login(req, res) {
  const { email, username, password } = req.body || {};
  const identifier = String(username || email || '').trim().toLowerCase();

  if (!identifier || !password) {
    return res.status(400).json({ message: 'Username and password are required.' });
  }

  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { username: identifier },
        { email: identifier },
      ],
    },
  });

  const passwordHash = user?.status === 'active' ? user.password : DUMMY_PASSWORD_HASH;
  const passwordMatches = await bcrypt.compare(String(password), passwordHash);

  if (!user || user.status !== 'active' || !passwordMatches) {
    return res.status(401).json({ message: 'Invalid email or password.' });
  }

  const sessionId = randomUUID();
  const token = createToken(user, sessionId);
  await createAuthSession(jwt.decode(token));

  res.cookie('token', token, {
    httpOnly: true,
    sameSite: 'none',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000,
  });

  return res.status(200).json({
    message: 'Login successful.',
    token,
    user: sanitizeUser(user),
  });
}

export function getCurrentUser(req, res) {
  return res.status(200).json({
    user: sanitizeUser(req.user),
  });
}

export async function logout(req, res) {
  const secret = getJwtSecret();
  let claims;
  try {
    claims = jwt.verify(requestAuthToken(req), secret);
  } catch (error) {
    if (!(error instanceof jwt.JsonWebTokenError)) throw error;
    return res.status(401).json({ message: 'Token is invalid or expired.' });
  }
  let revoked;
  try {
    revoked = await revokeAuthSession(claims);
  } catch (error) {
    console.error(`Authentication session revocation failed: ${error.name}.`);
    return res.status(503).json({ message: 'Session revocation is unavailable.' });
  }
  if (!revoked) return res.status(401).json({ message: 'Session is invalid or expired.' });
  res.clearCookie('token', {
    httpOnly: true,
    sameSite: 'none',
    secure: process.env.NODE_ENV === 'production',
  });

  return res.status(200).json({
    message: 'User logged out successfully.',
  });
}
