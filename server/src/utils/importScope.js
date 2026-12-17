import { prisma } from '../config/prisma.js';

function roleUpper(role) {
  return String(role || '').trim().toUpperCase();
}

export async function listImportDestinations(user, database = prisma) {
  const role = roleUpper(user?.role);
  if (!['ADMIN', 'GM', 'CCM'].includes(role)) {
    return { error: 'You are not permitted to access imports.', status: 403 };
  }

  if (role === 'ADMIN') {
    const [franchises, workshops, gms, ccms] = await Promise.all([
      database.franchise.findMany({
        where: { status: 'active' },
        select: { id: true, name: true, location: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      database.workshop.findMany({
        where: { status: 'active' },
        select: { id: true, name: true, location: true, franchiseId: true, gmUserId: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      database.user.findMany({
        where: { role: 'GM' },
        select: { id: true, name: true, franchiseId: true },
      }),
      database.user.findMany({
        where: { role: 'CCM', workshopId: { not: null } },
        select: { id: true, workshopId: true },
      }),
    ]);
    const gmById = new Map(gms.map((g) => [g.id, g]));
    const ccmCountByWorkshop = new Map();
    for (const c of ccms) {
      ccmCountByWorkshop.set(c.workshopId, (ccmCountByWorkshop.get(c.workshopId) || 0) + 1);
    }
    const franchiseById = new Map(franchises.map((f) => [f.id, f]));
    return {
      role,
      franchises,
      workshops: workshops.map((w) => {
        const resolvedFranchiseId = w.franchiseId || gmById.get(w.gmUserId)?.franchiseId || null;
        return {
          id: w.id,
          name: w.name,
          location: w.location || null,
          franchiseId: resolvedFranchiseId,
          franchiseName: franchiseById.get(resolvedFranchiseId)?.name || null,
          gmUserId: w.gmUserId || null,
          gmName: w.gmUserId ? (gmById.get(w.gmUserId)?.name || null) : null,
          ccmCount: ccmCountByWorkshop.get(w.id) || 0,
        };
      }),
    };
  }

  if (role === 'GM') {
    const gmRow = await database.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        name: true,
        franchiseId: true,
        franchise: { select: { id: true, name: true, location: true } },
      },
    });
    const workshops = await database.workshop.findMany({
      where: { gmUserId: user.id, status: 'active' },
      select: { id: true, name: true, location: true, franchiseId: true, gmUserId: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const ccms = workshops.length
      ? await database.user.findMany({
        where: { role: 'CCM', workshopId: { in: workshops.map((w) => w.id) } },
        select: { id: true, workshopId: true },
      })
      : [];
    const ccmCountByWorkshop = new Map();
    for (const c of ccms) ccmCountByWorkshop.set(c.workshopId, (ccmCountByWorkshop.get(c.workshopId) || 0) + 1);
    return {
      role,
      franchises: gmRow?.franchise ? [gmRow.franchise] : [],
      workshops: workshops.map((w) => ({
        id: w.id,
        name: w.name,
        location: w.location || null,
        franchiseId: w.franchiseId || gmRow?.franchiseId || null,
        franchiseName: gmRow?.franchise?.name || null,
        gmUserId: user.id,
        gmName: gmRow?.name || user.name || null,
        ccmCount: ccmCountByWorkshop.get(w.id) || 0,
      })),
    };
  }

  // CCM
  const ccmUser = await database.user.findUnique({
    where: { id: user.id },
    select: {
      id: true,
      name: true,
      ccmId: true,
      gmId: true,
      workshopId: true,
      workshop: {
        select: {
          id: true,
          name: true,
          location: true,
          franchiseId: true,
          gmUserId: true,
          franchise: { select: { id: true, name: true, location: true } },
          gm: { select: { id: true, name: true, franchiseId: true, franchise: { select: { id: true, name: true, location: true } } } },
        },
      },
    },
  });
  const workshop = ccmUser?.workshop;
  const franchise = workshop?.franchise || workshop?.gm?.franchise || null;
  return {
    role,
    franchises: franchise ? [franchise] : [],
    workshops: workshop
      ? [{
        id: workshop.id,
        name: workshop.name,
        location: workshop.location || null,
        franchiseId: workshop.franchiseId || franchise?.id || null,
        franchiseName: franchise?.name || null,
        gmUserId: workshop.gmUserId || null,
        gmName: workshop.gm?.name || null,
        ccmCount: 1,
      }]
      : [],
  };
}

async function resolveWorkshopBucketCcmId(workshop, database = prisma) {
  if (workshop.operationalCcmId) return workshop.operationalCcmId;
  const ccms = await database.user.findMany({
    where: { role: 'CCM', workshopId: workshop.id, ccmId: { not: null } },
    select: { ccmId: true, name: true },
    orderBy: { createdAt: 'asc' },
  });
  if (ccms.length === 1) {
    return ccms[0].ccmId;
  }
  const bucketId = `ws-${workshop.id}`;
  if (typeof database.workshop?.update === 'function') {
    await database.workshop.update({
      where: { id: workshop.id },
      data: { operationalCcmId: bucketId },
    });
  }
  return bucketId;
}

export async function resolveImportTarget(user, { workshopId = '', franchiseId = '', ccmId = '' } = {}, database = prisma) {
  const role = roleUpper(user?.role);
  if (!['ADMIN', 'GM', 'CCM'].includes(role)) {
    return { error: 'You are not permitted to import data.', status: 403 };
  }

  const reqWorkshopId = String(workshopId || '').trim();
  const reqFranchiseId = String(franchiseId || '').trim();
  const reqCcmId = String(ccmId || '').trim();

  if (role === 'CCM') {
    const authWorkshopId = String(user?.workshopId || '').trim();
    const authCcmId = String(user?.ccmId || '').trim();
    if (reqWorkshopId && authWorkshopId && reqWorkshopId !== authWorkshopId) {
      return { error: 'CCM users may only import into their own Workshop.', status: 403 };
    }
    if (reqCcmId && authCcmId && reqCcmId !== authCcmId) {
      return { error: 'CCM users may only import into their authenticated CCM.', status: 403 };
    }
    if (authWorkshopId) {
      const workshop = await database.workshop.findUnique({
        where: { id: authWorkshopId },
        include: {
          franchise: { select: { id: true, name: true } },
          gm: { select: { id: true, name: true, franchiseId: true, franchise: { select: { id: true, name: true } } } },
        },
      });
      if (!workshop) return { error: 'Assigned Workshop not found.', status: 404 };
      const resolvedFranchiseId = workshop.franchiseId || workshop.gm?.franchiseId || null;
      if (reqFranchiseId && resolvedFranchiseId && reqFranchiseId !== resolvedFranchiseId) {
        return { error: 'Selected Franchise does not match your Workshop.', status: 403 };
      }
      const bucketCcmId = authCcmId || await resolveWorkshopBucketCcmId(workshop, database);
      return {
        ccmId: bucketCcmId,
        workshopId: workshop.id,
        franchiseId: resolvedFranchiseId,
        gmUserId: workshop.gmUserId || null,
        attribution: {
          importedByUserId: user.id,
          ccmId: bucketCcmId,
          franchiseId: resolvedFranchiseId,
          workshopId: workshop.id,
          gmIdSnapshot: workshop.gmUserId || null,
          franchiseNameSnapshot: workshop.franchise?.name || workshop.gm?.franchise?.name || null,
          workshopNameSnapshot: workshop.name,
          gmNameSnapshot: workshop.gm?.name || null,
          ccmNameSnapshot: user.name || null,
        },
      };
    }
    if (!authCcmId) return { error: 'An active Workshop or CCM assignment is required.', status: 403 };
    return {
      ccmId: authCcmId,
      workshopId: null,
      franchiseId: null,
      gmUserId: user.gmId || null,
      attribution: {
        importedByUserId: user.id,
        ccmId: authCcmId,
        gmIdSnapshot: user.gmId || null,
        ccmNameSnapshot: user.name || null,
      },
    };
  }

  // ADMIN or GM: prefer workshopId, with backward-compatible fallback for legacy ccmId callers/tests
  if (reqWorkshopId) {
    const workshop = await database.workshop.findUnique({
      where: { id: reqWorkshopId },
      include: {
        franchise: { select: { id: true, name: true } },
        gm: { select: { id: true, name: true, franchiseId: true, franchise: { select: { id: true, name: true } } } },
      },
    });
    if (!workshop) return { error: 'Workshop not found.', status: 404 };
    if (role === 'GM' && workshop.gmUserId !== user.id) {
      return { error: 'You are not permitted to import into another GM’s Workshop.', status: 403 };
    }
    const resolvedFranchiseId = workshop.franchiseId || workshop.gm?.franchiseId || null;
    if (reqFranchiseId && resolvedFranchiseId !== reqFranchiseId) {
      return { error: 'Selected Workshop does not belong to the selected Franchise.', status: 403 };
    }
    if (role === 'GM' && user.franchiseId && resolvedFranchiseId && user.franchiseId !== resolvedFranchiseId) {
      return { error: 'You are not permitted to import into another Franchise.', status: 403 };
    }
    const bucketCcmId = await resolveWorkshopBucketCcmId(workshop, database);
    return {
      ccmId: bucketCcmId,
      workshopId: workshop.id,
      franchiseId: resolvedFranchiseId,
      gmUserId: workshop.gmUserId || null,
      attribution: {
        importedByUserId: user.id,
        ccmId: bucketCcmId,
        franchiseId: resolvedFranchiseId,
        workshopId: workshop.id,
        gmIdSnapshot: workshop.gmUserId || null,
        franchiseNameSnapshot: workshop.franchise?.name || workshop.gm?.franchise?.name || null,
        workshopNameSnapshot: workshop.name,
        gmNameSnapshot: workshop.gm?.name || null,
        ccmNameSnapshot: null,
      },
    };
  }

  if (!reqCcmId) {
    return { error: 'Select a target Workshop for this import.', status: 400 };
  }

  // Legacy ccmId fallback (preserves existing unit tests)
  const ccm = await database.user.findFirst({
    where: {
      role: 'CCM',
      ccmId: reqCcmId,
      status: 'active',
      ...(role === 'GM' ? { gmId: user?.id || 'no-access' } : {}),
    },
    select: {
      ccmId: true,
      name: true,
      gmId: true,
      workshopId: true,
      workshop: { select: { id: true, name: true, franchiseId: true, franchise: { select: { id: true, name: true } } } },
    },
  });
  if (!ccm) return { error: 'The selected Workshop or CCM destination is invalid.', status: 403 };
  return {
    ccmId: ccm.ccmId,
    workshopId: ccm.workshopId || null,
    franchiseId: ccm.workshop?.franchiseId || null,
    gmUserId: ccm.gmId || null,
    attribution: {
      importedByUserId: user.id,
      ccmId: ccm.ccmId,
      franchiseId: ccm.workshop?.franchiseId || null,
      workshopId: ccm.workshopId || null,
      gmIdSnapshot: ccm.gmId || null,
      franchiseNameSnapshot: ccm.workshop?.franchise?.name || null,
      workshopNameSnapshot: ccm.workshop?.name || null,
      ccmNameSnapshot: ccm.name || null,
    },
  };
}
