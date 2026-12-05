import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import {
  NavigationJournalCapacityError,
  NavigationJournalStaleError,
  captureNavigationJournalSnapshot,
  cleanupNavigationJournal as cleanup,
  inspectNavigationJournal as inspect,
  protectNavigationJournalSnapshot as protect,
  readNavigationJournalSnapshot as readSnapshot,
  registerNavigationJournalLease as register,
  releaseNavigationJournalLease,
} from '../src/utils/navigationJournalRetention.js';
import {
  NavigationContextCapacityError,
  beginNavigationContext as begin,
  buildNavigationContext as build,
} from '../src/utils/navigationContextStaging.js';
import { deriveNavigationAnchor, hashNavigationAnchor } from '../src/utils/navigationAnchors.js';
import { withNavigationAuthorityRead } from '../src/utils/navigationAuthority.js';

const authorityDir = mkdtempSync(path.join(os.tmpdir(), 'navigation-retention-integration-'));
const authorityPath = path.join(authorityDir, 'authority.json');
const now = Date.now();
writeFileSync(authorityPath, `${JSON.stringify({
  version: 1, incarnation: 'a'.repeat(64), revision: 'b'.repeat(64), state: 'open',
  issuedAtMs: now - 1000, expiresAtMs: now + 59000,
})}\n`);
after(() => rmSync(authorityDir, { recursive: true, force: true }));
const registerNavigationJournalLease = (db, options) => register(db, { ...options, authorityPath });
const cleanupNavigationJournal = (db, options) => cleanup(db, { ...options, authorityPath });
const inspectNavigationJournal = (db, lease) => inspect(db, lease, authorityPath);
const protectNavigationJournalSnapshot = (db, lease, snapshot) => protect(db, lease, snapshot, authorityPath);
const readNavigationJournalSnapshot = (db, lease, callback) => readSnapshot(db, lease, callback, authorityPath);
const beginNavigationContext = (db, options) => begin(db, { ...options, authorityPath });
// Fault injection through the caller-supplied adapter preserves the existing corruption tests.
const buildNavigationContext = (db, context, callback) => {
  let buildTransaction;
  const instrumentedDb = {
    $transaction(operation, options) {
      return db.$transaction((tx) => {
        if (options?.isolationLevel === 'RepeatableRead') buildTransaction = tx;
        return operation(tx);
      }, options);
    },
  };
  return build(instrumentedDb, context, (append) => callback(buildTransaction, append), authorityPath);
};

const require = createRequire(import.meta.url);
const { Prisma } = require('@prisma/client');
const databaseUrl = process.env.NAVIGATION_JOURNAL_TEST_DATABASE_URL;
const sourceTables = [
  'users', 'customers', 'physical_vehicles', 'vehicles', 'master_call_lists',
  'allocations', 'workshop_visits', 'free_service_milestones', 'call_logs',
  'follow_ups', 'appointments', 'monthly_customer_datasets', 'monthly_customer_data_entries',
];

function adapter(pool) {
  return {
    async $transaction(callback, options = {}) {
      const client = await pool.connect();
      try {
        await client.query(options.isolationLevel === 'RepeatableRead'
          ? 'BEGIN ISOLATION LEVEL REPEATABLE READ'
          : 'BEGIN ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL lock_timeout = '5s'");
        const tx = {
          $queryRaw: async (parts, ...values) => {
            const query = Prisma.sql(parts, ...values);
            return (await client.query(query.text, query.values)).rows;
          },
          $executeRaw: async (parts, ...values) => {
            const query = Prisma.sql(parts, ...values);
            return (await client.query(query.text, query.values)).rowCount;
          },
        };
        const result = await callback(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

async function waitForBlockedClient(observer, blockerPid) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await observer.query(`
      SELECT 1 FROM pg_stat_activity
      WHERE application_name = 'navigation-retention-test'
        AND $1 = ANY(pg_blocking_pids(pid))
    `, [blockerPid]);
    if (result.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected navigation retention transaction to block.');
}

test('real PostgreSQL preserves retention across late commits and coordination races', {
  skip: !databaseUrl, timeout: 60000,
}, async (t) => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_navigation_journal');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.NAVIGATION_JOURNAL_TEST_IS_DISPOSABLE, 'yes');
  const pool = new pg.Pool({ connectionString: databaseUrl, application_name: 'navigation-retention-test', max: 12 });
  const admin = await pool.connect();
  const writer = await pool.connect();
  const blocker = await pool.connect();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let created = false;
  let pendingRegistration;
  let pendingCleanup;
  let pendingBuild;
  let pendingBuilders = [];
  let releaseStager;
  let preparedId;
  let prisma;
  try {
    const identity = await admin.query(`
      SELECT current_database() AS database, current_setting('server_version') AS version,
        current_setting('server_version_num') AS version_num,
        host(inet_server_addr()) AS address, current_setting('transaction_read_only') AS read_only,
        current_setting('cluster_name') AS cluster
    `);
    assert.equal(identity.rows[0].database, 'snapshot_test_navigation_journal');
    if (identity.rows[0].address !== '127.0.0.1') {
      const cluster = process.env.NAVIGATION_JOURNAL_TEST_CLUSTER_NAME || '';
      assert.match(cluster, /^navigation_test_[a-f0-9]{32}$/);
      assert.equal(identity.rows[0].cluster, cluster);
    }
    if (process.env.NAVIGATION_JOURNAL_TEST_EXPECTED_VERSION) {
      assert.equal(identity.rows[0].version_num, process.env.NAVIGATION_JOURNAL_TEST_EXPECTED_VERSION);
    }
    assert.equal(identity.rows[0].read_only, 'off');
    console.log(JSON.stringify({ kind: 'navigation-journal-test-identity', ...identity.rows[0] }));
    const objects = await admin.query(`
      SELECT
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f'))::int AS relations,
        (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public')::int AS functions
    `);
    assert.deepEqual(objects.rows[0], { relations: 0, functions: 0 });
    created = true;
    for (const table of sourceTables) await admin.query(`CREATE TABLE "${table}" ("id" INTEGER PRIMARY KEY)`);
    const migration = await readFile(new URL('../prisma/migrations/20261202000000_navigation_change_journal/migration.sql', import.meta.url), 'utf8');
    await t.test('installation rejects existing partitions and inheritance without leaving journal objects', async () => {
      for (const shape of ['partition', 'inheritance']) {
        await admin.query('DROP TABLE public.allocations');
        if (shape === 'partition') {
          await admin.query('CREATE TABLE public.allocations (id INTEGER PRIMARY KEY) PARTITION BY RANGE (id)');
          await admin.query('CREATE TABLE public.navigation_test_install_child PARTITION OF public.allocations FOR VALUES FROM (0) TO (100)');
        } else {
          await admin.query('CREATE TABLE public.allocations (id INTEGER PRIMARY KEY)');
          await admin.query('CREATE TABLE public.navigation_test_install_child () INHERITS (public.allocations)');
        }
        try {
          try {
            await assert.rejects(admin.query(migration), /must be a non-inherited, non-partitioned table/);
          } finally {
            await admin.query('ROLLBACK');
          }
          assert.equal((await admin.query("SELECT to_regclass('public.navigation_change_journal') AS journal")).rows[0].journal, null);
        } finally {
          await admin.query('DROP TABLE IF EXISTS public.navigation_test_install_child');
          await admin.query('DROP TABLE public.allocations');
          await admin.query('CREATE TABLE public.allocations (id INTEGER PRIMARY KEY)');
        }
      }
    });
    await admin.query(migration);
    const db = adapter(pool);
    const capture = () => db.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });

    await t.test('staging callback has no transaction handle and failures roll back', async () => {
      const callbackLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
      const callbackContext = await beginNavigationContext(db, {
        lease: callbackLease, ownerId: 'callback-owner', list: 'master',
      });
      await assert.rejects(build(db, callbackContext, async (...args) => {
        assert.equal(args.length, 1);
        assert.equal(typeof args[0], 'function');
        assert.equal(args[0].$executeRaw, undefined);
        assert.equal(args[0].$queryRaw, undefined);
        assert.equal(args[0].commit, undefined);
        await args[0]([{ rowId: 'rolled-back' }]);
        throw new Error('injected build failure');
      }, authorityPath), /injected build failure/);
      assert.equal((await admin.query(
        'SELECT count(*)::int AS count FROM public.navigation_context_entries WHERE "contextId" = $1',
        [callbackContext.id],
      )).rows[0].count, 0);
      await build(db, callbackContext, async (...args) => {
        assert.equal(args.length, 1);
        await args[0]([{ rowId: 'staged' }]);
      }, authorityPath);
      assert.equal((await admin.query(
        'SELECT state FROM public.navigation_contexts WHERE id = $1', [callbackContext.id],
      )).rows[0].state, 'building');
      await releaseNavigationJournalLease(db, callbackLease);
      await cleanupNavigationJournal(db, { maxRows: 10 });
    });

    await admin.query('INSERT INTO "users" VALUES (1)');
    const lease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    await writer.query('BEGIN');
    await writer.query('INSERT INTO "users" VALUES (2)');
    const snapshot = await capture();
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    await protectNavigationJournalSnapshot(db, lease, snapshot);
    assert.equal(await inspectNavigationJournal(db, lease), false);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 1);
    await writer.query('COMMIT');
    assert.equal(await inspectNavigationJournal(db, lease), true);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    await releaseNavigationJournalLease(db, lease);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 1);

    const rollbackLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const rollbackSnapshot = await capture();
    await protectNavigationJournalSnapshot(db, rollbackLease, rollbackSnapshot);
    await writer.query('BEGIN');
    await writer.query('INSERT INTO "users" VALUES (3)');
    await writer.query('ROLLBACK');
    assert.equal(await inspectNavigationJournal(db, rollbackLease), false);

    await writer.query('BEGIN');
    await writer.query('SAVEPOINT discarded');
    await writer.query('INSERT INTO "customers" VALUES (10)');
    await writer.query('ROLLBACK TO SAVEPOINT discarded');
    await writer.query('COMMIT');
    assert.equal(await inspectNavigationJournal(db, rollbackLease), false);

    await writer.query('BEGIN');
    const writerXid = (await writer.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
    await writer.query('INSERT INTO "users" VALUES (3)');
    await writer.query('SAVEPOINT retained');
    await writer.query('INSERT INTO "customers" VALUES (10)');
    await writer.query('RELEASE SAVEPOINT retained');
    await writer.query('COMMIT');
    const events = await admin.query(`
      SELECT "sourceTable", "transactionId"::text AS xid
      FROM "navigation_change_journal" ORDER BY "sourceTable"
    `);
    assert.deepEqual(events.rows, [
      { sourceTable: 'customers', xid: writerXid },
      { sourceTable: 'users', xid: writerXid },
    ]);
    assert.equal(await inspectNavigationJournal(db, rollbackLease), true);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    await releaseNavigationJournalLease(db, rollbackLease);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 2);

    await admin.query('INSERT INTO "users" VALUES (4)');
    const cleanupLease = { id: randomUUID(), fence: randomUUID() };
    await blocker.query('BEGIN');
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('navigation-journal-retention', 0))");
    const cleanupBlockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await blocker.query(`
      INSERT INTO "navigation_journal_leases" ("id", "fence", "incarnation", "authorityRevision", "registrationXid", "expiresAt")
      VALUES ($1, $2, repeat('a',64), repeat('b',64), pg_current_xact_id(), statement_timestamp() + interval '1 minute')
    `, [cleanupLease.id, cleanupLease.fence]);
    pendingCleanup = cleanupNavigationJournal(db, { maxRows: 10 });
    await waitForBlockedClient(admin, cleanupBlockerPid);
    await blocker.query('COMMIT');
    assert.equal(await pendingCleanup, 0, 'cleanup must see the registration committed while it waited');
    pendingCleanup = null;
    await releaseNavigationJournalLease(db, cleanupLease);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 1);

    await blocker.query('BEGIN');
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('navigation-journal-retention', 0))");
    const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    pendingRegistration = registerNavigationJournalLease(db, { ttlMs: 60000 });
    await waitForBlockedClient(admin, blockerPid);
    await blocker.query('COMMIT');
    const registered = await pendingRegistration;
    pendingRegistration = null;
    const registeredSnapshot = await capture();
    await protectNavigationJournalSnapshot(db, registered, registeredSnapshot);
    assert.equal(await inspectNavigationJournal(db, registered), false);
    await releaseNavigationJournalLease(db, registered);

    const expired = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const expiredSnapshot = await capture();
    await admin.query('UPDATE "navigation_journal_leases" SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [expired.id]);
    await cleanupNavigationJournal(db, { maxRows: 10 });
    await assert.rejects(protectNavigationJournalSnapshot(db, expired, expiredSnapshot), /expired, fenced/);

    process.env.DATABASE_URL = databaseUrl;
    ({ prisma } = await import('../src/config/prisma.js'));
    await admin.query('CREATE TABLE "navigation_test_staging" ("id" INTEGER PRIMARY KEY)');
    await t.test('raw rollback and a nested transaction can escape a Prisma callback', async () => {
      try {
        await assert.rejects(prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO "navigation_test_staging" VALUES (731)`;
          await tx.$executeRaw`INSERT INTO "allocations" VALUES (9731)`;
          await tx.$queryRawUnsafe('ROLLBACK');
          await tx.$executeRawUnsafe('INSERT INTO "navigation_test_staging" VALUES (732)');
          await tx.$executeRawUnsafe('INSERT INTO "allocations" VALUES (9732)');
          throw new Error('injected failure after raw rollback');
        }), /injected failure after raw rollback/);
        assert.deepEqual(
          (await admin.query('SELECT id FROM "navigation_test_staging" WHERE id IN (731, 732) ORDER BY id')).rows,
          [{ id: 732 }],
        );

        await assert.rejects(prisma.$transaction(async () => {
          await prisma.$transaction(async (nested) => {
            await nested.$executeRaw`INSERT INTO "navigation_test_staging" VALUES (733)`;
            await nested.$executeRaw`INSERT INTO "allocations" VALUES (9733)`;
          });
          throw new Error('injected outer transaction failure');
        }), /injected outer transaction failure/);
        assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_test_staging" WHERE id = 733')).rows[0].count, 1);
        assert.deepEqual(
          (await admin.query('SELECT id FROM "allocations" WHERE id BETWEEN 9731 AND 9733 ORDER BY id')).rows,
          [{ id: 9732 }, { id: 9733 }],
        );
        assert.equal((await admin.query(`
          SELECT count(*)::int AS count FROM "navigation_change_journal"
          WHERE "sourceTable" = 'allocations'
        `)).rows[0].count, 2);

        let ended;
        await prisma.$transaction(async (tx) => { ended = tx; });
        await assert.rejects(ended.$executeRaw`INSERT INTO "navigation_test_staging" VALUES (734)`);
        assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_test_staging" WHERE id = 734')).rows[0].count, 0);
      } finally {
        await admin.query('DELETE FROM "navigation_test_staging" WHERE id BETWEEN 731 AND 734');
        await admin.query('DELETE FROM "allocations" WHERE id BETWEEN 9731 AND 9733');
        await admin.query('DELETE FROM "navigation_change_journal" WHERE "sourceTable" = $1', ['allocations']);
      }
    });
    await t.test('the snapshot write prohibition cannot be reset by a callback', {
      todo: 'A callback with raw SQL can reset the custom transaction setting.',
    }, async () => {
      try {
        await assert.rejects(prisma.$transaction(async (tx) => {
          await captureNavigationJournalSnapshot(tx);
          await tx.$queryRaw`SELECT set_config('navigation.source_write_prohibited', 'off', true)`;
          await tx.$executeRaw`INSERT INTO "allocations" VALUES (9740)`;
          const events = await tx.$queryRaw`
            SELECT count(*)::int AS count FROM "navigation_change_journal"
            WHERE "transactionId" = pg_current_xact_id() AND "sourceTable" = 'allocations'
          `;
          assert.equal(events[0].count, 1);
        }, { isolationLevel: 'RepeatableRead' }), /cannot write source tables/);
      } finally {
        await admin.query('DELETE FROM "allocations" WHERE id = 9740');
        await admin.query('DELETE FROM "navigation_change_journal" WHERE "sourceTable" = $1', ['allocations']);
      }
    });
    await t.test('synthetic runtime privileges and privileged trigger bypasses', async (boundaryTest) => {
      const role = `navigation_audit_${randomUUID().replaceAll('-', '')}`;
      let roleCreated = false;
      let auditColumnCreated = false;
      let writerTransaction = false;
      try {
        await admin.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
        roleCreated = true;
        await admin.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
        await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON "customers", "vehicles", "allocations" TO "${role}"`);
        await admin.query('ALTER TABLE "vehicles" ADD COLUMN "auditCustomerId" INTEGER REFERENCES "customers"("id") ON DELETE CASCADE');
        auditColumnCreated = true;
        const triggerModes = await admin.query(`
          SELECT c.relname, t.tgenabled
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND t.tgname = 'navigation_source_change'
          ORDER BY c.relname
        `);
        assert.deepEqual(triggerModes.rows, [...sourceTables].sort().map((relname) => ({ relname, tgenabled: 'A' })));

        for (const sql of [
          `INSERT INTO "navigation_change_journal" ("transactionId", "sourceTable") VALUES (pg_current_xact_id(), 'forged')`,
          'SELECT "public"."record_navigation_source_change"()',
          'ALTER TABLE "allocations" DISABLE TRIGGER navigation_source_change',
          "SET LOCAL session_replication_role = 'replica'",
        ]) {
          await writer.query('BEGIN');
          writerTransaction = true;
          await writer.query(`SET LOCAL ROLE "${role}"`);
          await assert.rejects(writer.query(sql), (error) => error.code === '42501');
          await writer.query('ROLLBACK');
          writerTransaction = false;
        }

        await writer.query('BEGIN');
        writerTransaction = true;
        await writer.query(`SET LOCAL ROLE "${role}"`);
        await writer.query('INSERT INTO "customers" ("id") VALUES (9101), (9102)');
        await writer.query('INSERT INTO "vehicles" ("id", "auditCustomerId") VALUES (9101, 9101), (9102, 9102)');
        await writer.query('DELETE FROM "customers" WHERE id = 9101');
        await writer.query('INSERT INTO "allocations" ("id") VALUES (9100)');
        await writer.query('UPDATE "allocations" SET id = 9120 WHERE id = 9100');
        await writer.query('DELETE FROM "allocations" WHERE id = 9120');
        await writer.query('TRUNCATE "allocations"');
        await writer.query('INSERT INTO "allocations" ("id") SELECT generate_series(9101, 9110)');
        await writer.query('RESET ROLE');
        const events = await writer.query(`
          SELECT "sourceTable", count(*)::int AS count FROM "navigation_change_journal"
          WHERE "transactionId" = pg_current_xact_id()
          GROUP BY "sourceTable" ORDER BY "sourceTable"
        `);
        assert.deepEqual(events.rows, [
          { sourceTable: 'allocations', count: 5 },
          { sourceTable: 'customers', count: 2 },
          { sourceTable: 'vehicles', count: 2 },
        ]);
        await writer.query('ROLLBACK');
        writerTransaction = false;

        await writer.query('BEGIN');
        writerTransaction = true;
        await writer.query("SET LOCAL session_replication_role = 'replica'");
        await writer.query('INSERT INTO "allocations" ("id") VALUES (9199)');
        await writer.query('UPDATE "allocations" SET id = 9198 WHERE id = 9199');
        await writer.query('DELETE FROM "allocations" WHERE id = 9198');
        await writer.query('TRUNCATE "allocations"');
        const replicaEvents = await writer.query(`
          SELECT count(*)::int AS count FROM "navigation_change_journal"
          WHERE "transactionId" = pg_current_xact_id() AND "sourceTable" = 'allocations'
        `);
        assert.equal(replicaEvents.rows[0].count, 4);
        await writer.query('ROLLBACK');
        writerTransaction = false;

        await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        writerTransaction = true;
        await captureNavigationJournalSnapshot({
          $queryRaw: async (parts, ...values) => {
            const query = Prisma.sql(parts, ...values);
            return (await writer.query(query.text, query.values)).rows;
          },
        });
        await writer.query("SET LOCAL session_replication_role = 'replica'");
        await assert.rejects(writer.query('INSERT INTO "allocations" ("id") VALUES (9199)'), /cannot write source tables/);
        await writer.query('ROLLBACK');
        writerTransaction = false;

        await boundaryTest.test('COPY FROM STDIN under a restricted role is journaled', async () => {
          const output = await new Promise((resolve, reject) => {
            const child = spawn('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-d', databaseUrl], {
              stdio: ['pipe', 'pipe', 'pipe'],
              signal: AbortSignal.timeout(10000),
            });
            let stdout = '';
            let stderr = '';
            child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
            child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
            child.once('error', reject);
            child.stdin.once('error', reject);
            child.once('close', (code) => {
              if (code !== 0) reject(new Error(`psql COPY test failed: ${stderr}`));
              else resolve(stdout.trim());
            });
            child.stdin.end(`BEGIN;\nSET LOCAL ROLE "${role}";\nCOPY "allocations" ("id") FROM STDIN;\n9140\n9141\n\\.\nRESET ROLE;\nSELECT (SELECT count(*) FROM "allocations" WHERE id IN (9140, 9141)), (SELECT count(*) FROM "navigation_change_journal" WHERE "transactionId" = pg_current_xact_id() AND "sourceTable" = 'allocations');\nROLLBACK;\n`);
          });
          assert.equal(output, '2|1');
          assert.equal((await admin.query('SELECT count(*)::int AS count FROM "allocations" WHERE id IN (9140, 9141)')).rows[0].count, 0);
        });

        await boundaryTest.test('a privileged owner cannot disable journaling', {
          todo: 'A table owner or superuser can disable the trigger; production role isolation is not implemented.',
        }, async () => {
          await writer.query('BEGIN');
          writerTransaction = true;
          try {
            await writer.query('ALTER TABLE "allocations" DISABLE TRIGGER navigation_source_change');
            await writer.query('INSERT INTO "allocations" ("id") VALUES (9199)');
            const events = await writer.query(`
              SELECT count(*)::int AS count FROM "navigation_change_journal"
              WHERE "transactionId" = pg_current_xact_id() AND "sourceTable" = 'allocations'
            `);
            assert.equal(events.rows[0].count, 1, 'privileged trigger disable allowed an unjournaled source write');
          } finally {
            await writer.query('ROLLBACK');
            writerTransaction = false;
          }
        });
      } finally {
        if (writerTransaction) await writer.query('ROLLBACK');
        if (auditColumnCreated) await admin.query('ALTER TABLE "vehicles" DROP COLUMN "auditCustomerId"');
        if (roleCreated) {
          await admin.query(`DROP OWNED BY "${role}"`);
          await admin.query(`DROP ROLE "${role}"`);
        }
      }
    });
    await t.test('disposable login roles enforce the tested journal and source privilege boundary', async () => {
      const suffix = randomUUID().replaceAll('-', '');
      const writerRole = `journal_writer_${suffix}`;
      const builderRole = `journal_builder_${suffix}`;
      const password = randomUUID().replaceAll('-', '');
      const clients = [];
      const createdRoles = [];
      const xids = [];
      const connect = (role) => {
        const url = new URL(databaseUrl);
        url.username = role;
        url.password = password;
        const client = new pg.Client({ connectionString: url.toString() });
        clients.push(client);
        return client;
      };
      try {
        for (const role of [writerRole, builderRole]) {
          await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
          createdRoles.push(role);
          await admin.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
        }
        await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.allocations TO "${writerRole}"`);
        await admin.query(`GRANT SELECT ON public.allocations TO "${builderRole}"`);
        const restrictedWriter = connect(writerRole);
        const secondWriter = connect(writerRole);
        const builder = connect(builderRole);
        const secondBuilder = connect(builderRole);
        await Promise.all(clients.map((client) => client.connect()));

        const administratorRole = (await admin.query('SELECT current_user AS role')).rows[0].role;
        const forbidden = [
          'ALTER TABLE public.allocations DISABLE TRIGGER navigation_source_change',
          `ALTER TABLE public.allocations OWNER TO "${writerRole}"`,
          "SET session_replication_role = 'replica'",
          `SET ROLE "${administratorRole.replaceAll('"', '""')}"`,
          `ALTER ROLE "${writerRole}" SUPERUSER`,
          `GRANT "${writerRole}" TO "${builderRole}"`,
          `INSERT INTO public.navigation_change_journal ("transactionId", "sourceTable") VALUES (pg_current_xact_id(), 'forged')`,
        ];
        for (const sql of forbidden) {
          await assert.rejects(restrictedWriter.query(sql), (error) => error.code === '42501');
        }
        const roleStatus = await restrictedWriter.query(`
          SELECT rolsuper, rolcreaterole, rolreplication,
            pg_has_role(current_user, $1, 'MEMBER') AS admin_member
          FROM pg_roles WHERE rolname = current_user
        `, [administratorRole]);
        assert.deepEqual(roleStatus.rows[0], {
          rolsuper: false, rolcreaterole: false, rolreplication: false, admin_member: false,
        });

        await builder.query('BEGIN');
        await builder.query("SELECT set_config('navigation.source_write_prohibited', 'off', true)");
        await assert.rejects(builder.query('INSERT INTO public.allocations VALUES (9800)'), (error) => error.code === '42501');
        await builder.query('ROLLBACK');
        await builder.query('BEGIN');
        await builder.query('COMMIT');
        await assert.rejects(builder.query('INSERT INTO public.allocations VALUES (9800)'), (error) => error.code === '42501');
        await assert.rejects(secondBuilder.query('INSERT INTO public.allocations VALUES (9800)'), (error) => error.code === '42501');

        await Promise.all([restrictedWriter.query('BEGIN'), secondWriter.query('BEGIN')]);
        const xidResults = await Promise.all([
          restrictedWriter.query('SELECT pg_current_xact_id()::text AS xid'),
          secondWriter.query('SELECT pg_current_xact_id()::text AS xid'),
        ]);
        xids.push(...xidResults.map((result) => result.rows[0].xid));
        await Promise.all([
          restrictedWriter.query('INSERT INTO public.allocations VALUES (9801)'),
          secondWriter.query('INSERT INTO public.allocations VALUES (9802)'),
        ]);
        await Promise.all([restrictedWriter.query('COMMIT'), secondWriter.query('ROLLBACK')]);
        assert.deepEqual((await admin.query('SELECT id FROM public.allocations WHERE id BETWEEN 9800 AND 9802 ORDER BY id')).rows, [{ id: 9801 }]);
        const entries = await admin.query(`
          SELECT "transactionId"::text AS xid FROM public.navigation_change_journal
          WHERE "transactionId"::text = ANY($1::text[]) AND "sourceTable" = 'allocations'
        `, [xids]);
        assert.deepEqual(entries.rows, [{ xid: xids[0] }]);
      } finally {
        await Promise.all(clients.map((client) => client.end()));
        await admin.query('BEGIN');
        try {
          const xid = (await admin.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
          await admin.query('DELETE FROM public.allocations WHERE id BETWEEN 9800 AND 9802');
          await admin.query('DELETE FROM public.navigation_change_journal WHERE "transactionId"::text = ANY($1::text[])', [[...xids, xid]]);
          await admin.query('COMMIT');
        } catch (error) {
          await admin.query('ROLLBACK');
          throw error;
        }
        for (const role of createdRoles) {
          await admin.query(`DROP OWNED BY "${role}"`);
          await admin.query(`DROP ROLE "${role}"`);
        }
      }
    });
    await t.test('a directly written partition cannot bypass its parent statement trigger', {
      todo: 'A parent statement trigger does not cover statements targeting a child partition.',
    }, async () => {
      let transaction = false;
      try {
        await admin.query('CREATE TABLE public.navigation_test_partitioned (id integer) PARTITION BY RANGE (id)');
        await admin.query('CREATE TABLE public.navigation_test_partition_child PARTITION OF public.navigation_test_partitioned FOR VALUES FROM (0) TO (100)');
        await admin.query('CREATE TRIGGER navigation_source_change AFTER INSERT ON public.navigation_test_partitioned FOR EACH STATEMENT EXECUTE FUNCTION public.record_navigation_source_change()');
        await admin.query('ALTER TABLE public.navigation_test_partitioned ENABLE ALWAYS TRIGGER navigation_source_change');
        await writer.query('BEGIN');
        transaction = true;
        await writer.query('INSERT INTO public.navigation_test_partitioned VALUES (1)');
        assert.equal((await writer.query(`
          SELECT count(*)::int AS count FROM public.navigation_change_journal
          WHERE "transactionId" = pg_current_xact_id() AND "sourceTable" = 'navigation_test_partitioned'
        `)).rows[0].count, 1);
        await writer.query('INSERT INTO public.navigation_test_partition_child VALUES (2)');
        const childEvents = await writer.query(`
          SELECT count(*)::int AS count FROM public.navigation_change_journal
          WHERE "transactionId" = pg_current_xact_id() AND "sourceTable" = 'navigation_test_partition_child'
        `);
        assert.equal(childEvents.rows[0].count, 1, 'direct child write bypassed the parent statement trigger');
      } finally {
        if (transaction) await writer.query('ROLLBACK');
        await admin.query('DROP TABLE IF EXISTS public.navigation_test_partitioned');
      }
    });
    await t.test('restricted procedures do not confine transactions or separate connections', async () => {
      const suffix = randomUUID().replaceAll('-', '');
      const runtimeRole = `navigation_runtime_${suffix}`;
      const workerRole = `navigation_worker_${suffix}`;
      const runtimePassword = randomUUID().replaceAll('-', '');
      const workerPassword = randomUUID().replaceAll('-', '');
      const clients = [];
      let runtimeCreated = false;
      let workerCreated = false;
      let functionCreated = false;
      const connectionFor = (role, password) => {
        const connection = new URL(databaseUrl);
        connection.username = role;
        connection.password = password;
        return connection.toString();
      };
      try {
        await admin.query(`CREATE ROLE "${runtimeRole}" LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
        runtimeCreated = true;
        await admin.query(`CREATE ROLE "${workerRole}" LOGIN PASSWORD '${workerPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
        workerCreated = true;
        await admin.query(`GRANT USAGE ON SCHEMA public TO "${runtimeRole}", "${workerRole}"`);
        await admin.query(`
          CREATE FUNCTION public.navigation_test_capability(integer) RETURNS void
          LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
          AS 'INSERT INTO public.navigation_test_staging (id) VALUES ($1)'
        `);
        functionCreated = true;
        await admin.query('REVOKE ALL ON FUNCTION public.navigation_test_capability(integer) FROM PUBLIC');
        await admin.query(`GRANT EXECUTE ON FUNCTION public.navigation_test_capability(integer) TO "${workerRole}"`);

        const runtime = new pg.Client({ connectionString: connectionFor(runtimeRole, runtimePassword) });
        const worker = new pg.Client({ connectionString: connectionFor(workerRole, workerPassword) });
        const otherWorker = new pg.Client({ connectionString: connectionFor(workerRole, workerPassword) });
        clients.push(runtime, worker, otherWorker);
        await Promise.all(clients.map((client) => client.connect()));

        await assert.rejects(runtime.query('INSERT INTO public.navigation_test_staging VALUES (801)'), (error) => error.code === '42501');
        await assert.rejects(runtime.query('SELECT public.navigation_test_capability(801)'), (error) => error.code === '42501');
        await assert.rejects(worker.query('INSERT INTO public.navigation_test_staging VALUES (801)'), (error) => error.code === '42501');
        await assert.rejects(worker.query('ALTER TABLE public.navigation_test_staging DISABLE TRIGGER ALL'), (error) => error.code === '42501');

        await worker.query('BEGIN');
        await worker.query('SELECT public.navigation_test_capability(801)');
        await worker.query('ROLLBACK');
        await worker.query('SELECT public.navigation_test_capability(802)');
        await worker.query('BEGIN');
        await worker.query('SELECT public.navigation_test_capability(803)');
        await otherWorker.query('SELECT public.navigation_test_capability(804)');
        await worker.query('ROLLBACK');
        assert.deepEqual(
          (await admin.query('SELECT id FROM public.navigation_test_staging WHERE id BETWEEN 801 AND 804 ORDER BY id')).rows,
          [{ id: 802 }, { id: 804 }],
        );

        await worker.query('BEGIN');
        await worker.query('SELECT public.navigation_test_capability(805)');
        const pid = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const errors = [];
        const disconnected = new Promise((resolve) => worker.on('error', (error) => {
          errors.push(error);
          resolve();
        }));
        const ended = new Promise((resolve) => worker.once('end', resolve));
        assert.equal((await admin.query('SELECT pg_terminate_backend($1) AS terminated', [pid])).rows[0].terminated, true);
        await disconnected;
        await ended;
        assert.ok(errors.length > 0);
        await assert.rejects(worker.query('COMMIT'));
        assert.equal((await admin.query('SELECT count(*)::int AS count FROM public.navigation_test_staging WHERE id = 805')).rows[0].count, 0);
      } finally {
        await Promise.all(clients.map((client) => client.end()));
        await admin.query('DELETE FROM public.navigation_test_staging WHERE id BETWEEN 801 AND 805');
        if (functionCreated) await admin.query('DROP FUNCTION public.navigation_test_capability(integer)');
        if (workerCreated) {
          await admin.query(`DROP OWNED BY "${workerRole}"`);
          await admin.query(`DROP ROLE "${workerRole}"`);
        }
        if (runtimeCreated) {
          await admin.query(`DROP OWNED BY "${runtimeRole}"`);
          await admin.query(`DROP ROLE "${runtimeRole}"`);
        }
      }
    });
    await t.test('raw COMMIT releases a Prisma transaction lock before its callback finishes', async () => {
      let exclusiveTransaction = false;
      let sourceTransaction = false;
      try {
        await assert.rejects(prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1::int AS value FROM (SELECT pg_advisory_xact_lock_shared(192401::bigint)) AS gate`;
          await tx.$executeRaw`INSERT INTO "navigation_test_staging" VALUES (711)`;
          await tx.$executeRaw`COMMIT`;
          await admin.query('BEGIN');
          exclusiveTransaction = true;
          await admin.query('SELECT pg_advisory_xact_lock(192401::bigint)');
          await tx.$executeRaw`INSERT INTO "navigation_test_staging" VALUES (712)`;
          await tx.$executeRaw`INSERT INTO "allocations" VALUES (9734)`;
          await writer.query('BEGIN');
          sourceTransaction = true;
          await writer.query('INSERT INTO "allocations" VALUES (711)');
          const events = await writer.query(`
            SELECT count(*)::int AS count FROM "navigation_change_journal"
            WHERE "sourceTable" = 'allocations' AND "transactionId" = pg_current_xact_id()
          `);
          assert.equal(events.rows[0].count, 1);
          await writer.query('ROLLBACK');
          sourceTransaction = false;
          throw new Error('injected failure after raw commit');
        }), /injected failure after raw commit/);
        const persisted = await admin.query('SELECT id FROM "navigation_test_staging" WHERE id IN (711, 712) ORDER BY id');
        assert.deepEqual(persisted.rows.map((row) => row.id), [711, 712]);
        assert.equal((await admin.query('SELECT count(*)::int AS count FROM "allocations" WHERE id = 9734')).rows[0].count, 1);
        assert.equal((await admin.query(`
          SELECT count(*)::int AS count FROM "navigation_change_journal"
          WHERE "sourceTable" = 'allocations'
        `)).rows[0].count, 1);
      } finally {
        if (sourceTransaction) await writer.query('ROLLBACK');
        if (exclusiveTransaction) await admin.query('ROLLBACK');
        await admin.query('DELETE FROM "navigation_test_staging" WHERE id IN (711, 712)');
        await admin.query('DELETE FROM "allocations" WHERE id = 9734');
        await admin.query('DELETE FROM "navigation_change_journal" WHERE "sourceTable" = $1', ['allocations']);
      }
    });
    await t.test('transaction advisory locks coordinate independent processes until commit or death', async () => {
      const script = `
        import pg from 'pg';
        const client = new pg.Client({ connectionString: process.env.NAVIGATION_JOURNAL_TEST_DATABASE_URL });
        await client.connect();
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock_shared(192402::bigint)');
        await client.query('INSERT INTO "navigation_test_staging" VALUES ($1)', [Number(process.argv[1])]);
        const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
        process.send({ pid: rows[0].pid });
        process.once('message', async () => {
          await client.query('COMMIT');
          await client.end();
          process.disconnect();
        });
      `;
      const start = (id) => spawn(process.execPath, ['--input-type=module', '-e', script, String(id)], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const children = [];
      let closing;
      let exclusiveTransaction = false;
      try {
        const first = start(721);
        const second = start(722);
        children.push(first, second);
        const [firstMessage, secondMessage] = await Promise.all([
          once(first, 'message', { signal: AbortSignal.timeout(10000) }),
          once(second, 'message', { signal: AbortSignal.timeout(10000) }),
        ]);
        const firstExit = once(first, 'exit', { signal: AbortSignal.timeout(10000) });
        const secondExit = once(second, 'exit', { signal: AbortSignal.timeout(10000) });
        await admin.query('BEGIN');
        exclusiveTransaction = true;
        closing = admin.query('SELECT pg_advisory_xact_lock(192402::bigint)');
        await waitForBlockedClient(writer, firstMessage[0].pid);
        await waitForBlockedClient(writer, secondMessage[0].pid);
        first.send('commit');
        assert.equal((await firstExit)[0], 0);
        await waitForBlockedClient(writer, secondMessage[0].pid);
        second.send('commit');
        assert.equal((await secondExit)[0], 0);
        await closing;
        closing = null;
        const persisted = await admin.query('SELECT id FROM "navigation_test_staging" WHERE id IN (721, 722) ORDER BY id');
        assert.deepEqual(persisted.rows.map((row) => row.id), [721, 722]);
        const blocked = await writer.query('SELECT pg_try_advisory_xact_lock_shared(192402::bigint) AS acquired');
        assert.equal(blocked.rows[0].acquired, false);
        await admin.query('ROLLBACK');
        exclusiveTransaction = false;

        const killed = start(723);
        children.push(killed);
        await once(killed, 'message', { signal: AbortSignal.timeout(10000) });
        const killedExit = once(killed, 'exit', { signal: AbortSignal.timeout(10000) });
        killed.kill();
        await killedExit;
        await admin.query('BEGIN');
        exclusiveTransaction = true;
        await admin.query('SELECT pg_advisory_xact_lock(192402::bigint)');
        assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_test_staging" WHERE id = 723')).rows[0].count, 0);
      } finally {
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }
        if (closing) await closing;
        if (exclusiveTransaction) await admin.query('ROLLBACK');
        await admin.query('DELETE FROM "navigation_test_staging" WHERE id IN (721, 722, 723)');
      }
    });
    await assert.rejects(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO "users" VALUES (7)`;
      await captureNavigationJournalSnapshot(tx);
    }, { isolationLevel: 'RepeatableRead' }), /no assigned transaction ID/);
    await assert.rejects(prisma.$transaction(async (tx) => {
      await captureNavigationJournalSnapshot(tx);
      await tx.$executeRaw`INSERT INTO "users" VALUES (7)`;
    }, { isolationLevel: 'RepeatableRead' }), /cannot write source tables/);
    await assert.rejects(prisma.$transaction(async (tx) => {
      let firstQuery = true;
      const interleavedTx = {
        $queryRaw: async (...args) => {
          const result = await tx.$queryRaw(...args);
          if (firstQuery) {
            firstQuery = false;
            await tx.$executeRaw`INSERT INTO "users" VALUES (7)`;
          }
          return result;
        },
      };
      await captureNavigationJournalSnapshot(interleavedTx);
    }, { isolationLevel: 'RepeatableRead' }), /cannot write source tables/);
    await prisma.$transaction(async (tx) => {
      await captureNavigationJournalSnapshot(tx);
      await tx.$executeRaw`INSERT INTO "navigation_test_staging" VALUES (1)`;
    }, { isolationLevel: 'RepeatableRead' });
    const prismaLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
    assert.ok(prismaLease.expiresAt instanceof Date);
    const prismaSnapshot = await prisma.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });
    await protectNavigationJournalSnapshot(prisma, prismaLease, prismaSnapshot);
    assert.equal(await inspectNavigationJournal(prisma, prismaLease), false);
    await admin.query('INSERT INTO "users" VALUES (5)');
    assert.equal(await inspectNavigationJournal(prisma, prismaLease), true);
    assert.equal(await cleanupNavigationJournal(prisma, { maxRows: 10 }), 0);
    await releaseNavigationJournalLease(prisma, prismaLease);
    assert.equal(await cleanupNavigationJournal(prisma, { maxRows: 10 }), 1);

    const readLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
    const readResult = await readNavigationJournalSnapshot(prisma, readLease, async (tx) => {
      const rows = await tx.$queryRaw`SELECT "id" FROM "users" ORDER BY "id"`;
      return rows.map((row) => row.id);
    });
    assert.deepEqual(readResult.value, [1, 2, 3, 4, 5]);
    assert.equal(await inspectNavigationJournal(prisma, readLease), false);
    await releaseNavigationJournalLease(prisma, readLease);

    const changedReadLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
    await assert.rejects(readNavigationJournalSnapshot(prisma, changedReadLease, async (tx) => {
      const before = await tx.$queryRaw`SELECT count(*)::int AS count FROM "users"`;
      await writer.query('INSERT INTO "users" VALUES (8)');
      const after = await tx.$queryRaw`SELECT count(*)::int AS count FROM "users"`;
      assert.equal(after[0].count, before[0].count);
      return after[0].count;
    }), NavigationJournalStaleError);
    assert.equal(await inspectNavigationJournal(prisma, changedReadLease), true);
    await releaseNavigationJournalLease(prisma, changedReadLease);
    assert.equal(await cleanupNavigationJournal(prisma, { maxRows: 10 }), 1);

    const gapLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
    const interleavedDb = {
      async $transaction(callback, options) {
        const result = await prisma.$transaction(callback, options);
        if (options.isolationLevel === 'RepeatableRead') {
          await writer.query('INSERT INTO "users" VALUES (9)');
          assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
        }
        return result;
      },
    };
    await assert.rejects(readNavigationJournalSnapshot(interleavedDb, gapLease, async (tx) => {
      const rows = await tx.$queryRaw`SELECT "id" FROM "users" ORDER BY "id"`;
      return rows.map((row) => row.id);
    }), NavigationJournalStaleError);
    await releaseNavigationJournalLease(prisma, gapLease);
    assert.equal(await cleanupNavigationJournal(prisma, { maxRows: 10 }), 1);

    const expiredReadLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
    await assert.rejects(readNavigationJournalSnapshot(prisma, expiredReadLease, async () => {
      await admin.query('UPDATE "navigation_journal_leases" SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [expiredReadLease.id]);
      return 'must not be returned';
    }), /expired, fenced/);
    await releaseNavigationJournalLease(prisma, expiredReadLease);

    for (const entries of [[{ rowId: 'original' }], []]) {
      const retryLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
      const retryContext = await beginNavigationContext(prisma, { lease: retryLease, ownerId: 'retry-owner', list: 'master' });
      const beforeBuild = await prisma.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });
      await assert.rejects(protectNavigationJournalSnapshot(prisma, retryLease, beforeBuild), /incompatible/);
      const protectionFailure = {
        $transaction(callback, options) {
          if (options.isolationLevel === 'ReadCommitted') throw new Error('injected protection failure');
          return prisma.$transaction(callback, options);
        },
      };
      await assert.rejects(buildNavigationContext(protectionFailure, retryContext, async (_tx, append) => {
        if (entries.length) await append(entries);
      }), /injected protection failure/);
      if (entries.length) {
        await writer.query('INSERT INTO "users" VALUES (10)');
        const newerSnapshot = await prisma.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });
        await assert.rejects(protectNavigationJournalSnapshot(prisma, retryLease, newerSnapshot), /incompatible/);
        const saved = await admin.query('SELECT "buildSnapshot"::text AS snapshot FROM "navigation_contexts" WHERE id = $1', [retryContext.id]);
        await protectNavigationJournalSnapshot(prisma, retryLease, saved.rows[0].snapshot);
        assert.equal(await inspectNavigationJournal(prisma, retryLease), true);
      }
      let callbackRan = false;
      await assert.rejects(buildNavigationContext(prisma, retryContext, async (_tx, append) => {
        callbackRan = true;
        await append([{ rowId: 'replacement' }]);
      }), /already built|expired, fenced/);
      assert.equal(callbackRan, false);
      const persisted = await admin.query('SELECT "rowId" FROM "navigation_context_entries" WHERE "contextId" = $1', [retryContext.id]);
      assert.deepEqual(persisted.rows.map((row) => row.rowId), entries.map((row) => row.rowId));
      await releaseNavigationJournalLease(prisma, retryLease);
      await cleanupNavigationJournal(prisma, { maxRows: 10 });
    }

    const abandonedLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const completedLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const abandoned = await beginNavigationContext(db, { lease: abandonedLease, ownerId: 'abandoned', list: 'master' });
    const completed = await beginNavigationContext(db, { lease: completedLease, ownerId: 'completed', list: 'master' });
    await buildNavigationContext(db, completed, (_tx, append) => append([{ rowId: 'complete' }]));
    await admin.query(`
      UPDATE "navigation_contexts" SET "buildExpiresAt" = clock_timestamp() - interval '1 second'
      WHERE "id" = ANY($1::uuid[])
    `, [[abandoned.id, completed.id]]);
    await cleanupNavigationJournal(db, { maxRows: 10 });
    const remaining = await admin.query(`
      SELECT "id"::text AS id FROM "navigation_journal_leases" WHERE "id" = ANY($1::uuid[])
    `, [[abandonedLease.id, completedLease.id]]);
    assert.deepEqual(remaining.rows, [{ id: completedLease.id }]);
    assert.equal(await inspectNavigationJournal(db, completedLease), false);
    await assert.rejects(buildNavigationContext(db, abandoned, async () => {}), /expired, fenced/);
    await releaseNavigationJournalLease(db, completedLease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const integrityLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const integrityContext = await beginNavigationContext(db, { lease: integrityLease, ownerId: 'integrity', list: 'master' });
    let integrityReady;
    const integrityStarted = new Promise((resolve) => { integrityReady = resolve; });
    const continueIntegrityBuild = new Promise((resolve) => { releaseStager = resolve; });
    pendingBuild = assert.rejects(buildNavigationContext(db, integrityContext, async (tx, append) => {
      await append([{ rowId: 'a' }, { rowId: 'b' }]);
      await tx.$executeRaw`
        UPDATE "public"."navigation_context_entries" SET "ordinal" = 3
        WHERE "contextId" = ${integrityContext.id}::uuid AND "ordinal" = 1
      `;
      integrityReady();
      await continueIntegrityBuild;
    }), /staged sequence is inconsistent/);
    await Promise.race([
      integrityStarted,
      pendingBuild.then(() => { throw new Error('The integrity build ended before its lock was observed.'); }),
    ]);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries" WHERE "contextId" = $1', [integrityContext.id])).rows[0].count, 0);
    await writer.query('INSERT INTO "users" VALUES (11)');
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_change_journal"')).rows[0].count, 1);
    releaseStager();
    releaseStager = null;
    await pendingBuild;
    pendingBuild = null;
    const rolledBack = await admin.query(`
      SELECT "rowCount", "logicalBytes", "builtAt", "buildSnapshot"::text AS snapshot
      FROM "navigation_contexts" WHERE "id" = $1
    `, [integrityContext.id]);
    assert.deepEqual(rolledBack.rows[0], { rowCount: 0, logicalBytes: 0, builtAt: null, snapshot: null });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries" WHERE "contextId" = $1', [integrityContext.id])).rows[0].count, 0);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    await buildNavigationContext(db, integrityContext, (_tx, append) => append([{ rowId: 'a' }, { rowId: 'b' }]));
    assert.equal(await inspectNavigationJournal(db, integrityLease), false);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 1);
    await releaseNavigationJournalLease(db, integrityLease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const anchorLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const anchorContext = await beginNavigationContext(db, { lease: anchorLease, ownerId: 'anchor-integrity', list: 'master' });
    let anchorReady;
    const anchorStarted = new Promise((resolve) => { anchorReady = resolve; });
    const continueAnchorCheck = new Promise((resolve) => { releaseStager = resolve; });
    let firstAnchorPage = true;
    const checkingDb = {
      $transaction(callback, options) {
        return db.$transaction((tx) => callback({
          ...tx,
          async $queryRaw(parts, ...values) {
            const rows = await tx.$queryRaw(parts, ...values);
            if (firstAnchorPage && parts.join('').includes('SELECT e."ordinal", encode(e."anchorHash"')) {
              firstAnchorPage = false;
              anchorReady();
              await continueAnchorCheck;
            }
            return rows;
          },
        }), options);
      },
    };
    const appendAnchorRows = async (append) => {
      await append(Array.from({ length: 500 }, (_, index) => ({ rowId: `row-${index}` })));
      await append([{ rowId: 'row-500' }]);
    };
    pendingBuild = assert.rejects(buildNavigationContext(checkingDb, anchorContext, async (tx, append) => {
      await appendAnchorRows(append);
      await tx.$executeRaw`
        UPDATE "public"."navigation_context_entries" SET "rowId" = 'row-501'
        WHERE "contextId" = ${anchorContext.id}::uuid AND "ordinal" = 500
      `;
    }), /staged sequence is inconsistent/);
    await Promise.race([
      anchorStarted,
      pendingBuild.then(() => { throw new Error('The anchor build ended before validation was observed.'); }),
    ]);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries" WHERE "contextId" = $1', [anchorContext.id])).rows[0].count, 0);
    await writer.query('INSERT INTO "users" VALUES (12)');
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    releaseStager();
    releaseStager = null;
    await pendingBuild;
    pendingBuild = null;
    const anchorRolledBack = await admin.query(`
      SELECT "rowCount", "logicalBytes", "builtAt", "buildSnapshot"::text AS snapshot
      FROM "navigation_contexts" WHERE "id" = $1
    `, [anchorContext.id]);
    assert.deepEqual(anchorRolledBack.rows[0], { rowCount: 0, logicalBytes: 0, builtAt: null, snapshot: null });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries" WHERE "contextId" = $1', [anchorContext.id])).rows[0].count, 0);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    await buildNavigationContext(db, anchorContext, (_tx, append) => appendAnchorRows(append));
    assert.equal(await inspectNavigationJournal(db, anchorLease), false);
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 1);
    await releaseNavigationJournalLease(db, anchorLease);
    await cleanupNavigationJournal(db, { maxRows: 1000 });

    const sameContextLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const sameContext = await beginNavigationContext(db, { lease: sameContextLease, ownerId: 'single-build', list: 'master' });
    let sameContextReady;
    const sameContextStarted = new Promise((resolve) => { sameContextReady = resolve; });
    const continueSameContext = new Promise((resolve) => { releaseStager = resolve; });
    pendingBuild = buildNavigationContext(prisma, sameContext, async (_tx, append) => {
      await append([{ rowId: 'original' }]);
      sameContextReady();
      await continueSameContext;
    });
    await Promise.race([
      sameContextStarted,
      pendingBuild.then(() => { throw new Error('The build ended before same-context contention was tested.'); }),
    ]);
    let concurrentCallback = false;
    await assert.rejects(buildNavigationContext(db, sameContext, async () => {
      concurrentCallback = true;
    }), /being built/);
    assert.equal(concurrentCallback, false);
    releaseStager();
    releaseStager = null;
    await pendingBuild;
    pendingBuild = null;
    const sameContextRows = await admin.query('SELECT "rowId" FROM "navigation_context_entries" WHERE "contextId" = $1', [sameContext.id]);
    assert.deepEqual(sameContextRows.rows, [{ rowId: 'original' }]);
    await releaseNavigationJournalLease(db, sameContextLease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const stageLease = await registerNavigationJournalLease(prisma, { ttlMs: 60000 });
    const context = await beginNavigationContext(prisma, { lease: stageLease, ownerId: 'owner', list: 'free_service' });
    await buildNavigationContext(prisma, context, async (_tx, append) => {
      await append([
        { rowId: 'milestone-1', customerId: 'customer', vehicleId: 'vehicle', milestoneId: 'milestone-1' },
        { rowId: 'milestone-2', customerId: 'customer', vehicleId: 'vehicle', milestoneId: 'milestone-2' },
        { rowId: 'unlinked' },
      ]);
    });
    const stagedRows = await admin.query('SELECT "ordinal", "rowId" FROM "navigation_context_entries" ORDER BY "ordinal"');
    assert.deepEqual(stagedRows.rows, [
      { ordinal: 0, rowId: 'milestone-1' },
      { ordinal: 1, rowId: 'milestone-2' },
      { ordinal: 2, rowId: 'unlinked' },
    ]);
    const anchorRows = await admin.query(`
      SELECT encode(c."anchorKey", 'hex') AS key, e."ordinal", encode(e."anchorHash", 'hex') AS hash
      FROM "navigation_contexts" c JOIN "navigation_context_entries" e ON e."contextId" = c."id"
      WHERE c."id" = $1 ORDER BY e."ordinal"
    `, [context.id]);
    const anchorKey = Buffer.from(anchorRows.rows[0].key, 'hex');
    for (const row of anchorRows.rows) {
      assert.equal(hashNavigationAnchor(deriveNavigationAnchor(anchorKey, context.id, row.ordinal)), row.hash);
    }
    await releaseNavigationJournalLease(prisma, stageLease);
    await cleanupNavigationJournal(prisma, { maxRows: 2 });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 1);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_journal_leases" WHERE id = $1', [stageLease.id])).rows[0].count, 1);
    await cleanupNavigationJournal(prisma, { maxRows: 2 });
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);

    const admissionLeases = await Promise.all(Array.from({ length: 5 }, () => registerNavigationJournalLease(db, { ttlMs: 60000 })));
    for (let i = 0; i < 3; i++) {
      await beginNavigationContext(db, { lease: admissionLeases[i], ownerId: `owner-${i}`, list: 'master' });
    }
    const admissions = await Promise.allSettled([
      beginNavigationContext(db, { lease: admissionLeases[3], ownerId: 'owner-3', list: 'master' }),
      beginNavigationContext(db, { lease: admissionLeases[4], ownerId: 'owner-4', list: 'master' }),
    ]);
    assert.equal(admissions.filter((result) => result.status === 'fulfilled').length, 1);
    assert.ok(admissions.find((result) => result.status === 'rejected').reason instanceof NavigationContextCapacityError);
    for (const lease of admissionLeases) await releaseNavigationJournalLease(db, lease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const ownerLeases = await Promise.all(Array.from({ length: 4 }, () => registerNavigationJournalLease(db, { ttlMs: 60000 })));
    for (let i = 0; i < 2; i++) {
      await beginNavigationContext(db, { lease: ownerLeases[i], ownerId: 'same-owner', list: 'master' });
    }
    const ownerAdmissions = await Promise.allSettled([
      beginNavigationContext(db, { lease: ownerLeases[2], ownerId: 'same-owner', list: 'master' }),
      beginNavigationContext(db, { lease: ownerLeases[3], ownerId: 'same-owner', list: 'master' }),
    ]);
    assert.equal(ownerAdmissions.filter((result) => result.status === 'fulfilled').length, 1);
    assert.ok(ownerAdmissions.find((result) => result.status === 'rejected').reason instanceof NavigationContextCapacityError);
    for (const lease of ownerLeases) await releaseNavigationJournalLease(db, lease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const sameOwnerLeases = await Promise.all(Array.from({ length: 2 }, () => registerNavigationJournalLease(db, { ttlMs: 60000 })));
    const sameOwnerContexts = [];
    for (const lease of sameOwnerLeases) {
      sameOwnerContexts.push(await beginNavigationContext(db, { lease, ownerId: 'build-owner', list: 'master' }));
    }
    let ownerReady;
    const ownerStarted = new Promise((resolve) => { ownerReady = resolve; });
    const continueOwnerBuild = new Promise((resolve) => { releaseStager = resolve; });
    pendingBuild = buildNavigationContext(prisma, sameOwnerContexts[0], async () => {
      ownerReady();
      await continueOwnerBuild;
    });
    await Promise.race([
      ownerStarted,
      pendingBuild.then(() => { throw new Error('The owner build ended before contention was tested.'); }),
    ]);
    let duplicateOwnerCallback = false;
    await assert.rejects(buildNavigationContext(adapter(pool), sameOwnerContexts[1], async () => {
      duplicateOwnerCallback = true;
    }), NavigationContextCapacityError);
    assert.equal(duplicateOwnerCallback, false);
    releaseStager();
    releaseStager = null;
    await pendingBuild;
    pendingBuild = null;
    const ownerRetry = await buildNavigationContext(db, sameOwnerContexts[1], async () => 'built');
    assert.equal(ownerRetry.value, 'built');
    for (const lease of sameOwnerLeases) await releaseNavigationJournalLease(db, lease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const slotLeases = await Promise.all(Array.from({ length: 5 }, () => registerNavigationJournalLease(db, { ttlMs: 60000 })));
    const slotContexts = [];
    for (let i = 0; i < 4; i++) {
      slotContexts.push(await beginNavigationContext(db, { lease: slotLeases[i], ownerId: `slot-owner-${i}`, list: 'master' }));
    }
    await admin.query(`
      UPDATE "navigation_contexts" SET "buildExpiresAt" = clock_timestamp() + interval '8 seconds'
      WHERE "id" = ANY($1::uuid[])
    `, [slotContexts.map((item) => item.id)]);
    const continueSlotBuilds = new Promise((resolve) => { releaseStager = resolve; });
    const startedSlots = slotContexts.map((item, index) => {
      let markStarted;
      const started = new Promise((resolve) => { markStarted = resolve; });
      pendingBuilders.push(assert.rejects(buildNavigationContext(index === 0 ? prisma : adapter(pool), item, async () => {
        markStarted();
        await continueSlotBuilds;
      }), /build deadline expired/));
      return started;
    });
    await Promise.race([
      Promise.all(startedSlots),
      Promise.all(pendingBuilders).then(() => { throw new Error('Build slots were released before contention was tested.'); }),
    ]);
    await admin.query(`
      SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (max("buildExpiresAt") - clock_timestamp()))) + 0.1)
      FROM "navigation_contexts" WHERE "id" = ANY($1::uuid[])
    `, [slotContexts.map((item) => item.id)]);
    await cleanupNavigationJournal(db, { maxRows: 10 });
    const lockedBuilders = await admin.query(`
      SELECT count(*)::int AS count FROM "navigation_contexts" c
      JOIN "navigation_journal_leases" l ON l."id" = c."leaseId"
      WHERE c."id" = ANY($1::uuid[]) AND l."expiresAt" > clock_timestamp()
    `, [slotContexts.map((item) => item.id)]);
    assert.equal(lockedBuilders.rows[0].count, 4, 'cleanup must not fence builders holding context locks');
    const fifthContext = await beginNavigationContext(db, { lease: slotLeases[4], ownerId: 'slot-owner-4', list: 'master' });
    let fifthCallback = false;
    await assert.rejects(buildNavigationContext(db, fifthContext, async () => {
      fifthCallback = true;
    }), NavigationContextCapacityError);
    assert.equal(fifthCallback, false);
    releaseStager();
    releaseStager = null;
    await Promise.all(pendingBuilders);
    pendingBuilders = [];
    const retriedBuild = await buildNavigationContext(db, fifthContext, async () => 'built');
    assert.equal(retriedBuild.value, 'built');
    for (const lease of slotLeases) await releaseNavigationJournalLease(db, lease);
    await cleanupNavigationJournal(db, { maxRows: 10 });

    const racingLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
    const racingContext = await beginNavigationContext(db, { lease: racingLease, ownerId: 'racing-owner', list: 'master' });
    let stagingReady;
    const staged = new Promise((resolve) => { stagingReady = resolve; });
    const continueBuild = new Promise((resolve) => { releaseStager = resolve; });
    pendingBuild = assert.rejects(buildNavigationContext(db, racingContext, async (_tx, append) => {
      await append([{ rowId: 'row-1' }]);
      stagingReady();
      await continueBuild;
    }), /expired, fenced/);
    await Promise.race([
      staged,
      pendingBuild.then(() => { throw new Error('The staging transaction ended before its lock was observed.'); }),
    ]);
    await admin.query('UPDATE "navigation_journal_leases" SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [racingLease.id]);
    pendingCleanup = cleanupNavigationJournal(db, { maxRows: 10 });
    assert.equal(await pendingCleanup, 0);
    pendingCleanup = null;
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_contexts" WHERE id = $1', [racingContext.id])).rows[0].count, 1);
    releaseStager();
    releaseStager = null;
    await pendingBuild;
    pendingBuild = null;
    assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM "navigation_contexts"')).rows[0].count, 0);

    const preparedTransactions = Number((await admin.query("SELECT current_setting('max_prepared_transactions') AS maximum")).rows[0].maximum);
    await t.test('prepared transaction commits are detected after the snapshot', { skip: preparedTransactions === 0 }, async () => {
      const preparedLease = await registerNavigationJournalLease(db, { ttlMs: 60000 });
      await writer.query('BEGIN');
      await writer.query('INSERT INTO "users" VALUES (6)');
      const nextPreparedId = `navigation_${randomUUID().replaceAll('-', '')}`;
      await writer.query(`PREPARE TRANSACTION '${nextPreparedId}'`);
      preparedId = nextPreparedId;
      const preparedSnapshot = await capture();
      await protectNavigationJournalSnapshot(db, preparedLease, preparedSnapshot);
      assert.equal(await inspectNavigationJournal(db, preparedLease), false);
      await writer.query(`COMMIT PREPARED '${preparedId}'`);
      preparedId = null;
      assert.equal(await inspectNavigationJournal(db, preparedLease), true);
      assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 0);
      await releaseNavigationJournalLease(db, preparedLease);
      assert.equal(await cleanupNavigationJournal(db, { maxRows: 10 }), 1);
    });

    await t.test('authority bindings fence lifecycle operations and expose the commit race', async () => {
      const file = path.join(authorityDir, 'lifecycle.json');
      const setAuthority = (inc, rev, state = 'open') => {
        const time = Date.now();
        writeFileSync(`${file}.new`, `${JSON.stringify({
          version: 1, incarnation: inc.repeat(64), revision: rev.repeat(64), state,
          issuedAtMs: time - 1000, expiresAtMs: time + 30000,
        })}\n`);
        renameSync(`${file}.new`, file);
      };
      setAuthority('1', '2');
      await assert.rejects(register(db, { ttlMs: 60000 }), /unavailable/);
      const lease = await register(db, { ttlMs: 60000, authorityPath: file });
      const context = await begin(db, { lease, ownerId: 'binding-owner', list: 'master', authorityPath: file });
      const binding = await admin.query(`
        SELECT l."incarnation", l."authorityRevision", c."incarnation" AS "contextIncarnation",
          c."authorityRevision" AS "contextRevision"
        FROM "navigation_journal_leases" l JOIN "navigation_contexts" c ON c."leaseId" = l."id"
        WHERE l."id" = $1
      `, [lease.id]);
      assert.deepEqual(binding.rows[0], {
        incarnation: '1'.repeat(64), authorityRevision: '2'.repeat(64),
        contextIncarnation: '1'.repeat(64), contextRevision: '2'.repeat(64),
      });
      const savedBinding = {
        incarnation: binding.rows[0].contextIncarnation, revision: binding.rows[0].contextRevision,
      };
      assert.equal(await withNavigationAuthorityRead(file, savedBinding, async () => 'allowed'), 'allowed');
      await assert.rejects(admin.query('UPDATE "navigation_contexts" SET "incarnation" = NULL WHERE id = $1', [context.id]));
      await assert.rejects(admin.query('UPDATE "navigation_contexts" SET "authorityRevision" = $2 WHERE id = $1', [context.id, 'bad']));
      await assert.rejects(admin.query('UPDATE "navigation_journal_leases" SET "authorityRevision" = NULL WHERE id = $1', [lease.id]));
      await assert.rejects(admin.query('UPDATE "navigation_journal_leases" SET "incarnation" = $2 WHERE id = $1', [lease.id, 'bad']));

      rmSync(file);
      await assert.rejects(register(db, { ttlMs: 60000, authorityPath: file }), /unavailable/);
      await assert.rejects(begin(db, { lease, ownerId: 'other', list: 'master', authorityPath: file }), /unavailable/);
      await assert.rejects(build(db, context, async () => {}, file), /unavailable/);
      await assert.rejects(protect(db, lease, '1:2:', file), /unavailable/);
      await assert.rejects(inspect(db, lease, file), /unavailable/);
      await assert.rejects(cleanup(db, { maxRows: 10, authorityPath: file }), /unavailable/);
      setAuthority('1', '3');
      let guardedReadRan = false;
      await assert.rejects(withNavigationAuthorityRead(file, savedBinding, async () => {
        guardedReadRan = true;
      }), /revision changed/);
      assert.equal(guardedReadRan, false);
      await assert.rejects(begin(db, { lease, ownerId: 'other', list: 'master', authorityPath: file }), /fenced/);
      let called = false;
      await assert.rejects(build(db, context, async () => { called = true; }, file), /fenced/);
      await assert.rejects(readSnapshot(db, lease, async () => { called = true; }, file), /fenced/);
      await assert.rejects(protect(db, lease, '1:2:', file), /fenced/);
      await assert.rejects(inspect(db, lease, file), /fenced/);
      assert.equal(called, false);

      const restartScript = `
        import pg from 'pg';
        import { buildNavigationContext } from ${JSON.stringify(new URL('../src/utils/navigationContextStaging.js', import.meta.url).href)};
        const pool = new pg.Pool({ connectionString: process.env.NAVIGATION_JOURNAL_TEST_DATABASE_URL });
        const db = { async $transaction(callback) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
            const tx = { $queryRaw: async (parts, ...values) => {
              const sql = parts.reduce((text, part, index) => text + (index ? '$' + index : '') + part, '');
              return (await client.query(sql, values)).rows;
            }};
            const value = await callback(tx);
            await client.query('COMMIT');
            return value;
          } catch (error) { await client.query('ROLLBACK'); throw error; }
          finally { client.release(); }
        }};
        try {
          await buildNavigationContext(db, JSON.parse(process.argv[2]), async () => {}, process.argv[1]);
          process.exitCode = 1;
        } catch (error) { if (!/fenced/.test(error.message)) { console.error(error); process.exitCode = 2; } }
        finally { await pool.end(); }
      `;
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', restartScript, file, JSON.stringify(context)]);
      const rotatingLease = await register(db, { ttlMs: 60000, authorityPath: file });
      const rotatingContext = await begin(db, { lease: rotatingLease, ownerId: 'rotation-owner', list: 'master', authorityPath: file });
      await cleanup(db, { maxRows: 10, authorityPath: file });
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_contexts" WHERE id = $1', [context.id])).rows[0].n, 0);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_contexts" WHERE id = $1', [rotatingContext.id])).rows[0].n, 1);
      await assert.rejects(build(db, context, async () => {}, file), /fenced/);

      setAuthority('4', '5');
      await assert.rejects(build(db, rotatingContext, async () => {}, file), /fenced/);
      await cleanup(db, { maxRows: 10, authorityPath: file });

      const raceLease = await register(db, { ttlMs: 60000, authorityPath: file });
      const raceContext = await begin(db, { lease: raceLease, ownerId: 'race-owner', list: 'master', authorityPath: file });
      let started;
      let resume;
      const ready = new Promise((resolve) => { started = resolve; });
      const pause = new Promise((resolve) => { resume = resolve; });
      const pending = build(db, raceContext, async (append) => {
        await append([{ rowId: 'race-row' }]);
        started();
        await pause;
      }, file);
      await ready;
      setAuthority('4', '6');
      await cleanup(db, { maxRows: 10, authorityPath: file });
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_contexts" WHERE id = $1', [raceContext.id])).rows[0].n, 1);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_journal_leases" WHERE id = $1', [raceLease.id])).rows[0].n, 1);
      resume();
      await assert.rejects(pending, /changed/);
      const rolledBack = await admin.query('SELECT "rowCount", "builtAt" FROM "navigation_contexts" WHERE id = $1', [raceContext.id]);
      assert.deepEqual(rolledBack.rows[0], { rowCount: 0, builtAt: null });
      await assert.rejects(build(db, raceContext, async () => {}, file), /fenced/);
      await cleanup(db, { maxRows: 10, authorityPath: file });
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_contexts" WHERE id = $1', [raceContext.id])).rows[0].n, 0);

      const commitLease = await register(db, { ttlMs: 60000, authorityPath: file });
      let precommit;
      let commit;
      const checked = new Promise((resolve) => { precommit = resolve; });
      const permitCommit = new Promise((resolve) => { commit = resolve; });
      const delayed = { $transaction: (callback, options) => db.$transaction(async (tx) => {
        const value = await callback(tx);
        precommit();
        await permitCommit;
        return value;
      }, options) };
      const pendingCommit = begin(delayed, { lease: commitLease, ownerId: 'commit-race', list: 'master', authorityPath: file });
      await checked;
      setAuthority('4', '7', 'closed');
      commit();
      await assert.rejects(pendingCommit, /closed/);
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_contexts" WHERE "leaseId" = $1', [commitLease.id])).rows[0].n, 1);
      setAuthority('8', '9');
      await cleanup(db, { maxRows: 10, authorityPath: file });
      assert.equal((await admin.query('SELECT count(*)::int AS n FROM "navigation_contexts" WHERE "leaseId" = $1', [commitLease.id])).rows[0].n, 0);
    });

    await admin.query(`
      INSERT INTO "navigation_journal_leases" ("id", "fence", "incarnation", "authorityRevision", "registrationXid", "expiresAt")
      SELECT gen_random_uuid(), gen_random_uuid(), repeat('a',64), repeat('b',64), pg_current_xact_id(), statement_timestamp() + interval '1 minute'
      FROM generate_series(1, 499)
    `);
    const results = await Promise.allSettled([
      registerNavigationJournalLease(db, { ttlMs: 60000 }),
      registerNavigationJournalLease(db, { ttlMs: 60000 }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.ok(rejected.reason instanceof NavigationJournalCapacityError);
    const active = await admin.query('SELECT count(*)::int AS count FROM "navigation_journal_leases" WHERE "expiresAt" > statement_timestamp()');
    assert.equal(active.rows[0].count, 500);
  } finally {
    if (releaseStager) releaseStager();
    await Promise.allSettled([writer.query('ROLLBACK'), blocker.query('ROLLBACK')]);
    if (pendingRegistration) await Promise.allSettled([pendingRegistration]);
    if (pendingCleanup) await Promise.allSettled([pendingCleanup]);
    if (pendingBuild) await Promise.allSettled([pendingBuild]);
    if (pendingBuilders.length) await Promise.allSettled(pendingBuilders);
    if (preparedId) await admin.query(`ROLLBACK PREPARED '${preparedId}'`);
    if (prisma) await prisma.$disconnect();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (created) {
      await admin.query('ROLLBACK');
      for (const table of sourceTables) await admin.query(`DROP TABLE IF EXISTS "${table}"`);
      await admin.query('DROP TABLE IF EXISTS "navigation_test_staging"');
      await admin.query('DROP FUNCTION IF EXISTS "public"."record_navigation_source_change"()');
      await admin.query('DROP TABLE IF EXISTS "navigation_context_entries"');
      await admin.query('DROP TABLE IF EXISTS "navigation_contexts"');
      await admin.query('DROP TABLE IF EXISTS "public"."navigation_journal_leases"');
      await admin.query('DROP TABLE IF EXISTS "public"."navigation_change_journal"');
    }
    admin.release();
    writer.release();
    blocker.release();
    await pool.end();
  }
});
