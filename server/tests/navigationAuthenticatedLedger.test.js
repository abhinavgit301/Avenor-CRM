import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  bootstrapAuthenticatedLedger,
  NavigationLedgerError,
  startAuthenticatedLedger,
} from '../experimental/navigation-controller/authenticatedLedger.js';

const linux = process.platform === 'linux';
const key = Buffer.alloc(32, 7);
const maxRecordBytes = 1024;
const initialHead = { sequence: '0', head: '0'.repeat(64) };

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'navigation-authenticated-ledger-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function reason(expected) {
  return (error) => error instanceof NavigationLedgerError && error.reason === expected;
}

async function clearFencedLock(directory) {
  await fs.unlink(path.join(directory, 'controller-leader.lock'));
}

test('authenticated log appends, verifies, pages and rejects stale heads', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const ledger = await bootstrapAuthenticatedLedger(directory, key, maxRecordBytes);
  assert.deepEqual(await ledger.head(), initialHead);
  const first = await ledger.append(initialHead, 'intent');
  const competing = await Promise.allSettled([
    ledger.append(first, 'completion'),
    ledger.append(first, 'conflicting completion'),
  ]);
  assert.equal(competing.filter((result) => result.status === 'fulfilled').length, 1);
  const second = competing.find((result) => result.status === 'fulfilled').value;
  assert.ok(reason('conflict')(competing.find((result) => result.status === 'rejected').reason));
  assert.equal(second.sequence, '2');
  const records = await ledger.readPage('0', 1);
  assert.deepEqual(records, [{ sequence: '1', head: first.head, payload: 'intent' }]);
  assert.equal((await ledger.readPage('1', 128))[0].sequence, '2');
  assert.deepEqual(await ledger.readPage('2', 1), []);
  await assert.rejects(ledger.readPage('3', 1), reason('invalid request'));
  await assert.rejects(ledger.readPage('9'.repeat(10000), 1), reason('invalid request'));
  await assert.rejects(ledger.append(second, 'x'.repeat(maxRecordBytes)), reason('record too large'));
  assert.deepEqual(await ledger.head(), second);
  await ledger.close();
  await assert.rejects(ledger.head(), reason('closed'));
  await assert.rejects(startAuthenticatedLedger(directory, key, maxRecordBytes), (error) => (
    error.reason === 'leader already present'
  ));

  await clearFencedLock(directory);
  const restarted = await startAuthenticatedLedger(directory, key, maxRecordBytes);
  assert.deepEqual(await restarted.head(), second);
  assert.equal((await restarted.readPage('0', 128)).length, 2);
  assert.equal((await restarted.append(second, 'next')).sequence, '3');
  await restarted.close();
});

test('verification and paging handle records crossing read-buffer boundaries', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const ledger = await bootstrapAuthenticatedLedger(directory, key, 2048);
  let head = initialHead;
  for (let index = 1; index <= 70; index += 1) {
    head = await ledger.append(head, `${index}:${'x'.repeat(900)}`);
  }
  await ledger.close();
  await clearFencedLock(directory);
  const restarted = await startAuthenticatedLedger(directory, key, 2048);
  assert.deepEqual(await restarted.head(), head);
  const page = await restarted.readPage('63', 10);
  assert.deepEqual(page.map((entry) => entry.sequence), ['64', '65', '66', '67', '68', '69', '70']);
  assert.ok(page[0].payload.startsWith('64:'));
  await restarted.close();
});

test('tampering or a wrong key prevents reopening an authenticated history', { skip: !linux }, async (t) => {
  for (const tamper of [false, true]) {
    const directory = await fixture(t);
    const ledger = await bootstrapAuthenticatedLedger(directory, key, maxRecordBytes);
    await ledger.append(initialHead, 'intent');
    await ledger.close();
    const file = path.join(directory, 'policy-ledger.log');
    if (tamper) {
      const contents = await fs.readFile(file, 'utf8');
      await fs.writeFile(file, contents.replace('intent', 'insent'));
    }
    await clearFencedLock(directory);
    await assert.rejects(
      startAuthenticatedLedger(directory, tamper ? key : Buffer.alloc(32, 8), maxRecordBytes),
      reason('invalid record'),
    );
    await assert.rejects(startAuthenticatedLedger(directory, key, maxRecordBytes), (error) => (
      error.reason === 'leader already present'
    ));
  }
});

test('an appended but uncheckpointed record blocks restart instead of being accepted', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const ledger = await bootstrapAuthenticatedLedger(directory, key, maxRecordBytes);
  const originalOpen = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (path.basename(args[0]).startsWith('.controller-state-')) {
      handle.sync = async () => {
        throw Object.assign(new Error('simulated checkpoint sync failure'), { code: 'EIO' });
      };
    }
    return handle;
  });
  await assert.rejects(ledger.append(initialHead, 'intent'), reason('unavailable'));
  await assert.rejects(ledger.head(), reason('closed'));
  await ledger.close();
  await clearFencedLock(directory);
  await assert.rejects(startAuthenticatedLedger(directory, key, maxRecordBytes), reason('checkpoint mismatch'));
});

test('a failed log sync has an unknown outcome and prevents further use', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const originalOpen = fs.open;
  let failSync = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === path.join(directory, 'policy-ledger.log')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (failSync) throw Object.assign(new Error('simulated log sync failure'), { code: 'EIO' });
        return sync();
      };
    }
    return handle;
  });
  const ledger = await bootstrapAuthenticatedLedger(directory, key, maxRecordBytes);
  failSync = true;
  await assert.rejects(ledger.append(initialHead, 'intent'), reason('unavailable'));
  await assert.rejects(ledger.head(), reason('closed'));
  await ledger.close();
  await clearFencedLock(directory);
  failSync = false;
  await assert.rejects(startAuthenticatedLedger(directory, key, maxRecordBytes), reason('checkpoint mismatch'));
});

test('missing log or checkpoint is never silently initialized on startup', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  await assert.rejects(startAuthenticatedLedger(directory, key, maxRecordBytes), reason('unavailable'));
  await assert.rejects(fs.stat(path.join(directory, 'policy-ledger.log')), { code: 'ENOENT' });
  await assert.rejects(startAuthenticatedLedger(directory, key, maxRecordBytes), (error) => (
    error.reason === 'leader already present'
  ));
});

test('bootstrap refuses to replace a missing log when a checkpoint already exists', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const ledger = await bootstrapAuthenticatedLedger(directory, key, maxRecordBytes);
  await ledger.append(initialHead, 'intent');
  await ledger.close();
  await fs.unlink(path.join(directory, 'policy-ledger.log'));
  await clearFencedLock(directory);
  await assert.rejects(bootstrapAuthenticatedLedger(directory, key, maxRecordBytes), reason('already initialized'));
  await assert.rejects(fs.stat(path.join(directory, 'policy-ledger.log')), { code: 'ENOENT' });
});

test('a removed checkpoint blocks reads and poisons the running ledger', { skip: !linux }, async (t) => {
  const directory = await fixture(t);
  const ledger = await bootstrapAuthenticatedLedger(directory, key, maxRecordBytes);
  await fs.unlink(path.join(directory, 'controller-state.json'));
  await assert.rejects(ledger.head(), reason('unavailable'));
  await assert.rejects(ledger.append(initialHead, 'intent'), reason('closed'));
  await ledger.close();
});

test('configuration requires a full key and explicit bounded record size', async () => {
  for (const [invalidKey, limit] of [[Buffer.alloc(31), 1024], [key, 0], [key, 65537], ['not a key', 1024]]) {
    await assert.rejects(bootstrapAuthenticatedLedger(path.resolve('unused'), invalidKey, limit), reason('invalid configuration'));
  }
});
