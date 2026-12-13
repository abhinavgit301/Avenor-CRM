import { normalizeVin } from './roleAccess.js';

const physicalVehicleIdentitySelect = { id: true, vin: true, deactivatedAt: true };
const physicalVehicleLifecycleSelect = {
  id: true,
  vin: true,
  deactivatedAt: true,
  deactivatedReason: true,
  transferStatus: true,
};
const physicalVehicleLockPrefix = 'physical-vehicle:';

export async function lockPhysicalVehicleIdentity(transaction, vin) {
  const normalizedVin = normalizeVin(vin);
  if (!normalizedVin) throw new Error('Physical vehicle identity requires a valid VIN.');
  await transaction.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`${physicalVehicleLockPrefix}${normalizedVin}`}, 0))) AS physical_vehicle_lock`;
  return normalizedVin;
}

export async function lockPhysicalVehicleIdentities(transaction, vins) {
  const normalizedVins = [...new Set(vins.map(normalizeVin))].sort();
  if (normalizedVins.some((vin) => !vin)) throw new Error('Physical vehicle identity requires a valid VIN.');
  if (!normalizedVins.length) return;
  // Order the actual lock keys so hash collisions cannot reverse the acquisition order.
  const keys = await transaction.$queryRawUnsafe(
    'SELECT DISTINCT hashtextextended($1 || vin, 0) AS "key" FROM unnest($2::text[]) AS vins(vin) ORDER BY "key"',
    physicalVehicleLockPrefix,
    normalizedVins,
  );
  for (const { key } of keys) {
    await transaction.$queryRaw`SELECT 1::int AS locked FROM (SELECT pg_advisory_xact_lock(${key}::bigint)) AS physical_vehicle_lock`;
  }
}

export async function findOrCreatePhysicalVehicle(transaction, vin) {
  const normalizedVin = await lockPhysicalVehicleIdentity(transaction, vin);
  const existing = await transaction.physicalVehicle.findUnique({ where: { vin: normalizedVin }, select: physicalVehicleIdentitySelect });
  if (existing) return existing;
  return transaction.physicalVehicle.create({ data: { vin: normalizedVin }, select: physicalVehicleIdentitySelect });
}

export async function findOrCreatePhysicalVehicleLifecycle(transaction, vin) {
  const normalizedVin = await lockPhysicalVehicleIdentity(transaction, vin);
  const existing = await transaction.physicalVehicle.findUnique({ where: { vin: normalizedVin }, select: physicalVehicleLifecycleSelect });
  if (existing) return existing;
  return transaction.physicalVehicle.create({ data: { vin: normalizedVin }, select: physicalVehicleLifecycleSelect });
}
