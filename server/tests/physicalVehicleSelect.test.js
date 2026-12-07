import assert from 'node:assert/strict';
import test from 'node:test';
import { findOrCreatePhysicalVehicle, lockPhysicalVehicleIdentities } from '../src/utils/physicalVehicle.js';

function fakeTransaction(existing) {
  const calls = [];
  return {
    calls,
    $queryRaw: async () => [],
    physicalVehicle: {
      findUnique: async (args) => { calls.push(['findUnique', args]); return existing; },
      create: async (args) => { calls.push(['create', args]); return { id: 'new', vin: args.data.vin }; },
    },
  };
}

test('findOrCreatePhysicalVehicle selects the lifecycle marker without selecting lastServiceDate', async () => {
  const found = fakeTransaction({ id: 'pv1', vin: 'VIN1' });
  assert.deepEqual(await findOrCreatePhysicalVehicle(found, 'vin1'), { id: 'pv1', vin: 'VIN1' });
  assert.deepEqual(found.calls[0][1].select, { id: true, vin: true, deactivatedAt: true });

  const created = fakeTransaction(null);
  await findOrCreatePhysicalVehicle(created, 'vin2');
  assert.deepEqual(created.calls.map(([name]) => name), ['findUnique', 'create']);
  for (const [, args] of created.calls) assert.deepEqual(args.select, { id: true, vin: true, deactivatedAt: true });
});

test('multi-VIN locks use normalized, deduplicated keys in sequential order', async () => {
  const locks = [];
  let pending = false;
  await lockPhysicalVehicleIdentities({
    $queryRawUnsafe: async (_sql, prefix, vins) => {
      assert.equal(prefix, 'physical-vehicle:');
      assert.deepEqual(vins, ['VN1', 'VN2']);
      return [{ key: -5n }, { key: 10n }];
    },
    $queryRaw: async (_sql, key) => {
      assert.equal(pending, false);
      pending = true;
      await Promise.resolve();
      locks.push(key);
      pending = false;
    },
  }, ['vin-2', ' VIN 1 ', 'vin2']);
  assert.deepEqual(locks, [-5n, 10n]);
});

test('invalid multi-VIN inputs are rejected before acquiring any locks', async () => {
  let locks = 0;
  await assert.rejects(lockPhysicalVehicleIdentities({ $queryRaw: async () => { locks += 1; } }, ['VIN1', '---']));
  assert.equal(locks, 0);
});
