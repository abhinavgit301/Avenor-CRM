import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import { getFreeServiceList, getWarrantyList, loadFreeServiceList, loadWarrantyList } from '../src/controllers/serviceListsController.js';
import { getVisibilityWhere } from '../src/controllers/recordsController.js';
import { workshopToday } from '../src/utils/workshopTime.js';

function mockResponse() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function masterRow(id, saleDate) {
  return {
    id: `record-${id}`,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ccmId: 'ccm-test',
    ownerUserId: null,
    customerName: `Customer ${id}`,
    mobileNumber: '1234567890',
    vin: `VIN-${id}`,
    status: 'pending',
    registrationNumber: null,
    vehicle: {
      id: `vehicle-${id}`,
      customerId: `customer-${id}`,
      model: 'Model',
      saleDate,
      registrationNumber: null,
      physicalVehicleId: `physical-${id}`,
      physicalVehicle: { workshopVisits: [] },
      allocations: [],
      monthlyDataEntries: [],
      appointments: [],
      customer: { appointments: [] },
    },
  };
}

function installPrismaMocks(t, rows, callLogs = []) {
  const calls = { master: [], callLog: [], followUp: [] };
  const originals = [
    ['masterCallList', 'findMany'],
    ['user', 'findMany'],
    ['callLog', 'findMany'],
    ['followUp', 'findMany'],
  ].map(([delegate, method]) => ({ target: prisma[delegate], method, original: prisma[delegate][method] }));
  prisma.masterCallList.findMany = async (args) => {
    calls.master.push(args);
    return [...rows];
  };
  prisma.user.findMany = async () => [];
  prisma.callLog.findMany = async (args) => {
    calls.callLog.push(args);
    const milestoneIds = args.where?.milestoneId?.in;
    if (milestoneIds) {
      return callLogs.filter((call) => milestoneIds.includes(call.milestoneId))
        .sort((left, right) => right.createdAt - left.createdAt);
    }
    const vehicleIds = args.where?.vehicleId?.in;
    return vehicleIds
      ? callLogs.filter((call) => vehicleIds.includes(call.vehicleId))
        .sort((left, right) => right.createdAt - left.createdAt)
      : [];
  };
  prisma.followUp.findMany = async (args) => {
    calls.followUp.push(args);
    return [];
  };
  t.after(() => {
    for (const { target, method, original } of originals) target[method] = original;
  });
  return calls;
}

function callableRows() {
  const today = workshopToday(new Date());
  const saleDate = new Date(today.getFullYear(), today.getMonth() - 35, 1);
  return [masterRow('1', saleDate), masterRow('2', saleDate), masterRow('3', saleDate)];
}

test('Warranty loads contact and follow-up details only for the requested page by default', async (t) => {
  const calls = installPrismaMocks(t, callableRows());
  const response = mockResponse();
  await getWarrantyList({
    user: { id: 'warranty-page-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { limit: '1', offset: '0' },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.records.length, 1);
  assert.deepEqual(calls.master[0].where.AND[0], getVisibilityWhere({ role: 'CCM', ccmId: 'ccm-test' }));
  assert.ok(calls.master.every(({ select }) => {
    const vehicleSelect = select?.vehicle?.select;
    if (!vehicleSelect) return true;
    if (Object.hasOwn(vehicleSelect, 'appointments')) return false;
    const customerSelect = vehicleSelect.customer?.select;
    return !customerSelect || !Object.hasOwn(customerSelect, 'appointments');
  }));
  assert.deepEqual(calls.callLog[0].where.vehicleId.in, ['vehicle-1', 'vehicle-2', 'vehicle-3']);
  assert.deepEqual(calls.followUp[0].where.vehicleId.in, [response.body.records[0].vehicleId]);
});

test('Warranty contact-status filtering reads call history across the candidate set', async (t) => {
  const calls = installPrismaMocks(t, callableRows());
  const response = mockResponse();
  await getWarrantyList({
    user: { id: 'warranty-status-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { limit: '1', offset: '0', contactStatus: 'Not contacted' },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls.master[0].where.AND[0], getVisibilityWhere({ role: 'CCM', ccmId: 'ccm-test' }));
  assert.deepEqual(calls.callLog[0].where.vehicleId.in, ['vehicle-1', 'vehicle-2', 'vehicle-3']);
  assert.deepEqual(calls.followUp[0].where.vehicleId.in, [response.body.records[0].vehicleId]);
});

test('Warranty navigation preserves filtered identities without loading display-only details', async (t) => {
  const calls = installPrismaMocks(t, callableRows());
  const user = { id: 'warranty-navigation', role: 'CCM', ccmId: 'ccm-test' };
  for (const query of [{}, { contactStatus: 'Not contacted', followUpStatus: 'notScheduled' }]) {
    const regular = mockResponse();
    await loadWarrantyList({ user, query }, regular);
    calls.callLog.length = 0;
    calls.followUp.length = 0;
    const navigation = mockResponse();
    await loadWarrantyList({ user, query }, navigation, prisma, { navigationOnly: true });
    const identities = (response) => response.body.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId }));
    assert.deepEqual(identities(navigation), identities(regular));
    assert.equal(calls.callLog.length, 1);
    assert.equal(calls.followUp.length, query.followUpStatus ? 1 : 0);
  }
});

test('Free Service navigation skips display-only details after applying follow-up filters', async (t) => {
  const today = workshopToday(new Date());
  const saleDate = new Date(today.getFullYear(), today.getMonth() - 2, today.getDate());
  const row = masterRow('free-navigation', saleDate);
  const calls = installPrismaMocks(t, [row]);
  const original = prisma.freeServiceMilestone.findMany;
  prisma.freeServiceMilestone.findMany = async () => [{
    id: 'free-navigation-milestone', vehicleId: row.vehicle.id, physicalVehicleId: row.vehicle.physicalVehicleId,
    milestone: 1, dueDate: today, status: 'pending',
  }];
  t.after(() => { prisma.freeServiceMilestone.findMany = original; });
  const user = { id: 'free-navigation', role: 'CCM', ccmId: 'ccm-test' };
  for (const query of [{}, { followUpStatus: 'notScheduled' }]) {
    calls.callLog.length = 0;
    calls.followUp.length = 0;
    const navigation = mockResponse();
    await loadFreeServiceList({ user, query }, navigation, { db: prisma, readOnly: true, navigationOnly: true });
    assert.ok(navigation.body.records.some(({ milestoneId }) => milestoneId === 'free-navigation-milestone'));
    assert.equal(calls.callLog.length, 1);
    assert.equal(calls.followUp.length, query.followUpStatus ? 1 : 0);
  }
});

test('Warranty status lookup batches large candidate sets and retains the team scope', async (t) => {
  const rows = callableRows();
  const base = rows[0].vehicle.saleDate;
  const many = Array.from({ length: 1001 }, (_, index) => masterRow(String(index), base));
  const calls = installPrismaMocks(t, many);
  prisma.masterCallList.findMany = async (args) => {
    calls.master.push(args);
    if (args.cursor) return [];
    return [...many];
  };
  const response = mockResponse();
  await getWarrantyList({
    user: { id: 'warranty-batching-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { limit: '1', contactStatus: 'Not contacted', followUpStatus: 'notScheduled' },
  }, response);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(calls.master[0].where.AND[0], getVisibilityWhere({ role: 'CCM', ccmId: 'ccm-test' }));
  assert.equal(response.body.total, 1001);
  assert.deepEqual(calls.callLog.map(({ where }) => where.vehicleId.in.length), [500, 500, 1]);
  assert.deepEqual(calls.followUp.map(({ where }) => where.vehicleId.in.length), [500, 500, 1]);
  assert.ok(calls.callLog.every(({ where }) => where.ccmId === 'ccm-test'
    && where.AND.some((condition) => condition.OR?.some((entry) => entry.callSource === 'SERVICE' && entry.callOrigin === 'PROFILE'))));
  assert.ok(calls.followUp.every(({ where }) => where.ccmId === 'ccm-test' && where.source === 'WARRANTY'));
});

test('Free Service status filtering scopes candidate reads and preserves the legacy empty-candidate fallback', async (t) => {
  const today = workshopToday(new Date());
  const saleDate = new Date(today.getFullYear(), today.getMonth() - 2, today.getDate());
  const row = masterRow('free', saleDate);
  const calls = installPrismaMocks(t, [row]);
  const originals = {
    transaction: prisma.$transaction,
    milestones: prisma.freeServiceMilestone.findMany,
    followUps: prisma.followUp.findMany,
    followUpFirst: prisma.followUp.findFirst,
  };
  t.after(() => {
    prisma.$transaction = originals.transaction;
    prisma.freeServiceMilestone.findMany = originals.milestones;
    prisma.followUp.findMany = originals.followUps;
    prisma.followUp.findFirst = originals.followUpFirst;
  });
  prisma.$transaction = async () => ({ changed: false });
  prisma.freeServiceMilestone.findMany = async () => [{
    id: 'milestone-free', vehicleId: row.vehicle.id, milestone: 1, dueDate: today, status: 'pending',
  }];
  const otherSourceFollowUp = { id: 'other-source', milestoneId: 'milestone-free', followUpAt: today };
  prisma.followUp.findMany = async (args) => {
    calls.followUp.push(args);
    return args.where.source === 'FREE_SERVICE' ? [] : [otherSourceFollowUp];
  };
  let hasUnrelated = true;
  prisma.followUp.findFirst = async (args) => {
    assert.equal(args.where.ccmId, 'ccm-test');
    assert.equal(args.where.source, 'FREE_SERVICE');
    return hasUnrelated ? { id: 'unrelated-free' } : null;
  };
  const request = async (id) => {
    const response = mockResponse();
    await getFreeServiceList({
      user: { id, role: 'CCM', ccmId: 'ccm-test' },
      query: { limit: '1', followUpStatus: 'notScheduled' },
    }, response);
    return response;
  };
  const unrelated = await request('free-unrelated-test');
  assert.equal(unrelated.body.records.length, 1);
  assert.deepEqual(calls.master[0].where.AND[0], getVisibilityWhere({ role: 'CCM', ccmId: 'ccm-test' }));
  assert.ok(calls.master.every(({ select }) => {
    const vehicleSelect = select?.vehicle?.select;
    if (!vehicleSelect) return true;
    if (Object.hasOwn(vehicleSelect, 'appointments')) return false;
    const customerSelect = vehicleSelect.customer?.select;
    return !customerSelect || !Object.hasOwn(customerSelect, 'appointments');
  }));
  assert.equal(unrelated.body.records[0].followUp, null);
  assert.deepEqual(calls.followUp[0].where.milestoneId.in, ['milestone-free']);
  assert.equal(calls.followUp.length, 1);

  hasUnrelated = false;
  calls.followUp.length = 0;
  const noFreeFollowUps = await request('free-empty-test');
  assert.equal(noFreeFollowUps.body.records.length, 1);
  assert.deepEqual(noFreeFollowUps.body.records[0].followUp, { id: otherSourceFollowUp.id, followUpAt: today });
  assert.equal(calls.followUp.length, 2);
});

test('expired incomplete vehicles no longer appear in the Free Service list', async (t) => {
  const today = workshopToday(new Date());
  const expiredSaleDate = new Date(today.getFullYear() - 4, today.getMonth(), 1);
  const calls = installPrismaMocks(t, [masterRow('expired', expiredSaleDate)]);
  const response = mockResponse();

  await getFreeServiceList({
    user: { id: 'expired-free-list-test', role: 'CCM', ccmId: 'ccm-test' },
    query: {},
  }, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.records, []);
  assert.equal(calls.master.length, 1);
});

test('Free Service call status requires an answered attempt for that milestone', async (t) => {
  const today = workshopToday(new Date());
  const saleDate = new Date(today.getFullYear(), today.getMonth() - 2, today.getDate());
  const row = masterRow('call-status', saleDate);
  const callLogs = [
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-1', outcome: 'NO_RESPONSE', createdAt: new Date('2026-12-01T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-1', outcome: 'WRONG_NUMBER', createdAt: new Date('2026-12-02T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-2', outcome: 'CONTACTED', createdAt: new Date('2026-12-01T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-2', outcome: 'NO_RESPONSE', createdAt: new Date('2026-12-02T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-3', outcome: 'ALREADY_SERVICED', createdAt: new Date('2026-12-01T10:00:00Z') },
    { vehicleId: 'another-vehicle', milestoneId: 'milestone-1', outcome: 'CONTACTED', createdAt: new Date('2026-12-03T10:00:00Z') },
  ];
  const calls = installPrismaMocks(t, [row], callLogs);
  const originals = {
    transaction: prisma.$transaction,
    milestones: prisma.freeServiceMilestone.findMany,
  };
  t.after(() => {
    prisma.$transaction = originals.transaction;
    prisma.freeServiceMilestone.findMany = originals.milestones;
  });
  prisma.$transaction = async () => ({ changed: false });
  const milestones = [1, 2, 3].map((milestone) => ({
    id: `milestone-${milestone}`,
    vehicleId: row.vehicle.id,
    milestone,
    dueDate: today,
    status: 'pending',
  }));
  prisma.freeServiceMilestone.findMany = async () => milestones;
  const response = mockResponse();

  await getFreeServiceList({
    user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' },
    query: {},
  }, response);

  const byMilestone = new Map(response.body.records.map((record) => [record.milestone, record]));
  assert.equal(byMilestone.get(1).callStatus, 'Not contacted');
  assert.equal(response.body.records[0].milestone, 1); // Not contacted sorts to the top before Contacted/Called
  assert.equal(byMilestone.get(1).lastCall.outcome, 'WRONG_NUMBER');
  assert.equal(byMilestone.get(2).callStatus, 'Contacted');
  assert.equal(byMilestone.get(2).lastCall.outcome, 'NO_RESPONSE');
  assert.equal(byMilestone.get(3).callStatus, 'Already serviced');
  assert.equal(byMilestone.get(3).lastCall.outcome, 'ALREADY_SERVICED');
  assert.ok(milestones.every((milestone) => milestone.status === 'pending'));
  assert.ok(calls.callLog[0].where.milestoneId.in.includes('milestone-1'));
  assert.deepEqual(calls.callLog[0].where.callSource, { in: ['FREE_SERVICE', 'SERVICE'] });
  callLogs.push({ vehicleId: row.vehicle.id, milestoneId: 'milestone-1', outcome: 'ALREADY_SERVICED', createdAt: new Date('2026-12-03T10:00:00Z') });
  const refreshed = mockResponse();
  await getFreeServiceList({
    user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { fresh: '1' },
  }, refreshed);
  assert.equal(refreshed.body.records.find((record) => record.milestone === 1).callStatus, 'Already serviced');
  const normal = mockResponse();
  await getFreeServiceList({
    user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' },
    query: {},
  }, normal);
  assert.equal(normal.body.records.find((record) => record.milestone === 1).callStatus, 'Already serviced');
  callLogs.push(
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-1', outcome: 'APPOINTMENT_SET', createdAt: new Date('2026-12-04T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-1', outcome: 'NO_RESPONSE', createdAt: new Date('2026-12-05T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-2', outcome: 'FOLLOW_UP_LATER', createdAt: new Date('2026-12-04T10:00:00Z') },
  );
  const arranged = mockResponse();
  await getFreeServiceList({ user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' }, query: {} }, arranged);
  assert.equal(arranged.body.records.find((record) => record.milestone === 1).callStatus, 'Appointment');
  assert.equal(arranged.body.records.find((record) => record.milestone === 1).lastCall.outcome, 'NO_RESPONSE');
  assert.equal(arranged.body.records.find((record) => record.milestone === 2).callStatus, 'Follow-up');
  callLogs.push(
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-1', outcome: 'CONTACTED', createdAt: new Date('2026-12-06T10:00:00Z') },
    { vehicleId: row.vehicle.id, milestoneId: 'milestone-2', outcome: 'CALLBACK', createdAt: new Date('2026-12-06T10:00:00Z') },
  );
  const later = mockResponse();
  await getFreeServiceList({ user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' }, query: {} }, later);
  assert.equal(later.body.records.find((record) => record.milestone === 1).callStatus, 'Contacted');
  assert.equal(later.body.records.find((record) => record.milestone === 2).callStatus, 'Follow-up');

  const followUpOnly = mockResponse();
  await getFreeServiceList({
    user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { contactStatus: 'Follow-up' },
  }, followUpOnly);
  assert.deepEqual(followUpOnly.body.records.map((r) => r.milestone), [2]);

  const invalidStatus = mockResponse();
  await getFreeServiceList({
    user: { id: 'free-call-status-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { contactStatus: 'Invalid status' },
  }, invalidStatus);
  assert.equal(invalidStatus.statusCode, 400);
});

test('getFreeServiceList and getWarrantyList return full-list statusCounts when paginated', async (t) => {
  const today = workshopToday(new Date());
  const freeRow = masterRow('fs-1', new Date(today.getFullYear(), today.getMonth() - 2, today.getDate()));
  const milestones = [1, 2, 3].map((milestone) => ({
    id: `fs-milestone-${milestone}`,
    vehicleId: freeRow.vehicle.id,
    milestone,
    dueDate: today,
    status: 'pending',
    serviceCompletedAt: null,
  }));
  const freeCalls = [
    { vehicleId: freeRow.vehicle.id, milestoneId: 'fs-milestone-2', outcome: 'FOLLOW_UP_LATER', createdAt: new Date('2026-12-04T10:00:00Z') },
    { vehicleId: freeRow.vehicle.id, milestoneId: 'fs-milestone-3', outcome: 'ALREADY_SERVICED', createdAt: new Date('2026-12-04T10:00:00Z') },
  ];
  installPrismaMocks(t, [freeRow], freeCalls);
  const originalTransaction = prisma.$transaction;
  const originalMilestones = prisma.freeServiceMilestone.findMany;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.freeServiceMilestone.findMany = originalMilestones;
  });
  prisma.$transaction = async () => ({ changed: false });
  prisma.freeServiceMilestone.findMany = async () => milestones;
  const freeResponse = mockResponse();
  await getFreeServiceList({
    user: { id: 'free-status-counts-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { page: '1', limit: '1' },
  }, freeResponse);
  assert.equal(freeResponse.statusCode, 200);
  assert.equal(freeResponse.body.records.length, 1);
  assert.equal(freeResponse.body.total, 3);
  assert.deepEqual(freeResponse.body.statusCounts, {
    pending: 1,
    followUp: 1,
    contacted: 0,
    serviced: 1,
  });

  const warrantyRows = callableRows();
  const warrantyCalls = [
    { vehicleId: warrantyRows[1].vehicle.id, outcome: 'FOLLOW_UP_LATER', createdAt: new Date('2026-12-04T10:00:00Z'), callSource: 'WARRANTY', callOrigin: 'WARRANTY' },
    { vehicleId: warrantyRows[2].vehicle.id, outcome: 'CONTACTED', createdAt: new Date('2026-12-04T10:00:00Z'), callSource: 'WARRANTY', callOrigin: 'WARRANTY' },
  ];
  installPrismaMocks(t, warrantyRows, warrantyCalls);
  const warrantyResponse = mockResponse();
  await getWarrantyList({
    user: { id: 'warranty-status-counts-test', role: 'CCM', ccmId: 'ccm-test' },
    query: { page: '1', limit: '1' },
  }, warrantyResponse);
  assert.equal(warrantyResponse.statusCode, 200);
  assert.equal(warrantyResponse.body.records.length, 1);
  assert.equal(warrantyResponse.body.total, 3);
  assert.deepEqual(warrantyResponse.body.statusCounts, {
    pending: 1,
    followUp: 1,
    contacted: 1,
    serviced: 0,
  });
});
