import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import { extractImportedCustomerFields, isDifferentImportedCustomer } from '../src/controllers/importController.js';
import {
  confirmRoImportOwnershipHandler,
  rejectRoImportOwnershipHandler,
} from '../src/services/ownershipTransferService.js';
import { importBatchMutationEvidenceIsComplete, importChangeLogIsComplete } from '../src/utils/importBatchStats.js';

test('extractImportedCustomerFields overwrites changed customer fields and preserves omitted fields', () => {
  const existing = {
    fullName: 'Old Name',
    mobileNumber: '9000000001',
    email: 'old@example.com',
    address: 'Old Street 1',
    city: 'Bengaluru',
    pin: '560001',
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  // Valid replacement updates name, mobile, email, city while omitting address/pin preserves them
  const diff = extractImportedCustomerFields({
    customerName: 'New Name',
    mobileNumber: '9876543210',
    email: 'NEW@EXAMPLE.COM',
    address: '-',
    city: 'Mysuru',
    pin: '',
  }, existing);

  assert.deepEqual(diff.data, {
    fullName: 'New Name',
    mobileNumber: '9876543210',
    email: 'new@example.com',
    city: 'Mysuru',
  });
  assert.equal(Object.hasOwn(diff.data, 'address'), false);
  assert.equal(Object.hasOwn(diff.data, 'pin'), false);
  assert.equal(diff.before.fullName, 'Old Name');
  assert.equal(diff.before.updatedAt.toISOString(), '2026-01-01T00:00:00.000Z');

  // Same information returns null so no redundant update or change-log row is emitted
  const unchanged = extractImportedCustomerFields({
    customerName: 'Old Name',
    mobileNumber: '9000000001',
    email: 'old@example.com',
  }, existing);
  assert.equal(unchanged, null);
});

test('import change log evidence accepts ownershipPending field on WorkshopVisit creates', () => {
  const visitAfter = {
    id: 'visit-1',
    repairOrderNo: 'RO-100',
    normalizedRepairOrderNo: 'RO-100',
    customerId: 'cust-1',
    vehicleId: 'veh-1',
    physicalVehicleId: 'pv-1',
    ccmId: 'ccm-a',
    totalLaborCost: 100,
    totalPartsCost: 200,
    totalAmount: 300,
    visitDate: '2026-06-01T00:00:00.000Z',
    closingDate: null,
    gpDate: null,
    importedDetails: {},
    ownershipPending: true,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  };
  const change = {
    importBatchId: 'batch-1',
    rowProgressId: 'prog-1',
    evidenceScope: 'row',
    sequence: 1,
    entityType: 'WorkshopVisit',
    entityId: 'visit-1',
    operation: 'CREATE',
    before: {},
    after: visitAfter,
  };
  assert.equal(importChangeLogIsComplete(change), true);
  assert.equal(importRowOrBatchComplete(visitAfter, change), true);
});

function importRowOrBatchComplete(_visitAfter, change) {
  return importBatchMutationEvidenceIsComplete({
    id: 'batch-1',
    totalRows: 1,
    allocationEvidenceState: 'not_started',
    allocationChangeCount: 0,
    rowProgress: [{
      id: 'prog-1',
      importBatchId: 'batch-1',
      rowNumber: 2,
      status: 'completed',
      outcome: 'appended',
      mutationState: 'complete',
      loggedChangeCount: 1,
    }],
    changes: [change],
  });
}


function mockRes() {
  return {
    statusCode: 200,
    locals: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('isDifferentImportedCustomer distinguishes same-owner updates from a different buyer', () => {
  const existing = { fullName: 'Ramesh Kumar', mobileNumber: '9000000001' };
  assert.equal(isDifferentImportedCustomer({ customerName: 'Ramesh K', mobileNumber: '+91 9000000001' }, existing), false);
  assert.equal(isDifferentImportedCustomer({ customerName: 'Suresh', mobileNumber: '' }, existing), false);
  assert.equal(isDifferentImportedCustomer({ customerName: 'Suresh Nair', mobileNumber: '9888888888' }, existing), true);
});

test('confirmRoImportOwnershipHandler confirms candidate once, preserves allocations, and blocks stale-owner overwrites', async (t) => {
  const originals = {
    historyFindUnique: prisma.vehicleOwnershipHistory.findUnique,
    ticketFindFirst: prisma.vehicleDeactivationTicket.findFirst,
    transaction: prisma.$transaction,
  };
  t.after(() => {
    prisma.vehicleOwnershipHistory.findUnique = originals.historyFindUnique;
    prisma.vehicleDeactivationTicket.findFirst = originals.ticketFindFirst;
    prisma.$transaction = originals.transaction;
  });

  const ticket = {
    id: 'ro-t-1',
    ticketCode: 'DT-900',
    source: 'RO_IMPORT',
    transferStatus: 'PENDING',
    vehicleId: 'veh-1',
    physicalVehicleId: 'pv-1',
    customerId: 'cust-old',
    submittedCcmId: 'ccm-a',
    vinSnapshot: 'VIN12345678901234',
    repairOrderNo: 'RO-900',
    importBatchId: 'batch-9',
    workshopVisitId: 'visit-9',
    importedCustomerName: 'New Buyer',
    importedCustomerMobile: '9888888888',
    importedCustomerEmail: 'new@example.com',
    importedCustomerAddress: 'MG Road',
    importedCustomerCity: 'Bengaluru',
    importedCustomerPin: '560001',
    physicalVehicle: { id: 'pv-1', deactivatedAt: null },
    vehicle: { id: 'veh-1', vin: 'VIN12345678901234', customerId: 'cust-old', ccmId: 'ccm-a' },
  };

  let ownershipCount = 0;
  let allocationWrites = 0;
  let masterOwnerOverwritten = false;
  prisma.vehicleOwnershipHistory.findUnique = async () => null;
  prisma.vehicleDeactivationTicket.findFirst = async () => ({
    id: 'ro-t-1', vehicleId: 'veh-1', physicalVehicleId: 'pv-1', vinSnapshot: 'VIN12345678901234', submittedCcmId: 'ccm-a',
  });
  prisma.$transaction = async (cb) => cb({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    $executeRaw: async () => 0,
    vehicleOwnershipHistory: {
      findUnique: async () => null,
      create: async ({ data }) => { ownershipCount += 1; return { id: 'oh-1', ...data }; },
    },
    vehicleDeactivationTicket: {
      findFirst: async () => ticket,
      update: async ({ data }) => ({ ...ticket, ...data }),
    },
    customer: {
      create: async ({ data }) => ({ id: 'cust-new', ...data }),
    },
    vehicle: { update: async ({ data }) => ({ ...ticket.vehicle, ...data }), findMany: async () => [] },
    physicalVehicle: { update: async ({ data }) => ({ id: 'pv-1', ...data }) },
    workshopVisit: { updateMany: async () => ({ count: 1 }) },
    allocation: {
      update: async () => { allocationWrites += 1; },
      updateMany: async () => { allocationWrites += 1; },
    },
    masterCallList: {
      findMany: async () => [{ id: 'mcl-1', ownerUserId: 'cre-1', vehicleId: 'veh-1', ccmId: 'ccm-a', vin: ticket.vinSnapshot }],
      update: async ({ data }) => { if ('ownerUserId' in data) masterOwnerOverwritten = true; return data; },
    },
    followUp: { updateMany: async () => ({ count: 0 }) },
    auditLog: { create: async () => ({}) },
    callLog: { groupBy: async () => [], findMany: async () => [] },
    creCallDaily: { deleteMany: async () => ({ count: 0 }), createMany: async () => ({ count: 0 }) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
  });

  const res = mockRes();
  await confirmRoImportOwnershipHandler({
    user: { id: 'ccm-u-1', name: 'CCM One', username: 'ccm1', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ro-t-1' },
    get: () => null,
    body: {},
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(ownershipCount, 1);
  assert.equal(allocationWrites, 0);
  assert.equal(masterOwnerOverwritten, false);

  // Stale owner guard: if vehicle.customerId changed concurrently, confirmation returns 409.
  ticket.vehicle.customerId = 'cust-other';
  const conflictRes = mockRes();
  await confirmRoImportOwnershipHandler({
    user: { id: 'ccm-u-1', name: 'CCM One', username: 'ccm1', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ro-t-1' },
    get: () => null,
    body: {},
  }, conflictRes);
  assert.equal(conflictRes.statusCode, 409);
});

test('rejectRoImportOwnershipHandler rejects candidate without changing owner or creating ownership history', async (t) => {
  const originals = { transaction: prisma.$transaction };
  t.after(() => { prisma.$transaction = originals.transaction; });

  const ticket = {
    id: 'ro-t-2',
    ticketCode: 'DT-901',
    source: 'RO_IMPORT',
    transferStatus: 'PENDING',
    customerId: 'cust-old',
    submittedCcmId: 'ccm-a',
    repairOrderNo: 'RO-901',
    importBatchId: 'batch-9',
  };
  let historyCreated = false;
  let vehicleUpdated = false;
  prisma.$transaction = async (cb) => cb({
    $queryRaw: async () => [],
    vehicleDeactivationTicket: {
      findFirst: async () => ticket,
      update: async ({ data }) => ({ ...ticket, ...data }),
    },
    vehicleOwnershipHistory: { create: async () => { historyCreated = true; } },
    vehicle: { update: async () => { vehicleUpdated = true; } },
    auditLog: { create: async () => ({}) },
  });

  const res = mockRes();
  await rejectRoImportOwnershipHandler({
    user: { id: 'ccm-u-1', name: 'CCM One', username: 'ccm1', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ro-t-2' },
    body: { rejectionRemarks: 'Driver brought car for service; same owner' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ticket.transferStatus, 'REJECTED');
  assert.equal(historyCreated, false);
  assert.equal(vehicleUpdated, false);
});
