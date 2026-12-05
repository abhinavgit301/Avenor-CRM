import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const STATE_FILE = 'controller-state.json';
const LOCK_FILE = 'controller-leader.lock';
const MAX_STATE_BYTES = 1024 * 1024;
const REVISION = /^[0-9a-f]{64}$/;

export class ControllerStateStoreError extends Error {
  constructor(reason, cause) {
    super(`Controller state store ${reason}.`, cause ? { cause } : undefined);
    this.name = 'ControllerStateStoreError';
    this.reason = reason;
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function validOwnedFile(stat, uid) {
  return stat.isFile() && stat.uid === uid && (stat.mode & 0o077) === 0 && stat.nlink === 1;
}

function encodeState(revision, payload) {
  if (!REVISION.test(revision) || typeof payload !== 'string') {
    throw new ControllerStateStoreError('invalid state');
  }
  const contents = `${JSON.stringify({ version: 1, revision, payload })}\n`;
  if (Buffer.byteLength(contents) > MAX_STATE_BYTES) {
    throw new ControllerStateStoreError('state too large');
  }
  return contents;
}

function decodeState(contents) {
  let state;
  try {
    state = JSON.parse(contents);
  } catch (error) {
    throw new ControllerStateStoreError('invalid state', error);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)
    || state.version !== 1 || typeof state.revision !== 'string' || !REVISION.test(state.revision)
    || typeof state.payload !== 'string' || contents !== encodeState(state.revision, state.payload)) {
    throw new ControllerStateStoreError('invalid state');
  }
  return Object.freeze({ revision: state.revision, payload: state.payload });
}

// The directory and every ancestor must be protected by the trusted controller operator.
// The persistent leader lock is never removed automatically, including on clean shutdown.
export async function openControllerStateStore(directory) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function'
    || typeof process.geteuid !== 'function' || process.getuid() !== process.geteuid()
    || !constants.O_NOFOLLOW || !constants.O_DIRECTORY
    || typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new ControllerStateStoreError('unsupported configuration');
  }

  const uid = process.getuid();
  const lockPath = path.join(directory, LOCK_FILE);
  const statePath = path.join(directory, STATE_FILE);
  let directoryHandle;
  let lockHandle;
  try {
    const before = await fs.lstat(directory);
    if (!before.isDirectory() || before.uid !== uid || (before.mode & 0o077) !== 0) {
      throw new ControllerStateStoreError('unsafe directory');
    }
    directoryHandle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const opened = await directoryHandle.stat();
    if (!sameFile(before, opened)) throw new ControllerStateStoreError('directory changed');
    lockHandle = await fs.open(
      lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600,
    );
    await lockHandle.writeFile(`${randomBytes(32).toString('hex')}\n`);
    await lockHandle.sync();
    await directoryHandle.sync();
  } catch (error) {
    if (lockHandle) await lockHandle.close();
    if (directoryHandle) await directoryHandle.close();
    if (error instanceof ControllerStateStoreError) throw error;
    throw new ControllerStateStoreError(error.code === 'EEXIST' ? 'leader already present' : 'unavailable', error);
  }

  let poisoned = false;
  let closed = false;
  let closing = false;
  let closePromise;
  let seenState = false;
  let tail = Promise.resolve();

  async function checkLeader() {
    const [opened, current, directoryStat, currentDirectory] = await Promise.all([
      lockHandle.stat(), fs.lstat(lockPath), directoryHandle.stat(), fs.lstat(directory),
    ]);
    if (!validOwnedFile(opened, uid) || !validOwnedFile(current, uid)
      || !sameFile(opened, current) || !sameFile(directoryStat, currentDirectory)
      || !currentDirectory.isDirectory() || currentDirectory.uid !== uid || (currentDirectory.mode & 0o077) !== 0) {
      throw new ControllerStateStoreError('leader or directory changed');
    }
  }

  async function readState() {
    let handle;
    try {
      handle = await fs.open(statePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (seenState) throw new ControllerStateStoreError('state disappeared');
        return null;
      }
      throw error;
    }
    try {
      const before = await handle.stat();
      if (!validOwnedFile(before, uid) || before.size > MAX_STATE_BYTES) {
        throw new ControllerStateStoreError('invalid state file');
      }
      const buffer = Buffer.alloc(MAX_STATE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, length);
        if (result.bytesRead === 0) break;
        length += result.bytesRead;
      }
      const [after, current] = await Promise.all([handle.stat(), fs.lstat(statePath)]);
      if (!validOwnedFile(after, uid) || !validOwnedFile(current, uid)
        || !sameFile(before, after) || !sameFile(after, current) || before.size !== after.size
        || length !== after.size || length > MAX_STATE_BYTES
        || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        throw new ControllerStateStoreError('state file changed');
      }
      let state;
      try {
        const contents = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
        state = decodeState(contents);
      } catch (error) {
        if (error instanceof ControllerStateStoreError || error instanceof TypeError) {
          throw new ControllerStateStoreError('corrupt state', error);
        }
        throw error;
      }
      seenState = true;
      return state;
    } finally {
      await handle.close();
    }
  }

  async function writeState(contents) {
    const temporary = path.join(directory, `.controller-state-${randomBytes(16).toString('hex')}.tmp`);
    const handle = await fs.open(
      temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600,
    );
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await checkLeader();
    await fs.rename(temporary, statePath);
    await directoryHandle.sync();
  }

  function run(operation) {
    if (closing) return Promise.reject(new ControllerStateStoreError('closed'));
    const result = tail.then(async () => {
      if (closed || poisoned) throw new ControllerStateStoreError('closed');
      try {
        await checkLeader();
        return await operation();
      } catch (error) {
        if (error instanceof ControllerStateStoreError
          && ['conflict', 'uninitialized', 'already initialized', 'invalid state', 'state too large'].includes(error.reason)) {
          throw error;
        }
        poisoned = true;
        if (error instanceof ControllerStateStoreError) throw error;
        throw new ControllerStateStoreError('unavailable', error);
      }
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  return Object.freeze({
    assertLeadership() {
      return run(async () => undefined);
    },
    read() {
      return run(async () => {
        const state = await readState();
        if (!state) throw new ControllerStateStoreError('uninitialized');
        return state;
      });
    },
    initialize(payload) {
      return run(async () => {
        const revision = randomBytes(32).toString('hex');
        const contents = encodeState(revision, payload);
        if (await readState()) throw new ControllerStateStoreError('already initialized');
        await writeState(contents);
        seenState = true;
        return Object.freeze({ revision, payload });
      });
    },
    compareAndSwap(expectedRevision, payload) {
      return run(async () => {
        if (typeof expectedRevision !== 'string' || !REVISION.test(expectedRevision)) {
          throw new ControllerStateStoreError('invalid state');
        }
        const revision = randomBytes(32).toString('hex');
        const contents = encodeState(revision, payload);
        const current = await readState();
        if (!current) throw new ControllerStateStoreError('uninitialized');
        if (current.revision !== expectedRevision) throw new ControllerStateStoreError('conflict');
        await writeState(contents);
        return Object.freeze({ revision, payload });
      });
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        await tail;
        closed = true;
        try {
          await lockHandle.close();
        } finally {
          await directoryHandle.close();
        }
      })();
      return closePromise;
    },
  });
}
