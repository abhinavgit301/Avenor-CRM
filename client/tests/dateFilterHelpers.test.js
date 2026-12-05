import test from 'node:test';
import assert from 'node:assert/strict';
import { formatWorkshopDate, masterListQuery } from '../src/utils/crmHelpers.js';

test('master list query serializes independent date components', () => {
  const params = new URLSearchParams(masterListQuery({ search: '', dateMonth: '11', dateDay: '15' }));
  assert.equal(params.get('dateYear'), null);
  assert.equal(params.get('dateMonth'), '11');
  assert.equal(params.get('dateDay'), '15');
});

test('workshop date display does not depend on browser-local timezone', () => {
  const value = '2024-11-14T18:30:00Z';
  assert.match(formatWorkshopDate(value, 'Asia/Kolkata', true), /15 Nov 2024/);
  assert.match(formatWorkshopDate(value, 'UTC', true), /14 Nov 2024/);
});
