import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../src/config/prisma.js';
import { isFollowUpConsistentReadsEnabled, listFollowUps } from '../src/controllers/callWorkflowController.js';

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('follow-up consistent-read gate accepts only explicit enable values', () => {
  assert.equal(isFollowUpConsistentReadsEnabled({}), false);
  assert.equal(isFollowUpConsistentReadsEnabled({ FOLLOW_UP_CONSISTENT_READS_ENABLED: 'false' }), false);
  assert.equal(isFollowUpConsistentReadsEnabled({ FOLLOW_UP_CONSISTENT_READS_ENABLED: 'true' }), true);
  assert.equal(isFollowUpConsistentReadsEnabled({ FOLLOW_UP_CONSISTENT_READS_ENABLED: '1' }), true);
});

test('follow-up consistent-read uses repeatable read and returns 503 on timeout', async (t) => {
  const previous = process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
  const originalTransaction = prisma.$transaction;
  process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED;
    else process.env.FOLLOW_UP_CONSISTENT_READS_ENABLED = previous;
    prisma.$transaction = originalTransaction;
  });

  test('date-filtered follow-up response is not published until the read transaction commits', async (t) => {
    const originalTransaction = prisma.$transaction;
    t.after(() => { prisma.$transaction = originalTransaction; });
    const res = response();
    prisma.$transaction = async (work, options) => {
      assert.equal(options.isolationLevel, 'RepeatableRead');
      const result = await work({
        $executeRaw: async () => 0,
        followUp: { findMany: async () => [] },
      });
      assert.equal(res.body, undefined);
      return result;
    };
    await listFollowUps({ user: { id: 'u', role: 'CRE', ccmId: 'c' }, query: { source: 'SERVICE', dateDay: '15', limit: '50' } }, res);
    assert.deepEqual(res.body, { followUps: [], total: 0, limit: 50, offset: 0, hasMore: false });
  });

  prisma.$transaction = async (work, options) => {
    assert.equal(options.isolationLevel, 'RepeatableRead');
    assert.equal(options.timeout, 60000);
    assert.equal(options.maxWait, 2000);
    const transaction = {
      $executeRaw: async () => 0,
      followUp: {
        findMany: async () => [],
        count: async () => 0,
      },
      callLog: { findMany: async () => [] },
      user: { findMany: async () => [] },
    };
    return work(transaction);
  };

  const res = response();
  await listFollowUps({
    user: { id: 'u', role: 'CRE', ccmId: 'c' },
    query: { source: 'SERVICE', limit: '50' },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.followUps, []);

  prisma.$transaction = async () => {
    const error = new Error('Transaction already closed: statement timeout');
    error.code = 'P2024';
    throw error;
  };
  const timeoutRes = response();
  await listFollowUps({
    user: { id: 'u', role: 'CRE', ccmId: 'c' },
    query: { source: 'SERVICE', limit: '50' },
  }, timeoutRes);
  assert.equal(timeoutRes.statusCode, 503);
  assert.deepEqual(timeoutRes.body, { message: 'Follow-up list temporarily unavailable. Please retry.' });
});
