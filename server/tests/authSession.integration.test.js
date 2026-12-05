import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const directory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const password = process.env.NAVIGATION_REPLAY_LAB_PASSWORD;
const enabled = Boolean(port && cluster && directory && password);

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    cookie(name, value) { assert.equal(name, 'token'); this.token = value; return this; },
    clearCookie(name) { assert.equal(name, 'token'); this.cleared = true; return this; },
  };
}

test('CRM session revocation rejects subsequent use and fails closed on store errors', {
  skip: !enabled, timeout: 60000,
}, async () => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  assert.match(port, /^\d{1,5}$/);
  const config = {
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_lab', password,
    ssl: false, connectionTimeoutMillis: 5000,
  };
  const admin = new pg.Client(config);
  let prisma;
  let originalFindFirst;
  let originalFindUnique;
  let originalError;
  try {
    await admin.connect();
    const identity = await admin.query(`
      SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
             current_setting('data_directory') AS directory, pg_is_in_recovery() AS standby,
             host(inet_server_addr()) AS address
    `);
    assert.equal(identity.rows[0].database, 'postgres');
    assert.equal(identity.rows[0].cluster, cluster);
    assert.equal(path.resolve(identity.rows[0].directory), path.resolve(directory));
    assert.equal(identity.rows[0].standby, false);
    assert.equal(identity.rows[0].address, '127.0.0.1');
    const existing = await admin.query(`
      SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    `);
    assert.equal(existing.rows[0].count, 0);
    await admin.query('CREATE TABLE public.users (id text PRIMARY KEY)');
    await admin.query("INSERT INTO public.users VALUES ('synthetic-user')");
    await admin.query(await readFile(new URL('../prisma/migrations/20261206000000_auth_sessions/migration.sql', import.meta.url), 'utf8'));
    const runtimePassword = randomUUID();
    await admin.query(`CREATE ROLE crm_session_runtime LOGIN PASSWORD '${runtimePassword}'`);
    await admin.query('GRANT USAGE ON SCHEMA public TO crm_session_runtime');
    await admin.query('GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_sessions TO crm_session_runtime');

    const url = new URL('postgresql://127.0.0.1/postgres');
    url.port = port;
    url.username = 'crm_session_runtime';
    url.password = runtimePassword;
    process.env.DATABASE_URL = url.toString();
    process.env.JWT_SECRET = 'synthetic-auth-session-secret-at-least-32-characters';
    ({ prisma } = await import('../src/config/prisma.js'));
    const { login, logout, createToken } = await import('../src/controllers/authController.js');
    const { authMiddleware } = await import('../src/middleware/authMiddleware.js');
    const { cleanupExpiredAuthSessions, lockActiveAuthSession } = await import('../src/utils/authSessions.js');
    const user = {
      id: 'synthetic-user', username: 'synthetic', email: null, name: 'Synthetic',
      password: await bcrypt.hash('synthetic-password', 10), role: 'CRE', status: 'active', ccmId: 'test-ccm',
    };
    originalFindFirst = prisma.user.findFirst;
    originalFindUnique = prisma.user.findUnique;
    prisma.user.findFirst = async () => user;
    prisma.user.findUnique = async () => user;
    const authenticate = async (token) => {
      const res = response();
      let accepted = false;
      await authMiddleware({ headers: { authorization: `Bearer ${token}` }, cookies: {} }, res, () => { accepted = true; });
      return { accepted, status: res.statusCode };
    };
    const loginResponse = response();
    await login({ body: { username: 'synthetic', password: 'synthetic-password' } }, loginResponse);
    assert.equal(loginResponse.statusCode, 200);
    const token = loginResponse.token;
    assert.deepEqual(await authenticate(token), { accepted: true, status: 200 });
    assert.equal(await prisma.$transaction((transaction) => lockActiveAuthSession(transaction, jwt.decode(token))), true);
    assert.deepEqual(await authenticate(createToken(user)), { accepted: false, status: 401 });
    assert.deepEqual(await authenticate(createToken(user, randomUUID())), { accepted: false, status: 401 });
    assert.deepEqual(await authenticate(`${token}x`), { accepted: false, status: 401 });

    const logoutResponses = [response(), response()];
    await Promise.all(logoutResponses.map((res) =>
      logout({ headers: { authorization: `Bearer ${token}` }, cookies: {} }, res)));
    assert.deepEqual(logoutResponses.map((res) => res.statusCode).sort(), [200, 401]);
    assert.equal(logoutResponses.find((res) => res.statusCode === 200).cleared, true);
    const results = await Promise.all(Array.from({ length: 20 }, () => authenticate(token)));
    assert.ok(results.every((result) => !result.accepted && result.status === 401));
    const repeatedLogout = response();
    await logout({ headers: { authorization: `Bearer ${token}` }, cookies: {} }, repeatedLogout);
    assert.equal(repeatedLogout.statusCode, 401);

    const expired = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: -1, jwtid: randomUUID() });
    const expiredClaims = jwt.decode(expired);
    await admin.query('INSERT INTO public.auth_sessions (id, "userId", "expiresAt") VALUES ($1, $2, to_timestamp($3))',
      [expiredClaims.jti, user.id, expiredClaims.exp]);
    assert.deepEqual(await authenticate(expired), { accepted: false, status: 401 });
    assert.equal(await cleanupExpiredAuthSessions(), 1);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.auth_sessions')).rows[0].count, 1);

    const second = response();
    await login({ body: { username: 'synthetic', password: 'synthetic-password' } }, second);
    await admin.query('ALTER TABLE public.auth_sessions RENAME TO auth_sessions_hidden');
    originalError = console.error;
    console.error = () => {};
    assert.deepEqual(await authenticate(second.token), { accepted: false, status: 503 });
    const unavailableLogout = response();
    await logout({ headers: { authorization: `Bearer ${second.token}` }, cookies: {} }, unavailableLogout);
    assert.equal(unavailableLogout.statusCode, 503);
    assert.notEqual(unavailableLogout.cleared, true);
    const unavailableLogin = response();
    await assert.rejects(login({ body: { username: 'synthetic', password: 'synthetic-password' } }, unavailableLogin));
    assert.equal(unavailableLogin.token, undefined);
    await admin.query('ALTER TABLE public.auth_sessions_hidden RENAME TO auth_sessions');
  } finally {
    if (originalError) console.error = originalError;
    if (prisma) {
      if (originalFindFirst) prisma.user.findFirst = originalFindFirst;
      if (originalFindUnique) prisma.user.findUnique = originalFindUnique;
      await prisma.$disconnect();
    }
    await admin.end();
  }
});
