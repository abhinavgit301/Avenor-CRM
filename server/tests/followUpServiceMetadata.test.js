import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import { applyCallFollowUpTransition, listFollowUps } from '../src/controllers/callWorkflowController.js';

test('Service follow-ups include lifecycle fields from an authorized matching Master Call List vehicle', async (t) => {
  const previousConsistentReads = process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
  const originals = {
    followUps: prisma.followUp.findMany,
    count: prisma.followUp.count,
    master: prisma.masterCallList.findMany,
    users: prisma.user.findMany,
    callLog: prisma.callLog.findMany,
  };
  process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = 'false';
  t.after(() => {
    if (previousConsistentReads === undefined) delete process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
    else process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = previousConsistentReads;
    prisma.followUp.findMany = originals.followUps;
    prisma.followUp.count = originals.count;
    prisma.masterCallList.findMany = originals.master;
    prisma.user.findMany = originals.users;
    prisma.callLog.findMany = originals.callLog;
  });

  prisma.followUp.findMany = async () => [{
    id: 'follow-up-1',
    customerId: 'customer-1',
    vehicleId: 'vehicle-1',
    ccmId: 'team-1',
    source: 'SERVICE',
    status: 'pending',
    followUpAt: new Date('2026-12-10T00:00:00Z'),
    customer: { id: 'customer-1', fullName: 'Customer One', mobileNumber: '1234567890' },
    vehicle: {
      id: 'vehicle-1', vin: 'VIN-1', model: 'Model One',
      registrationNumber: 'REG-1', saleDate: new Date('2024-01-15T00:00:00Z'),
    },
    cre: null,
    milestone: null,
  }];
  prisma.followUp.count = async () => 1;
  prisma.user.findMany = async () => [];
  prisma.callLog.findMany = async () => [];
  let masterQuery;
  prisma.masterCallList.findMany = async (args) => {
    masterQuery = args;
    return [{
      id: 'master-1',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      ccmId: 'team-1',
      ownerUserId: null,
      customerName: 'Customer One',
      mobileNumber: '1234567890',
      vin: 'VIN-1',
      status: 'pending',
      registrationNumber: 'REG-1',
      vehicle: {
        id: 'vehicle-1',
        customerId: 'customer-1',
        model: 'Model One',
        saleDate: new Date('2024-01-15T00:00:00Z'),
        registrationNumber: 'REG-1',
        physicalVehicleId: 'physical-1',
        physicalVehicle: {
          workshopVisits: [{
            id: 'visit-1',
            ccmId: 'team-1',
            visitDate: new Date('2025-12-01T00:00:00Z'),
            importedDetails: { workType: 'Paid Service' },
          }],
        },
        allocations: [],
        monthlyDataEntries: [],
        appointments: [],
        customer: { appointments: [] },
      },
    }];
  };

  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await listFollowUps({
    user: { id: 'ccm-user', role: 'CCM', ccmId: 'team-1' },
    query: { source: 'SERVICE', limit: '50', offset: '0' },
  }, response);

  const serviceRecord = response.body.followUps[0].serviceRecord;
  assert.ok(serviceRecord);
  assert.equal(serviceRecord.vehicleId, 'vehicle-1');
  assert.ok(serviceRecord.vehicleAgeMonths > 0);
  assert.ok(serviceRecord.type);
  assert.ok(serviceRecord.dueDate instanceof Date);
  assert.equal(serviceRecord.dueDate.getFullYear(), 2026);
  assert.equal(serviceRecord.dueDate.getMonth(), 11);
  assert.equal(serviceRecord.dueDate.getDate(), 1);
  assert.equal(masterQuery.where.AND[0].ccmId, 'team-1');
  assert.deepEqual(masterQuery.where.AND[1], { vehicleId: { in: ['vehicle-1'] } });
});

test('Service follow-ups map Follow-up status to Not contacted in follow-up queue filtering', async (t) => {
  const previousConsistentReads = process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
  const originals = {
    followUps: prisma.followUp.findMany,
    count: prisma.followUp.count,
    master: prisma.masterCallList.findMany,
    users: prisma.user.findMany,
    callLog: prisma.callLog.findMany,
  };
  process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = 'false';
  t.after(() => {
    if (previousConsistentReads === undefined) delete process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
    else process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = previousConsistentReads;
    prisma.followUp.findMany = originals.followUps;
    prisma.followUp.count = originals.count;
    prisma.masterCallList.findMany = originals.master;
    prisma.user.findMany = originals.users;
    prisma.callLog.findMany = originals.callLog;
  });

  prisma.followUp.findMany = async () => [{
    id: 'follow-up-1',
    customerId: 'customer-1',
    vehicleId: 'vehicle-1',
    ccmId: 'team-1',
    source: 'SERVICE',
    status: 'pending',
    followUpAt: new Date('2026-12-10T00:00:00Z'),
    customer: { id: 'customer-1', fullName: 'Customer One', mobileNumber: '1234567890' },
    vehicle: {
      id: 'vehicle-1', vin: 'VIN-1', model: 'Model One',
      registrationNumber: 'REG-1', saleDate: new Date('2024-01-15T00:00:00Z'),
    },
    cre: null,
    milestone: null,
  }];
  prisma.followUp.count = async () => 1;
  prisma.user.findMany = async () => [];
  prisma.callLog.findMany = async () => [{
    id: 'call-1',
    customerId: 'customer-1',
    vehicleId: 'vehicle-1',
    outcome: 'FOLLOW_UP_LATER',
    createdAt: new Date('2026-12-02T10:00:00Z'),
  }];
  prisma.masterCallList.findMany = async () => [{
    id: 'master-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ccmId: 'team-1',
    ownerUserId: null,
    customerName: 'Customer One',
    mobileNumber: '1234567890',
    vin: 'VIN-1',
    status: 'follow-up',
    registrationNumber: 'REG-1',
    vehicle: {
      id: 'vehicle-1',
      customerId: 'customer-1',
      model: 'Model One',
      saleDate: new Date('2024-01-15T00:00:00Z'),
      registrationNumber: 'REG-1',
      physicalVehicleId: 'physical-1',
      physicalVehicle: { workshopVisits: [] },
      allocations: [],
      monthlyDataEntries: [],
      appointments: [],
      customer: { appointments: [] },
    },
  }];

  const makeRes = () => ({ statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

  const notContactedRes = makeRes();
  await listFollowUps({
    user: { id: 'ccm-user', role: 'CCM', ccmId: 'team-1' },
    query: { source: 'SERVICE', contactStatus: 'Not contacted', limit: '50', offset: '0' },
  }, notContactedRes);
  assert.equal(notContactedRes.statusCode, 200);
  assert.equal(notContactedRes.body.followUps.length, 1);

  const followUpRes = makeRes();
  await listFollowUps({
    user: { id: 'ccm-user', role: 'CCM', ccmId: 'team-1' },
    query: { source: 'SERVICE', contactStatus: 'Follow-up', limit: '50', offset: '0' },
  }, followUpRes);
  assert.equal(followUpRes.statusCode, 200);
  assert.equal(followUpRes.body.followUps.length, 0);
});

test('applyCallFollowUpTransition updates time in place on same day and marks prior follow-up rescheduled on different day', async () => {
  const updates = [];
  const creates = [];
  const transaction = {
    followUp: {
      update: async (args) => { updates.push(args); return { id: args.where.id, ...args.data }; },
      create: async (args) => { creates.push(args); return { id: 'new-fu', status: 'pending', ...args.data }; },
      updateMany: async () => ({ count: 0 }),
    },
  };

  // Same workshop day (16 Dec 11:00 IST -> 16 Dec 15:00 IST): updates followUpAt in place, keeps pending
  const sameDayResult = await applyCallFollowUpTransition(transaction, {
    open: [{ id: 'fu-16', followUpAt: new Date('2026-12-16T05:30:00Z') }],
    followUpAt: new Date('2026-12-16T09:30:00Z'),
    customerId: 'customer-1',
    callSource: 'SERVICE',
    creId: 'cre-1',
    data: { followUpAt: new Date('2026-12-16T09:30:00Z'), category: 'FOLLOW_UP_LATER', notes: 'Afternoon', vehicleId: 'v-1', ccmId: 'team-1', milestoneId: null },
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].where.id, 'fu-16');
  assert.equal(updates[0].data.followUpAt.toISOString(), '2026-12-16T09:30:00.000Z');
  assert.equal(updates[0].data.status, undefined);
  assert.equal(creates.length, 0);
  assert.equal(sameDayResult.id, 'fu-16');

  // Different workshop day (16 Dec -> 17 Dec): marks 16 Dec rescheduled without changing its date, creates new pending on 17 Dec
  updates.length = 0;
  creates.length = 0;
  const crossDayResult = await applyCallFollowUpTransition(transaction, {
    open: [{ id: 'fu-16', followUpAt: new Date('2026-12-16T05:30:00Z') }],
    followUpAt: new Date('2026-12-17T05:30:00Z'),
    customerId: 'customer-1',
    callSource: 'SERVICE',
    creId: 'cre-1',
    data: { followUpAt: new Date('2026-12-17T05:30:00Z'), category: 'FOLLOW_UP_LATER', notes: 'Tomorrow', vehicleId: 'v-1', ccmId: 'team-1', milestoneId: null },
  });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], { where: { id: 'fu-16' }, data: { status: 'rescheduled' } });
  assert.equal(creates.length, 1);
  assert.equal(creates[0].data.followUpAt.toISOString(), '2026-12-17T05:30:00.000Z');
  assert.equal(crossDayResult.id, 'new-fu');
});

test('listFollowUps surfaces rescheduled follow-ups as Follow-up and pending follow-ups as Not contacted', async (t) => {
  const previousConsistentReads = process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
  const originals = {
    followUps: prisma.followUp.findMany,
    count: prisma.followUp.count,
    master: prisma.masterCallList.findMany,
    users: prisma.user.findMany,
    callLog: prisma.callLog.findMany,
  };
  process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = 'false';
  t.after(() => {
    if (previousConsistentReads === undefined) delete process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
    else process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = previousConsistentReads;
    prisma.followUp.findMany = originals.followUps;
    prisma.followUp.count = originals.count;
    prisma.masterCallList.findMany = originals.master;
    prisma.user.findMany = originals.users;
    prisma.callLog.findMany = originals.callLog;
  });

  const rows = [
    {
      id: 'fu-16',
      customerId: 'customer-1',
      vehicleId: 'vehicle-1',
      ccmId: 'team-1',
      source: 'SERVICE',
      status: 'rescheduled',
      followUpAt: new Date('2026-12-16T05:30:00Z'),
      customer: { id: 'customer-1', fullName: 'Customer One', mobileNumber: '1234567890' },
      vehicle: { id: 'vehicle-1', vin: 'VIN-1', model: 'Model One', registrationNumber: 'REG-1', saleDate: new Date('2024-01-15T00:00:00Z') },
      cre: null,
      milestone: null,
    },
    {
      id: 'fu-17',
      customerId: 'customer-1',
      vehicleId: 'vehicle-1',
      ccmId: 'team-1',
      source: 'SERVICE',
      status: 'pending',
      followUpAt: new Date('2026-12-17T05:30:00Z'),
      customer: { id: 'customer-1', fullName: 'Customer One', mobileNumber: '1234567890' },
      vehicle: { id: 'vehicle-1', vin: 'VIN-1', model: 'Model One', registrationNumber: 'REG-1', saleDate: new Date('2024-01-15T00:00:00Z') },
      cre: null,
      milestone: null,
    },
  ];
  prisma.followUp.findMany = async () => rows;
  prisma.followUp.count = async () => rows.length;
  prisma.user.findMany = async () => [];
  prisma.callLog.findMany = async () => [];
  prisma.masterCallList.findMany = async () => [{
    id: 'master-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ccmId: 'team-1',
    ownerUserId: null,
    customerName: 'Customer One',
    mobileNumber: '1234567890',
    vin: 'VIN-1',
    status: 'follow-up',
    registrationNumber: 'REG-1',
    vehicle: {
      id: 'vehicle-1', customerId: 'customer-1', model: 'Model One', saleDate: new Date('2024-01-15T00:00:00Z'),
      registrationNumber: 'REG-1', physicalVehicleId: 'physical-1',
      physicalVehicle: { workshopVisits: [] }, allocations: [], monthlyDataEntries: [], appointments: [], customer: { appointments: [] },
    },
  }];

  const makeRes = () => ({ statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });

  const followUpFilterRes = makeRes();
  await listFollowUps({
    user: { id: 'ccm-user', role: 'CCM', ccmId: 'team-1' },
    query: { source: 'SERVICE', contactStatus: 'Follow-up', limit: '50', offset: '0' },
  }, followUpFilterRes);
  assert.deepEqual(followUpFilterRes.body.followUps.map((f) => f.id), ['fu-16']);

  const notContactedFilterRes = makeRes();
  await listFollowUps({
    user: { id: 'ccm-user', role: 'CCM', ccmId: 'team-1' },
    query: { source: 'SERVICE', contactStatus: 'Not contacted', limit: '50', offset: '0' },
  }, notContactedFilterRes);
  assert.deepEqual(notContactedFilterRes.body.followUps.map((f) => f.id), ['fu-17']);
});
