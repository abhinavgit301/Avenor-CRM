import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { startIdentityIssuer } from './issuer.js';

try {
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  const databaseUrl = credentials
    ? (await readFile(path.join(credentials, 'database-url'), 'utf8')).trim()
    : process.env.NAVIGATION_ISSUER_DATABASE_URL;
  const server = await startIdentityIssuer({
    port: Number(process.env.NAVIGATION_ISSUER_PORT),
    databaseUrl,
    tlsKeyPath: credentials ? path.join(credentials, 'tls-key') : process.env.NAVIGATION_ISSUER_TLS_KEY,
    certPath: process.env.NAVIGATION_ISSUER_TLS_CERT,
    caPath: process.env.NAVIGATION_ISSUER_TLS_CA,
    clientFingerprint: process.env.NAVIGATION_ISSUER_CLIENT_SHA256,
    assertionKeyPath: process.env.NAVIGATION_ASSERTION_PUBLIC_KEY,
    assertionKeyId: process.env.NAVIGATION_ASSERTION_KEY_ID,
    assertionIssuer: process.env.NAVIGATION_ASSERTION_ISSUER,
    assertionAudience: process.env.NAVIGATION_ASSERTION_AUDIENCE,
    signingKeyPath: credentials ? path.join(credentials, 'signing-key') : process.env.NAVIGATION_ISSUER_SIGNING_KEY,
    signingKeyId: process.env.NAVIGATION_ISSUER_KEY_ID,
    issuer: process.env.NAVIGATION_ISSUER_NAME,
    audience: process.env.NAVIGATION_ISSUER_AUDIENCE,
    sessionIssuer: process.env.NAVIGATION_SESSION_ISSUER,
    ...(process.env.NAVIGATION_ISSUER_BROWSER_PORT ? {
      browserPort: Number(process.env.NAVIGATION_ISSUER_BROWSER_PORT),
      browserListenAddress: process.env.NAVIGATION_ISSUER_BROWSER_BIND_ADDRESS,
      browserIssuerOrigin: process.env.NAVIGATION_ISSUER_BROWSER_ORIGIN,
      browserAllowedOrigin: process.env.NAVIGATION_ISSUER_BROWSER_ALLOWED_ORIGIN,
    } : {}),
  });
  console.log(`READY ${server.address().port}`);
} catch (error) {
  console.error(`Navigation identity issuer failed to start: ${error.name}.`);
  process.exitCode = 1;
}
