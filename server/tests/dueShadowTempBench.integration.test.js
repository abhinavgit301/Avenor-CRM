import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { loadPrisma, openVerifiedClient, resolveTarget, serverDir } from '../scripts/performance/perf-db.mjs';

const require = createRequire(import.meta.url);
const { Prisma } = require('@prisma/client');

test('shadow snapshot migration and atomic writes work in temporary PostgreSQL tables', {
  skip: process.env.DUE_SHADOW_TEMP_BENCH_TEST !== 'true',
  timeout: 30000,
}, async () => {
  const args = { flags: new Set(), values: { 'env-file': path.join(serverDir, '.env.bench.seed') } };
  const target = resolveTarget(args, { write: true });
  assert.equal(target.isBench, true);
  const client = await openVerifiedClient(target, { write: true, requireTables: false });
  process.env.DATABASE_URL = target.url.toString();
  const { buildDueShadowSnapshot } = await import('../scripts/performance/due-shadow-snapshot.mjs');
  let begun = false;
  try {
    await client.query('BEGIN');
    begun = true;
    await client.query('SET LOCAL search_path = pg_temp');
    let sql = await readFile(new URL('../prisma/migrations/20261122000000_due_shadow_snapshot/migration.sql', import.meta.url), 'utf8');
    assert.equal((sql.match(/CREATE TABLE "due_shadow_/g) || []).length, 2);
    sql = sql.replaceAll('CREATE TABLE "due_shadow_', 'CREATE TEMP TABLE "due_shadow_');
    await client.query(sql);
    const tables = await client.query(`
      SELECT relname, relpersistence FROM pg_class
      WHERE relnamespace = pg_my_temp_schema()
        AND relname IN ('due_shadow_snapshots', 'due_shadow_snapshot_entries')
    `);
    assert.equal(tables.rowCount, 2);
    assert.ok(tables.rows.every((row) => row.relpersistence === 't'));
    let failAt = 0;
    let calls = 0;
    const tx = {
      user: { findFirst: async () => ({ id: 'cre', role: 'CRE', ccmId: 'team' }) },
      $queryRaw: async (query, ...values) => {
        const statement = Prisma.sql(query, ...values);
        return (await client.query(statement.text, statement.values)).rows;
      },
      $executeRaw: async (query, ...values) => {
        calls += 1;
        if (calls === failAt) throw new Error('injected write failure');
        const statement = Array.isArray(query) ? Prisma.sql(query, ...values) : query;
        return client.query(statement.text, statement.values);
      },
    };
    const db = {
      $transaction: async (work, options) => {
        assert.equal(options.isolationLevel, 'RepeatableRead');
        await client.query('SAVEPOINT shadow_build');
        try {
          const result = await work(tx);
          await client.query('RELEASE SAVEPOINT shadow_build');
          return result;
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT shadow_build');
          await client.query('RELEASE SAVEPOINT shadow_build');
          throw error;
        }
      },
    };
    const asOf = new Date('2026-11-15T00:00:00Z');
    const loadCohorts = async () => ({
      oneYear: [{ id: 'master-a', lastServiceDate: new Date('2025-11-01T00:00:00Z'), dueDate: new Date('2026-11-01T00:00:00Z') }],
      sixMonth: [{ id: 'master-b', lastServiceDate: new Date('2026-05-01T00:00:00Z'), dueDate: new Date('2026-11-01T00:00:00Z') }],
    });

    await test('shadow builder matches real scoped due cohorts within a rolled-back benchmark transaction', {
      timeout: 120000,
    }, async () => {
      const args = { flags: new Set(), values: { 'env-file': path.join(serverDir, '.env.bench.seed') } };
      const target = resolveTarget(args, { write: true });
      assert.equal(target.isBench, true);
      const client = await openVerifiedClient(target, { write: true, requireTables: false });
      await client.end();
      const prisma = await loadPrisma(target, { write: true });
      const { buildDueShadowSnapshot } = await import('../scripts/performance/due-shadow-snapshot.mjs');
      const { reconcileDueShadowInTransaction } = await import('../scripts/performance/reconcile-due-shadow.mjs');
      const { loadDueCohorts } = await import('../src/controllers/recordsController.js');
      const sql = await readFile(new URL('../prisma/migrations/20261122000000_due_shadow_snapshot/migration.sql', import.meta.url), 'utf8');
      assert.equal((sql.match(/CREATE TABLE "due_shadow_/g) || []).length, 2);
      const tempSql = sql.replaceAll('CREATE TABLE "due_shadow_', 'CREATE TEMP TABLE "due_shadow_');
      const statements = tempSql.split(';').map((statement) => statement.trim()).filter(Boolean);
      const rollback = new Error('rollback temporary shadow benchmark fixture');
      const comparisonDate = new Date();
      let captured;
      const db = {
        $transaction: async (work, options) => {
          try {
            await prisma.$transaction(async (tx) => {
              await tx.$executeRaw`SET LOCAL search_path = pg_temp, public`;
              for (const statement of statements) await tx.$executeRawUnsafe(statement);
              const tables = await tx.$queryRaw`
                SELECT relname FROM pg_class WHERE relnamespace = pg_my_temp_schema()
                AND relpersistence = 't'
                AND relname IN ('due_shadow_snapshots', 'due_shadow_snapshot_entries')
              `;
              assert.equal(tables.length, 2);
              captured = await work(tx);
              const entries = await tx.$queryRaw`
                SELECT "masterId", "window", "referenceDate", "dueDate"
                FROM "due_shadow_snapshot_entries"
              `;
              assert.equal(entries.length, captured.oneYearCount + captured.sixMonthCount);
              const actual = entries.map(({ masterId, window, referenceDate, dueDate }) => ({
                id: masterId, window, referenceDate, dueDate,
              })).sort((a, b) => a.id.localeCompare(b.id));
              assert.deepEqual(actual, expected);
              const comparison = await reconcileDueShadowInTransaction(tx, { snapshotId: captured.id, asOf: comparisonDate });
              assert.equal(comparison.matches, true);
              assert.equal(comparison.expected, expected.length);
              await tx.$executeRaw`
                UPDATE "due_shadow_snapshot_entries" SET "dueDate" = "dueDate" + INTERVAL '1 day'
                WHERE "snapshotId" = ${captured.id} AND "masterId" = ${expected[0].id}
              `;
              const changed = await reconcileDueShadowInTransaction(tx, { snapshotId: captured.id, asOf: comparisonDate });
              assert.equal(changed.matches, false);
              assert.equal(changed.changedDueDate, 1);
              throw rollback;
            }, options);
          } catch (error) {
            if (error !== rollback) throw error;
          }
          return captured;
        },
      };
      let expected;
      try {
        const user = await prisma.user.findFirst({
          where: { role: 'CRE', status: 'active', AND: [{ ccmId: { not: null } }, { ccmId: { not: '' } }] },
          orderBy: { id: 'asc' },
          select: { id: true },
        });
        assert.ok(user, 'A benchmark CRE is required.');
        await buildDueShadowSnapshot({
          db,
          userId: user.id,
          asOf: comparisonDate,
          loadCohorts: async (...args) => {
            const cohorts = await loadDueCohorts(...args);
            expected = [
              ...cohorts.oneYear.map((record) => ({ id: record.id, window: '1y', referenceDate: record.lastServiceDate, dueDate: record.dueDate })),
              ...cohorts.sixMonth.map((record) => ({ id: record.id, window: '6m', referenceDate: record.lastServiceDate, dueDate: record.dueDate })),
            ].sort((a, b) => a.id.localeCompare(b.id));
            return cohorts;
          },
        });
        assert.ok(expected.length > 0, 'The fixture must exercise actual due records.');
      } finally {
        await prisma.$disconnect();
      }
    });
    const result = await buildDueShadowSnapshot({ db, userId: 'cre', asOf, loadCohorts });
    const stored = await client.query('SELECT "window", "masterId" FROM due_shadow_snapshot_entries ORDER BY "masterId"');
    assert.deepEqual(stored.rows, [{ window: '1y', masterId: 'master-a' }, { window: '6m', masterId: 'master-b' }]);
    assert.equal(result.oneYearCount, 1);
    assert.equal(result.sixMonthCount, 1);
    calls = 0;
    failAt = 3;
    await assert.rejects(buildDueShadowSnapshot({ db, userId: 'cre', asOf, loadCohorts }), /injected write failure/);
    const count = await client.query('SELECT COUNT(*)::int AS count FROM due_shadow_snapshots');
    assert.equal(count.rows[0].count, 1);
    await client.query('DELETE FROM due_shadow_snapshots');
    const entries = await client.query('SELECT COUNT(*)::int AS count FROM due_shadow_snapshot_entries');
    assert.equal(entries.rows[0].count, 0);
  } finally {
    if (begun) await client.query('ROLLBACK');
    await client.end();
  }
});
