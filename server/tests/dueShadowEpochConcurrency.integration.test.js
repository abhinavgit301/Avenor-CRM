import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { classifyServiceDue } from '../src/utils/serviceDue.js';

const databaseUrl = process.env.DUE_EPOCH_TEST_DATABASE_URL;

async function waitForBlock(observer, pid) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await observer.query('SELECT cardinality(pg_blocking_pids($1)) AS count', [pid]);
    if (result.rows[0].count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected database transaction did not block.');
}

test('hypothetical global due epoch exposes freshness and locking behavior', {
  skip: !databaseUrl, timeout: 30000,
}, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/snapshot_test_[a-z0-9_]+$/);
  assert.equal([...url.searchParams].length, 0);
  const schema = `due_epoch_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  const reader = new pg.Client({ connectionString: databaseUrl });
  const writer = new pg.Client({ connectionString: databaseUrl });
  let created = false;
  let pendingWriter;
  try {
    await Promise.all([admin.connect(), reader.connect(), writer.connect()]);
    const identity = await admin.query(`
      SELECT current_database() AS database, current_user AS usr, inet_server_addr()::text AS address,
        inet_server_port() AS port, current_setting('server_version') AS version,
        current_setting('TimeZone') AS timezone, current_setting('transaction_read_only') AS read_only
    `);
    assert.equal(identity.rows[0].database, url.pathname.slice(1));
    assert.equal(identity.rows[0].read_only, 'off');
    console.log(JSON.stringify({ kind: 'due-epoch-test-identity', ...identity.rows[0] }));
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await admin.query(`
      CREATE TABLE "${schema}".epoch (id integer PRIMARY KEY CHECK (id = 1), version bigint NOT NULL);
      INSERT INTO "${schema}".epoch VALUES (1, 0);
      CREATE TABLE "${schema}".master (id integer PRIMARY KEY, owner_id integer);
      CREATE TABLE "${schema}".visits (id integer PRIMARY KEY, master_id integer, due_date date);
      CREATE TABLE "${schema}".allocations (id integer PRIMARY KEY, master_id integer, owner_id integer);
      CREATE TABLE "${schema}".publication (id integer PRIMARY KEY, version bigint NOT NULL);
      CREATE FUNCTION "${schema}".invalidate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE "${schema}".epoch SET version = version + 1 WHERE id = 1;
        RETURN NULL;
      END $$;
      CREATE TRIGGER invalidate_master AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${schema}".master
        FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".invalidate();
      CREATE TRIGGER invalidate_visits AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${schema}".visits
        FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".invalidate();
      CREATE TRIGGER invalidate_allocations AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${schema}".allocations
        FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".invalidate();
    `);
    for (const client of [reader, writer]) {
      await client.query("SET lock_timeout = '5s'");
      await client.query("SET statement_timeout = '10s'");
    }

    await writer.query('BEGIN');
    await writer.query(`INSERT INTO "${schema}".master VALUES (1, 10)`);
    await writer.query(`INSERT INTO "${schema}".visits VALUES (1, 1, '2026-11-01')`);
    await writer.query('COMMIT');
    const before = (await admin.query(`SELECT version FROM "${schema}".epoch`)).rows[0].version;
    await writer.query('BEGIN');
    await writer.query(`INSERT INTO "${schema}".allocations VALUES (1, 1, 10)`);
    await writer.query('ROLLBACK');
    assert.equal((await admin.query(`SELECT version FROM "${schema}".epoch`)).rows[0].version, before);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM "${schema}".allocations`)).rows[0].n, 0);
    const referenceDate = new Date(2025, 10, 10);
    assert.equal(classifyServiceDue(referenceDate, new Date(2026, 10, 15)), '1y');
    assert.equal(classifyServiceDue(referenceDate, new Date(2026, 11, 1)), null);
    assert.equal((await admin.query(`SELECT version FROM "${schema}".epoch`)).rows[0].version, before);

    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const epoch = (await reader.query(`SELECT version FROM "${schema}".epoch`)).rows[0].version;
    assert.equal((await reader.query(`SELECT owner_id FROM "${schema}".master WHERE id = 1`)).rows[0].owner_id, 10);
    await writer.query('BEGIN');
    await writer.query(`UPDATE "${schema}".master SET owner_id = 20 WHERE id = 1`);
    await writer.query('COMMIT');
    await assert.rejects(
      reader.query(`UPDATE "${schema}".epoch SET version = version WHERE id = 1 AND version = $1`, [epoch]),
      (error) => error.code === '40001',
    );
    await reader.query('ROLLBACK');

    await reader.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const current = (await reader.query(`SELECT version FROM "${schema}".epoch`)).rows[0].version;
    await writer.query('BEGIN');
    await writer.query(`UPDATE "${schema}".visits SET due_date = '2026-11-02' WHERE id = 1`);
    await writer.query('COMMIT');
    const staleClaim = await reader.query(
      `UPDATE "${schema}".epoch SET version = version WHERE id = 1 AND version = $1`, [current],
    );
    assert.equal(staleClaim.rowCount, 0);
    await reader.query('ROLLBACK');

    await reader.query('BEGIN');
    const locked = await reader.query(`UPDATE "${schema}".epoch SET version = version WHERE id = 1 RETURNING version`);
    await reader.query(`INSERT INTO "${schema}".publication VALUES (1, $1)`, [locked.rows[0].version]);
    const writerPid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await writer.query('BEGIN');
    pendingWriter = writer.query(`DELETE FROM "${schema}".master WHERE id = 1`);
    await waitForBlock(admin, writerPid);
    await reader.query('COMMIT');
    await pendingWriter;
    pendingWriter = null;
    await writer.query('COMMIT');
    const result = await admin.query(`
      SELECT p.version AS published, e.version AS current
      FROM "${schema}".publication p CROSS JOIN "${schema}".epoch e
    `);
    assert.ok(BigInt(result.rows[0].current) > BigInt(result.rows[0].published));

    await admin.query(`INSERT INTO "${schema}".master VALUES (2, 10), (3, 10)`);
    await reader.query('BEGIN');
    await reader.query(`UPDATE "${schema}".master SET owner_id = 20 WHERE id = 2`);
    await writer.query('BEGIN');
    const blockedWriterPid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const writerResult = writer.query(`UPDATE "${schema}".master SET owner_id = 20 WHERE id = 3`)
      .then(() => null, (error) => error);
    await waitForBlock(admin, blockedWriterPid);
    const readerResult = reader.query(`UPDATE "${schema}".master SET owner_id = 30 WHERE id = 3`)
      .then(() => null, (error) => error);
    const outcomes = await Promise.all([writerResult, readerResult]);
    assert.ok(outcomes.some((error) => error?.code === '40P01'), 'Trigger epoch lock can invert source-row locks');
    await reader.query('ROLLBACK');
    await writer.query('ROLLBACK');
  } finally {
    await reader.query('ROLLBACK').catch(() => {});
    await Promise.allSettled([pendingWriter].filter(Boolean));
    await writer.query('ROLLBACK').catch(() => {});
    if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await Promise.allSettled([reader.end(), writer.end(), admin.end()]);
  }
});
