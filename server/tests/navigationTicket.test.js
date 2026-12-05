import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { fingerprintOperationRequest } from '../experimental/navigation-ticket/operationFingerprint.js';
import { signOperationTicket } from '../experimental/navigation-ticket/signTicket.js';
import { InvalidOperationTicket, verifyOperationTicket } from '../experimental/navigation-ticket/verifyTicket.js';

const keys = generateKeyPairSync('rsa', { modulusLength: 3072 });
const weakKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

function fixture(t) {
  const nowMs = 1800000000123;
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const now = Math.floor(nowMs / 1000);
  const binding = {
    generation: randomBytes(32).toString('hex'), principal: 'user-1',
    sessionId: randomBytes(32).toString('base64url'), operation: 'createContext',
    operationVersion: 1, fingerprint: randomBytes(32).toString('hex'),
  };
  const key = {
    keyId: 'ticket-key-1', generation: binding.generation, issuanceStart: now - 60,
    issuanceEnd: now + 60, status: 'active', privateKey: keys.privateKey, publicKey: keys.publicKey,
  };
  return { now, binding, key };
}

test('tickets bind the exact generation, principal, session, operation and fingerprint', (t) => {
  const { binding, key } = fixture(t);
  const first = signOperationTicket(binding, key, 60);
  const second = signOperationTicket(binding, key, 60);
  assert.notEqual(first.operationId, second.operationId);
  assert.throws(() => verifyOperationTicket(first.ticket, binding, key), InvalidOperationTicket);
  t.mock.timers.tick(2000);
  assert.equal(verifyOperationTicket(first.ticket, binding, key).operationId, first.operationId);
  const otherGeneration = `${binding.generation[0] === '0' ? '1' : '0'}${binding.generation.slice(1)}`;
  const otherFingerprint = `${binding.fingerprint[0] === '0' ? '1' : '0'}${binding.fingerprint.slice(1)}`;
  for (const changed of [
    { generation: otherGeneration }, { principal: 'user-2' },
    { sessionId: randomBytes(32).toString('base64url') }, { operation: 'otherOperation' },
    { operationVersion: 2 }, { fingerprint: otherFingerprint },
  ]) assert.throws(() => verifyOperationTicket(first.ticket, { ...binding, ...changed }, key), InvalidOperationTicket);
});

test('ticket verification rejects forgery, unexpected claims and invalid algorithms', (t) => {
  const { binding, key } = fixture(t);
  const { ticket } = signOperationTicket(binding, key, 60);
  t.mock.timers.tick(2000);
  const parts = ticket.split('.');
  const claims = jwt.decode(ticket);
  const modified = `${parts[0]}.${Buffer.from(JSON.stringify({ ...claims, principal: 'other' })).toString('base64url')}.${parts[2]}`;
  const extra = jwt.sign({ ...claims, role: 'ADMIN' }, key.privateKey, { algorithm: 'RS256', keyid: key.keyId });
  const wrongKey = jwt.sign(claims, weakKeys.privateKey, { algorithm: 'RS256', keyid: key.keyId });
  const wrongAlgorithm = jwt.sign(claims, 'untrusted-secret', { algorithm: 'HS256', keyid: key.keyId });
  for (const candidate of [modified, extra, wrongKey, wrongAlgorithm, 'not-a-ticket']) {
    assert.throws(() => verifyOperationTicket(candidate, binding, key), InvalidOperationTicket);
  }
});

test('ticket key lifecycle and issuance window are enforced', (t) => {
  const { now, binding, key } = fixture(t);
  const otherGeneration = `${binding.generation[0] === '0' ? '1' : '0'}${binding.generation.slice(1)}`;
  const { ticket } = signOperationTicket(binding, key, 60);
  t.mock.timers.tick(2000);
  assert.ok(verifyOperationTicket(ticket, binding, { ...key, status: 'verify-only' }));
  for (const invalid of [
    { ...key, status: 'revoked' }, { ...key, keyId: 'other' },
    { ...key, issuanceStart: now + 1 }, { ...key, issuanceEnd: now },
    { ...key, publicKey: weakKeys.publicKey },
  ]) assert.throws(() => verifyOperationTicket(ticket, binding, invalid), InvalidOperationTicket);
  for (const invalid of [
    { ...key, status: 'verify-only' }, { ...key, status: 'revoked' },
    { ...key, privateKey: weakKeys.privateKey }, { ...key, generation: otherGeneration },
  ]) assert.throws(() => signOperationTicket(binding, invalid, 60), /Invalid operation ticket parameters/);
});

test('ticket validity uses conservative time bounds and a 24-hour maximum', (t) => {
  const { binding, key } = fixture(t);
  const { ticket } = signOperationTicket(binding, key, 5);
  for (const duration of [0, 4, 86401, 1.5]) {
    assert.throws(() => signOperationTicket(binding, key, duration), /Invalid operation ticket parameters/);
  }
  t.mock.timers.tick(2000);
  assert.ok(verifyOperationTicket(ticket, binding, key));
  t.mock.timers.tick(1000);
  assert.throws(() => verifyOperationTicket(ticket, binding, key), InvalidOperationTicket);
});

test('canonical fingerprints bind operation version and every request field', (t) => {
  const body = { list: 'warranty', filters: { search: 'Customer', assigneeId: 'cre-1' } };
  const fingerprint = fingerprintOperationRequest('createContext', 1, body);
  assert.equal(fingerprint, fingerprintOperationRequest('createContext', 1, {
    filters: { assigneeId: 'cre-1', search: 'Customer' }, list: 'warranty',
  }));
  for (const changed of [
    fingerprintOperationRequest('otherOperation', 1, body),
    fingerprintOperationRequest('createContext', 2, body),
    fingerprintOperationRequest('createContext', 1, { ...body, list: 'free_service' }),
    fingerprintOperationRequest('createContext', 1, { ...body, filters: { search: 'Customer' } }),
  ]) assert.notEqual(fingerprint, changed);

  const { binding, key } = fixture(t);
  const expected = { ...binding, fingerprint };
  const signed = signOperationTicket(expected, key, 60);
  t.mock.timers.tick(2000);
  assert.equal(verifyOperationTicket(signed.ticket, expected, key).operationId, signed.operationId);
  assert.throws(() => verifyOperationTicket(signed.ticket, {
    ...expected, fingerprint: fingerprintOperationRequest('createContext', 1, { list: 'master' }),
  }, key), InvalidOperationTicket);
});

test('canonical fingerprints reject ambiguous, oversized and non-JSON requests', () => {
  const sparse = [];
  sparse.length = 1;
  const cycle = {};
  cycle.self = cycle;
  const getter = {};
  Object.defineProperty(getter, 'value', { enumerable: true, get() { throw new Error('must not run'); } });
  let deep = {};
  for (let index = 0; index < 17; index += 1) deep = { nested: deep };
  for (const body of [
    { value: undefined }, { value: Number.NaN }, { value: Number.MAX_SAFE_INTEGER + 1 },
    { value: '\ud800' }, { value: 'x'.repeat(4097) }, { value: sparse },
    { value: new Date() }, cycle, getter, deep,
  ]) assert.throws(() => fingerprintOperationRequest('createContext', 1, body));
  assert.throws(() => fingerprintOperationRequest('COMMIT; SELECT', 1, {}), /Invalid operation request/);
  assert.throws(() => fingerprintOperationRequest('createContext', 0, {}), /Invalid operation request/);
});
