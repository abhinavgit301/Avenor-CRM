import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/config/prisma.js';
import { clearWorkshopPerformanceCache, getWorkshopPerformance, queryWorkshopReportsData } from '../src/controllers/workshopPerformanceController.js';
import { getWorkshopServicePerformance } from '../src/controllers/workshopServicePerformanceController.js';
import { getVehicleLifecycle } from '../src/controllers/vehicleLifecycleController.js';

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function replace(t, obj, key, fn) {
  const original = obj[key];
  obj[key] = fn;
  t.after(() => { obj[key] = original; });
}

test('Phase 1: getWorkshopPerformance enforces Franchise/Workshop/CCM isolation and isolates reportCache keys', async (t) => {
  clearWorkshopPerformanceCache();
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ws-ws-a', 'ccm-a1'] };
  const ccmA = { id: 'ccm-a', role: 'CCM', ccmId: 'ccm-a1', workshopId: 'ws-a', allowedCcmIds: ['ws-ws-a', 'ccm-a1'] };

  replace(t, prisma.franchise, 'findUnique', async ({ where }) => (
    where.id === 'f-1' ? { id: 'f-1', name: 'Franchise 1', status: 'active' } : null
  ));
  replace(t, prisma.workshop, 'findUnique', async ({ where }) => {
    if (where.id === 'ws-a') return { id: 'ws-a', name: 'WS A', franchiseId: 'f-1', gmUserId: 'gm-a', operationalCcmId: 'ws-ws-a', status: 'active' };
    if (where.id === 'ws-b') return { id: 'ws-b', name: 'WS B', franchiseId: 'f-1', gmUserId: 'gm-b', operationalCcmId: 'ws-ws-b', status: 'active' };
    return null;
  });
  replace(t, prisma.workshop, 'findMany', async ({ where = {} } = {}) => {
    if (where.gmUserId === 'gm-a') return [{ id: 'ws-a', name: 'WS A', operationalCcmId: 'ws-ws-a' }];
    return [
      { id: 'ws-a', name: 'WS A', gmUserId: 'gm-a', operationalCcmId: 'ws-ws-a', status: 'active' },
      { id: 'ws-b', name: 'WS B', gmUserId: 'gm-b', operationalCcmId: 'ws-ws-b', status: 'active' },
    ];
  });
  replace(t, prisma.user, 'findMany', async () => []);
  replace(t, prisma.deletedUserIdentity, 'findMany', async () => []);
  replace(t, prisma.callLog, 'findMany', async ({ where }) => {
    const raw = JSON.stringify(where);
    if (raw.includes('ws-ws-b')) return [{ createdById: null, createdByIdSnapshot: null, customerId: 'c-b', ccmId: 'ws-ws-b', outcome: 'CONTACTED', createdAt: new Date('2026-06-10T10:00:00Z') }];
    return [{ createdById: null, createdByIdSnapshot: null, customerId: 'c-a', ccmId: 'ws-ws-a', outcome: 'CONTACTED', createdAt: new Date('2026-06-10T10:00:00Z') }];
  });
  replace(t, prisma.appointment, 'findMany', async () => []);
  replace(t, prisma.masterCallList, 'findMany', async () => []);
  replace(t, prisma.masterCallList, 'groupBy', async () => []);

  // GM denied franchiseId filter and cross-GM workshopId
  const gmFranchiseRes = mockRes();
  await getWorkshopPerformance({ user: gmA, query: { year: '2026', month: '6', franchiseId: 'f-1' } }, gmFranchiseRes);
  assert.equal(gmFranchiseRes.statusCode, 403);

  const gmCrossWsRes = mockRes();
  await getWorkshopPerformance({ user: gmA, query: { year: '2026', month: '6', workshopId: 'ws-b' } }, gmCrossWsRes);
  assert.equal(gmCrossWsRes.statusCode, 403);

  // CCM allowed own Workshop & sibling/ws-<id> partition, denied other Workshop/CCM
  const ccmOwnRes = mockRes();
  await getWorkshopPerformance({ user: ccmA, query: { year: '2026', month: '6', ccmId: 'ws-ws-a' } }, ccmOwnRes);
  assert.equal(ccmOwnRes.statusCode, 200);
  assert.equal(ccmOwnRes.body.totals.calls, 1);

  const ccmCrossRes = mockRes();
  await getWorkshopPerformance({ user: ccmA, query: { year: '2026', month: '6', workshopId: 'ws-b' } }, ccmCrossRes);
  assert.equal(ccmCrossRes.statusCode, 403);

  // Admin cache keys isolate ws-a vs ws-b vs franchise
  const adminWsARes = mockRes();
  await getWorkshopPerformance({ user: { id: 'admin-1', role: 'ADMIN' }, query: { year: '2026', month: '6', workshopId: 'ws-a' } }, adminWsARes);
  assert.equal(adminWsARes.statusCode, 200);
  assert.equal(adminWsARes.body.scope.name, 'WS A');

  const adminWsBRes = mockRes();
  await getWorkshopPerformance({ user: { id: 'admin-1', role: 'ADMIN' }, query: { year: '2026', month: '6', workshopId: 'ws-b' } }, adminWsBRes);
  assert.equal(adminWsBRes.statusCode, 200);
  assert.equal(adminWsBRes.body.scope.name, 'WS B');
});

test('Phase 1: getWorkshopServicePerformance and getVehicleLifecycle support workshopId, franchiseId, and ws-<id>/archived labels', async (t) => {
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ws-ws-a'] };
  const ccmA = { id: 'ccm-a', role: 'CCM', ccmId: 'ccm-a1', workshopId: 'ws-a', allowedCcmIds: ['ws-ws-a', 'ccm-a1'] };

  replace(t, prisma.franchise, 'findUnique', async ({ where }) => (
    where.id === 'f-1' ? { id: 'f-1', name: 'Franchise 1', status: 'active' } : null
  ));
  replace(t, prisma.workshop, 'findUnique', async ({ where }) => (
    where.id === 'ws-b'
      ? { id: 'ws-b', name: 'WS B', franchiseId: 'f-1', gmUserId: 'gm-b', operationalCcmId: 'ws-ws-b', status: 'active' }
      : null
  ));

  const svcDenied = mockRes();
  await getWorkshopServicePerformance({
    user: gmA,
    query: { startMonth: '2026-06', endMonth: '2026-06', serviceType: 'All', franchiseId: 'f-1' },
  }, svcDenied);
  assert.equal(svcDenied.statusCode, 403);

  const lcDenied = mockRes();
  await getVehicleLifecycle({
    user: gmA,
    query: { workshopId: 'ws-b' },
  }, lcDenied);
  assert.equal(lcDenied.statusCode, 403);

  replace(t, prisma.vehicle, 'count', async () => 0);
  replace(t, prisma.vehicle, 'findMany', async () => []);
  replace(t, prisma.vehicle, 'groupBy', async () => []);
  replace(t, prisma.vehicleOwnershipHistory, 'count', async () => 0);
  replace(t, prisma.vehicleDeactivationTicket, 'groupBy', async () => []);
  replace(t, prisma.vehicleDeactivationTicket, 'count', async () => 1);
  replace(t, prisma.vehicleDeactivationTicket, 'findMany', async (args = {}) => (args.take ? [{
    id: 't-1',
    ticketNumber: 1,
    ticketCode: 'T-1',
    vehicleId: 'v-1',
    physicalVehicleId: 'pv-1',
    customerId: 'cust-1',
    newCustomerId: null,
    customerNameSnapshot: 'Cust',
    customerMobileSnapshot: '999',
    registrationSnapshot: 'KA01',
    vinSnapshot: 'VIN1',
    createdById: 'u-1',
    createdByNameSnapshot: 'CRE',
    submittedCcmId: 'ws-ws-a',
    reason: 'CAR_SCRAPPED',
    reportedSaleDate: null,
    effectiveDate: null,
    status: 'ACCEPTED',
    transferStatus: 'NOT_APPLICABLE',
    decisionAt: new Date('2026-06-10T10:00:00Z'),
    decisionByNameSnapshot: 'Admin',
    confirmedAt: null,
    confirmedByNameSnapshot: null,
    reversedAt: null,
    reversedByNameSnapshot: null,
    correctionReason: null,
    createdAt: new Date('2026-06-09T10:00:00Z'),
    newCustomer: null,
    vehicle: { status: 'INACTIVE', ccmId: 'ws-ws-a', deactivatedAt: new Date(), deactivatedReason: 'CAR_SCRAPPED', transferStatus: 'NOT_APPLICABLE' },
  }] : []));
  replace(t, prisma.user, 'findMany', async () => []);
  replace(t, prisma.deletedUserIdentity, 'findMany', async () => []);
  replace(t, prisma.workshop, 'findMany', async () => [{ operationalCcmId: 'ws-ws-a', name: 'Zero CCM WS A' }]);

  const lcRes = mockRes();
  await getVehicleLifecycle({ user: ccmA, query: { year: '2026', month: '6' } }, lcRes);
  assert.equal(lcRes.statusCode, 200);
  assert.equal(lcRes.body.records[0].submittedCcmName, 'Zero CCM WS A');
});

test('Phase 1: queryWorkshopReportsData supports 0-CCM ws-<id> partition with 0 users', async () => {
  const fakeDb = {
    user: { findMany: async () => [] },
    deletedUserIdentity: { findMany: async () => [] },
    callLog: { findMany: async () => [{ createdById: null, createdByIdSnapshot: null, customerId: 'c1', ccmId: 'ws-ws-zero', outcome: 'CONTACTED', createdAt: new Date('2026-06-10T10:00:00Z') }] },
    appointment: { findMany: async () => [] },
    masterCallList: { findMany: async () => [], groupBy: async () => [] },
  };
  const data = await queryWorkshopReportsData({
    year: 2026,
    month: 6,
    ccmId: 'ws-ws-zero',
    allowedCcmIds: ['ws-ws-zero'],
    scopeName: 'Zero WS',
  }, fakeDb);
  assert.equal(data.error, undefined);
  assert.equal(data.scope.name, 'Zero WS');
  assert.equal(data.totals.calls, 1);
});

test('Audit regression: queryWorkshopReportsData excludes inconsistent CREs from reportUsers and creId filters', async () => {
  const fakeDb = {
    user: {
      findMany: async () => [
        { id: 'cre-valid', name: 'Valid CRE', role: 'CRE', ccmId: 'ccm-a1', workshopId: 'ws-a' },
        { id: 'cre-inconsistent', name: 'Inconsistent CRE', role: 'CRE', ccmId: 'ccm-a1', workshopId: 'ws-b' },
      ],
    },
    deletedUserIdentity: { findMany: async () => [] },
    callLog: { findMany: async () => [] },
    appointment: { findMany: async () => [] },
    masterCallList: { findMany: async () => [], groupBy: async () => [] },
  };
  const data = await queryWorkshopReportsData({
    year: 2026,
    month: 6,
    creId: 'cre-inconsistent',
    allowedCcmIds: ['ccm-a1', 'ws-ws-a'],
    allowedWorkshopIds: ['ws-a'],
    scopeName: 'WS A',
  }, fakeDb);
  assert.equal(data.error, 'CRE not found.');
});

test('CCM and CRE comparison breakdown attributes calls and appointments per individual member instead of repeating team total', async () => {
  const fakeDb = {
    user: {
      findMany: async () => [
        { id: 'u-ccm', name: 'CCM One', role: 'CCM', ccmId: 'ccm-1', workshopId: 'ws-1' },
        { id: 'u-cre-1', name: 'CRE One', role: 'CRE', ccmId: 'ccm-1', workshopId: 'ws-1' },
        { id: 'u-cre-2', name: 'CRE Two', role: 'CRE', ccmId: 'ccm-1', workshopId: 'ws-1' },
      ],
    },
    deletedUserIdentity: { findMany: async () => [] },
    callLog: {
      findMany: async () => [
        { createdById: 'u-ccm', createdByIdSnapshot: null, customerId: 'c1', ccmId: 'ccm-1', outcome: 'FOLLOW_UP', createdAt: new Date('2026-06-10T06:00:00Z') },
        { createdById: 'u-cre-1', createdByIdSnapshot: null, customerId: 'c2', ccmId: 'ccm-1', outcome: 'APPOINTMENT_SET', createdAt: new Date('2026-06-10T07:00:00Z') },
        { createdById: 'u-cre-1', createdByIdSnapshot: null, customerId: 'c3', ccmId: 'ccm-1', outcome: 'FOLLOW_UP', createdAt: new Date('2026-06-10T08:00:00Z') },
        { createdById: 'u-cre-2', createdByIdSnapshot: null, customerId: 'c4', ccmId: 'ccm-1', outcome: 'FOLLOW_UP', createdAt: new Date('2026-06-10T09:00:00Z') },
      ],
    },
    appointment: {
      findMany: async () => [
        { createdById: 'u-cre-1', createdByIdSnapshot: null, ccmId: 'ccm-1', createdAt: new Date('2026-06-11T06:00:00Z') },
      ],
    },
    masterCallList: { findMany: async () => [], groupBy: async () => [] },
  };
  const data = await queryWorkshopReportsData({
    year: 2026,
    month: 6,
    ccmId: 'ccm-1',
    allowedCcmIds: ['ccm-1'],
    scopeName: 'CCM One',
  }, fakeDb);
  assert.equal(data.totals.calls, 4);
  assert.equal(data.totals.appointmentsBooked, 1);
  const byId = new Map(data.breakdown.map((b) => [b.id, b]));
  assert.equal(byId.get('u-ccm').calls, 1);
  assert.equal(byId.get('u-cre-1').calls, 2);
  assert.equal(byId.get('u-cre-1').appointmentsBooked, 1);
  assert.equal(byId.get('u-cre-2').calls, 1);
  assert.equal(byId.get('u-cre-2').appointmentsBooked, 0);
});
