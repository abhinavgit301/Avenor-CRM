import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/config/prisma.js';
import {
  resolveGmCcmIds,
  assertGmCcmAccess,
  assertGmCreAccess,
  resolvePeerGmCcmIdsForCcm,
} from '../src/utils/gmScope.js';
import {
  getVisibilityWhere,
  operationalReadScope,
  resolveMasterCallListVisibility,
} from '../src/controllers/recordsController.js';
import { appointmentVisibilityWhere } from '../src/utils/appointmentAccess.js';
import { workshopVisitVisibilityWhere } from '../src/utils/creAccess.js';
import { canAccessRecord } from '../src/utils/roleAccess.js';
import { followUpVisibility } from '../src/controllers/callWorkflowController.js';
import { buildMasterCallListPageSql } from '../src/utils/masterCallListSql.js';
import { listTeams } from '../src/controllers/userController.js';
import { createCustomer } from '../src/controllers/customerController.js';
import { createAllocation, listAllocations } from '../src/controllers/allocationController.js';
import { resolveImportTargetCcm, getImportHistory } from '../src/controllers/importController.js';
import {
  clearWorkshopPerformanceCache,
  getWorkshopPerformance,
  queryWorkshopReportsData,
} from '../src/controllers/workshopPerformanceController.js';
import { getWorkshopServicePerformance } from '../src/controllers/workshopServicePerformanceController.js';
import { getVehicleLifecycle } from '../src/controllers/vehicleLifecycleController.js';
import { exportReportsPdf, exportWorkshopPerformancePdf } from '../src/controllers/pdfExportController.js';
import { listPendingOwnershipTransfers } from '../src/controllers/deactivationController.js';
import {
  confirmRoImportOwnershipHandler,
  lookupCustomersByMobileHandler,
  rejectRoImportOwnershipHandler,
  reverseDeactivationTicketHandler,
} from '../src/services/ownershipTransferService.js';
import { listAuditLogs } from '../src/controllers/auditLogController.js';

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function replace(t, obj, key, fn) {
  const original = obj[key];
  obj[key] = fn;
  t.after(() => { obj[key] = original; });
}

test('gmScope helpers resolve only active assigned CCMs and never fall back to gmId: null', async () => {
  const queries = [];
  const fakeDb = {
    user: {
      findMany: async (args) => {
        queries.push(args);
        if (args.where.gmId === 'gm-a') return [{ ccmId: 'ccm-a1' }, { ccmId: 'ccm-a2' }];
        return [];
      },
      findFirst: async (args) => {
        if (args.where.id === 'cre-b') return null;
        if (args.where.id === 'cre-a') return { id: 'cre-a', ccmId: 'ccm-a1' };
        if (args.where.ccmId === 'ccm-a1') return { gmId: 'gm-a' };
        return null;
      },
    },
  };

  const ccmIdsA = await resolveGmCcmIds({ id: 'gm-a', role: 'GM' }, fakeDb);
  assert.deepEqual(ccmIdsA, ['ccm-a1', 'ccm-a2']);
  assert.equal(queries[0].where.gmId, 'gm-a');
  assert.equal(queries[0].where.OR, undefined);

  const ccmIdsEmpty = await resolveGmCcmIds({ id: 'gm-empty', role: 'GM' }, fakeDb);
  assert.deepEqual(ccmIdsEmpty, []);

  const deniedCcm = await assertGmCcmAccess({ id: 'gm-a', role: 'GM' }, 'ccm-b1', fakeDb);
  assert.equal(deniedCcm.allowed, false);

  const allowedCcm = await assertGmCcmAccess({ id: 'gm-a', role: 'GM' }, 'ccm-a1', fakeDb);
  assert.equal(allowedCcm.allowed, true);

  const deniedCre = await assertGmCreAccess({ id: 'gm-a', role: 'GM' }, 'cre-b', ['ccm-a1'], fakeDb);
  assert.equal(deniedCre.allowed, false);

  const allowedCre = await assertGmCreAccess({ id: 'gm-a', role: 'GM' }, 'cre-a', ['ccm-a1'], fakeDb);
  assert.equal(allowedCre.allowed, true);

  const peers = await resolvePeerGmCcmIdsForCcm(fakeDb, 'ccm-a1');
  assert.deepEqual(peers, ['ccm-a1', 'ccm-a2']);
});

test('synchronous visibility helpers scope GM to allowedCcmIds and fail closed when empty', () => {
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ccm-a1'] };
  const gmEmpty = { id: 'gm-empty', role: 'GM', allowedCcmIds: [] };
  const gmUnresolved = { id: 'gm-raw', role: 'GM' };

  assert.deepEqual(getVisibilityWhere(gmEmpty), { id: 'no-access' });
  assert.deepEqual(getVisibilityWhere(gmUnresolved), { id: 'no-access' });
  assert.deepEqual(getVisibilityWhere(gmA).ccmId, { in: ['ccm-a1'] });

  const scopeEmpty = operationalReadScope(gmEmpty);
  assert.deepEqual(scopeEmpty.customer, { id: 'no-access' });
  assert.deepEqual(scopeEmpty.vehicle, { id: 'no-access' });
  assert.deepEqual(scopeEmpty.allocation, { id: 'no-access' });

  const scopeA = operationalReadScope(gmA);
  assert.deepEqual(scopeA.vehicle, { ccmId: { in: ['ccm-a1'] } });
  assert.deepEqual(scopeA.importBatch, { ccmId: { in: ['ccm-a1'] } });
  assert.deepEqual(scopeA.vinConflict, { targetCcmId: { in: ['ccm-a1'] } });

  assert.deepEqual(appointmentVisibilityWhere(gmEmpty), { id: 'no-access' });
  assert.deepEqual(appointmentVisibilityWhere(gmA).ccmId, { in: ['ccm-a1'] });

  assert.deepEqual(workshopVisitVisibilityWhere(gmEmpty), { id: 'no-access' });
  assert.deepEqual(workshopVisitVisibilityWhere(gmA), {
    physicalVehicle: { is: { vehicles: { some: { ccmId: { in: ['ccm-a1'] } } } } },
  });

  assert.deepEqual(followUpVisibility(gmEmpty), { id: 'no-access' });
  assert.deepEqual(followUpVisibility(gmA).ccmId, { in: ['ccm-a1'] });

  assert.equal(canAccessRecord(gmA, { ccmId: 'ccm-a1' }), true);
  assert.equal(canAccessRecord(gmA, { ccmId: 'ccm-b1' }), false);
  assert.equal(canAccessRecord(gmEmpty, { ccmId: 'ccm-a1' }), false);
});

test('resolveMasterCallListVisibility and masterCallListSql exclude gmId: null and block other GMs', async () => {
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ccm-a1'] };
  const denied = await resolveMasterCallListVisibility(gmA, 'ccm-b1');
  assert.ok(denied.error);

  const allowed = await resolveMasterCallListVisibility(gmA, 'ccm-a1');
  assert.deepEqual(allowed, { where: { ccmId: 'ccm-a1' } });

  const empty = await resolveMasterCallListVisibility({ id: 'gm-empty', role: 'GM', allowedCcmIds: [] }, '');
  assert.deepEqual(empty, { where: { id: 'no-access' } });

  const { text: sql } = buildMasterCallListPageSql({
    user: gmA,
    requestedCcmId: '',
    filters: { dueCategory: 'allDue' },
    options: { strictVisibility: true },
    timezone: 'Asia/Kolkata',
    now: new Date('2026-06-15T10:00:00Z'),
  });
  assert.ok(!sql.includes('gmId" IS NULL'), 'SQL must not include OR u."gmId" IS NULL');
  assert.ok(sql.includes('x."ccmId" IN (SELECT u."ccmId"'));
});

test('listTeams strictly scopes gms, ccms, cres, and freeServiceCres for GM', async (t) => {
  const queries = [];
  replace(t, prisma.user, 'findMany', async ({ where }) => {
    queries.push(where);
    if (where.role === 'CCM') return [{ id: 'c1', name: 'CCM A', ccmId: 'ccm-a1', gmId: 'gm-a' }];
    if (where.role === 'GM') return [{ id: 'gm-a', name: 'GM A' }];
    return [];
  });
  const res = mockRes();
  await listTeams({ user: { id: 'gm-a', role: 'GM' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(queries[0].gmId, 'gm-a');
  assert.equal(queries[0].OR, undefined);
  assert.equal(queries[1].id, 'gm-a');
  assert.deepEqual(queries[2].ccmId, { in: ['ccm-a1'] });
  assert.deepEqual(queries[3].ccmId, { in: ['ccm-a1'] });
});

test('createCustomer, createAllocation, listAllocations, and imports enforce GM team boundaries', async (t) => {
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ccm-a1'] };

  const custRes = mockRes();
  await createCustomer({
    user: gmA,
    body: {
      fullName: 'Test Customer',
      mobileNumber: '9876543210',
      ccmId: 'ccm-b1',
      vehicles: [{ vin: 'VIN12345678901234', registrationNumber: 'KA01AB1234' }],
    },
  }, custRes);
  assert.equal(custRes.statusCode, 403);

  replace(t, prisma.vehicle, 'findUnique', async () => ({
    id: 'v-b1',
    vin: 'VIN12345678901234',
    registrationNumber: 'KA01AB1234',
    ccmId: 'ccm-b1',
    customer: { ccmId: 'ccm-b1', fullName: 'B', mobileNumber: '9876543210' },
  }));
  const allocRes = mockRes();
  await createAllocation({
    user: gmA,
    body: { vehicleId: 'v-b1', creId: 'cre-b1', serviceType: 'Service' },
  }, allocRes);
  assert.equal(allocRes.statusCode, 403);

  let allocWhere;
  replace(t, prisma.allocation, 'findMany', async ({ where }) => {
    allocWhere = where;
    return [];
  });
  const listAllocRes = mockRes();
  await listAllocations({ user: gmA }, listAllocRes);
  assert.equal(listAllocRes.statusCode, 200);
  assert.deepEqual(allocWhere, { ccmId: { in: ['ccm-a1'] } });

  replace(t, prisma.user, 'findFirst', async ({ where }) => {
    if (where.gmId === 'gm-a' && where.ccmId === 'ccm-a1') return { ccmId: 'ccm-a1' };
    return null;
  });
  const importDenied = await resolveImportTargetCcm(gmA, ['ccm-b1'], prisma);
  assert.ok(importDenied.error);
  const importAllowed = await resolveImportTargetCcm(gmA, ['ccm-a1'], prisma);
  assert.deepEqual(importAllowed, { ccmId: 'ccm-a1' });

  const historyDenied = mockRes();
  await getImportHistory({ user: gmA, query: { ccmId: 'ccm-b1' } }, historyDenied);
  assert.equal(historyDenied.statusCode, 403);
});

test('reports, reportCache, workshop-services, lifecycle, and PDF exports isolate GMs', async (t) => {
  clearWorkshopPerformanceCache();
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ccm-a1'] };
  const gmB = { id: 'gm-b', role: 'GM', allowedCcmIds: ['ccm-b1'] };

  replace(t, prisma.user, 'findFirst', async () => null);
  replace(t, prisma.user, 'findMany', async ({ where }) => {
    const allowed = where?.ccmId?.in || [];
    if (allowed.includes('ccm-a1')) return [{ id: 'cre-a1', name: 'CRE A', role: 'CRE', ccmId: 'ccm-a1' }];
    if (allowed.includes('ccm-b1')) return [{ id: 'cre-b1', name: 'CRE B', role: 'CRE', ccmId: 'ccm-b1' }];
    return [];
  });
  replace(t, prisma.deletedUserIdentity, 'findMany', async () => []);
  replace(t, prisma.callLog, 'findMany', async () => []);
  replace(t, prisma.appointment, 'findMany', async () => []);
  replace(t, prisma.allocation, 'findMany', async () => []);
  replace(t, prisma.masterCallList, 'findMany', async () => []);
  replace(t, prisma.masterCallList, 'groupBy', async () => []);

  const repDenied = mockRes();
  await getWorkshopPerformance({ user: gmA, query: { year: '2026', month: '6', ccmId: 'ccm-b1' } }, repDenied);
  assert.equal(repDenied.statusCode, 403);

  const repCreDenied = mockRes();
  await getWorkshopPerformance({ user: gmA, query: { year: '2026', month: '6', creId: 'cre-b1' } }, repCreDenied);
  assert.equal(repCreDenied.statusCode, 403);

  const repA = mockRes();
  await getWorkshopPerformance({ user: gmA, query: { year: '2026', month: '6' } }, repA);
  assert.equal(repA.statusCode, 200);

  const repB = mockRes();
  await getWorkshopPerformance({ user: gmB, query: { year: '2026', month: '6' } }, repB);
  assert.equal(repB.statusCode, 200);
  assert.notDeepEqual(repA.body.breakdown, repB.body.breakdown);

  const directQueryDenied = await queryWorkshopReportsData({
    year: 2026,
    month: 6,
    ccmId: 'ccm-b1',
    allowedCcmIds: ['ccm-a1'],
  }, prisma);
  assert.equal(directQueryDenied.status, 403);

  const svcDenied = mockRes();
  await getWorkshopServicePerformance({
    user: gmA,
    query: { startMonth: '2026-01', endMonth: '2026-06', ccmId: 'ccm-b1' },
  }, svcDenied);
  assert.equal(svcDenied.statusCode, 403);

  const lcDenied = mockRes();
  await getVehicleLifecycle({ user: gmA, query: { ccmId: 'ccm-b1' } }, lcDenied);
  assert.equal(lcDenied.statusCode, 403);

  const pdfSvcDenied = mockRes();
  await exportWorkshopPerformancePdf({ user: gmA, query: { ccmId: 'ccm-b1' } }, pdfSvcDenied);
  assert.equal(pdfSvcDenied.statusCode, 403);

  const pdfRepDenied = mockRes();
  await exportReportsPdf({ user: gmA, query: { year: '2026', month: '6', ccmId: 'ccm-b1' } }, pdfRepDenied);
  assert.equal(pdfRepDenied.statusCode, 403);
});

test('deactivation, mobile lookup, RO transfer handlers, and audit log enforce GM isolation', async (t) => {
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ccm-a1'] };
  const gmEmpty = { id: 'gm-empty', role: 'GM', allowedCcmIds: [] };

  const pendingDenied = mockRes();
  await listPendingOwnershipTransfers({ user: gmA, query: { ccmId: 'ccm-b1' } }, pendingDenied);
  assert.equal(pendingDenied.statusCode, 403);

  const mobileEmpty = mockRes();
  await lookupCustomersByMobileHandler({ user: gmEmpty, query: { mobile: '9876543210' } }, mobileEmpty);
  assert.equal(mobileEmpty.statusCode, 200);
  assert.deepEqual(mobileEmpty.body, { customers: [] });

  let rawCalled = false;
  replace(t, prisma, '$queryRaw', async () => { rawCalled = true; return []; });
  const mobileA = mockRes();
  await lookupCustomersByMobileHandler({ user: gmA, query: { mobile: '9876543210' } }, mobileA);
  assert.equal(mobileA.statusCode, 200);
  assert.equal(rawCalled, true);

  let ticketWhere;
  replace(t, prisma.vehicleDeactivationTicket, 'findFirst', async ({ where }) => {
    ticketWhere = where;
    return null;
  });

  const revRes = mockRes();
  await reverseDeactivationTicketHandler({
    user: gmA,
    params: { id: 'ticket-b1' },
    body: { correctionReason: 'Test' },
  }, revRes);
  assert.equal(revRes.statusCode, 404);
  assert.deepEqual(ticketWhere.submittedCcmId, { in: ['ccm-a1'] });

  const confirmRes = mockRes();
  await confirmRoImportOwnershipHandler({
    user: gmA,
    params: { id: 'ticket-b1' },
    body: {},
  }, confirmRes);
  assert.equal(confirmRes.statusCode, 404);
  assert.deepEqual(ticketWhere.submittedCcmId, { in: ['ccm-a1'] });

  replace(t, prisma, '$transaction', async (fn) => fn({
    $queryRaw: async () => [],
    vehicleDeactivationTicket: {
      findFirst: async ({ where }) => { ticketWhere = where; return null; },
    },
  }));
  const rejectRes = mockRes();
  await rejectRoImportOwnershipHandler({
    user: gmA,
    params: { id: 'ticket-b1' },
    body: { reason: 'Not sold' },
  }, rejectRes);
  assert.equal(rejectRes.statusCode, 404);
  assert.deepEqual(ticketWhere.submittedCcmId, { in: ['ccm-a1'] });

  const auditRes = mockRes();
  await listAuditLogs({ user: gmA, query: {} }, auditRes);
  assert.equal(auditRes.statusCode, 403);
});
