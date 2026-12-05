import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import {
  bootstrapNavigationController,
  NavigationControllerError,
  startNavigationController,
} from '../experimental/navigation-controller/controller.js';
import { openControllerStateStore } from '../experimental/navigation-controller/stateStore.js';

const linux = process.platform === 'linux';
const generation = 'a'.repeat(64);
const permit = {
  id: 'b'.repeat(64), generation, instanceId: 'executor-1', requestId: 'request-1', subject: 'user-1',
};

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navigation-controller-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function prepareState(directory, value) {
  const store = await openControllerStateStore(directory);
  await store.initialize(JSON.stringify(value));
  await store.close();
  await fs.unlink(path.join(directory, 'controller-leader.lock'));
}

test('bootstrap and restart remain closed without creating a generation or permit', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const controller = await bootstrapNavigationController(directory);
  const expected = { phase: 'UNINITIALIZED', generation: null, admission: 'CLOSED', unresolvedPermits: [] };
  assert.deepEqual(await controller.status(), expected);
  assert.deepEqual(await controller.closeAdmission(), expected);
  assert.equal(controller.acquire, undefined);
  assert.equal(controller.open, undefined);
  await controller.stop();

  await fs.unlink(path.join(directory, 'controller-leader.lock'));
  const restarted = await startNavigationController(directory);
  assert.deepEqual(await restarted.status(), expected);
  await restarted.stop();
});

test('configured controller cannot issue a policy permit while admission is closed', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const controller = await bootstrapNavigationController(directory, {
    databaseUrl: 'postgresql://test:test@127.0.0.1:1/test',
    personnel: {
      endpoint: 'https://127.0.0.1:1/v1/personnel/status',
      ca: 'test', cert: 'test', key: 'test', serverFingerprint: generation,
      identity: {
        publicKey, keyId: 'test', issuer: 'test', audience: 'test', expectedGeneration: generation,
      },
    },
  });
  await assert.rejects(controller.issuePolicyPermit('token', {}), { reason: 'admission closed' });
  await controller.stop();
  await assert.rejects(controller.issuePolicyPermit('token', {}), { reason: 'closed' });
});

test('missing state is not automatically bootstrapped on startup', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  await assert.rejects(startNavigationController(directory), (error) => error.reason === 'uninitialized');
  await assert.rejects(fs.stat(path.join(directory, 'controller-state.json')), { code: 'ENOENT' });
  await assert.rejects(startNavigationController(directory), (error) => error.reason === 'leader already present');
});

test('restart durably closes a previously open state and preserves unresolved permits', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  await prepareState(directory, { version: 1, phase: 'OPEN', generation, permits: [permit] });
  const controller = await startNavigationController(directory);
  assert.deepEqual(await controller.status(), {
    phase: 'CLOSING', generation, admission: 'CLOSED', unresolvedPermits: [permit],
  });
  assert.deepEqual(await controller.closeAdmission(), await controller.status());
  await controller.stop();

  await fs.unlink(path.join(directory, 'controller-leader.lock'));
  const store = await openControllerStateStore(directory);
  assert.deepEqual(JSON.parse((await store.read()).payload), {
    version: 1, phase: 'CLOSING', generation, permits: [permit],
  });
  await store.close();
});

test('invalid persisted state prevents controller startup', { skip: !linux }, async (t) => {
  for (const value of [
    { version: 1, phase: 'OPEN', generation, permits: [permit, permit] },
    { version: 1, phase: 'DRAINED', generation, permits: [permit] },
    { version: 1, phase: 'OPEN', generation, permits: [{ ...permit, generation: 'c'.repeat(64) }] },
    { version: 1, phase: 'UNINITIALIZED', generation: null, permits: [], extra: true },
  ]) {
    const directory = await fixture(t);
    await prepareState(directory, value);
    await assert.rejects(startNavigationController(directory), (error) => (
      error instanceof NavigationControllerError && error.reason === 'invalid persisted state'
    ));
    await assert.rejects(startNavigationController(directory), (error) => error.reason === 'leader already present');
  }
});

test('a failed durable close prevents controller startup', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  await prepareState(directory, { version: 1, phase: 'OPEN', generation, permits: [permit] });
  const originalOpen = fs.open;
  let directorySyncs = 0;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === directory) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        directorySyncs += 1;
        if (directorySyncs === 2) throw Object.assign(new Error('simulated sync failure'), { code: 'EIO' });
        return sync();
      };
    }
    return handle;
  });
  await assert.rejects(startNavigationController(directory), (error) => error.reason === 'unavailable');
  await assert.rejects(startNavigationController(directory), (error) => error.reason === 'leader already present');
});

test('controller rejects unsupported storage platforms', { skip: linux }, async () => {
  await assert.rejects(bootstrapNavigationController(path.resolve('state')), (error) => (
    error.reason === 'unsupported configuration'
  ));
});

test('closed controller never issues policy permits, including after stop', {
  skip: typeof mock.module !== 'function',
}, async (t) => {
  let state = { version: 1, phase: 'UNINITIALIZED', generation: null, permits: [] };
  let closed = false;
  let issuanceCalls = 0;
  let revocationCalls = 0;
  const store = {
    async read() {
      if (closed) throw new Error('store closed');
      return { payload: JSON.stringify(state), revision: 'revision' };
    },
    async close() { closed = true; },
  };
  t.mock.module(new URL('../experimental/navigation-controller/stateStore.js', import.meta.url), {
    namedExports: { openControllerStateStore: async () => store },
  });
  t.mock.module(new URL('../experimental/navigation-controller/postgresPolicy.js', import.meta.url), {
    namedExports: {
      createPostgresPolicyFence: () => ({
        async issuePermit() { issuanceCalls += 1; return { decision: 'ALLOW' }; },
        async revokePermit() { revocationCalls += 1; return { decision: 'REVOKED' }; },
      }),
    },
  });
  const { startNavigationController: startMockedController } =
    await import('../experimental/navigation-controller/controller.js?closed-contract');
  const controller = await startMockedController('unused', {});
  await assert.rejects(controller.issuePolicyPermit('token', {}), { reason: 'admission closed' });
  assert.deepEqual(await controller.revokePolicyPermit('token', 'permit'), { decision: 'REVOKED' });
  assert.equal(revocationCalls, 1);
  state = { version: 1, phase: 'OPEN', generation, permits: [] };
  await assert.rejects(controller.issuePolicyPermit('token', {}), { reason: 'admission state unexpectedly open' });
  state = { version: 1, phase: 'READY', generation, permits: [permit] };
  await assert.rejects(controller.issuePolicyPermit('token', {}), { reason: 'invalid persisted state' });
  await controller.stop();
  await assert.rejects(controller.issuePolicyPermit('token', {}), /store closed/);
  assert.equal(issuanceCalls, 0);
});
