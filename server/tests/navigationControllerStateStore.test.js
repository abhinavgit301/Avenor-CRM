import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ControllerStateStoreError,
  openControllerStateStore,
} from '../experimental/navigation-controller/stateStore.js';

const linux = process.platform === 'linux';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navigation-controller-store-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function reason(expected) {
  return (error) => error instanceof ControllerStateStoreError && error.reason === expected;
}

test('durable store serializes compare-and-swap and retains its leader lock', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const store = await openControllerStateStore(directory);
  await assert.rejects(openControllerStateStore(directory), reason('leader already present'));
  const contender = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openControllerStateStore } from ${JSON.stringify(new URL('../experimental/navigation-controller/stateStore.js', import.meta.url).href)};
    try {
      await openControllerStateStore(process.argv[1]);
      process.exitCode = 1;
    } catch (error) {
      if (error.reason !== 'leader already present') throw error;
    }
  `, directory], { encoding: 'utf8' });
  assert.equal(contender.status, 0, contender.stderr);
  await assert.rejects(store.read(), reason('uninitialized'));
  const initial = await store.initialize('closed');
  await assert.rejects(store.initialize('another'), reason('already initialized'));
  assert.deepEqual(await store.read(), initial);

  const outcomes = await Promise.allSettled([
    store.compareAndSwap(initial.revision, 'first'),
    store.compareAndSwap(initial.revision, 'second'),
  ]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = outcomes.find((result) => result.status === 'rejected');
  assert.ok(reason('conflict')(rejected.reason));
  const current = outcomes.find((result) => result.status === 'fulfilled').value;
  assert.notEqual(current.revision, initial.revision);
  assert.deepEqual(await store.read(), current);
  await assert.rejects(store.compareAndSwap('invalid', 'bad'), reason('invalid state'));
  await assert.rejects(store.compareAndSwap(current.revision, 'x'.repeat(1024 * 1024)), reason('state too large'));

  const closing = store.close();
  await assert.rejects(store.read(), reason('closed'));
  await closing;
  await assert.rejects(openControllerStateStore(directory), reason('leader already present'));

  // Represents an operator clearing the lock only after independently fencing the old leader.
  await fs.unlink(path.join(directory, 'controller-leader.lock'));
  const reopened = await openControllerStateStore(directory);
  assert.deepEqual(await reopened.read(), current);
  await reopened.close();
});

test('missing or corrupted state after observation poisons the store', { skip: !linux }, async (t) => {
  for (const corrupt of ['missing', 'json', 'utf8']) {
    const directory = await fixture(t);
    const store = await openControllerStateStore(directory);
    await store.initialize('closed');
    const file = path.join(directory, 'controller-state.json');
    if (corrupt === 'missing') await fs.unlink(file);
    else await fs.writeFile(file, corrupt === 'json' ? '{' : Buffer.from([0xff]), { mode: 0o600 });
    await assert.rejects(store.read(), reason(corrupt === 'missing' ? 'state disappeared' : 'corrupt state'));
    await assert.rejects(store.initialize('closed'), reason('closed'));
    await store.close();
  }
});

test('an exited leader leaves a durable lock and state for operator reconciliation', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openControllerStateStore } from ${JSON.stringify(new URL('../experimental/navigation-controller/stateStore.js', import.meta.url).href)};
    const store = await openControllerStateStore(process.argv[1]);
    await store.initialize('closed');
    process.exit(0);
  `, directory], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  await assert.rejects(openControllerStateStore(directory), reason('leader already present'));
  await fs.unlink(path.join(directory, 'controller-leader.lock'));
  const recovered = await openControllerStateStore(directory);
  assert.equal((await recovered.read()).payload, 'closed');
  await recovered.close();
});

test('changed leader lock, unsafe directory and symlinked state fail closed', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const store = await openControllerStateStore(directory);
  await store.initialize('closed');
  const lock = path.join(directory, 'controller-leader.lock');
  await fs.unlink(lock);
  await fs.writeFile(lock, 'replacement', { mode: 0o600 });
  await assert.rejects(store.read(), reason('leader or directory changed'));
  await assert.rejects(store.read(), reason('closed'));
  await store.close();

  const other = await fixture(t);
  await fs.chmod(other, 0o755);
  await assert.rejects(openControllerStateStore(other), reason('unsafe directory'));

  const symlinkDirectory = await fixture(t);
  await fs.symlink(path.join(directory, 'controller-state.json'), path.join(symlinkDirectory, 'controller-state.json'));
  const symlinkStore = await openControllerStateStore(symlinkDirectory);
  await assert.rejects(symlinkStore.read(), reason('unavailable'));
  await assert.rejects(symlinkStore.initialize('closed'), reason('closed'));
  await symlinkStore.close();
});

test('uncertain directory sync poisons the store and requires external reconciliation', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const originalOpen = fs.open;
  let failSync = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === directory) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (failSync) throw Object.assign(new Error('simulated directory sync failure'), { code: 'EIO' });
        return sync();
      };
    }
    return handle;
  });
  const store = await openControllerStateStore(directory);
  const initial = await store.initialize('closed');
  failSync = true;
  await assert.rejects(store.compareAndSwap(initial.revision, 'replacement'), reason('unavailable'));
  await assert.rejects(store.read(), reason('closed'));
  await store.close();
  await assert.rejects(openControllerStateStore(directory), reason('leader already present'));

  failSync = false;
  await fs.unlink(path.join(directory, 'controller-leader.lock'));
  const reopened = await openControllerStateStore(directory);
  assert.equal((await reopened.read()).payload, 'replacement');
  await reopened.close();
});

test('temporary file sync failure prevents replacement and poisons the store', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const originalOpen = fs.open;
  let failSync = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (failSync && path.basename(args[0]).startsWith('.controller-state-')) {
      handle.sync = async () => {
        throw Object.assign(new Error('simulated file sync failure'), { code: 'EIO' });
      };
    }
    return handle;
  });
  const store = await openControllerStateStore(directory);
  const initial = await store.initialize('closed');
  failSync = true;
  await assert.rejects(store.compareAndSwap(initial.revision, 'replacement'), reason('unavailable'));
  await assert.rejects(store.read(), reason('closed'));
  await store.close();

  failSync = false;
  await fs.unlink(path.join(directory, 'controller-leader.lock'));
  const reopened = await openControllerStateStore(directory);
  assert.deepEqual(await reopened.read(), initial);
  await reopened.close();
});

test('unsupported platforms and relative paths are rejected', async () => {
  await assert.rejects(openControllerStateStore('relative'), reason('unsupported configuration'));
  if (!linux) await assert.rejects(openControllerStateStore(path.resolve('state')), reason('unsupported configuration'));
});
