import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import { listFollowUps } from '../src/controllers/callWorkflowController.js';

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
