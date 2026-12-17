import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertGmCcmAccess,
  assertGmCreAccess,
  isCreConsistentWithScope,
  resolveCcmScopeIds,
  resolveFranchiseScope,
  resolveGmWorkshopIds,
  resolveWorkshopScope,
} from '../src/utils/gmScope.js';

function createOrgFakeDb() {
  const franchises = [
    { id: 'f-1', name: 'Franchise One', status: 'active' },
  ];
  const workshops = [
    { id: 'ws-zero', name: 'Zero CCM WS', franchiseId: 'f-1', gmUserId: 'gm-a', operationalCcmId: 'ws-ws-zero', status: 'active' },
    { id: 'ws-one', name: 'One CCM WS', franchiseId: 'f-1', gmUserId: 'gm-a', operationalCcmId: 'ws-ws-one', status: 'active' },
    { id: 'ws-multi', name: 'Multi CCM WS', franchiseId: 'f-1', gmUserId: 'gm-b', operationalCcmId: 'ws-ws-multi', status: 'active' },
    { id: 'ws-unassigned', name: 'Unassigned WS', franchiseId: 'f-1', gmUserId: null, operationalCcmId: 'ws-ws-unassigned', status: 'active' },
  ];
  const users = [
    { id: 'ccm-1', role: 'CCM', status: 'active', ccmId: 'ccm-one', gmId: 'gm-a', workshopId: 'ws-one', franchiseId: 'f-1' },
    { id: 'ccm-2', role: 'CCM', status: 'active', ccmId: 'ccm-m1', gmId: 'gm-b', workshopId: 'ws-multi', franchiseId: 'f-1' },
    { id: 'ccm-3', role: 'CCM', status: 'inactive', ccmId: 'ccm-m2', gmId: 'gm-b', workshopId: 'ws-multi', franchiseId: 'f-1' },
    { id: 'cre-assigned', role: 'CRE', status: 'active', ccmId: 'ccm-one', workshopId: 'ws-one', franchiseId: null },
    { id: 'cre-indep', role: 'CRE', status: 'active', ccmId: null, workshopId: 'ws-zero', franchiseId: null },
    { id: 'fscre-indep', role: 'FREE_SERVICE_CRE', status: 'active', ccmId: null, workshopId: 'ws-zero', franchiseId: null },
    { id: 'cre-pool', role: 'CRE', status: 'active', ccmId: null, workshopId: null, franchiseId: 'f-1' },
    { id: 'cre-inconsistent', role: 'CRE', status: 'active', ccmId: 'ccm-one', workshopId: 'ws-multi', franchiseId: null },
  ];
  const deletedUserIdentities = [
    { id: 'ccm-del-1', role: 'CCM', ccmId: 'ccm-m-del', gmId: 'gm-b', workshopId: 'ws-multi', franchiseId: 'f-1' },
    // Duplicate ccmId to verify deduplication
    { id: 'ccm-del-dup', role: 'CCM', ccmId: 'ccm-m1', gmId: 'gm-b', workshopId: 'ws-multi', franchiseId: 'f-1' },
    // Ambiguous historical CCM without workshopId
    { id: 'ccm-hist-orphan', role: 'CCM', ccmId: 'ccm-orphan-hist', gmId: null, workshopId: null, franchiseId: 'f-1' },
  ];

  const matchIn = (val, cond) => {
    if (cond === undefined) return true;
    if (cond === null) return val === null;
    if (typeof cond === 'object' && cond !== null) {
      if ('in' in cond) return cond.in.includes(val);
      if ('not' in cond) return val !== cond.not;
    }
    return val === cond;
  };
  const matchUser = (u, where = {}) => {
    if (where.OR) {
      const rest = { ...where };
      delete rest.OR;
      return matchUser(u, rest) && where.OR.some((branch) => matchUser(u, branch));
    }
    return Object.entries(where).every(([k, v]) => matchIn(u[k], v));
  };

  return {
    franchise: {
      findUnique: async ({ where }) => franchises.find((f) => f.id === where.id) || null,
    },
    workshop: {
      findUnique: async ({ where }) => workshops.find((w) => w.id === where.id) || null,
      findMany: async ({ where = {} } = {}) => workshops.filter((w) => (
        (!where.gmUserId || w.gmUserId === where.gmUserId)
        && (!where.franchiseId || w.franchiseId === where.franchiseId)
      )),
    },
    user: {
      findMany: async ({ where = {} } = {}) => users.filter((u) => matchUser(u, where)),
      findFirst: async ({ where = {} } = {}) => users.find((u) => matchUser(u, where)) || null,
    },
    deletedUserIdentity: {
      findMany: async ({ where = {} } = {}) => deletedUserIdentities.filter((d) => matchUser(d, where)),
    },
  };
}

test('Phase 0: Workshop scopes cover 0-CCM, 1-CCM, multi-CCM, inactive/deleted CCMs, and deduplicate partitions', async () => {
  const db = createOrgFakeDb();
  const gmA = { id: 'gm-a', role: 'GM' };
  const gmB = { id: 'gm-b', role: 'GM' };
  const admin = { id: 'admin-1', role: 'ADMIN' };

  const zeroScope = await resolveWorkshopScope('ws-zero', gmA, db);
  assert.equal(zeroScope.allowed, true);
  assert.deepEqual(zeroScope.partitionIds, ['ws-ws-zero']);
  assert.deepEqual(zeroScope.creIds, ['cre-indep']);
  assert.deepEqual(zeroScope.freeServiceCreIds, ['fscre-indep']);
  assert.deepEqual(zeroScope.independentCreIds, ['cre-indep', 'fscre-indep']);

  const oneScope = await resolveWorkshopScope('ws-one', gmA, db);
  assert.equal(oneScope.allowed, true);
  assert.deepEqual(oneScope.partitionIds, ['ws-ws-one', 'ccm-one']);
  // Inconsistent cre-inconsistent (ccmId=ccm-one, workshopId=ws-multi) must be excluded!
  assert.deepEqual(oneScope.creIds, ['cre-assigned']);

  const multiScope = await resolveWorkshopScope('ws-multi', gmB, db);
  assert.equal(multiScope.allowed, true);
  assert.deepEqual(multiScope.partitionIds, ['ws-ws-multi', 'ccm-m1', 'ccm-m2', 'ccm-m-del']);
  assert.deepEqual(multiScope.activeCcmIds, ['ccm-m1']);
  assert.deepEqual(multiScope.inactiveCcmIds, ['ccm-m2']);
  assert.deepEqual(multiScope.deletedCcmIds, ['ccm-m-del', 'ccm-m1']);
  // Inconsistent cre-inconsistent (ccmId=ccm-one, workshopId=ws-multi) must also be excluded from ws-multi!
  assert.deepEqual(multiScope.creIds, []);

  // Unassigned workshop is Admin-only, denied for GM
  const gmUnassigned = await resolveWorkshopScope('ws-unassigned', gmA, db);
  assert.equal(gmUnassigned.allowed, false);
  assert.equal(gmUnassigned.status, 403);
  const adminUnassigned = await resolveWorkshopScope('ws-unassigned', admin, db);
  assert.equal(adminUnassigned.allowed, true);
});

test('Phase 0: Same-Franchise GM isolation, CCM sibling/cross-Workshop boundaries, and Franchise-pool CRE exclusion', async () => {
  const db = createOrgFakeDb();
  const gmA = { id: 'gm-a', role: 'GM' };
  const admin = { id: 'admin-1', role: 'ADMIN' };
  const ccmMulti = { id: 'ccm-2', role: 'CCM', ccmId: 'ccm-m1', workshopId: 'ws-multi' };
  const cre = { id: 'cre-pool', role: 'CRE', ccmId: null, workshopId: null, franchiseId: 'f-1' };

  // Same-franchise GM cannot access GM B's workshop or resolve Franchise scope
  assert.equal((await resolveWorkshopScope('ws-multi', gmA, db)).status, 403);
  assert.equal((await resolveFranchiseScope('f-1', gmA, db)).status, 403);
  assert.equal((await resolveWorkshopScope('ws-zero', cre, db)).status, 403);

  // GM A workshops
  assert.deepEqual(await resolveGmWorkshopIds(gmA, db), ['ws-zero', 'ws-one']);

  // Independent CRE in ws-zero is allowed for GM A; Franchise-pool & inconsistent CREs are denied
  assert.equal((await assertGmCreAccess(gmA, 'cre-indep', null, db)).allowed, true);
  assert.equal((await assertGmCreAccess(gmA, 'cre-assigned', null, db)).allowed, true);
  assert.equal((await assertGmCreAccess(gmA, 'cre-pool', null, db)).allowed, false);
  assert.equal((await assertGmCreAccess(gmA, 'cre-inconsistent', null, db)).allowed, false);

  // CCM sibling partition access & cross-workshop denial
  const ccmScope = await resolveCcmScopeIds(ccmMulti, db);
  assert.deepEqual(ccmScope.sort(), ['ccm-m-del', 'ccm-m1', 'ccm-m2', 'ws-ws-multi']);
  assert.equal((await assertGmCcmAccess(ccmMulti, 'ccm-m2', db)).allowed, true);
  assert.equal((await assertGmCcmAccess(ccmMulti, 'ws-ws-multi', db)).allowed, true);
  assert.equal((await assertGmCcmAccess(ccmMulti, 'ccm-one', db)).allowed, false);
  assert.equal((await resolveWorkshopScope('ws-one', ccmMulti, db)).status, 403);

  // Admin Franchise scope excludes Franchise-pool CREs and surfaces ambiguous historical partitions separately
  const fScope = await resolveFranchiseScope('f-1', admin, db);
  assert.equal(fScope.allowed, true);
  assert.ok(!fScope.creIds.includes('cre-pool'));
  assert.ok(!fScope.partitionIds.includes('ccm-orphan-hist'));
  assert.deepEqual(fScope.unassignedHistoricalCcmIds, ['ccm-orphan-hist']);
  assert.equal(isCreConsistentWithScope({ ccmId: 'ccm-one', workshopId: 'ws-multi' }, {
    allowedCcmIds: ['ccm-one'],
    allowedWorkshopIds: ['ws-one'],
  }), false);
});
