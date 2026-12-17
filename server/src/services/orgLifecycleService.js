import { prisma } from '../config/prisma.js';
import { recordCreAssignmentEvent } from '../utils/creAssignmentHistory.js';
import { clearWorkshopPerformanceCache } from '../controllers/workshopPerformanceController.js';

function sanitizeOrgUser(user, assignedCustomerCount = 0) {
  return {
    id: user.id,
    username: user.username || '',
    name: user.name,
    phone: user.phone || null,
    role: user.role,
    ccmId: user.ccmId || null,
    gmId: user.gmId || null,
    franchiseId: user.franchiseId || null,
    workshopId: user.workshopId || null,
    dealerCode: user.dealerCode || null,
    freeServiceEnabled: user.freeServiceEnabled === true,
    warrantyEnabled: user.warrantyEnabled === true,
    status: user.status,
    assignedCustomerCount,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export async function getOrgKpiHierarchy(database = prisma) {
  const [franchises, workshops, users, deletedUsers, vehicleCountsByCcm, allocationCountsByCre, mclCountsByCre] = await Promise.all([
    database.franchise.findMany({
      select: {
        id: true,
        name: true,
        location: true,
        address: true,
        contactName: true,
        contactPhone: true,
        contactEmail: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    database.workshop.findMany({
      select: {
        id: true,
        name: true,
        location: true,
        address: true,
        contactName: true,
        contactPhone: true,
        contactEmail: true,
        franchiseId: true,
        gmUserId: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    database.user.findMany({
      where: { role: { in: ['ADMIN', 'GM', 'CCM', 'CRE', 'FREE_SERVICE_CRE'] } },
      select: {
        id: true,
        username: true,
        name: true,
        phone: true,
        role: true,
        ccmId: true,
        gmId: true,
        franchiseId: true,
        workshopId: true,
        dealerCode: true,
        freeServiceEnabled: true,
        warrantyEnabled: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    database.deletedUserIdentity.findMany({
      select: {
        id: true,
        name: true,
        username: true,
        role: true,
        ccmId: true,
        gmId: true,
        workshopId: true,
        franchiseId: true,
        deletedAt: true,
      },
      orderBy: { deletedAt: 'desc' },
    }),
    database.vehicle.groupBy({
      by: ['ccmId'],
      where: { status: 'ACTIVE' },
      _count: { _all: true },
    }),
    database.allocation.groupBy({
      by: ['creId'],
      where: { creId: { not: null }, status: 'assigned' },
      _count: { _all: true },
    }),
    database.masterCallList.groupBy({
      by: ['ownerUserId'],
      where: { ownerUserId: { not: null } },
      _count: { _all: true },
    }),
  ]);

  const fleetByCcm = new Map(vehicleCountsByCcm.map((row) => [row.ccmId, row._count._all]));
  const allocByCre = new Map(allocationCountsByCre.map((row) => [row.creId, row._count._all]));
  const mclByCre = new Map(mclCountsByCre.map((row) => [row.ownerUserId, row._count._all]));

  const sanitizedUsers = users.map((u) => {
    const count = ['CRE', 'FREE_SERVICE_CRE'].includes(u.role)
      ? Math.max(allocByCre.get(u.id) || 0, mclByCre.get(u.id) || 0)
      : 0;
    return sanitizeOrgUser(u, count);
  });

  const userById = new Map(sanitizedUsers.map((u) => [u.id, u]));
  const ccmByCcmId = new Map(
    sanitizedUsers.filter((u) => u.role === 'CCM' && u.ccmId).map((u) => [u.ccmId, u]),
  );

  // Map every ccmId (active/inactive/deleted) to its workshopId when known
  const workshopCcmIds = new Map();
  const addWorkshopCcm = (workshopId, ccmId) => {
    if (!workshopId || !ccmId) return;
    if (!workshopCcmIds.has(workshopId)) workshopCcmIds.set(workshopId, new Set());
    workshopCcmIds.get(workshopId).add(ccmId);
  };
  for (const u of sanitizedUsers) {
    if (u.role === 'CCM' && u.workshopId && u.ccmId) addWorkshopCcm(u.workshopId, u.ccmId);
  }
  for (const d of deletedUsers) {
    if (d.role === 'CCM' && d.workshopId && d.ccmId) addWorkshopCcm(d.workshopId, d.ccmId);
  }

  const enrichedWorkshops = workshops.map((w) => {
    const resolvedFranchiseId = w.franchiseId || (w.gmUserId ? userById.get(w.gmUserId)?.franchiseId || null : null);
    const wCcms = sanitizedUsers.filter((u) => u.role === 'CCM' && u.workshopId === w.id);
    const wCcmIdSet = workshopCcmIds.get(w.id) || new Set();
    const wCres = sanitizedUsers.filter(
      (u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role)
        && (u.workshopId === w.id || (u.ccmId && wCcmIdSet.has(u.ccmId))),
    );
    const independentCres = wCres.filter((u) => !u.ccmId || !ccmByCcmId.has(u.ccmId));
    let fleet = 0;
    for (const ccmId of wCcmIdSet) fleet += fleetByCcm.get(ccmId) || 0;
    return {
      ...w,
      franchiseId: resolvedFranchiseId,
      counts: {
        ccms: wCcms.length,
        cres: wCres.length,
        independentCres: independentCres.length,
        fleet,
      },
    };
  });

  const enrichedFranchises = franchises.map((f) => {
    const fGms = sanitizedUsers.filter((u) => u.role === 'GM' && u.franchiseId === f.id);
    const fWorkshops = enrichedWorkshops.filter((w) => w.franchiseId === f.id);
    const fWorkshopIds = new Set(fWorkshops.map((w) => w.id));
    const fCcms = sanitizedUsers.filter((u) => u.role === 'CCM' && fWorkshopIds.has(u.workshopId));
    const fCcmIds = new Set();
    for (const wId of fWorkshopIds) {
      for (const cId of workshopCcmIds.get(wId) || []) fCcmIds.add(cId);
    }
    const fPoolCres = sanitizedUsers.filter(
      (u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role) && !u.workshopId && u.franchiseId === f.id,
    );
    const fWorkshopCres = sanitizedUsers.filter(
      (u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role)
        && (fWorkshopIds.has(u.workshopId) || (u.ccmId && fCcmIds.has(u.ccmId))),
    );
    const fleet = fWorkshops.reduce((sum, w) => sum + (w.counts?.fleet || 0), 0);
    return {
      ...f,
      counts: {
        gms: fGms.length,
        workshops: fWorkshops.length,
        ccms: fCcms.length,
        cres: fWorkshopCres.length + fPoolCres.length,
        unassignedCres: fPoolCres.length,
        fleet,
      },
    };
  });

  const activeOrExistingCcmIds = new Set(sanitizedUsers.filter((u) => u.role === 'CCM' && u.ccmId).map((u) => u.ccmId));
  const unresolved = {
    gmsWithoutFranchise: sanitizedUsers.filter((u) => u.role === 'GM' && !u.franchiseId),
    workshopsWithoutGm: enrichedWorkshops.filter((w) => !w.gmUserId),
    ccmsWithoutWorkshop: sanitizedUsers.filter((u) => u.role === 'CCM' && !u.workshopId),
    franchisePoolCres: sanitizedUsers.filter(
      (u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role) && !u.workshopId && u.franchiseId,
    ),
    cresWithoutValidCcm: sanitizedUsers.filter(
      (u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role)
        && !u.workshopId
        && !u.franchiseId
        && (!u.ccmId || !activeOrExistingCcmIds.has(u.ccmId)),
    ),
  };

  return {
    franchises: enrichedFranchises,
    workshops: enrichedWorkshops,
    users: sanitizedUsers,
    deletedUsers,
    unresolved,
  };
}

async function resolveWorkshopCcmIds(tx, workshopId) {
  const [ccms, deletedCcms] = await Promise.all([
    tx.user.findMany({
      where: { role: 'CCM', workshopId },
      select: { id: true, ccmId: true, name: true, username: true, gmId: true },
    }),
    tx.deletedUserIdentity.findMany({
      where: { role: 'CCM', workshopId },
      select: { ccmId: true },
    }),
  ]);
  const ccmIds = [...new Set([
    ...ccms.map((c) => c.ccmId),
    ...deletedCcms.map((d) => d.ccmId),
  ].filter(Boolean))];
  return { ccms, ccmIds };
}

async function deleteScopedOperationalRecords(tx, {
  ccmIds = [],
  survivingCreIds = [],
  deleteCreHistory = false,
  creUserIdsToDelete = [],
}) {
  if (!ccmIds.length && !creUserIdsToDelete.length) {
    return {
      deletedVehicles: 0,
      deletedCustomers: 0,
      preservedSharedPhysicalVehicles: 0,
      deletedPhysicalVehicles: 0,
      preservedCreCalls: 0,
    };
  }

  const scopedVehicles = ccmIds.length
    ? await tx.vehicle.findMany({
      where: { ccmId: { in: ccmIds } },
      select: { id: true, physicalVehicleId: true, customerId: true },
    })
    : [];
  const vehicleIds = scopedVehicles.map((v) => v.id);
  const candidatePhysicalIds = [...new Set(scopedVehicles.map((v) => v.physicalVehicleId).filter(Boolean))];
  const candidateCustomerIds = [...new Set([
    ...scopedVehicles.map((v) => v.customerId).filter(Boolean),
    ...(ccmIds.length
      ? (await tx.customer.findMany({ where: { ccmId: { in: ccmIds } }, select: { id: true } })).map((c) => c.id)
      : []),
  ])];

  // Preserve CRE-owned calls, follow-ups, and appointments for surviving CREs by snapshotting
  // customer/vehicle context and detaching only references to Workshop-owned rows being deleted.
  let preservedCreCalls = 0;
  if (!deleteCreHistory && survivingCreIds.length > 0) {
    preservedCreCalls = await tx.callLog.count({
      where: { OR: [{ createdById: { in: survivingCreIds } }, { assignedToId: { in: survivingCreIds } }] },
    });
    if (vehicleIds.length > 0 || candidateCustomerIds.length > 0) {
      const [callsToSnapshot, followUpsToSnapshot] = await Promise.all([
        tx.callLog.findMany({
          where: {
            OR: [
              ...(vehicleIds.length ? [{ vehicleId: { in: vehicleIds } }] : []),
              ...(candidateCustomerIds.length ? [{ customerId: { in: candidateCustomerIds } }] : []),
            ],
            AND: [{
              OR: [
                { createdById: { in: survivingCreIds } },
                { assignedToId: { in: survivingCreIds } },
              ],
            }],
          },
          select: {
            id: true,
            customerNameSnapshot: true,
            customerMobileSnapshot: true,
            vehicleVinSnapshot: true,
            customer: { select: { fullName: true, mobileNumber: true } },
            vehicle: { select: { vin: true } },
          },
        }),
        tx.followUp.findMany({
          where: {
            creId: { in: survivingCreIds },
            OR: [
              ...(vehicleIds.length ? [{ vehicleId: { in: vehicleIds } }] : []),
              ...(candidateCustomerIds.length ? [{ customerId: { in: candidateCustomerIds } }] : []),
            ],
          },
          select: {
            id: true,
            customerNameSnapshot: true,
            customerMobileSnapshot: true,
            vehicleVinSnapshot: true,
            customer: { select: { fullName: true, mobileNumber: true } },
            vehicle: { select: { vin: true } },
          },
        }),
      ]);

      for (const c of callsToSnapshot) {
        await tx.callLog.update({
          where: { id: c.id },
          data: {
            ...(vehicleIds.length ? { vehicleId: null } : {}),
            ...(candidateCustomerIds.length ? { customerId: null } : {}),
            customerNameSnapshot: c.customerNameSnapshot || c.customer?.fullName || null,
            customerMobileSnapshot: c.customerMobileSnapshot || c.customer?.mobileNumber || null,
            vehicleVinSnapshot: c.vehicleVinSnapshot || c.vehicle?.vin || null,
          },
        });
      }
      for (const f of followUpsToSnapshot) {
        await tx.followUp.update({
          where: { id: f.id },
          data: {
            ...(vehicleIds.length ? { vehicleId: null } : {}),
            ...(candidateCustomerIds.length ? { customerId: null } : {}),
            customerNameSnapshot: f.customerNameSnapshot || f.customer?.fullName || null,
            customerMobileSnapshot: f.customerMobileSnapshot || f.customer?.mobileNumber || null,
            vehicleVinSnapshot: f.vehicleVinSnapshot || f.vehicle?.vin || null,
          },
        });
      }

      await tx.appointment.updateMany({
        where: {
          OR: [{ createdById: { in: survivingCreIds } }, { assigneeId: { in: survivingCreIds } }],
          AND: [{
            OR: [
              ...(vehicleIds.length ? [{ vehicleId: { in: vehicleIds } }] : []),
              ...(candidateCustomerIds.length ? [{ customerId: { in: candidateCustomerIds } }] : []),
            ],
          }],
        },
        data: {
          ...(vehicleIds.length ? { vehicleId: null } : {}),
          ...(candidateCustomerIds.length ? { customerId: null } : {}),
        },
      });
    }
  } else if (deleteCreHistory) {
    const historyUserFilter = [...new Set([...creUserIdsToDelete])];
    if (ccmIds.length || historyUserFilter.length) {
      const appointmentsToDelete = await tx.appointment.findMany({
        where: {
          OR: [
            ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
            ...(historyUserFilter.length ? [{ createdById: { in: historyUserFilter } }, { assigneeId: { in: historyUserFilter } }] : []),
          ],
        },
        select: { id: true },
      });
      if (appointmentsToDelete.length) {
        await tx.appointmentEvent.deleteMany({
          where: { appointmentId: { in: appointmentsToDelete.map((a) => a.id) } },
        });
        await tx.appointment.deleteMany({
          where: { id: { in: appointmentsToDelete.map((a) => a.id) } },
        });
      }
      await tx.callLog.deleteMany({
        where: {
          OR: [
            ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
            ...(historyUserFilter.length ? [{ createdById: { in: historyUserFilter } }, { assignedToId: { in: historyUserFilter } }] : []),
          ],
        },
      });
      await tx.followUp.deleteMany({
        where: {
          OR: [
            ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
            ...(historyUserFilter.length ? [{ creId: { in: historyUserFilter } }] : []),
          ],
        },
      });
      if (ccmIds.length) {
        await tx.creCallDaily.deleteMany({ where: { ccmId: { in: ccmIds } } });
        await tx.crePerformanceSnapshot.deleteMany({ where: { ccmId: { in: ccmIds } } });
        await tx.creAssignmentHistory.deleteMany({ where: { ccmId: { in: ccmIds } } });
      }
      if (historyUserFilter.length) {
        await tx.cRETarget.deleteMany({ where: { creId: { in: historyUserFilter } } });
      }
    }
  }

  if (ccmIds.length > 0) {
    // Delete non-CRE-history operational tables scoped strictly to ccmIds
    await tx.importBatch.deleteMany({ where: { ccmId: { in: ccmIds } } });
    await tx.monthlyCustomerDataset.deleteMany({ where: { ccmId: { in: ccmIds } } });
    await tx.creVehicleAssignmentProjection.deleteMany({ where: { ccmId: { in: ccmIds } } });
    await tx.vINConflictReview.deleteMany({
      where: { OR: [{ sourceCcmId: { in: ccmIds } }, { targetCcmId: { in: ccmIds } }] },
    });
    await tx.allocation.deleteMany({ where: { ccmId: { in: ccmIds } } });
    await tx.masterCallList.deleteMany({ where: { ccmId: { in: ccmIds } } });

    const ticketIds = (await tx.vehicleDeactivationTicket.findMany({
      where: {
        OR: [
          { submittedCcmId: { in: ccmIds } },
          ...(vehicleIds.length ? [{ vehicleId: { in: vehicleIds } }] : []),
        ],
      },
      select: { id: true },
    })).map((t) => t.id);

    if (ticketIds.length) {
      await tx.vehicleOwnershipHistory.deleteMany({
        where: {
          OR: [
            { deactivationTicketId: { in: ticketIds } },
            ...(vehicleIds.length ? [{ vehicleId: { in: vehicleIds } }] : []),
          ],
        },
      });
      await tx.vehicleDeactivationTicket.deleteMany({ where: { id: { in: ticketIds } } });
    } else if (vehicleIds.length) {
      await tx.vehicleOwnershipHistory.deleteMany({ where: { vehicleId: { in: vehicleIds } } });
    }

    if (vehicleIds.length) {
      await tx.freeServiceMilestone.deleteMany({ where: { vehicleId: { in: vehicleIds } } });
    }
    await tx.workshopVisit.deleteMany({ where: { ccmId: { in: ccmIds } } });

    // Detach any remaining non-surviving CallLog/FollowUp/Appointment references to scoped vehicles/customers
    if (vehicleIds.length || candidateCustomerIds.length) {
      const cleanupCallWhere = {
        OR: [
          ...(vehicleIds.length ? [{ vehicleId: { in: vehicleIds } }] : []),
          ...(candidateCustomerIds.length ? [{ customerId: { in: candidateCustomerIds } }] : []),
        ],
      };
      await tx.callLog.updateMany({
        where: cleanupCallWhere,
        data: { ...(vehicleIds.length ? { vehicleId: null } : {}), ...(candidateCustomerIds.length ? { customerId: null } : {}) },
      });
      await tx.followUp.updateMany({
        where: cleanupCallWhere,
        data: { ...(vehicleIds.length ? { vehicleId: null } : {}), ...(candidateCustomerIds.length ? { customerId: null } : {}) },
      });
      await tx.appointment.updateMany({
        where: cleanupCallWhere,
        data: { ...(vehicleIds.length ? { vehicleId: null } : {}), ...(candidateCustomerIds.length ? { customerId: null } : {}) },
      });
    }

    await tx.vehicle.deleteMany({ where: { ccmId: { in: ccmIds } } });
  }

  // Reference-aware Customer deletion: delete only if zero remaining references exist
  let deletedCustomers = 0;
  if (candidateCustomerIds.length > 0) {
    const stillReferencedCustomers = new Set();
    const [refVehicles, refVisits, refTickets, refMonthly] = await Promise.all([
      tx.vehicle.findMany({ where: { customerId: { in: candidateCustomerIds } }, select: { customerId: true } }),
      tx.workshopVisit.findMany({ where: { customerId: { in: candidateCustomerIds } }, select: { customerId: true } }),
      tx.vehicleDeactivationTicket.findMany({
        where: { OR: [{ customerId: { in: candidateCustomerIds } }, { newCustomerId: { in: candidateCustomerIds } }] },
        select: { customerId: true, newCustomerId: true },
      }),
      tx.monthlyCustomerDataEntry.findMany({ where: { customerId: { in: candidateCustomerIds } }, select: { customerId: true } }),
    ]);
    for (const r of refVehicles) stillReferencedCustomers.add(r.customerId);
    for (const r of refVisits) stillReferencedCustomers.add(r.customerId);
    for (const r of refTickets) {
      if (r.customerId) stillReferencedCustomers.add(r.customerId);
      if (r.newCustomerId) stillReferencedCustomers.add(r.newCustomerId);
    }
    for (const r of refMonthly) if (r.customerId) stillReferencedCustomers.add(r.customerId);
    const deletableCustomerIds = candidateCustomerIds.filter((id) => !stillReferencedCustomers.has(id));
    if (deletableCustomerIds.length) {
      const res = await tx.customer.deleteMany({ where: { id: { in: deletableCustomerIds } } });
      deletedCustomers = res.count;
    }
  }

  // Reference-aware PhysicalVehicle deletion: NEVER delete if any Workshop/Franchise still references it
  let deletedPhysicalVehicles = 0;
  let preservedSharedPhysicalVehicles = 0;
  if (candidatePhysicalIds.length > 0) {
    const stillReferencedPhysical = new Set();
    const [pvVehicles, pvVisits, pvMilestones, pvTickets, pvHistory] = await Promise.all([
      tx.vehicle.findMany({ where: { physicalVehicleId: { in: candidatePhysicalIds } }, select: { physicalVehicleId: true } }),
      tx.workshopVisit.findMany({ where: { physicalVehicleId: { in: candidatePhysicalIds } }, select: { physicalVehicleId: true } }),
      tx.freeServiceMilestone.findMany({ where: { physicalVehicleId: { in: candidatePhysicalIds } }, select: { physicalVehicleId: true } }),
      tx.vehicleDeactivationTicket.findMany({ where: { physicalVehicleId: { in: candidatePhysicalIds } }, select: { physicalVehicleId: true } }),
      tx.vehicleOwnershipHistory.findMany({ where: { physicalVehicleId: { in: candidatePhysicalIds } }, select: { physicalVehicleId: true } }),
    ]);
    for (const r of [...pvVehicles, ...pvVisits, ...pvMilestones, ...pvTickets, ...pvHistory]) {
      if (r.physicalVehicleId) stillReferencedPhysical.add(r.physicalVehicleId);
    }
    preservedSharedPhysicalVehicles = stillReferencedPhysical.size;
    const deletablePhysicalIds = candidatePhysicalIds.filter((id) => !stillReferencedPhysical.has(id));
    if (deletablePhysicalIds.length) {
      const res = await tx.physicalVehicle.deleteMany({ where: { id: { in: deletablePhysicalIds } } });
      deletedPhysicalVehicles = res.count;
    }
  }

  return {
    deletedVehicles: vehicleIds.length,
    deletedCustomers,
    preservedSharedPhysicalVehicles,
    deletedPhysicalVehicles,
    preservedCreCalls,
  };
}

async function computeReferenceAwarePreviewCounts(database, ccmIds) {
  if (!ccmIds.length) {
    return { vehiclesCount: 0, deletableCustomersCount: 0, sharedCustomersCount: 0, sharedPhysicalCount: 0 };
  }
  const scopedVehicles = await database.vehicle.findMany({
    where: { ccmId: { in: ccmIds } },
    select: { physicalVehicleId: true, customerId: true },
  });
  const scopedCustomers = await database.customer.findMany({
    where: { ccmId: { in: ccmIds } },
    select: { id: true },
  });
  const candidateCustomerIds = [...new Set([
    ...scopedVehicles.map((v) => v.customerId).filter(Boolean),
    ...scopedCustomers.map((c) => c.id),
  ])];
  const pvIds = [...new Set(scopedVehicles.map((v) => v.physicalVehicleId).filter(Boolean))];

  const [otherVehicleCustomerRefs, otherVisitCustomerRefs, otherPhysicalRefs] = await Promise.all([
    candidateCustomerIds.length
      ? database.vehicle.findMany({
        where: { customerId: { in: candidateCustomerIds }, ccmId: { notIn: ccmIds } },
        select: { customerId: true },
      })
      : [],
    candidateCustomerIds.length
      ? database.workshopVisit.findMany({
        where: { customerId: { in: candidateCustomerIds }, ccmId: { notIn: ccmIds } },
        select: { customerId: true },
      })
      : [],
    pvIds.length
      ? database.vehicle.findMany({
        where: { physicalVehicleId: { in: pvIds }, ccmId: { notIn: ccmIds } },
        select: { physicalVehicleId: true },
      })
      : [],
  ]);

  const sharedCustomerIds = new Set([
    ...otherVehicleCustomerRefs.map((r) => r.customerId),
    ...otherVisitCustomerRefs.map((r) => r.customerId),
  ]);
  return {
    vehiclesCount: scopedVehicles.length,
    deletableCustomersCount: candidateCustomerIds.filter((id) => !sharedCustomerIds.has(id)).length,
    sharedCustomersCount: sharedCustomerIds.size,
    sharedPhysicalCount: new Set(otherPhysicalRefs.map((r) => r.physicalVehicleId)).size,
  };
}

export async function previewWorkshopDeletion(workshopId, database = prisma) {
  const workshop = await database.workshop.findUnique({
    where: { id: workshopId },
    select: { id: true, name: true, franchiseId: true, gmUserId: true },
  });
  if (!workshop) return null;

  const { ccms, ccmIds } = await resolveWorkshopCcmIds(database, workshop.id);
  const survivingCres = await database.user.findMany({
    where: {
      role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
      OR: [
        { workshopId: workshop.id },
        ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
      ],
    },
    select: { id: true, name: true, username: true, role: true },
  });

  const [refCounts, allocationsCount, creCallsCount] = await Promise.all([
    computeReferenceAwarePreviewCounts(database, ccmIds),
    ccmIds.length ? database.allocation.count({ where: { ccmId: { in: ccmIds } } }) : 0,
    survivingCres.length
      ? database.callLog.count({
        where: { OR: [{ createdById: { in: survivingCres.map((c) => c.id) } }, { assignedToId: { in: survivingCres.map((c) => c.id) } }] },
      })
      : 0,
  ]);

  return {
    workshop,
    deleted: {
      ccms: ccms.length,
      vehicles: refCounts.vehiclesCount,
      customers: refCounts.deletableCustomersCount,
      allocations: allocationsCount,
    },
    retained: {
      survivingCres: survivingCres.length,
      creCallLogs: creCallsCount,
      sharedPhysicalVehicles: refCounts.sharedPhysicalCount,
      sharedCustomers: refCounts.sharedCustomersCount,
    },
    movedToFranchisePool: survivingCres,
  };
}

export async function executeWorkshopDeletion(workshopId, actorUserId, reason = 'Workshop permanently deleted') {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "workshops" WHERE "id" = ${workshopId} FOR UPDATE`;
    const workshop = await tx.workshop.findUnique({
      where: { id: workshopId },
      select: { id: true, name: true, franchiseId: true, gmUserId: true },
    });
    if (!workshop) return { missing: true };

    let resolvedFranchiseId = workshop.franchiseId;
    if (!resolvedFranchiseId && workshop.gmUserId) {
      const gm = await tx.user.findUnique({ where: { id: workshop.gmUserId }, select: { franchiseId: true } });
      resolvedFranchiseId = gm?.franchiseId || null;
    }

    const { ccms, ccmIds } = await resolveWorkshopCcmIds(tx, workshop.id);
    const survivingCres = await tx.user.findMany({
      where: {
        role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
        OR: [
          { workshopId: workshop.id },
          ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
        ],
      },
      select: { id: true, ccmId: true, workshopId: true },
    });
    const survivingCreIds = survivingCres.map((c) => c.id);

    // Move surviving CREs to the Franchise-level unassigned CRE pool
    if (survivingCreIds.length > 0) {
      await tx.user.updateMany({
        where: { id: { in: survivingCreIds } },
        data: {
          workshopId: null,
          ccmId: null,
          franchiseId: resolvedFranchiseId,
        },
      });
    }

    const opStats = await deleteScopedOperationalRecords(tx, {
      ccmIds,
      survivingCreIds,
      deleteCreHistory: false,
    });

    // Archive and delete CCM accounts belonging to this Workshop
    for (const ccm of ccms) {
      await tx.deletedUserIdentity.upsert({
        where: { id: ccm.id },
        update: {
          name: ccm.name,
          username: ccm.username,
          role: 'CCM',
          ccmId: ccm.ccmId,
          gmId: ccm.gmId,
          workshopId: null,
          franchiseId: resolvedFranchiseId,
        },
        create: {
          id: ccm.id,
          name: ccm.name,
          username: ccm.username,
          role: 'CCM',
          ccmId: ccm.ccmId,
          gmId: ccm.gmId,
          workshopId: null,
          franchiseId: resolvedFranchiseId,
        },
      });
      await tx.user.delete({ where: { id: ccm.id } });
    }

    await tx.deletedUserIdentity.updateMany({
      where: { workshopId: workshop.id },
      data: { workshopId: null, franchiseId: resolvedFranchiseId },
    });

    await tx.workshop.delete({ where: { id: workshop.id } });

    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        entityType: 'Workshop',
        entityId: workshop.id,
        action: 'WORKSHOP_DELETED',
        details: JSON.stringify({
          workshopName: workshop.name,
          franchiseId: resolvedFranchiseId,
          movedCresToFranchisePool: survivingCreIds.length,
          reason,
          ...opStats,
        }),
      },
    });

    return {
      deleted: true,
      workshopId: workshop.id,
      movedCresToFranchisePool: survivingCreIds.length,
      ...opStats,
    };
  });
  clearWorkshopPerformanceCache();
  return result;
}

export async function previewFranchiseDeletion(franchiseId, database = prisma) {
  const franchise = await database.franchise.findUnique({
    where: { id: franchiseId },
    select: { id: true, name: true },
  });
  if (!franchise) return null;

  const gms = await database.user.findMany({
    where: { role: 'GM', franchiseId },
    select: { id: true, name: true },
  });
  const gmIds = gms.map((g) => g.id);
  const workshops = await database.workshop.findMany({
    where: { OR: [{ franchiseId }, ...(gmIds.length ? [{ gmUserId: { in: gmIds } }] : [])] },
    select: { id: true, name: true },
  });
  const workshopIds = workshops.map((w) => w.id);
  const [ccms, deletedCcms] = await Promise.all([
    workshopIds.length || gmIds.length
      ? database.user.findMany({
        where: {
          role: 'CCM',
          OR: [
            ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
            ...(gmIds.length ? [{ gmId: { in: gmIds } }] : []),
          ],
        },
        select: { id: true, ccmId: true },
      })
      : [],
    workshopIds.length || gmIds.length
      ? database.deletedUserIdentity.findMany({
        where: {
          role: 'CCM',
          OR: [
            { franchiseId },
            ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
            ...(gmIds.length ? [{ gmId: { in: gmIds } }] : []),
          ],
        },
        select: { ccmId: true },
      })
      : [],
  ]);
  const ccmIds = [...new Set([...ccms.map((c) => c.ccmId), ...deletedCcms.map((d) => d.ccmId)].filter(Boolean))];
  const cres = await database.user.findMany({
    where: {
      role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
      OR: [
        { franchiseId },
        ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
        ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
      ],
    },
    select: { id: true },
  });

  const refCounts = await computeReferenceAwarePreviewCounts(database, ccmIds);

  return {
    franchise,
    deleted: {
      gms: gms.length,
      workshops: workshops.length,
      ccms: ccms.length,
      cres: cres.length,
      vehicles: refCounts.vehiclesCount,
      customers: refCounts.deletableCustomersCount,
    },
    retained: {
      sharedPhysicalVehicles: refCounts.sharedPhysicalCount,
      sharedCustomers: refCounts.sharedCustomersCount,
    },
  };
}

export async function executeFranchiseDeletion(franchiseId, actorUserId, reason = 'Franchise permanently deleted') {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "franchises" WHERE "id" = ${franchiseId} FOR UPDATE`;
    const franchise = await tx.franchise.findUnique({
      where: { id: franchiseId },
      select: { id: true, name: true },
    });
    if (!franchise) return { missing: true };

    const gms = await tx.user.findMany({
      where: { role: 'GM', franchiseId },
      select: { id: true },
    });
    const gmIds = gms.map((g) => g.id);

    const workshops = await tx.workshop.findMany({
      where: { OR: [{ franchiseId }, ...(gmIds.length ? [{ gmUserId: { in: gmIds } }] : [])] },
      select: { id: true },
    });
    const workshopIds = workshops.map((w) => w.id);

    const [ccms, deletedCcms] = await Promise.all([
      tx.user.findMany({
        where: {
          role: 'CCM',
          OR: [
            ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
            ...(gmIds.length ? [{ gmId: { in: gmIds } }] : []),
          ],
        },
        select: { id: true, ccmId: true },
      }),
      tx.deletedUserIdentity.findMany({
        where: {
          role: 'CCM',
          OR: [
            { franchiseId },
            ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
            ...(gmIds.length ? [{ gmId: { in: gmIds } }] : []),
          ],
        },
        select: { ccmId: true },
      }),
    ]);
    const ccmIds = [...new Set([...ccms.map((c) => c.ccmId), ...deletedCcms.map((d) => d.ccmId)].filter(Boolean))];

    const cres = await tx.user.findMany({
      where: {
        role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
        OR: [
          { franchiseId },
          ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
          ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
        ],
      },
      select: { id: true },
    });
    const creIds = cres.map((c) => c.id);

    const opStats = await deleteScopedOperationalRecords(tx, {
      ccmIds,
      survivingCreIds: [],
      deleteCreHistory: true,
      creUserIdsToDelete: creIds,
    });

    if (creIds.length) {
      await tx.user.deleteMany({ where: { id: { in: creIds } } });
    }
    if (ccms.length) {
      await tx.user.deleteMany({ where: { id: { in: ccms.map((c) => c.id) } } });
    }
    if (workshopIds.length) {
      await tx.workshop.deleteMany({ where: { id: { in: workshopIds } } });
    }
    if (gmIds.length) {
      await tx.user.deleteMany({ where: { id: { in: gmIds } } });
    }

    await tx.deletedUserIdentity.deleteMany({
      where: {
        OR: [
          { franchiseId },
          ...(workshopIds.length ? [{ workshopId: { in: workshopIds } }] : []),
          ...(gmIds.length ? [{ gmId: { in: gmIds } }] : []),
          ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : []),
        ],
      },
    });

    await tx.franchise.delete({ where: { id: franchise.id } });

    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        entityType: 'Franchise',
        entityId: franchise.id,
        action: 'FRANCHISE_DELETED',
        details: JSON.stringify({
          franchiseName: franchise.name,
          deletedGms: gmIds.length,
          deletedWorkshops: workshopIds.length,
          deletedCcms: ccms.length,
          deletedCres: creIds.length,
          reason,
          ...opStats,
        }),
      },
    });

    return {
      deleted: true,
      franchiseId: franchise.id,
      deletedGms: gmIds.length,
      deletedWorkshops: workshopIds.length,
      deletedCcms: ccms.length,
      deletedCres: creIds.length,
      ...opStats,
    };
  });
  clearWorkshopPerformanceCache();
  return result;
}

export async function previewOrgReassignment(payload = {}, database = prisma) {
  const kind = String(payload.kind || '').trim().toUpperCase();
  if (kind === 'WORKSHOP_TO_GM') {
    const workshopId = String(payload.workshopId || '').trim();
    const targetGmId = String(payload.targetGmId || '').trim();
    if (!workshopId || !targetGmId) return { error: 'Workshop and target GM are required.', status: 400 };
    const [workshop, targetGm] = await Promise.all([
      database.workshop.findUnique({ where: { id: workshopId }, include: { gm: { select: { id: true, name: true, franchiseId: true } } } }),
      database.user.findUnique({ where: { id: targetGmId }, select: { id: true, name: true, role: true, status: true, franchiseId: true } }),
    ]);
    if (!workshop) return { error: 'Workshop not found.', status: 404 };
    if (!targetGm || targetGm.role !== 'GM' || targetGm.status !== 'active') {
      return { error: 'Target GM must be an active GM.', status: 400 };
    }
    const workshopFranchiseId = workshop.franchiseId || workshop.gm?.franchiseId || null;
    if (!workshopFranchiseId || !targetGm.franchiseId || workshopFranchiseId !== targetGm.franchiseId) {
      return { error: 'Cross-Franchise workshop reassignment is not permitted.', status: 403 };
    }
    const { ccms, ccmIds } = await resolveWorkshopCcmIds(database, workshop.id);
    const [cresCount, customersCount] = await Promise.all([
      database.user.count({
        where: {
          role: { in: ['CRE', 'FREE_SERVICE_CRE'] },
          OR: [{ workshopId: workshop.id }, ...(ccmIds.length ? [{ ccmId: { in: ccmIds } }] : [])],
        },
      }),
      ccmIds.length ? database.vehicle.count({ where: { ccmId: { in: ccmIds } } }) : 0,
    ]);
    return {
      kind,
      source: { id: workshop.id, name: workshop.name, currentAssignment: workshop.gm ? workshop.gm.name : 'Unassigned (GM deleted)' },
      destination: { id: targetGm.id, name: targetGm.name },
      affectedCcms: ccms.length,
      affectedCres: cresCount,
      affectedCustomers: customersCount,
      preservedAllocations: true,
    };
  }

  if (kind === 'CRE_TO_WORKSHOP') {
    const creId = String(payload.creId || '').trim();
    const targetWorkshopId = String(payload.targetWorkshopId || '').trim();
    if (!creId || !targetWorkshopId) return { error: 'CRE and target Workshop are required.', status: 400 };
    const [cre, targetWorkshop] = await Promise.all([
      database.user.findUnique({ where: { id: creId }, select: { id: true, name: true, role: true, franchiseId: true, workshopId: true, ccmId: true } }),
      database.workshop.findUnique({ where: { id: targetWorkshopId }, select: { id: true, name: true, franchiseId: true, status: true } }),
    ]);
    if (!cre || !['CRE', 'FREE_SERVICE_CRE'].includes(cre.role)) return { error: 'CRE not found.', status: 404 };
    if (!targetWorkshop || targetWorkshop.status !== 'active') return { error: 'Target Workshop must be active.', status: 400 };
    let creFranchiseId = cre.franchiseId;
    if (!creFranchiseId && cre.workshopId) {
      const srcW = await database.workshop.findUnique({ where: { id: cre.workshopId }, select: { franchiseId: true } });
      creFranchiseId = srcW?.franchiseId || null;
    }
    if (!creFranchiseId || !targetWorkshop.franchiseId || creFranchiseId !== targetWorkshop.franchiseId) {
      return { error: 'Cross-Franchise CRE reassignment is not permitted.', status: 403 };
    }
    const [allocCount, mclCount] = await Promise.all([
      database.allocation.count({ where: { creId: cre.id, status: 'assigned' } }),
      database.masterCallList.count({ where: { ownerUserId: cre.id } }),
    ]);
    return {
      kind,
      source: { id: cre.id, name: cre.name, currentAssignment: cre.workshopId || 'Franchise Unassigned Pool' },
      destination: { id: targetWorkshop.id, name: targetWorkshop.name },
      affectedCres: 1,
      affectedCustomers: Math.max(allocCount, mclCount),
      preservedAllocations: true,
    };
  }

  if (kind === 'CRE_TO_CCM') {
    const creId = String(payload.creId || '').trim();
    const targetCcmId = String(payload.targetCcmId || '').trim();
    if (!creId || !targetCcmId) return { error: 'CRE and target CCM are required.', status: 400 };
    const [cre, targetCcm] = await Promise.all([
      database.user.findUnique({ where: { id: creId }, select: { id: true, name: true, role: true, workshopId: true, franchiseId: true, ccmId: true } }),
      database.user.findFirst({ where: { role: 'CCM', ccmId: targetCcmId }, select: { id: true, name: true, ccmId: true, workshopId: true, status: true } }),
    ]);
    if (!cre || !['CRE', 'FREE_SERVICE_CRE'].includes(cre.role)) return { error: 'CRE not found.', status: 404 };
    if (!targetCcm || targetCcm.status !== 'active' || !targetCcm.workshopId) {
      return { error: 'Target CCM must be active and assigned to a Workshop.', status: 400 };
    }
    if (cre.workshopId && cre.workshopId !== targetCcm.workshopId) {
      return { error: 'CRE can only be assigned to a CCM within the same Workshop.', status: 403 };
    }
    const [allocCount, mclCount] = await Promise.all([
      database.allocation.count({ where: { creId: cre.id, status: 'assigned' } }),
      database.masterCallList.count({ where: { ownerUserId: cre.id } }),
    ]);
    return {
      kind,
      source: { id: cre.id, name: cre.name, currentAssignment: cre.ccmId || 'Unassigned CRE' },
      destination: { id: targetCcm.ccmId, name: targetCcm.name, workshopId: targetCcm.workshopId },
      affectedCres: 1,
      affectedCustomers: Math.max(allocCount, mclCount),
      preservedAllocations: true,
    };
  }

  return { error: 'Unsupported reassignment kind.', status: 400 };
}

export async function executeOrgReassignment(payload = {}, actorUserId) {
  const reason = String(payload.reason || '').trim() || `Organizational reassignment (${String(payload.kind || '').trim().toUpperCase()})`;

  const result = await prisma.$transaction(async (tx) => {
    const kind = String(payload.kind || '').trim().toUpperCase();
    if (kind === 'WORKSHOP_TO_GM' && payload.workshopId) {
      await tx.$queryRaw`SELECT "id" FROM "workshops" WHERE "id" = ${String(payload.workshopId).trim()} FOR UPDATE`;
    } else if ((kind === 'CRE_TO_WORKSHOP' || kind === 'CRE_TO_CCM') && payload.creId) {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${String(payload.creId).trim()} FOR UPDATE`;
    }
    const preview = await previewOrgReassignment(payload, tx);
    if (preview.error) return preview;

    if (kind === 'WORKSHOP_TO_GM') {
      const { workshopId, targetGmId } = payload;
      await tx.user.updateMany({
        where: { role: 'CCM', workshopId },
        data: { gmId: targetGmId },
      });
      await tx.deletedUserIdentity.updateMany({
        where: { role: 'CCM', workshopId },
        data: { gmId: targetGmId },
      });
      const updated = await tx.workshop.update({
        where: { id: workshopId },
        data: { gmUserId: targetGmId },
      });
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          entityType: 'Workshop',
          entityId: workshopId,
          action: 'WORKSHOP_REASSIGNED_TO_GM',
          details: JSON.stringify({ targetGmId, reason, affectedCcms: preview.affectedCcms, affectedCres: preview.affectedCres }),
        },
      });
      return { reassigned: true, kind, workshop: updated, preview };
    }

    if (kind === 'CRE_TO_WORKSHOP') {
      const { creId, targetWorkshopId } = payload;
      const updated = await tx.user.update({
        where: { id: creId },
        data: { workshopId: targetWorkshopId, franchiseId: null, ccmId: null },
      });
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          entityType: 'User',
          entityId: creId,
          action: 'CRE_ASSIGNED_TO_WORKSHOP',
          details: JSON.stringify({ targetWorkshopId, reason }),
        },
      });
      return { reassigned: true, kind, user: sanitizeOrgUser(updated, preview.affectedCustomers), preview };
    }

    if (kind === 'CRE_TO_CCM') {
      const { creId, targetCcmId } = payload;
      const existingCre = await tx.user.findUnique({ where: { id: creId }, select: { ccmId: true } });
      const targetCcm = await tx.user.findFirst({ where: { role: 'CCM', ccmId: targetCcmId }, select: { workshopId: true } });
      if (existingCre?.ccmId === targetCcmId) {
        return { reassigned: true, kind, idempotent: true, preview };
      }
      const updated = await tx.user.update({
        where: { id: creId },
        data: { ccmId: targetCcmId, workshopId: targetCcm.workshopId, franchiseId: null },
      });
      await recordCreAssignmentEvent(tx, {
        ccmId: targetCcmId,
        previousCreId: creId,
        newCreId: creId,
        actorUserId,
        reason,
        eventType: 'CRE_CCM_ASSIGNED',
      });
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          entityType: 'User',
          entityId: creId,
          action: 'CRE_ASSIGNED_TO_CCM',
          details: JSON.stringify({
            previousCcmId: existingCre?.ccmId || null,
            targetCcmId,
            preservedCustomers: preview.affectedCustomers,
            reason,
          }),
        },
      });
      return { reassigned: true, kind, user: sanitizeOrgUser(updated, preview.affectedCustomers), preview };
    }

    return { error: 'Unsupported reassignment kind.', status: 400 };
  });
  clearWorkshopPerformanceCache();
  return result;
}
