import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import { getDueCallList, getNavigationDueCallList, isDueConsistentReadsEnabled, loadDueCohorts } from '../src/controllers/recordsController.js';
import { invalidateCallListCache } from '../src/utils/callListCache.js';
import { createTimingTrace } from '../src/utils/dashboardTrace.js';

function response() {
  const res = { statusCode: 200 };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

function mockConsistentDueTransaction(t) {
  const originalTransaction = prisma.$transaction;
  const calls = [];
  prisma.$transaction = async (work, options) => {
    calls.push(options);
    return work({
      masterCallList: prisma.masterCallList,
      $executeRaw: async () => 0,
    });
  };
  t.after(() => { prisma.$transaction = originalTransaction; });
  return calls;
}

test('due navigation retains filtered identities without loading display-only appointments', async (t) => {
  const originalFindMany = prisma.masterCallList.findMany;
  t.after(() => { prisma.masterCallList.findMany = originalFindMany; });
  mockConsistentDueTransaction(t);
  t.mock.method(Date, 'now', () => new Date(2026, 10, 15, 12).getTime());
  const appointment = { id: 'appointment', scheduledAt: new Date(2026, 10, 16), status: 'CONFIRMED' };
  const row = {
    id: 'm', vin: 'vin', ccmId: 'team', ownerUserId: null, createdAt: new Date(2025, 0, 1),
    customerName: 'Test', mobileNumber: '', status: 'pending', registrationNumber: null,
    vehicle: {
      id: 'v', customerId: 'c', model: null, saleDate: null, registrationNumber: null,
      physicalVehicleId: 'p', allocations: [], monthlyDataEntries: [],
      physicalVehicle: { deactivatedAt: null, workshopVisits: [{
        id: 'visit', visitDate: new Date(2025, 10, 10), ccmId: null,
        importedDetails: { workType: 'Paid Service' },
      }] },
    },
  };
  const detailSelections = [];
  prisma.masterCallList.findMany = async ({ select }) => {
    if (!select.vehicle) return [{ id: row.id, vin: row.vin }];
    detailSelections.push(select.vehicle.select);
    return [{
      ...row,
      vehicle: {
        ...row.vehicle,
        ...(select.vehicle.select.appointments ? { appointments: [appointment], customer: { appointments: [] } } : {}),
      },
    }];
  };
  const req = () => ({ user: { id: 'u', role: 'CCM', ccmId: 'team' }, query: { window: '1y', search: 'vin' } });
  const regular = response();
  const navigation = response();
  await getDueCallList(req(), regular);
  await getNavigationDueCallList(req(), navigation);
  const identities = (res) => res.body.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId }));
  assert.deepEqual(identities(navigation), identities(regular));
  assert.equal(regular.body.records[0].scheduledAppointment.id, appointment.id);
  assert.ok(detailSelections[0].appointments);
  assert.equal(detailSelections[1].appointments, undefined);
  assert.equal(detailSelections[1].customer, undefined);
});

test('due request tracing preserves responses and excludes request data on misses and hits', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_TIMING_LOG;
  process.env.DUE_CALL_LIST_TIMING_LOG = 'true';
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DUE_CALL_LIST_TIMING_LOG;
    else process.env.DUE_CALL_LIST_TIMING_LOG = originalFlag;
    invalidateCallListCache();
  });
  invalidateCallListCache();
  const logs = [];
  t.mock.method(console, 'info', (line) => logs.push(JSON.parse(line)));
  let queries = 0;
  const originalFindMany = prisma.masterCallList.findMany;
  prisma.masterCallList.findMany = async () => { queries += 1; return []; };
  t.after(() => { prisma.masterCallList.findMany = originalFindMany; });
  const request = {
    user: { id: 'private-user', role: 'CCM', ccmId: 'private-team' },
    query: { window: '6m', limit: '50', search: 'private-search' },
  };
  const first = response();
  const second = response();
  await getDueCallList(request, first);
  await getDueCallList(request, second);
  assert.equal(first.statusCode, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(queries, 2);
  assert.equal(logs.filter((entry) => entry.event === 'phase_end' && entry.phase === 'request').length, 2);
  assert.equal(logs.filter((entry) => entry.event === 'phase_end' && entry.phase === 'candidate_selection').length, 2);
  const counts = logs.find((entry) => entry.event === 'cohort_counts');
  assert.deepEqual([counts.candidateVins, counts.oneYearRecords, counts.sixMonthRecords], [0, null, 0]);
  assert.doesNotMatch(JSON.stringify(logs), /private-user|private-team|private-search/);
  assert.equal(Object.getOwnPropertySymbols(request).length, 0);
});

test('due tracing reports errors without logging error details or swallowing them', async (t) => {
  const logs = [];
  t.mock.method(console, 'info', (line) => logs.push(JSON.parse(line)));
  const failure = new Error('private database details');
  const db = { masterCallList: { findMany: async () => { throw failure; } } };
  const trace = createTimingTrace('due_call_list', 'true');
  await assert.rejects(loadDueCohorts({}, new Date(), null, { db, trace }), (error) => error === failure);
  assert.equal(logs.at(-1).phase, 'candidate_selection');
  assert.equal(logs.at(-1).outcome, 'error');
  assert.doesNotMatch(JSON.stringify(logs), /private database details/);
});

test('due tracing records loading and classification for each candidate chunk', async (t) => {
  const logs = [];
  t.mock.method(console, 'info', (line) => logs.push(JSON.parse(line)));
  const db = {
    masterCallList: {
      findMany: async ({ select }) => select.vehicle ? [] : [{ id: 'secret-id', vin: 'secret-vin' }],
    },
  };
  const result = await loadDueCohorts({}, new Date(), null, {
    db,
    trace: createTimingTrace('due_call_list', 'true'),
  });
  assert.deepEqual(result, { oneYear: [], sixMonth: [] });
  assert.deepEqual(logs.filter(({ event }) => event === 'phase_end').map(({ phase, outcome }) => [phase, outcome]), [
    ['candidate_selection', 'ok'],
    ['record_loading', 'ok'],
    ['cohort_classification', 'ok'],
  ]);
  assert.equal(logs.find(({ event }) => event === 'cohort_counts').candidateVins, 1);
  assert.doesNotMatch(JSON.stringify(logs), /secret-id|secret-vin/);
});

test('failed due requests clear their trace and propagate the failure', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_TIMING_LOG;
  process.env.DUE_CALL_LIST_TIMING_LOG = 'true';
  const originalFindMany = prisma.masterCallList.findMany;
  const failure = new Error('private database details');
  prisma.masterCallList.findMany = async () => { throw failure; };
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DUE_CALL_LIST_TIMING_LOG;
    else process.env.DUE_CALL_LIST_TIMING_LOG = originalFlag;
    prisma.masterCallList.findMany = originalFindMany;
    invalidateCallListCache();
  });
  invalidateCallListCache();
  const logs = [];
  t.mock.method(console, 'info', (line) => logs.push(JSON.parse(line)));
  const request = { user: { id: 'u', role: 'CRE', ccmId: 'c' }, query: { window: '6m' } };
  await assert.rejects(getDueCallList(request, response()), (error) => error === failure);
  assert.equal(logs.findLast(({ event, phase }) => event === 'phase_end' && phase === 'request').outcome, 'error');
  assert.equal(Object.getOwnPropertySymbols(request).length, 0);
  assert.doesNotMatch(JSON.stringify(logs), /private database details/);
});

test('due consistent-read feature gate accepts only explicit enable values', () => {
  assert.equal(isDueConsistentReadsEnabled({}), false);
  assert.equal(isDueConsistentReadsEnabled({ DUE_CALL_LIST_CONSISTENT_READS_ENABLED: 'false' }), false);
  assert.equal(isDueConsistentReadsEnabled({ DUE_CALL_LIST_CONSISTENT_READS_ENABLED: 'true' }), true);
  assert.equal(isDueConsistentReadsEnabled({ DUE_CALL_LIST_CONSISTENT_READS_ENABLED: '1' }), true);
});

test('due read timeout returns an explicit unavailable response', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED;
  process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = 'true';
  const originalTransaction = prisma.$transaction;
  prisma.$transaction = async () => {
    const error = new Error('Transaction already closed: statement timeout');
    error.code = 'P2024';
    throw error;
  };
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED;
    else process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = originalFlag;
    prisma.$transaction = originalTransaction;
  });
  const res = response();
  await getDueCallList({
    user: { id: 'u', role: 'CRE', ccmId: 'c' },
    query: { window: '1y' },
  }, res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { message: 'Due list temporarily unavailable. Please retry.' });
});

test('due request diagnostics are disabled by default', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_TIMING_LOG;
  delete process.env.DUE_CALL_LIST_TIMING_LOG;
  t.after(() => {
    if (originalFlag !== undefined) process.env.DUE_CALL_LIST_TIMING_LOG = originalFlag;
    invalidateCallListCache();
  });
  invalidateCallListCache();
  const logs = [];
  t.mock.method(console, 'info', (line) => logs.push(line));
  const originalFindMany = prisma.masterCallList.findMany;
  prisma.masterCallList.findMany = async () => [];
  t.after(() => { prisma.masterCallList.findMany = originalFindMany; });
  await getDueCallList({ user: { id: 'u', role: 'CRE', ccmId: 'c' }, query: { window: '1y' } }, response());
  assert.deepEqual(logs, []);
});

test('due cache bypass reloads both cache layers after source and time changes', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_CACHE_BYPASS;
  const originalFindMany = prisma.masterCallList.findMany;
  const transactionCalls = mockConsistentDueTransaction(t);
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DUE_CALL_LIST_CACHE_BYPASS;
    else process.env.DUE_CALL_LIST_CACHE_BYPASS = originalFlag;
    prisma.masterCallList.findMany = originalFindMany;
    invalidateCallListCache();
  });
  invalidateCallListCache();
  delete process.env.DUE_CALL_LIST_CACHE_BYPASS;
  let now = new Date(2026, 10, 15, 12).getTime();
  t.mock.method(Date, 'now', () => now);
  const oldVisit = {
    id: 'old', visitDate: new Date(2025, 10, 10), ccmId: null,
    importedDetails: { workType: 'Paid Service' },
  };
  const row = {
    id: 'm', vin: 'vin', ccmId: 'team', ownerUserId: null, createdAt: new Date(2025, 0, 1),
    customerName: 'Test', mobileNumber: '', status: 'pending', registrationNumber: null,
    vehicle: {
      id: 'v', customerId: 'c', model: null, saleDate: null, registrationNumber: null,
      physicalVehicleId: 'p', allocations: [], monthlyDataEntries: [], appointments: [],
      customer: { appointments: [] }, physicalVehicle: { workshopVisits: [oldVisit] },
    },
  };
  let queries = 0;
  prisma.masterCallList.findMany = async ({ select }) => {
    if (select.vehicle) return [row];
    queries += 1;
    return [{ id: row.id, vin: row.vin }];
  };
  const request = (window) => ({ user: { id: 'u', role: 'CCM', ccmId: 'team' }, query: { window } });
  const first = response();
  await getDueCallList(request('1y'), first);
  assert.deepEqual(first.body.records.map(({ id }) => id), ['m']);

  row.vehicle.physicalVehicle.workshopVisits.push({
    id: 'future', visitDate: new Date(now + 1000), ccmId: null,
    importedDetails: { workType: 'Paid Service' },
  });
  process.env.DUE_CALL_LIST_CACHE_BYPASS = 'true';
  const before = response();
  await getDueCallList(request('1y'), before);
  assert.deepEqual(before.body.records.map(({ id }) => id), ['m']);
  now += 1000;
  const after = response();
  await getDueCallList(request('1y'), after);
  assert.deepEqual(after.body.records, []);
  row.vehicle.physicalVehicle.workshopVisits.pop();
  const updated = response();
  await getDueCallList(request('1y'), updated);
  assert.deepEqual(updated.body.records.map(({ id }) => id), ['m']);
  await getDueCallList(request('6m'), response());
  assert.equal(queries, 5, 'bypass must not use a warmed response or cohort, or populate either');
  assert.equal(transactionCalls.length, 4);
  for (const options of transactionCalls) {
    assert.equal(options.isolationLevel, 'RepeatableRead');
    assert.equal(options.timeout, 60000);
    assert.equal(options.maxWait, 2000);
  }
});

test('due cache bypass does not coalesce concurrent requests', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_CACHE_BYPASS;
  const originalFindMany = prisma.masterCallList.findMany;
  mockConsistentDueTransaction(t);
  process.env.DUE_CALL_LIST_CACHE_BYPASS = 'true';
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DUE_CALL_LIST_CACHE_BYPASS;
    else process.env.DUE_CALL_LIST_CACHE_BYPASS = originalFlag;
    prisma.masterCallList.findMany = originalFindMany;
    invalidateCallListCache();
  });
  invalidateCallListCache();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let queries = 0;
  prisma.masterCallList.findMany = async () => { queries += 1; await gate; return []; };
  const request = () => ({ user: { id: 'u', role: 'CRE', ccmId: 'c' }, query: { window: '1y' } });
  const first = response();
  const second = response();
  const pending = [getDueCallList(request(), first), getDueCallList(request(), second)];
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all(pending);
  assert.equal(queries, 2);
  assert.deepEqual(first.body, second.body);
});

test('due cache bypass propagates source failures and clears request state', async (t) => {
  const originalFlag = process.env.DUE_CALL_LIST_CACHE_BYPASS;
  const originalFindMany = prisma.masterCallList.findMany;
  mockConsistentDueTransaction(t);
  process.env.DUE_CALL_LIST_CACHE_BYPASS = 'true';
  const failure = new Error('database unavailable');
  prisma.masterCallList.findMany = async () => { throw failure; };
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DUE_CALL_LIST_CACHE_BYPASS;
    else process.env.DUE_CALL_LIST_CACHE_BYPASS = originalFlag;
    prisma.masterCallList.findMany = originalFindMany;
    invalidateCallListCache();
  });
  invalidateCallListCache();
  const request = { user: { id: 'u', role: 'CRE', ccmId: 'c' }, query: { window: '1y' } };
  await assert.rejects(getDueCallList(request, response()), (error) => error === failure);
  assert.equal(Object.getOwnPropertySymbols(request).length, 0);
});

test('due responses are freshly rebuilt across repeated requests and calendar months', async (t) => {
  invalidateCallListCache();
  const originalFindMany = prisma.masterCallList.findMany;
  t.after(() => {
    prisma.masterCallList.findMany = originalFindMany;
    invalidateCallListCache();
  });
  let now = new Date(2026, 10, 30, 23, 59, 59, 990).getTime();
  t.mock.method(Date, 'now', () => now);
  const visitDate = new Date(2025, 10, 10);
  const row = {
    id: 'm', vin: 'vin', ccmId: 'team', ownerUserId: null, createdAt: new Date(2025, 0, 1),
    customerName: 'Test', mobileNumber: '', status: 'pending', registrationNumber: null,
    vehicle: {
      id: 'v', customerId: 'c', model: null, saleDate: null, registrationNumber: null,
      physicalVehicleId: 'p', allocations: [], monthlyDataEntries: [], appointments: [],
      customer: { appointments: [] }, physicalVehicle: { workshopVisits: [{
        id: 'visit', visitDate, ccmId: null, importedDetails: { workType: 'Paid Service' },
      }] },
    },
  };
  let candidateQueries = 0;
  prisma.masterCallList.findMany = async ({ select, where }) => {
    if (select?.vehicle) return [row];
    candidateQueries += 1;
    const candidate = where.AND
      .flatMap((condition) => condition.OR || [])
      .find((condition) => condition.vehicle?.is?.physicalVehicle);
    const ranges = candidate.vehicle.is.physicalVehicle.is.workshopVisits.some.OR.map(({ visitDate: range }) => range);
    return ranges.some(({ gte, lt }) => visitDate >= gte && visitDate < lt)
      ? [{ id: row.id, vin: row.vin }] : [];
  };
  const request = (window) => ({ user: { id: 'u', role: 'CCM', ccmId: 'team' }, query: { window } });
  const first = response();
  await getDueCallList(request('1y'), first);
  assert.deepEqual(first.body.records.map(({ id }) => id), ['m']);
  await getDueCallList(request('1y'), response());
  await getDueCallList(request('6m'), response());
  assert.equal(candidateQueries, 3, 'each request refreshes its cohort');

  now += 20;
  const next = response();
  await getDueCallList(request('1y'), next);
  assert.deepEqual(next.body.records, []);
  await getDueCallList(request('6m'), response());
  assert.equal(candidateQueries, 5, 'new-month requests also rebuild their cohorts');
});

test('new-month requests do not coalesce with an in-flight previous-month due load', async (t) => {
  invalidateCallListCache();
  const originalFindMany = prisma.masterCallList.findMany;
  t.after(() => {
    prisma.masterCallList.findMany = originalFindMany;
    invalidateCallListCache();
  });
  let now = new Date(2026, 10, 30, 23, 59, 59, 990).getTime();
  t.mock.method(Date, 'now', () => now);
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const firstStarted = new Promise((resolve) => { started = resolve; });
  let queries = 0;
  prisma.masterCallList.findMany = async () => {
    queries += 1;
    if (queries === 1) {
      started();
      await gate;
    }
    return [];
  };
  const request = () => ({ user: { id: 'u', role: 'CCM', ccmId: 'team' }, query: { window: '1y' } });
  const previous = getDueCallList(request(), response());
  try {
    await firstStarted;
    now += 20;
    await getDueCallList(request(), response());
    assert.equal(queries, 2);
  } finally {
    release();
    await previous;
  }
});
