import { requireDueShadowCurrentScope } from './due-shadow-scope.mjs';

// Experimental diagnostic only. This does not certify trigger coverage or journal retention.
export async function inspectDueShadowJournal(tx, { snapshotId, asOf }) {
  if (typeof snapshotId !== 'string' || !snapshotId.trim()) throw new Error('A snapshot ID is required.');
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) throw new Error('A valid comparison date is required.');
  const rows = await tx.$queryRaw`
    SELECT s."asOf",
      EXISTS (
        SELECT 1 FROM "due_shadow_change_journal" j
        WHERE NOT pg_visible_in_snapshot(j."transactionId", s."databaseSnapshot"::pg_snapshot)
      ) AS "changesObserved"
    FROM "due_shadow_snapshots" s
    WHERE s."id" = ${snapshotId}
  `;
  if (!rows.length) throw new Error('Due shadow snapshot not found.');
  const { asOf: capturedAsOf, changesObserved } = rows[0];
  if (!(capturedAsOf instanceof Date) || Number.isNaN(capturedAsOf.getTime())
    || typeof changesObserved !== 'boolean') {
    throw new Error('Invalid due shadow journal diagnostic result.');
  }
  return {
    changesObserved,
    exactEvaluationTime: capturedAsOf.getTime() === asOf.getTime(),
  };
}

export async function checkDueShadowJournal({ db, snapshotId, asOf }) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '55s'`;
    return inspectDueShadowJournal(tx, { snapshotId, asOf });
  }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 });
}

export async function checkScopedDueShadowJournal({ db, snapshotId, asOf }) {
  if (typeof snapshotId !== 'string' || !snapshotId.trim()) throw new Error('A snapshot ID is required.');
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) throw new Error('A valid comparison date is required.');
  const comparisonAsOf = new Date(asOf.getTime());
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '55s'`;
    await requireDueShadowCurrentScope(tx, snapshotId);
    return inspectDueShadowJournal(tx, { snapshotId, asOf: comparisonAsOf });
  }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 });
}
