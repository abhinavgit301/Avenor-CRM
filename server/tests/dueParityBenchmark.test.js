import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDueCohort, compareDueSources, dueParityMatches, summarizeDurations } from '../scripts/performance/due-parity.mjs';

test('due parity detects missing, unexpected, changed, duplicated and reordered records', () => {
  const expected = [{ id: 'a', detail: { date: new Date('2026-01-01') } }, { id: 'b', value: 1 }];
  assert.deepEqual(compareDueCohort(expected, structuredClone(expected)), {
    expected: 2, actual: 2, missing: 0, unexpected: 0, changed: 0,
    duplicateExpected: 0, duplicateActual: 0, orderMatches: true,
  });
  const differences = compareDueCohort(expected, [{ id: 'b', value: 2 }, { id: 'c' }, { id: 'c' }]);
  assert.deepEqual(differences, {
    expected: 2, actual: 3, missing: 1, unexpected: 1, changed: 1,
    duplicateExpected: 0, duplicateActual: 1, orderMatches: false,
  });
  const reordered = compareDueCohort(expected, [...expected].reverse());
  assert.equal(reordered.orderMatches, false);
  assert.equal(dueParityMatches({ oneYear: reordered, sixMonth: compareDueCohort([], []) }), false);
  assert.equal(compareDueCohort([expected[0], expected[0]], [expected[0]]).duplicateExpected, 1);
});

test('source comparison alternates execution order and returns only aggregate differences', async () => {
  const order = [];
  const makeLoader = (name, value) => async () => {
    order.push(name);
    return { oneYear: value, sixMonth: [] };
  };
  const record = { id: 'private-id', name: 'private-name' };
  const equal = await compareDueSources({
    fullScan: makeLoader('full', [record]),
    candidateScan: makeLoader('candidate', [structuredClone(record)]),
    candidateFirst: true,
  });
  assert.deepEqual(order, ['candidate', 'full']);
  assert.equal(dueParityMatches(equal.comparison), true);
  assert.doesNotMatch(JSON.stringify(equal), /private-id|private-name/);
  assert.ok(equal.times.full >= 0 && equal.times.candidate >= 0);
  await assert.rejects(compareDueSources({
    fullScan: async () => { throw new Error('database unavailable'); },
    candidateScan: makeLoader('candidate', []),
  }), /database unavailable/);
});

test('duration summary uses nearest-rank percentiles and rejects empty samples', () => {
  assert.deepEqual(summarizeDurations([5, 1, 4, 3, 2]), {
    samples: 5, p50Ms: 3, p95Ms: null, p99Ms: null,
  });
  assert.deepEqual(summarizeDurations(Array.from({ length: 100 }, (_, index) => index + 1)), {
    samples: 100, p50Ms: 50, p95Ms: 95, p99Ms: 99,
  });
  assert.throws(() => summarizeDurations([]), /At least one/);
});
