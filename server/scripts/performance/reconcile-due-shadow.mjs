import { classifyDueCohorts, creDueWhere, loadCallListRecords } from '../../src/controllers/recordsController.js';
import { requireDueShadowCurrentScope } from './due-shadow-scope.mjs';

function validDate(value) {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

const budgetDefaults = Object.freeze({
  maxSourceRows: 20000,
  maxVisitsPerVehicle: 200,
  maxVisitsPerLoad: 20000,
  maxEntries: 10000,
});
const budgetCeilings = Object.freeze({
  maxSourceRows: 20000,
  maxVisitsPerVehicle: 2000,
  maxVisitsPerLoad: 20000,
  maxEntries: 10000,
});

function validateBudget(budget = {}) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
    throw new Error('Reconciliation budget must be an object.');
  }
  const result = { ...budgetDefaults };
  for (const [name, value] of Object.entries(budget)) {
    if (!Object.hasOwn(budgetDefaults, name)) throw new Error(`Unknown reconciliation budget: ${name}.`);
    if (!Number.isInteger(value) || value < 1 || value > budgetCeilings[name]) {
      throw new Error(`${name} must be an integer between 1 and ${budgetCeilings[name]}.`);
    }
    result[name] = value;
  }
  return result;
}

function entryMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.masterId !== 'string' || !entry.masterId.trim()
      || map.has(entry.masterId) || !['1y', '6m'].includes(entry.window)
      || !validDate(entry.referenceDate) || !validDate(entry.dueDate)) {
      throw new Error('Invalid or duplicate shadow comparison entry.');
    }
    map.set(entry.masterId, entry);
  }
  return map;
}

export function compareShadowEntries(expectedEntries, storedEntries, header) {
  const expected = entryMap(expectedEntries);
  const stored = entryMap(storedEntries);
  let missing = 0;
  let unexpected = 0;
  let changedWindow = 0;
  let changedReferenceDate = 0;
  let changedDueDate = 0;
  for (const [id, entry] of expected) {
    const actual = stored.get(id);
    if (!actual) {
      missing += 1;
      continue;
    }
    if (actual.window !== entry.window) changedWindow += 1;
    if (actual.referenceDate.getTime() !== entry.referenceDate.getTime()) changedReferenceDate += 1;
    if (actual.dueDate.getTime() !== entry.dueDate.getTime()) changedDueDate += 1;
  }
  for (const id of stored.keys()) if (!expected.has(id)) unexpected += 1;
  const oneYear = storedEntries.filter((entry) => entry.window === '1y').length;
  const sixMonth = storedEntries.length - oneYear;
  const headerCountsMatch = header.oneYearCount === oneYear && header.sixMonthCount === sixMonth;
  return {
    expected: expected.size,
    stored: stored.size,
    missing,
    unexpected,
    changedWindow,
    changedReferenceDate,
    changedDueDate,
    headerCountsMatch,
    matches: missing === 0 && unexpected === 0 && changedWindow === 0
      && changedReferenceDate === 0 && changedDueDate === 0 && headerCountsMatch,
  };
}

// For offline comparisons only. Caller controls the transaction and its read isolation.
export async function reconcileDueShadowInTransaction(tx, { snapshotId, asOf, budget }) {
  if (typeof snapshotId !== 'string' || !snapshotId.trim()) throw new Error('A snapshot ID is required.');
  if (!validDate(asOf)) throw new Error('A valid comparison date is required.');
  const limits = validateBudget(budget);
  const { snapshot, user } = await requireDueShadowCurrentScope(tx, snapshotId);
  const stored = await tx.$queryRaw`
    SELECT "masterId", "window", "referenceDate", "dueDate"
    FROM "due_shadow_snapshot_entries" WHERE "snapshotId" = ${snapshotId}
    LIMIT ${limits.maxEntries + 1}
  `;
  if (stored.length > limits.maxEntries) throw new Error('Reconciliation exceeds maxEntries for stored entries.');
  const where = user.role === 'CCM' ? { ccmId: user.ccmId } : creDueWhere(user.id, user.ccmId);
  const records = await loadCallListRecords(where, asOf, user, {
    db: tx,
    maxSourceRows: limits.maxSourceRows,
    maxVisitsPerVehicle: limits.maxVisitsPerVehicle,
    maxVisitsPerLoad: limits.maxVisitsPerLoad,
  });
  const cohorts = classifyDueCohorts(records, asOf);
  if (cohorts.oneYear.length + cohorts.sixMonth.length > limits.maxEntries) {
    throw new Error('Reconciliation exceeds maxEntries for expected entries.');
  }
  const expected = [
    ...cohorts.oneYear.map((record) => ({
      masterId: record.id, window: '1y', referenceDate: record.lastServiceDate, dueDate: record.dueDate,
    })),
    ...cohorts.sixMonth.map((record) => ({
      masterId: record.id, window: '6m', referenceDate: record.lastServiceDate, dueDate: record.dueDate,
    })),
  ];
  return {
    snapshotAsOf: snapshot.asOf,
    comparisonAsOf: asOf,
    ...compareShadowEntries(expected, stored, snapshot),
  };
}

export async function reconcileDueShadowSnapshot({ db, snapshotId, asOf = new Date(), budget }) {
  const limits = validateBudget(budget);
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '55s'`;
    return reconcileDueShadowInTransaction(tx, { snapshotId, asOf, budget: limits });
  }, { isolationLevel: 'RepeatableRead', timeout: 120000, maxWait: 2000 });
}

// Each snapshot is checked in its own transaction; the batch is not one database snapshot.
export async function reconcileDueShadowBatch({ db, snapshotIds, asOf = new Date(), budget }) {
  if (!Array.isArray(snapshotIds) || snapshotIds.length < 1 || snapshotIds.length > 20
    || snapshotIds.some((id) => typeof id !== 'string' || !id.trim())
    || new Set(snapshotIds).size !== snapshotIds.length) {
    throw new Error('Provide between 1 and 20 distinct snapshot IDs.');
  }
  if (!validDate(asOf)) throw new Error('A valid comparison date is required.');

  const limits = validateBudget(budget);
  const ids = [...snapshotIds];
  const comparisonAsOf = new Date(asOf.getTime());
  const results = [];
  for (const snapshotId of ids) {
    const comparison = await reconcileDueShadowSnapshot({ db, snapshotId, asOf: comparisonAsOf, budget: limits });
    results.push({ snapshotId, ...comparison });
  }
  return {
    comparisonAsOf,
    checked: results.length,
    matches: results.every((result) => result.matches),
    results,
  };
}
