import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';

import { classifyDueCohorts, loadCallListRecords, loadDueCohorts } from '../src/controllers/recordsController.js';
import {
  compareByDueDateThenId,
  decodeDueCursor,
  encodeDueCursor,
  paginateByCursor,
} from '../src/utils/pagination.js';
import { classifyServiceDue, dueCohortServiceDateRanges } from '../src/utils/serviceDue.js';
import { getServiceLifecycle } from '../src/utils/serviceCalendar.js';

test.beforeEach((t) => {
  const original = prisma.physicalVehicle.findMany;
  prisma.physicalVehicle.findMany = async () => [];
  t.after(() => { prisma.physicalVehicle.findMany = original; });
});

test('cohort date ranges contain every lastServiceDate classifyServiceDue accepts', () => {
  let accepted = 0;
  for (let nowOffset = 0; nowOffset < 900; nowOffset += 3) {
    const now = new Date(2026, 0, 1 + nowOffset, 13, 30);
    const { oneYear, sixMonth } = dueCohortServiceDateRanges(now);
    for (let daysAgo = -5; daysAgo < 520; daysAgo += 1) {
      for (const hour of [0, 23]) {
        const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 59, 59);
        const cohort = classifyServiceDue(date, now);
        if (!cohort) continue;
        accepted += 1;
        const { gte, lt } = cohort === '1y' ? oneYear : sixMonth;
        assert.ok(date >= gte && date < lt, `${cohort} ${date.toISOString()} outside range for ${now.toISOString()}`);
      }
    }
  }
  assert.ok(accepted > 0);
});

test('due cohorts use the latest completed free service until paid servicing starts', () => {
  const now = new Date(2026, 10, 4, 10);
  const saleDate = new Date(2023, 10, 10);
  const freeVisits = [
    { visitDate: new Date(2024, 0, 12), importedDetails: { workType: 'Free Service' } },
    { visitDate: new Date(2024, 10, 12), importedDetails: { workType: 'FOC Service' } },
    { visitDate: new Date(2025, 10, 12), importedDetails: { workType: 'Free Service' } },
  ];
  const { oneYear, sixMonth } = classifyDueCohorts([
    {
      id: 'in-free-phase',
      saleDate: new Date(2026, 2, 10),
      workshopVisits: [{ visitDate: new Date(2026, 4, 10), importedDetails: { workType: 'Free Service' } }],
    },
    { id: 'post-free', saleDate, workshopVisits: freeVisits },
    {
      id: 'paid-priority',
      saleDate,
      workshopVisits: [
        ...freeVisits,
        { visitDate: new Date(2026, 4, 10), importedDetails: { workType: 'Paid Service' } },
        { visitDate: new Date(2026, 9, 10), importedDetails: { workType: 'Free Service' } },
      ],
    },
  ], now);

  assert.deepEqual(oneYear.map(({ id }) => id), ['post-free']);
  assert.equal(oneYear[0].lastServiceDate.getTime(), new Date(2025, 10, 12).getTime());
  assert.deepEqual(sixMonth.map(({ id }) => id), ['paid-priority']);
  assert.equal(sixMonth[0].lastServiceDate.getTime(), new Date(2026, 4, 10).getTime());
});

test('candidate loading matches full-scan cohorts and preserves canonical rows and tenant scope', async () => {
  const now = new Date(2026, 10, 4, 10);
  const visit = (date, type, ccmId = 'ccm-a') => ({
    id: `${date}-${type}`, visitDate: new Date(date), ccmId,
    importedDetails: { workType: type },
  });
  const makeRow = (id, vin, visits, overrides = {}) => ({
    id, vin, ccmId: 'ccm-a', ownerUserId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    customerName: id, mobileNumber: '', status: 'pending', registrationNumber: null,
    vehicle: {
      id: `vehicle-${id}`, customerId: `customer-${id}`, model: null, saleDate: null,
      registrationNumber: null, physicalVehicleId: `physical-${vin}`,
      physicalVehicle: { workshopVisits: visits },
      allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    },
    ...overrides,
  });
  const rows = [
    makeRow('paid', 'paid', [
      visit('2025-11-12', 'Paid Service', 'ccm-b'),
      visit('2026-10-12', 'Free Service'),
      visit('2027-01-01', 'Paid Service'),
    ]),
    makeRow('six', 'six', [visit('2026-05-10', 'Paid Service')]),
    makeRow('post-free', 'post-free', [
      visit('2024-01-12', 'Free Service'),
      visit('2024-11-12', 'FOC Service'),
      visit('2025-11-12', 'Free Service'),
    ], { vehicle: {
      id: 'vehicle-post-free', customerId: 'customer-post-free', model: null,
      saleDate: new Date(2023, 10, 10), registrationNumber: null,
      physicalVehicleId: 'physical-post-free',
      physicalVehicle: { workshopVisits: [
        visit('2024-01-12', 'Free Service'),
        visit('2024-11-12', 'FOC Service'),
        visit('2025-11-12', 'Free Service'),
      ] },
      allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    } }),
    makeRow('expired-exact', 'expired-exact', [], { vehicle: {
      id: 'vehicle-expired-exact', customerId: 'customer-expired-exact', model: null,
      saleDate: new Date(2023, 7, 4), registrationNumber: null,
      physicalVehicleId: 'physical-expired-exact',
      physicalVehicle: { workshopVisits: [] },
      allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    } }),
    makeRow('expired-six', 'expired-six', [], { vehicle: {
      id: 'vehicle-expired-six', customerId: 'customer-expired-six', model: null,
      saleDate: new Date(2024, 1, 4), registrationNumber: null,
      physicalVehicleId: 'physical-expired-six',
      physicalVehicle: { workshopVisits: [] },
      allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    } }),
    makeRow('expired-fallback', 'expired-fallback', [{
      id: 'expired-fallback-sale',
      visitDate: null,
      importedDetails: { saleDate: '2023-08-04T00:00:00.000Z', workType: 'Unknown' },
    }], { vehicle: {
      id: 'vehicle-expired-fallback', customerId: 'customer-expired-fallback', model: null,
      saleDate: null, registrationNumber: null,
      physicalVehicleId: 'physical-expired-fallback',
      physicalVehicle: { workshopVisits: [{
        id: 'expired-fallback-sale',
        visitDate: null,
        importedDetails: { saleDate: '2023-08-04T00:00:00.000Z', workType: 'Unknown' },
      }] },
      allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    } }),
    makeRow('expired-outside', 'expired-outside', [], { vehicle: {
      id: 'vehicle-expired-outside', customerId: 'customer-expired-outside', model: null,
      saleDate: new Date(2022, 7, 4), registrationNumber: null,
      physicalVehicleId: 'physical-expired-outside',
      physicalVehicle: { workshopVisits: [] },
      allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    } }),
    makeRow('outside', 'outside', [visit('2023-02-01', 'Paid Service')]),
    makeRow('duplicate-candidate', 'duplicate', [visit('2025-11-10', 'Paid Service')]),
    makeRow('duplicate-canonical', 'duplicate', [], { ownerUserId: 'owner', vehicle: null }),
    makeRow('other-team', 'other-team', [visit('2025-11-10', 'Paid Service')], { ccmId: 'ccm-b' }),
  ];
  const originalMaster = prisma.masterCallList.findMany;
  const originalUser = prisma.user.findMany;
  const calls = [];
  function matches(row, condition) {
    if (condition.AND) return condition.AND.every((entry) => matches(row, entry));
    if (condition.OR) return condition.OR.some((entry) => matches(row, entry));
    if (condition.ccmId && row.ccmId !== condition.ccmId) return false;
    if (condition.id?.gt && !(row.id > condition.id.gt)) return false;
    if (condition.vin?.in && !condition.vin.in.includes(row.vin)) return false;
    const vehicle = condition.vehicle?.is;
    if (vehicle && Object.hasOwn(vehicle, 'saleDate')) {
      if (vehicle.saleDate === null) {
        if (row.vehicle?.saleDate != null) return false;
      } else {
        const saleDate = row.vehicle?.saleDate;
        if (!saleDate
          || (vehicle.saleDate.gte && saleDate < vehicle.saleDate.gte)
          || (vehicle.saleDate.lt && saleDate >= vehicle.saleDate.lt)) return false;
      }
    }
    const some = vehicle?.physicalVehicle?.is?.workshopVisits?.some;
    if (some) {
      const visits = row.vehicle?.physicalVehicle?.workshopVisits || [];
      if (some.importedDetails) return visits.some(({ importedDetails }) => importedDetails?.saleDate != null);
      const ranges = some.OR ? some.OR.map(({ visitDate }) => visitDate) : [some.visitDate];
      return visits.some(({ visitDate }) => visitDate
        && ranges.some(({ gte, lt }) => (!gte || visitDate >= gte) && (!lt || visitDate < lt)));
    }
    return true;
  }
  prisma.user.findMany = async () => [];
  prisma.masterCallList.findMany = async (args) => {
    calls.push(args);
    const matching = rows.filter((row) => matches(row, args.where));
    matching.sort(args.orderBy.id === 'asc'
      ? (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      : (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    return matching.slice(0, args.take);
  };
  try {
    const where = { ccmId: 'ccm-a' };
    const user = { role: 'CCM', ccmId: 'ccm-a' };
    const lifecycleByRecord = new WeakMap();
    const records = await loadCallListRecords(where, now, user, { lifecycleByRecord });
    for (const record of records) {
      assert.deepEqual(lifecycleByRecord.get(record), getServiceLifecycle(record, now));
      assert.equal(Object.keys(record).includes('serviceLifecycle'), false);
    }
    const full = classifyDueCohorts(records, now);
    calls.length = 0;
    const narrowed = await loadDueCohorts(where, now, user);
    assert.deepEqual(narrowed, full);
    assert.deepEqual(narrowed.oneYear.map(({ id }) => id), ['expired-exact', 'expired-fallback', 'paid', 'post-free']);
    assert.deepEqual(narrowed.sixMonth.map(({ id }) => id), ['expired-six', 'six']);
    assert.deepEqual(calls[0].select, { id: true, vin: true });
    assert.ok(calls[1].where.AND[1].vin.in.includes('duplicate'));
    assert.ok(!calls[1].where.AND[1].vin.in.includes('outside'));
    assert.ok(!calls[1].where.AND[1].vin.in.includes('expired-outside'));
    assert.ok(!calls[1].where.AND[1].vin.in.includes('other-team'));
    for (const [window, key] of [['1y', 'oneYear'], ['6m', 'sixMonth']]) {
      calls.length = 0;
      const selected = await loadDueCohorts(where, now, user, { window });
      assert.deepEqual(selected[key], full[key]);
      const candidateRanges = calls[0].where.AND[1].OR[0].vehicle.is.physicalVehicle.is.workshopVisits.some.OR;
      assert.equal(candidateRanges.length, 1);
      assert.deepEqual(candidateRanges[0].visitDate, dueCohortServiceDateRanges(now)[key]);
    }
    await assert.rejects(loadDueCohorts(where, now, user, { window: 'invalid' }), /window must be/);
  } finally {
    prisma.masterCallList.findMany = originalMaster;
    prisma.user.findMany = originalUser;
  }
});

test('candidate IDs and VINs are batched without losing candidates at the boundary', async () => {
  const originalMaster = prisma.masterCallList.findMany;
  const candidateRows = Array.from({ length: 501 }, (_, index) => ({
    id: `row-${String(index).padStart(3, '0')}`,
    vin: `vin-${String(index).padStart(3, '0')}`,
  }));
  const candidateCalls = [];
  const detailChunks = [];
  prisma.masterCallList.findMany = async (args) => {
    if (args.select.vin === true && args.select.id === true && !args.select.vehicle) {
      candidateCalls.push(args);
      const after = args.where.AND.find((condition) => condition.id?.gt)?.id.gt;
      return candidateRows.filter((row) => !after || row.id > after).slice(0, args.take);
    }
    detailChunks.push(args.where.AND[1].vin.in);
    return [];
  };
  try {
    assert.deepEqual(await loadDueCohorts({ ccmId: 'ccm-a' }, new Date(2026, 10, 4), {
      role: 'CCM', ccmId: 'ccm-a',
    }), { oneYear: [], sixMonth: [] });
    assert.equal(candidateCalls.length, 2);
    assert.equal(candidateCalls[1].where.AND[2].id.gt, 'row-499');
    assert.deepEqual(detailChunks.map((chunk) => chunk.length), [500, 1]);
    assert.equal(detailChunks[1][0], 'vin-500');
    candidateCalls.length = 0;
    detailChunks.length = 0;
    await assert.rejects(loadDueCohorts({ ccmId: 'ccm-a' }, new Date(2026, 10, 4), {
      role: 'CCM', ccmId: 'ccm-a',
    }, { maxCandidateVins: 500 }), /exceeds maxCandidateVins/);
    assert.equal(candidateCalls.length, 2);
    assert.equal(detailChunks.length, 0);
    assert.deepEqual(await loadDueCohorts({ ccmId: 'ccm-a' }, new Date(2026, 10, 4), {
      role: 'CCM', ccmId: 'ccm-a',
    }, { maxCandidateVins: 501 }), { oneYear: [], sixMonth: [] });
    candidateCalls.length = 0;
    detailChunks.length = 0;
    await assert.rejects(loadDueCohorts({ ccmId: 'ccm-a' }, new Date(2026, 10, 4), {
      role: 'CCM', ccmId: 'ccm-a',
    }, { maxCandidateRows: 500 }), /exceeds maxCandidateRows/);
    assert.deepEqual(candidateCalls.map(({ take }) => take), [500, 1]);
    assert.equal(detailChunks.length, 0);
    assert.deepEqual(await loadDueCohorts({ ccmId: 'ccm-a' }, new Date(2026, 10, 4), {
      role: 'CCM', ccmId: 'ccm-a',
    }, { maxCandidateRows: 501 }), { oneYear: [], sixMonth: [] });
    await assert.rejects(loadDueCohorts({}, new Date(), null, { maxCandidateVins: 0 }), /positive safe integer/);
    await assert.rejects(loadDueCohorts({}, new Date(), null, { maxDueRecords: 1.5 }), /positive safe integer/);
    await assert.rejects(loadDueCohorts({}, new Date(), null, { maxCandidateRows: 0 }), /positive safe integer/);
    await assert.rejects(loadDueCohorts({}, new Date(), null, { maxDetailRowsPerChunk: 0 }), /positive safe integer/);
    await assert.rejects(loadCallListRecords({}, new Date(), null, { maxSourceRows: 0 }), /positive safe integer/);
    await assert.rejects(loadDueCohorts({}, new Date(), null, { maxVisitsPerVehicle: 0 }), /positive safe integer/);
    await assert.rejects(loadDueCohorts({}, new Date(), null, { maxVisitsPerChunk: Number.MAX_SAFE_INTEGER }), /positive safe integer/);
    await assert.rejects(loadCallListRecords({}, new Date(), null, { maxVisitsPerLoad: 0 }), /positive safe integer/);
  } finally {
    prisma.masterCallList.findMany = originalMaster;
  }
});

test('candidate budget counts distinct VINs rather than duplicate master rows', async () => {
  let detailQueries = 0;
  const db = { masterCallList: { findMany: async ({ select, where, take }) => {
    if (select.vehicle) {
      detailQueries += 1;
      return [];
    }
    const after = where.AND.find((condition) => condition.id?.gt)?.id.gt;
    return [{ id: 'a', vin: 'same' }, { id: 'b', vin: 'same' }]
      .filter((row) => !after || row.id > after).slice(0, take);
  } } };
  assert.deepEqual(await loadDueCohorts({}, new Date(), null, { db, maxCandidateVins: 1 }), {
    oneYear: [], sixMonth: [],
  });
  assert.equal(detailQueries, 1);
  await assert.rejects(loadDueCohorts({}, new Date(), null, { db, maxCandidateVins: 1, maxCandidateRows: 1 }), /maxCandidateRows/);
  assert.equal(detailQueries, 1);
  assert.deepEqual(await loadDueCohorts({}, new Date(), null, {
    db, maxCandidateVins: 1, maxCandidateRows: 2,
  }), { oneYear: [], sixMonth: [] });
  assert.equal(detailQueries, 2);
});

test('visit budget checks the extra visible visit and never returns a truncated cohort', async () => {
  const now = new Date(2026, 10, 4, 10);
  const visits = [new Date(2025, 10, 10), new Date(2024, 10, 10)].map((visitDate, index) => ({
    id: `visit-${index}`, visitDate, ccmId: null, importedDetails: { workType: 'Paid Service' },
  }));
  const row = {
    id: 'master', vin: 'vin', ccmId: 'team', ownerUserId: null, createdAt: new Date(2025, 0, 1),
    customerName: 'Test', mobileNumber: '', status: 'pending', registrationNumber: null,
    vehicle: {
      id: 'vehicle', customerId: 'customer', model: null, saleDate: null, registrationNumber: null,
      physicalVehicleId: 'physical', allocations: [], monthlyDataEntries: [], appointments: [],
      customer: { appointments: [] }, physicalVehicle: { workshopVisits: visits },
    },
  };
  const requestedTakes = [];
  const db = { masterCallList: { findMany: async ({ select }) => {
    if (!select.vehicle) return [{ id: row.id, vin: row.vin }];
    const take = select.vehicle.select.physicalVehicle.select.workshopVisits.take;
    requestedTakes.push(take);
    return [{ ...row, vehicle: { ...row.vehicle, physicalVehicle: { workshopVisits: visits.slice(0, take) } } }];
  } } };
  const expected = await loadDueCohorts({}, now, null, { db });
  assert.equal(expected.oneYear.length, 1);
  await assert.rejects(loadDueCohorts({}, now, null, { db, maxVisitsPerVehicle: 1 }), /maxVisitsPerVehicle/);
  assert.deepEqual(await loadDueCohorts({}, now, null, { db, maxVisitsPerVehicle: 2 }), expected);
  assert.deepEqual(requestedTakes, [undefined, 2, 3]);
});

test('cohorts retain full-scan ordering and details across multiple VIN chunks', async () => {
  const now = new Date(2026, 10, 4, 10);
  const originalMaster = prisma.masterCallList.findMany;
  const originalUser = prisma.user.findMany;
  const rows = Array.from({ length: 501 }, (_, index) => {
    const id = `row-${String(index).padStart(3, '0')}`;
    const vin = `vin-${String(index).padStart(3, '0')}`;
    const date = index % 3 === 0 ? new Date(2025, 10, 10)
      : index % 3 === 1 ? new Date(2026, 4, 10) : new Date(2024, 4, 10);
    return {
      id, vin, ccmId: 'ccm-a', ownerUserId: null, createdAt: new Date(1700000000000 + index),
      customerName: id, mobileNumber: '', status: 'pending', registrationNumber: null,
      vehicle: {
        id: `vehicle-${id}`, customerId: `customer-${id}`, model: null, saleDate: null,
        registrationNumber: null, physicalVehicleId: `physical-${id}`,
        physicalVehicle: { workshopVisits: [{
          id: `visit-${id}`, visitDate: date, ccmId: 'ccm-a', importedDetails: { workType: 'Paid Service' },
        }] },
        allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
      },
    };
  });
  let detailChunks = 0;
  prisma.user.findMany = async () => [];
  prisma.masterCallList.findMany = async (args) => {
    const conditions = args.where.AND || [args.where];
    if (!args.select.vehicle) {
      const after = conditions.find((condition) => condition.id?.gt)?.id.gt;
      return rows.filter((row) => !after || row.id > after).slice(0, args.take)
        .map(({ id, vin }) => ({ id, vin }));
    }
    const vinFilter = conditions.find((condition) => condition.vin?.in)?.vin.in;
    if (vinFilter && !conditions.some((condition) => condition.OR?.[0]?.createdAt)) detailChunks += 1;
    let matching = rows.filter((row) => !vinFilter || vinFilter.includes(row.vin));
    const cursor = conditions.find((condition) => condition.OR?.[0]?.createdAt);
    if (cursor) {
      const { createdAt, id } = cursor.OR[1];
      matching = matching.filter((row) => row.createdAt < createdAt
        || (row.createdAt.getTime() === createdAt.getTime() && row.id < id.lt));
    }
    return matching.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .slice(0, args.take);
  };
  try {
    const where = { ccmId: 'ccm-a' };
    const user = { role: 'CCM', ccmId: 'ccm-a' };
    const expected = classifyDueCohorts(await loadCallListRecords(where, now, user), now);
    const actual = await loadDueCohorts(where, now, user);
    assert.deepEqual(actual, expected);
    assert.equal(detailChunks, 2);
    assert.ok(actual.oneYear.some(({ id }) => id === 'row-498'));
    assert.ok(actual.sixMonth.some(({ id }) => id === 'row-499'));
    assert.equal(actual.oneYear.length + actual.sixMonth.length, 334);
    detailChunks = 0;
    await assert.rejects(loadDueCohorts(where, now, user, { maxDueRecords: 333 }), /exceeds maxDueRecords/);
    assert.equal(detailChunks, 1);
    detailChunks = 0;
    assert.deepEqual(await loadDueCohorts(where, now, user, {
      maxDueRecords: 334, maxCandidateVins: 501,
    }), expected);
    assert.equal(detailChunks, 2);
    await assert.rejects(loadDueCohorts(where, now, user, { maxDetailRowsPerChunk: 499 }), /maxSourceRows/);
    assert.deepEqual(await loadDueCohorts(where, now, user, { maxDetailRowsPerChunk: 500 }), expected);
    await assert.rejects(loadDueCohorts(where, now, user, { maxVisitsPerChunk: 499 }), /maxVisitsPerLoad/);
    assert.deepEqual(await loadDueCohorts(where, now, user, {
      maxVisitsPerVehicle: 1, maxVisitsPerChunk: 500,
    }), expected);
  } finally {
    prisma.masterCallList.findMany = originalMaster;
    prisma.user.findMany = originalUser;
  }
});

function dueRecords(count, distinctDueDates) {
  return Array.from({ length: count }, (_, index) => ({
    id: `rec-${String(index * 7919 % 10007).padStart(5, '0')}`,
    dueDate: new Date(2026, 11, 1 + (index % distinctDueDates)),
  })).sort(compareByDueDateThenId);
}

test('keyset pagination returns every record once, in order, even with many identical due dates', () => {
  const records = dueRecords(237, 9);
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = paginateByCursor(records, { limit: 50, cursor: cursor || { dueDate: new Date(0), id: '' } });
    seen.push(...page.records.map((record) => record.id));
    pages += 1;
    assert.equal(page.total, records.length);
    if (!page.hasMore) {
      assert.equal(page.nextCursor, null);
      break;
    }
    cursor = decodeDueCursor(page.nextCursor);
    assert.ok(cursor);
  }
  assert.equal(pages, 5);
  assert.deepEqual(seen, records.map((record) => record.id));
  assert.equal(new Set(seen).size, records.length);
});

test('keyset pages stay consistent when rows disappear or appear between requests', () => {
  const records = dueRecords(120, 6);
  const first = paginateByCursor(records, { limit: 50, cursor: { dueDate: new Date(0), id: '' } });
  const lastOfFirst = first.records.at(-1);
  // Remove the cursor row and earlier rows, and add a new row that sorts before the cursor.
  const changed = records.filter((record, index) => index > 10 && record.id !== lastOfFirst.id);
  changed.push({ id: 'rec-00000-new', dueDate: new Date(2026, 11, 1) });
  changed.sort(compareByDueDateThenId);
  const second = paginateByCursor(changed, { limit: 50, cursor: decodeDueCursor(first.nextCursor) });
  assert.ok(second.records.every((record) => compareByDueDateThenId(record, lastOfFirst) > 0));
  const expected = changed.filter((record) => compareByDueDateThenId(record, lastOfFirst) > 0).slice(0, 50);
  assert.deepEqual(second.records.map((record) => record.id), expected.map((record) => record.id));
});

test('cursors round-trip and invalid cursors are rejected', () => {
  const record = { id: 'rec-1', dueDate: new Date(2026, 5, 15) };
  const decoded = decodeDueCursor(encodeDueCursor(record));
  assert.equal(decoded.id, 'rec-1');
  assert.equal(decoded.dueDate.getTime(), record.dueDate.getTime());
  for (const bad of ['', 'not-base64!!', Buffer.from('{"a":1}').toString('base64url'), Buffer.from('["nope","x"]').toString('base64url'), Buffer.from('["2026-01-01T00:00:00.000Z",5]').toString('base64url')]) {
    assert.equal(decodeDueCursor(bad), null, bad);
  }
});
