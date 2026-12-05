import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimOperationRecord,
  completeOperationRecord,
} from '../experimental/navigation-executor/operationRecords.js';

let PGlite = null;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('@electric-sql/pglite')) throw error;
}

const binding = {
  generation: 'a'.repeat(64),
  principal: 'user-1',
  sessionId: Buffer.alloc(32, 1).toString('base64url'),
  operation: 'updateCustomer',
  operationVersion: 1,
  fingerprint: 'c'.repeat(64),
};
const ticket = { operationId: 'd'.repeat(64), expiresAt: 2000000000 };

test('experimental operation records commit or roll back with their effect', { skip: !PGlite }, async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TEMP TABLE navigation_operation_records (
        generation text NOT NULL, operation_id text NOT NULL, principal text NOT NULL,
        session_id text NOT NULL, operation text NOT NULL, operation_version integer NOT NULL,
        fingerprint text NOT NULL, expires_at bigint NOT NULL, result bytea, claim_xid xid8 NOT NULL,
        PRIMARY KEY (generation, operation_id)
      );
      CREATE TEMP TABLE test_effects (id text PRIMARY KEY);
    `);

    await db.transaction(async (tx) => {
      assert.deepEqual(await claimOperationRecord(tx, binding, ticket), { state: 'claimed' });
      await tx.query('INSERT INTO test_effects VALUES ($1)', ['first']);
      await completeOperationRecord(tx, binding, ticket, Buffer.from('result'));
    });
    await db.transaction(async (tx) => {
      const replay = await claimOperationRecord(tx, binding, ticket);
      assert.equal(replay.state, 'replayed');
      assert.deepEqual(replay.result, Buffer.from('result'));
    });
    await assert.rejects(
      db.transaction((tx) => completeOperationRecord(tx, binding, ticket, Buffer.from('replacement'))),
      /cannot be completed/,
    );
    assert.equal((await db.query('SELECT * FROM test_effects')).rows.length, 1);

    for (const changed of [
      { ...binding, fingerprint: 'e'.repeat(64) },
      { ...binding, principal: 'user-2' },
      { ...binding, sessionId: Buffer.alloc(32, 2).toString('base64url') },
      { ...binding, operation: 'anotherOperation' },
      { ...binding, operationVersion: 2 },
    ]) {
      await assert.rejects(db.transaction((tx) => claimOperationRecord(tx, changed, ticket)), /binding mismatch/);
    }
    await assert.rejects(
      db.transaction((tx) => claimOperationRecord(tx, binding, { ...ticket, expiresAt: ticket.expiresAt + 1 })),
      /binding mismatch/,
    );

    const rolledBack = { ...ticket, operationId: 'e'.repeat(64) };
    await assert.rejects(db.transaction(async (tx) => {
      await claimOperationRecord(tx, binding, rolledBack);
      await tx.query('INSERT INTO test_effects VALUES ($1)', ['rolled-back']);
      await completeOperationRecord(tx, binding, rolledBack, Buffer.from('not committed'));
      throw new Error('forced rollback');
    }), /forced rollback/);
    assert.equal((await db.query("SELECT * FROM test_effects WHERE id = 'rolled-back'")).rows.length, 0);
    await db.transaction(async (tx) => {
      assert.deepEqual(await claimOperationRecord(tx, binding, rolledBack), { state: 'claimed' });
      await completeOperationRecord(tx, binding, rolledBack, Buffer.from('retry'));
    });

    const incomplete = { ...ticket, operationId: 'f'.repeat(64) };
    await db.transaction((tx) => claimOperationRecord(tx, binding, incomplete));
    await assert.rejects(db.transaction((tx) => claimOperationRecord(tx, binding, incomplete)), /outcome is unknown/);
    await assert.rejects(
      db.transaction((tx) => completeOperationRecord(tx, binding, incomplete, Buffer.from('separate transaction'))),
      /cannot be completed/,
    );

    const autocommit = { ...ticket, operationId: '2'.repeat(64) };
    await assert.rejects(claimOperationRecord(db, binding, autocommit), /outcome is unknown/);
    assert.equal((await db.query('SELECT * FROM navigation_operation_records WHERE operation_id = $1',
      [autocommit.operationId])).rows.length, 0);
    await assert.rejects(claimOperationRecord(db, binding, ticket), /outcome is unknown/);
    await assert.rejects(completeOperationRecord(db, binding, incomplete, Buffer.from('not committed')),
      /cannot be completed/);
    assert.equal((await db.query('SELECT result FROM navigation_operation_records WHERE operation_id = $1',
      [incomplete.operationId])).rows[0].result, null);

    const oversized = { ...ticket, operationId: '1'.repeat(64) };
    await assert.rejects(db.transaction(async (tx) => {
      await claimOperationRecord(tx, binding, oversized);
      await completeOperationRecord(tx, binding, oversized, Buffer.alloc(65537));
    }), /Invalid operation result/);
    await db.transaction(async (tx) => {
      assert.deepEqual(await claimOperationRecord(tx, binding, oversized), { state: 'claimed' });
      await completeOperationRecord(tx, binding, oversized, Buffer.alloc(65536));
    });
    await db.transaction(async (tx) => {
      assert.equal((await claimOperationRecord(tx, binding, oversized)).result.length, 65536);
    });
  } finally {
    await db.close();
  }
});

test('operation records reject invalid input and propagate database errors', async () => {
  const failure = new Error('database unavailable');
  const transaction = { query: async () => { throw failure; } };
  await assert.rejects(claimOperationRecord(transaction, binding, ticket), failure);
  await assert.rejects(completeOperationRecord(transaction, binding, ticket, Buffer.from('result')), failure);
  await assert.rejects(claimOperationRecord(transaction, binding, { ...ticket, operationId: 'invalid' }), /Invalid operation record binding/);
  await assert.rejects(completeOperationRecord(transaction, binding, ticket, 'result'), /Invalid operation result/);
});
