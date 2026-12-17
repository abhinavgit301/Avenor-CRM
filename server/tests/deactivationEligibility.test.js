import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeactivationTicket, decideDeactivationTicket, listDeactivationTickets, resubmitDeactivationTicket, validateDeactivationRequest } from '../src/controllers/deactivationController.js';
import { prisma } from '../src/config/prisma.js';
import { activeMasterRows, lockCallableVehicle } from '../src/utils/deactivationEligibility.js';

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('requires a reason and remarks for Other and validates reported dates', () => {
  assert.match(validateDeactivationRequest({ vehicleId: 'v' }).error, /reason/i);
  assert.match(validateDeactivationRequest({ vehicleId: 'v', reason: 'OTHER' }).error, /Remarks/);
  assert.match(validateDeactivationRequest({ vehicleId: 'v', reason: 'OTHER', remarks: '   ' }).error, /Remarks/);
  assert.equal(validateDeactivationRequest({ vehicleId: 'v', reason: 'CAR_SCRAPPED' }).value.reason, 'CAR_SCRAPPED');
  assert.equal(validateDeactivationRequest({ vehicleId: 'v', reason: 'OTHER', remarks: ' Detail ' }).value.remarks, 'Detail');
  assert.match(validateDeactivationRequest({ vehicleId: 'v', customerId: '', reason: 'CAR_SOLD' }).error, /customer/i);
  assert.match(validateDeactivationRequest({ vehicleId: 'v', reason: 'CAR_SOLD', reportedSaleDate: '2026-02-30' }).error, /date/);
  const result = validateDeactivationRequest({ vehicleId: 'v', reason: 'CAR_SOLD', reportedSaleDate: '2026-02-28' });
  assert.equal(result.value.reportedSaleDate.toISOString(), '2026-02-28T00:00:00.000Z');
});

test('approval remains unavailable pending database-level safety verification', async () => {
  const res = response();
  await decideDeactivationTicket({ user: { id: 'ccm', role: 'CCM', ccmId: 'team' }, body: { decision: 'ACCEPTED' } }, res);
  assert.equal(res.statusCode, 503);
});

test('excludes linked and unlinked inactive VINs without rewriting historical eligibility', async () => {
  const deactivatedAt = new Date('2026-06-15T00:00:00.000Z');
  const rows = [
    { id: 'linked', ccmId: 'ccm-a', vehicle: { deactivatedAt } },
    { id: 'unlinked', ccmId: 'ccm-a', vin: ' vin-inactive ' },
    { id: 'active', ccmId: 'ccm-a', vin: 'VIN-ACTIVE' },
  ];
  const db = { vehicle: { findMany: async ({ where }) => (
    !where.deactivatedAt.lte || where.deactivatedAt.lte >= deactivatedAt
      ? [{ ccmId: 'ccm-a', vin: 'VIN-INACTIVE' }] : []
  ) } };
  assert.deepEqual((await activeMasterRows(rows, db)).map(({ id }) => id), ['active']);
  assert.deepEqual((await activeMasterRows(rows, db, new Date('2026-06-01T00:00:00.000Z'))).map(({ id }) => id), ['linked', 'unlinked', 'active']);
  assert.deepEqual((await activeMasterRows(rows, db, deactivatedAt)).map(({ id }) => id), ['active']);
});

test('callable-vehicle guard locks and rechecks the authoritative GM vehicle status', async () => {
  const locks = [];
  let where;
  const transaction = {
    $queryRaw: async () => { locks.push('team'); },
    $queryRawUnsafe: async (_sql, id) => { locks.push(id); },
    vehicle: { findFirst: async (query) => { where = query.where; return null; } },
  };
  assert.equal(await lockCallableVehicle(transaction, { id: 'v', ccmId: 'team', physicalVehicleId: 'p' }), false);
  assert.deepEqual(locks, ['team', 'p']);
  assert.equal(where.status, 'ACTIVE');
  assert.equal(where.deactivatedAt, null);
});

test('ticket APIs deny administrator access and preserve role-scoped paginated search', async (t) => {
  const denied = response();
  await listDeactivationTickets({ user: { role: 'ADMIN' }, query: {} }, denied);
  assert.equal(denied.statusCode, 403);
  const gmCreate = response();
  await createDeactivationTicket({ user: { role: 'GM' }, body: {} }, gmCreate);
  assert.equal(gmCreate.statusCode, 403);

  const original = {
    findMany: prisma.vehicleDeactivationTicket.findMany,
    count: prisma.vehicleDeactivationTicket.count,
    transaction: prisma.$transaction,
  };
  t.after(() => {
    prisma.vehicleDeactivationTicket.findMany = original.findMany;
    prisma.vehicleDeactivationTicket.count = original.count;
    prisma.$transaction = original.transaction;
  });
  let options;
  prisma.vehicleDeactivationTicket.findMany = (query) => { options = query; return Promise.resolve([{ id: 'ticket' }]); };
  prisma.vehicleDeactivationTicket.count = () => Promise.resolve(21);
  prisma.$transaction = (queries) => Promise.all(queries);
  const result = response();
  await listDeactivationTickets({
    user: { id: 'cre', role: 'CRE', ccmId: 'team' },
    query: { status: 'pending', search: 'DT-1' },
  }, result);
  assert.equal(result.body.total, 21);
  assert.equal(result.body.limit, 20);
  assert.equal(result.body.hasMore, true);
  assert.deepEqual(options.where.AND[0], { createdById: 'cre' });
  assert.deepEqual(options.where.AND[1], { source: 'CRE_SUBMITTED' });
  assert.deepEqual(options.where.AND[2], { status: 'PENDING' });
  assert.equal(options.where.AND[3].OR[0].ticketCode.contains, 'DT-1');
  assert.deepEqual(options.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
});

test('responsible CCM can reject a pending ticket with an audited decision', async (t) => {
  const originalFind = prisma.vehicleDeactivationTicket.findFirst;
  const originalTransaction = prisma.$transaction;
  t.after(() => {
    prisma.vehicleDeactivationTicket.findFirst = originalFind;
    prisma.$transaction = originalTransaction;
  });
  const ticket = {
    id: 'ticket', ticketCode: 'DT-1', vehicleId: 'v', physicalVehicleId: 'p',
    vinSnapshot: 'VIN', status: 'PENDING', physicalVehicle: { deactivatedAt: null },
    vehicle: { status: 'ACTIVE' },
  };
  prisma.vehicleDeactivationTicket.findFirst = async () => ({ vehicleId: 'v', physicalVehicleId: 'p', vinSnapshot: 'VIN' });
  let update;
  let audit;
  prisma.$transaction = (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    vehicleDeactivationTicket: {
      findFirst: async ({ where }) => {
        assert.equal(where.physicalVehicleId, 'p');
        assert.deepEqual(where.vehicle, { is: { ccmId: 'team' } });
        return ticket;
      },
      updateMany: async (query) => { update = query; return { count: 1 }; },
    },
    auditLog: { create: async (query) => { audit = query.data; } },
  });
  const res = response();
  await decideDeactivationTicket({
    user: { id: 'ccm', name: 'Manager', role: 'CCM', ccmId: 'team' },
    params: { id: 'ticket' }, body: { decision: 'REJECTED', rejectionRemarks: ' Not sold ' },
  }, res);
  assert.equal(res.body.ticket.status, 'REJECTED');
  assert.equal(update.data.rejectionRemarks, 'Not sold');
  assert.equal(update.data.decisionById, 'ccm');
  assert.equal(audit.action, 'DEACTIVATION_REJECTED');
});

test('only the responsible CCM can reject and rejection remarks are mandatory', async (t) => {
  const request = { params: { id: 'ticket' }, body: { decision: 'REJECTED', rejectionRemarks: 'Incorrect' } };
  for (const role of ['CRE', 'GM', 'ADMIN']) {
    const res = response();
    await decideDeactivationTicket({ ...request, user: { role, ccmId: 'team' } }, res);
    assert.equal(res.statusCode, 403);
  }
  const missingRemarks = response();
  await decideDeactivationTicket({ ...request, user: { role: 'CCM', ccmId: 'team' }, body: { decision: 'REJECTED' } }, missingRemarks);
  assert.equal(missingRemarks.statusCode, 400);
  const originalFind = prisma.vehicleDeactivationTicket.findFirst;
  t.after(() => { prisma.vehicleDeactivationTicket.findFirst = originalFind; });
  prisma.vehicleDeactivationTicket.findFirst = async ({ where }) => {
    assert.deepEqual(where.vehicle, { is: { ccmId: 'other-team' } });
    return null;
  };
  const otherTeam = response();
  await decideDeactivationTicket({ ...request, user: { role: 'CCM', ccmId: 'other-team' } }, otherTeam);
  assert.equal(otherTeam.statusCode, 404);
});

test('resubmission creates a linked ticket and rejects a duplicate pending VIN', async (t) => {
  const originalFind = prisma.vehicle.findFirst;
  const originalTransaction = prisma.$transaction;
  t.after(() => { prisma.vehicle.findFirst = originalFind; prisma.$transaction = originalTransaction; });
  prisma.vehicle.findFirst = async () => ({ vin: 'VIN', physicalVehicleId: 'p' });
  let pending = false;
  let created;
  let audit;
  prisma.$transaction = (callback) => callback({
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    vehicle: { findFirst: async () => ({
      id: 'v', physicalVehicleId: 'p', ccmId: 'team', customerId: 'customer',
      vin: 'VIN', registrationNumber: 'REG', status: 'ACTIVE',
      physicalVehicle: { deactivatedAt: null },
      customer: { fullName: 'Customer', mobileNumber: '123' },
    }) },
    vehicleDeactivationTicket: {
      findFirst: async ({ where }) => where.id ? { id: 'old', status: 'REJECTED' } : pending ? { id: 'new' } : null,
      create: async ({ data }) => { created = data; pending = true; return { ...data, id: 'new', ticketCode: 'DT-002' }; },
    },
    user: { findFirst: async () => ({ id: 'ccm' }) },
    auditLog: { create: async ({ data }) => { audit = data; } },
  });
  const req = {
    user: { id: 'cre', name: 'Creator', role: 'CRE', ccmId: 'team' },
    params: { id: 'old' }, body: { vehicleId: 'v', reason: 'OTHER', remarks: 'Sold' },
  };
  const submitted = response();
  await resubmitDeactivationTicket(req, submitted);
  assert.equal(submitted.statusCode, 201);
  assert.equal(created.previousTicketId, 'old');
  assert.equal(audit.action, 'DEACTIVATION_RESUBMITTED');
  const duplicate = response();
  await createDeactivationTicket(req, duplicate);
  assert.equal(duplicate.statusCode, 409);
  assert.match(duplicate.body.message, /pending/i);
});
