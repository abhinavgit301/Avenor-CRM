import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import {
  InvalidIdentityToken, loadIdentityPublicKey, signGenerationBoundDelegation,
  verifyGenerationBoundIdentityToken, verifyIdentityToken,
} from '../experimental/navigation-identity/tokens.js';
import { startAuthenticationAuthority } from '../experimental/navigation-identity/authenticationAuthority.js';

test('legacy bearer authentication authority is disabled by default', async () => {
  await assert.rejects(startAuthenticationAuthority({}), /disabled/);
});

test('verification-only identity checks reject forged, confused, expired and mis-scoped tokens', async (t) => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const now = Math.floor(Date.now() / 1000);
  const config = { publicKey: keys.publicKey, keyId: 'key-1', issuer: 'test-issuer', audience: 'test-worker' };
  const payload = {
    iss: config.issuer, aud: config.audience, sub: 'user-1', iat: now, exp: now + 60, jti: randomUUID(),
  };
  const sign = (claims, key = keys.privateKey, keyId = config.keyId) => jwt.sign(
    claims, key, { algorithm: 'RS256', keyid: keyId },
  );
  assert.deepEqual(verifyIdentityToken(sign(payload), config), {
    subject: 'user-1', expiresAt: payload.exp, tokenId: payload.jti,
  });
  for (const token of [
    sign(payload, other.privateKey),
    sign(payload, keys.privateKey, 'old-key'),
    sign({ ...payload, iss: 'other-issuer' }),
    sign({ ...payload, aud: 'other-audience' }),
    sign({ ...payload, exp: now - 1, iat: now - 30 }),
    sign({ ...payload, iat: now + 1 }),
    sign({ ...payload, exp: now + 61 }),
    sign({ ...payload, sub: '' }),
    sign({ ...payload, jti: 'not-a-uuid' }),
    sign({ ...payload, role: 'ADMIN', ccmId: 'other-ccm' }),
    jwt.sign(payload, 'not-a-public-verification-key', { algorithm: 'HS256', keyid: config.keyId }),
    'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLTEifQ.',
    'malformed',
  ]) {
    assert.throws(() => verifyIdentityToken(token, config), InvalidIdentityToken);
  }
});

test('identity configuration accepts only RSA public keys of adequate size', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'navigation-identity-key-'));
  try {
    const strong = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const publicPath = path.join(directory, 'public.pem');
    const privatePath = path.join(directory, 'private.pem');
    const weakPath = path.join(directory, 'weak.pem');
    await writeFile(publicPath, strong.publicKey.export({ type: 'spki', format: 'pem' }));
    await writeFile(privatePath, strong.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    await writeFile(weakPath, weak.publicKey.export({ type: 'spki', format: 'pem' }));
    assert.equal((await loadIdentityPublicKey(publicPath)).type, 'public');
    await assert.rejects(loadIdentityPublicKey(privatePath));
    await assert.rejects(loadIdentityPublicKey(weakPath));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker delegations require their signed purpose and confirmation bindings', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const sid = randomBytes(32).toString('base64url');
  const jkt = randomBytes(32).toString('base64url');
  const config = {
    publicKey: keys.publicKey, keyId: 'delegation-key', issuer: 'issuer', audience: 'worker',
    requireConfirmation: true,
  };
  const claims = {
    iss: 'issuer', aud: 'worker', sub: 'user-1', iat: now, exp: now + 60, jti: randomUUID(),
    sid, cnf: { jkt }, purpose: 'navigation-delegation',
  };
  const sign = (payload) => jwt.sign(payload, keys.privateKey, { algorithm: 'RS256', keyid: config.keyId });
  const valid = sign(claims);
  assert.deepEqual(verifyIdentityToken(valid, config), {
    subject: 'user-1', expiresAt: claims.exp, tokenId: claims.jti, sessionId: sid, thumbprint: jkt,
  });
  const { purpose: _purpose, ...withoutPurpose } = claims;
  for (const token of [
    sign(withoutPurpose),
    sign({ ...claims, purpose: 'navigation-assertion' }),
    sign({ ...claims, iss: 'other-issuer' }),
    sign({ ...claims, aud: 'other-worker' }),
    sign({ ...claims, iat: now - 30, exp: now - 1 }),
    sign({ ...claims, sid: 'invalid' }),
    sign({ ...claims, cnf: { jkt, extra: true } }),
    jwt.sign(claims, keys.publicKey.export({ type: 'spki', format: 'pem' }), { algorithm: 'HS256', keyid: config.keyId }),
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: config.keyId })).toString('base64url')}.${valid.split('.')[1]}.`,
    `${valid.split('.')[0]}.${Buffer.from(JSON.stringify({ ...claims, sub: 'other-user' })).toString('base64url')}.${valid.split('.')[2]}`,
  ]) assert.throws(() => verifyIdentityToken(token, config), InvalidIdentityToken);
});

test('generation-bound verification requires the configured signed generation', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const generation = randomBytes(32).toString('hex');
  const otherGeneration = `${generation[0] === '0' ? '1' : '0'}${generation.slice(1)}`;
  const uppercaseGeneration = `A${generation.slice(1)}`;
  const config = {
    publicKey: keys.publicKey, keyId: 'generation-key', issuer: 'issuer', audience: 'worker',
    requireConfirmation: true, expectedGeneration: generation,
  };
  const claims = {
    iss: config.issuer, aud: config.audience, sub: 'user-1', iat: now - 2, exp: now + 58,
    jti: randomUUID(), sid: randomBytes(32).toString('base64url'),
    cnf: { jkt: randomBytes(32).toString('base64url') },
    purpose: 'navigation-delegation', generation,
  };
  const sign = (payload) => jwt.sign(payload, keys.privateKey, { algorithm: 'RS256', keyid: config.keyId });
  const valid = sign(claims);
  assert.equal(verifyGenerationBoundIdentityToken(valid, config).generation, generation);

  const { generation: _generation, ...withoutGeneration } = claims;
  for (const token of [
    sign(withoutGeneration),
    sign({ ...claims, generation: otherGeneration }),
    sign({ ...claims, generation: uppercaseGeneration }),
    `${valid.split('.')[0]}.${Buffer.from(JSON.stringify({ ...claims, generation: otherGeneration })).toString('base64url')}.${valid.split('.')[2]}`,
  ]) assert.throws(() => verifyGenerationBoundIdentityToken(token, config), InvalidIdentityToken);

  for (const invalid of [undefined, null, '', 'not-a-generation', uppercaseGeneration]) {
    assert.throws(() => verifyGenerationBoundIdentityToken(valid, { ...config, expectedGeneration: invalid }), InvalidIdentityToken);
  }
  assert.throws(() => verifyIdentityToken(valid, config), InvalidIdentityToken);
});

test('generation-bound delegations are signed and expire no later than their inputs', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const generation = randomBytes(32).toString('hex');
  const otherGeneration = `${generation[0] === '0' ? '1' : '0'}${generation.slice(1)}`;
  const input = {
    subject: 'user-1', sessionId: randomBytes(32).toString('base64url'),
    thumbprint: randomBytes(32).toString('base64url'),
    assertionExpiresAt: now + 30, sessionExpiresAt: now + 40,
  };
  const config = {
    privateKey: keys.privateKey, keyId: 'generation-key', issuer: 'issuer',
    audience: 'worker', expectedGeneration: generation,
  };
  const signed = signGenerationBoundDelegation(input, config);
  assert.equal(signed.expiresAt, input.assertionExpiresAt);
  assert.throws(() => verifyGenerationBoundIdentityToken(signed.token, {
    ...config, publicKey: keys.publicKey, requireConfirmation: true,
  }), InvalidIdentityToken);
  t.mock.timers.tick(2000);
  assert.deepEqual(verifyGenerationBoundIdentityToken(signed.token, {
    ...config, publicKey: keys.publicKey, requireConfirmation: true,
  }), {
    subject: input.subject, expiresAt: signed.expiresAt, tokenId: signed.tokenId,
    sessionId: input.sessionId, thumbprint: input.thumbprint, generation,
  });
  const shortened = signGenerationBoundDelegation({
    ...input, assertionExpiresAt: now + 100, sessionExpiresAt: now + 20,
  }, config);
  assert.equal(shortened.expiresAt, now + 20);
  const capped = signGenerationBoundDelegation({
    ...input, assertionExpiresAt: now + 120, sessionExpiresAt: now + 120,
  }, config);
  const cappedClaims = jwt.decode(capped.token);
  assert.equal(cappedClaims.exp - cappedClaims.iat, 60);
  assert.throws(() => verifyGenerationBoundIdentityToken(signed.token, {
    ...config, publicKey: keys.publicKey, requireConfirmation: true, expectedGeneration: otherGeneration,
  }), InvalidIdentityToken);
});

test('generation-bound delegation signing rejects missing bindings and expired authority', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const now = Math.floor(Date.now() / 1000);
  const input = {
    subject: 'user-1', sessionId: randomBytes(32).toString('base64url'),
    thumbprint: randomBytes(32).toString('base64url'),
    assertionExpiresAt: now + 30, sessionExpiresAt: now + 30,
  };
  const config = {
    privateKey: keys.privateKey, keyId: 'generation-key', issuer: 'issuer', audience: 'worker',
    expectedGeneration: randomBytes(32).toString('hex'),
  };
  for (const invalid of [
    { ...input, subject: '' },
    { ...input, sessionId: '' },
    { ...input, thumbprint: '' },
    { ...input, assertionExpiresAt: now },
    { ...input, sessionExpiresAt: now },
    { ...input, assertionExpiresAt: now + 2 },
    { ...input, sessionExpiresAt: now + 2 },
    { ...input, assertionExpiresAt: now + 4 },
    { ...input, sessionExpiresAt: now + 4 },
  ]) assert.throws(() => signGenerationBoundDelegation(invalid, config), /Invalid generation-bound/);
  for (const invalid of [
    { ...config, expectedGeneration: undefined },
    { ...config, expectedGeneration: 'not-a-generation' },
    { ...config, privateKey: keys.publicKey },
    { ...config, privateKey: weak.privateKey },
  ]) assert.throws(() => signGenerationBoundDelegation(input, invalid), /Invalid generation-bound/);
});

test('generation-bound verification enforces conservative issue and expiry boundaries', (t) => {
  const nowMs = 1800000000123;
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(nowMs / 1000);
  const config = {
    publicKey: keys.publicKey, keyId: 'generation-key', issuer: 'issuer', audience: 'worker',
    expectedGeneration: randomBytes(32).toString('hex'),
  };
  const claims = {
    iss: config.issuer, aud: config.audience, sub: 'user-1', iat: now - 2,
    exp: now + 3, jti: randomUUID(), generation: config.expectedGeneration,
  };
  const sign = (payload) => jwt.sign(payload, keys.privateKey, { algorithm: 'RS256', keyid: config.keyId });
  assert.equal(verifyGenerationBoundIdentityToken(sign(claims), config).subject, 'user-1');
  assert.throws(() => verifyGenerationBoundIdentityToken(sign({ ...claims, iat: now - 1 }), config), InvalidIdentityToken);
  assert.throws(() => verifyGenerationBoundIdentityToken(sign({ ...claims, exp: now + 2 }), config), InvalidIdentityToken);
});

test('replacing a pinned delegation key rejects the old key and unknown IDs', () => {
  const oldKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const newKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'issuer', aud: 'worker', sub: 'user-1', iat: now, exp: now + 60, jti: randomUUID(),
    sid: randomBytes(32).toString('base64url'), cnf: { jkt: randomBytes(32).toString('base64url') },
    purpose: 'navigation-delegation',
  };
  const oldConfig = { publicKey: oldKey.publicKey, keyId: 'old', issuer: 'issuer', audience: 'worker', requireConfirmation: true };
  const newConfig = { ...oldConfig, publicKey: newKey.publicKey, keyId: 'new' };
  const oldToken = jwt.sign(claims, oldKey.privateKey, { algorithm: 'RS256', keyid: 'old' });
  const newToken = jwt.sign(claims, newKey.privateKey, { algorithm: 'RS256', keyid: 'new' });
  assert.equal(verifyIdentityToken(oldToken, oldConfig).subject, 'user-1');
  assert.throws(() => verifyIdentityToken(newToken, oldConfig), InvalidIdentityToken);
  assert.throws(() => verifyIdentityToken(oldToken, newConfig), InvalidIdentityToken);
  assert.throws(() => verifyIdentityToken(jwt.sign(claims, oldKey.privateKey, {
    algorithm: 'RS256', keyid: 'new',
  }), newConfig), InvalidIdentityToken);
  assert.equal(verifyIdentityToken(newToken, newConfig).subject, 'user-1');
});
