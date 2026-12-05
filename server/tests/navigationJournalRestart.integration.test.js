import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const directory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const password = process.env.NAVIGATION_REPLAY_LAB_PASSWORD;
const enabled = Boolean(port && cluster && directory && password);

test('journal head and committed events survive disposable PostgreSQL restart', {
  skip: !enabled, timeout: 30000,
}, async () => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  assert.match(port, /^\d{1,5}$/);
  const client = new pg.Client({
    host: '127.0.0.1', port: Number(port), database: 'postgres', user: 'navigation_lab', password, ssl: false,
  });
  try {
    await client.connect();
    const identity = await client.query(`
      SELECT current_setting('cluster_name') AS cluster, current_setting('data_directory') AS directory,
        host(inet_server_addr()) AS address, pg_is_in_recovery() AS standby
    `);
    assert.equal(identity.rows[0].cluster, cluster);
    assert.equal(path.resolve(identity.rows[0].directory), path.resolve(directory));
    assert.equal(identity.rows[0].address, '127.0.0.1');
    assert.equal(identity.rows[0].standby, false);
    assert.equal((await client.query('SELECT revision::int FROM public.navigation_journal_head')).rows[0].revision, 9);
    const events = await client.query('SELECT revision::int FROM public.navigation_change_journal ORDER BY revision');
    assert.deepEqual(events.rows.map((row) => row.revision), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await client.query('INSERT INTO public.users VALUES (302)');
    assert.equal((await client.query('SELECT revision::int FROM public.navigation_journal_head')).rows[0].revision, 10);
    assert.equal((await client.query('SELECT revision::int FROM public.navigation_change_journal ORDER BY revision DESC LIMIT 1')).rows[0].revision, 10);
  } finally {
    await client.end();
  }
});
