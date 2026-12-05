import { openControllerStateStore } from './stateStore.js';
import { createPostgresPolicyFence } from './postgresPolicy.js';

const HEX_ID = /^[0-9a-f]{64}$/;
const PHASES = new Set(['UNINITIALIZED', 'OPEN', 'CLOSING', 'DRAINED', 'RECOVERING', 'READY']);

export class NavigationControllerError extends Error {
  constructor(reason, cause) {
    super(`Navigation controller ${reason}.`, cause ? { cause } : undefined);
    this.name = 'NavigationControllerError';
    this.reason = reason;
  }
}

function boundedIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value);
}

function parseState(payload) {
  let state;
  try {
    state = JSON.parse(payload);
  } catch (error) {
    throw new NavigationControllerError('invalid persisted state', error);
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)
    || state.version !== 1 || !PHASES.has(state.phase) || !Array.isArray(state.permits)
    || (['DRAINED', 'RECOVERING', 'READY'].includes(state.phase) && state.permits.length !== 0)
    || (state.phase === 'UNINITIALIZED'
      ? state.generation !== null || state.permits.length !== 0
      : typeof state.generation !== 'string' || !HEX_ID.test(state.generation))) {
    throw new NavigationControllerError('invalid persisted state');
  }
  const ids = new Set();
  const permits = state.permits.map((permit) => {
    if (!permit || typeof permit !== 'object' || Array.isArray(permit)
      || typeof permit.id !== 'string' || !HEX_ID.test(permit.id) || ids.has(permit.id)
      || permit.generation !== state.generation
      || !boundedIdentifier(permit.instanceId) || !boundedIdentifier(permit.requestId)
      || (permit.subject !== null && !boundedIdentifier(permit.subject))) {
      throw new NavigationControllerError('invalid persisted state');
    }
    ids.add(permit.id);
    return {
      id: permit.id,
      generation: permit.generation,
      instanceId: permit.instanceId,
      requestId: permit.requestId,
      subject: permit.subject,
    };
  });
  const canonical = { version: 1, phase: state.phase, generation: state.generation, permits };
  if (payload !== JSON.stringify(canonical)) throw new NavigationControllerError('invalid persisted state');
  return canonical;
}

function publicStatus(state) {
  return Object.freeze({
    phase: state.phase,
    generation: state.generation,
    admission: 'CLOSED',
    unresolvedPermits: Object.freeze(state.permits.map((permit) => Object.freeze({ ...permit }))),
  });
}

async function closeStoredAdmission(store) {
  const snapshot = await store.read();
  const state = parseState(snapshot.payload);
  if (state.phase !== 'OPEN') return state;
  const closing = { ...state, phase: 'CLOSING' };
  await store.compareAndSwap(snapshot.revision, JSON.stringify(closing));
  return closing;
}

function controllerFor(store, policy) {
  return Object.freeze({
    async issuePolicyPermit(token, request) {
      if (!policy) throw new NavigationControllerError('policy not configured');
      const state = parseState((await store.read()).payload);
      if (state.phase === 'OPEN') throw new NavigationControllerError('admission state unexpectedly open');
      throw new NavigationControllerError('admission closed');
    },
    async revokePolicyPermit(token, permitId) {
      if (!policy) throw new NavigationControllerError('policy not configured');
      return policy.revokePermit(token, permitId);
    },
    async status() {
      const state = parseState((await store.read()).payload);
      if (state.phase === 'OPEN') throw new NavigationControllerError('admission state unexpectedly open');
      return publicStatus(state);
    },
    async closeAdmission() {
      return publicStatus(await closeStoredAdmission(store));
    },
    stop() {
      return store.close();
    },
  });
}

async function withStore(directory, initialize, policyConfig) {
  const policy = policyConfig ? createPostgresPolicyFence(policyConfig) : null;
  const store = await openControllerStateStore(directory);
  try {
    if (initialize) {
      await store.initialize(JSON.stringify({
        version: 1, phase: 'UNINITIALIZED', generation: null, permits: [],
      }));
    }
    await closeStoredAdmission(store);
    return controllerFor(store, policy);
  } catch (error) {
    try {
      await store.close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Navigation controller startup and store close failed.');
    }
    throw error;
  }
}

// Bootstrap is for a verified new trust domain, never for a missing or restored state.
export function bootstrapNavigationController(directory, policyConfig) {
  return withStore(directory, true, policyConfig);
}

export function startNavigationController(directory, policyConfig) {
  return withStore(directory, false, policyConfig);
}
