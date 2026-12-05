import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';

const primaryPort = process.env.NAVIGATION_DURABILITY_LAB_PRIMARY_PORT;
const standbyPort = process.env.NAVIGATION_DURABILITY_LAB_STANDBY_PORT;
const cluster = process.env.NAVIGATION_DURABILITY_LAB_CLUSTER;
const password = process.env.NAVIGATION_DURABILITY_LAB_PASSWORD;
const primaryData = process.env.NAVIGATION_DURABILITY_LAB_PRIMARY_DATA;
const standbyData = process.env.NAVIGATION_DURABILITY_LAB_STANDBY_DATA;
const pgCtl = process.env.NAVIGATION_DURABILITY_LAB_PG_CTL;
const root = process.env.NAVIGATION_DURABILITY_LAB_ROOT;
const standbyOptions = process.env.NAVIGATION_DURABILITY_LAB_STANDBY_OPTIONS;
const enabled = Boolean(primaryPort && standbyPort && cluster && password && primaryData && standbyData && pgCtl && root && standbyOptions);

function client(port) {
  return new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_lab', password,
    ssl: false, connectionTimeoutMillis: 3000, application_name: 'navigation-durability-lab',
  });
}

function control(data, args, stdio = ['ignore', 'pipe', 'pipe']) {
  execFileSync(pgCtl, ['-D', data, ...args], { stdio, windowsHide: true });
}

async function waitFor(query, check) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await query();
    if (check(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the expected PostgreSQL state.');
}

test('named synchronous standby preserves acknowledged writes after immediate primary stop', {
  skip: !enabled, timeout: 90000,
}, async () => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  assert.match(primaryPort, /^\d{1,5}$/);
  assert.match(standbyPort, /^\d{1,5}$/);
  assert.notEqual(primaryPort, standbyPort);
  const primary = client(primaryPort);
  const observer = client(primaryPort);
  let replica = client(standbyPort);
  let pending;
  try {
    await primary.connect();
    await observer.connect();
    await replica.connect();
    for (const [connection, expectedCluster, directory, standby] of [
      [primary, cluster, primaryData, false],
      [replica, `${cluster}_standby`, standbyData, true],
    ]) {
      const identity = await connection.query(`
        SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
               current_setting('data_directory') AS directory, pg_is_in_recovery() AS standby,
               host(inet_server_addr()) AS address
      `);
      assert.equal(identity.rows[0].database, 'postgres');
      assert.equal(identity.rows[0].cluster, expectedCluster);
      assert.equal(path.resolve(identity.rows[0].directory), path.resolve(directory));
      assert.equal(identity.rows[0].standby, standby);
      assert.equal(identity.rows[0].address, '127.0.0.1');
    }
    const settings = await primary.query(`
      SELECT name, setting FROM pg_settings
      WHERE name IN ('fsync', 'synchronous_commit', 'synchronous_standby_names', 'full_page_writes', 'wal_sync_method')
    `);
    const values = Object.fromEntries(settings.rows.map((row) => [row.name, row.setting]));
    assert.ok(values.wal_sync_method);
    delete values.wal_sync_method;
    assert.deepEqual(values, {
      fsync: 'on', full_page_writes: 'on', synchronous_commit: 'on',
      synchronous_standby_names: 'navigation_standby',
    });
    await waitFor(
      () => primary.query("SELECT state, sync_state FROM pg_stat_replication WHERE application_name = 'navigation_standby'"),
      (result) => result.rows.length === 1 && result.rows[0].state === 'streaming' && result.rows[0].sync_state === 'sync',
    );
    const existing = await primary.query(`
      SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    `);
    assert.equal(existing.rows[0].count, 0);
    await primary.query('CREATE TABLE public.durability_test (id text PRIMARY KEY)');
    await primary.query("INSERT INTO public.durability_test VALUES ('before-interruption')");
    const wal = (await primary.query('SELECT pg_current_wal_lsn()::text AS lsn')).rows[0].lsn;
    await waitFor(
      () => primary.query(`
        SELECT flush_lsn >= $1::pg_lsn AS flushed
        FROM pg_stat_replication WHERE application_name = 'navigation_standby'
      `, [wal]),
      (result) => result.rows.length === 1 && result.rows[0].flushed === true,
    );

    await replica.end();
    control(standbyData, ['-m', 'fast', '-w', 'stop']);
    await waitFor(() => observer.query('SELECT count(*)::int AS count FROM pg_stat_replication'),
      (result) => result.rows[0].count === 0);
    await primary.query('BEGIN');
    await primary.query("INSERT INTO public.durability_test VALUES ('after-standby-return')");
    pending = primary.query('COMMIT');
    await waitFor(
      () => observer.query('SELECT wait_event FROM pg_stat_activity WHERE pid = $1', [primary.processID]),
      (result) => result.rows[0]?.wait_event === 'SyncRep',
    );
    const observed = await Promise.race([
      pending.then(() => 'acknowledged'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 250)),
    ]);
    assert.equal(observed, 'waiting');
    control(standbyData, ['-l', path.join(root, 'standby.log'), '-o', standbyOptions, '-w', 'start'], 'ignore');
    await pending;
    pending = null;
    await primary.end();
    await observer.end();
    control(primaryData, ['-m', 'immediate', '-w', 'stop']);
    control(standbyData, ['-w', 'promote']);
    replica = client(standbyPort);
    await replica.connect();
    assert.equal((await replica.query('SELECT pg_is_in_recovery() AS standby')).rows[0].standby, false);
    assert.deepEqual((await replica.query('SELECT id FROM public.durability_test ORDER BY id')).rows,
      [{ id: 'after-standby-return' }, { id: 'before-interruption' }]);
  } finally {
    if (pending) {
      await primary.end();
      await pending.catch(() => {});
    }
    await Promise.allSettled([primary.end(), observer.end(), replica.end()]);
  }
});
