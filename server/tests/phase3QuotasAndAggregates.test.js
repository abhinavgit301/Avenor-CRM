import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/config/prisma.js';
import { getPerformanceBoard, getQuotaNotifications } from '../src/controllers/quotaController.js';
import { readCreCallCountsByUser } from '../src/utils/creCallAggregateReaders.js';

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function replace(t, obj, key, fn) {
  const original = obj[key];
  obj[key] = fn;
  t.after(() => { obj[key] = original; });
}

test('Phase 3: quotaController resolves multi-partition Workshop CREs and independent Workshop CREs via live fallback', async (t) => {
  const ccm = { id: 'ccm-1', role: 'CCM', ccmId: 'ccm-a1', workshopId: 'ws-a', allowedCcmIds: ['ws-ws-a', 'ccm-a1'] };

  replace(t, prisma.user, 'findMany', async () => [
    { id: 'cre-assigned', name: 'Assigned CRE', ccmId: 'ccm-a1' },
    { id: 'cre-indep', name: 'Independent CRE', ccmId: null },
  ]);
  replace(t, prisma.callLog, 'groupBy', async ({ where }) => {
    assert.deepEqual(where.createdById, { in: ['cre-assigned', 'cre-indep'] });
    return [
      { createdById: 'cre-assigned', outcome: 'CONTACTED', _count: { _all: 5 } },
      { createdById: 'cre-indep', outcome: 'NO_RESPONSE', _count: { _all: 3 } },
    ];
  });

  const boardRes = mockRes();
  await getPerformanceBoard({ user: ccm, query: {} }, boardRes);
  assert.equal(boardRes.statusCode, 200);
  assert.equal(boardRes.body.rows.length, 2);
  const indepRow = boardRes.body.rows.find((r) => r.creId === 'cre-indep');
  assert.equal(indepRow.callsMade, 3);
  assert.equal(indepRow.callsPickedUp, 0);

  const notifRes = mockRes();
  await getQuotaNotifications({ user: ccm }, notifRes);
  assert.equal(notifRes.statusCode, 200);
  assert.equal(notifRes.body.totalCres, 2);

  const deniedRes = mockRes();
  await getPerformanceBoard({ user: { id: 'ccm-none', role: 'CCM' }, query: {} }, deniedRes);
  assert.equal(deniedRes.statusCode, 403);
});

test('Phase 3: readCreCallCountsByUser supports multi-partition ccmIds array', async () => {
  let capturedWhere;
  const fakeDb = {
    creCallDaily: {
      findMany: async ({ where }) => {
        capturedWhere = where;
        return [
          { userId: 'cre-1', calls: 4, answeredCalls: 2 },
          { userId: 'cre-1', calls: 6, answeredCalls: 5 },
        ];
      },
    },
  };
  const counts = await readCreCallCountsByUser({
    userIds: ['cre-1'],
    ccmIds: ['ccm-a1', 'ws-ws-a'],
    kind: 'TEAM',
    start: new Date('2026-06-10T00:00:00Z'),
    end: new Date('2026-06-11T00:00:00Z'),
    db: fakeDb,
  });
  assert.deepEqual(capturedWhere.ccmId, { in: ['ccm-a1', 'ws-ws-a'] });
  assert.deepEqual(counts.get('cre-1'), { callsMade: 10, callsPickedUp: 7 });
});
