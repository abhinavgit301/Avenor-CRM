import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { startBrowserIngress } from './browserIngress.js';

try {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  const credentialPath = (name, fallback) => directory ? path.join(directory, name) : fallback;
  const databaseFile = credentialPath('database-url', process.env.NAVIGATION_BROWSER_DATABASE_URL_FILE);
  const databaseUrl = databaseFile
    ? (await readFile(databaseFile, 'utf8')).trim()
    : process.env.NAVIGATION_BROWSER_DATABASE_URL;
  const server = await startBrowserIngress({
    port: Number(process.env.NAVIGATION_BROWSER_PORT),
    listenAddress: process.env.NAVIGATION_BROWSER_BIND_ADDRESS || '127.0.0.1',
    databaseUrl,
    tlsKeyPath: credentialPath('tls-key', process.env.NAVIGATION_BROWSER_TLS_KEY),
    certPath: process.env.NAVIGATION_BROWSER_TLS_CERT,
    allowedOrigin: process.env.NAVIGATION_BROWSER_ALLOWED_ORIGIN,
    sessionIssuer: process.env.NAVIGATION_SESSION_ISSUER,
    sessionAudience: process.env.NAVIGATION_SESSION_AUDIENCE,
  });
  console.log(`READY ${server.address().port}`);
} catch (error) {
  console.error(`Browser ingress failed to start: ${error.name}.`);
  process.exitCode = 1;
}
