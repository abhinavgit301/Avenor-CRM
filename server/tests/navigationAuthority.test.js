import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  NavigationAuthorityError,
  readNavigationAuthority,
  requireNavigationAuthority,
  withNavigationAuthorityRead,
} from '../src/utils/navigationAuthority.js';

const incarnation = 'a'.repeat(64);
const otherIncarnation = 'b'.repeat(64);
const revision = 'c'.repeat(64);
const otherRevision = 'd'.repeat(64);
const binding = { incarnation, revision };

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'navigation-authority-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'authority.json') };
}

function document(overrides = {}) {
  const now = Date.now();
  return {
    version: 1,
    incarnation,
    revision,
    state: 'open',
    issuedAtMs: now - 1000,
    expiresAtMs: now + 30_000,
    ...overrides,
  };
}

async function writeAuthority(file, value) {
  const replacement = `${file}.replacement`;
  await writeFile(replacement, `${JSON.stringify(value)}\n`);
  await rename(replacement, file);
}

function rejectsReason(reason) {
  return (error) => error instanceof NavigationAuthorityError && error.reason === reason;
}

test('missing, inaccessible and non-file authorities fail closed', async (t) => {
  const { dir, file } = await fixture(t);
  await assert.rejects(readNavigationAuthority(file), rejectsReason('unavailable'));
  await writeFile(file, 'not a directory');
  await assert.rejects(readNavigationAuthority(path.join(file, 'authority.json')), rejectsReason('unavailable'));
  await mkdir(path.join(dir, 'directory'));
  await assert.rejects(readNavigationAuthority(path.join(dir, 'directory')), rejectsReason('invalid'));
  await assert.rejects(readNavigationAuthority('relative.json'), rejectsReason('unavailable'));
});

test('permission denial when opening an authority fails closed', async (t) => {
  const { file } = await fixture(t);
  await writeAuthority(file, document());
  t.mock.method(fs, 'open', async () => {
    const error = new Error('Permission denied');
    error.code = 'EACCES';
    throw error;
  });
  await assert.rejects(readNavigationAuthority(file), (error) => (
    error instanceof NavigationAuthorityError && error.reason === 'unavailable' && error.cause.code === 'EACCES'
  ));
});

test('invalid, noncanonical, oversized, and stale authorities fail closed', async (t) => {
  const { file } = await fixture(t);
  for (const text of [
    '{',
    `${JSON.stringify(document({ incarnation: 'not-an-incarnation' }))}\n`,
    `${JSON.stringify(document({ state: 'OPEN' }))}\n`,
    `${JSON.stringify(document({ extra: true }))}\n`,
    `${JSON.stringify(document())}`,
    `${' '.repeat(1025)}\n`,
  ]) {
    await writeFile(file, text);
    await assert.rejects(readNavigationAuthority(file), NavigationAuthorityError);
  }
  const now = Date.now();
  for (const value of [
    document({ issuedAtMs: now - 2000, expiresAtMs: now - 1000 }),
    document({ issuedAtMs: now + 60_000, expiresAtMs: now + 90_000 }),
    document({ issuedAtMs: now - 1000, expiresAtMs: now + 60_000 }),
  ]) {
    await writeAuthority(file, value);
    await assert.rejects(readNavigationAuthority(file), NavigationAuthorityError);
  }
});

test('closed gate rejects checks and does not execute operations', async (t) => {
  const { file } = await fixture(t);
  await writeAuthority(file, document({ state: 'closed' }));
  let called = false;
  await assert.rejects(readNavigationAuthority(file), rejectsReason('closed'));
  await assert.rejects(withNavigationAuthorityRead(file, binding, () => { called = true; }), rejectsReason('closed'));
  assert.equal(called, false);
});

test('incarnation rotation fences old bindings even if the gate reopens', async (t) => {
  const { file } = await fixture(t);
  await writeAuthority(file, document());
  assert.equal((await requireNavigationAuthority(file, binding)).incarnation, incarnation);
  for (const invalid of [undefined, incarnation, { incarnation }, { incarnation, revision: 'bad' }]) {
    await assert.rejects(requireNavigationAuthority(file, invalid), rejectsReason('invalid binding'));
  }
  await writeAuthority(file, document({ incarnation: otherIncarnation, revision: otherRevision }));
  await assert.rejects(requireNavigationAuthority(file, binding), rejectsReason('incarnation changed'));
  assert.equal((await requireNavigationAuthority(file, {
    incarnation: otherIncarnation, revision: otherRevision,
  })).incarnation, otherIncarnation);
});

test('a revised authority rejects an old binding before a read can run', async (t) => {
  const { file } = await fixture(t);
  await writeAuthority(file, document({ revision: otherRevision }));
  let called = false;
  await assert.rejects(requireNavigationAuthority(file, binding), rejectsReason('revision changed'));
  await assert.rejects(withNavigationAuthorityRead(file, binding, () => { called = true; }), rejectsReason('revision changed'));
  assert.equal(called, false);
  assert.equal((await requireNavigationAuthority(file, { incarnation, revision: otherRevision })).revision, otherRevision);
});

test('a process restart cannot reopen or rewrite a closed authority', async (t) => {
  const { file } = await fixture(t);
  await writeAuthority(file, document({ state: 'closed' }));
  const before = await readFile(file, 'utf8');
  const moduleUrl = new URL('../src/utils/navigationAuthority.js', import.meta.url).href;
  const script = `import { readNavigationAuthority } from ${JSON.stringify(moduleUrl)};
    try { await readNavigationAuthority(process.argv[1]); process.exitCode = 1; }
    catch (error) { if (error.reason !== 'closed') process.exitCode = 2; }`;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, file]);
  assert.equal(await readFile(file, 'utf8'), before);
  await assert.rejects(readNavigationAuthority(file), rejectsReason('closed'));
});

for (const change of ['close', 'rotate', 'renew', 'reuse-revision', 'expire', 'remove']) {
  test(`authority ${change} during a read prevents its result from returning`, async (t) => {
    const { file } = await fixture(t);
    await writeAuthority(file, document());
    let started;
    let resume;
    const ready = new Promise((resolve) => { started = resolve; });
    const pause = new Promise((resolve) => { resume = resolve; });
    const operation = withNavigationAuthorityRead(file, binding, async () => {
      started();
      await pause;
      return 'sensitive result';
    });
    await ready;
    if (change === 'remove') {
      await rm(file);
    } else {
      await writeAuthority(file, document({
        revision: change === 'reuse-revision' ? revision : otherRevision,
        ...(change === 'close' ? { state: 'closed' } : {}),
        ...(change === 'rotate' ? { incarnation: otherIncarnation } : {}),
        ...(change === 'reuse-revision' ? { expiresAtMs: Date.now() + 40_000 } : {}),
        ...(change === 'expire' ? { issuedAtMs: Date.now() - 2000, expiresAtMs: Date.now() - 1000 } : {}),
      }));
    }
    resume();
    await assert.rejects(operation, NavigationAuthorityError);
  });
}

test('unchanged authority permits a bound read', async (t) => {
  const { file } = await fixture(t);
  await writeAuthority(file, document());
  assert.equal(await withNavigationAuthorityRead(file, binding, async () => 'one result'), 'one result');
});
