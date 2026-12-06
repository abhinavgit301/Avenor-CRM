import assert from 'node:assert/strict';
import test from 'node:test';
import { customerListOrigin } from './customerListOrigin.js';

test('Free Service origins retain vehicle and milestone identity', () => {
  const filters = { search: 'customer', serviceListFilters: { milestone: '2' } };
  const origin = customerListOrigin('Free Service', {
    id: 'milestone-2',
    customerId: 'customer-1',
    vehicleId: 'vehicle-1',
    milestoneId: 'milestone-2',
  }, filters);

  assert.deepEqual(origin, {
    list: 'free_service',
    rowId: 'milestone-2',
    vehicleId: 'vehicle-1',
    milestoneId: 'milestone-2',
    filters,
  });
  assert.notEqual(origin.filters.serviceListFilters, filters.serviceListFilters);
});

test('follow-up origins preserve nested service and date filters', () => {
  const filters = {
    search: 'customer',
    serviceListFilters: { contactStatus: 'Not contacted' },
    followUpDateFilters: { followUpFrom: '2026-01-01', followUpTo: '2026-01-31' },
  };
  const origin = customerListOrigin('Follow-up Warranty', { id: 'follow-up-1' }, filters);

  assert.deepEqual(origin, {
    list: 'follow_up_warranty',
    rowId: 'follow-up-1',
    vehicleId: null,
    milestoneId: null,
    filters,
  });
});
