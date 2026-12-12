import test from 'node:test';
import assert from 'node:assert/strict';
import { createCallLog, createFollowUp } from '../src/controllers/callWorkflowController.js';
import { createManualCallListEntry } from '../src/controllers/recordsController.js';
import { prisma } from '../src/config/prisma.js';
import { isVehicleAssignedToCre } from '../src/utils/creAccess.js';
import { snapshotInvalidationMock } from '../test-support/snapshotInvalidationMock.js';
import { isPerformanceAggregateMaintenanceEnabled } from '../src/utils/performanceSnapshotState.js';
import { serviceCohortKey } from '../src/utils/serviceContactStatus.js';
import { workshopToday } from '../src/utils/workshopTime.js';

function mockRes() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function makeVehicle(id, ccmId, allocations = [], masterCallListEntries = []) {
  return { id, ccmId, physicalVehicleId: `physical-${id}`, allocations, masterCallListEntries };
}

function makeCustomer(id, ccmId, vehicles) {
  return { id, ccmId, vehicles };
}

async function withPrismaMocks(overrides, run) {
  const originals = Object.fromEntries(Object.entries(overrides).map(([path]) => {
    const [model, method] = path.split('.');
    return [path, model === '$transaction' ? prisma.$transaction : prisma[model][method]];
  }));
  for (const [path, implementation] of Object.entries(overrides)) {
    const [model, method] = path.split('.');
    if (model === '$transaction') prisma.$transaction = implementation;
    else prisma[model][method] = implementation;
  }
  try {
    await run();
  } finally {
    for (const [path, implementation] of Object.entries(originals)) {
      const [model, method] = path.split('.');
      if (model === '$transaction') prisma.$transaction = implementation;
      else prisma[model][method] = implementation;
    }
  }
}

test('manual repair-order entry normalizes the RO and checks duplicates within the selected CCM', async () => {
  let duplicateLookup;
  await withPrismaMocks({
    'user.findFirst': async () => ({ ccmId: 'ccm-a' }),
    'vehicle.findFirst': async () => ({ id: 'vehicle-a', registrationNumber: null }),
    'workshopVisit.findMany': async ({ where }) => {
      duplicateLookup = where;
      return [{
        ccmId: 'ccm-a',
        repairOrderNo: 'RO 100',
        normalizedRepairOrderNo: 'RO 100',
        vehicle: { vin: '1HGBH41JXZ' },
      }];
    },
  }, async () => {
    const res = mockRes();
    await createManualCallListEntry({
      user: { id: 'ccm-user-a', role: 'CCM', ccmId: 'ccm-a' },
      body: {
        roNumber: ' ro \t 100 ',
        vin: '1HGBH41JXZ',
        customerName: 'Customer',
        mobileNumber: '9000000000',
      },
    }, res);

    assert.equal(res.statusCode, 409);
    assert.deepEqual(duplicateLookup, {
      ccmId: 'ccm-a',
      normalizedRepairOrderNo: 'RO 100',
    });
  });
});

test('CRE cannot log a call for another CCM customer', async () => {
  const customerB = makeCustomer('customer-b', 'ccm-b', [
    makeVehicle('vehicle-b', 'ccm-b', [{ creId: 'cre-b1', ccmId: 'ccm-b', status: 'assigned' }]),
  ]);
  let writeCount = 0;
  await withPrismaMocks({
    'customer.findUnique': async () => customerB,
    '$transaction': async () => { writeCount += 1; },
  }, async () => {
    const res = mockRes();
    await createCallLog({
      user: { id: 'cre-a1', role: 'CRE', ccmId: 'ccm-a' },
      body: { customerId: 'customer-b', vehicleId: 'vehicle-b', outcome: 'CONTACTED' },
    }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(writeCount, 0);
  });
});

test('CRE assigned to one vehicle cannot call a sibling CRE vehicle', async () => {
  const customerA = makeCustomer('customer-a', 'ccm-a', [
    makeVehicle('vehicle-a1', 'ccm-a', [{ creId: 'cre-a1', ccmId: 'ccm-a', status: 'assigned' }]),
    makeVehicle('vehicle-a2', 'ccm-a', [{ creId: 'cre-a2', ccmId: 'ccm-a', status: 'assigned' }]),
  ]);
  let writeCount = 0;
  await withPrismaMocks({
    'customer.findUnique': async () => customerA,
    '$transaction': async () => { writeCount += 1; },
  }, async () => {
    const res = mockRes();
    await createCallLog({
      user: { id: 'cre-a1', role: 'CRE', ccmId: 'ccm-a' },
      body: { customerId: 'customer-a', vehicleId: 'vehicle-a2', outcome: 'CONTACTED' },
    }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(writeCount, 0);
  });
});

test('inactive allocations do not grant CRE call access', async () => {
  const customerA = makeCustomer('customer-a', 'ccm-a', [
    makeVehicle('vehicle-a', 'ccm-a', [{ creId: 'cre-a1', ccmId: 'ccm-a', status: 'completed' }]),
  ]);
  let writeCount = 0;
  await withPrismaMocks({
    'customer.findUnique': async () => customerA,
    '$transaction': async () => { writeCount += 1; },
  }, async () => {
    const res = mockRes();
    await createCallLog({
      user: { id: 'cre-a1', role: 'CRE', ccmId: 'ccm-a' },
      body: { customerId: 'customer-a', vehicleId: 'vehicle-a', outcome: 'CONTACTED' },
    }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(writeCount, 0);
  });
});

test('CCM vehicle call ownership comes from the vehicle, not customer attribution or the request body', async () => {
  const customerA = makeCustomer('customer-a', 'ccm-b', [makeVehicle('vehicle-a', 'ccm-a')]);
  let createArgs;
  const invalidation = {};
  const transaction = {
    ...snapshotInvalidationMock(invalidation),
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    vehicle: { findFirst: async () => ({ id: 'vehicle-a' }) },
    callLog: { create: async (args) => { createArgs = args; return { id: 'call-1' }; } },
    followUp: { findMany: async () => [] },
  };
  await withPrismaMocks({
    'customer.findUnique': async () => customerA,
    '$transaction': async (callback) => callback(transaction),
  }, async () => {
    const res = mockRes();
    await createCallLog({
      user: { id: 'ccm-user-a', role: 'CCM', ccmId: 'ccm-a' },
      body: { customerId: 'customer-a', vehicleId: 'vehicle-a', ccmId: 'ccm-b', outcome: 'CONTACTED' },
    }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(createArgs.data.ccmId, 'ccm-a');
    if (isPerformanceAggregateMaintenanceEnabled()) assert.equal(invalidation.revisions['ccm:ccm-a'], 1);
  });
});

test('Already Serviced records the originating list and changes only its call status', async () => {
  const now = new Date();
  const today = workshopToday(now);
  const user = { id: 'cre-a', name: 'CRE A', role: 'CRE', ccmId: 'ccm-a', freeServiceEnabled: true };
  for (const [origin, months] of [['MASTER', 6], ['SIX_MONTH', 6], ['ONE_YEAR', 12], ['FREE_SERVICE', null], ['PROFILE', 6]]) {
    const isFree = origin === 'FREE_SERVICE';
    const visits = isFree ? [] : [{
      visitDate: new Date(now.getFullYear(), now.getMonth() - months, 1),
      importedDetails: { workType: 'Paid Service' },
    }];
    const vehicle = {
      ...makeVehicle('vehicle-a', 'ccm-a',
        origin === 'PROFILE' ? [{ creId: user.id, ccmId: 'ccm-a', status: 'assigned' }] : [],
        origin === 'PROFILE' ? [] : [{ ownerUserId: user.id, ccmId: 'ccm-a' }]),
      physicalVehicleId: 'physical-a',
      saleDate: isFree ? new Date(today.getFullYear(), today.getMonth() - 2, today.getDate()) : null,
    };
    const customer = makeCustomer('customer-a', 'ccm-a', [vehicle]);
    const milestone = { id: 'milestone-a', vehicleId: vehicle.id, milestone: 1, dueDate: today };
    const writes = { calls: [], statuses: [], audits: [] };
    const transaction = {
      ...snapshotInvalidationMock(),
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      $queryRawUnsafe: async () => [],
      customer: { findUnique: async () => customer },
      masterCallList: { findFirst: async () => {
        assert.notEqual(origin, 'PROFILE');
        return { id: 'record-a' };
      } },
      workshopVisit: { findMany: async () => visits },
      freeServiceMilestone: { findUnique: async () => milestone },
      vehicle: {
        findFirst: async () => ({ saleDate: vehicle.saleDate, physicalVehicle: { workshopVisits: visits } }),
        findUnique: async () => vehicle,
        update: async (args) => { writes.statuses.push(args.data); },
      },
      callLog: { create: async ({ data }) => {
        writes.calls.push(data);
        return { id: 'call-a', createdAt: now };
      } },
      followUp: { findMany: async () => [] },
      auditLog: { create: async ({ data }) => { writes.audits.push(data); } },
    };
    const body = {
      customerId: customer.id,
      vehicleId: vehicle.id,
      outcome: 'ALREADY_SERVICED',
      callSource: isFree ? 'FREE_SERVICE' : 'SERVICE',
      callOrigin: origin,
      ...(origin === 'PROFILE' ? {} : { originRecordId: 'record-a' }),
      ...(isFree ? { milestoneId: milestone.id } : {}),
      ...(origin === 'SIX_MONTH' || origin === 'ONE_YEAR'
        ? { expectedCohortKey: serviceCohortKey(origin === 'SIX_MONTH' ? '6m' : '1y', now) } : {}),
    };
    await withPrismaMocks({
      'customer.findUnique': async () => customer,
      'workshopVisit.findMany': async () => visits,
      'freeServiceMilestone.findUnique': async () => milestone,
      '$transaction': async (callback) => callback(transaction),
    }, async () => {
      const res = mockRes();
      res.locals = {};
      await createCallLog({ user, body }, res);
      assert.equal(res.statusCode, 201, origin);
      assert.equal(writes.calls[0].outcome, 'ALREADY_SERVICED');
      assert.equal(writes.audits[0].entityId, 'call-a');
      const details = JSON.parse(writes.audits[0].details);
      assert.equal(details.callOrigin, origin);
      assert.equal(details.originRecordId, origin === 'PROFILE' ? null : 'record-a');
      assert.equal(details.vehicleId, vehicle.id);
      assert.equal(details.milestoneId, isFree ? milestone.id : null);
      assert.equal(writes.statuses.length, isFree ? 0 : 1);
      if (!isFree) assert.equal(writes.statuses[0].serviceContactStatus, 'serviced');
      assert.deepEqual(res.locals.cacheInvalidation, { ccmIds: ['ccm-a'], kinds: isFree ? ['workflow'] : undefined });
    });
  }
});

test('profile calls link only the current Free Service milestone without changing Service follow-ups', async () => {
  const today = workshopToday();
  const saleDate = new Date(today.getFullYear(), today.getMonth() - 2, 1);
  const user = { id: 'cre-profile', role: 'CRE', ccmId: 'ccm-a', freeServiceEnabled: true };
  const vehicle = { ...makeVehicle('profile-vehicle', 'ccm-a', [{ creId: user.id, ccmId: 'ccm-a', status: 'assigned' }]), saleDate };
  const customer = makeCustomer('profile-customer', 'ccm-a', [vehicle]);
  const existing = { id: 'profile-milestone', vehicleId: vehicle.id, physicalVehicleId: vehicle.physicalVehicleId, milestone: 1, dueDate: today, status: 'pending' };
  for (const scenario of ['existing', 'missing', 'outside-window', 'non-profile', 'ambiguous']) {
    let call;
    let followUpWhere;
    let followUpData;
    let createdMilestone;
    const transaction = {
      ...snapshotInvalidationMock(),
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      $queryRawUnsafe: async () => [],
      vehicle: {
        findFirst: async () => ({ id: vehicle.id }),
        findUnique: async () => scenario === 'outside-window' ? { ...vehicle, saleDate: new Date(today.getFullYear(), today.getMonth(), 1) } : vehicle,
        update: async () => ({}),
      },
      workshopVisit: { findMany: async () => [] },
      freeServiceMilestone: {
        findMany: async () => scenario === 'ambiguous'
          ? [existing, { ...existing, id: 'other-milestone', milestone: 2 }]
          : scenario === 'existing' || scenario === 'non-profile' ? [existing] : [],
        upsert: async ({ create }) => { createdMilestone = create; return { id: 'created-milestone' }; },
      },
      callLog: {
        create: async ({ data }) => { call = data; return { id: 'call', ...data, createdAt: new Date() }; },
        count: async () => 1,
      },
      followUp: {
        findMany: async ({ where }) => { followUpWhere = where; return []; },
        create: async ({ data }) => { followUpData = data; return data; },
      },
    };
    await withPrismaMocks({
      'customer.findUnique': async () => customer,
      '$transaction': async (callback) => callback(transaction),
    }, async () => {
      const res = mockRes();
      res.locals = {};
      await createCallLog({
        user,
        body: {
          customerId: customer.id, vehicleId: vehicle.id, outcome: 'FOLLOW_UP_LATER',
          followUpAt: new Date(Date.now() + 86400000).toISOString(),
          ...(scenario === 'non-profile' ? {} : { callOrigin: 'PROFILE' }),
        },
      }, res);
      if (scenario === 'ambiguous') {
        assert.equal(res.statusCode, 409);
        assert.match(res.body.message, /Multiple Free Service milestones/);
        assert.equal(call, undefined);
        return;
      }
      assert.equal(res.statusCode, 201, scenario);
      assert.equal(call.callSource, 'SERVICE');
      assert.equal(call.callOrigin, scenario === 'non-profile' ? null : 'PROFILE');
      assert.equal(call.milestoneId, scenario === 'existing' ? existing.id : scenario === 'missing' ? 'created-milestone' : null, scenario);
      if (scenario !== 'non-profile') assert.deepEqual(res.locals.cacheInvalidation, { ccmIds: ['ccm-a'], kinds: undefined });
      assert.equal(followUpWhere.source, 'SERVICE');
      assert.equal(Object.hasOwn(followUpWhere, 'milestoneId'), false);
      assert.equal(followUpData.source, 'SERVICE');
      assert.equal(followUpData.milestoneId, null);
      if (scenario === 'missing') assert.equal(createdMilestone.milestone, 1);
      else assert.equal(createdMilestone, undefined);
    });
  }
});

test('Already Serviced from a profile rejects an assignment lost before the transaction', async () => {
  const user = { id: 'cre-a', role: 'CRE', ccmId: 'ccm-a' };
  const vehicle = makeVehicle('vehicle-a', 'ccm-a', [{ creId: user.id, ccmId: 'ccm-a', status: 'assigned' }]);
  const customer = makeCustomer('customer-a', 'ccm-a', [vehicle]);
  let writes = 0;
  const transaction = {
    $queryRaw: async () => [],
    $queryRawUnsafe: async () => [],
    vehicle: { findFirst: async () => ({ id: vehicle.id }) },
    customer: { findUnique: async () => makeCustomer(customer.id, customer.ccmId, [makeVehicle(vehicle.id, vehicle.ccmId)]) },
    callLog: { create: async () => { writes += 1; } },
  };
  await withPrismaMocks({
    'customer.findUnique': async () => customer,
    '$transaction': async (callback) => callback(transaction),
  }, async () => {
    const res = mockRes();
    await createCallLog({ user, body: {
      customerId: customer.id, vehicleId: vehicle.id, outcome: 'ALREADY_SERVICED', callOrigin: 'PROFILE',
    } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(writes, 0);
  });
});

test('Already Serviced rejects a changed cohort or lost list assignment before writing', async () => {
  const now = new Date();
  const user = { id: 'cre-a', role: 'CRE', ccmId: 'ccm-a' };
  const vehicle = {
    ...makeVehicle('vehicle-a', 'ccm-a', [], [{ ownerUserId: user.id, ccmId: 'ccm-a' }]),
    physicalVehicleId: 'physical-a',
    saleDate: null,
  };
  const customer = makeCustomer('customer-a', 'ccm-a', [vehicle]);
  const visits = [{ visitDate: new Date(now.getFullYear(), now.getMonth() - 6, 1), importedDetails: { workType: 'Paid Service' } }];
  for (const lostAssignment of [false, true]) {
    let writes = 0;
    const transaction = {
      $queryRaw: async () => [],
      $queryRawUnsafe: async () => [],
      customer: { findUnique: async () => customer },
      vehicle: { findFirst: async () => ({ id: vehicle.id }) },
      masterCallList: { findFirst: async () => lostAssignment ? null : { id: 'record-a' } },
      workshopVisit: { findMany: async () => visits },
      callLog: { create: async () => { writes += 1; } },
    };
    await withPrismaMocks({
      'customer.findUnique': async () => customer,
      '$transaction': async (callback) => callback(transaction),
    }, async () => {
      const res = mockRes();
      await createCallLog({ user, body: {
        customerId: customer.id, vehicleId: vehicle.id, outcome: 'ALREADY_SERVICED',
        callOrigin: 'SIX_MONTH', originRecordId: 'record-a', expectedCohortKey: '6m:2000-01',
      } }, res);
      assert.equal(res.statusCode, 409);
      assert.equal(writes, 0);
    });
  }
});

test('CRE follow-up ownership comes from the assigned vehicle despite customer attribution', async () => {
  const customerA = makeCustomer('customer-a', 'ccm-b', [
    makeVehicle('vehicle-a', 'ccm-a', [], [{ ownerUserId: 'cre-a1', ccmId: 'ccm-a' }]),
  ]);
  let createArgs;
  const invalidation = {};
  await withPrismaMocks({
    'customer.findUnique': async () => customerA,
    'followUp.create': async (args) => { createArgs = args; return { id: 'follow-up-1' }; },
    '$transaction': async (callback) => callback({
      followUp: prisma.followUp, ...snapshotInvalidationMock(invalidation),
      $queryRaw: async () => [], $queryRawUnsafe: async () => [],
      vehicle: { findFirst: async () => ({ id: 'vehicle-a' }) },
    }),
  }, async () => {
    const res = mockRes();
    await createFollowUp({
      user: { id: 'cre-a1', role: 'CRE', ccmId: 'ccm-a' },
      body: {
        customerId: 'customer-a',
        vehicleId: 'vehicle-a',
        category: 'callback',
        followUpAt: '2026-11-01T10:00:00Z',
        ccmId: 'ccm-b',
      },
    }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(createArgs.data.ccmId, 'ccm-a');
    assert.equal(createArgs.data.creId, 'cre-a1');
    if (isPerformanceAggregateMaintenanceEnabled()) assert.equal(invalidation.revisions['ccm:ccm-a'], 1);
  });
});

test('follow-up creation validates the specific CRE vehicle and milestone relationship', async () => {
  const customerA = makeCustomer('customer-a', 'ccm-a', [
    makeVehicle('vehicle-a', 'ccm-a', [], [{ ownerUserId: 'cre-a1', ccmId: 'ccm-a' }]),
  ]);
  let createCount = 0;
  await withPrismaMocks({
    'customer.findUnique': async () => customerA,
    'freeServiceMilestone.findUnique': async () => ({ vehicleId: 'vehicle-other' }),
    'followUp.create': async () => { createCount += 1; },
  }, async () => {
    const res = mockRes();
    await createFollowUp({
      user: { id: 'cre-a1', role: 'CRE', ccmId: 'ccm-a', freeServiceEnabled: true },
      body: {
        customerId: 'customer-a',
        vehicleId: 'vehicle-a',
        milestoneId: 'milestone-other',
        source: 'FREE_SERVICE',
        category: 'callback',
        followUpAt: '2026-11-01T10:00:00Z',
        ccmId: 'ccm-b',
      },
    }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(createCount, 0);
  });
});

test('paid-service history rejects new Free Service calls and follow-ups', async () => {
  const customer = makeCustomer('customer-a', 'ccm-a', [{
    id: 'vehicle-a',
    ccmId: 'ccm-a',
    physicalVehicleId: 'physical-a',
    saleDate: new Date('2024-01-01'),
    allocations: [],
    masterCallListEntries: [],
  }]);
  let writeCount = 0;
  await withPrismaMocks({
    'customer.findUnique': async () => customer,
    'freeServiceMilestone.findUnique': async () => ({
      vehicleId: 'vehicle-a',
      milestone: 1,
      dueDate: new Date('2024-03-01'),
      status: 'pending',
    }),
    'workshopVisit.findMany': async () => [{
      visitDate: new Date('2024-04-01'),
      importedDetails: { workType: 'Paid Service' },
    }],
    '$transaction': async () => { writeCount += 1; },
    'followUp.create': async () => { writeCount += 1; },
  }, async () => {
    const user = { id: 'ccm-user-a', role: 'CCM', ccmId: 'ccm-a' };
    const callResponse = mockRes();
    await createCallLog({
      user,
      body: {
        customerId: 'customer-a',
        vehicleId: 'vehicle-a',
        milestoneId: 'milestone-a',
        outcome: 'CONTACTED',
        callSource: 'FREE_SERVICE',
      },
    }, callResponse);
    assert.equal(callResponse.statusCode, 409);

    const followUpResponse = mockRes();
    await createFollowUp({
      user,
      body: {
        customerId: 'customer-a',
        vehicleId: 'vehicle-a',
        milestoneId: 'milestone-a',
        source: 'FREE_SERVICE',
        category: 'callback',
        followUpAt: '2026-11-20T10:00:00Z',
      },
    }, followUpResponse);
    assert.equal(followUpResponse.statusCode, 409);
    assert.equal(writeCount, 0);
  });
});

test('an early Free Service prevents new calls and follow-ups for the first milestone', async () => {
  const now = new Date();
  const saleDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 45);
  const visitDate = new Date(saleDate.getFullYear(), saleDate.getMonth(), saleDate.getDate() + 21);
  const customer = makeCustomer('customer-a', 'ccm-a', [{
    id: 'vehicle-a', ccmId: 'ccm-a', physicalVehicleId: 'physical-a', saleDate,
    allocations: [], masterCallListEntries: [],
  }]);
  let writeCount = 0;
  await withPrismaMocks({
    'customer.findUnique': async () => customer,
    'freeServiceMilestone.findUnique': async () => ({
      vehicleId: 'vehicle-a', milestone: 1, dueDate: new Date(now.getFullYear(), now.getMonth() + 1, now.getDate()), status: 'pending',
    }),
    'workshopVisit.findMany': async () => [{ visitDate, importedDetails: { serviceType: 'Free Service' } }],
    '$transaction': async () => { writeCount += 1; },
    'followUp.create': async () => { writeCount += 1; },
  }, async () => {
    const user = { id: 'ccm-user-a', role: 'CCM', ccmId: 'ccm-a' };
    const callResponse = mockRes();
    await createCallLog({
      user, body: { customerId: 'customer-a', vehicleId: 'vehicle-a', milestoneId: 'milestone-a', outcome: 'CONTACTED', callSource: 'FREE_SERVICE' },
    }, callResponse);
    assert.equal(callResponse.statusCode, 409);
    const followUpResponse = mockRes();
    await createFollowUp({
      user, body: { customerId: 'customer-a', vehicleId: 'vehicle-a', milestoneId: 'milestone-a', source: 'FREE_SERVICE', category: 'callback', followUpAt: new Date(now.getTime() + 86400000).toISOString() },
    }, followUpResponse);
    assert.equal(followUpResponse.statusCode, 409);
    assert.equal(writeCount, 0);
  });
});

test('duplicate representations of one visit do not block the next free-service follow-up', async () => {
  const now = new Date();
  const saleDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 45);
  const visitDate = new Date(saleDate.getFullYear(), saleDate.getMonth(), saleDate.getDate() + 21);
  const customer = makeCustomer('customer-a', 'ccm-a', [{
    id: 'vehicle-a', ccmId: 'ccm-a', physicalVehicleId: 'physical-a', saleDate,
    allocations: [], masterCallListEntries: [],
  }]);
  const visit = { id: 'one-visit', visitDate, importedDetails: { workType: 'Free Service' } };
  await withPrismaMocks({
    'customer.findUnique': async () => customer,
    'freeServiceMilestone.findUnique': async () => ({
      vehicleId: 'vehicle-a', milestone: 2, dueDate: new Date(now.getFullYear() + 1, now.getMonth(), now.getDate()), status: 'pending',
    }),
    'workshopVisit.findMany': async ({ select }) => {
      assert.equal(select.id, true);
      return [visit, { ...visit }];
    },
    '$transaction': async () => ({ id: 'new-follow-up' }),
  }, async () => {
    const response = mockRes();
    await createFollowUp({
      user: { id: 'ccm-user-a', role: 'CCM', ccmId: 'ccm-a' },
      body: {
        customerId: 'customer-a', vehicleId: 'vehicle-a', milestoneId: 'milestone-b',
        source: 'FREE_SERVICE', category: 'callback',
        followUpAt: new Date(now.getTime() + 86400000).toISOString(),
      },
    }, response);
    assert.equal(response.statusCode, 201);
  });
});

test('Master Call List reassignment is an independent valid CRE access grant', () => {
  const vehicle = makeVehicle('vehicle-a', 'ccm-a', [], [{ ownerUserId: 'cre-a2', ccmId: 'ccm-a' }]);
  assert.equal(isVehicleAssignedToCre(vehicle, { id: 'cre-a2', ccmId: 'ccm-a' }), true);
  assert.equal(isVehicleAssignedToCre(vehicle, { id: 'cre-a1', ccmId: 'ccm-a' }), false);
  assert.equal(isVehicleAssignedToCre(vehicle, { id: 'cre-a2', ccmId: 'ccm-b' }), false);
});
