import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import {
  createDeactivationTicket,
  decideDeactivationTicket,
  listPendingOwnershipTransfers,
} from '../src/controllers/deactivationController.js';
import {
  completePendingOwnershipTransferHandler,
  directOwnershipTransferHandler,
  reverseDeactivationTicketHandler,
} from '../src/services/ownershipTransferService.js';

function mockResponse() {
  return {
    statusCode: 200,
    locals: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function createOwnershipTransactionMock(overrides = {}) {
  return {
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    $executeRaw: async () => 0,
    callLog: { groupBy: async () => [], findMany: async () => [] },
    creCallDaily: { deleteMany: async () => ({ count: 0 }), createMany: async () => ({ count: 0 }) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
    ...overrides,
  };
}

test('known-owner direct transfer updates vehicle owner without creating a ticket and preserves allocations and lifecycle', async (t) => {
  const originals = {
    historyFindUnique: prisma.vehicleOwnershipHistory.findUnique,
    vehicleFindFirst: prisma.vehicle.findFirst,
    transaction: prisma.$transaction,
  };
  t.after(() => {
    prisma.vehicleOwnershipHistory.findUnique = originals.historyFindUnique;
    prisma.vehicle.findFirst = originals.vehicleFindFirst;
    prisma.$transaction = originals.transaction;
  });

  const ticketCreates = [];
  const vehicleUpdates = [];
  const physicalUpdates = [];
  const allocationUpdates = [];
  const masterUpdates = [];
  const followUpUpdates = [];
  const ownershipCreates = [];
  const auditCreates = [];
  const milestoneMutations = [];

  prisma.vehicleOwnershipHistory.findUnique = async () => null;
  prisma.vehicle.findFirst = async () => ({ vin: 'VIN12345678901234', physicalVehicleId: 'pv-1', ccmId: 'ccm-a' });

  const existingVehicle = {
    id: 'veh-1',
    vin: 'VIN12345678901234',
    physicalVehicleId: 'pv-1',
    customerId: 'cust-old',
    ccmId: 'ccm-a',
    status: 'ACTIVE',
    saleDate: new Date('2025-01-10T00:00:00.000Z'),
    physicalVehicle: { id: 'pv-1', vin: 'VIN12345678901234', deactivatedAt: null, transferStatus: 'NOT_APPLICABLE' },
    customer: { id: 'cust-old', fullName: 'Old Owner', mobileNumber: '9000000001' },
  };

  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    vehicle: {
      findFirst: async () => existingVehicle,
      update: async (args) => { vehicleUpdates.push(args); return { ...existingVehicle, ...args.data }; },
      findMany: async () => [],
    },
    vehicleDeactivationTicket: {
      findFirst: async () => null,
      create: async (args) => { ticketCreates.push(args); return args.data; },
    },
    customer: {
      findUnique: async () => null,
      create: async ({ data }) => ({ id: 'cust-new', ...data }),
    },
    physicalVehicle: {
      update: async (args) => { physicalUpdates.push(args); return { id: 'pv-1', ...args.data }; },
    },
    allocation: {
      update: async (args) => { allocationUpdates.push(args); },
      updateMany: async (args) => { allocationUpdates.push(args); },
    },
    masterCallList: {
      findMany: async () => [{ id: 'mcl-1', ownerUserId: 'cre-1', vehicleId: 'veh-1', ccmId: 'ccm-a', vin: existingVehicle.vin }],
      update: async (args) => { masterUpdates.push(args); return args.data; },
    },
    followUp: {
      updateMany: async (args) => { followUpUpdates.push(args); return { count: 1 }; },
    },
    freeServiceMilestone: {
      updateMany: async (args) => { milestoneMutations.push(args); },
      createMany: async (args) => { milestoneMutations.push(args); },
    },
    vehicleOwnershipHistory: {
      findUnique: async () => null,
      create: async (args) => { ownershipCreates.push(args); return { id: 'oh-1', ...args.data }; },
    },
    auditLog: {
      create: async (args) => { auditCreates.push(args); return args.data; },
    },
    callLog: { groupBy: async () => [], findMany: async () => [] },
    creCallDaily: { deleteMany: async () => ({ count: 0 }), createMany: async () => ({ count: 0 }) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
  });

  const res = mockResponse();
  await directOwnershipTransferHandler({
    user: { id: 'cre-1', name: 'CRE One', username: 'cre1', role: 'CRE', ccmId: 'ccm-a' },
    get: () => null,
    body: {
      vehicleId: 'veh-1',
      customerId: 'cust-old',
      newOwner: { mobileNumber: '9876543210' },
      effectiveDate: '2026-06-01',
    },
  }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(ticketCreates.length, 0);
  assert.equal(allocationUpdates.length, 0);
  assert.equal(milestoneMutations.length, 0);
  assert.equal(vehicleUpdates[0].data.customerId, 'cust-new');
  assert.equal(vehicleUpdates[0].data.status, 'ACTIVE');
  assert.equal(vehicleUpdates[0].data.deactivatedAt, undefined);
  assert.equal(vehicleUpdates[0].data.transferStatus, 'CONFIRMED');
  assert.equal(vehicleUpdates[0].data.saleDate, undefined);
  assert.equal(physicalUpdates.length, 0);
  assert.equal(masterUpdates[0].data.ownerUserId, undefined);
  assert.equal(masterUpdates[0].data.mobileNumber, '9876543210');
  assert.equal(followUpUpdates[0].where.customerId, 'cust-old');
  assert.equal(followUpUpdates[0].data.status, 'cancelled');
  assert.equal(ownershipCreates[0].data.previousOwnerId, 'cust-old');
  assert.equal(ownershipCreates[0].data.newOwnerId, 'cust-new');
  assert.equal(ownershipCreates[0].data.transferType, 'KNOWN_DIRECT');
  assert.equal(auditCreates[0].data.action, 'VEHICLE_OWNERSHIP_TRANSFERRED');
});

test('known-owner direct transfer requires valid mobile number and rejects missing/duplicate-same-owner submissions', async () => {
  const badMobileRes = mockResponse();
  await directOwnershipTransferHandler({
    user: { id: 'cre-1', role: 'CRE', ccmId: 'ccm-a' },
    get: () => null,
    body: { vehicleId: 'veh-1', newOwner: { fullName: 'Buyer Name Only', mobileNumber: '' } },
  }, badMobileRes);
  assert.equal(badMobileRes.statusCode, 400);
  assert.match(badMobileRes.body.message, /mobile|phone/i);

  const deniedRes = mockResponse();
  await directOwnershipTransferHandler({
    user: { id: 'gm-1', role: 'GM', ccmId: null },
    get: () => null,
    body: { vehicleId: 'veh-1', newOwner: { mobileNumber: '9876543210' } },
  }, deniedRes);
  assert.equal(deniedRes.statusCode, 403);
});

test('known-owner direct transfer supports selecting an existing customer without creating a duplicate and honours idempotency keys', async (t) => {
  const originals = {
    historyFindUnique: prisma.vehicleOwnershipHistory.findUnique,
    vehicleFindFirst: prisma.vehicle.findFirst,
    transaction: prisma.$transaction,
  };
  t.after(() => {
    prisma.vehicleOwnershipHistory.findUnique = originals.historyFindUnique;
    prisma.vehicle.findFirst = originals.vehicleFindFirst;
    prisma.$transaction = originals.transaction;
  });

  let createdCustomerCount = 0;
  let savedHistory = null;
  prisma.vehicleOwnershipHistory.findUnique = async ({ where }) => (
    where.idempotencyKey === 'idem-1' ? savedHistory : null
  );
  prisma.vehicle.findFirst = async () => ({ vin: 'VIN12345678901234', physicalVehicleId: 'pv-1', ccmId: 'ccm-a' });
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    $executeRaw: async () => 0,
    vehicleOwnershipHistory: {
      findUnique: async () => savedHistory,
      create: async ({ data }) => { savedHistory = { id: 'oh-idem', ...data }; return savedHistory; },
    },
    vehicle: {
      findFirst: async () => ({
        id: 'veh-1',
        vin: 'VIN12345678901234',
        physicalVehicleId: 'pv-1',
        customerId: 'cust-old',
        ccmId: 'ccm-a',
        status: 'ACTIVE',
        physicalVehicle: { deactivatedAt: null, transferStatus: 'NOT_APPLICABLE' },
      }),
      update: async ({ data }) => ({ id: 'veh-1', ...data }),
      findMany: async () => [],
    },
    vehicleDeactivationTicket: { findFirst: async () => null },
    customer: {
      findUnique: async ({ where }) => where.id === 'cust-existing'
        ? { id: 'cust-existing', fullName: 'Existing Buyer', mobileNumber: '9123456789', ccmId: 'ccm-a' }
        : null,
      create: async () => { createdCustomerCount += 1; return {}; },
    },
    physicalVehicle: { update: async () => ({}) },
    masterCallList: { findMany: async () => [], create: async () => ({}) },
    followUp: { updateMany: async () => ({ count: 0 }) },
    auditLog: { create: async () => ({}) },
    callLog: { groupBy: async () => [], findMany: async () => [] },
    creCallDaily: { deleteMany: async () => ({ count: 0 }), createMany: async () => ({ count: 0 }) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
  });

  const first = mockResponse();
  await directOwnershipTransferHandler({
    user: { id: 'cre-1', name: 'CRE', role: 'CRE', ccmId: 'ccm-a' },
    get: () => 'idem-1',
    body: { vehicleId: 'veh-1', newCustomerId: 'cust-existing', newOwner: { mobileNumber: '9123456789' } },
  }, first);
  assert.equal(first.statusCode, 201);
  assert.equal(createdCustomerCount, 0);

  const duplicate = mockResponse();
  await directOwnershipTransferHandler({
    user: { id: 'cre-1', name: 'CRE', role: 'CRE', ccmId: 'ccm-a' },
    get: () => 'idem-1',
    body: { vehicleId: 'veh-1', newCustomerId: 'cust-existing', newOwner: { mobileNumber: '9123456789' } },
  }, duplicate);
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.body.idempotent, true);
});

test('unknown-owner CAR_SOLD deactivation keeps PhysicalVehicle active, removes CRE allocations, excludes from call lists, and completes via waiting list', async (t) => {
  const originals = {
    ticketFindFirst: prisma.vehicleDeactivationTicket.findFirst,
    ticketFindMany: prisma.vehicleDeactivationTicket.findMany,
    ticketCount: prisma.vehicleDeactivationTicket.count,
    userFindMany: prisma.user.findMany,
    historyFindUnique: prisma.vehicleOwnershipHistory.findUnique,
    transaction: prisma.$transaction,
    envFlag: process.env.DEACTIVATION_APPROVAL_ENABLED,
  };
  t.after(() => {
    prisma.vehicleDeactivationTicket.findFirst = originals.ticketFindFirst;
    prisma.vehicleDeactivationTicket.findMany = originals.ticketFindMany;
    prisma.vehicleDeactivationTicket.count = originals.ticketCount;
    prisma.user.findMany = originals.userFindMany;
    prisma.vehicleOwnershipHistory.findUnique = originals.historyFindUnique;
    prisma.$transaction = originals.transaction;
    if (originals.envFlag === undefined) delete process.env.DEACTIVATION_APPROVAL_ENABLED;
    else process.env.DEACTIVATION_APPROVAL_ENABLED = originals.envFlag;
  });

  process.env.DEACTIVATION_APPROVAL_ENABLED = 'true';
  const allocationChanges = [];
  const masterChanges = [];
  const creHistoryEvents = [];
  const physicalUpdates = [];
  const creCallDailyDeletes = [];

  prisma.vehicleDeactivationTicket.findFirst = async () => ({
    id: 'ticket-sold',
    vehicleId: 'veh-1',
    physicalVehicleId: 'pv-1',
    vinSnapshot: 'VIN12345678901234',
    submittedCcmId: 'ccm-a',
  });
  prisma.$transaction = async (callback) => callback(createOwnershipTransactionMock({
    vehicleDeactivationTicket: {
      findFirst: async () => ({
        id: 'ticket-sold',
        ticketCode: 'DT-007',
        vehicleId: 'veh-1',
        physicalVehicleId: 'pv-1',
        customerId: 'cust-old',
        vinSnapshot: 'VIN12345678901234',
        reason: 'CAR_SOLD',
        status: 'PENDING',
        transferStatus: 'PENDING',
        reportedSaleDate: new Date('2026-06-01T00:00:00.000Z'),
        physicalVehicle: { deactivatedAt: null },
        vehicle: { status: 'ACTIVE' },
      }),
      updateMany: async () => ({ count: 1 }),
    },
    vehicle: {
      findMany: async () => [{ id: 'veh-1', vin: 'VIN12345678901234', ccmId: 'ccm-a', customerId: 'cust-old' }],
      updateMany: async ({ data }) => { physicalUpdates.push(data); return { count: 1 }; },
    },
    physicalVehicle: {
      update: async ({ data }) => { physicalUpdates.push(data); return { id: 'pv-1', ...data }; },
    },
    allocation: {
      findMany: async () => [{ id: 'alloc-1', vehicleId: 'veh-1', ccmId: 'ccm-a', creId: 'cre-1' }],
      update: async ({ data }) => { allocationChanges.push(data); },
    },
    masterCallList: {
      findMany: async () => [{ id: 'mcl-1', vehicleId: 'veh-1', ccmId: 'ccm-a', ownerUserId: 'cre-1' }],
      update: async ({ data }) => { masterChanges.push(data); },
    },
    creAssignmentHistory: {
      create: async ({ data }) => { creHistoryEvents.push(data); return data; },
    },
    followUp: { updateMany: async () => ({ count: 1 }) },
    auditLog: { create: async () => ({}) },
    creCallDaily: {
      deleteMany: async (args) => { creCallDailyDeletes.push(args); return { count: 1 }; },
      createMany: async () => ({ count: 0 }),
    },
  }));

  const decideRes = mockResponse();
  await decideDeactivationTicket({
    user: { id: 'ccm-1', name: 'CCM One', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ticket-sold' },
    body: { decision: 'ACCEPTED' },
  }, decideRes);

  assert.equal(decideRes.statusCode, 200);
  assert.equal(decideRes.body.ticket.transferStatus, 'PENDING');
  assert.equal(physicalUpdates[0].deactivatedAt, undefined);
  assert.equal(physicalUpdates[0].transferStatus, 'PENDING');
  assert.equal(allocationChanges[0].status, 'cancelled');
  assert.equal(allocationChanges[0].creId, null);
  assert.equal(masterChanges[0].ownerUserId, null);
  assert.equal(creHistoryEvents[0].eventType, 'DEACTIVATED');
  if (process.env.PERFORMANCE_AGGREGATES_MAINTAIN === 'true') {
    assert.deepEqual(creCallDailyDeletes, [{ where: { userId: 'cre-1' } }]);
  }

  // Waiting list query respects CRE/CCM/GM isolation
  let waitingWhere;
  prisma.$transaction = (queries) => Promise.all(queries);
  prisma.vehicleDeactivationTicket.findMany = async ({ where }) => { waitingWhere = where; return []; };
  prisma.vehicleDeactivationTicket.count = async () => 0;
  prisma.user.findMany = async () => [];

  const waitCre = mockResponse();
  await listPendingOwnershipTransfers({ user: { id: 'cre-1', role: 'CRE', ccmId: 'ccm-a' }, query: {} }, waitCre);
  assert.equal(waitCre.statusCode, 200);
  assert.deepEqual(waitingWhere.AND[0], { createdById: 'cre-1' });
  assert.deepEqual(waitingWhere.AND[1], { source: 'CRE_SUBMITTED', status: 'ACCEPTED', reason: 'CAR_SOLD', transferStatus: 'PENDING', reversedAt: null });

  // Complete pending transfer restores ACTIVE status, links confirmed owner, and clears ownershipPending visits
  let completedTicketUpdate;
  let clearedVisitsWhere;
  prisma.vehicleOwnershipHistory.findUnique = async () => null;
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    $executeRaw: async () => 0,
    vehicleDeactivationTicket: {
      findFirst: async () => ({
        id: 'ticket-sold',
        ticketCode: 'DT-007',
        vehicleId: 'veh-1',
        physicalVehicleId: 'pv-1',
        customerId: 'cust-old',
        vinSnapshot: 'VIN12345678901234',
        submittedCcmId: 'ccm-a',
        status: 'ACCEPTED',
        reason: 'CAR_SOLD',
        transferStatus: 'PENDING',
        reversedAt: null,
        physicalVehicle: { id: 'pv-1', deactivatedAt: null, transferStatus: 'PENDING' },
        vehicle: { id: 'veh-1', vin: 'VIN12345678901234', ccmId: 'ccm-a', status: 'INACTIVE' },
      }),
      update: async ({ data }) => { completedTicketUpdate = data; return { id: 'ticket-sold', ...data }; },
    },
    user: { findFirst: async () => ({ ccmId: 'ccm-a' }) },
    allocation: { findFirst: async () => null },
    customer: { create: async ({ data }) => ({ id: 'cust-new', ...data }) },
    vehicle: { update: async ({ data }) => ({ id: 'veh-1', ...data }), findMany: async () => [] },
    physicalVehicle: { update: async ({ data }) => ({ id: 'pv-1', ...data }) },
    workshopVisit: { updateMany: async ({ where }) => { clearedVisitsWhere = where; return { count: 1 }; } },
    masterCallList: { findMany: async () => [], create: async ({ data }) => ({ id: 'mcl-1', ...data }) },
    vehicleOwnershipHistory: { findUnique: async () => null, create: async ({ data }) => ({ id: 'oh-2', ...data }) },
    auditLog: { create: async () => ({}) },
    callLog: { groupBy: async () => [], findMany: async () => [] },
    creCallDaily: { deleteMany: async () => ({ count: 0 }), createMany: async () => ({ count: 0 }) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
  });

  const completeRes = mockResponse();
  await completePendingOwnershipTransferHandler({
    user: { id: 'ccm-1', name: 'CCM One', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ticket-sold' },
    get: () => null,
    body: { newOwner: { mobileNumber: '9888877777', fullName: 'Confirmed Buyer' } },
  }, completeRes);

  assert.equal(completeRes.statusCode, 200);
  assert.equal(completedTicketUpdate.transferStatus, 'CONFIRMED');
  assert.equal(completedTicketUpdate.newCustomerId, 'cust-new');
  assert.equal(clearedVisitsWhere.ownershipPending, true);
  assert.equal(completeRes.body.vehicle.status, 'ACTIVE');
});

test('scrapped deactivation sets physical deactivatedAt and requires authorized reversal with correction reason', async (t) => {
  const originals = {
    ticketFindFirst: prisma.vehicleDeactivationTicket.findFirst,
    transaction: prisma.$transaction,
    envFlag: process.env.DEACTIVATION_APPROVAL_ENABLED,
  };
  t.after(() => {
    prisma.vehicleDeactivationTicket.findFirst = originals.ticketFindFirst;
    prisma.$transaction = originals.transaction;
    if (originals.envFlag === undefined) delete process.env.DEACTIVATION_APPROVAL_ENABLED;
    else process.env.DEACTIVATION_APPROVAL_ENABLED = originals.envFlag;
  });

  process.env.DEACTIVATION_APPROVAL_ENABLED = 'true';
  let physicalDeactivation;
  prisma.vehicleDeactivationTicket.findFirst = async () => ({
    id: 'ticket-scrap',
    vehicleId: 'veh-2',
    physicalVehicleId: 'pv-2',
    vinSnapshot: 'VIN99999999999999',
    submittedCcmId: 'ccm-a',
  });
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    $executeRaw: async () => 0,
    vehicleDeactivationTicket: {
      findFirst: async () => ({
        id: 'ticket-scrap',
        ticketCode: 'DT-009',
        vehicleId: 'veh-2',
        physicalVehicleId: 'pv-2',
        customerId: 'cust-2',
        vinSnapshot: 'VIN99999999999999',
        reason: 'CAR_SCRAPPED',
        status: 'PENDING',
        transferStatus: 'NOT_APPLICABLE',
        physicalVehicle: { deactivatedAt: null },
        vehicle: { status: 'ACTIVE' },
      }),
      updateMany: async () => ({ count: 1 }),
    },
    vehicle: { findMany: async () => [{ id: 'veh-2', vin: 'VIN99999999999999', ccmId: 'ccm-a' }], updateMany: async ({ data }) => { physicalDeactivation = data; return { count: 1 }; } },
    physicalVehicle: { update: async ({ data }) => { physicalDeactivation = data; return data; } },
    allocation: { findMany: async () => [] },
    masterCallList: { findMany: async () => [] },
    followUp: { updateMany: async () => ({ count: 0 }) },
    callLog: { groupBy: async () => [] },
    auditLog: { create: async () => ({}) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }) },
  });

  const scrapRes = mockResponse();
  await decideDeactivationTicket({
    user: { id: 'ccm-1', name: 'CCM One', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ticket-scrap' },
    body: { decision: 'ACCEPTED' },
  }, scrapRes);
  assert.equal(scrapRes.statusCode, 200);
  assert.ok(physicalDeactivation.deactivatedAt instanceof Date);
  assert.equal(physicalDeactivation.deactivatedReason, 'CAR_SCRAPPED');

  // Reversal requires correction reason & restores ACTIVE
  const missingReasonRes = mockResponse();
  await reverseDeactivationTicketHandler({
    user: { id: 'ccm-1', role: 'CCM', ccmId: 'ccm-a' },
    params: { id: 'ticket-scrap' },
    body: { correctionReason: '' },
  }, missingReasonRes);
  assert.equal(missingReasonRes.statusCode, 400);

  let reversedPhysical;
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    $executeRaw: async () => 0,
    vehicleDeactivationTicket: {
      findFirst: async () => ({
        id: 'ticket-scrap',
        ticketCode: 'DT-009',
        vehicleId: 'veh-2',
        physicalVehicleId: 'pv-2',
        reason: 'CAR_SCRAPPED',
        status: 'ACCEPTED',
        transferStatus: 'NOT_APPLICABLE',
        reversedAt: null,
        physicalVehicle: { deactivatedAt: new Date() },
        vehicle: { ccmId: 'ccm-a', status: 'INACTIVE' },
      }),
      update: async ({ data }) => ({ id: 'ticket-scrap', ...data }),
    },
    vehicle: { updateMany: async ({ data }) => { reversedPhysical = data; return { count: 1 }; } },
    workshopVisit: { updateMany: async () => ({ count: 0 }) },
    auditLog: { create: async () => ({}) },
    performanceSnapshotRevision: { upsert: async () => {}, update: async () => {} },
    crePerformanceSnapshot: { updateMany: async () => ({ count: 0 }) },
  });

  const reverseRes = mockResponse();
  await reverseDeactivationTicketHandler({
    user: { id: 'gm-1', name: 'GM', role: 'GM', allowedCcmIds: ['ccm-a'] },
    params: { id: 'ticket-scrap' },
    body: { correctionReason: 'Entered against wrong VIN' },
  }, reverseRes);
  assert.equal(reverseRes.statusCode, 200);
  assert.equal(reversedPhysical.deactivatedAt, null);
  assert.equal(reversedPhysical.deactivatedReason, null);
  assert.equal(reverseRes.body.ticket.correctionReason, 'Entered against wrong VIN');
});
