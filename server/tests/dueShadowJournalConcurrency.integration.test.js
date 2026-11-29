import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import pg from 'pg';
import { inspectDueShadowJournal } from '../scripts/performance/due-shadow-journal-check.mjs';

const require = createRequire(import.meta.url);
const { Prisma } = require('@prisma/client');

const databaseUrl = process.env.DUE_EPOCH_TEST_DATABASE_URL;

test('append-only journal detects transactions invisible to a captured database snapshot', {
  skip: !databaseUrl, timeout: 30000,
}, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/snapshot_test_[a-z0-9_]+$/);
  assert.equal([...url.searchParams].length, 0);
  const schema = `due_journal_${randomUUID().replaceAll('-', '')}`;
  const clients = Array.from({ length: 5 }, () => new pg.Client({ connectionString: databaseUrl }));
  const [admin, earlier, later, builder, reader] = clients;
  let created = false;
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const identity = await admin.query(`
      SELECT current_database() AS database, current_user AS usr, inet_server_addr()::text AS address,
        inet_server_port() AS port, current_setting('server_version') AS version,
        current_setting('TimeZone') AS timezone, current_setting('transaction_read_only') AS read_only
    `);
    assert.equal(identity.rows[0].database, url.pathname.slice(1));
    assert.equal(identity.rows[0].read_only, 'off');
    console.log(JSON.stringify({ kind: 'due-journal-test-identity', ...identity.rows[0] }));
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await admin.query(`
      CREATE TABLE "${schema}".source (id integer PRIMARY KEY, value integer NOT NULL);
      CREATE TABLE "${schema}".journal (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, xid xid8 NOT NULL);
      CREATE VIEW "${schema}".due_shadow_change_journal AS SELECT xid AS "transactionId" FROM "${schema}".journal;
      CREATE TABLE "${schema}".due_shadow_snapshots (
        id text PRIMARY KEY, "asOf" timestamp(3) NOT NULL, "databaseSnapshot" text NOT NULL
      );
      CREATE FUNCTION "${schema}".record_change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO "${schema}".journal (xid) VALUES (pg_current_xact_id());
        RETURN NULL;
      END $$;
      CREATE TRIGGER record_source_change AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${schema}".source
        FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".record_change();
      INSERT INTO "${schema}".source VALUES (1, 0), (2, 0), (3, 0);
    `);
    for (const client of clients.slice(1)) {
      await client.query("SET lock_timeout = '5s'");
      await client.query("SET statement_timeout = '10s'");
    }
    await reader.query(`SET search_path = "${schema}", public`);
    const tx = {
      $queryRaw: async (strings, ...values) => {
        const query = Prisma.sql(strings, ...values);
        return (await reader.query(query.text, query.values)).rows;
      },
    };
    const asOf = new Date(2026, 10, 15, 10);
    const inspect = (date = asOf) => inspectDueShadowJournal(tx, { snapshotId: 'snapshot', asOf: date });

    await earlier.query('BEGIN');
    await earlier.query(`UPDATE "${schema}".source SET value = 1 WHERE id = 1`);
    await later.query('BEGIN');
    await later.query(`UPDATE "${schema}".source SET value = 1 WHERE id = 2`);
    await later.query('COMMIT');

    await builder.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const captured = (await builder.query(`
      SELECT pg_current_snapshot()::text AS snapshot, max(id)::text AS high_water
      FROM "${schema}".journal
    `)).rows[0];
    const builtSource = (await builder.query(`SELECT id, value FROM "${schema}".source ORDER BY id`)).rows;
    assert.deepEqual(builtSource.map(({ value }) => value), [0, 1, 0]);
    await builder.query(`INSERT INTO "${schema}".due_shadow_snapshots VALUES ('snapshot', $1, $2)`, [asOf, captured.snapshot]);
    await builder.query('COMMIT');

    const stale = async (client) => (await client.query(`
      SELECT count(*)::int AS count FROM "${schema}".journal
      WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot)
    `, [captured.snapshot])).rows[0].count;
    assert.equal(await stale(reader), 0);
    assert.deepEqual(await inspect(), { changesObserved: false, exactEvaluationTime: true });
    assert.deepEqual(await inspect(new Date(asOf.getTime() + 1)), { changesObserved: false, exactEvaluationTime: false });
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    assert.equal(await stale(reader), 0);
    await earlier.query('COMMIT');
    assert.equal(await stale(reader), 0, 'same read snapshot must see neither the write nor its journal entry');
    assert.equal((await reader.query(`SELECT value FROM "${schema}".source WHERE id = 1`)).rows[0].value, 0);
    await reader.query('COMMIT');
    assert.equal(await stale(reader), 1, 'a new snapshot must detect the late commit');
    assert.deepEqual(await inspect(), { changesObserved: true, exactEvaluationTime: true });
    const laterSequence = await reader.query(
      `SELECT count(*)::int AS count FROM "${schema}".journal WHERE id > $1::bigint`, [captured.high_water],
    );
    assert.equal(laterSequence.rows[0].count, 0, 'sequence high water alone misses an earlier-started transaction');

    await earlier.query('BEGIN');
    await earlier.query(`UPDATE "${schema}".source SET value = 2 WHERE id = 3`);
    await earlier.query('ROLLBACK');
    assert.equal(await stale(reader), 1, 'rolled-back changes do not leave journal entries');

    await earlier.query('BEGIN');
    await later.query('BEGIN');
    await earlier.query(`UPDATE "${schema}".source SET value = 3 WHERE id = 1`);
    await later.query(`UPDATE "${schema}".source SET value = 3 WHERE id = 2`);
    await Promise.all([earlier.query('COMMIT'), later.query('COMMIT')]);
    assert.equal(await stale(reader), 3, 'independent changes can commit without a shared epoch row');

    await admin.query(`DELETE FROM "${schema}".journal WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot)`, [captured.snapshot]);
    assert.equal(await stale(reader), 0, 'unsafe journal deletion creates a false-fresh result');
    assert.deepEqual(await inspect(), { changesObserved: false, exactEvaluationTime: true },
      'the diagnostic cannot certify journal completeness or retention');
  } finally {
    await Promise.allSettled(clients.slice(1).map((client) => client.query('ROLLBACK')));
    if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await Promise.allSettled(clients.map((client) => client.end()));
  }
});
