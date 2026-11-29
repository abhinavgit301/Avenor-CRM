import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runDueShadowBackfill,
  validateDueBackfillOptions,
} from '../scripts/performance/due-shadow-backfill.mjs';

const asOf = new Date('2026-11-15T00:00:00Z');

test('due backfill validates bounded options and records complete/failed checkpoints', async () => {
  assert.throws(() => validateDueBackfillOptions({}), /job ID/);
  assert.throws(() => validateDueBackfillOptions({ jobId: 'job', batchSize: 101 }), /batchSize/);
  assert.throws(() => validateDueBackfillOptions({ jobId: 'job', maxUsers: 10001 }), /maxUsers/);
  assert.throws(() => validateDueBackfillOptions({ jobId: 'job', asOf: new Date('invalid') }), /as-of/);

  const db = { user: { findMany: async () => [] } };
  const checkpoints = new Map();
  const checkpoint = async (entry) => {
    if (entry.operation === 'read') return checkpoints.get(entry.userId) || null;
    checkpoints.set(entry.userId, entry);
  };
  let calls = 0;
  const result = await runDueShadowBackfill({
    db,
    jobId: 'job',
    asOf,
    batchSize: 2,
    maxUsers: 3,
    readUsers: async ({ cursor }) => {
      if (cursor === '') return [{ id: 'a' }, { id: 'b' }, { id: 'extra' }];
      if (cursor === 'b') return [{ id: 'c' }];
      return [];
    },
    checkpoint,
    build: async ({ userId }) => {
      calls += 1;
      if (userId === 'b') throw new Error('build failed');
      return { id: `snapshot-${userId}`, oneYearCount: 1, sixMonthCount: 2 };
    },
  });

  assert.deepEqual(result, { jobId: 'job', cursor: 'c', processed: 3, complete: 2, failed: 1, skipped: 0 });
  assert.equal(calls, 3);
  assert.equal(checkpoints.get('a').status, 'complete');
  assert.equal(checkpoints.get('b').status, 'failed');
  assert.equal(checkpoints.get('c').status, 'complete');
});

test('due backfill resumes complete users and limits the page batch', async () => {
  const db = { user: { findMany: async () => [] } };
  const complete = new Set(['a']);
  let cursors = [];
  const result = await runDueShadowBackfill({
    db,
    jobId: 'resume-job',
    asOf,
    batchSize: 2,
    maxUsers: 2,
    readUsers: async ({ cursor, batchSize }) => {
      cursors.push({ cursor, batchSize });
      if (cursor === '') return [{ id: 'a' }, { id: 'b' }, { id: 'extra' }];
      return [];
    },
    checkpoint: async (entry) => {
      if (entry.operation === 'read') return complete.has(entry.userId) ? { status: 'complete' } : null;
    },
    build: async ({ userId }) => ({ id: `snapshot-${userId}`, oneYearCount: 0, sixMonthCount: 0 }),
  });
  assert.deepEqual(result, { jobId: 'resume-job', cursor: 'b', processed: 1, complete: 1, failed: 0, skipped: 1 });
  assert.deepEqual(cursors, [{ cursor: '', batchSize: 2 }]);
});

test('due backfill skips failed users unless explicit retry is enabled', async () => {
  const db = { user: { findMany: async () => [] } };
  let rebuilt = 0;
  const checkpoint = async (entry) => {
    if (entry.operation === 'read') return { status: 'failed' };
  };
  const args = {
    db,
    jobId: 'retry-job',
    asOf,
    batchSize: 1,
    maxUsers: 1,
    readUsers: async () => [{ id: 'a' }],
    checkpoint,
    build: async () => { rebuilt += 1; return { id: 'snapshot-a', oneYearCount: 1, sixMonthCount: 0 }; },
  };
  const skipped = await runDueShadowBackfill(args);
  assert.equal(skipped.skipped, 1);
  assert.equal(skipped.processed, 0);
  assert.equal(rebuilt, 0);

  const retried = await runDueShadowBackfill({ ...args, retryFailed: true });
  assert.equal(retried.complete, 1);
  assert.equal(retried.skipped, 0);
  assert.equal(rebuilt, 1);
});

test('due backfill rejects invalid database, checkpoint and builder dependencies', async () => {
  await assert.rejects(runDueShadowBackfill({
    db: {}, jobId: 'job',
  }), /Prisma database/);
  await assert.rejects(runDueShadowBackfill({
    db: { user: { findMany: async () => [] } }, jobId: 'job',
  }), /checkpoint writer/);
  await assert.rejects(runDueShadowBackfill({
    db: { user: { findMany: async () => [] } }, jobId: 'job',
    checkpoint: async () => null, build: null,
  }), /snapshot builder/);
});
