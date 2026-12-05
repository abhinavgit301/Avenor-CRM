import assert from 'node:assert/strict';
import test from 'node:test';
import { customerListOrigin } from '../src/utils/customerListOrigin.js';

for (const [view, list] of [
  ['Due 6-Month', 'due_6_month'],
  ['Due 1-Year', 'due_1_year'],
  ['Warranty', 'warranty'],
  ['Free Service', 'free_service'],
  ['Master list', 'master'],
]) {
  test(`${view} retains its row and filter context`, () => {
    const filters = { search: 'search', serviceListFilters: { status: 'active' } };
    const origin = customerListOrigin(view, {
      id: 'list-row', customerId: 'customer', vehicleId: 'vehicle', milestoneId: 'milestone',
    }, filters);
    filters.serviceListFilters.status = 'changed';
    assert.deepEqual(origin, {
      list, rowId: 'list-row', vehicleId: 'vehicle', milestoneId: 'milestone',
      filters: { search: 'search', serviceListFilters: { status: 'active' } },
    });
  });
}

test('unsupported views and records without a row identity have no list context', () => {
  assert.equal(customerListOrigin('Customers', { id: 'customer' }, {}), null);
  assert.equal(customerListOrigin('Warranty', { customerId: 'customer' }, {}), null);
});
