import { readFile } from 'node:fs/promises';
import { startProofService } from './proofService.js';
import { loadIdentityPublicKey } from './tokens.js';

try {
  const [key, cert, ca, providerCa, providerCert, providerKey, publicKey] = await Promise.all([
    readFile(process.env.NAVIGATION_PROOF_TLS_KEY),
    readFile(process.env.NAVIGATION_PROOF_TLS_CERT),
    readFile(process.env.NAVIGATION_PROOF_TLS_CA),
    readFile(process.env.NAVIGATION_PERSONNEL_TLS_CA),
    readFile(process.env.NAVIGATION_PERSONNEL_TLS_CERT),
    readFile(process.env.NAVIGATION_PERSONNEL_TLS_KEY),
    loadIdentityPublicKey(process.env.NAVIGATION_IDENTITY_PUBLIC_KEY),
  ]);
  const server = await startProofService({
    port: Number(process.env.NAVIGATION_PROOF_PORT),
    databaseUrl: process.env.NAVIGATION_PROOF_DATABASE_URL,
    key, cert, ca,
    executorFingerprint: process.env.NAVIGATION_PROOF_EXECUTOR_SHA256,
    executorDatabaseUser: process.env.NAVIGATION_PROOF_EXECUTOR_DATABASE_USER,
    target: process.env.NAVIGATION_PROOF_EXECUTOR_TARGET,
    personnel: {
      endpoint: process.env.NAVIGATION_PERSONNEL_ENDPOINT,
      ca: providerCa, cert: providerCert, key: providerKey,
      serverFingerprint: process.env.NAVIGATION_PERSONNEL_SERVER_SHA256,
      identity: {
        publicKey,
        keyId: process.env.NAVIGATION_IDENTITY_KEY_ID,
        issuer: process.env.NAVIGATION_IDENTITY_ISSUER,
        audience: process.env.NAVIGATION_IDENTITY_AUDIENCE,
        expectedGeneration: process.env.NAVIGATION_IDENTITY_GENERATION,
      },
    },
  });
  console.log(`READY ${server.address().port}`);
} catch (error) {
  console.error(`Proof service failed to start: ${error.name}.`);
  process.exitCode = 1;
}
