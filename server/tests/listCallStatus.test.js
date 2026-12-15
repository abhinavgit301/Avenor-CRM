import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyWarrantyCase } from '../src/utils/serviceCalendar.js';
import { freeServiceCallStatus, warrantyDisplayCallsWhere } from '../src/utils/listCallStatus.js';

test('free-service status keeps the latest answered outcome and latest attempt separate', () => {
  const date = new Date('2026-01-02T00:00:00Z');
  for (const [outcome, status] of [
    ['CONTACTED', 'Contacted'], ['NOT_INTERESTED', 'Contacted'], ['OTHER', 'Contacted'],
    ['ALREADY_SERVICED', 'Already serviced'], ['APPOINTMENT_SET', 'Appointment'],
    ['CALLBACK', 'Follow-up'], ['FOLLOW_UP_LATER', 'Follow-up'],
  ]) {
    const result = freeServiceCallStatus([
      { outcome: 'NO_RESPONSE', createdAt: date },
      { outcome, createdAt: new Date('2026-01-01T00:00:00Z') },
    ]);
    assert.equal(result.callStatus, status, outcome);
    assert.deepEqual(result.lastCall, { outcome: 'NO_RESPONSE', createdAt: date });
  }
  for (const outcome of ['NO_RESPONSE', 'WRONG_NUMBER']) {
    assert.equal(freeServiceCallStatus([{ outcome, createdAt: date }]).callStatus, 'Not contacted');
  }
});

test('warranty display includes only explicitly marked profile calls without changing reporting', () => {
  const expiryDate = new Date('2026-04-20T00:00:00Z');
  const now = new Date('2026-03-01T00:00:00Z');
  const call = { outcome: 'CONTACTED', callSource: 'SERVICE', createdAt: now };
  const classify = (entry, includeProfileCalls) => classifyWarrantyCase({
    expiryDate, calls: [entry], now, timeZone: 'Asia/Kolkata', includeProfileCalls,
  }).contacted;
  assert.equal(classify({ ...call, callOrigin: null }, true), false);
  assert.equal(classify({ ...call, callOrigin: 'PROFILE' }, false), false);
  assert.equal(classify({ ...call, callOrigin: 'PROFILE' }, true), true);
  assert.equal(classify({ ...call, callOrigin: 'PROFILE', outcome: 'WRONG_NUMBER' }, true), false);
  assert.equal(classify({ ...call, callOrigin: 'PROFILE', createdAt: new Date('2026-04-22T00:00:00Z') }, true), false);
});

test('warranty display query retains existing workshop and vehicle visibility constraints', () => {
  const visibility = { ccmId: 'team', OR: [{ vehicleId: null }, { vehicle: { is: { ccmId: 'team' } } }], AND: [{ assigned: true }] };
  const where = warrantyDisplayCallsWhere(visibility, ['vehicle']);
  assert.equal(where.ccmId, 'team');
  assert.deepEqual(where.OR, visibility.OR);
  assert.deepEqual(where.vehicleId, { in: ['vehicle'] });
  assert.deepEqual(where.AND, [
    { assigned: true },
    { OR: [{ callSource: 'WARRANTY' }, { callSource: 'SERVICE', callOrigin: 'PROFILE' }] },
  ]);
});
