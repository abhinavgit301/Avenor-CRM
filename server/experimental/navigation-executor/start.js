import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { startNavigationExecutorServer } from './server.js';

try {
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  const databaseUrl = credentials
    ? (await readFile(path.join(credentials, 'database-url'), 'utf8')).trim()
    : process.env.NAVIGATION_EXECUTOR_DATABASE_URL;
  const proofSettings = [
    process.env.NAVIGATION_EXECUTOR_PROOF_URL,
    process.env.NAVIGATION_EXECUTOR_PROOF_CA,
    process.env.NAVIGATION_EXECUTOR_PROOF_CERT,
    credentials ? path.join(credentials, 'proof-tls-key') : process.env.NAVIGATION_EXECUTOR_PROOF_KEY,
    process.env.NAVIGATION_EXECUTOR_PROOF_SERVER_SHA256,
  ];
  let proofService;
  if (process.env.NAVIGATION_EXECUTOR_PROOF_URL
    || process.env.NAVIGATION_EXECUTOR_PROOF_CA
    || process.env.NAVIGATION_EXECUTOR_PROOF_CERT
    || process.env.NAVIGATION_EXECUTOR_PROOF_KEY
    || process.env.NAVIGATION_EXECUTOR_PROOF_SERVER_SHA256) {
    if (proofSettings.some((setting) => !setting)) throw new Error('Incomplete proof service configuration.');
    const [ca, cert, key] = await Promise.all(proofSettings.slice(1, 4).map((file) => readFile(file)));
    proofService = { endpoint: proofSettings[0], ca, cert, key, serverFingerprint: proofSettings[4] };
  }
  const server = await startNavigationExecutorServer({
    databaseUrl,
    proofService,
    keyPath: credentials ? path.join(credentials, 'tls-key') : process.env.NAVIGATION_EXECUTOR_TLS_KEY,
    certPath: process.env.NAVIGATION_EXECUTOR_TLS_CERT,
    caPath: process.env.NAVIGATION_EXECUTOR_TLS_CA,
    clientFingerprint: process.env.NAVIGATION_EXECUTOR_DIAGNOSTIC_CLIENT_SHA256,
    port: Number(process.env.NAVIGATION_EXECUTOR_PORT),
  });
  console.log(`READY ${server.address().port}`);
} catch (error) {
  console.error(`Navigation executor failed to start: ${error.name}.`);
  process.exitCode = 1;
}
