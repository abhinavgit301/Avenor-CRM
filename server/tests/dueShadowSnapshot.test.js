import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDueShadowSnapshot } from '../scripts/performance/due-shadow-snapshot.mjs';
import { creDueWhere, getVisibilityWhere } from '../src/controllers/recordsController.js';

const asOf = new Date('2026-11-15T00:00:00Z');
const record = (id) => ({
  id,
  lastServiceDate: new Date('2025-11-01T00:00:00Z'),
  dueDate: new Date('2026-11-01T00:00:00Z'),
});

function fakeDatabase(user = { id: 'cre', role: 'CRE', ccmId: 'team' }) {
  const statements = [];
  const db = {
    $transaction: async (work, options) => {
      db.options = options;
      const tx = {
        user: { findFirst: async () => user },
        $queryRaw: async () => [{ databaseSnapshot: '10:10:' }],
        $executeRaw: async (query, ...values) => {
          statements.push({ query, values });
          if (db.failAt === statements.length) throw new Error('insertion failed');
        },
      };
      return work(tx);
    },
  };
  return { db, statements };
}

test('shadow builder uses authoritative scope, bounded inserts and repeatable read', async () => {
  const { db, statements } = fakeDatabase();
  const records = Array.from({ length: 201 }, (_, index) => record(`record-${index}`));
  const result = await buildDueShadowSnapshot({
    db, userId: 'cre', asOf,
    loadCohorts: async (where, date, user, options) => {
      assert.deepEqual(where, creDueWhere('cre', 'team'));
      assert.equal(date, asOf);
      assert.equal(user.id, 'cre');
      assert.ok(options.db);
      assert.equal(options.maxCandidateVins, 10000);
      assert.equal(options.maxCandidateRows, 20000);
      assert.equal(options.maxDetailRowsPerChunk, 10000);
      assert.equal(options.maxVisitsPerVehicle, 200);
      assert.equal(options.maxVisitsPerChunk, 20000);
      assert.equal(options.maxDueRecords, 5000);
      return { oneYear: records, sixMonth: [] };
    },
  });
  assert.equal(result.oneYearCount, 201);
  assert.equal(result.sixMonthCount, 0);
  assert.match(result.id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(db.options, { isolationLevel: 'RepeatableRead', timeout: 120000, maxWait: 2000 });
  assert.equal(statements.length, 4);
});

test('CCM snapshots use only their current team and reject invalid or duplicate records before inserts', async () => {
  const { db, statements } = fakeDatabase({ id: 'ccm', role: 'CCM', ccmId: 'team' });
  await assert.rejects(buildDueShadowSnapshot({
    db, userId: 'ccm', asOf,
    loadCohorts: async (where) => {
      assert.deepEqual(where, getVisibilityWhere({ role: 'CCM', ccmId: 'team' }));
      return { oneYear: [record('duplicate')], sixMonth: [record('duplicate')] };
    },
  }), /invalid or duplicate/);
  assert.equal(statements.length, 1);
});

test('shadow builder rejects invalid inputs, unknown users, overflow and insertion failures', async () => {
  const { db } = fakeDatabase();
  const valid = { db, userId: 'cre', asOf, loadCohorts: async () => ({ oneYear: [], sixMonth: [] }) };
  await assert.rejects(buildDueShadowSnapshot({ ...valid, userId: '' }), /user ID/);
  await assert.rejects(buildDueShadowSnapshot({ ...valid, asOf: new Date('invalid') }), /as-of/);
  await assert.rejects(buildDueShadowSnapshot({ ...valid, maxRecords: 10001 }), /maxRecords/);
  await assert.rejects(buildDueShadowSnapshot({ ...valid, maxCandidateVins: 10001 }), /maxCandidateVins/);
  await assert.rejects(buildDueShadowSnapshot({ ...valid, maxCandidateVins: 0 }), /maxCandidateVins/);
  for (const [field, value] of [
    ['maxCandidateRows', 0], ['maxCandidateRows', 20001],
    ['maxDetailRowsPerChunk', 0], ['maxDetailRowsPerChunk', 10001],
    ['maxVisitsPerVehicle', 0], ['maxVisitsPerVehicle', 2001],
    ['maxVisitsPerChunk', 0], ['maxVisitsPerChunk', 20001],
  ]) {
    await assert.rejects(buildDueShadowSnapshot({ ...valid, [field]: value }), new RegExp(field));
  }
  await assert.rejects(buildDueShadowSnapshot({ ...valid, db: fakeDatabase(null).db }), /active CRE or CCM/);
  await assert.rejects(buildDueShadowSnapshot({
    ...valid, maxRecords: 1, loadCohorts: async () => ({ oneYear: [record('a'), record('b')], sixMonth: [] }),
  }), /exceeds/);
  await assert.rejects(buildDueShadowSnapshot({
    ...valid, loadCohorts: async () => ({ oneYear: [null], sixMonth: [] }),
  }), /invalid or duplicate/);
  const limited = fakeDatabase();
  await assert.rejects(buildDueShadowSnapshot({
    ...valid, db: limited.db, maxRecords: 1, maxCandidateVins: 2, maxCandidateRows: 3, maxDetailRowsPerChunk: 4,
    maxVisitsPerVehicle: 5, maxVisitsPerChunk: 6,
    loadCohorts: async (where, date, user, options) => {
      assert.equal(options.maxDueRecords, 1);
      assert.equal(options.maxCandidateVins, 2);
      assert.equal(options.maxCandidateRows, 3);
      assert.equal(options.maxDetailRowsPerChunk, 4);
      assert.equal(options.maxVisitsPerVehicle, 5);
      assert.equal(options.maxVisitsPerChunk, 6);
      throw new Error('Due cohort exceeds maxDueRecords.');
    },
  }), /exceeds maxDueRecords/);
  assert.equal(limited.statements.length, 1);
  const failing = fakeDatabase();
  failing.db.failAt = 2;
  await assert.rejects(buildDueShadowSnapshot({ ...valid, db: failing.db }), /insertion failed/);
});
