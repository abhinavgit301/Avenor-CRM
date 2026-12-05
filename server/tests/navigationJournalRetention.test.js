import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import {
  NavigationJournalCapacityError,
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

const authorityDir = mkdtempSync(path.join(os.tmpdir(), 'navigation-retention-'));
const authorityPath = path.join(authorityDir, 'authority.json');
beforeEach(() => {
  const now = Date.now();
  writeFileSync(authorityPath, `${JSON.stringify({
    version: 1, incarnation: 'a'.repeat(64), revision: 'b'.repeat(64), state: 'open',
    issuedAtMs: now - 1000, expiresAtMs: now + 59000,
  })}\n`);
});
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

let PGlite = null;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('@electric-sql/pglite')) throw error;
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

function bind(parts, values) {
  return parts.reduce((sql, part, index) => sql + (index ? `$${index}` : '') + part, '');
}

async function createDatabase() {
  const db = new PGlite();
  for (const table of sourceTables) await db.exec(`CREATE TABLE "${table}" ("id" INTEGER PRIMARY KEY)`);
  await db.exec(migration);
  const adapter = {
    $transaction: (callback, options = {}) => db.transaction(async (client) => {
      if (options.isolationLevel === 'RepeatableRead') {
        await client.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      }
      const tx = {
        $queryRaw: async (parts, ...values) => (await client.query(bind(parts, values), values)).rows,
        $executeRaw: async (parts, ...values) => (await client.query(bind(parts, values), values)).affectedRows,
      };
      return callback(tx);
    }),
  };
  const capture = () => adapter.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });
  return { db, adapter, capture };
}

test('retention protects snapshots until the fenced lease is released', { skip: !PGlite }, async () => {
  const { db, adapter, capture } = await createDatabase();
  try {
    await db.exec('INSERT INTO "users" VALUES (1)');
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const snapshot = await capture();
    await db.exec('INSERT INTO "users" VALUES (2)');
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 10 }), 0);
    await protectNavigationJournalSnapshot(adapter, lease, snapshot);
    assert.equal(await inspectNavigationJournal(adapter, lease), true);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 10 }), 1);
    assert.equal(await inspectNavigationJournal(adapter, lease), true);
    await releaseNavigationJournalLease(adapter, lease);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 10 }), 1);
    await assert.rejects(inspectNavigationJournal(adapter, lease), /expired, fenced, or not protected/);
  } finally {
    await db.close();
  }
});

test('cleanup retains changes needed by any protected snapshot', { skip: !PGlite }, async () => {
  const { db, adapter, capture } = await createDatabase();
  try {
    const first = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const firstSnapshot = await capture();
    await protectNavigationJournalSnapshot(adapter, first, firstSnapshot);
    await db.exec('INSERT INTO "customers" VALUES (1)');
    const second = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const secondSnapshot = await capture();
    await protectNavigationJournalSnapshot(adapter, second, secondSnapshot);
    assert.equal(await inspectNavigationJournal(adapter, first), true);
    assert.equal(await inspectNavigationJournal(adapter, second), false);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 10 }), 0);
    await releaseNavigationJournalLease(adapter, first);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 10 }), 1);
    assert.equal(await inspectNavigationJournal(adapter, second), false);
  } finally {
    await db.close();
  }
});

test('old snapshots, expired leases, and incorrect fences cannot be protected', { skip: !PGlite }, async () => {
  const { db, adapter, capture } = await createDatabase();
  try {
    const oldSnapshot = await capture();
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    await assert.rejects(protectNavigationJournalSnapshot(adapter, lease, oldSnapshot), /incompatible with the snapshot/);
    const snapshot = await capture();
    const wrongFence = { ...lease, fence: randomUUID() };
    await assert.rejects(protectNavigationJournalSnapshot(adapter, wrongFence, snapshot), /expired, fenced/);
    await assert.rejects(releaseNavigationJournalLease(adapter, wrongFence), /missing or fenced/);
    await db.query('UPDATE "navigation_journal_leases" SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE id = $1', [lease.id]);
    await assert.rejects(protectNavigationJournalSnapshot(adapter, lease, snapshot), /expired, fenced/);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
    await assert.rejects(releaseNavigationJournalLease(adapter, lease), /missing or fenced/);
  } finally {
    await db.close();
  }
});

test('snapshot capture rejects read-committed transactions and cleanup is bounded', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    await assert.rejects(adapter.$transaction(captureNavigationJournalSnapshot), /repeatable-read/);
    await db.exec('INSERT INTO "users" VALUES (1); INSERT INTO "users" VALUES (2)');
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 1 }), 1);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 1 }), 1);
    await assert.rejects(cleanupNavigationJournal(adapter, { maxRows: 0 }), /cleanup batch/);
    await assert.rejects(registerNavigationJournalLease(adapter, { ttlMs: 900001 }), /lease duration/);
  } finally {
    await db.close();
  }
});

test('snapshot transactions cannot write source tables, but may write staging data', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    await db.exec('CREATE TABLE "staging" ("id" INTEGER PRIMARY KEY)');
    await assert.rejects(adapter.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO "users" VALUES (1)`;
      await captureNavigationJournalSnapshot(tx);
    }, { isolationLevel: 'RepeatableRead' }), /no assigned transaction ID/);
    await assert.rejects(adapter.$transaction(async (tx) => {
      await captureNavigationJournalSnapshot(tx);
      await tx.$executeRaw`INSERT INTO "users" VALUES (1)`;
    }, { isolationLevel: 'RepeatableRead' }), /cannot write source tables/);
    await adapter.$transaction(async (tx) => {
      await captureNavigationJournalSnapshot(tx);
      await tx.$executeRaw`INSERT INTO "staging" VALUES (1)`;
    }, { isolationLevel: 'RepeatableRead' });
    await db.exec('INSERT INTO "users" VALUES (1)');
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "staging"')).rows[0].count, 1);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "users"')).rows[0].count, 1);
  } finally {
    await db.close();
  }
});

test('snapshot read returns its result only after protecting the lease', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    await db.exec('INSERT INTO "users" VALUES (1)');
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const result = await readNavigationJournalSnapshot(adapter, lease, async (tx) => {
      const rows = await tx.$queryRaw`SELECT "id" FROM "users" ORDER BY "id"`;
      return rows.map((row) => row.id);
    });
    assert.deepEqual(result.value, [1]);
    assert.equal(typeof result.snapshot, 'string');
    assert.equal(await inspectNavigationJournal(adapter, lease), false);
    await assert.rejects(readNavigationJournalSnapshot(adapter, lease, async () => null), /expired, fenced/);
    await releaseNavigationJournalLease(adapter, lease);
    await assert.rejects(readNavigationJournalSnapshot(adapter, lease, async () => null), /expired, fenced/);
    await assert.rejects(readNavigationJournalSnapshot(adapter, lease, null), /read callback/);
  } finally {
    await db.close();
  }
});

test('staging callback receives only the append function and failure rolls back entries', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'master' });
    await assert.rejects(build(adapter, context, async (...args) => {
      assert.equal(args.length, 1);
      assert.equal(typeof args[0], 'function');
      assert.equal(args[0].$executeRaw, undefined);
      assert.equal(args[0].$queryRaw, undefined);
      assert.equal(args[0].commit, undefined);
      await args[0]([{ rowId: 'rolled-back' }]);
      throw new Error('injected build failure');
    }, authorityPath), /injected build failure/);
    const state = await db.query(`
      SELECT "rowCount", "builtAt" FROM "navigation_contexts" WHERE "id" = $1
    `, [context.id]);
    assert.deepEqual(state.rows[0], { rowCount: 0, builtAt: null });
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);

    await build(adapter, context, async (...args) => {
      assert.equal(args.length, 1);
      await args[0]([{ rowId: 'staged' }]);
    }, authorityPath);
    assert.equal((await db.query('SELECT "state" FROM "navigation_contexts" WHERE "id" = $1', [context.id])).rows[0].state, 'building');
    await releaseNavigationJournalLease(adapter, lease);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
  } finally {
    await db.close();
  }
});

test('ordered context staging is guarded, bounded and removed with its lease', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'free_service' });
    const entries = [
      { rowId: 'milestone-1', customerId: 'customer', vehicleId: 'vehicle', milestoneId: 'milestone-1' },
      { rowId: 'milestone-2', customerId: 'customer', vehicleId: 'vehicle', milestoneId: 'milestone-2' },
      { rowId: 'unlinked-\u00e9' },
    ];
    await assert.rejects(buildNavigationContext(adapter, { ...context, lease: { ...lease, fence: randomUUID() } }, async () => {}), /expired, fenced/);
    await assert.rejects(buildNavigationContext(adapter, context, async (_tx, append) => {
      await append([entries[0], entries[0]]);
    }), /duplicate key/);
    await assert.rejects(buildNavigationContext(adapter, context, async (_tx, append) => {
      const first = append([entries[0]]);
      assert.throws(() => append([entries[1]]), /sequentially/);
      await first;
    }), /sequentially/);
    await assert.rejects(buildNavigationContext(adapter, context, (_tx, append) => {
      void append([entries[0]]);
    }), /must finish/);
    await assert.rejects(buildNavigationContext(adapter, context, (_tx, append) => {
      void append([entries[0], entries[0]]);
    }), /duplicate key/);
    assert.equal((await db.query('SELECT "rowCount" FROM "navigation_contexts"')).rows[0].rowCount, 0);
    await buildNavigationContext(adapter, context, async (_tx, append) => {
      await append(entries.slice(0, 2));
      await append(entries.slice(2));
    });
    const staged = await db.query('SELECT "ordinal", "rowId", "customerId", "vehicleId", "milestoneId" FROM "navigation_context_entries" ORDER BY "ordinal"');
    assert.deepEqual(staged.rows, entries.map((entry, ordinal) => ({
      ordinal, rowId: entry.rowId, customerId: entry.customerId ?? null,
      vehicleId: entry.vehicleId ?? null, milestoneId: entry.milestoneId ?? null,
    })));
    const totals = await db.query(`
      SELECT c."rowCount", c."logicalBytes",
        sum(octet_length(e."rowId") + coalesce(octet_length(e."customerId"), 0)
          + coalesce(octet_length(e."vehicleId"), 0) + coalesce(octet_length(e."milestoneId"), 0)
          + 16 + 4 + octet_length(e."anchorHash"))::int AS actual
      FROM "navigation_contexts" c JOIN "navigation_context_entries" e ON c."id" = e."contextId"
      GROUP BY c."id"
    `);
    assert.equal(totals.rows[0].rowCount, 3);
    assert.equal(totals.rows[0].logicalBytes, totals.rows[0].actual);
    const stored = await db.query(`
      SELECT encode(c."anchorKey", 'hex') AS key, e."ordinal", e."rowId", encode(e."anchorHash", 'hex') AS hash
      FROM "navigation_contexts" c JOIN "navigation_context_entries" e ON c."id" = e."contextId"
      ORDER BY e."ordinal"
    `);
    const key = Buffer.from(stored.rows[0].key, 'hex');
    const anchors = stored.rows.map((row) => deriveNavigationAnchor(key, context.id, row.ordinal));
    assert.equal(new Set(anchors).size, entries.length);
    assert.equal(deriveNavigationAnchor(key, context.id.toUpperCase(), 0), anchors[0]);
    assert.notEqual(deriveNavigationAnchor(key, randomUUID(), 0), anchors[0]);
    for (let i = 0; i < anchors.length; i++) {
      assert.equal(hashNavigationAnchor(anchors[i]), stored.rows[i].hash);
      const lookup = await db.query(`
        SELECT "rowId" FROM "navigation_context_entries"
        WHERE "contextId" = $1 AND "anchorHash" = decode($2, 'hex')
      `, [context.id, hashNavigationAnchor(anchors[i])]);
      assert.equal(lookup.rows[0].rowId, entries[i].rowId);
    }
    assert.throws(() => hashNavigationAnchor('A'.repeat(42) + 'B'), /Invalid navigation anchor/);
    assert.throws(() => deriveNavigationAnchor(key, context.id, -1), /Invalid navigation anchor parameters/);
    await releaseNavigationJournalLease(adapter, lease);
    await assert.rejects(inspectNavigationJournal(adapter, lease), /expired, fenced/);
    await assert.rejects(releaseNavigationJournalLease(adapter, lease), /missing or fenced/);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_contexts"')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});

test('a committed build cannot be retried after snapshot protection fails', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    for (const entries of [[{ rowId: 'original' }], []]) {
      const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
      const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'master' });
      const beforeBuild = await adapter.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });
      await assert.rejects(protectNavigationJournalSnapshot(adapter, lease, beforeBuild), /incompatible/);
      const faultAdapter = {
        $transaction(callback, options) {
          if (options.isolationLevel === 'ReadCommitted') throw new Error('injected protection failure');
          return adapter.$transaction(callback, options);
        },
      };
      await assert.rejects(buildNavigationContext(faultAdapter, context, async (_tx, append) => {
        if (entries.length) await append(entries);
      }), /injected protection failure/);
      if (entries.length) {
        await db.exec('INSERT INTO "users" VALUES (1)');
        const newerSnapshot = await adapter.$transaction(captureNavigationJournalSnapshot, { isolationLevel: 'RepeatableRead' });
        await assert.rejects(protectNavigationJournalSnapshot(adapter, lease, newerSnapshot), /incompatible/);
        const saved = await db.query('SELECT "buildSnapshot"::text AS snapshot FROM "navigation_contexts" WHERE id = $1', [context.id]);
        await protectNavigationJournalSnapshot(adapter, lease, saved.rows[0].snapshot);
        assert.equal(await inspectNavigationJournal(adapter, lease), true);
      }
      let callbackRan = false;
      await assert.rejects(buildNavigationContext(adapter, context, async (_tx, append) => {
        callbackRan = true;
        await append([{ rowId: 'replacement' }]);
      }), /already built|expired, fenced/);
      assert.equal(callbackRan, false);
      const rows = await db.query('SELECT "rowId" FROM "navigation_context_entries" WHERE "contextId" = $1', [context.id]);
      assert.deepEqual(rows.rows.map((row) => row.rowId), entries.map((row) => row.rowId));
      await releaseNavigationJournalLease(adapter, lease);
      await cleanupNavigationJournal(adapter, { maxRows: 10 });
    }
  } finally {
    await db.close();
  }
});

test('build completion rejects missing rows, ordinal gaps and incorrect byte accounting', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'master' });
    for (const corrupt of [
      (tx) => tx.$executeRaw`DELETE FROM "navigation_context_entries" WHERE "contextId" = ${context.id}::uuid AND "ordinal" = 1`,
      (tx) => tx.$executeRaw`UPDATE "navigation_context_entries" SET "ordinal" = 3 WHERE "contextId" = ${context.id}::uuid AND "ordinal" = 1`,
      (tx) => tx.$executeRaw`UPDATE "navigation_contexts" SET "logicalBytes" = "logicalBytes" + 1 WHERE "id" = ${context.id}::uuid`,
    ]) {
      await assert.rejects(buildNavigationContext(adapter, context, async (tx, append) => {
        await append([{ rowId: 'a', customerId: 'customer' }, { rowId: 'b' }]);
        await corrupt(tx);
      }), /staged sequence is inconsistent/);
      const state = await db.query(`
        SELECT "rowCount", "logicalBytes", "builtAt", "buildSnapshot"::text AS snapshot
        FROM "navigation_contexts" WHERE "id" = $1
      `, [context.id]);
      assert.deepEqual(state.rows[0], { rowCount: 0, logicalBytes: 0, builtAt: null, snapshot: null });
      assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    }
    await buildNavigationContext(adapter, context, (_tx, append) => append([{ rowId: 'a' }, { rowId: 'b' }]));
    await releaseNavigationJournalLease(adapter, lease);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
  } finally {
    await db.close();
  }
});

test('build completion rejects corrupted anchors and changed context keys', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'master' });
    const corruptions = [
      async (tx, append) => {
        await append([{ rowId: 'a' }, { rowId: 'b' }]);
        await tx.$executeRaw`
          UPDATE "navigation_context_entries" SET "anchorHash" = decode(repeat('00', 32), 'hex')
          WHERE "contextId" = ${context.id}::uuid AND "ordinal" = 1
        `;
      },
      async (tx) => {
        await tx.$executeRaw`
          UPDATE "navigation_contexts"
          SET "anchorKey" = set_byte("anchorKey", 0, (get_byte("anchorKey", 0) + 1) % 256)
          WHERE "id" = ${context.id}::uuid
        `;
      },
      async (tx, append) => {
        await append(Array.from({ length: 500 }, (_, index) => ({ rowId: `row-${index}` })));
        await append([{ rowId: 'row-500' }]);
        await tx.$executeRaw`
          UPDATE "navigation_context_entries" SET "anchorHash" = decode(repeat('00', 32), 'hex')
          WHERE "contextId" = ${context.id}::uuid AND "ordinal" = 500
        `;
      },
    ];
    for (const corrupt of corruptions) {
      await assert.rejects(buildNavigationContext(adapter, context, corrupt), /staged sequence is inconsistent/);
      const state = await db.query(`
        SELECT "rowCount", "logicalBytes", "builtAt", "buildSnapshot"::text AS snapshot
        FROM "navigation_contexts" WHERE "id" = $1
      `, [context.id]);
      assert.deepEqual(state.rows[0], { rowCount: 0, logicalBytes: 0, builtAt: null, snapshot: null });
      assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    }
    await buildNavigationContext(adapter, context, async (_tx, append) => {
      await append(Array.from({ length: 500 }, (_, index) => ({ rowId: `row-${index}` })));
      await append([{ rowId: 'row-500' }]);
    });
    await releaseNavigationJournalLease(adapter, lease);
    await cleanupNavigationJournal(adapter, { maxRows: 1000 });
  } finally {
    await db.close();
  }
});

test('build completion rejects substituted identities and context metadata', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const otherLease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'master' });
    const corruptions = [
      (tx) => tx.$executeRaw`UPDATE "navigation_context_entries" SET "rowId" = 'b' WHERE "contextId" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_context_entries" SET "customerId" = 'customer-b' WHERE "contextId" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_context_entries" SET "vehicleId" = 'vehicle-b' WHERE "contextId" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_context_entries" SET "milestoneId" = 'milestone-b' WHERE "contextId" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_contexts" SET "ownerId" = 'other' WHERE "id" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_contexts" SET "list" = 'warranty' WHERE "id" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_contexts" SET "leaseId" = ${otherLease.id}::uuid WHERE "id" = ${context.id}::uuid`,
      (tx) => tx.$executeRaw`UPDATE "navigation_contexts" SET "buildExpiresAt" = "buildExpiresAt" + interval '1 second' WHERE "id" = ${context.id}::uuid`,
    ];
    for (const corrupt of corruptions) {
      await assert.rejects(buildNavigationContext(adapter, context, async (tx, append) => {
        await append([{ rowId: 'a', customerId: 'customer-a', vehicleId: 'vehicle-a', milestoneId: 'milestone-a' }]);
        await corrupt(tx);
      }), /staged sequence is inconsistent/);
      const state = await db.query(`
        SELECT "rowCount", "logicalBytes", "builtAt", "buildSnapshot"::text AS snapshot,
          "ownerId", "list", "leaseId"::text AS "leaseId"
        FROM "navigation_contexts" WHERE "id" = $1
      `, [context.id]);
      assert.deepEqual(state.rows[0], {
        rowCount: 0, logicalBytes: 0, builtAt: null, snapshot: null,
        ownerId: 'owner', list: 'master', leaseId: lease.id,
      });
      assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    }
    await buildNavigationContext(adapter, context, (_tx, append) => append([
      { rowId: 'a', customerId: 'customer-a', vehicleId: 'vehicle-a', milestoneId: 'milestone-a' },
    ]));
    await releaseNavigationJournalLease(adapter, lease);
    await releaseNavigationJournalLease(adapter, otherLease);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
  } finally {
    await db.close();
  }
});

test('context reservations include expired contexts until bounded cleanup', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    await db.exec(`
      INSERT INTO "navigation_journal_leases" ("id", "fence", "incarnation", "authorityRevision", "registrationXid", "expiresAt")
      SELECT gen_random_uuid(), gen_random_uuid(), repeat('a',64), repeat('b',64), pg_current_xact_id(), statement_timestamp() + interval '1 minute'
      FROM generate_series(1, 127);
      INSERT INTO "navigation_contexts" ("id", "leaseId", "incarnation", "authorityRevision", "ownerId", "list", "anchorKey", "buildExpiresAt", "builtAt", "buildSnapshot")
      SELECT gen_random_uuid(), "id", "incarnation", "authorityRevision", 'owner-' || row_number() OVER (), 'master', decode(repeat('00', 32), 'hex'),
        statement_timestamp() - interval '1 minute', statement_timestamp(), pg_current_snapshot()
      FROM "navigation_journal_leases";
    `);
    const first = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const second = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    await beginNavigationContext(adapter, { lease: first, ownerId: 'new-owner-1', list: 'master' });
    await db.exec(`
      UPDATE "navigation_journal_leases" SET "expiresAt" = statement_timestamp() - interval '1 minute'
      WHERE "id" = (SELECT "leaseId" FROM "navigation_contexts" WHERE "ownerId" = 'owner-1')
    `);
    await assert.rejects(beginNavigationContext(adapter, { lease: second, ownerId: 'new-owner-2', list: 'master' }), NavigationContextCapacityError);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
    await beginNavigationContext(adapter, { lease: second, ownerId: 'new-owner-2', list: 'master' });
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_contexts"')).rows[0].count, 128);
  } finally {
    await db.close();
  }
});

test('cleanup fences abandoned builds without expiring completed builds', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const abandonedLease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const completedLease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const unprotectedLease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const abandoned = await beginNavigationContext(adapter, { lease: abandonedLease, ownerId: 'abandoned', list: 'master' });
    const completed = await beginNavigationContext(adapter, { lease: completedLease, ownerId: 'completed', list: 'master' });
    const unprotected = await beginNavigationContext(adapter, { lease: unprotectedLease, ownerId: 'unprotected', list: 'master' });
    await buildNavigationContext(adapter, completed, (_tx, append) => append([{ rowId: 'complete' }]));
    const faultAdapter = {
      $transaction(callback, options) {
        if (options.isolationLevel === 'ReadCommitted') throw new Error('injected protection failure');
        return adapter.$transaction(callback, options);
      },
    };
    await assert.rejects(buildNavigationContext(faultAdapter, unprotected, async () => {}), /injected protection failure/);
    await db.query(`
      UPDATE "navigation_contexts" SET "buildExpiresAt" = clock_timestamp() - interval '1 second'
      WHERE "id" IN ($1, $2, $3)
    `, [abandoned.id, completed.id, unprotected.id]);
    await db.exec('INSERT INTO "users" VALUES (1)');
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 10 }), 0);
    const leases = await db.query('SELECT "id"::text AS id FROM "navigation_journal_leases"');
    assert.deepEqual(new Set(leases.rows.map((row) => row.id)), new Set([completedLease.id, unprotectedLease.id]));
    assert.equal(await inspectNavigationJournal(adapter, completedLease), true);
    await assert.rejects(buildNavigationContext(adapter, abandoned, async () => {}), /expired, fenced/);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 1);
    await releaseNavigationJournalLease(adapter, unprotectedLease);
    await releaseNavigationJournalLease(adapter, completedLease);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
  } finally {
    await db.close();
  }
});

test('anchor lookup is isolated between contexts with the same row', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const firstLease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const secondLease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const first = await beginNavigationContext(adapter, { lease: firstLease, ownerId: 'owner-1', list: 'master' });
    const second = await beginNavigationContext(adapter, { lease: secondLease, ownerId: 'owner-2', list: 'master' });
    for (const context of [first, second]) {
      await buildNavigationContext(adapter, context, (_tx, append) => append([{ rowId: 'same-row' }]));
    }
    const contexts = await db.query(`
      SELECT "id"::text AS id, encode("anchorKey", 'hex') AS key
      FROM "navigation_contexts" ORDER BY "ownerId"
    `);
    const firstKey = Buffer.from(contexts.rows[0].key, 'hex');
    const secondKey = Buffer.from(contexts.rows[1].key, 'hex');
    assert.notEqual(contexts.rows[0].key, contexts.rows[1].key);
    const firstAnchor = deriveNavigationAnchor(firstKey, first.id, 0);
    const secondAnchor = deriveNavigationAnchor(secondKey, second.id, 0);
    assert.notEqual(firstAnchor, secondAnchor);
    const crossContext = await db.query(`
      SELECT "rowId" FROM "navigation_context_entries"
      WHERE "contextId" = $1 AND "anchorHash" = decode($2, 'hex')
    `, [second.id, hashNavigationAnchor(firstAnchor)]);
    assert.equal(crossContext.rows.length, 0);
    await releaseNavigationJournalLease(adapter, firstLease);
    await releaseNavigationJournalLease(adapter, secondLease);
    await cleanupNavigationJournal(adapter, { maxRows: 10 });
  } finally {
    await db.close();
  }
});

test('expired context entries are cleaned in bounded batches before lease deletion', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    const context = await beginNavigationContext(adapter, { lease, ownerId: 'owner', list: 'master' });
    await buildNavigationContext(adapter, context, async (_tx, append) => {
      await append([{ rowId: 'a' }, { rowId: 'b' }, { rowId: 'c' }]);
    });
    await releaseNavigationJournalLease(adapter, lease);
    await cleanupNavigationJournal(adapter, { maxRows: 2 });
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 1);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_journal_leases"')).rows[0].count, 1);
    await cleanupNavigationJournal(adapter, { maxRows: 2 });
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_journal_leases"')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});

test('context staging enforces row, byte, batch and admission limits', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    const leases = [];
    for (let i = 0; i < 5; i++) leases.push(await registerNavigationJournalLease(adapter, { ttlMs: 60000 }));
    const contexts = [];
    for (let i = 0; i < 3; i++) {
      contexts.push(await beginNavigationContext(adapter, { lease: leases[i], ownerId: 'owner', list: 'master' }));
    }
    await assert.rejects(beginNavigationContext(adapter, { lease: leases[3], ownerId: 'owner', list: 'master' }), NavigationContextCapacityError);
    contexts.push(await beginNavigationContext(adapter, { lease: leases[3], ownerId: 'other', list: 'master' }));
    await assert.rejects(beginNavigationContext(adapter, { lease: leases[4], ownerId: 'third', list: 'master' }), NavigationContextCapacityError);
    await assert.rejects(buildNavigationContext(adapter, contexts[0], (_tx, append) => append(Array.from({ length: 501 }, () => ({ rowId: 'x' })))), /staging batches/);
    await assert.rejects(buildNavigationContext(adapter, contexts[0], (_tx, append) => append([{ rowId: 'x'.repeat(1025) }])), /valid row/);

    await db.query('UPDATE "navigation_contexts" SET "logicalBytes" = 16777163 WHERE "id" = $1', [contexts[0].id]);
    await assert.rejects(buildNavigationContext(adapter, contexts[0], async (_tx, append) => {
      await append([{ rowId: 'x' }]);
      await assert.rejects(append([{ rowId: 'y' }]), /staging limit/);
    }), /staging limit/);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_context_entries"')).rows[0].count, 0);
    await assert.rejects(buildNavigationContext(adapter, contexts[0], async (_tx, append) => {
      await append([{ rowId: 'x' }]);
      throw new Error('exact byte limit accepted');
    }), /exact byte limit accepted/);
    await assert.rejects(buildNavigationContext(adapter, contexts[0], (_tx, append) => append([{ rowId: 'x' }])), /staged sequence is inconsistent/);
    await db.query('UPDATE "navigation_contexts" SET "rowCount" = 99999 WHERE "id" = $1', [contexts[1].id]);
    await assert.rejects(buildNavigationContext(adapter, contexts[1], async (_tx, append) => {
      await append([{ rowId: 'x' }]);
      await assert.rejects(append([{ rowId: 'y' }]), /staging limit/);
    }), /staging limit/);
    await assert.rejects(buildNavigationContext(adapter, contexts[1], async (_tx, append) => {
      await append([{ rowId: 'x' }]);
      throw new Error('exact row limit accepted');
    }), /exact row limit accepted/);
    await assert.rejects(buildNavigationContext(adapter, contexts[1], (_tx, append) => append([{ rowId: 'x' }])), /staged sequence is inconsistent/);
    await db.query('UPDATE "navigation_contexts" SET "buildExpiresAt" = statement_timestamp() - interval \'1 second\' WHERE id = $1', [contexts[2].id]);
    await assert.rejects(buildNavigationContext(adapter, contexts[2], async (_tx, append) => {
      await append([{ rowId: 'expired-build' }]);
    }), /fenced, expired/);
    for (const lease of leases) await releaseNavigationJournalLease(adapter, lease);
  } finally {
    await db.close();
  }
});

test('expired lease cleanup is bounded and keeps journal entries until every lease is removed', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    await db.exec(`
      INSERT INTO "users" VALUES (1);
      INSERT INTO "navigation_journal_leases" ("id", "fence", "incarnation", "authorityRevision", "registrationXid", "expiresAt")
      SELECT gen_random_uuid(), gen_random_uuid(), repeat('a',64), repeat('b',64), pg_current_xact_id(), statement_timestamp() - interval '1 minute'
      FROM generate_series(1, 5);
    `);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 2 }), 0);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_journal_leases"')).rows[0].count, 3);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 2 }), 0);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_journal_leases"')).rows[0].count, 1);
    assert.equal(await cleanupNavigationJournal(adapter, { maxRows: 2 }), 1);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM "navigation_journal_leases"')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});

test('active lease quota rejects overflow but ignores expired leases', { skip: !PGlite }, async () => {
  const { db, adapter } = await createDatabase();
  try {
    await db.exec(`
      INSERT INTO "navigation_journal_leases" ("id", "fence", "incarnation", "authorityRevision", "registrationXid", "expiresAt")
      SELECT gen_random_uuid(), gen_random_uuid(), repeat('a',64), repeat('b',64), pg_current_xact_id(), statement_timestamp() + interval '1 minute'
      FROM generate_series(1, 499);
    `);
    const lease = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    await assert.rejects(registerNavigationJournalLease(adapter, { ttlMs: 60000 }), NavigationJournalCapacityError);
    await db.query('UPDATE "navigation_journal_leases" SET "expiresAt" = statement_timestamp() - interval \'1 second\' WHERE id = $1', [lease.id]);
    const replacement = await registerNavigationJournalLease(adapter, { ttlMs: 60000 });
    await releaseNavigationJournalLease(adapter, replacement);
  } finally {
    await db.close();
  }
});
