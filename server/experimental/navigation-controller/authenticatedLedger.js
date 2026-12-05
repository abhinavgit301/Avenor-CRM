import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ControllerStateStoreError, openControllerStateStore } from './stateStore.js';

const LOG_FILE = 'policy-ledger.log';
const ZERO_HEAD = '0'.repeat(64);
const HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const DOMAIN = 'navigation-policy-ledger-v1\n';

function validSequence(value) {
  return typeof value === 'string' && value.length <= 16 && DECIMAL.test(value)
    && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
}

export class NavigationLedgerError extends Error {
  constructor(reason, cause) {
    super(`Navigation ledger ${reason}.`, cause ? { cause } : undefined);
    this.name = 'NavigationLedgerError';
    this.reason = reason;
  }
}

function ownedFile(stat, uid) {
  return stat.isFile() && stat.uid === uid && (stat.mode & 0o077) === 0 && stat.nlink === 1;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameVersion(a, b) {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function decodeCheckpoint(payload) {
  let value;
  try {
    value = JSON.parse(payload);
  } catch (error) {
    throw new NavigationLedgerError('invalid checkpoint', error);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
    || !validSequence(value.sequence)
    || typeof value.head !== 'string' || !HEX.test(value.head)
    || !Number.isSafeInteger(value.size) || value.size < 0
    || (value.sequence === '0' && (value.head !== ZERO_HEAD || value.size !== 0))
    || (value.sequence !== '0' && value.size === 0)) {
    throw new NavigationLedgerError('invalid checkpoint');
  }
  const checkpoint = { version: 1, sequence: value.sequence, head: value.head, size: value.size };
  if (payload !== JSON.stringify(checkpoint)) throw new NavigationLedgerError('invalid checkpoint');
  return checkpoint;
}

function encodeRecord(key, sequence, previous, payload) {
  const unsigned = { version: 1, sequence, previous, payload };
  const tag = createHmac('sha256', key).update(DOMAIN).update(JSON.stringify(unsigned)).digest('hex');
  return `${JSON.stringify({ ...unsigned, tag })}\n`;
}

function decodeRecord(key, bytes, sequence, previous) {
  let text;
  let value;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new NavigationLedgerError('invalid record', error);
    }
    throw error;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
    || value.sequence !== sequence || value.previous !== previous || typeof value.payload !== 'string'
    || typeof value.tag !== 'string' || !HEX.test(value.tag)) {
    throw new NavigationLedgerError('invalid record');
  }
  const expected = encodeRecord(key, sequence, previous, value.payload);
  const expectedTag = JSON.parse(expected).tag;
  if (!timingSafeEqual(Buffer.from(value.tag, 'hex'), Buffer.from(expectedTag, 'hex')) || text !== expected) {
    throw new NavigationLedgerError('invalid record');
  }
  return { sequence, head: value.tag, payload: value.payload };
}

function publicHead(checkpoint) {
  return Object.freeze({ sequence: checkpoint.sequence, head: checkpoint.head });
}

async function openLedger(directory, key, maxRecordBytes, initialize) {
  if (!Buffer.isBuffer(key) || key.length !== 32
    || !Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 256 || maxRecordBytes > 65536) {
    throw new NavigationLedgerError('invalid configuration');
  }
  const uid = process.getuid?.();
  const store = await openControllerStateStore(directory);
  const secret = Buffer.from(key);
  const file = path.join(directory, LOG_FILE);
  let handle;
  try {
    if (initialize) {
      try {
        await store.read();
        throw new NavigationLedgerError('already initialized');
      } catch (error) {
        if (!(error instanceof ControllerStateStoreError) || error.reason !== 'uninitialized') throw error;
      }
      handle = await fs.open(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT
        | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await handle.sync();
      const directoryHandle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
      await store.initialize(JSON.stringify({ version: 1, sequence: '0', head: ZERO_HEAD, size: 0 }));
    } else {
      handle = await fs.open(file, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    const snapshot = await store.read();
    let checkpoint = decodeCheckpoint(snapshot.payload);
    let checkpointRevision = snapshot.revision;
    let metadata = await handle.stat();
    const current = await fs.lstat(file);
    if (!ownedFile(metadata, uid) || !ownedFile(current, uid) || !sameFile(metadata, current)
      || !Number.isSafeInteger(metadata.size) || metadata.size !== checkpoint.size) {
      throw new NavigationLedgerError('checkpoint mismatch');
    }

    async function checkFile(expected) {
      await store.assertLeadership();
      const [opened, named] = await Promise.all([handle.stat(), fs.lstat(file)]);
      if (!ownedFile(opened, uid) || !ownedFile(named, uid)
        || !sameVersion(opened, expected) || !sameVersion(named, expected)) {
        throw new NavigationLedgerError('file changed');
      }
    }

    async function checkCheckpoint() {
      const saved = await store.read();
      const value = decodeCheckpoint(saved.payload);
      if (saved.revision !== checkpointRevision || JSON.stringify(value) !== JSON.stringify(checkpoint)) {
        throw new NavigationLedgerError('checkpoint mismatch');
      }
      return saved;
    }

    async function scan(after, limit) {
      await checkCheckpoint();
      await checkFile(metadata);
      let sequence = 0n;
      let head = ZERO_HEAD;
      let position = 0;
      let pending = Buffer.alloc(0);
      const entries = [];
      const buffer = Buffer.alloc(65536);
      while (position < metadata.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, metadata.size - position), position);
        if (bytesRead === 0) throw new NavigationLedgerError('truncated record');
        position += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        let start = 0;
        for (let index = 0; index < chunk.length; index += 1) {
          if (chunk[index] !== 10) continue;
          const part = chunk.subarray(start, index + 1);
          if (pending.length + part.length > maxRecordBytes) throw new NavigationLedgerError('invalid record');
          const recordBytes = Buffer.concat([pending, part]);
          sequence += 1n;
          const record = decodeRecord(secret, recordBytes, sequence.toString(), head);
          head = record.head;
          if (sequence > after && entries.length < limit) entries.push(Object.freeze(record));
          pending = Buffer.alloc(0);
          start = index + 1;
        }
        const remainder = chunk.subarray(start);
        if (pending.length + remainder.length > maxRecordBytes) throw new NavigationLedgerError('invalid record');
        pending = Buffer.concat([pending, remainder]);
      }
      if (pending.length !== 0 || sequence.toString() !== checkpoint.sequence || head !== checkpoint.head) {
        throw new NavigationLedgerError('checkpoint mismatch');
      }
      await checkFile(metadata);
      await checkCheckpoint();
      return Object.freeze(entries);
    }

    await scan(0n, 0);
    let poisoned = false;
    let closing = false;
    let closePromise;
    let tail = Promise.resolve();

    function run(operation) {
      if (closing) return Promise.reject(new NavigationLedgerError('closed'));
      const result = tail.then(async () => {
        if (poisoned) throw new NavigationLedgerError('closed');
        try {
          return await operation();
        } catch (error) {
          if (error instanceof NavigationLedgerError
            && ['conflict', 'invalid request', 'record too large'].includes(error.reason)) throw error;
          poisoned = true;
          if (error instanceof NavigationLedgerError) throw error;
          throw new NavigationLedgerError('unavailable', error);
        }
      });
      tail = result.then(() => undefined, () => undefined);
      return result;
    }

    return Object.freeze({
      head() {
        return run(async () => {
          await checkFile(metadata);
          await checkCheckpoint();
          return publicHead(checkpoint);
        });
      },
      readPage(afterSequence, limit) {
        return run(async () => {
          if (!validSequence(afterSequence)
            || !Number.isInteger(limit) || limit < 1 || limit > 128
            || BigInt(afterSequence) > BigInt(checkpoint.sequence)) {
            throw new NavigationLedgerError('invalid request');
          }
          return scan(BigInt(afterSequence), limit);
        });
      },
      append(expected, payload) {
        return run(async () => {
          if (!expected || typeof expected !== 'object'
            || !validSequence(expected.sequence)
            || typeof expected.head !== 'string' || !HEX.test(expected.head) || typeof payload !== 'string') {
            throw new NavigationLedgerError('invalid request');
          }
          await checkFile(metadata);
          if (expected.sequence !== checkpoint.sequence || expected.head !== checkpoint.head) {
            throw new NavigationLedgerError('conflict');
          }
          const sequence = (BigInt(checkpoint.sequence) + 1n).toString();
          if (!validSequence(sequence)) throw new NavigationLedgerError('invalid checkpoint');
          const contents = encodeRecord(secret, sequence, checkpoint.head, payload);
          const bytes = Buffer.from(contents);
          if (bytes.length > maxRecordBytes) throw new NavigationLedgerError('record too large');
          if (!Number.isSafeInteger(checkpoint.size + bytes.length)) throw new NavigationLedgerError('invalid checkpoint');
          const saved = await checkCheckpoint();
          await handle.writeFile(bytes);
          await handle.sync();
          const after = await handle.stat();
          const named = await fs.lstat(file);
          if (!ownedFile(after, uid) || !ownedFile(named, uid) || !sameVersion(after, named)
            || !sameFile(after, metadata) || after.size !== checkpoint.size + bytes.length) {
            throw new NavigationLedgerError('file changed');
          }
          const next = {
            version: 1, sequence, head: JSON.parse(contents).tag, size: after.size,
          };
          const updated = await store.compareAndSwap(saved.revision, JSON.stringify(next));
          await checkFile(after);
          checkpoint = next;
          checkpointRevision = updated.revision;
          metadata = after;
          return publicHead(next);
        });
      },
      close() {
        if (closePromise) return closePromise;
        closing = true;
        closePromise = (async () => {
          await tail;
          secret.fill(0);
          const errors = [];
          try {
            await handle.close();
          } catch (error) {
            errors.push(error);
          }
          try {
            await store.close();
          } catch (error) {
            errors.push(error);
          }
          if (errors.length) throw new AggregateError(errors, 'Navigation ledger close failed.');
        })();
        return closePromise;
      },
    });
  } catch (error) {
    secret.fill(0);
    const errors = [error];
    try {
      if (handle) await handle.close();
    } catch (closeError) {
      errors.push(closeError);
    }
    try {
      await store.close();
    } catch (closeError) {
      errors.push(closeError);
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Navigation ledger startup and cleanup failed.');
    if (error instanceof NavigationLedgerError) throw error;
    throw new NavigationLedgerError('unavailable', error);
  }
}

// Bootstrap only an independently verified new ledger, never a missing or restored history.
export function bootstrapAuthenticatedLedger(directory, key, maxRecordBytes) {
  return openLedger(directory, key, maxRecordBytes, true);
}

export function startAuthenticatedLedger(directory, key, maxRecordBytes) {
  return openLedger(directory, key, maxRecordBytes, false);
}
