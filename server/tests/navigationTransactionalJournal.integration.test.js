import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const directory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const password = process.env.NAVIGATION_REPLAY_LAB_PASSWORD;
const enabled = Boolean(port && cluster && directory && password);
const tables = [
  'users', 'customers', 'physical_vehicles', 'vehicles', 'master_call_lists',
  'allocations', 'workshop_visits', 'free_service_milestones', 'call_logs',
  'follow_ups', 'appointments', 'monthly_customer_datasets', 'monthly_customer_data_entries',
];

async function waitForBlock(observer, waiter, blocker) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await observer.query('SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked', [
      blocker.processID, waiter.processID,
    ]);
    if (result.rows[0].blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected the competing journal writer to block.');
}

test('transactional journal counter serializes covered writes and rolls back with them', {
  skip: !enabled, timeout: 60000,
}, async () => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  assert.match(port, /^\d{1,5}$/);
  const config = {
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_lab', password,
    ssl: false, connectionTimeoutMillis: 5000,
  };
  const pool = new pg.Pool({ ...config, max: 12 });
  let observer;
  let writer;
  let competitor;
  let child;
  try {
    observer = await pool.connect();
    const identity = await observer.query(`
      SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
             current_setting('data_directory') AS directory, pg_is_in_recovery() AS standby,
             host(inet_server_addr()) AS address
    `);
    assert.equal(identity.rows[0].database, 'postgres');
    assert.equal(identity.rows[0].cluster, cluster);
    assert.equal(path.resolve(identity.rows[0].directory), path.resolve(directory));
    assert.equal(identity.rows[0].standby, false);
    assert.equal(identity.rows[0].address, '127.0.0.1');
    const existing = await observer.query(`
      SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    `);
    assert.equal(existing.rows[0].count, 0);
    for (const table of tables) await observer.query(`CREATE TABLE public."${table}" (id integer PRIMARY KEY)`);
    const initial = await readFile(new URL('../prisma/migrations/20261202000000_navigation_change_journal/migration.sql', import.meta.url), 'utf8');
    const upgrade = await readFile(new URL('../experimental/navigation-worker/transactional-journal.sql', import.meta.url), 'utf8');
    await observer.query(initial);
    await observer.query('INSERT INTO public.users VALUES (1)');
    await assert.rejects(observer.query(upgrade), /requires an empty journal/);
    await observer.query('ROLLBACK');
    assert.equal((await observer.query("SELECT to_regclass('public.navigation_journal_head') AS head")).rows[0].head, null);
    await observer.query('DELETE FROM public.navigation_change_journal');
    await observer.query('ALTER TABLE public.users DISABLE TRIGGER navigation_source_change');
    await assert.rejects(observer.query(upgrade), /trigger on users is missing or inconsistent/);
    await observer.query('ROLLBACK');
    await observer.query('ALTER TABLE public.users ENABLE ALWAYS TRIGGER navigation_source_change');
    await observer.query('DROP TRIGGER navigation_source_change ON public.users');
    await observer.query(`
      CREATE TRIGGER navigation_source_change AFTER INSERT ON public.users
      FOR EACH STATEMENT EXECUTE FUNCTION public.record_navigation_source_change();
      ALTER TABLE public.users ENABLE ALWAYS TRIGGER navigation_source_change;
    `);
    await assert.rejects(observer.query(upgrade), /trigger on users is missing or inconsistent/);
    await observer.query('ROLLBACK');
    await observer.query(`
      DROP TRIGGER navigation_source_change ON public.users;
      CREATE TRIGGER navigation_source_change AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.users
      FOR EACH STATEMENT EXECUTE FUNCTION public.record_navigation_source_change();
      ALTER TABLE public.users ENABLE ALWAYS TRIGGER navigation_source_change;
    `);
    await observer.query('CREATE TABLE public.navigation_test_child () INHERITS (public.users)');
    await assert.rejects(observer.query(upgrade), /must be a non-inherited, non-partitioned table/);
    await observer.query('ROLLBACK');
    await observer.query('DROP TABLE public.navigation_test_child');
    await observer.query(`
      CREATE FUNCTION public.navigation_test_before() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER a_navigation_test_before BEFORE INSERT ON public.users
      FOR EACH STATEMENT EXECUTE FUNCTION public.navigation_test_before();
    `);
    await assert.rejects(observer.query(upgrade), /would not be the first before-statement trigger/);
    await observer.query('ROLLBACK');
    await observer.query('DROP TRIGGER a_navigation_test_before ON public.users');
    await observer.query('DROP FUNCTION public.navigation_test_before()');
    await assert.rejects(observer.query(upgrade), /trigger owner must be separate from the head owner/);
    await observer.query('ROLLBACK');
    await observer.query('CREATE ROLE navigation_test_journal_enforcer NOLOGIN');
    await observer.query('CREATE ROLE navigation_test_journal_writer NOLOGIN');
    await observer.query('ALTER FUNCTION public.record_navigation_source_change() OWNER TO navigation_test_journal_enforcer');
    await observer.query('GRANT INSERT ON public.navigation_change_journal TO navigation_test_journal_enforcer');
    await observer.query('GRANT INSERT ON public.users TO navigation_test_journal_writer');
    await observer.query(upgrade);
    await assert.rejects(observer.query('INSERT INTO public.users VALUES (2)'), /generation is not initialized/);
    await observer.query("INSERT INTO public.navigation_journal_head (generation, revision) VALUES (repeat('a', 64), 0)");
    await observer.query('SET ROLE navigation_test_journal_enforcer');
    try {
      await assert.rejects(observer.query("UPDATE public.navigation_journal_head SET generation = repeat('b', 64)"), /permission denied/);
      await assert.rejects(observer.query('UPDATE public.navigation_journal_head SET singleton = true'), /permission denied/);
    } finally {
      await observer.query('RESET ROLE');
    }
    await observer.query('INSERT INTO public.users VALUES (2)');
    await observer.query('SET ROLE navigation_test_journal_writer');
    try {
      await assert.rejects(observer.query('UPDATE public.navigation_journal_head SET revision = 0'), /permission denied/);
      await assert.rejects(observer.query(`INSERT INTO public.navigation_change_journal
        ("transactionId", "sourceTable", generation, revision)
        VALUES (pg_current_xact_id(), 'forged', repeat('a', 64), 1)`), /permission denied/);
    } finally {
      await observer.query('RESET ROLE');
    }
    await observer.query('BEGIN');
    await observer.query('SET LOCAL ROLE navigation_test_journal_writer');
    await observer.query('INSERT INTO public.users VALUES (3)');
    await observer.query('ROLLBACK');

    await observer.query('BEGIN');
    await observer.query('INSERT INTO public.customers VALUES (1)');
    await observer.query('SAVEPOINT discarded');
    await observer.query('INSERT INTO public.vehicles VALUES (1)');
    await observer.query('ROLLBACK TO SAVEPOINT discarded');
    await observer.query('COMMIT');
    await assert.rejects(observer.query('INSERT INTO public.users VALUES (2)'), /duplicate key/);

    await Promise.all(Array.from({ length: 5 }, (_, index) =>
      pool.query('INSERT INTO public.allocations VALUES ($1)', [100 + index])));
    writer = await pool.connect();
    competitor = await pool.connect();
    await writer.query('BEGIN');
    await writer.query('INSERT INTO public.users VALUES (200)');
    const pending = competitor.query('INSERT INTO public.users VALUES (201)');
    await waitForBlock(observer, competitor, writer);
    await writer.query('ROLLBACK');
    await pending;

    const childCode = `
      import pg from 'pg';
      const client = new pg.Client({
        host: '127.0.0.1', port: Number(process.env.NAVIGATION_REPLAY_LAB_PORT),
        database: 'postgres', user: 'navigation_lab', password: process.env.NAVIGATION_REPLAY_LAB_PASSWORD
      });
      await client.connect();
      await client.query('BEGIN');
      await client.query('INSERT INTO public.users VALUES (300)');
      console.log('READY');
      setInterval(() => {}, 1000);
    `;
    child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Journal writer did not start.')), 5000);
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (data) => {
        output += data;
        if (output.includes('READY\n')) { clearTimeout(timer); resolve(); }
      });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Journal writer exited before readiness.')); });
    });
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    child = null;
    await observer.query('INSERT INTO public.users VALUES (301)');

    const rows = await observer.query(`
      SELECT generation, revision::int, "sourceTable"
      FROM public.navigation_change_journal ORDER BY revision
    `);
    assert.deepEqual(rows.rows.map((row) => row.revision), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.ok(rows.rows.every((row) => row.generation === 'a'.repeat(64)));
    assert.equal((await observer.query('SELECT revision::int FROM public.navigation_journal_head')).rows[0].revision, 9);
    assert.deepEqual((await observer.query('SELECT id FROM public.users WHERE id IN (200, 201, 300, 301) ORDER BY id')).rows,
      [{ id: 201 }, { id: 301 }]);
    await observer.query('ALTER TABLE public.vehicles ADD COLUMN customer_id integer REFERENCES public.customers(id) ON DELETE CASCADE');
    await observer.query('BEGIN');
    await observer.query('INSERT INTO public.customers VALUES (500)');
    await observer.query('INSERT INTO public.vehicles VALUES (500, 500)');
    await observer.query('DELETE FROM public.customers WHERE id = 500');
    const cascade = await observer.query(`
      SELECT "sourceTable" FROM public.navigation_change_journal WHERE revision > 9 ORDER BY revision
    `);
    assert.deepEqual(cascade.rows.map((row) => row.sourceTable), ['customers', 'vehicles', 'customers', 'vehicles']);
    await observer.query('ROLLBACK');
    await observer.query('ALTER TABLE public.vehicles DROP COLUMN customer_id');
    await observer.query('BEGIN');
    for (const table of tables) {
      await observer.query(`INSERT INTO public."${table}" VALUES (400)`);
      await observer.query(`UPDATE public."${table}" SET id = 401 WHERE id = 400`);
      await observer.query(`DELETE FROM public."${table}" WHERE id = 401`);
      await observer.query(`TRUNCATE public."${table}"`);
    }
    const coverage = await observer.query(`
      SELECT "sourceTable", count(*)::int AS count
      FROM public.navigation_change_journal WHERE revision > 9 GROUP BY "sourceTable" ORDER BY "sourceTable"
    `);
    assert.deepEqual(coverage.rows, [...tables].sort().map((sourceTable) => ({ sourceTable, count: 4 })));
    assert.equal((await observer.query('SELECT revision::int FROM public.navigation_journal_head')).rows[0].revision, 61);
    await observer.query('ROLLBACK');
    assert.equal((await observer.query('SELECT revision::int FROM public.navigation_journal_head')).rows[0].revision, 9);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    writer?.release(true);
    competitor?.release(true);
    observer?.release(true);
    await pool.end();
  }
});
