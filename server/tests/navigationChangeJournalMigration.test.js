import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

let PGlite = null;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('@electric-sql/pglite')) throw error;
  PGlite = null;
}

const migration = readFileSync(
  new URL('../prisma/migrations/20261202000000_navigation_change_journal/migration.sql', import.meta.url),
  'utf8',
);
const sourceTables = [
  'users', 'customers', 'physical_vehicles', 'vehicles', 'master_call_lists',
  'allocations', 'workshop_visits', 'free_service_milestones', 'call_logs',
  'follow_ups', 'appointments', 'monthly_customer_datasets', 'monthly_customer_data_entries',
];

async function createDatabase({ cascade = false } = {}) {
  const db = new PGlite();
  for (const table of sourceTables) {
    const parent = cascade && table === 'vehicles'
      ? ', "customerId" INTEGER REFERENCES "customers"("id") ON DELETE CASCADE'
      : '';
    await db.exec(`CREATE TABLE "${table}" ("id" INTEGER PRIMARY KEY${parent})`);
  }
  await db.exec(migration);
  return db;
}

test('journal records every source statement, including truncate and cascades', { skip: !PGlite }, async () => {
  const db = await createDatabase();
  try {
    for (const table of sourceTables) {
      await db.exec(`INSERT INTO "${table}" VALUES (1)`);
      await db.exec(`UPDATE "${table}" SET "id" = 2 WHERE "id" = 1`);
      await db.exec(`DELETE FROM "${table}" WHERE "id" = 2`);
      await db.exec(`TRUNCATE "${table}"`);
    }
    const result = await db.query(`
      SELECT "sourceTable", count(*)::int AS count
      FROM "navigation_change_journal" GROUP BY "sourceTable"
    `);
    assert.deepEqual(
      result.rows.sort((a, b) => a.sourceTable.localeCompare(b.sourceTable)),
      sourceTables.map((sourceTable) => ({ sourceTable, count: 4 }))
        .sort((a, b) => a.sourceTable.localeCompare(b.sourceTable)),
    );
  } finally {
    await db.close();
  }

  const cascadeDb = await createDatabase({ cascade: true });
  try {
    await cascadeDb.exec(`
      INSERT INTO "customers" VALUES (1);
      INSERT INTO "vehicles" VALUES (1, 1);
      DELETE FROM "navigation_change_journal";
      DELETE FROM "customers" WHERE "id" = 1;
    `);
    const result = await cascadeDb.query('SELECT "sourceTable" FROM "navigation_change_journal" ORDER BY "sourceTable"');
    assert.deepEqual(result.rows.map((row) => row.sourceTable), ['customers', 'vehicles']);
  } finally {
    await cascadeDb.close();
  }
});

test('journal shares transaction and savepoint rollback with source writes', { skip: !PGlite }, async () => {
  const db = await createDatabase();
  try {
    await db.exec(`
      BEGIN;
      INSERT INTO "users" VALUES (1);
      SAVEPOINT discarded;
      INSERT INTO "customers" VALUES (1);
      ROLLBACK TO SAVEPOINT discarded;
      SAVEPOINT retained;
      INSERT INTO "vehicles" VALUES (1);
      RELEASE SAVEPOINT retained;
      COMMIT;
      BEGIN;
      INSERT INTO "allocations" VALUES (1);
      ROLLBACK;
    `);
    const result = await db.query(`
      SELECT "sourceTable", "transactionId"::text AS xid
      FROM "navigation_change_journal" ORDER BY "id"
    `);
    assert.deepEqual(result.rows.map((row) => row.sourceTable), ['users', 'vehicles']);
    assert.equal(result.rows[0].xid, result.rows[1].xid);
  } finally {
    await db.close();
  }
});

test('a journal failure aborts the source statement', { skip: !PGlite }, async () => {
  const db = await createDatabase();
  try {
    await db.exec('ALTER TABLE "navigation_change_journal" RENAME TO "unavailable_journal"');
    await assert.rejects(db.exec('INSERT INTO "customers" VALUES (1)'), /navigation_change_journal/);
    const result = await db.query('SELECT count(*)::int AS count FROM "customers"');
    assert.equal(result.rows[0].count, 0);
  } finally {
    await db.close();
  }
});

test('source writers cannot attach the privileged trigger function to their own tables', { skip: !PGlite }, async () => {
  const db = await createDatabase();
  try {
    await db.exec(`
      CREATE ROLE navigation_writer;
      GRANT USAGE, CREATE ON SCHEMA public TO navigation_writer;
      GRANT INSERT ON "users" TO navigation_writer;
      SET ROLE navigation_writer;
      INSERT INTO "users" VALUES (1);
      CREATE TABLE "other_source" ("id" INTEGER);
    `);
    await assert.rejects(db.exec(`
      CREATE TRIGGER unauthorized_journal AFTER INSERT ON "other_source"
      FOR EACH STATEMENT EXECUTE FUNCTION "public"."record_navigation_source_change"()
    `), /permission denied/);
    await db.exec('RESET ROLE');
    const result = await db.query('SELECT "sourceTable" FROM "navigation_change_journal"');
    assert.deepEqual(result.rows.map((row) => row.sourceTable), ['users']);
  } finally {
    await db.close();
  }
});
