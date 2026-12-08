import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/navigation_test';
process.env.TZ = 'Asia/Kolkata';
process.env.WORKSHOP_TIMEZONE = 'Asia/Kolkata';
process.env.MASTER_CALL_LIST_SQL_ENABLED = 'false';
process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = 'false';
process.env.DUE_CALL_LIST_CACHE_BYPASS = 'false';
process.env.SERVICE_CONTACT_STATUS_ENABLED = 'false';

const { prisma } = await import('../src/config/prisma.js');
const { creDueWhere, getCallList, getDueCallList, getVisibilityWhere } = await import('../src/controllers/recordsController.js');
const { getFreeServiceList, getWarrantyList } = await import('../src/controllers/serviceListsController.js');
const { invalidateCallListCache } = await import('../src/utils/callListCache.js');

const NOW = new Date('2026-12-04T06:00:00.000Z');
const USER = { id: 'list-contract-user', role: 'CCM', ccmId: 'ccm-test' };

function row(id, { customerId = 'customer-shared', saleDate = null, visits = [], name = 'Shared Customer' } = {}) {
  return {
    id,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ccmId: 'ccm-test',
    ownerUserId: null,
    customerName: name,
    mobileNumber: '1234567890',
    vin: `VIN-${id}`,
    status: 'pending',
    registrationNumber: null,
    vehicle: {
      id: `vehicle-${id}`,
      customerId,
      model: 'Model',
      saleDate,
      registrationNumber: null,
      physicalVehicleId: `physical-${id}`,
      physicalVehicle: { workshopVisits: visits },
      allocations: [],
      monthlyDataEntries: [],
      appointments: [],
      customer: { appointments: [] },
    },
  };
}

function installMocks(t, rows, milestones = []) {
  const calls = { master: [], events: [], milestones: [] };
  const replacements = [
    [prisma.physicalVehicle, 'findMany', async () => []],
    [prisma.masterCallList, 'findMany', async ({ select, where }) => {
      calls.master.push({ select, where });
      if (!select.vehicle) return rows.map(({ id, vin }) => ({ id, vin }));
      const vinFilter = where?.AND?.find((part) => part.vin?.in)?.vin.in;
      const idFilter = where?.AND?.find((part) => part.id?.in)?.id.in;
      return rows.filter((entry) => (!vinFilter || vinFilter.includes(entry.vin))
        && (!idFilter || idFilter.includes(entry.id)));
    }],
    [prisma.user, 'findMany', async () => []],
    [prisma.allocation, 'findMany', async () => []],
    [prisma.callLog, 'findMany', async () => []],
    [prisma.followUp, 'findMany', async () => []],
    [prisma.freeServiceMilestone, 'findMany', async (args) => {
      calls.events.push('milestones');
      calls.milestones.push(args);
      return milestones;
    }],
    [prisma, '$transaction', async () => {
      calls.events.push('synchronize');
      return { changed: false };
    }],
  ];
  const originals = replacements.map(([target, method, replacement]) => {
    const original = target[method];
    target[method] = replacement;
    return [target, method, original];
  });
  invalidateCallListCache();
  t.after(() => {
    for (const [target, method, original] of originals) target[method] = original;
    invalidateCallListCache();
  });
  return calls;
}

async function request(handler, query, user = USER, expectedStatus = 200) {
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handler({ user, query }, response);
  assert.equal(response.statusCode, expectedStatus);
  return response.body;
}

const identity = (records) => records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId }));

for (const [window, monthsAgo] of [['6m', 6], ['1y', 12]]) {
  test(`${window} due list filters before pagination and keeps row and vehicle identities`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const visit = {
      id: `visit-${window}`,
      ccmId: 'ccm-test',
      visitDate: new Date(2026, 11 - monthsAgo, 5),
      importedDetails: { workType: 'Paid Service' },
    };
    const rows = [
      row('b', { visits: [visit] }),
      row('a', { visits: [visit] }),
      row('other', { visits: [visit], name: 'Other Customer' }),
    ];
    installMocks(t, rows);
    const query = { window, search: 'shared', limit: '1' };
    const first = await request(getDueCallList, { ...query, offset: '0' });
    const second = await request(getDueCallList, { ...query, cursor: first.nextCursor });

    assert.equal(first.total, 2);
    assert.equal(first.hasMore, true);
    assert.equal(second.hasMore, false);
    assert.deepEqual(identity([...first.records, ...second.records]), [
      { id: 'a', customerId: 'customer-shared', vehicleId: 'vehicle-a' },
      { id: 'b', customerId: 'customer-shared', vehicleId: 'vehicle-b' },
    ]);
  });

  test(`${window} paginated results retain full records and load appointments only for the page`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const visit = {
      id: `visit-${window}`, ccmId: 'ccm-test',
      visitDate: new Date(2026, 11 - monthsAgo, 5),
      importedDetails: { workType: 'Paid Service', roNumber: 'RO-SEARCH' },
    };
    const rows = ['a', 'b', 'c'].map((id) => row(id, { visits: [visit] }));
    rows[0].vehicle.appointments = [{ id: 'vehicle-appointment', scheduledAt: new Date('2026-12-10T00:00:00Z'), status: 'PENDING' }];
    rows[0].vehicle.customer.appointments = [{ id: 'customer-appointment', scheduledAt: new Date('2026-12-09T00:00:00Z'), status: 'CONFIRMED' }];
    const calls = installMocks(t, rows);
    const all = await request(getDueCallList, { window, search: 'ro-search' });
    calls.master.length = 0;
    const first = await request(getDueCallList, { window, search: 'ro-search', limit: '1' });
    const second = await request(getDueCallList, { window, search: 'ro-search', limit: '1', cursor: first.nextCursor });
    assert.equal(first.total, 3);
    assert.equal(first.records[0].scheduledAppointment.id, 'customer-appointment');
    assert.deepEqual([...first.records, ...second.records], all.records.slice(0, 2));
    const detailQueries = calls.master.filter(({ select }) => select.vehicle?.select?.appointments);
    assert.equal(detailQueries.length, 2);
    assert.deepEqual(detailQueries.map(({ where }) => where.AND.find((part) => part.id?.in).id.in), [['a'], ['b']]);
    assert.ok(calls.master.filter(({ select }) => select.vehicle && !select.vehicle.select.appointments).length >= 2);
  });
}

test('a due page reports a change instead of returning appointments for an inaccessible row', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const rows = [row('a', { visits: [{
    id: 'visit', ccmId: 'ccm-test', visitDate: new Date(2026, 5, 5),
    importedDetails: { workType: 'Paid Service' },
  }] })];
  installMocks(t, rows);
  const original = prisma.masterCallList.findMany;
  prisma.masterCallList.findMany = async (args) => (
    args.select.vehicle?.select?.appointments ? [] : original(args)
  );
  const body = await request(getDueCallList, { window: '6m', limit: '1' }, USER, 409);
  assert.match(body.message, /changed while loading/);
});

test('due list status ordering precedes due-date ordering when enabled', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  process.env.SERVICE_CONTACT_STATUS_ENABLED = 'true';
  t.after(() => { process.env.SERVICE_CONTACT_STATUS_ENABLED = 'false'; });
  const visit = (day) => ({
    id: `visit-${day}`, ccmId: 'ccm-test', visitDate: new Date(2026, 5, day),
    importedDetails: { workType: 'Paid Service' },
  });
  const contacted = row('contacted', { visits: [visit(1)] });
  contacted.vehicle.serviceContactStatus = 'contacted';
  contacted.vehicle.serviceStatusCohort = '6m:2026-12';
  const pending = row('pending', { visits: [visit(5)] });
  pending.vehicle.serviceContactStatus = 'pending';
  pending.vehicle.serviceStatusCohort = '6m:2026-12';
  installMocks(t, [contacted, pending]);

  const first = await request(getDueCallList, { window: '6m', limit: '1' });
  const second = await request(getDueCallList, { window: '6m', limit: '1', cursor: first.nextCursor });
  assert.deepEqual([...first.records, ...second.records].map(({ id }) => id), ['pending', 'contacted']);
});

test('Already Serviced uses existing cohort resolution on Master and due lists when status flag is off', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const visit = {
    id: 'serviced-visit', ccmId: 'ccm-test', visitDate: new Date(2026, 5, 5),
    importedDetails: { workType: 'Paid Service' },
  };
  const serviced = row('serviced', { visits: [visit] });
  serviced.vehicle.serviceContactStatus = 'serviced';
  serviced.vehicle.serviceStatusCohort = '6m:2026-12';
  const nextCohort = row('later', { visits: [visit] });
  nextCohort.vehicle.serviceContactStatus = 'serviced';
  nextCohort.vehicle.serviceStatusCohort = '1y:2026-06';
  const legacy = row('legacy', { visits: [visit] });
  legacy.status = 'follow-up';
  legacy.vehicle.serviceContactStatus = 'contacted';
  installMocks(t, [serviced, nextCohort, legacy]);

  const master = await request(getCallList, {});
  const due = await request(getDueCallList, { window: '6m' });
  for (const result of [master, due]) {
    const records = new Map(result.records.map((record) => [record.id, record]));
    assert.equal(records.get('serviced').status, 'serviced');
    assert.equal(records.get('later').status, 'pending');
    assert.equal(records.get('legacy').status, 'follow-up');
  }
  assert.equal(due.records.find(({ id }) => id === 'serviced').serviceCohortKey, '6m:2026-12');
});

test('master and due reads reflect an Already Serviced call without stale caches', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const visit = {
    id: 'fresh-visit', ccmId: 'ccm-test', visitDate: new Date(2026, 5, 5),
    importedDetails: { workType: 'Paid Service' },
  };
  const entry = row('fresh', { visits: [visit] });
  installMocks(t, [entry]);
  const originalTransaction = prisma.$transaction;
  prisma.$transaction = async (fn) => fn({
    $executeRaw: async () => {},
    masterCallList: prisma.masterCallList,
    user: prisma.user,
  });
  t.after(() => { prisma.$transaction = originalTransaction; });

  assert.equal((await request(getCallList, {})).records[0].status, 'pending');
  assert.equal((await request(getDueCallList, { window: '6m' })).records[0].status, 'pending');
  entry.vehicle.serviceContactStatus = 'serviced';
  entry.vehicle.serviceStatusCohort = '6m:2026-12';
  assert.equal((await request(getCallList, {})).records[0].status, 'serviced');
  assert.equal((await request(getDueCallList, { window: '6m' })).records[0].status, 'serviced');
  assert.equal((await request(getCallList, { fresh: '1' })).records[0].status, 'serviced');
  assert.equal((await request(getDueCallList, { window: '6m', fresh: '1' })).records[0].status, 'serviced');
  assert.equal((await request(getCallList, {})).records[0].status, 'serviced');
  assert.equal((await request(getDueCallList, { window: '6m' })).records[0].status, 'serviced');
});

test('due classification uses shared physical-vehicle history with the existing CCM visit scope', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const visit = {
    id: 'shared-visit', ccmId: 'another-ccm', visitDate: new Date(2026, 5, 5),
    importedDetails: { workType: 'Paid Service' },
  };
  const firstVehicle = row('a', { visits: [visit] });
  const secondVehicle = row('b', { visits: [visit] });
  secondVehicle.vehicle.physicalVehicleId = firstVehicle.vehicle.physicalVehicleId;
  secondVehicle.vehicle.physicalVehicle = firstVehicle.vehicle.physicalVehicle;
  const calls = installMocks(t, [secondVehicle, firstVehicle]);

  const result = await request(getDueCallList, { window: '6m', limit: '50' });
  assert.deepEqual(result.records.map(({ id }) => id), ['a', 'b']);
  const detail = calls.master.find(({ select }) => select.vehicle);
  assert.deepEqual(detail.select.vehicle.select.physicalVehicle.select.workshopVisits.where, {
    physicalVehicle: { is: { vehicles: { some: { ccmId: 'ccm-test' } } } },
  });
});

test('Warranty orders equal expiry dates by row identity after filtering, across pages', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const saleDate = new Date(2024, 0, 1);
  installMocks(t, [
    row('b', { saleDate }),
    row('a', { saleDate }),
    row('other', { saleDate, name: 'Other Customer' }),
  ]);
  const query = { search: 'shared', limit: '1' };
  const first = await request(getWarrantyList, { ...query, offset: '0' });
  const second = await request(getWarrantyList, { ...query, offset: '1' });

  assert.equal(first.total, 2);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.deepEqual(identity([...first.records, ...second.records]), [
    { id: 'vehicle-a:warranty', customerId: 'customer-shared', vehicleId: 'vehicle-a' },
    { id: 'vehicle-b:warranty', customerId: 'customer-shared', vehicleId: 'vehicle-b' },
  ]);
});

test('Free Service synchronizes milestones before filtering and preserves milestone order across pages', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const saleDate = new Date(2026, 9, 4);
  const dueDate = new Date(2026, 11, 4);
  const rows = [
    row('b', { saleDate }),
    row('a', { saleDate }),
    row('other', { saleDate, name: 'Other Customer' }),
  ];
  const milestones = rows.map(({ id, vehicle }) => ({
    id: `milestone-${id}`, vehicleId: vehicle.id, milestone: 1, dueDate, status: 'pending',
  }));
  const calls = installMocks(t, rows, milestones);
  const query = { search: 'shared', graceStatus: 'active', limit: '1' };
  const first = await request(getFreeServiceList, { ...query, offset: '0' });
  const second = await request(getFreeServiceList, { ...query, offset: '1' });

  assert.deepEqual(calls.events, ['synchronize', 'milestones', 'synchronize', 'milestones']);
  assert.equal(calls.milestones.length, 2);
  assert.deepEqual(calls.milestones[0].where.vehicleId.in, ['vehicle-b', 'vehicle-a', 'vehicle-other']);
  assert.equal(first.total, 2);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.deepEqual(identity([...first.records, ...second.records]), [
    { id: 'milestone-a', customerId: 'customer-shared', vehicleId: 'vehicle-a' },
    { id: 'milestone-b', customerId: 'customer-shared', vehicleId: 'vehicle-b' },
  ]);
});

test('Master Call List retains distinct vehicle rows and unlinked rows in its ordered pages', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const unlinked = { ...row('unlinked'), vehicle: null, customerName: 'Unlinked Customer' };
  installMocks(t, [row('b'), unlinked, row('a')]);
  const first = await request(getCallList, { limit: '2', offset: '0' });
  const second = await request(getCallList, { limit: '2', offset: '2' });
  const filtered = await request(getCallList, { limit: '2', search: 'shared' });

  assert.equal(first.total, 3);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.deepEqual(identity([...first.records, ...second.records]), [
    { id: 'a', customerId: 'customer-shared', vehicleId: 'vehicle-a' },
    { id: 'b', customerId: 'customer-shared', vehicleId: 'vehicle-b' },
    { id: 'unlinked', customerId: null, vehicleId: null },
  ]);
  assert.deepEqual(identity(filtered.records), identity(first.records));
});

test('CRE list requests retain the existing distinct Master and service-list scopes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const calls = installMocks(t, []);
  const user = {
    id: 'cre-one', role: 'CRE', ccmId: 'ccm-test',
    freeServiceEnabled: true, warrantyEnabled: true,
  };
  await request(getCallList, { limit: '1' }, user);
  assert.deepEqual(calls.master.at(-1).where, getVisibilityWhere(user));
  for (const window of ['6m', '1y']) {
    await request(getDueCallList, { window, limit: '1' }, user);
    assert.deepEqual(calls.master.at(-1).where.AND[0], creDueWhere(user.id, user.ccmId));
  }
  for (const handler of [getFreeServiceList, getWarrantyList]) {
    await request(handler, { limit: '1' }, user);
    assert.deepEqual(calls.master.at(-1).where.AND[0], creDueWhere(user.id, user.ccmId));
  }

  const ccmUser = { id: 'ccm-list-scope', role: 'CCM', ccmId: 'ccm-test' };
  for (const window of ['6m', '1y']) {
    await request(getDueCallList, { window, limit: '1' }, ccmUser);
    assert.deepEqual(calls.master.at(-1).where.AND[0], getVisibilityWhere(ccmUser));
  }
});

test('CRE service-list permissions deny disabled sources before loading rows', async (t) => {
  const calls = installMocks(t, []);
  const user = { id: 'cre-one', role: 'CRE', ccmId: 'ccm-test' };
  const free = await request(getFreeServiceList, {}, user, 403);
  const warranty = await request(getWarrantyList, {}, user, 403);
  assert.match(free.message, /Free Service/);
  assert.match(warranty.message, /Warranty/);
  assert.equal(calls.master.length, 0);
});

test('Master Call List offset pages can repeat a row after an insertion and cache invalidation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const rows = [row('a'), row('b')];
  installMocks(t, rows);
  const first = await request(getCallList, { limit: '1', offset: '0' });
  const inserted = row('new');
  inserted.createdAt = new Date('2026-02-01T00:00:00.000Z');
  rows.push(inserted);
  invalidateCallListCache();
  const second = await request(getCallList, { limit: '1', offset: '1' });

  assert.deepEqual(first.records.map(({ id }) => id), ['a']);
  assert.deepEqual(second.records.map(({ id }) => id), ['a']);
  assert.equal(second.total, 3);
});
