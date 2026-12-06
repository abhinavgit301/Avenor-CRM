import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lockAndValidateCreCcmTransfer,
  lockCcmAllocationTeam,
} from '../src/utils/customerAllocation.js';

function createLockStore() {
  const tails = new Map();
  return async function lock(key) {
    const previous = tails.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    tails.set(key, previous.then(() => current));
    await previous;
    return release;
  };
}

function createScenario(initialCcmId = 'ccm-old') {
  const state = {
    cre: { id: 'cre-1', role: 'CRE', ccmId: initialCcmId, status: 'active' },
    allocations: [],
    callListEntries: [],
  };
  const acquire = createLockStore();
  const lockEvents = [];

  async function runTransaction(callback) {
    const releases = [];
    const transaction = {
      $queryRaw: async (strings, ...values) => {
        const query = strings.join('');
        if (query.includes('pg_advisory_xact_lock')) {
          const lockName = values[0];
          lockEvents.push(`team:${lockName}`);
          releases.push(await acquire(lockName));
          return [{ locked: 1 }];
        }
        if (query.includes('FROM "users"') && query.includes('FOR UPDATE')) {
          const userId = values[0];
          lockEvents.push(`user:${userId}`);
          releases.push(await acquire(`user:${userId}`));
          return state.cre.id === userId ? [{ id: userId }] : [];
        }
        throw new Error(`Unexpected raw query in transfer-lock test: ${query}`);
      },
      user: {
        findUnique: async () => ({ ...state.cre }),
        findFirst: async ({ where }) => (
          where.role === 'CCM' && where.status === 'active' && where.ccmId
            ? { ccmId: where.ccmId }
            : null
        ),
      },
      allocation: {
        findMany: async ({ where }) => state.allocations
          .filter((allocation) => allocation.creId === where.creId
            && allocation.status === where.status)
          .map(({ ccmId }) => ({ ccmId })),
        findFirst: async ({ where }) => state.allocations.find((allocation) => (
          allocation.creId === where.creId && allocation.status === where.status
        )) || null,
      },
      masterCallList: {
        findMany: async ({ where }) => state.callListEntries
          .filter((entry) => entry.ownerUserId === where.ownerUserId)
          .map(({ ccmId }) => ({ ccmId })),
        findFirst: async ({ where }) => state.callListEntries.find((entry) => entry.ownerUserId === where.ownerUserId) || null,
      },
    };
    try {
      return await callback(transaction);
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  async function transfer(targetCcmId, beforeCommit = async () => {}) {
    return runTransaction(async (transaction) => {
      const validation = await lockAndValidateCreCcmTransfer(transaction, {
        creId: state.cre.id,
        expectedOldCcmId: 'ccm-old',
        newCcmId: targetCcmId,
      });
      if (validation.error) return validation.error;
      await beforeCommit();
      if (state.cre.ccmId !== targetCcmId) {
        state.allocations = state.allocations.map((allocation) => (
          allocation.creId === state.cre.id && allocation.ccmId === state.cre.ccmId
            ? { ...allocation, creId: null, assignmentNeedsReview: true }
            : allocation
        ));
        state.callListEntries = state.callListEntries.map((entry) => (
          entry.ownerUserId === state.cre.id
            ? { ...entry, ownerUserId: null, assignmentNeedsReview: true }
            : entry
        ));
      }
      state.cre.ccmId = targetCcmId;
      return 'committed';
    });
  }

  async function allocate(ccmId, beforeCreate = async () => {}) {
    return runTransaction(async (transaction) => {
      await lockCcmAllocationTeam(transaction, ccmId);
      if (state.cre.ccmId !== ccmId || state.cre.status !== 'active') return 'cre-not-in-team';
      await beforeCreate();
      state.allocations.push({ creId: state.cre.id, ccmId, status: 'assigned' });
      return 'committed';
    });
  }

  return { state, lockEvents, runTransaction, transfer, allocate };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('a transfer that locks first prevents a later allocation under the old CCM', async () => {
  const scenario = createScenario();
  const validated = deferred();
  const continueTransfer = deferred();
  const transfer = scenario.transfer('ccm-new', async () => {
    validated.resolve();
    await continueTransfer.promise;
  });
  await validated.promise;
  const allocation = scenario.allocate('ccm-old');
  continueTransfer.resolve();

  assert.equal(await transfer, 'committed');
  assert.equal(await allocation, 'cre-not-in-team');
  assert.equal(scenario.state.allocations.length, 0);
});

test('an allocation that locks first is placed in the source pending queue before transfer commits', async () => {
  const scenario = createScenario();
  const entered = deferred();
  const continueAllocation = deferred();
  const allocation = scenario.allocate('ccm-old', async () => {
    entered.resolve();
    await continueAllocation.promise;
  });
  await entered.promise;
  const transfer = scenario.transfer('ccm-new');
  continueAllocation.resolve();

  assert.equal(await allocation, 'committed');
  assert.equal(await transfer, 'committed');
  assert.equal(scenario.state.cre.ccmId, 'ccm-new');
  assert.deepEqual(scenario.state.allocations, [{
    creId: null,
    ccmId: 'ccm-old',
    status: 'assigned',
    assignmentNeedsReview: true,
  }]);
});

test('concurrent transfer and allocation serialize on the same CCM allocation lock', async () => {
  const scenario = createScenario();
  const results = await Promise.all([
    scenario.transfer('ccm-new'),
    scenario.allocate('ccm-old'),
  ]);

  assert.ok(results.every((result) => ['committed', 'cre-not-in-team'].includes(result)));
  assert.equal(results[0], 'committed');
  assert.equal(
    scenario.state.cre.ccmId === 'ccm-old' && scenario.state.allocations.length === 1
      || scenario.state.cre.ccmId === 'ccm-new'
        && scenario.state.allocations.every(({ creId, assignmentNeedsReview }) => creId === null && assignmentNeedsReview),
    true,
  );
});

test('two simultaneous CCM transfers allow only one stale-source transfer to commit', async () => {
  const scenario = createScenario();
  const results = await Promise.all([
    scenario.transfer('ccm-target-a'),
    scenario.transfer('ccm-target-b'),
  ]);

  assert.equal(results.filter((result) => result === 'committed').length, 1);
  assert.equal(results.filter((result) => result === 'cre-changed').length, 1);
  assert.ok(['ccm-target-a', 'ccm-target-b'].includes(scenario.state.cre.ccmId));
});

test('transfer moves assigned call-list work into the pending source queue', async () => {
  const scenario = createScenario();
  scenario.state.callListEntries.push({ ownerUserId: 'cre-1' });
  const result = await scenario.transfer('ccm-new');

  assert.equal(result, 'committed');
  assert.equal(scenario.state.cre.ccmId, 'ccm-new');
  assert.equal(scenario.state.allocations.length, 0);
  assert.deepEqual(scenario.state.callListEntries, [{
    ownerUserId: null,
    assignmentNeedsReview: true,
  }]);
});

test('a same-CCM assignment is a no-op even when the CRE already has work', async () => {
  const scenario = createScenario();
  scenario.state.allocations.push({ creId: 'cre-1', ccmId: 'ccm-old', status: 'assigned' });

  assert.equal(await scenario.transfer('ccm-old'), 'committed');
  assert.equal(scenario.state.cre.ccmId, 'ccm-old');
  assert.equal(scenario.state.allocations.length, 1);
});

test('transfer locks every discovered assignment team in sorted order before the CRE row', async () => {
  const scenario = createScenario();
  scenario.state.callListEntries.push({ ownerUserId: 'cre-1', ccmId: 'team-z' });
  scenario.state.allocations.push({
    creId: 'cre-1',
    ccmId: 'team-a',
    status: 'assigned',
  });

  assert.equal(await scenario.transfer('ccm-new'), 'committed');
  assert.deepEqual(scenario.lockEvents, [
    'team:customer-allocation:ccm-new',
    'team:customer-allocation:ccm-old',
    'team:customer-allocation:team-a',
    'team:customer-allocation:team-z',
    'user:cre-1',
  ]);
});
