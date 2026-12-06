import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { creDueWhere, getVisibilityWhere } from '../../src/controllers/recordsController.js';

const require = createRequire(import.meta.url);
const { Prisma } = require('@prisma/client');

const INSERT_BATCH_SIZE = 200;
const MAX_RECORDS = 10000;
const MAX_CANDIDATE_VINS = 10000;
const MAX_CANDIDATE_ROWS = 20000;
const MAX_DETAIL_ROWS_PER_CHUNK = 10000;
const MAX_VISITS_PER_VEHICLE = 2000;
const MAX_VISITS_PER_CHUNK = 20000;

// Offline comparison only: this snapshot is not maintained after the transaction commits.
export async function buildDueShadowSnapshot({
  db, userId, asOf = new Date(), loadCohorts, maxRecords = 5000, maxCandidateVins = MAX_CANDIDATE_VINS,
  maxCandidateRows = MAX_CANDIDATE_ROWS, maxDetailRowsPerChunk = MAX_DETAIL_ROWS_PER_CHUNK,
  maxVisitsPerVehicle = 200, maxVisitsPerChunk = MAX_VISITS_PER_CHUNK,
}) {
  if (typeof userId !== 'string' || !userId.trim()) throw new Error('A user ID is required.');
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) throw new Error('A valid as-of date is required.');
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_RECORDS) {
    throw new Error(`maxRecords must be an integer between 1 and ${MAX_RECORDS}.`);
  }
  if (!Number.isInteger(maxCandidateVins) || maxCandidateVins < 1 || maxCandidateVins > MAX_CANDIDATE_VINS) {
    throw new Error(`maxCandidateVins must be an integer between 1 and ${MAX_CANDIDATE_VINS}.`);
  }
  if (!Number.isInteger(maxCandidateRows) || maxCandidateRows < 1 || maxCandidateRows > MAX_CANDIDATE_ROWS) {
    throw new Error(`maxCandidateRows must be an integer between 1 and ${MAX_CANDIDATE_ROWS}.`);
  }
  if (!Number.isInteger(maxDetailRowsPerChunk) || maxDetailRowsPerChunk < 1 || maxDetailRowsPerChunk > MAX_DETAIL_ROWS_PER_CHUNK) {
    throw new Error(`maxDetailRowsPerChunk must be an integer between 1 and ${MAX_DETAIL_ROWS_PER_CHUNK}.`);
  }
  if (!Number.isInteger(maxVisitsPerVehicle) || maxVisitsPerVehicle < 1 || maxVisitsPerVehicle > MAX_VISITS_PER_VEHICLE) {
    throw new Error(`maxVisitsPerVehicle must be an integer between 1 and ${MAX_VISITS_PER_VEHICLE}.`);
  }
  if (!Number.isInteger(maxVisitsPerChunk) || maxVisitsPerChunk < 1 || maxVisitsPerChunk > MAX_VISITS_PER_CHUNK) {
    throw new Error(`maxVisitsPerChunk must be an integer between 1 and ${MAX_VISITS_PER_CHUNK}.`);
  }
  if (typeof loadCohorts !== 'function') throw new Error('A due cohort loader is required.');

  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '55s'`;
    const [{ databaseSnapshot }] = await tx.$queryRaw`SELECT pg_current_snapshot()::text AS "databaseSnapshot"`;
    const user = await tx.user.findFirst({
      where: { id: userId, status: 'active', role: { in: ['CRE', 'CCM'] } },
      select: { id: true, role: true, ccmId: true },
    });
    if (!user || !['CRE', 'CCM'].includes(user.role) || !user.ccmId?.trim()) {
      throw new Error('An active CRE or CCM with a CCM is required.');
    }
    const where = user.role === 'CCM'
      ? getVisibilityWhere(user)
      : creDueWhere(user.id, user.ccmId);
    const cohorts = await loadCohorts(where, asOf, user, {
      db: tx, maxCandidateVins, maxCandidateRows, maxDetailRowsPerChunk, maxVisitsPerVehicle,
      maxVisitsPerChunk, maxDueRecords: maxRecords,
    });
    if (!Array.isArray(cohorts?.oneYear) || !Array.isArray(cohorts?.sixMonth)) {
      throw new Error('The due cohort loader returned an invalid result.');
    }
    if (cohorts.oneYear.length + cohorts.sixMonth.length > maxRecords) {
      throw new Error('Due shadow snapshot exceeds maxRecords.');
    }
    const records = [
      ...cohorts.oneYear.map((record) => ({ record, window: '1y' })),
      ...cohorts.sixMonth.map((record) => ({ record, window: '6m' })),
    ];
    const seen = new Set();
    for (const { record } of records) {
      if (!record || typeof record.id !== 'string' || !record.id.trim() || seen.has(record.id)
        || !(record.lastServiceDate instanceof Date) || Number.isNaN(record.lastServiceDate.getTime())
        || !(record.dueDate instanceof Date) || Number.isNaN(record.dueDate.getTime())) {
        throw new Error('The due cohort contains an invalid or duplicate record.');
      }
      seen.add(record.id);
    }
    const id = randomUUID();
    await tx.$executeRaw`
      INSERT INTO "due_shadow_snapshots" ("id", "userId", "ccmId", "role", "asOf", "databaseSnapshot", "oneYearCount", "sixMonthCount")
      VALUES (${id}, ${user.id}, ${user.ccmId}, ${user.role}, ${asOf}, ${databaseSnapshot}, ${cohorts.oneYear.length}, ${cohorts.sixMonth.length})
    `;
    for (let offset = 0; offset < records.length; offset += INSERT_BATCH_SIZE) {
      const values = records.slice(offset, offset + INSERT_BATCH_SIZE).map(({ record, window }) =>
        Prisma.sql`(${id}, ${record.id}, ${window}, ${record.lastServiceDate}, ${record.dueDate})`);
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "due_shadow_snapshot_entries" ("snapshotId", "masterId", "window", "referenceDate", "dueDate")
        VALUES ${Prisma.join(values)}
      `);
    }
    return { id, oneYearCount: cohorts.oneYear.length, sixMonthCount: cohorts.sixMonth.length };
  }, { isolationLevel: 'RepeatableRead', timeout: 120000, maxWait: 2000 });
}
