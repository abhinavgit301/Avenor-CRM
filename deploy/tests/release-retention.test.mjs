import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const isWindows = process.platform === 'win32';
const controlSource = path.resolve('deploy/lakshmi-hyundai-deploy-control');
const finalizeSource = path.resolve('deploy/finalize-release.sh');

function sha(ch) {
  return String(ch).repeat(40);
}

function createRelease(releasesDir, name, { mtimeSec, complete = true, seal = false } = {}) {
  const dir = path.join(releasesDir, name);
  mkdirSync(path.join(dir, 'server', 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'client', 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'server', 'src', 'server.js'), 'console.log("ok");\n');
  if (complete) {
    writeFileSync(path.join(dir, 'client', 'dist', 'index.html'), '<html></html>\n');
    writeFileSync(path.join(dir, 'RELEASE_COMMIT'), `${name}\n`);
  }
  if (mtimeSec) {
    const dt = new Date(mtimeSec * 1000);
    utimesSync(dir, dt, dt);
  }
  if (seal) {
    chmodSync(path.join(dir, 'server', 'src', 'server.js'), 0o444);
    chmodSync(dir, 0o555);
  }
  return dir;
}

function withRetentionFixture(callback) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lhcrm-retention-'));
  const appRoot = path.join(root, 'app');
  const releases = path.join(appRoot, 'releases');
  const incoming = path.join(appRoot, 'incoming');
  const binDir = path.join(root, 'bin');
  const control = path.join(root, 'lakshmi-hyundai-deploy-control');
  const finalize = path.join(root, 'finalize-release.sh');
  mkdirSync(releases, { recursive: true });
  mkdirSync(incoming, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const controlText = readFileSync(controlSource, 'utf8')
    .replace('if [[ ${EUID:-$(id -u)} -ne 0 ]]; then', 'if false; then')
    .replaceAll('/opt/lakshmi-hyundai', appRoot);
  writeFileSync(control, controlText);
  chmodSync(control, 0o755);

  const finalizeText = readFileSync(finalizeSource, 'utf8')
    .replace('[[ "$(id -un)" == lakshmi-deploy ]]', 'true')
    .replaceAll('/opt/lakshmi-hyundai', appRoot)
    .replaceAll('/usr/local/sbin/lakshmi-hyundai-deploy-control', control);
  writeFileSync(finalize, finalizeText);
  chmodSync(finalize, 0o755);

  const sudoStub = path.join(binDir, 'sudo');
  writeFileSync(sudoStub, '#!/usr/bin/env bash\nshift\nexec "$@"\n');
  chmodSync(sudoStub, 0o755);

  try {
    callback({ root, appRoot, releases, incoming, binDir, control, finalize });
  } finally {
    // Restore writable permissions on any remaining sealed dirs before cleanup
    rmSync(root, { recursive: true, force: true });
  }
}

function runPrune(control, releaseId, envExtra = {}) {
  return spawnSync('bash', [control, 'prune-releases', releaseId], {
    encoding: 'utf8',
    env: { ...process.env, SUDO_USER: 'lakshmi-deploy', ...envExtra },
    timeout: 15_000,
  });
}

test('prune-releases keeps top 5 recent, current, previous, baseline, and incomplete releases while removing old sealed ones', { skip: isWindows }, () => {
  withRetentionFixture(({ appRoot, releases, control }) => {
    const baseTime = 1_700_000_000;
    const oldCurrent = createRelease(releases, sha('1'), { mtimeSec: baseTime + 10 });
    const oldPrevious = createRelease(releases, sha('2'), { mtimeSec: baseTime + 20 });
    const eligibleOld1 = createRelease(releases, sha('3'), { mtimeSec: baseTime + 30, seal: true });
    const eligibleOld2 = createRelease(releases, sha('4'), { mtimeSec: baseTime + 40 });
    const recent1 = createRelease(releases, sha('5'), { mtimeSec: baseTime + 100 });
    const recent2 = createRelease(releases, sha('6'), { mtimeSec: baseTime + 200 });
    const recent3 = createRelease(releases, sha('7'), { mtimeSec: baseTime + 300 });
    const recent4 = createRelease(releases, sha('8'), { mtimeSec: baseTime + 400 });
    const recent5 = createRelease(releases, sha('9'), { mtimeSec: baseTime + 500 });
    const baseline = createRelease(releases, 'baseline-7fec106', { mtimeSec: baseTime + 1, complete: false });
    const initial = createRelease(releases, 'initial', { mtimeSec: baseTime + 2, complete: false });
    const incompleteSha = createRelease(releases, sha('a'), { mtimeSec: baseTime + 5, complete: false });
    const stagingDir = path.join(releases, `.staging-${sha('b')}`);
    mkdirSync(stagingDir, { recursive: true });

    symlinkSync(oldCurrent, path.join(appRoot, 'current'), 'dir');
    symlinkSync(oldPrevious, path.join(releases, 'previous'), 'dir');

    const res = runPrune(control, sha('1'));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`PRUNE removed: ${sha('3')}`));
    assert.match(res.stdout, new RegExp(`PRUNE removed: ${sha('4')}`));
    assert.match(res.stdout, new RegExp(`SKIP incomplete release: ${sha('a')}`));

    assert.equal(existsSync(oldCurrent), true);
    assert.equal(existsSync(oldPrevious), true);
    assert.equal(existsSync(eligibleOld1), false);
    assert.equal(existsSync(eligibleOld2), false);
    for (const dir of [recent1, recent2, recent3, recent4, recent5, baseline, initial, incompleteSha, stagingDir]) {
      assert.equal(existsSync(dir), true);
    }

    // Idempotent second run
    const second = runPrune(control, sha('1'));
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stdout, /PRUNE removed:/);
  });
});

test('prune-releases refuses when .deployment-state exists or current symlink is broken, and tolerates broken previous symlink', { skip: isWindows }, () => {
  withRetentionFixture(({ appRoot, releases, control }) => {
    const r1 = createRelease(releases, sha('1'), { mtimeSec: 1_700_000_001 });
    symlinkSync(r1, path.join(appRoot, 'current'), 'dir');
    writeFileSync(path.join(releases, '.deployment-state'), 'active\n');

    const withState = runPrune(control, sha('1'));
    assert.notEqual(withState.status, 0);
    assert.match(withState.stderr, /Deployment state file exists/);
    rmSync(path.join(releases, '.deployment-state'));

    symlinkSync(path.join(releases, sha('f')), path.join(releases, 'previous'), 'dir');
    const brokenPrev = runPrune(control, sha('1'));
    assert.equal(brokenPrev.status, 0, brokenPrev.stderr);
    assert.match(brokenPrev.stderr, /previous release symlink is broken/);
    assert.equal(existsSync(r1), true);

    rmSync(path.join(appRoot, 'current'));
    symlinkSync(path.join(releases, sha('e')), path.join(appRoot, 'current'), 'dir');
    const brokenCurr = runPrune(control, sha('1'));
    assert.notEqual(brokenCurr.status, 0);
    assert.match(brokenCurr.stderr, /Current release symlink is broken/);
  });
});

test('finalize-release.sh remains non-fatal if prune-releases fails', { skip: isWindows }, () => {
  withRetentionFixture(({ appRoot, releases, incoming, binDir, control, finalize }) => {
    const prev = createRelease(releases, sha('0'), { mtimeSec: 1_700_000_050 });
    const active = createRelease(releases, sha('1'), { mtimeSec: 1_700_000_100 });
    symlinkSync(active, path.join(appRoot, 'current'), 'dir');
    writeFileSync(path.join(releases, '.deployment-state'), `${sha('1')}\t${prev}\t${active}\tactivated\n`);
    writeFileSync(path.join(incoming, `${sha('1')}.tar.gz`), 'x');
    writeFileSync(control, '#!/usr/bin/env bash\nexit 1\n');
    chmodSync(control, 0o755);

    const res = spawnSync('bash', [finalize, sha('1')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      timeout: 15_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /WARNING: release retention cleanup failed/);
    assert.match(res.stdout, new RegExp(`Finalized healthy release ${sha('1')}`));
    assert.equal(existsSync(active), true);
  });
});
