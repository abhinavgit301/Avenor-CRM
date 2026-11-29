import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDuePresentation } from '../scripts/performance/due-shadow-presentation.mjs';

function record(id, overrides = {}) {
  return {
    id,
    dueDate: new Date('2026-11-01T00:00:00Z'),
    dueCategory: '1y',
    name: `Customer ${id}`,
    status: 'pending',
    ...overrides,
  };
}

test('presentation comparison verifies filters, ordering and pages', () => {
  const expected = [
    record('b', { dueDate: new Date('2026-11-02T00:00:00Z'), name: 'Beta' }),
    record('a', { name: 'Alpha' }),
  ];
  const actual = [record('a', { name: 'Alpha' }), record('b', { name: 'Beta', dueDate: new Date('2026-11-02T00:00:00Z') })];
  const result = compareDuePresentation(expected, actual, { query: { limit: '1', search: 'Alpha' } });
  assert.equal(result.expectedCount, 1);
  assert.equal(result.actualCount, 1);
  assert.equal(result.pageCount, 1);
  assert.equal(result.matches, true);
  assert.equal(result.orderDifference, 0);
});

test('presentation comparison detects membership and order differences', () => {
  const expected = [record('a'), record('b', { dueDate: new Date('2026-11-02T00:00:00Z') })];
  const missing = [record('a')];
  const mismatch = compareDuePresentation(expected, missing);
  assert.equal(mismatch.missing, 1);
  assert.equal(mismatch.matches, false);

  const statusExpected = [record('a', { status: 'pending' }), record('b', { status: 'pending' })];
  const reversed = [record('b', { status: 'pending' }), record('a', { status: 'contacted' })];
  const reversedResult = compareDuePresentation(statusExpected, reversed, { statusOrdering: true });
  assert.equal(reversedResult.orderDifference, 2);
  assert.equal(reversedResult.matches, false);

  const equal = compareDuePresentation(expected, [record('a'), record('b', { dueDate: new Date('2026-11-02T00:00:00Z') })]);
  assert.equal(equal.matches, true);
});

test('presentation comparison validates pagination and status cursors', () => {
  assert.throws(() => compareDuePresentation([], [], { query: { limit: '51' } }), /limit/);
  assert.throws(() => compareDuePresentation([], [], { cursor: 'not-a-cursor' }), /cursor/);
  assert.throws(() => compareDuePresentation([], [], {
    cursor: Buffer.from(JSON.stringify(['2026-11-01T00:00:00.000Z', 'a'])).toString('base64url'),
    statusOrdering: true,
  }), /outdated/);

  const records = [
    record('a', { status: 'pending' }),
    record('b', { status: 'contacted' }),
  ];
  const result = compareDuePresentation(records, records, {
    query: { limit: '1' },
    statusOrdering: true,
  });
  assert.equal(result.pageCount, 1);
  assert.equal(result.matches, true);
  assert.ok(result.nextCursor);
});

test('presentation comparison rejects invalid inputs', () => {
  assert.throws(() => compareDuePresentation(null, []), /record arrays/);
  assert.throws(() => compareDuePresentation([], [], { query: [] }), /query/);
  assert.throws(() => compareDuePresentation([record('a')], [record('a')], {
    query: { search: 'x'.repeat(201) },
  }), /search/);
});
