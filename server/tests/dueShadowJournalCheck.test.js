import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDueShadowJournal, checkScopedDueShadowJournal, inspectDueShadowJournal } from '../scripts/performance/due-shadow-journal-check.mjs';

const date = new Date('2026-11-15T00:00:00Z');

test('diagnostic preserves exact evaluation time and reports only observed changes', async () => {
  const tx = { $queryRaw: async () => [{ asOf: date, changesObserved: true }] };
  assert.deepEqual(await inspectDueShadowJournal(tx, { snapshotId: 'snapshot', asOf: date }), {
    changesObserved: true, exactEvaluationTime: true,
  });
  assert.deepEqual(await inspectDueShadowJournal(tx, { snapshotId: 'snapshot', asOf: new Date(date.getTime() + 1) }), {
    changesObserved: true, exactEvaluationTime: false,
  });
  await assert.rejects(inspectDueShadowJournal(tx, { snapshotId: '', asOf: date }), /snapshot ID/);
  await assert.rejects(inspectDueShadowJournal(tx, { snapshotId: 'snapshot', asOf: new Date('invalid') }), /comparison date/);
  await assert.rejects(inspectDueShadowJournal({ $queryRaw: async () => [] }, { snapshotId: 'snapshot', asOf: date }), /not found/);
  await assert.rejects(inspectDueShadowJournal({
    $queryRaw: async () => [{ asOf: date, changesObserved: null }],
  }, { snapshotId: 'snapshot', asOf: date }), /Invalid/);
});

test('diagnostic wrapper uses read-only repeatable-read and propagates database errors', async () => {
  const failure = new Error('journal unavailable');
  const statements = [];
  const db = { $transaction: async (work, options) => {
    assert.equal(options.isolationLevel, 'RepeatableRead');
    return work({
      $executeRaw: async (parts) => statements.push(parts.join('?')),
      $queryRaw: async () => { throw failure; },
    });
  } };
  await assert.rejects(checkDueShadowJournal({ db, snapshotId: 'snapshot', asOf: date }), (error) => error === failure);
  assert.match(statements[0], /READ ONLY/);
  assert.match(statements[1], /statement_timeout/);
});

test('scoped diagnostic checks current scope and journal in the same read transaction', async () => {
  const statements = [];
  const snapshot = { userId: 'u', ccmId: 'team', role: 'CRE', asOf: date };
  let user = { id: 'u', ccmId: 'team', role: 'CRE' };
  let journalReads = 0;
  const db = { $transaction: async (work, options) => {
    assert.equal(options.isolationLevel, 'RepeatableRead');
    return work({
      $executeRaw: async (parts) => statements.push(parts.join('?')),
      $queryRaw: async (parts) => {
        if (parts.join('?').includes('FROM "due_shadow_snapshots" WHERE')) return [snapshot];
        journalReads += 1;
        return [{ asOf: date, changesObserved: false }];
      },
      user: { findFirst: async ({ where }) => {
        assert.deepEqual(where, { id: 'u', status: 'active', role: { in: ['CRE', 'CCM'] } });
        return user;
      } },
    });
  } };
  assert.deepEqual(await checkScopedDueShadowJournal({ db, snapshotId: 'snapshot', asOf: date }), {
    changesObserved: false, exactEvaluationTime: true,
  });
  assert.match(statements[0], /READ ONLY/);
  assert.match(statements[1], /statement_timeout/);
  for (const invalid of [null, { ...user, role: 'CCM' }, { ...user, ccmId: 'other' }]) {
    user = invalid;
    await assert.rejects(checkScopedDueShadowJournal({ db, snapshotId: 'snapshot', asOf: date }), /inactive or its role or CCM has changed/);
  }
  assert.equal(journalReads, 1);
  await assert.rejects(checkScopedDueShadowJournal({ db, snapshotId: '', asOf: date }), /snapshot ID/);
  await assert.rejects(checkScopedDueShadowJournal({ db, snapshotId: 'snapshot', asOf: new Date('invalid') }), /comparison date/);
});
