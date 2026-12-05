import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { startNavigationWorker } from './worker.js';

try {
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  const databaseUrl = credentials
    ? (await readFile(path.join(credentials, 'database-url'), 'utf8')).trim()
    : process.env.NAVIGATION_WORKER_DATABASE_URL;
  const server = await startNavigationWorker({
    databaseUrl,
    authorityPath: process.env.NAVIGATION_WORKER_AUTHORITY_PATH,
    keyPath: credentials ? path.join(credentials, 'tls-key') : process.env.NAVIGATION_WORKER_TLS_KEY,
    certPath: process.env.NAVIGATION_WORKER_TLS_CERT,
    caPath: process.env.NAVIGATION_WORKER_TLS_CA,
    clientFingerprint: process.env.NAVIGATION_WORKER_CLIENT_SHA256,
    port: Number(process.env.NAVIGATION_WORKER_PORT),
    identityKeyPath: process.env.NAVIGATION_WORKER_IDENTITY_PUBLIC_KEY,
    identityKeyId: process.env.NAVIGATION_WORKER_IDENTITY_KEY_ID,
    identityIssuer: process.env.NAVIGATION_WORKER_IDENTITY_ISSUER,
    identityAudience: process.env.NAVIGATION_WORKER_IDENTITY_AUDIENCE,
    sessionIssuer: process.env.NAVIGATION_SESSION_ISSUER,
    ...(process.env.NAVIGATION_WORKER_BROWSER_PORT ? {
      browserPort: Number(process.env.NAVIGATION_WORKER_BROWSER_PORT),
      browserOrigin: process.env.NAVIGATION_WORKER_BROWSER_ORIGIN,
      browserAllowedOrigin: process.env.NAVIGATION_WORKER_BROWSER_ALLOWED_ORIGIN,
      browserListenAddress: process.env.NAVIGATION_WORKER_BROWSER_BIND_ADDRESS,
    } : {}),
  });
  console.log(`READY ${server.address().port}`);
} catch (error) {
  console.error(`Navigation worker failed to start: ${error.name}.`);
  process.exitCode = 1;
}
