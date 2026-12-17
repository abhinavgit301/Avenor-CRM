import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import {
  countActivePhysicalVehiclesInList,
  countActiveWorkshopFleet,
  countWorkshopPhysicalFleet,
  isConfirmedActiveVehicle,
} from '../src/utils/fleetCounts.js';
import { getVehicleLifecycle } from '../src/controllers/vehicleLifecycleController.js';

function mockResponse() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('fleet counting helper excludes pending and deactivated vehicles from active fleet and prevents duplicate multi-CCM physical inflation', async () => {
  const sampleVehicles = [
    { id: 'v1', physicalVehicleId: 'pv1', status: 'ACTIVE', deactivatedAt: null, transferStatus: 'NOT_APPLICABLE' },
    { id: 'v1-ccm2', physicalVehicleId: 'pv1', status: 'ACTIVE', deactivatedAt: null, transferStatus: 'NOT_APPLICABLE' },
    { id: 'v2-pending', physicalVehicleId: 'pv2', status: 'INACTIVE', deactivatedAt: null, transferStatus: 'PENDING' },
    { id: 'v2-stale-active', physicalVehicleId: 'pv2', status: 'ACTIVE', deactivatedAt: null, transferStatus: 'PENDING' },
    { id: 'v3-scrapped', physicalVehicleId: 'pv3', status: 'INACTIVE', deactivatedAt: new Date(), transferStatus: 'NOT_APPLICABLE' },
  ];

  assert.equal(isConfirmedActiveVehicle(sampleVehicles[0]), true);
  assert.equal(isConfirmedActiveVehicle(sampleVehicles[2]), false);
  assert.equal(isConfirmedActiveVehicle(sampleVehicles[3]), false);
  assert.equal(isConfirmedActiveVehicle(sampleVehicles[4]), false);
  assert.equal(countActivePhysicalVehiclesInList(sampleVehicles), 1);

  const physicalCount = await countWorkshopPhysicalFleet({
    vehicle: {
      findMany: async ({ where }) => {
        assert.deepEqual(where, { deactivatedAt: null });
        return [{ physicalVehicleId: 'pv1' }, { physicalVehicleId: 'pv2' }]; // pv1 + pv2 (ownership-pending retained in physical fleet)
      },
    },
  });
  assert.equal(physicalCount, 2);

  const activeCount = await countActiveWorkshopFleet({
    $queryRaw: async () => [{ count: 1 }],
  });
  assert.equal(activeCount, 1);
});

test('vehicle lifecycle endpoint enforces role scoping and excludes pending/rejected tickets from actual fleet metrics', async (t) => {
  const originals = {
    ticketGroupBy: prisma.vehicleDeactivationTicket.groupBy,
    ticketCount: prisma.vehicleDeactivationTicket.count,
    ticketFindMany: prisma.vehicleDeactivationTicket.findMany,
    ownershipCount: prisma.vehicleOwnershipHistory.count,
    physicalCount: prisma.physicalVehicle.count,
    vehicleFindMany: prisma.vehicle.findMany,
    userFindFirst: prisma.user.findFirst,
    userFindMany: prisma.user.findMany,
    queryRaw: prisma.$queryRaw,
  };
  t.after(() => {
    prisma.vehicleDeactivationTicket.groupBy = originals.ticketGroupBy;
    prisma.vehicleDeactivationTicket.count = originals.ticketCount;
    prisma.vehicleDeactivationTicket.findMany = originals.ticketFindMany;
    prisma.vehicleOwnershipHistory.count = originals.ownershipCount;
    prisma.physicalVehicle.count = originals.physicalCount;
    prisma.vehicle.findMany = originals.vehicleFindMany;
    prisma.user.findFirst = originals.userFindFirst;
    prisma.user.findMany = originals.userFindMany;
    prisma.$queryRaw = originals.queryRaw;
  });

  const denied = mockResponse();
  await getVehicleLifecycle({ user: { id: 'cre-1', role: 'CRE', ccmId: 'ccm-a' }, query: {} }, denied);
  assert.equal(denied.statusCode, 403);

  let tableWhere;
  prisma.vehicleDeactivationTicket.groupBy = async () => ([
    { reason: 'CAR_SCRAPPED', _count: { _all: 2 } },
    { reason: 'CAR_SOLD', _count: { _all: 3 } },
    { reason: 'OTHER', _count: { _all: 1 } },
  ]);
  prisma.vehicleDeactivationTicket.count = async ({ where }) => {
    if (where.transferStatus === 'PENDING' && where.status === 'ACCEPTED') return 2;
    if (where.transferStatus === 'CONFIRMED' && where.status === 'ACCEPTED') return 1;
    tableWhere = where;
    return 1;
  };
  prisma.vehicleOwnershipHistory.count = async () => 4; // 4 known-owner direct transfers
  prisma.physicalVehicle.count = async () => 10; // 10 new physical vehicles
  prisma.vehicle.findMany = async () => Array.from({ length: 10 }, (_, idx) => ({ physicalVehicleId: `pv-${idx + 1}` }));
  prisma.vehicle.groupBy = async () => [{ physicalVehicleId: 'pv-1' }];
  prisma.vehicle.count = async () => 50;
  prisma.$queryRaw = async () => [{ count: 50 }];
  prisma.vehicleDeactivationTicket.findMany = async ({ where, select }) => {
    if (select && !select.ticketNumber) {
      return [
        { reason: 'CAR_SCRAPPED', decisionAt: new Date('2026-06-05T10:00:00Z') },
        { reason: 'CAR_SCRAPPED', decisionAt: new Date('2026-06-05T12:00:00Z') },
        { reason: 'OTHER', decisionAt: new Date('2026-06-10T09:00:00Z') },
      ];
    }
    tableWhere = where;
    return [{
      id: 't1',
      ticketNumber: 1,
      ticketCode: 'DT-001',
      vehicleId: 'v1',
      physicalVehicleId: 'pv1',
      customerId: 'c1',
      newCustomerId: null,
      customerNameSnapshot: 'Prev Owner',
      customerMobileSnapshot: '9999999999',
      registrationSnapshot: 'KA01AB1234',
      vinSnapshot: 'VIN12345678901234',
      createdById: 'cre-1',
      createdByNameSnapshot: 'CRE One',
      submittedCcmId: 'ccm-a',
      reason: 'CAR_SCRAPPED',
      reportedSaleDate: null,
      effectiveDate: new Date('2026-06-05T00:00:00Z'),
      status: 'ACCEPTED',
      transferStatus: 'NOT_APPLICABLE',
      decisionAt: new Date('2026-06-05T10:00:00Z'),
      decisionByNameSnapshot: 'CCM A',
      confirmedAt: null,
      confirmedByNameSnapshot: null,
      reversedAt: null,
      reversedByNameSnapshot: null,
      correctionReason: null,
      createdAt: new Date('2026-06-04T08:00:00Z'),
      newCustomer: null,
      vehicle: { status: 'INACTIVE', ccmId: 'ccm-a' },
      physicalVehicle: { deactivatedAt: new Date('2026-06-05T10:00:00Z'), deactivatedReason: 'CAR_SCRAPPED', transferStatus: 'NOT_APPLICABLE' },
    }];
  };
  prisma.user.findMany = async () => [{ ccmId: 'ccm-a', name: 'CCM A', dealerCode: 'DLR1' }];

  const gmRes = mockResponse();
  await getVehicleLifecycle({
    user: { id: 'gm-1', role: 'GM' },
    query: { year: '2026', month: '6', ticketStatus: 'PENDING' },
  }, gmRes);
  assert.equal(gmRes.statusCode, 200);
  assert.equal(gmRes.body.summary.scrappedVehicles, 2);
  assert.equal(gmRes.body.summary.otherInactiveVehicles, 1);
  assert.equal(gmRes.body.summary.totalPermanentFleetRemovals, 3);
  assert.equal(gmRes.body.summary.netPhysicalFleetChange, 7); // 10 added - 3 permanent removals (transfers excluded)
  assert.equal(gmRes.body.summary.ownershipTransfersConfirmed, 5); // 4 direct + 1 confirmed waiting list
  assert.equal(gmRes.body.summary.ownershipTransfersPending, 2);
  assert.equal(gmRes.body.summary.soldVehicles, 7); // 3 sold tickets + 4 direct transfers
  assert.equal(tableWhere.status, 'PENDING');
  assert.equal(gmRes.body.permanentDeactivationSeries.length, 30);
  const june5 = gmRes.body.permanentDeactivationSeries.find((entry) => entry.key === '2026-06-05');
  assert.deepEqual(june5, { key: '2026-06-05', label: '5', scrapped: 2, other: 0, total: 2 });
  const june10 = gmRes.body.permanentDeactivationSeries.find((entry) => entry.key === '2026-06-10');
  assert.deepEqual(june10, { key: '2026-06-10', label: '10', scrapped: 0, other: 1, total: 1 });

  // CCM isolation ignores spoofed ccmId query parameter
  const ccmRes = mockResponse();
  await getVehicleLifecycle({
    user: { id: 'ccm-1', role: 'CCM', ccmId: 'ccm-own' },
    query: { year: '2026', ccmId: 'ccm-other' },
  }, ccmRes);
  assert.equal(ccmRes.statusCode, 200);
  assert.equal(ccmRes.body.filters.ccmId, 'ccm-own');
});
