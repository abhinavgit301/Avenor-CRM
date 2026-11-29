import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';

export function compareDueCohort(expected, actual) {
  const expectedById = new Map(expected.map((record) => [record.id, record]));
  const actualById = new Map(actual.map((record) => [record.id, record]));
  let missing = 0;
  let unexpected = 0;
  let changed = 0;
  for (const [id, record] of expectedById) {
    if (!actualById.has(id)) missing += 1;
    else if (!isDeepStrictEqual(record, actualById.get(id))) changed += 1;
  }
  for (const id of actualById.keys()) {
    if (!expectedById.has(id)) unexpected += 1;
  }
  const duplicateExpected = expected.length - expectedById.size;
  const duplicateActual = actual.length - actualById.size;
  const orderMatches = expected.length === actual.length
    && expected.every((record, index) => record.id === actual[index].id);
  return {
    expected: expected.length,
    actual: actual.length,
    missing,
    unexpected,
    changed,
    duplicateExpected,
    duplicateActual,
    orderMatches,
  };
}

export function dueParityMatches(comparison) {
  return ['oneYear', 'sixMonth'].every((name) => {
    const result = comparison[name];
    return result.missing === 0 && result.unexpected === 0 && result.changed === 0
      && result.duplicateExpected === 0 && result.duplicateActual === 0 && result.orderMatches;
  });
}

export function summarizeDurations(samples) {
  if (!samples.length) throw new Error('At least one timing sample is required.');
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return {
    samples: samples.length,
    p50Ms: percentile(0.5),
    p95Ms: samples.length >= 20 ? percentile(0.95) : null,
    p99Ms: samples.length >= 100 ? percentile(0.99) : null,
  };
}

export async function compareDueSources({ fullScan, candidateScan, candidateFirst = false }) {
  const results = {};
  const times = {};
  const loaders = candidateFirst
    ? [['candidate', candidateScan], ['full', fullScan]]
    : [['full', fullScan], ['candidate', candidateScan]];
  for (const [name, load] of loaders) {
    const start = performance.now();
    results[name] = await load();
    times[name] = performance.now() - start;
  }
  return {
    comparison: {
      oneYear: compareDueCohort(results.full.oneYear, results.candidate.oneYear),
      sixMonth: compareDueCohort(results.full.sixMonth, results.candidate.sixMonth),
    },
    times,
  };
}
