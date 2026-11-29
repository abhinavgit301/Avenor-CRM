import assert from 'node:assert/strict';
import test from 'node:test';
import { compareShadowEntries, reconcileDueShadowBatch, reconcileDueShadowSnapshot } from '../scripts/performance/reconcile-due-shadow.mjs';

const date = new Date('2026-01-01T00:00:00Z');
const entry = (masterId, overrides = {}) => ({ masterId, window: '1y', referenceDate: date, dueDate: date, ...overrides });

test('comparison detects membership, window, dates and stored header inconsistencies', () => {
  const expected = [entry('a'), entry('b'), entry('missing')];
  const stored = [
    entry('a', { window: '6m', referenceDate: new Date('2026-01-02T00:00:00Z') }),
    entry('b', { dueDate: new Date('2026-01-03T00:00:00Z') }),
    entry('extra'),
  ];
  assert.deepEqual(compareShadowEntries(expected, stored, { oneYearCount: 3, sixMonthCount: 0 }), {
    expected: 3, stored: 3, missing: 1, unexpected: 1, changedWindow: 1,
    changedReferenceDate: 1, changedDueDate: 1, headerCountsMatch: false, matches: false,
  });
  assert.equal(compareShadowEntries(expected, expected, { oneYearCount: 3, sixMonthCount: 0 }).matches, true);
  assert.throws(() => compareShadowEntries([entry('a'), entry('a')], [], {}), /duplicate/);
  assert.throws(() => compareShadowEntries([entry('a', { dueDate: new Date('invalid') })], [], {}), /invalid/i);
  assert.throws(() => compareShadowEntries([null], [], {}), /invalid/i);
});

test('reconciliation uses read-only repeatable-read and refuses changed scope or missing snapshots', async () => {
  const commands = [];
  let snapshot = { userId: 'private', ccmId: 'team', role: 'CRE', asOf: date };
  let user = { id: 'private', ccmId: 'other-team', role: 'CRE' };
  const tx = {
    $executeRaw: async (parts) => commands.push(parts.join('?')),
    $queryRaw: async () => snapshot ? [snapshot] : [],
    user: { findFirst: async () => user },
  };
  const db = { $transaction: async (work, options) => {
    assert.equal(options.isolationLevel, 'RepeatableRead');
    return work(tx);
  } };
  await assert.rejects(reconcileDueShadowSnapshot({ db, snapshotId: 'x', asOf: date }), /role or CCM has changed/);
  assert.match(commands[0], /READ ONLY/);
  snapshot = null;
  await assert.rejects(reconcileDueShadowSnapshot({ db, snapshotId: 'x', asOf: date }), /not found/);
  snapshot = { userId: 'private', ccmId: 'team', role: 'CRE', asOf: date };
  user = null;
  await assert.rejects(reconcileDueShadowSnapshot({ db, snapshotId: 'x', asOf: date }), /inactive/);
  await assert.rejects(reconcileDueShadowSnapshot({ db, snapshotId: '', asOf: date }), /snapshot ID/);
  await assert.rejects(reconcileDueShadowSnapshot({ db, snapshotId: 'x', asOf: new Date('invalid') }), /comparison date/);
});

test('batch reconciliation reports every mismatch and rejects incomplete runs', async () => {
  const commands = [];
  const queries = [];
  const snapshots = new Map([
    ['match', { userId: 'u', ccmId: 'team', role: 'CRE', asOf: date, oneYearCount: 0, sixMonthCount: 0 }],
    ['mismatch', { userId: 'u', ccmId: 'team', role: 'CRE', asOf: date, oneYearCount: 1, sixMonthCount: 0 }],
  ]);
  let transactions = 0;
  const tx = {
    $executeRaw: async (parts) => commands.push(parts.join('?')),
    $queryRaw: async (parts, id) => {
      queries.push(id);
      if (parts.join('?').includes('FROM "due_shadow_snapshots"')) {
        return snapshots.has(id) ? [snapshots.get(id)] : [];
      }
      return [];
    },
    user: { findFirst: async () => ({ id: 'u', ccmId: 'team', role: 'CRE' }) },
    masterCallList: { findMany: async () => [] },
  };
  const db = { $transaction: async (work, options) => {
    transactions += 1;
    assert.equal(options.isolationLevel, 'RepeatableRead');
    return work(tx);
  } };
  const result = await reconcileDueShadowBatch({ db, snapshotIds: ['match', 'mismatch'], asOf: date });
  assert.equal(result.checked, 2);
  assert.equal(result.matches, false);
  assert.equal(result.comparisonAsOf.getTime(), date.getTime());
  assert.deepEqual(result.results.map(({ snapshotId, matches }) => [snapshotId, matches]), [
    ['match', true], ['mismatch', false],
  ]);
  assert.equal(result.results[1].headerCountsMatch, false);
  assert.equal(transactions, 2);
  assert.equal(commands.filter((command) => command.includes('READ ONLY')).length, 2);
  await assert.rejects(reconcileDueShadowBatch({ db, snapshotIds: ['match', 'missing', 'mismatch'], asOf: date }), /not found/);
  assert.equal(queries.at(-1), 'missing');
  const before = transactions;
  for (const snapshotIds of [[], ['match', 'match'], [''], Array.from({ length: 21 }, (_, i) => `${i}`)]) {
    await assert.rejects(reconcileDueShadowBatch({ db, snapshotIds, asOf: date }), /snapshot IDs/);
  }
  await assert.rejects(reconcileDueShadowBatch({ db, snapshotIds: ['match'], asOf: new Date('invalid') }), /comparison date/);
  assert.equal(transactions, before);
});

test('batch captures IDs, comparison instant and budget before asynchronous work', async () => {
  const ids = ['first'];
  const asOf = new Date(date);
  const budget = { maxEntries: 1 };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tx = {
    $executeRaw: async () => {},
    $queryRaw: async (parts, id, limit) => {
      if (parts.join('?').includes('FROM "due_shadow_snapshots"')) {
        return [{ userId: 'u', ccmId: 'team', role: 'CRE', asOf: date, oneYearCount: 0, sixMonthCount: 0 }];
      }
      assert.equal(limit, 2);
      return [];
    },
    user: { findFirst: async () => ({ id: 'u', ccmId: 'team', role: 'CRE' }) },
    masterCallList: { findMany: async () => [] },
  };
  const db = { $transaction: async (work) => { await gate; return work(tx); } };
  const pending = reconcileDueShadowBatch({ db, snapshotIds: ids, asOf, budget });
  ids.push('second');
  asOf.setUTCFullYear(2030);
  budget.maxEntries = 100;
  release();
  const result = await pending;
  assert.equal(result.checked, 1);
  assert.equal(result.results[0].snapshotId, 'first');
  assert.equal(result.comparisonAsOf.getTime(), date.getTime());
  assert.equal(result.results[0].comparisonAsOf.getTime(), date.getTime());
});

test('reconciliation validates budgets before opening transactions and fails on stored overflow', async () => {
  let transactions = 0;
  const queries = [];
  const tx = {
    $executeRaw: async () => {},
    $queryRaw: async (parts, ...values) => {
      queries.push({ sql: parts.join('?'), values });
      if (parts.join('?').includes('FROM "due_shadow_snapshots"')) {
        return [{ userId: 'u', ccmId: 'team', role: 'CRE', asOf: date, oneYearCount: 2, sixMonthCount: 0 }];
      }
      return [entry('a'), entry('b')];
    },
    user: { findFirst: async () => ({ id: 'u', ccmId: 'team', role: 'CRE' }) },
    masterCallList: { findMany: async () => { throw new Error('Source scan must not run.'); } },
  };
  const db = { $transaction: async (work) => { transactions += 1; return work(tx); } };
  for (const budget of [
    null, [], { typo: 1 }, { maxSourceRows: 0 }, { maxVisitsPerVehicle: 2001 },
    { maxVisitsPerLoad: 20001 }, { maxEntries: 10001 }, { maxEntries: 1.5 },
  ]) {
    await assert.rejects(reconcileDueShadowSnapshot({ db, snapshotId: 's', asOf: date, budget }), /budget|must be an integer/);
    await assert.rejects(reconcileDueShadowBatch({ db, snapshotIds: ['s'], asOf: date, budget }), /budget|must be an integer/);
  }
  assert.equal(transactions, 0);
  await assert.rejects(reconcileDueShadowSnapshot({
    db, snapshotId: 's', asOf: date, budget: { maxEntries: 1 },
  }), /maxEntries for stored entries/);
  assert.match(queries[1].sql, /LIMIT \?/);
  assert.deepEqual(queries[1].values, ['s', 2]);
});
