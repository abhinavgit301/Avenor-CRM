import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/config/prisma.js';
import { getCallList, getVisibilityWhere, loadCallListPageTwoPhase } from '../src/controllers/recordsController.js';
import { invalidateCallListCache } from '../src/utils/callListCache.js';
import { buildMasterCallListPageSql, isMasterCallListSqlEnabled, resetPostgresTimeZoneCache, runMasterCallListPagePrisma } from '../src/utils/masterCallListSql.js';
import { canonicalWorkshopTimezone } from '../src/utils/workshopTime.js';

// DB-free tests of the MASTER_CALL_LIST_SQL_ENABLED path. The SQL itself is validated against the legacy
// implementation by the benchmark parity/fixture harnesses (scripts/benchmark); here the statement text, the
// feature flag, the two-phase loading, the queue, visibility and cache behaviour are checked with stubbed Prisma.

const FLAG = 'MASTER_CALL_LIST_SQL_ENABLED';
let sequence = 0;

test('CRE navigation rejects oversized and incomplete SQL snapshots', async () => {
  const user = { id: 'cre', role: 'CRE', ccmId: 'team' };
  const pagination = { limit: 100001, offset: 0 };
  const db = { masterCallList: { findMany: async () => [] } };
  const common = { user, pagination, db, navigationOnly: true };
  const oversized = await loadCallListPageTwoPhase({
    ...common, runPage: async () => ({ total: 100001, ids: [], queueIds: [] }),
  });
  assert.equal(oversized.hasMore, true);
  assert.deepEqual(oversized.records, []);
  await assert.rejects(loadCallListPageTwoPhase({
    ...common, runPage: async () => ({ total: 1, ids: ['missing'], queueIds: [] }),
  }), { code: 'MASTER_CALL_LIST_PAGE_INCOMPLETE' });
  await assert.rejects(loadCallListPageTwoPhase({
    ...common, runPage: async () => ({ total: 1, ids: ['allocation:x'], queueIds: ['allocation:x'] }),
  }), /Unexpected allocation queue/);
});

test('CRE navigation loads large ordered snapshots in bounded batches', async () => {
  const ids = Array.from({ length: 5001 }, (_, index) => `row-${index}`);
  const batches = [];
  const db = { masterCallList: { findMany: async ({ where }) => {
    const batch = where.AND[1].id.in;
    batches.push(batch.length);
    return batch.map((id) => ({
      id, vin: `VIN-${id}`, ccmId: 'team',
      vehicle: { id: `vehicle-${id}`, customerId: `customer-${id}`, physicalVehicle: { deactivatedAt: null } },
    }));
  } } };
  const page = await loadCallListPageTwoPhase({
    user: { id: 'cre', role: 'CRE', ccmId: 'team' },
    pagination: { limit: 100001, offset: 0 }, db, navigationOnly: true,
    runPage: async () => ({ total: ids.length, ids, queueIds: [] }),
  });
  assert.deepEqual(batches, [5000, 1]);
  assert.deepEqual(page.records.map(({ id }) => id), ids);
  assert.equal(page.records.at(-1).customerId, 'customer-row-5000');
});

function row(id, vin, overrides = {}) {
  return {
    id,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ccmId: 'ccm-a',
    ownerUserId: null,
    customerName: `Customer ${id}`,
    mobileNumber: '',
    vin,
    status: 'pending',
    registrationNumber: null,
    vehicleId: null,
    vehicle: null,
    ...overrides,
  };
}

function matchesTestScope(row, where) {
  if (where.ccmId && row.ccmId !== where.ccmId) return false;
  if (where.ownerUserId && row.ownerUserId !== where.ownerUserId) return false;
  if (where.vehicleId === null && row.vehicleId !== null) return false;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  if (where.OR && !where.OR.some((condition) => matchesTestScope(row, condition))) return false;
  if (where.AND && !where.AND.every((condition) => matchesTestScope(row, condition))) return false;
  if (where.vehicle?.is?.ccmId && row.vehicle?.ccmId !== where.vehicle.is.ccmId) return false;
  return true;
}

async function withFlag(value, fn) {
  const previous = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG]; else process.env[FLAG] = value;
  try { return await fn(); } finally {
    if (previous === undefined) delete process.env[FLAG]; else process.env[FLAG] = previous;
  }
}

// `page` = what the SQL statement would return: { total, forbidden, ids, queueIds }.
async function request({ user, query = {}, page, rows = [], allocations = [], teams = [] }) {
  const original = {
    raw: prisma.$queryRawUnsafe,
    master: prisma.masterCallList.findMany,
    physical: prisma.physicalVehicle.findMany,
    user: prisma.user.findMany,
    allocation: prisma.allocation.findMany,
    callLog: prisma.callLog.findMany,
  };
  const calls = { sql: [], master: [], allocation: [] };
  prisma.$queryRawUnsafe = async (text, ...values) => {
    if (text.includes('pg_timezone_names')) return values[0].slice(0, 1).map((name) => ({ name }));
    calls.sql.push({ text, values });
    const result = typeof page === 'function' ? page() : page;
    const body = result.ids.length
      ? result.ids.map((id) => ({ total: result.total, forbidden: result.forbidden === true, id, is_queue: (result.queueIds || []).includes(id) }))
      : [{ total: result.total, forbidden: result.forbidden === true, id: null, is_queue: null }];
    return body;
  };
  prisma.masterCallList.findMany = async (args) => {
    calls.master.push(args);
    const hasSelectedIdFilter = args.where?.AND?.some((condition) => Array.isArray(condition.id?.in));
    if (args.select?.vin && !args.select?.vehicle && hasSelectedIdFilter) {
      return rows.filter((r) => matchesTestScope(r, args.where))
        .map(({ vin }) => ({ vin }));
    }
    return rows.filter((r) => matchesTestScope(r, args.where)).slice(0, args.take);
  };
  prisma.user.findMany = async (args) => (args?.where?.role === 'CCM' ? teams : []);
  prisma.physicalVehicle.findMany = async () => [];
  prisma.callLog.findMany = async () => [];
  prisma.allocation.findMany = async (args) => {
    calls.allocation.push(args);
    if (!args.where.OR) return allocations;
    return allocations.filter((allocation) => allocation.ccmId === args.where.ccmId
      && args.where.OR.some((condition) => condition.id?.in.includes(allocation.id)
        || condition.vehicle?.is?.vin?.in.includes(allocation.vehicle?.vin)));
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  try {
    await getCallList({ user: { id: `sql-user-${++sequence}`, ...user }, query }, res);
    return { status: res.statusCode, body: res.body, calls };
  } finally {
    prisma.$queryRawUnsafe = original.raw;
    prisma.masterCallList.findMany = original.master;
    prisma.physicalVehicle.findMany = original.physical;
    prisma.user.findMany = original.user;
    prisma.allocation.findMany = original.allocation;
    prisma.callLog.findMany = original.callLog;
  }
}

const ids = (response) => response.body.records.map((record) => record.id);
const buildFor = (user, extra = {}) => buildMasterCallListPageSql({
  user,
  filters: {},
  pagination: { limit: 50, offset: 0 },
  options: { timeZone: 'Asia/Kolkata', idCollation: 'icu' },
  ...extra,
});

test('SQL page selection defaults on; explicit false/0 or unrecognised values keep it off', () => {
  for (const value of [undefined, '', ' ']) {
    assert.equal(isMasterCallListSqlEnabled({ [FLAG]: value }), true, String(value));
  }
  for (const value of ['false', '0', 'no', 'yes', 'on', 'enable', 'truee', 'null', 'undefined']) {
    assert.equal(isMasterCallListSqlEnabled({ [FLAG]: value }), false, String(value));
  }
  assert.equal(isMasterCallListSqlEnabled({}), true);
  for (const value of ['true', 'TRUE', ' True ', '1']) {
    assert.equal(isMasterCallListSqlEnabled({ [FLAG]: value }), true, value);
  }
});

test('explicit flag OFF or invalid value runs the original path and never issues SQL', async () => {
  for (const value of ['false', 'garbage']) {
    const response = await withFlag(value, () => request({
      user: { role: 'ADMIN' },
      rows: [row('m-1', 'VIN-1')],
      page: { total: 99, ids: ['m-ignored'] },
    }));
    assert.equal(response.calls.sql.length, 0, String(value));
    assert.deepEqual(ids(response), ['m-1'], String(value));
    assert.equal(response.body.total, 1, String(value));
  }
});

test('default and enabled flag select the page through SQL and load only those ids with the existing record builder', async () => {
  const defaultResponse = await withFlag(undefined, () => request({
    user: { role: 'ADMIN' },
    rows: [row('m-default', 'VIN-default')],
    page: { total: 1, ids: ['m-default'] },
  }));
  assert.equal(defaultResponse.calls.sql.length, 1);
  assert.deepEqual(ids(defaultResponse), ['m-default']);

  const rows = [row('m-1', 'VIN-1'), row('m-2', 'VIN-2'), row('m-3', 'VIN-3')];
  const response = await withFlag('true', () => request({
    user: { role: 'ADMIN' },
    query: { limit: '2', offset: '1' },
    rows,
    page: { total: 3, ids: ['m-3', 'm-1'] },
  }));

  assert.equal(response.calls.sql.length, 1);
  assert.deepEqual(ids(response), ['m-3', 'm-1']);
  assert.deepEqual(Object.keys(response.body).sort(), ['hasMore', 'limit', 'offset', 'records', 'statusCounts', 'total']);
  assert.equal(response.body.total, 3);
  assert.equal(response.body.limit, 2);
  assert.equal(response.body.offset, 1);
  assert.equal(response.body.hasMore, false);
  // Phase 2 only reads the selected ids, not every visible row.
  assert.ok(response.calls.master.length >= 1);
  for (const call of response.calls.master) assert.deepEqual(call.where.AND[1], { id: { in: ['m-3', 'm-1'] } });
  const first = response.body.records[0];
  for (const key of ['id', 'name', 'vin', 'status', 'workshopVisits', 'assigneeName', 'dueCategory']) assert.ok(key in first, key);
});

test('flag ON uses the lifecycle-aware record builder for due and overdue filters', async () => {
  for (const dueCategory of ['1y', '6m', 'allDue', 'pastDue']) {
    const response = await withFlag('true', () => request({
      user: { role: 'ADMIN' },
      query: { dueCategory },
      rows: [row(`m-${dueCategory}`, 'VIN-1')],
      page: { total: 1, ids: [`m-${dueCategory}`] },
    }));

    assert.equal(response.calls.sql.length, 0, dueCategory);
    assert.ok(response.calls.master.length > 0, dueCategory);
    assert.deepEqual(ids(response), [], dueCategory);
  }
});

test('flag ON: pagination arithmetic and empty pages', async () => {
  const rows = [row('m-1', 'VIN-1')];
  const more = await withFlag('true', () => request({ user: { role: 'ADMIN' }, rows, query: { limit: '1' }, page: { total: 5, ids: ['m-1'] } }));
  assert.equal(more.body.hasMore, true);
  assert.equal(more.body.total, 5);
  assert.ok(more.calls.sql[0].values.includes('1'), 'limit bound');

  const empty = await withFlag('true', () => request({ user: { role: 'ADMIN' }, rows, query: { offset: '40' }, page: { total: 5, ids: [] } }));
  assert.deepEqual(ids(empty), []);
  assert.equal(empty.body.total, 5);
  assert.equal(empty.body.hasMore, false);
  assert.equal(empty.calls.master.length, 0, 'no detail load for an empty page');
});

test('flag ON: CCM queue entries come from allocations, keep SQL order and never leak other CCMs', async () => {
  const rows = [row('m-1', 'VIN-1')];
  const allocations = [
    { id: 'al-q', ccmId: 'ccm-a', serviceType: 'Free', vehicle: { id: 'v-q', vin: 'VIN-Q', model: 'M', registrationNumber: 'REG', customer: null } },
    { id: 'al-1', ccmId: 'ccm-a', serviceType: 'Paid', vehicle: { id: 'v-1', vin: 'VIN-1', model: 'M', registrationNumber: null, customer: null } },
    { id: 'al-nov', ccmId: 'ccm-a', serviceType: 'Paid', vehicle: null },
    { id: 'al-empty', ccmId: 'ccm-a', serviceType: 'Paid', vehicle: { id: 'v-e', vin: '', model: 'M', registrationNumber: null, customer: null } },
  ];
  const response = await withFlag('true', () => request({
    user: { role: 'CCM', ccmId: 'ccm-a' },
    rows,
    allocations,
    page: { total: 2, ids: ['m-1', 'allocation:al-q'], queueIds: ['allocation:al-q'] },
  }));

  assert.deepEqual(ids(response), ['m-1', 'allocation:al-q']);
  assert.equal(response.body.records[0].allocationQueue, true);
  assert.equal(response.body.records[1].allocationOnly, true);
  assert.equal(response.calls.allocation.length, 1);
  assert.deepEqual(response.calls.allocation[0].where, {
    ccmId: 'ccm-a', status: 'assigned', creId: null,
    vehicle: { is: { physicalVehicle: { is: { deactivatedAt: null } } } },
    OR: [{ vehicle: { is: { vin: { in: ['VIN-1'] } } } }, { id: { in: ['al-q'] } }],
  });
  // The statement itself is bound to the requesting CCM.
  assert.ok(response.calls.sql[0].values.includes('ccm-a'));
  assert.ok(!response.calls.sql[0].values.includes('ccm-b'));
});

test('flag ON: CCM queue-only and empty pages do not load unrelated allocations', async () => {
  const allocations = [
    { id: 'selected', ccmId: 'ccm-a', serviceType: 'Free', vehicle: { id: 'v-selected', vin: 'VIN-S', customer: null } },
    { id: 'other', ccmId: 'ccm-a', serviceType: 'Free', vehicle: { id: 'v-other', vin: 'VIN-O', customer: null } },
    { id: 'selected', ccmId: 'ccm-b', serviceType: 'Free', vehicle: { id: 'v-foreign', vin: 'VIN-F', customer: null } },
  ];
  const queue = await withFlag('true', () => request({
    user: { role: 'CCM', ccmId: 'ccm-a' },
    allocations,
    page: { total: 2, ids: ['allocation:selected'], queueIds: ['allocation:selected'] },
  }));
  assert.deepEqual(ids(queue), ['allocation:selected']);
  assert.equal(queue.calls.master.length, 0);
  assert.deepEqual(queue.calls.allocation[0].where, {
    ccmId: 'ccm-a', status: 'assigned', creId: null,
    vehicle: { is: { physicalVehicle: { is: { deactivatedAt: null } } } },
    OR: [{ id: { in: ['selected'] } }],
  });

  const empty = await withFlag('true', () => request({
    user: { role: 'CCM', ccmId: 'ccm-a' },
    allocations,
    page: { total: 2, ids: [], queueIds: [] },
  }));
  assert.deepEqual(ids(empty), []);
  assert.equal(empty.calls.master.length, 0);
  assert.equal(empty.calls.allocation.length, 0);
});

test('flag ON: Admin, GM and CRE never query allocations', async () => {
  for (const user of [{ role: 'ADMIN' }, { role: 'GM', id: 'gm-sql' }, { role: 'CRE', id: 'cre-sql', ccmId: 'ccm-a' }]) {
    const response = await withFlag('true', () => request({
      user,
      rows: [row('m-1', 'VIN-1', { ownerUserId: 'cre-sql' })],
      page: { total: 1, ids: ['m-1'] },
      teams: [{ ccmId: 'ccm-a' }],
    }));
    assert.equal(response.status, 200, user.role);
    assert.equal(response.calls.allocation.length, 0, user.role);
    assert.ok(!response.calls.sql[0].text.includes('queue AS'), user.role);
  }
});

test('flag ON: role scope is re-applied when records are loaded, and CRE/CCM scoping is bound in SQL', async () => {
  const cre = await withFlag('true', () => request({
    user: { role: 'CRE', id: 'cre-scope', ccmId: 'ccm-a' },
    rows: [row('m-1', 'VIN-1', { ownerUserId: 'cre-scope' })],
    page: { total: 1, ids: ['m-1'] },
  }));
  assert.deepEqual(cre.calls.master[0].where.AND[0], getVisibilityWhere({ role: 'CRE', id: 'cre-scope', ccmId: 'ccm-a' }));
  assert.ok(cre.calls.sql[0].values.includes('cre-scope'));

  const ccm = await withFlag('true', () => request({
    user: { role: 'CCM', ccmId: 'ccm-a' },
    rows: [row('m-1', 'VIN-1')],
    page: { total: 1, ids: ['m-1'] },
  }));
  assert.deepEqual(ccm.calls.master[0].where.AND[0], getVisibilityWhere({ role: 'CCM', ccmId: 'ccm-a' }));
  assert.deepEqual(ccm.calls.master[1].where.AND[0], getVisibilityWhere({ role: 'CCM', ccmId: 'ccm-a' }));

  const admin = await withFlag('true', () => request({
    user: { role: 'ADMIN' },
    rows: [row('m-1', 'VIN-1')],
    page: { total: 1, ids: ['m-1'] },
  }));
  assert.deepEqual(admin.calls.master[0].where.AND[0], {});
});

test('SQL CCM/CRE ownership filters run before canonicalization, while Admin/GM remain unchanged', () => {
  for (const user of [
    { role: 'CCM', ccmId: 'ccm-sql' },
    { role: 'CRE', id: 'cre-sql', ccmId: 'ccm-sql' },
  ]) {
    const { text } = buildFor(user);
    const ownershipFilter = text.indexOf('ownership_vehicle');
    const canonicalization = text.indexOf('canonical AS');
    assert.ok(ownershipFilter >= 0);
    assert.ok(text.includes('m."vehicleId" IS NULL'));
    assert.ok(text.includes('ownership_vehicle."ccmId" = m."ccmId"'));
    assert.ok(ownershipFilter < canonicalization);
  }

  for (const user of [{ role: 'ADMIN' }, { role: 'GM', id: 'gm-sql' }]) {
    assert.ok(!buildFor(user).text.includes('ownership_vehicle'));
  }
});

test('flag ON: forbidden GM team and Free-Service CRE are refused and the refusal is not cached', async () => {
  const user = { role: 'GM', id: 'gm-forbidden' };
  let forbidden = true;
  const page = () => ({ total: 0, forbidden, ids: [] });
  const first = await withFlag('true', () => request({ user, query: { ccmId: 'ccm-z' }, page }));
  assert.equal(first.status, 403);
  assert.equal(first.body.message, 'You are not permitted to view this CCM team.');

  // Same user/query again: the 403 must be recomputed, not served from cache.
  const original = prisma.$queryRawUnsafe;
  forbidden = false;
  const second = await withFlag('true', async () => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    prisma.$queryRawUnsafe = async (text) => (text.includes('pg_timezone_names') ? [{ name: 'Asia/Kolkata' }] : [{ total: 0, forbidden: false, id: null, is_queue: null }]);
    try { await getCallList({ user, query: { ccmId: 'ccm-z' } }, res); } finally { prisma.$queryRawUnsafe = original; }
    return res;
  });
  assert.equal(second.statusCode, 200);

  const free = await withFlag('true', () => request({ user: { role: 'FREE_SERVICE_CRE', ccmId: 'ccm-a' }, page: { total: 0, ids: [] } }));
  assert.equal(free.status, 403);
  assert.equal(free.calls.sql.length, 0);
});

test('flag ON: validation errors are returned before any SQL runs', async () => {
  const response = await withFlag('true', () => request({
    user: { role: 'ADMIN' },
    query: { dueCategory: 'bogus' },
    page: { total: 0, ids: [] },
  }));
  assert.equal(response.status, 400);
  assert.equal(response.calls.sql.length, 0);
});

test('flag ON: each call-list request reads current database state', async () => {
  invalidateCallListCache();
  const user = { role: 'ADMIN', id: 'cache-admin' };
  const run = () => withFlag('true', async () => {
    const original = { raw: prisma.$queryRawUnsafe, master: prisma.masterCallList.findMany, user: prisma.user.findMany, physical: prisma.physicalVehicle.findMany };
    let sqlCalls = 0;
    prisma.$queryRawUnsafe = async (text) => {
      if (text.includes('pg_timezone_names')) return [{ name: 'Asia/Kolkata' }];
      sqlCalls += 1;
      return [{ total: 1, forbidden: false, id: 'm-1', is_queue: false }];
    };
    prisma.masterCallList.findMany = async () => [row('m-1', 'VIN-1')];
    prisma.user.findMany = async () => [];
    prisma.physicalVehicle.findMany = async () => [];
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    try { await getCallList({ user, query: { limit: '10' } }, res); } finally {
      prisma.$queryRawUnsafe = original.raw;
      prisma.masterCallList.findMany = original.master;
      prisma.user.findMany = original.user;
      prisma.physicalVehicle.findMany = original.physical;
    }
    return { sqlCalls, body: res.body };
  });

  assert.equal((await run()).sqlCalls, 1);
  assert.equal((await run()).sqlCalls, 1);
  invalidateCallListCache();
  assert.equal((await run()).sqlCalls, 1);
});

test('statement text: scope, collation and timezone', () => {
  const tz = canonicalWorkshopTimezone();
  assert.equal(typeof tz, 'string');
  const defaults = buildMasterCallListPageSql({ user: { role: 'ADMIN' }, filters: { dueCategory: '1y' }, pagination: { limit: 50, offset: 0 } });
  assert.ok(defaults.values.includes(tz), 'timezone defaults to the shared workshop timezone');

  const ccm = buildFor({ role: 'CCM', ccmId: 'ccm-a' });
  assert.match(ccm.text, /m\."ccmId" = \$\d+::text/);
  assert.match(ccm.text, /queue AS \(/);
  assert.match(ccm.text, /a\.status = 'assigned' AND a\."creId" IS NULL/);
  assert.match(ccm.text, /NOT EXISTS \(SELECT 1 FROM scoped s/);

  const cre = buildFor({ role: 'CRE', id: 'cre-1', ccmId: 'ccm-a' });
  assert.match(cre.text, /m\."ownerUserId" = \$\d+::text/);
  assert.ok(!cre.text.includes('queue AS ('));

  const gm = buildFor({ role: 'GM', id: 'gm-1' });
  assert.match(gm.text, /u\.role = 'CCM' AND u\.status = 'active'/);
  assert.ok(!gm.text.includes('queue AS ('));

  const unknown = buildFor({ role: 'SOMETHING_ELSE' });
  assert.match(unknown.text, /scoped AS \(SELECT m\.\* FROM master_call_lists m WHERE \(false\)/);

  // Canonicalisation happens after scoping, ordered by owner, createdAt, then id.
  assert.match(ccm.text, /canonical AS \(\s*SELECT DISTINCT ON \(m\."ccmId", m\.vin\) m\.\*\s*FROM scoped m/);
  assert.match(ccm.text, /COLLATE "und-x-icu"/);
  assert.ok(!ccm.text.includes('COLLATE "C"'));
});

test('statement text: user input is only ever bound, never interpolated', () => {
  const hostile = "x'); DROP TABLE users; --";
  const { text, values } = buildMasterCallListPageSql({
    user: { role: 'ADMIN', id: hostile },
    filters: { search: hostile.toLowerCase(), creId: hostile, repairType: 'Paid', dueCategory: '1y' },
    pagination: { limit: 50, offset: 0 },
    requestedCcmId: hostile,
    options: { timeZone: 'Asia/Kolkata', idCollation: 'icu' },
  });
  assert.ok(!text.includes('DROP TABLE'));
  assert.ok(values.includes(hostile));
  assert.ok(values.includes(hostile.toLowerCase()));
  const maxIndex = Math.max(...[...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));
  assert.equal(maxIndex, values.length, 'every bound value is referenced exactly in sequence');
});

test('runMasterCallListPagePrisma always orders ids with ICU, even if C is requested', async () => {
  let captured;
  const fake = { $queryRawUnsafe: async (text, ...values) => { captured = { text, values }; return [{ total: 0, forbidden: false, id: null, is_queue: null }]; } };
  const result = await runMasterCallListPagePrisma(fake, {
    user: { role: 'CCM', ccmId: 'ccm-a' },
    filters: {},
    pagination: { limit: 50, offset: 0 },
    options: { idCollation: 'C', timeZone: 'Asia/Kolkata' },
  });
  assert.deepEqual(result, {
    forbidden: false,
    total: 0,
    statusCounts: { pending: 0, followUp: 0, contacted: 0, serviced: 0 },
    ids: [],
    queueIds: [],
  });
  assert.match(captured.text, /COLLATE "und-x-icu"/);
  assert.ok(!captured.text.includes('COLLATE "C"'));
});

test('timezone sent to PostgreSQL is an identifier the database recognises (legacy aliases such as Asia/Calcutta may be absent)', async () => {
  const previous = process.env.WORKSHOP_TIMEZONE;
  const run = async (known) => {
    resetPostgresTimeZoneCache();
    const seen = [];
    const fake = {
      $queryRawUnsafe: async (text, ...values) => {
        if (text.includes('pg_timezone_names')) { seen.push(values[0]); return values[0].filter((name) => known.includes(name)).map((name) => ({ name })); }
        seen.push(values);
        return [{ total: 0, forbidden: false, id: null, is_queue: null }];
      },
    };
    const result = await runMasterCallListPagePrisma(fake, { user: { role: 'ADMIN' }, filters: { dueCategory: '1y' }, pagination: { limit: 50, offset: 0 } });
    return { result, seen };
  };
  try {
    process.env.WORKSHOP_TIMEZONE = 'Asia/Kolkata';
    // Node canonicalises to Asia/Calcutta; PostgreSQL 18.6 (Debian) only knows Asia/Kolkata.
    const modern = await run(['Asia/Kolkata']);
    assert.ok(modern.seen[0].includes('Asia/Kolkata'));
    assert.ok(modern.seen[1].includes('Asia/Kolkata'), 'statement is bound with the recognised identifier');
    assert.ok(!modern.seen[1].includes('Asia/Calcutta'));
    // A database that only knows the canonical name still works.
    const legacy = await run(['Asia/Calcutta']);
    assert.ok(legacy.seen[1].includes('Asia/Calcutta'));
    // Neither known: fail loudly rather than run with an unknown zone.
    await assert.rejects(() => run([]), /does not recognise the workshop timezone/);
  } finally {
    if (previous === undefined) delete process.env.WORKSHOP_TIMEZONE; else process.env.WORKSHOP_TIMEZONE = previous;
    resetPostgresTimeZoneCache();
  }
});

test('flag ON: a selected id that cannot be built fails loudly, is not cached, and never returns a short page', async () => {
  const user = { role: 'ADMIN', id: 'incomplete-admin' };
  const attempt = () => withFlag('true', async () => {
    const original = { raw: prisma.$queryRawUnsafe, master: prisma.masterCallList.findMany, user: prisma.user.findMany, physical: prisma.physicalVehicle.findMany };
    prisma.$queryRawUnsafe = async (text) => (text.includes('pg_timezone_names')
      ? [{ name: 'Asia/Kolkata' }]
      : [{ total: 2, forbidden: false, id: 'm-1', is_queue: false }, { total: 2, forbidden: false, id: 'm-gone', is_queue: false }]);
    prisma.masterCallList.findMany = async () => [row('m-1', 'VIN-1')];
    prisma.user.findMany = async () => [];
    prisma.physicalVehicle.findMany = async () => [];
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    try {
      await getCallList({ user, query: {} }, res);
      return { res };
    } catch (error) {
      return { error, res };
    } finally {
      prisma.$queryRawUnsafe = original.raw;
      prisma.masterCallList.findMany = original.master;
      prisma.user.findMany = original.user;
      prisma.physicalVehicle.findMany = original.physical;
    }
  });
  const first = await attempt();
  assert.equal(first.error?.code, 'MASTER_CALL_LIST_PAGE_INCOMPLETE');
  assert.deepEqual(first.error.missingIds, ['m-gone']);
  assert.equal(first.res.body, undefined);
  const second = await attempt();
  assert.equal(second.error?.code, 'MASTER_CALL_LIST_PAGE_INCOMPLETE', 'failure was not cached');
});

test('buildMasterCallListPageSql supports all valid contactStatus filters', () => {
  const user = { id: 'admin-1', role: 'ADMIN' };
  const pagination = { limit: 50, offset: 0 };
  const expectedSql = {
    'Not contacted': 'e.status_rank = 0',
    'Follow-up': 'e.status_rank = 1',
    Appointment: "e.effective_status = 'appointment'",
    Contacted: "e.effective_status = 'contacted'",
    'Already serviced': 'e.status_rank = 3',
  };
  for (const [contactStatus, snippet] of Object.entries(expectedSql)) {
    const built = buildMasterCallListPageSql({
      user,
      filters: { contactStatus },
      pagination,
      timeZone: 'Asia/Kolkata',
    });
    assert.ok(built.text.includes(snippet), `expected SQL to include ${snippet} for ${contactStatus}`);
  }
});
