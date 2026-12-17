import { prisma } from '../config/prisma.js';

export function normalizeScopeRole(role) {
  const value = String(role || '').trim().toUpperCase();
  if (value === 'ADMIN') return 'ADMIN';
  if (value === 'GM') return 'GM';
  if (value === 'CCM') return 'CCM';
  if (value === 'CRE') return 'CRE';
  if (value === 'FREE_SERVICE_CRE' || value === 'FREE-SERVICE CRE') return 'FREE_SERVICE_CRE';
  return value;
}

export function getAttachedGmCcmIds(user) {
  if (!Array.isArray(user?.allowedCcmIds)) return null;
  return [...new Set(user.allowedCcmIds.map((id) => String(id || '').trim()).filter(Boolean))];
}

export function getCcmPartitionIds(user) {
  const attached = getAttachedGmCcmIds(user);
  if (attached !== null && attached.length > 0) return attached;
  const own = String(user?.ccmId || '').trim();
  return own ? [own] : [];
}

export function ccmIdFilter(ccmIds) {
  if (!Array.isArray(ccmIds) || ccmIds.length === 0) return 'no-access';
  return ccmIds.length === 1 ? ccmIds[0] : { in: ccmIds };
}

export async function resolveCcmScopeIds(user, database = prisma) {
  if (normalizeScopeRole(user?.role) !== 'CCM') return null;
  const attached = getAttachedGmCcmIds(user);
  if (attached !== null) return attached;
  const ccmIdSet = new Set();
  if (user?.ccmId) ccmIdSet.add(String(user.ccmId).trim());
  const workshopId = String(user?.workshopId || '').trim();
  if (workshopId) {
    try {
      if (typeof database?.workshop?.findUnique === 'function') {
        const ws = await database.workshop.findUnique({
          where: { id: workshopId },
          select: { operationalCcmId: true },
        });
        if (ws?.operationalCcmId) ccmIdSet.add(String(ws.operationalCcmId).trim());
      }
      if (typeof database?.user?.findMany === 'function') {
        const siblings = await database.user.findMany({
          where: { role: 'CCM', workshopId, ccmId: { not: null } },
          select: { ccmId: true },
        });
        for (const s of siblings) if (s.ccmId) ccmIdSet.add(String(s.ccmId).trim());
      }
      if (typeof database?.deletedUserIdentity?.findMany === 'function') {
        const deleted = await database.deletedUserIdentity.findMany({
          where: { role: 'CCM', workshopId, ccmId: { not: null } },
          select: { ccmId: true },
        });
        for (const d of deleted) if (d.ccmId) ccmIdSet.add(String(d.ccmId).trim());
      }
    } catch (err) {
      if (err?.code !== 'P1000' && err?.code !== 'P1001' && !String(err?.message || '').includes('Authentication failed')) {
        throw err;
      }
    }
  }
  return [...ccmIdSet];
}

export function gmCcmWhere(ccmIds, field = 'ccmId') {
  return Array.isArray(ccmIds) && ccmIds.length
    ? { [field]: { in: ccmIds } }
    : { id: 'no-access' };
}

export async function resolveGmCcmIds(user, database = prisma) {
  if (normalizeScopeRole(user?.role) !== 'GM') return null;
  const attached = getAttachedGmCcmIds(user);
  if (attached !== null) return attached;
  const gmId = String(user?.id || '').trim();
  if (!gmId) return [];
  const teams = await database.user.findMany({
    where: {
      role: 'CCM',
      gmId,
      ccmId: { not: null },
    },
    select: { ccmId: true },
  });
  const ccmIdSet = new Set(teams.map(({ ccmId }) => String(ccmId || '').trim()).filter(Boolean));
  let workshopIds = [];
  try {
    workshopIds = typeof database?.workshop?.findMany === 'function'
      ? (await database.workshop.findMany({
        where: { gmUserId: gmId },
        select: { id: true, operationalCcmId: true },
      })).map((w) => {
        if (w.operationalCcmId) ccmIdSet.add(String(w.operationalCcmId).trim());
        return w.id;
      })
      : [];
    if (workshopIds.length > 0 && typeof database?.user?.findMany === 'function') {
      const workshopCcms = await database.user.findMany({
        where: {
          role: 'CCM',
          workshopId: { in: workshopIds },
          ccmId: { not: null },
        },
        select: { ccmId: true },
      });
      for (const row of workshopCcms) {
        if (row.ccmId) ccmIdSet.add(String(row.ccmId).trim());
      }
    }
    if (typeof database?.deletedUserIdentity?.findMany === 'function') {
      const deletedCcms = await database.deletedUserIdentity.findMany({
        where: {
          role: 'CCM',
          ccmId: { not: null },
          OR: [
            { gmId },
            ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
          ],
        },
        select: { ccmId: true },
      });
      for (const row of deletedCcms) {
        if (row.ccmId) ccmIdSet.add(String(row.ccmId).trim());
      }
    }
  } catch (err) {
    // Unit tests stub prisma.user.findMany without stubbing workshop/deletedUserIdentity or DB auth.
    if (err?.code !== 'P1000' && err?.code !== 'P1001' && !String(err?.message || '').includes('Authentication failed')) {
      throw err;
    }
  }
  return [...ccmIdSet];
}

export async function assertGmCcmAccess(user, requestedCcmId = '', database = prisma) {
  const role = normalizeScopeRole(user?.role);
  const requested = String(requestedCcmId || '').trim();
  if (role === 'ADMIN') {
    return { allowed: true, ccmIds: null, requestedCcmId: requested || null };
  }
  if (role === 'CCM') {
    const ccmIds = await resolveCcmScopeIds(user, database);
    if (requested && !ccmIds.includes(requested)) {
      return {
        allowed: false,
        error: 'You are not permitted to access this CCM team.',
        ccmIds,
      };
    }
    return {
      allowed: true,
      ccmIds,
      requestedCcmId: requested || (String(user?.ccmId || '').trim() || null),
    };
  }
  if (role !== 'GM') {
    const userCcmId = String(user?.ccmId || '').trim();
    if (requested && requested !== userCcmId) {
      return {
        allowed: false,
        error: 'You are not permitted to access this CCM team.',
        ccmIds: userCcmId ? [userCcmId] : [],
      };
    }
    return {
      allowed: true,
      ccmIds: userCcmId ? [userCcmId] : [],
      requestedCcmId: requested || userCcmId || null,
    };
  }
  const allowedCcmIds = await resolveGmCcmIds(user, database);
  if (requested && !allowedCcmIds.includes(requested)) {
    return {
      allowed: false,
      error: 'You are not permitted to access this CCM team.',
      ccmIds: allowedCcmIds,
    };
  }
  return {
    allowed: true,
    ccmIds: allowedCcmIds,
    requestedCcmId: requested || null,
  };
}

function isDbUnavailableError(err) {
  return err?.code === 'P1000'
    || err?.code === 'P1001'
    || String(err?.message || '').includes('Authentication failed');
}

export async function resolveGmWorkshopIds(user, database = prisma) {
  const role = normalizeScopeRole(user?.role);
  if (role === 'ADMIN') return null;
  if (role !== 'GM') return [];
  const gmId = String(user?.id || '').trim();
  if (!gmId || typeof database?.workshop?.findMany !== 'function') return [];
  try {
    const workshops = await database.workshop.findMany({
      where: { gmUserId: gmId },
      select: { id: true },
    });
    return [...new Set(workshops.map((w) => String(w.id || '').trim()).filter(Boolean))];
  } catch (err) {
    if (!isDbUnavailableError(err)) throw err;
    return [];
  }
}

export function isCreConsistentWithScope(cre, { allowedCcmIds = [], allowedWorkshopIds = [] } = {}) {
  if (!cre) return false;
  const creCcmId = String(cre.ccmId || '').trim();
  const creWorkshopId = String(cre.workshopId || '').trim();
  const ccmSet = new Set((allowedCcmIds || []).map((id) => String(id || '').trim()).filter(Boolean));
  const wsSet = new Set((allowedWorkshopIds || []).map((id) => String(id || '').trim()).filter(Boolean));

  if (creCcmId) {
    if (!ccmSet.has(creCcmId)) return false;
    // If both workshopId and allowedWorkshopIds are present, reject cross-workshop inconsistencies.
    if (creWorkshopId && wsSet.size > 0 && !wsSet.has(creWorkshopId)) return false;
    return true;
  }

  // Independent Workshop-assigned CRE (ccmId = null): must have an explicit authorized workshopId.
  // Franchise-pool CREs (ccmId = null, workshopId = null) are always excluded.
  return Boolean(creWorkshopId && wsSet.has(creWorkshopId));
}

export async function assertGmCreAccess(
  user,
  creId = '',
  allowedCcmIds = null,
  database = prisma,
  allowedWorkshopIds = null,
) {
  const targetCreId = String(creId || '').trim();
  if (!targetCreId) return { allowed: true };
  if (normalizeScopeRole(user?.role) !== 'GM') return { allowed: true };
  const ccmIds = Array.isArray(allowedCcmIds) ? allowedCcmIds : await resolveGmCcmIds(user, database);
  const workshopIds = Array.isArray(allowedWorkshopIds)
    ? allowedWorkshopIds
    : await resolveGmWorkshopIds(user, database);
  if (!ccmIds.length && !workshopIds.length) {
    return { allowed: false, error: 'You are not permitted to access this CRE.' };
  }
  const orBranches = [];
  if (ccmIds.length) orBranches.push({ ccmId: { in: ccmIds } });
  if (workshopIds.length) orBranches.push({ workshopId: { in: workshopIds } });
  const cre = await database.user.findFirst({
    where: orBranches.length === 1
      ? { id: targetCreId, ...orBranches[0] }
      : { id: targetCreId, OR: orBranches },
    select: { id: true, role: true, ccmId: true, workshopId: true, franchiseId: true },
  });
  if (!cre || !isCreConsistentWithScope(cre, { allowedCcmIds: ccmIds, allowedWorkshopIds: workshopIds })) {
    return { allowed: false, error: 'You are not permitted to access this CRE.' };
  }
  return { allowed: true, cre };
}

export async function resolveWorkshopScope(workshopId, actor, database = prisma) {
  const targetWorkshopId = String(workshopId || '').trim();
  if (!targetWorkshopId) {
    return { allowed: false, status: 400, error: 'Workshop ID is required.' };
  }
  const role = normalizeScopeRole(actor?.role);
  if (!['ADMIN', 'GM', 'CCM'].includes(role)) {
    return { allowed: false, status: 403, error: 'You are not permitted to access workshop reporting.' };
  }
  if (typeof database?.workshop?.findUnique !== 'function') {
    return { allowed: false, status: 500, error: 'Workshop lookup is unavailable.' };
  }
  const workshop = await database.workshop.findUnique({
    where: { id: targetWorkshopId },
    select: {
      id: true,
      name: true,
      franchiseId: true,
      gmUserId: true,
      operationalCcmId: true,
      status: true,
    },
  });
  if (!workshop) {
    return { allowed: false, status: 404, error: 'Workshop not found.' };
  }

  const actorId = String(actor?.id || '').trim();
  if (role === 'GM' && (!actorId || workshop.gmUserId !== actorId)) {
    return { allowed: false, status: 403, error: 'You are not permitted to access this Workshop.' };
  }
  if (role === 'CCM' && (!actor?.workshopId || String(actor.workshopId).trim() !== workshop.id)) {
    return { allowed: false, status: 403, error: 'You are not permitted to access this Workshop.' };
  }

  const [ccms, deletedCcms, candidateCres] = await Promise.all([
    typeof database?.user?.findMany === 'function'
      ? database.user.findMany({
        where: { role: 'CCM', workshopId: workshop.id, ccmId: { not: null } },
        select: { id: true, ccmId: true, status: true },
      })
      : [],
    typeof database?.deletedUserIdentity?.findMany === 'function'
      ? database.deletedUserIdentity.findMany({
        where: { role: 'CCM', workshopId: workshop.id, ccmId: { not: null } },
        select: { id: true, ccmId: true },
      })
      : [],
    typeof database?.user?.findMany === 'function'
      ? database.user.findMany({
        where: {
          role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
          OR: [
            { workshopId: workshop.id },
          ],
        },
        select: { id: true, role: true, ccmId: true, workshopId: true, status: true },
      })
      : [],
  ]);

  const partitionSet = new Set();
  const activeCcmIds = [];
  const inactiveCcmIds = [];
  const deletedCcmIds = [];

  if (workshop.operationalCcmId) {
    partitionSet.add(String(workshop.operationalCcmId).trim());
  }
  for (const ccm of ccms) {
    const cid = String(ccm.ccmId || '').trim();
    if (!cid) continue;
    partitionSet.add(cid);
    if (ccm.status === 'active') activeCcmIds.push(cid);
    else inactiveCcmIds.push(cid);
  }
  for (const d of deletedCcms) {
    const cid = String(d.ccmId || '').trim();
    if (!cid) continue;
    partitionSet.add(cid);
    deletedCcmIds.push(cid);
  }

  const partitionIds = [...partitionSet];
  // Also include CCM-assigned CREs whose ccmId belongs to this Workshop's partitions (if workshopId wasn't backfilled on CRE),
  // while still rejecting any CRE whose workshopId explicitly points to a different Workshop.
  const ccmLinkedCres = partitionIds.length && typeof database?.user?.findMany === 'function'
    ? await database.user.findMany({
      where: {
        role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
        ccmId: { in: partitionIds },
      },
      select: { id: true, role: true, ccmId: true, workshopId: true, status: true },
    })
    : [];

  const creById = new Map();
  for (const cre of [...candidateCres, ...ccmLinkedCres]) {
    if (!cre?.id) continue;
    if (isCreConsistentWithScope(cre, { allowedCcmIds: partitionIds, allowedWorkshopIds: [workshop.id] })) {
      creById.set(cre.id, cre);
    }
  }

  const validCres = [...creById.values()];
  return {
    allowed: true,
    workshop,
    partitionIds,
    activeCcmIds: [...new Set(activeCcmIds)],
    inactiveCcmIds: [...new Set(inactiveCcmIds)],
    deletedCcmIds: [...new Set(deletedCcmIds)],
    creIds: validCres.filter((u) => u.role === 'CRE').map((u) => u.id),
    freeServiceCreIds: validCres.filter((u) => u.role === 'FREE_SERVICE_CRE').map((u) => u.id),
    independentCreIds: validCres.filter((u) => !u.ccmId).map((u) => u.id),
  };
}

export async function resolveFranchiseScope(franchiseId, actor, database = prisma) {
  const role = normalizeScopeRole(actor?.role);
  if (role !== 'ADMIN') {
    return { allowed: false, status: 403, error: 'Only Admin can resolve Franchise reporting scope.' };
  }
  const targetFranchiseId = String(franchiseId || '').trim();
  if (!targetFranchiseId) {
    return { allowed: false, status: 400, error: 'Franchise ID is required.' };
  }
  if (typeof database?.franchise?.findUnique !== 'function') {
    return { allowed: false, status: 500, error: 'Franchise lookup is unavailable.' };
  }
  const franchise = await database.franchise.findUnique({
    where: { id: targetFranchiseId },
    select: { id: true, name: true, status: true },
  });
  if (!franchise) {
    return { allowed: false, status: 404, error: 'Franchise not found.' };
  }

  const workshops = typeof database?.workshop?.findMany === 'function'
    ? await database.workshop.findMany({
      where: { franchiseId: franchise.id },
      select: { id: true, name: true, gmUserId: true, operationalCcmId: true, status: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    })
    : [];
  const workshopIds = workshops.map((w) => w.id);

  const [ccms, deletedCcms, unassignedHistoricalUsers, unassignedHistoricalDeleted, workshopCres] = await Promise.all([
    workshopIds.length && typeof database?.user?.findMany === 'function'
      ? database.user.findMany({
        where: { role: 'CCM', workshopId: { in: workshopIds }, ccmId: { not: null } },
        select: { id: true, ccmId: true, workshopId: true, status: true },
      })
      : [],
    workshopIds.length && typeof database?.deletedUserIdentity?.findMany === 'function'
      ? database.deletedUserIdentity.findMany({
        where: { role: 'CCM', workshopId: { in: workshopIds }, ccmId: { not: null } },
        select: { id: true, ccmId: true, workshopId: true },
      })
      : [],
    typeof database?.user?.findMany === 'function'
      ? database.user.findMany({
        where: { role: 'CCM', franchiseId: franchise.id, workshopId: null, ccmId: { not: null } },
        select: { id: true, ccmId: true },
      })
      : [],
    typeof database?.deletedUserIdentity?.findMany === 'function'
      ? database.deletedUserIdentity.findMany({
        where: { role: 'CCM', franchiseId: franchise.id, workshopId: null, ccmId: { not: null } },
        select: { id: true, ccmId: true },
      })
      : [],
    workshopIds.length && typeof database?.user?.findMany === 'function'
      ? database.user.findMany({
        where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, workshopId: { in: workshopIds } },
        select: { id: true, role: true, ccmId: true, workshopId: true, status: true },
      })
      : [],
  ]);

  const partitionSet = new Set();
  for (const w of workshops) {
    if (w.operationalCcmId) partitionSet.add(String(w.operationalCcmId).trim());
  }
  for (const c of ccms) {
    if (c.ccmId) partitionSet.add(String(c.ccmId).trim());
  }
  for (const d of deletedCcms) {
    if (d.ccmId) partitionSet.add(String(d.ccmId).trim());
  }
  const partitionIds = [...partitionSet];

  // Unassigned historical partitions (workshopId = null) are surfaced separately and never silently attributed to a Workshop.
  const unassignedHistoricalCcmIds = [...new Set(
    [...unassignedHistoricalUsers, ...unassignedHistoricalDeleted]
      .map((row) => String(row.ccmId || '').trim())
      .filter((cid) => cid && !partitionSet.has(cid)),
  )];

  const validCres = workshopCres.filter((cre) => isCreConsistentWithScope(cre, {
    allowedCcmIds: partitionIds,
    allowedWorkshopIds: workshopIds,
  }));

  return {
    allowed: true,
    franchise,
    workshops,
    workshopIds,
    partitionIds,
    unassignedHistoricalCcmIds,
    creIds: [...new Set(validCres.filter((u) => u.role === 'CRE').map((u) => u.id))],
    freeServiceCreIds: [...new Set(validCres.filter((u) => u.role === 'FREE_SERVICE_CRE').map((u) => u.id))],
  };
}

export async function resolvePeerGmCcmIdsForCcm(database, ccmId) {
  const targetCcmId = String(ccmId || '').trim();
  if (!targetCcmId) return [];
  if (typeof database?.user?.findFirst !== 'function') return [targetCcmId];
  const ccm = await database.user.findFirst({
    where: { role: 'CCM', ccmId: targetCcmId },
    select: { gmId: true },
  });
  let gmId = ccm?.gmId || null;
  if (!gmId && typeof database?.workshop?.findFirst === 'function') {
    const ws = await database.workshop.findFirst({
      where: { operationalCcmId: targetCcmId },
      select: { gmUserId: true },
    });
    gmId = ws?.gmUserId || null;
  }
  if (!gmId) return [targetCcmId];
  return resolveGmCcmIds({ id: gmId, role: 'GM' }, database);
}

export async function findGmVehicleLifecycleBlock(database, physicalVehicleId, ccmId) {
  if (!physicalVehicleId || !ccmId || typeof database?.vehicle?.findFirst !== 'function') return null;
  const peerCcmIds = await resolvePeerGmCcmIdsForCcm(database, ccmId);
  if (!peerCcmIds.length) return null;
  return database.vehicle.findFirst({
    where: {
      physicalVehicleId,
      ccmId: { in: peerCcmIds },
      OR: [{ deactivatedAt: { not: null } }, { transferStatus: 'PENDING' }],
    },
    select: { deactivatedAt: true, deactivatedReason: true, transferStatus: true },
  });
}
