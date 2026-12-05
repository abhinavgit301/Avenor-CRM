import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, webcrypto } from 'node:crypto';
import test from 'node:test';
import {
  InvalidOperationProof,
  operationProofMessage,
  verifyOperationProof,
} from '../experimental/navigation-identity/operationProof.js';

const randomId = () => randomBytes(32).toString('base64url');
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const otherKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = keys.publicKey.export({ format: 'jwk' });
const thumbprint = createHash('sha256')
  .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
  .digest('base64url');

function fixture() {
  const binding = {
    generation: 'a'.repeat(64), purpose: 'executor', audience: 'navigation-executor',
    principal: 'user-1', sessionId: randomId(), thumbprint,
    operation: 'createContext', operationVersion: 1, fingerprint: 'b'.repeat(64),
    tokenHash: 'c'.repeat(64), target: 'https://executor.example.test/navigation/prove',
    channelHash: 'd'.repeat(64), challenge: randomId(), nonce: randomId(), timestamp: 1800000000,
  };
  const signature = sign('sha256', operationProofMessage(binding), {
    key: keys.privateKey, dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return { binding, signature };
}

test('operation proof binds each field and the enrolled P-256 public key', () => {
  const { binding, signature } = fixture();
  assert.equal(verifyOperationProof(binding, signature, keys.publicKey), undefined);
  for (const changed of [
    { generation: 'e'.repeat(64) }, { purpose: 'worker' }, { audience: 'navigation-worker' },
    { principal: 'user-2' }, { sessionId: randomId() }, { thumbprint: randomId() },
    { operation: 'otherOperation' }, { operationVersion: 2 }, { fingerprint: 'e'.repeat(64) },
    { tokenHash: 'e'.repeat(64) }, { target: 'https://executor.example.test/other' },
    { channelHash: 'e'.repeat(64) }, { challenge: randomId() }, { nonce: randomId() },
    { timestamp: binding.timestamp + 1 },
  ]) {
    assert.throws(() => verifyOperationProof({ ...binding, ...changed }, signature, keys.publicKey), InvalidOperationProof);
  }
  assert.throws(() => verifyOperationProof(binding, signature, otherKeys.publicKey), InvalidOperationProof);
});

test('operation proof rejects invalid fields, targets, keys and signatures', () => {
  const { binding, signature } = fixture();
  for (const changed of [
    { generation: undefined }, { fingerprint: undefined }, { tokenHash: undefined },
    { generation: [binding.generation] }, { unexpected: true },
    { channelHash: undefined }, { purpose: 'issuer' }, { principal: '\ud800' },
    { challenge: 'not-random' }, { timestamp: 0 },
    { target: 'http://executor.example.test/navigation/prove' },
    { target: 'https://user@example.test/navigation/prove' },
    { target: 'https://executor.example.test/navigation/prove#fragment' },
    { target: 'https://executor.example.test/navigation/prove#' },
    { target: 'not a URL' },
  ]) {
    assert.throws(() => operationProofMessage({ ...binding, ...changed }), InvalidOperationProof);
  }
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => verifyOperationProof(binding, signature, rsa.publicKey), InvalidOperationProof);
  assert.throws(() => verifyOperationProof(binding, signature, keys.privateKey), InvalidOperationProof);
  assert.throws(() => verifyOperationProof(binding, `${signature.slice(0, -1)}=`, keys.publicKey), InvalidOperationProof);
  const modified = Buffer.from(signature, 'base64url');
  modified[0] ^= 1;
  assert.throws(() => verifyOperationProof(binding, modified.toString('base64url'), keys.publicKey), InvalidOperationProof);
  assert.throws(() => operationProofMessage({
    ...binding, audience: '\u4e2d'.repeat(255), principal: '\u4e2d'.repeat(255),
    operation: 'x'.repeat(64), operationVersion: Number.MAX_SAFE_INTEGER,
    timestamp: Number.MAX_SAFE_INTEGER,
    target: `https://executor.example.test/${'x'.repeat(2018)}`,
  }), InvalidOperationProof);
});

test('operation proof accepts Web Crypto P-256 signatures', async () => {
  const browserKeys = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  );
  const browserJwk = await webcrypto.subtle.exportKey('jwk', browserKeys.publicKey);
  const browserThumbprint = createHash('sha256')
    .update(JSON.stringify({ crv: browserJwk.crv, kty: browserJwk.kty, x: browserJwk.x, y: browserJwk.y }))
    .digest('base64url');
  const binding = { ...fixture().binding, thumbprint: browserThumbprint };
  const signature = await webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, browserKeys.privateKey, operationProofMessage(binding),
  );
  assert.equal(verifyOperationProof(
    binding, Buffer.from(signature).toString('base64url'), createPublicKey({ key: browserJwk, format: 'jwk' }),
  ), undefined);
});
