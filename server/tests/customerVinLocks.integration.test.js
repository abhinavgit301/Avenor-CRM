import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const directory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const enabled = Boolean(port && cluster && directory && process.env.NAVIGATION_REPLAY_LAB_PASSWORD);

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('opposing customer VIN orders acquire advisory locks without a cycle', { skip: !enabled, timeout: 90000 }, async (t) => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/vin_lock_test');
  assert.equal(url.port, port);
  const admin = new pg.Client({ connectionString: url.toString() });
  let prisma;
  try {
    await admin.connect();
    const identity = await admin.query(`SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
      current_setting('data_directory') AS directory, host(inet_server_addr()) AS address`);
    assert.equal(identity.rows[0].database, 'vin_lock_test');
    assert.equal(identity.rows[0].cluster, cluster);
    assert.equal(path.resolve(identity.rows[0].directory), path.resolve(directory));
    assert.equal(identity.rows[0].address, '127.0.0.1');
    const objects = await admin.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'");
    assert.equal(objects.rows[0].count, 0);

    execFileSync(process.execPath, [path.join('scripts', 'guard-prisma-schema-mutation.js'), 'push'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: process.env, stdio: 'pipe', windowsHide: true,
    });
    ({ prisma } = await import('../src/config/prisma.js'));
    const { createCustomer } = await import('../src/controllers/customerController.js');
    await prisma.user.createMany({ data: ['a', 'b'].map((suffix) => ({
      id: `vin-ccm-${suffix}`, name: `CCM ${suffix}`, password: 'unused', role: 'CCM', ccmId: `vin-team-${suffix}`,
    })) });

    const create = async (team, vins, name) => {
      const res = response();
      await createCustomer({
        user: { id: `vin-ccm-${team}`, role: 'CCM', ccmId: `vin-team-${team}` },
        body: { fullName: name, vehicles: vins.map((vin) => ({ vin })) },
      }, res);
      return res;
    };

    for (const [label, firstTeam, firstOrder] of [['forward-first', 'a', false], ['reverse-first', 'b', true]]) {
      await t.test(label, async () => {
        const vins = label === 'forward-first' ? ['AA111111', 'BB111111'] : ['AA222222', 'BB222222'];
        const firstVins = firstOrder ? [...vins].reverse() : vins;
        const secondVins = [...firstVins].reverse();
        const secondTeam = firstTeam === 'a' ? 'b' : 'a';
        const keys = (await admin.query(`SELECT DISTINCT hashtextextended('physical-vehicle:' || vin, 0)::text AS key
          FROM unnest($1::text[]) AS vins(vin)`, [vins]))
          .rows.map(({ key }) => BigInt(key)).sort((left, right) => left < right ? -1 : left > right ? 1 : 0).map(String);
        const calls = [];
        const errors = [];
        let release;
        let reached;
        const paused = new Promise((resolve) => { reached = resolve; });
        const resume = new Promise((resolve) => { release = resolve; });
        const originalQuery = pg.Client.prototype.query;
        let first = true;
        pg.Client.prototype.query = function (...args) {
          const query = args[0];
          const sql = typeof query === 'string' ? query : query?.text || '';
          const values = typeof query === 'string' ? args[1] : query?.values;
          const result = originalQuery.apply(this, args);
          if (!sql.includes('pg_advisory_xact_lock') || !result || typeof result.then !== 'function') return result;
          const pid = this.processID;
          return result.then(async (value) => {
            calls.push({ pid, key: values?.[0] });
            if (first) {
              first = false;
              reached(pid);
              await resume;
            }
            return value;
          }, (error) => {
            errors.push(error.code);
            throw error;
          });
        };
        let firstRequest;
        let secondRequest;
        try {
          firstRequest = create(firstTeam, firstVins, `${label}-first`);
          let timer;
          const ownerPid = await Promise.race([
            paused,
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('First VIN lock was not acquired.')), 10000); }),
          ]).finally(() => clearTimeout(timer));
          secondRequest = create(secondTeam, secondVins, `${label}-second`);
          let blocked;
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            const state = await admin.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers
              FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
            blocked = state.rows.find((row) => row.blockers.includes(ownerPid) && row.query.includes('pg_advisory_xact_lock'));
            if (blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          assert.ok(blocked, 'Second customer transaction did not wait for the first VIN lock.');
          assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [ownerPid])).rows[0].blockers, []);
          release();
          const results = await Promise.all([firstRequest, secondRequest]);
          assert.deepEqual(results.map(({ statusCode }) => statusCode), [201, 201]);
          assert.equal(errors.includes('40P01'), false);
          for (const pid of [ownerPid, blocked.pid]) {
            assert.deepEqual(calls.filter((call) => call.pid === pid).slice(0, 2).map(({ key }) => String(key)), keys);
          }
          assert.equal(await prisma.physicalVehicle.count({ where: { vin: { in: vins } } }), 2);
          assert.equal(await prisma.vehicle.count({ where: { vin: { in: vins } } }), 4);
        } finally {
          release();
          if (firstRequest || secondRequest) await Promise.allSettled([firstRequest, secondRequest].filter(Boolean));
          pg.Client.prototype.query = originalQuery;
        }
      });
    }

    await t.test('a vehicle conflict rolls back the customer and newly created physical identity', async () => {
      const before = await prisma.customer.count();
      const result = await create('a', ['AA000000', 'BB111111'], 'must roll back');
      assert.equal(result.statusCode, 409);
      assert.equal(await prisma.customer.count(), before);
      assert.equal(await prisma.physicalVehicle.count({ where: { vin: 'AA000000' } }), 0);
    });
  } finally {
    if (prisma) await prisma.$disconnect();
    await admin.end();
  }
});
