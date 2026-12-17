import { normalizeVin } from './roleAccess.js';
import { lockCcmAllocationTeam } from './customerAllocation.js';
import { lockPhysicalVehicles } from './physicalVehicleMilestones.js';

export async function activeMasterRows(rows, db, asOf = null) {
  const unlinked = rows.filter((row) => !row.vehicle && normalizeVin(row.vin));
  const vins = [...new Set(unlinked.map((row) => normalizeVin(row.vin)))];
  const ccmIds = [...new Set(unlinked.map((row) => row.ccmId).filter(Boolean))];
  const inactive = vins.length && typeof db?.vehicle?.findMany === 'function'
    ? await db.vehicle.findMany({
      where: {
        ...(ccmIds.length ? { ccmId: { in: ccmIds } } : {}),
        vin: { in: vins },
        deactivatedAt: asOf ? { lte: asOf } : { not: null },
      },
      select: { ccmId: true, vin: true },
    })
    : [];
  const inactiveKeys = new Set(inactive.map(({ ccmId, vin }) => `${ccmId || ''}::${normalizeVin(vin)}`));
  return rows.filter((row) => {
    if (!asOf && row.vehicle?.status && row.vehicle.status !== 'ACTIVE') return false;
    if (!asOf && row.vehicle?.transferStatus === 'PENDING') return false;
    const deactivated = row.vehicle?.deactivatedAt;
    const notDeactivated = !deactivated || (asOf && new Date(deactivated) > asOf);
    if (row.vehicle) return notDeactivated;
    const vin = normalizeVin(row.vin);
    return !inactiveKeys.has(`${row.ccmId || ''}::${vin}`) && !inactiveKeys.has(`::${vin}`);
  });
}

export const activePhysicalVehicleWhere = { deactivatedAt: null };

export async function lockCallableVehicle(transaction, vehicle) {
  if (!vehicle?.id || !vehicle.ccmId || !vehicle.physicalVehicleId) return false;
  await lockCcmAllocationTeam(transaction, vehicle.ccmId);
  await lockPhysicalVehicles(transaction, [vehicle.physicalVehicleId]);
  const found = await transaction.vehicle.findFirst({
    where: {
      id: vehicle.id,
      ccmId: vehicle.ccmId,
      physicalVehicleId: vehicle.physicalVehicleId,
      status: 'ACTIVE',
      ...activePhysicalVehicleWhere,
    },
    select: { id: true, transferStatus: true },
  });
  return Boolean(found && found.transferStatus !== 'PENDING');
}
