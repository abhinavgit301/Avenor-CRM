import { buildDueShadowSnapshot } from './due-shadow-snapshot.mjs';
import { loadDueCohorts } from '../../src/controllers/recordsController.js';
import { startScript } from './perf-db.mjs';

const MAX_BATCH_SIZE = 100;
const MAX_USERS = 10000;

export function validateDueBackfillOptions({
  jobId,
  asOf = new Date(),
  batchSize = 25,
  maxUsers = 1000,
} = {}) {
  if (typeof jobId !== 'string' || !jobId.trim()) throw new Error('A backfill job ID is required.');
  if (jobId.length > 200) throw new Error('The backfill job ID must be at most 200 characters.');
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) throw new Error('A valid as-of date is required.');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
  }
  if (!Number.isInteger(maxUsers) || maxUsers < 1 || maxUsers > MAX_USERS) {
    throw new Error(`maxUsers must be an integer between 1 and ${MAX_USERS}.`);
  }
  return { jobId: jobId.trim(), asOf, batchSize, maxUsers };
}

export async function runDueShadowBackfill({
  db,
  jobId,
  asOf = new Date(),
  batchSize = 25,
  maxUsers = 1000,
  retryFailed = false,
  readUsers,
  checkpoint,
  build = buildDueShadowSnapshot,
  loadCohorts = loadDueCohorts,
}) {
  const options = validateDueBackfillOptions({ jobId, asOf, batchSize, maxUsers });
  if (typeof db?.user?.findMany !== 'function') throw new Error('A Prisma database is required.');
  if (typeof checkpoint !== 'function') throw new Error('A checkpoint writer is required.');
  if (typeof build !== 'function') throw new Error('A snapshot builder is required.');

  let cursor = '';
  let processed = 0;
  let complete = 0;
  let failed = 0;
  let skipped = 0;
  while (processed + skipped < options.maxUsers) {
    const page = readUsers
      ? await readUsers({ cursor, batchSize: options.batchSize })
      : await db.user.findMany({
        where: {
          status: 'active',
          role: { in: ['CRE', 'CCM'] },
          ccmId: { not: null },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: options.batchSize + 1,
        select: { id: true },
      });
    if (!Array.isArray(page)) throw new Error('The due backfill user reader returned an invalid result.');
    if (!page.length) break;

    const hasExtra = page.length > options.batchSize;
    const users = hasExtra ? page.slice(0, options.batchSize) : page;
    for (const user of users) {
      if (!user?.id || typeof user.id !== 'string') throw new Error('The due backfill user reader returned an invalid user.');
      if (processed + skipped >= options.maxUsers) break;
      cursor = user.id;
      const previous = await checkpoint({
        operation: 'read',
        jobId: options.jobId,
        userId: user.id,
      });
      if (previous?.status === 'complete') {
        skipped += 1;
        continue;
      }
      if (previous?.status === 'failed' && !retryFailed) {
        skipped += 1;
        continue;
      }
      processed += 1;
      await checkpoint({
        operation: 'write',
        jobId: options.jobId,
        userId: user.id,
        cursor: user.id,
        status: 'running',
      });
      try {
        const result = await build({
          db,
          userId: user.id,
          asOf: options.asOf,
          loadCohorts: loadCohorts,
        });
        await checkpoint({
          operation: 'write',
          jobId: options.jobId,
          userId: user.id,
          cursor: user.id,
          status: 'complete',
          snapshotId: result.id,
          oneYearCount: result.oneYearCount,
          sixMonthCount: result.sixMonthCount,
        });
        complete += 1;
      } catch (error) {
        failed += 1;
        await checkpoint({
          operation: 'write',
          jobId: options.jobId,
          userId: user.id,
          cursor: user.id,
          status: 'failed',
          errorCode: error?.name === 'Error' ? 'snapshot-build-failed' : String(error?.name || 'snapshot-build-failed'),
        });
      }
    }
    if (!hasExtra) break;
  }
  return { jobId: options.jobId, cursor, processed, complete, failed, skipped };
}

export function prismaDueBackfillCheckpoint(db) {
  return async ({ operation, jobId, userId, cursor = userId, status, snapshotId = null,
    oneYearCount = 0, sixMonthCount = 0, errorCode = null }) => {
    if (operation === 'read') {
      const rows = await db.$queryRaw`
        SELECT "status", "snapshotId", "oneYearCount", "sixMonthCount", "errorCode"
        FROM "due_shadow_backfill_checkpoints"
        WHERE "jobId" = ${jobId} AND "userId" = ${userId}
      `;
      return rows[0] || null;
    }
    await db.$executeRaw`
      INSERT INTO "due_shadow_backfill_checkpoints"
        ("jobId", "userId", "cursor", "status", "snapshotId", "oneYearCount", "sixMonthCount", "errorCode", "updatedAt")
      VALUES (${jobId}, ${userId}, ${cursor}, ${status}, ${snapshotId}, ${oneYearCount}, ${sixMonthCount}, ${errorCode}, CURRENT_TIMESTAMP)
      ON CONFLICT ("jobId", "userId") DO UPDATE SET
        "cursor" = EXCLUDED."cursor",
        "status" = EXCLUDED."status",
        "snapshotId" = EXCLUDED."snapshotId",
        "oneYearCount" = EXCLUDED."oneYearCount",
        "sixMonthCount" = EXCLUDED."sixMonthCount",
        "errorCode" = EXCLUDED."errorCode",
        "updatedAt" = CURRENT_TIMESTAMP
    `;
  };
}

if (process.argv[1]?.endsWith('due-shadow-backfill.mjs')) {
  const apply = process.argv.includes('--apply');
  const { args, prisma } = await startScript('due-shadow-backfill', { write: apply, requireTables: false });
  const jobId = args.values['job-id'];
  const batchSize = Number.parseInt(args.values['batch-size'], 10) || 25;
  const maxUsers = Number.parseInt(args.values['max-users'], 10) || 1000;
  const retryFailed = args.flags.has('retry-failed');
  if (!apply) throw new Error('Due shadow backfill is write-only. Pass --apply after reviewing the target.');
  const asOf = args.values['as-of'] ? new Date(args.values['as-of']) : new Date();
  try {
    const result = await runDueShadowBackfill({
      db: prisma,
      jobId,
      asOf,
      batchSize,
      maxUsers,
      retryFailed,
      checkpoint: prismaDueBackfillCheckpoint(prisma),
    });
    console.log(`Summary: ${JSON.stringify(result)}`);
    if (result.failed) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}
