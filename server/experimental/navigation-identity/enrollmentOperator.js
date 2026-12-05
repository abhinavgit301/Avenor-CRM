import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { validIdentitySetting } from './tokens.js';

const [action, userId, credentialId] = process.argv.slice(2);
if (!['grant', 'revoke'].includes(action) || !validIdentitySetting(userId)
  || (action === 'grant' && credentialId !== undefined)
  || (action === 'revoke' && (typeof credentialId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(credentialId)))
  || !process.env.NAVIGATION_ENROLLMENT_OPERATOR_DATABASE_URL_FILE) {
  console.error('Usage: enrollmentOperator.js grant USER_ID | revoke USER_ID CREDENTIAL_ID; operator database URL file is required.');
  process.exitCode = 1;
} else {
  let client;
  let transaction = false;
  try {
    const connectionString = (await readFile(process.env.NAVIGATION_ENROLLMENT_OPERATOR_DATABASE_URL_FILE, 'utf8')).trim();
    if (!connectionString) throw new Error('Empty operator database URL.');
    client = new pg.Client({ connectionString, connectionTimeoutMillis: 2000, query_timeout: 3000 });
    await client.connect();
    await client.query('BEGIN');
    transaction = true;
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const user = await client.query(
      `SELECT id FROM public.users WHERE id = $1 ${action === 'grant' ? "AND status = 'active'" : ''} FOR UPDATE`,
      [userId],
    );
    if (user.rowCount !== 1) throw new Error('User is unavailable or inactive.');
    if (action === 'grant') {
      const code = randomBytes(32).toString('base64url');
      const codeHash = createHash('sha256').update(code).digest('hex');
      await client.query('DELETE FROM public.navigation_browser_enrollment_grants WHERE "userId" = $1', [userId]);
      await client.query(`
        INSERT INTO public.navigation_browser_enrollment_grants ("codeHash", "userId", "expiresAt")
        VALUES ($1, $2, clock_timestamp() + interval '10 minutes')
      `, [codeHash, userId]);
      await client.query('COMMIT');
      transaction = false;
      console.log(code);
    } else {
      const result = await client.query(`
        UPDATE public.navigation_browser_credentials SET "revokedAt" = clock_timestamp()
        WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
      `, [credentialId, userId]);
      if (result.rowCount !== 1) throw new Error('Active credential not found.');
      await client.query('COMMIT');
      transaction = false;
      console.log('REVOKED');
    }
  } catch (error) {
    console.error(`Enrollment operator failed: ${error.name}.`);
    process.exitCode = 1;
  } finally {
    if (client && transaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        console.error('Enrollment operator rollback could not be confirmed.');
        process.exitCode = 1;
      }
    }
    if (client) await client.end();
  }
}
