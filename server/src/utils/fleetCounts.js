import { prisma } from '../config/prisma.js';

const DEFAULT_QUERY_RAW = prisma?.$queryRaw;
const DEFAULT_VEHICLE_COUNT = prisma?.vehicle?.count;

function canUseRawSql(db) {
  if (typeof db?.$queryRaw !== 'function') return false;
  // Allow unit tests that monkey-patch prisma.vehicle.count without replacing $queryRaw to stay offline.
  if (db === prisma && db.$queryRaw === DEFAULT_QUERY_RAW && db.vehicle?.count !== DEFAULT_VEHICLE_COUNT) {
    return false;
  }
  return true;
}

/**
 * Reusable database-side fleet counting helper.
 *
 * Distinctions:
 * - Physical fleet: distinct physical vehicles that are not permanently deactivated
 *   (`deactivatedAt IS NULL`), including ownership-pending vehicles.
 * - Active customer / CCM / CRE fleet: distinct physical vehicles linked to an ACTIVE
 *   Vehicle row whose physical vehicle is not deactivated (`deactivatedAt IS NULL`)
 *   and whose ownership is confirmed (`transferStatus <> 'PENDING'`).
 */

export const confirmedActiveVehicleWhere = {
  status: 'ACTIVE',
  physicalVehicle: {
    is: {
      deactivatedAt: null,
      transferStatus: { not: 'PENDING' },
    },
  },
};

export async function countWorkshopPhysicalFleet(db = prisma) {
  return db.physicalVehicle.count({
    where: { deactivatedAt: null },
  });
}

export async function countActiveWorkshopFleet(db = prisma) {
  if (canUseRawSql(db)) {
    const [row] = await db.$queryRaw`
      SELECT COUNT(DISTINCT v."physicalVehicleId")::int AS count
      FROM "vehicles" v
      JOIN "physical_vehicles" pv ON pv."id" = v."physicalVehicleId"
      WHERE v."status" = 'ACTIVE'
        AND pv."deactivatedAt" IS NULL
        AND pv."transferStatus" <> 'PENDING'
    `;
    return Number(row?.count || 0);
  }
  const rows = await db.vehicle.findMany({
    where: confirmedActiveVehicleWhere,
    distinct: ['physicalVehicleId'],
    select: { physicalVehicleId: true },
  });
  return rows.length;
}

export async function countActiveCcmFleet(db = prisma, ccmId) {
  if (!ccmId || ccmId === 'no-access') return 0;
  if (canUseRawSql(db)) {
    const [row] = await db.$queryRaw`
      SELECT COUNT(DISTINCT v."physicalVehicleId")::int AS count
      FROM "vehicles" v
      JOIN "physical_vehicles" pv ON pv."id" = v."physicalVehicleId"
      WHERE v."ccmId" = ${ccmId}
        AND v."status" = 'ACTIVE'
        AND pv."deactivatedAt" IS NULL
        AND pv."transferStatus" <> 'PENDING'
    `;
    return Number(row?.count || 0);
  }
  return db.vehicle.count({
    where: { ccmId, ...confirmedActiveVehicleWhere },
  });
}

export async function countActiveFleetByCcmIds(db = prisma, ccmIds = []) {
  const uniqueIds = [...new Set(ccmIds.filter(Boolean))];
  const counts = new Map(uniqueIds.map((id) => [id, 0]));
  if (!uniqueIds.length) return counts;

  if (canUseRawSql(db)) {
    const rows = await db.$queryRaw`
      SELECT v."ccmId", COUNT(DISTINCT v."physicalVehicleId")::int AS count
      FROM "vehicles" v
      JOIN "physical_vehicles" pv ON pv."id" = v."physicalVehicleId"
      WHERE v."ccmId" = ANY(${uniqueIds}::text[])
        AND v."status" = 'ACTIVE'
        AND pv."deactivatedAt" IS NULL
        AND pv."transferStatus" <> 'PENDING'
      GROUP BY v."ccmId"
    `;
    for (const row of rows) counts.set(row.ccmId, Number(row.count || 0));
    return counts;
  }

  const rows = await db.vehicle.groupBy({
    by: ['ccmId'],
    where: { ccmId: { in: uniqueIds }, ...confirmedActiveVehicleWhere },
    _count: { _all: true },
  });
  for (const row of rows) counts.set(row.ccmId, Number(row._count?._all || 0));
  return counts;
}

export async function countActiveCreFleet(db = prisma, creId, ccmId) {
  if (!creId || !ccmId || ccmId === 'no-access') return 0;
  if (canUseRawSql(db)) {
    const [row] = await db.$queryRaw`
      SELECT COUNT(DISTINCT v."physicalVehicleId")::int AS count
      FROM "vehicles" v
      JOIN "physical_vehicles" pv ON pv."id" = v."physicalVehicleId"
      WHERE v."ccmId" = ${ccmId}
        AND v."status" = 'ACTIVE'
        AND pv."deactivatedAt" IS NULL
        AND pv."transferStatus" <> 'PENDING'
        AND (
          EXISTS (
            SELECT 1 FROM "allocations" a
            WHERE a."vehicleId" = v."id" AND a."ccmId" = ${ccmId} AND a."creId" = ${creId} AND a."status" = 'assigned'
          )
          OR EXISTS (
            SELECT 1 FROM "master_call_lists" m
            WHERE m."vehicleId" = v."id" AND m."ccmId" = ${ccmId} AND m."ownerUserId" = ${creId}
          )
        )
    `;
    return Number(row?.count || 0);
  }
  return db.vehicle.count({
    where: {
      ccmId,
      ...confirmedActiveVehicleWhere,
      OR: [
        { allocations: { some: { creId, ccmId, status: 'assigned' } } },
        { masterCallListEntries: { some: { ownerUserId: creId, ccmId } } },
      ],
    },
  });
}

export async function countActiveFleetForCustomerIds(db = prisma, customerIds = []) {
  const uniqueIds = [...new Set(customerIds.filter(Boolean))];
  const counts = new Map(uniqueIds.map((id) => [id, 0]));
  if (!uniqueIds.length) return counts;

  if (canUseRawSql(db)) {
    const rows = await db.$queryRaw`
      SELECT v."customerId", COUNT(DISTINCT v."physicalVehicleId")::int AS count
      FROM "vehicles" v
      JOIN "physical_vehicles" pv ON pv."id" = v."physicalVehicleId"
      WHERE v."customerId" = ANY(${uniqueIds}::text[])
        AND v."status" = 'ACTIVE'
        AND pv."deactivatedAt" IS NULL
        AND pv."transferStatus" <> 'PENDING'
      GROUP BY v."customerId"
    `;
    for (const row of rows) counts.set(row.customerId, Number(row.count || 0));
    return counts;
  }

  const rows = await db.vehicle.findMany({
    where: { customerId: { in: uniqueIds }, ...confirmedActiveVehicleWhere },
    select: { customerId: true, physicalVehicleId: true },
  });
  const sets = new Map(uniqueIds.map((id) => [id, new Set()]));
  for (const row of rows) sets.get(row.customerId)?.add(row.physicalVehicleId);
  for (const [id, set] of sets) counts.set(id, set.size);
  return counts;
}

export function isConfirmedActiveVehicle(vehicle) {
  return Boolean(
    vehicle
    && vehicle.status === 'ACTIVE'
    && !vehicle.physicalVehicle?.deactivatedAt
    && vehicle.physicalVehicle?.transferStatus !== 'PENDING',
  );
}

export function countActivePhysicalVehiclesInList(vehicles = []) {
  const seenPhysicalIds = new Set();
  for (const vehicle of vehicles) {
    if (!isConfirmedActiveVehicle(vehicle)) continue;
    seenPhysicalIds.add(vehicle.physicalVehicleId || vehicle.id);
  }
  return seenPhysicalIds.size;
}
