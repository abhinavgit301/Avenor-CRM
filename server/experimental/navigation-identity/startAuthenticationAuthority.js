import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { startAuthenticationAuthority } from './authenticationAuthority.js';

try {
  const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY;
  const credentialPath = (name, fallback) => credentialsDirectory ? path.join(credentialsDirectory, name) : fallback;
  const databaseFile = credentialPath('database-url', process.env.NAVIGATION_AUTHORITY_DATABASE_URL_FILE);
  const databaseUrl = databaseFile
    ? (await readFile(databaseFile, 'utf8')).trim()
    : process.env.NAVIGATION_AUTHORITY_DATABASE_URL;
  const server = await startAuthenticationAuthority({
    allowUnsafeBearer: process.env.NAVIGATION_ENABLE_UNSAFE_BEARER_AUTHORITY === 'yes',
    port: Number(process.env.NAVIGATION_AUTHORITY_PORT),
    databaseUrl,
    tlsKeyPath: credentialPath('tls-key', process.env.NAVIGATION_AUTHORITY_TLS_KEY),
    certPath: process.env.NAVIGATION_AUTHORITY_TLS_CERT,
    caPath: process.env.NAVIGATION_AUTHORITY_TLS_CA,
    clientFingerprint: process.env.NAVIGATION_AUTHORITY_CLIENT_SHA256,
    signingKeyPath: credentialPath('signing-key', process.env.NAVIGATION_AUTHORITY_SIGNING_KEY),
    signingKeyId: process.env.NAVIGATION_AUTHORITY_KEY_ID,
    issuer: process.env.NAVIGATION_AUTHORITY_NAME,
    audience: process.env.NAVIGATION_AUTHORITY_AUDIENCE,
  });
  console.log(`READY ${server.address().port}`);
} catch (error) {
  console.error(`Navigation authentication authority failed to start: ${error.name}.`);
  process.exitCode = 1;
}
