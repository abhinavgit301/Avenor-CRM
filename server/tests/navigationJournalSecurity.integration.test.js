import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { captureNavigationJournalSnapshot } from '../src/utils/navigationJournalRetention.js';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const databaseUrl = process.env.NAVIGATION_JOURNAL_SECURITY_TEST_DATABASE_URL;
const cluster = process.env.NAVIGATION_JOURNAL_SECURITY_TEST_CLUSTER_NAME;
const tables = [
  'users', 'customers', 'physical_vehicles', 'vehicles', 'master_call_lists',
  'allocations', 'workshop_visits', 'free_service_milestones', 'call_logs',
  'follow_ups', 'appointments', 'monthly_customer_datasets', 'monthly_customer_data_entries',
];
const loginRoles = ['nav_journal_lab_runtime', 'nav_journal_lab_builder', 'nav_journal_lab_issuer', 'nav_journal_lab_migrator'];

test('disposable journal roles protect covered writes from restricted logins', {
  skip: !databaseUrl, timeout: 60000,
}, async (t) => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_journal_security');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_JOURNAL_SECURITY_TEST_IS_DISPOSABLE, 'yes');
  assert.match(cluster || '', /^navigation_test_[a-f0-9]{32}$/);
  const admin = new pg.Client({ connectionString: databaseUrl });
  const clients = [];
  let runtimePrisma;
  let builderPrisma;
  const previousUrl = process.env.DATABASE_URL;
  try {
    await admin.connect();
    const identity = await admin.query(`
      SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
        current_setting('server_version_num') AS version, host(inet_server_addr()) AS address
    `);
    assert.deepEqual(identity.rows[0], {
      database: 'snapshot_test_navigation_journal_security', cluster, version: '180006', address: '127.0.0.1',
    });
    const existing = await admin.query(`
      SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    `);
    assert.equal(existing.rows[0].count, 0);
    for (const table of tables) await admin.query(`CREATE TABLE public."${table}" (id integer PRIMARY KEY)`);
    await admin.query('INSERT INTO public.allocations VALUES (1)');
    const migration = await readFile(new URL('../prisma/migrations/20261202000000_navigation_change_journal/migration.sql', import.meta.url), 'utf8');
    await admin.query(migration);
    await admin.query(await readFile(new URL('../experimental/navigation-worker/journal-lab-roles.sql', import.meta.url), 'utf8'));
    assert.deepEqual((await admin.query('SELECT id FROM public.allocations')).rows, [{ id: 1 }]);
    assert.equal((await admin.query(`
      SELECT count(*)::int AS count FROM pg_constraint
      WHERE conrelid = 'public.allocations'::regclass AND contype = 'p'
    `)).rows[0].count, 1);

    const connections = {};
    for (const role of loginRoles) {
      const password = randomBytes(24).toString('hex');
      await admin.query(`ALTER ROLE "${role}" PASSWORD '${password}'`);
      const loginUrl = new URL(databaseUrl);
      loginUrl.username = role;
      loginUrl.password = password;
      connections[role] = loginUrl.toString();
    }
    const connect = async (role) => {
      const client = new pg.Client({ connectionString: connections[role] });
      clients.push(client);
      await client.connect();
      return client;
    };
    const runtime = await connect('nav_journal_lab_runtime');
    const runtime2 = await connect('nav_journal_lab_runtime');
    const builder = await connect('nav_journal_lab_builder');
    const issuer = await connect('nav_journal_lab_issuer');
    const migrator = await connect('nav_journal_lab_migrator');

    await t.test('object and function ownership and privilege separation', async () => {
      const owners = await admin.query(`
        SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname
      `, [tables]);
      assert.deepEqual(owners.rows, [...tables].sort().map((relname) => ({ relname, owner: 'nav_journal_lab_owner' })));
      const functionInfo = await admin.query(`
        SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig
        FROM pg_proc p WHERE p.oid = 'public.record_navigation_source_change()'::regprocedure
      `);
      assert.deepEqual(functionInfo.rows[0], {
        owner: 'nav_journal_lab_owner', prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'],
      });
      const modes = await admin.query(`
        SELECT count(*)::int AS count FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname = 'navigation_source_change' AND t.tgenabled = 'A' AND c.relname = ANY($1::text[])
      `, [tables]);
      assert.equal(modes.rows[0].count, tables.length);
      const privilegedRoles = await admin.query(`
        SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolreplication
        FROM pg_roles WHERE rolname IN ('nav_journal_lab_owner', 'nav_journal_lab_enforcer', 'nav_journal_lab_store')
        ORDER BY rolname
      `);
      assert.deepEqual(privilegedRoles.rows, ['nav_journal_lab_enforcer', 'nav_journal_lab_owner', 'nav_journal_lab_store'].map((rolname) => ({
        rolname, rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolreplication: false,
      })));
      await migrator.query('SET ROLE nav_journal_lab_owner');
      assert.equal((await migrator.query('SELECT current_user AS role')).rows[0].role, 'nav_journal_lab_owner');
      await migrator.query('RESET ROLE');
    });

    await t.test('runtime, builder and issuer cannot alter enforcement or escalate', async () => {
      await admin.query('CREATE TABLE public.nav_lab_parent (id integer) PARTITION BY RANGE (id)');
      await admin.query('CREATE TABLE public.nav_lab_child PARTITION OF public.nav_lab_parent FOR VALUES FROM (0) TO (10)');
      await admin.query('CREATE TABLE public.nav_lab_attach (id integer)');
      await admin.query('ALTER TABLE public.nav_lab_parent OWNER TO nav_journal_lab_owner');
      await admin.query('ALTER TABLE public.nav_lab_child OWNER TO nav_journal_lab_owner');
      await admin.query('ALTER TABLE public.nav_lab_attach OWNER TO nav_journal_lab_owner');
      await admin.query('CREATE SCHEMA nav_journal_untrusted AUTHORIZATION nav_journal_lab_runtime');
      const denied = [
        'ALTER TABLE public.allocations DISABLE TRIGGER navigation_source_change',
        'DROP TRIGGER navigation_source_change ON public.allocations',
        'CREATE OR REPLACE TRIGGER navigation_source_change AFTER INSERT ON public.allocations FOR EACH STATEMENT EXECUTE FUNCTION public.record_navigation_source_change()',
        'ALTER TABLE public.allocations OWNER TO nav_journal_lab_runtime',
        'ALTER SCHEMA public OWNER TO nav_journal_lab_runtime',
        'ALTER TABLE public.nav_lab_parent DETACH PARTITION public.nav_lab_child',
        'ALTER TABLE public.nav_lab_parent ATTACH PARTITION public.nav_lab_attach FOR VALUES FROM (10) TO (20)',
        'CREATE TABLE nav_journal_untrusted.child PARTITION OF public.nav_lab_parent FOR VALUES FROM (10) TO (20)',
        'CREATE TABLE nav_journal_untrusted.inherited () INHERITS (public.allocations)',
        'ALTER TABLE public.allocations INHERIT public.nav_lab_attach',
        'ALTER TABLE public.nav_lab_child NO INHERIT public.nav_lab_parent',
        'INSERT INTO public.nav_lab_child VALUES (1)',
        'SET ROLE nav_journal_lab_owner',
        'SET ROLE nav_journal_lab_enforcer',
        "SET session_replication_role = 'replica'",
        'ALTER ROLE nav_journal_lab_runtime SUPERUSER',
        'GRANT nav_journal_lab_owner TO nav_journal_lab_runtime',
        `INSERT INTO public.navigation_change_journal ("transactionId", "sourceTable") VALUES (pg_current_xact_id(), 'forged')`,
        'DELETE FROM public.navigation_change_journal',
        'TRUNCATE public.navigation_change_journal',
        "SELECT setval('public.navigation_change_journal_id_seq', 1)",
      ];
      for (const sql of denied) await assert.rejects(runtime.query(sql), (error) => error.code === '42501', sql);
      for (const client of [builder, issuer]) {
        await assert.rejects(client.query('ALTER TABLE public.allocations DISABLE TRIGGER navigation_source_change'), (error) => error.code === '42501');
        await assert.rejects(client.query('SET ROLE nav_journal_lab_owner'), (error) => error.code === '42501');
        await assert.rejects(client.query('SET ROLE nav_journal_lab_runtime'), (error) => error.code === '42501');
        await assert.rejects(client.query("SET session_replication_role = 'replica'"), (error) => error.code === '42501');
        await assert.rejects(client.query('INSERT INTO public.allocations VALUES (9)'), (error) => error.code === '42501');
        await assert.rejects(client.query(`INSERT INTO public.navigation_change_journal ("transactionId", "sourceTable") VALUES (pg_current_xact_id(), 'forged')`), (error) => error.code === '42501');
      }
    });

    await t.test('restricted builder cannot write after changing its session or transaction', async () => {
      builderPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: connections.nav_journal_lab_builder }) });
      await assert.rejects(builderPrisma.$transaction(async (tx) => {
        await captureNavigationJournalSnapshot(tx);
        await tx.$queryRaw`SELECT set_config('navigation.source_write_prohibited', 'off', true)`;
        await tx.$executeRaw`INSERT INTO public.allocations VALUES (10)`;
      }, { isolationLevel: 'RepeatableRead' }), /permission denied/i);
      await builder.query('BEGIN');
      await builder.query('ROLLBACK');
      await assert.rejects(builder.query('INSERT INTO public.allocations VALUES (11)'), (error) => error.code === '42501');
      const builder2 = await connect('nav_journal_lab_builder');
      await builder2.query('BEGIN');
      await builder2.query('COMMIT');
      await assert.rejects(builder2.query('INSERT INTO public.allocations VALUES (12)'), (error) => error.code === '42501');
      for (const sql of [
        'UPDATE public.allocations SET id = 13 WHERE id = 1',
        'DELETE FROM public.allocations WHERE id = 1',
        'TRUNCATE public.allocations',
      ]) await assert.rejects(builder2.query(sql), (error) => error.code === '42501');
      assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.allocations WHERE id BETWEEN 10 AND 12')).rows[0].count, 0);
      assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id = 1')).rows, [{ id: 1 }]);
    });

    await t.test('covered Prisma writes and concurrent transactions retain real transaction boundaries', async () => {
      process.env.DATABASE_URL = connections.nav_journal_lab_runtime;
      ({ prisma: runtimePrisma } = await import('../src/config/prisma.js'));
      const writeXid = await runtimePrisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw`SELECT pg_current_xact_id()::text AS xid`;
        await tx.$executeRaw`INSERT INTO public.allocations VALUES (21)`;
        await tx.$executeRaw`INSERT INTO public.workshop_visits VALUES (21)`;
        return row.xid;
      });
      assert.deepEqual((await admin.query(`
        SELECT "sourceTable" FROM public.navigation_change_journal
        WHERE "transactionId"::text = $1 ORDER BY "sourceTable"
      `, [writeXid])).rows, [{ sourceTable: 'allocations' }, { sourceTable: 'workshop_visits' }]);
      await assert.rejects(runtimePrisma.$transaction(async (tx) => {
        await tx.$executeRaw`INSERT INTO public.workshop_visits VALUES (22)`;
        throw new Error('injected rollback');
      }), /injected rollback/);
      assert.deepEqual((await admin.query('SELECT id FROM public.workshop_visits ORDER BY id')).rows, [{ id: 21 }]);

      await Promise.all([runtime.query('BEGIN'), runtime2.query('BEGIN')]);
      const xid1 = (await runtime.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
      const xid2 = (await runtime2.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
      await Promise.all([
        runtime.query('INSERT INTO public.allocations VALUES (23)'),
        runtime2.query('INSERT INTO public.allocations VALUES (24)'),
      ]);
      await Promise.all([runtime.query('COMMIT'), runtime2.query('ROLLBACK')]);
      const events = await admin.query(`
        SELECT "transactionId"::text AS xid FROM public.navigation_change_journal
        WHERE "transactionId"::text = ANY($1::text[]) AND "sourceTable" = 'allocations'
      `, [[xid1, xid2]]);
      assert.deepEqual(events.rows, [{ xid: xid1 }]);
      assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id IN (23, 24)')).rows, [{ id: 23 }]);

      await runtime.query('BEGIN');
      await runtime.query('INSERT INTO public.allocations VALUES (25)');
      await runtime.query('ROLLBACK');
      await runtime.query('INSERT INTO public.allocations VALUES (26)');
      await runtime.query('BEGIN');
      await runtime.query('INSERT INTO public.allocations VALUES (27)');
      await runtime2.query('INSERT INTO public.allocations VALUES (28)');
      await runtime.query('ROLLBACK');
      assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id BETWEEN 25 AND 28 ORDER BY id')).rows, [{ id: 26 }, { id: 28 }]);
    });

    await t.test('all covered tables journal restricted direct writes', async () => {
      await runtime.query('BEGIN');
      const xid = (await runtime.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
      for (const table of tables) await runtime.query(`INSERT INTO public."${table}" VALUES (101)`);
      await runtime.query('COMMIT');
      const events = await admin.query(`
        SELECT "sourceTable" FROM public.navigation_change_journal
        WHERE "transactionId"::text = $1 ORDER BY "sourceTable"
      `, [xid]);
      assert.deepEqual(events.rows.map((row) => row.sourceTable), [...tables].sort());
    });

    await t.test('raw Prisma transaction escape remains journaled but is not confined', async () => {
      const xids = [];
      await assert.rejects(runtimePrisma.$transaction(async (tx) => {
        const [first] = await tx.$queryRaw`INSERT INTO public.allocations VALUES (31) RETURNING pg_current_xact_id()::text AS xid`;
        xids.push(first.xid);
        await tx.$executeRaw`COMMIT`;
        const [second] = await tx.$queryRaw`INSERT INTO public.allocations VALUES (32) RETURNING pg_current_xact_id()::text AS xid`;
        xids.push(second.xid);
        throw new Error('injected failure after raw commit');
      }), /injected failure after raw commit/);
      assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id IN (31, 32) ORDER BY id')).rows, [{ id: 31 }, { id: 32 }]);
      const events = await admin.query(`
        SELECT "transactionId"::text AS xid FROM public.navigation_change_journal
        WHERE "transactionId"::text = ANY($1::text[]) AND "sourceTable" = 'allocations'
        ORDER BY "transactionId"::text
      `, [xids]);
      assert.deepEqual(events.rows.map((row) => row.xid).sort(), xids.sort());

      const rollbackXids = [];
      await assert.rejects(runtimePrisma.$transaction(async (tx) => {
        const [first] = await tx.$queryRaw`INSERT INTO public.allocations VALUES (33) RETURNING pg_current_xact_id()::text AS xid`;
        rollbackXids.push(first.xid);
        await tx.$queryRawUnsafe('ROLLBACK');
        const [second] = await tx.$queryRaw`INSERT INTO public.allocations VALUES (34) RETURNING pg_current_xact_id()::text AS xid`;
        rollbackXids.push(second.xid);
        throw new Error('injected failure after raw rollback');
      }), /injected failure after raw rollback/);
      assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id IN (33, 34) ORDER BY id')).rows, [{ id: 34 }]);
      assert.deepEqual((await admin.query(`
        SELECT "transactionId"::text AS xid FROM public.navigation_change_journal
        WHERE "transactionId"::text = ANY($1::text[]) AND "sourceTable" = 'allocations'
      `, [rollbackXids])).rows, [{ xid: rollbackXids[1] }]);

      const nestedXids = [];
      await assert.rejects(runtimePrisma.$transaction(async (outer) => {
        const [first] = await outer.$queryRaw`INSERT INTO public.allocations VALUES (35) RETURNING pg_current_xact_id()::text AS xid`;
        nestedXids.push(first.xid);
        await runtimePrisma.$transaction(async (inner) => {
          const [second] = await inner.$queryRaw`INSERT INTO public.allocations VALUES (36) RETURNING pg_current_xact_id()::text AS xid`;
          nestedXids.push(second.xid);
        });
        throw new Error('injected outer rollback');
      }), /injected outer rollback/);
      assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id IN (35, 36) ORDER BY id')).rows, [{ id: 36 }]);
      assert.deepEqual((await admin.query(`
        SELECT "transactionId"::text AS xid FROM public.navigation_change_journal
        WHERE "transactionId"::text = ANY($1::text[]) AND "sourceTable" = 'allocations'
      `, [nestedXids])).rows, [{ xid: nestedXids[1] }]);
    });
  } finally {
    if (runtimePrisma) await runtimePrisma.$disconnect();
    if (builderPrisma) await builderPrisma.$disconnect();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    await Promise.all(clients.map((client) => client.end()));
    await admin.end();
  }
});
