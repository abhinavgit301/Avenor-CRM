import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeDurations } from '../scripts/performance/due-parity.mjs';

test('due consistent-read benchmark uses nearest-rank percentile reporting', () => {
  assert.deepEqual(summarizeDurations(Array.from({ length: 20 }, (_, index) => index + 1)), {
    samples: 20,
    p50Ms: 10,
    p95Ms: 19,
    p99Ms: null,
  });
  assert.deepEqual(summarizeDurations(Array.from({ length: 100 }, (_, index) => index + 1)), {
    samples: 100,
    p50Ms: 50,
    p95Ms: 95,
    p99Ms: 99,
  });
});
