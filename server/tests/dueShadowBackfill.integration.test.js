import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

const databaseUrl = process.env.DUE_BACKFILL_INTEGRATION_DATABASE_URL;

test('due backfill checkpoints persist and resume completed users', {
  skip: !databaseUrl,
  timeout: 30000,
}, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/(?:due_backfill_test|snapshot_test_[a-z0-9_]+)$/);
  assert.equal(url.searchParams.get('schema'), 'public');
  assert.equal(url.searchParams.size, 1);

  process.env.DATABASE_URL = databaseUrl;
  const { prisma } = await import('../src/config/prisma.js');
  const { runDueShadowBackfill, prismaDueBackfillCheckpoint } =
    await import('../scripts/performance/due-shadow-backfill.mjs');
  const id = randomUUID();
  const ccmId = `${id}-ccm`;
  const firstId = `${id}-a`;
  const secondId = `${id}-b`;
  const jobId = `${id}-job`;
  const checkpoint = prismaDueBackfillCheckpoint(prisma);

  try {
    await prisma.user.createMany({
      data: [
        { id: firstId, ccmId, name: 'First', role: 'CRE', password: 'test' },
        { id: secondId, ccmId, name: 'Second', role: 'CRE', password: 'test' },
      ],
    });

    const firstRun = await runDueShadowBackfill({
      db: prisma,
      jobId,
      asOf: new Date('2026-11-15T00:00:00Z'),
      batchSize: 1,
      maxUsers: 2,
      checkpoint,
      build: async ({ userId }) => {
        if (userId === secondId) throw new Error('forced snapshot failure');
        return { id: `${id}-snapshot`, oneYearCount: 1, sixMonthCount: 2 };
      },
    });
    assert.equal(firstRun.complete, 1);
    assert.equal(firstRun.failed, 1);

    let rebuilt = 0;
    const secondRun = await runDueShadowBackfill({
      db: prisma,
      jobId,
      asOf: new Date('2026-11-15T00:00:00Z'),
      batchSize: 1,
      maxUsers: 2,
      retryFailed: true,
      checkpoint,
      build: async ({ userId }) => {
        rebuilt += 1;
        return { id: `${id}-${userId}`, oneYearCount: 0, sixMonthCount: 0 };
      },
    });
    assert.equal(secondRun.skipped, 1);
    assert.equal(rebuilt, 1);

    const rows = await prisma.$queryRaw`
      SELECT "userId", "status", "snapshotId", "oneYearCount", "sixMonthCount", "errorCode"
      FROM "due_shadow_backfill_checkpoints"
      WHERE "jobId" = ${jobId}
      ORDER BY "userId"
    `;
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.userId === firstId)?.status, 'complete');
    assert.equal(rows.find((row) => row.userId === secondId)?.status, 'complete');
  } finally {
    await prisma.$executeRaw`DELETE FROM "due_shadow_backfill_checkpoints" WHERE "jobId" = ${jobId}`;
    await prisma.user.deleteMany({ where: { id: { in: [firstId, secondId] } } });
    await prisma.$disconnect();
  }
});
