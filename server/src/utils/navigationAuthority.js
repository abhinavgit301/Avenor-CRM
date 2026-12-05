import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE_BYTES = 1024;
const MAX_VALIDITY_MS = 60_000;
const TOKEN = /^[0-9a-f]{64}$/;

export class NavigationAuthorityError extends Error {
  constructor(reason, cause) {
    super(`Navigation authority ${reason}.`, cause ? { cause } : undefined);
    this.name = 'NavigationAuthorityError';
    this.reason = reason;
  }
}

function sameFile(a, b) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function parseAuthority(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new NavigationAuthorityError('invalid', error);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1 || typeof value.incarnation !== 'string' || !TOKEN.test(value.incarnation)
    || typeof value.revision !== 'string' || !TOKEN.test(value.revision)
    || !['open', 'closed'].includes(value.state)
    || !Number.isSafeInteger(value.issuedAtMs) || !Number.isSafeInteger(value.expiresAtMs)
    || value.issuedAtMs < 0 || value.expiresAtMs <= value.issuedAtMs
    || value.expiresAtMs - value.issuedAtMs > MAX_VALIDITY_MS) {
    throw new NavigationAuthorityError('invalid');
  }
  const canonical = {
    version: 1,
    incarnation: value.incarnation,
    revision: value.revision,
    state: value.state,
    issuedAtMs: value.issuedAtMs,
    expiresAtMs: value.expiresAtMs,
  };
  if (text !== `${JSON.stringify(canonical)}\n`) throw new NavigationAuthorityError('invalid');
  return canonical;
}

// Reads are deliberately uncached. The authority directory and its writers must be trusted.
export async function readNavigationAuthority(authorityPath) {
  if (typeof authorityPath !== 'string' || !path.isAbsolute(authorityPath)) {
    throw new NavigationAuthorityError('unavailable');
  }
  let handle;
  let text;
  try {
    const before = await fs.lstat(authorityPath, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_FILE_BYTES)) {
      throw new NavigationAuthorityError('invalid');
    }
    handle = await fs.open(authorityPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(before, opened)) throw new NavigationAuthorityError('changed');
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const current = await fs.lstat(authorityPath, { bigint: true });
    if (length > MAX_FILE_BYTES || !sameFile(opened, after) || !sameFile(after, current)
      || BigInt(length) !== after.size) throw new NavigationAuthorityError('changed');
    text = buffer.subarray(0, length).toString('utf8');
  } catch (error) {
    if (error instanceof NavigationAuthorityError) throw error;
    throw new NavigationAuthorityError('unavailable', error);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        throw new NavigationAuthorityError('unavailable', error);
      }
    }
  }

  const authority = parseAuthority(text);
  const now = Date.now();
  if (now < authority.issuedAtMs || now >= authority.expiresAtMs) {
    throw new NavigationAuthorityError('stale');
  }
  if (authority.state !== 'open') throw new NavigationAuthorityError('closed');
  return Object.freeze(authority);
}

export async function requireNavigationAuthority(authorityPath, expected) {
  if (!expected || typeof expected.incarnation !== 'string' || !TOKEN.test(expected.incarnation)
    || typeof expected.revision !== 'string' || !TOKEN.test(expected.revision)) {
    throw new NavigationAuthorityError('invalid binding');
  }
  const authority = await readNavigationAuthority(authorityPath);
  if (authority.incarnation !== expected.incarnation) throw new NavigationAuthorityError('incarnation changed');
  if (authority.revision !== expected.revision) throw new NavigationAuthorityError('revision changed');
  return authority;
}

export async function requireUnchangedNavigationAuthority(authorityPath, expected) {
  if (!expected || typeof expected.incarnation !== 'string' || !TOKEN.test(expected.incarnation)
    || typeof expected.revision !== 'string' || !TOKEN.test(expected.revision)
    || !Number.isSafeInteger(expected.issuedAtMs) || !Number.isSafeInteger(expected.expiresAtMs)) {
    throw new NavigationAuthorityError('invalid binding');
  }
  const current = await requireNavigationAuthority(authorityPath, expected);
  if (current.issuedAtMs !== expected.issuedAtMs
    || current.expiresAtMs !== expected.expiresAtMs) throw new NavigationAuthorityError('changed');
  return current;
}

// The callback must not commit, publish, cache, or otherwise expose its result or side effects.
export async function withNavigationAuthorityRead(authorityPath, expected, read) {
  if (typeof read !== 'function') throw new NavigationAuthorityError('invalid operation');
  const before = await requireNavigationAuthority(authorityPath, expected);
  const result = await read();
  await requireUnchangedNavigationAuthority(authorityPath, before);
  return result;
}
