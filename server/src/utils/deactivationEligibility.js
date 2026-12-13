import { normalizeVin } from './roleAccess.js';
import { lockCcmAllocationTeam } from './customerAllocation.js';
import { lockPhysicalVehicles } from './physicalVehicleMilestones.js';

export async function activeMasterRows(rows, db, asOf = null) {
  const vins = [...new Set(rows.filter((row) => !row.vehicle).map((row) => normalizeVin(row.vin)).filter(Boolean))];
  const inactive = vins.length
    ? await db.physicalVehicle.findMany({
      where: { vin: { in: vins }, deactivatedAt: asOf ? { lte: asOf } : { not: null } },
      select: { vin: true },
    })
    : [];
  const inactiveVins = new Set(inactive.map(({ vin }) => normalizeVin(vin)));
  return rows.filter((row) => {
    if (!asOf && row.vehicle?.status && row.vehicle.status !== 'ACTIVE') return false;
    if (!asOf && row.vehicle?.physicalVehicle?.transferStatus === 'PENDING') return false;
    const deactivated = row.vehicle?.physicalVehicle?.deactivatedAt;
    const notDeactivated = !deactivated || (asOf && new Date(deactivated) > asOf);
    return notDeactivated && (row.vehicle || !inactiveVins.has(normalizeVin(row.vin)));
  });
}

export const activePhysicalVehicleWhere = { physicalVehicle: { is: { deactivatedAt: null } } };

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
    select: { id: true, physicalVehicle: { select: { transferStatus: true } } },
  });
  return Boolean(found && found.physicalVehicle?.transferStatus !== 'PENDING');
}
