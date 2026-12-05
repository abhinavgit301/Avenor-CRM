import test from 'node:test';
import assert from 'node:assert/strict';
import { createDateComponentMatcher, dateComponentRange, parseDateComponents } from '../src/utils/dateComponents.js';

test('independent date components match workshop calendar dates and retain nulls only without filters', () => {
  const date = new Date('2024-11-14T18:30:00Z');
  for (const filters of [
    {}, { dateYear: 2024 }, { dateMonth: 11 }, { dateDay: 15 },
    { dateYear: 2024, dateMonth: 11 }, { dateYear: 2024, dateDay: 15 },
    { dateMonth: 11, dateDay: 15 }, { dateYear: 2024, dateMonth: 11, dateDay: 15 },
  ]) assert.equal(createDateComponentMatcher(filters, 'Asia/Kolkata')(date), true, JSON.stringify(filters));
  assert.equal(createDateComponentMatcher({}, 'Asia/Kolkata')(null), true);
  assert.equal(createDateComponentMatcher({ dateDay: 15 }, 'Asia/Kolkata')(null), false);
  assert.equal(createDateComponentMatcher({ dateDay: 15 }, 'Asia/Kolkata')(new Date('2024-11-14T18:29:59Z')), false);
});

test('invalid inputs and impossible dates do not normalize', () => {
  for (const query of [
    { dateYear: '99' }, { dateYear: '9999' }, { dateYear: '2024.0' },
    { dateMonth: '0' }, { dateDay: '32' }, { dateDay: ['1', '2'] }, { dateYear: '' },
  ]) assert.ok(parseDateComponents(query).error, JSON.stringify(query));
  assert.deepEqual(parseDateComponents({ dateYear: '100', dateMonth: '2', dateDay: '29' }).filters,
    { dateYear: 100, dateMonth: 2, dateDay: 29 });
  assert.equal(parseDateComponents({ dateYear: '9998' }).filters.dateYear, 9998);
  assert.equal(createDateComponentMatcher({ dateMonth: 4, dateDay: 31 })(new Date()), false);
  assert.equal(createDateComponentMatcher({ dateYear: 2025, dateMonth: 2, dateDay: 29 })(new Date()), false);
  const leap = new Date('2024-02-29T10:00:00Z');
  assert.equal(createDateComponentMatcher({ dateMonth: 2, dateDay: 29 }, 'Asia/Kolkata')(leap), true);
  assert.equal(createDateComponentMatcher({ dateYear: 2024, dateMonth: 2, dateDay: 29 }, 'Asia/Kolkata')(leap), true);
});

test('contiguous ranges use workshop-local inclusive and exclusive boundaries', () => {
  const range = dateComponentRange({ dateYear: 2024, dateMonth: 11, dateDay: 15 }, 'Asia/Kolkata');
  assert.equal(range.gte.toISOString(), '2024-11-14T18:30:00.000Z');
  assert.equal(range.lt.toISOString(), '2024-11-15T18:30:00.000Z');
  assert.equal(dateComponentRange({ dateMonth: 11 }), null);
});
