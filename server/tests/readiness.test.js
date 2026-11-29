import assert from 'node:assert/strict';
import test from 'node:test';
import { getReadiness, readExperimentalFlags } from '../src/utils/readiness.js';

test('readiness reports database success without credentials or error details', async () => {
  const result = await getReadiness({
    $queryRaw: async () => [{ '?column?': 1 }],
  }, {
    DUE_CALL_LIST_CONSISTENT_READS_ENABLED: 'true',
    DUE_CALL_LIST_CACHE_BYPASS: '1',
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.database, 'ok');
  assert.deepEqual(result.body.experimentalFlags, {
    dueConsistentReads: true,
    dueCacheBypass: true,
    followUpConsistentReads: false,
    performanceAggregates: false,
  });
  assert.doesNotMatch(JSON.stringify(result), /postgres(?:ql)?:|password|secret/i);
});

test('readiness fails closed on database errors and hides the error', async () => {
  const result = await getReadiness({
    $queryRaw: async () => { throw new Error('postgresql://private:secret@host/database'); },
  });
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.database, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /postgres(?:ql)?:|secret|host\/database/i);
});

test('experimental readiness flags require explicit true or one', () => {
  assert.deepEqual(readExperimentalFlags({
    DUE_CALL_LIST_CONSISTENT_READS_ENABLED: 'yes',
    DUE_CALL_LIST_CACHE_BYPASS: 'TRUE',
    FOLLOW_UP_CONSISTENT_READS_ENABLED: '1',
    PERFORMANCE_AGGREGATES_ENABLED: 'false',
  }), {
    dueConsistentReads: false,
    dueCacheBypass: true,
    followUpConsistentReads: true,
    performanceAggregates: false,
  });
});
