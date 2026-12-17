import { ccmIdFilter, getAttachedGmCcmIds, getCcmPartitionIds } from './gmScope.js';

// A CRE works the customers whose vehicles were assigned to them, either
// through the master call list or through a vehicle allocation.
export function creVehicleWhere(user) {
  const ccmId = user?.ccmId ? String(user.ccmId).trim() : 'no-access';
  const creId = user?.id || 'no-access';
  const hasWorkshop = Boolean(user?.workshopId);
  return {
    OR: [
      { allocations: { some: { creId, ...(hasWorkshop ? {} : { ccmId }), status: 'assigned' } } },
      { masterCallListEntries: { some: { ownerUserId: creId, ...(hasWorkshop ? {} : { ccmId }) } } },
    ],
  };
}

export function creCustomerWhere(user) {
  const ccmId = user?.ccmId ? String(user.ccmId).trim() : 'no-access';
  const hasWorkshop = Boolean(user?.workshopId);
  return {
    vehicles: {
      some: {
        ...(hasWorkshop ? {} : { ccmId }),
        ...creVehicleWhere(user),
      },
    },
  };
}

export function workshopVisitVisibilityWhere(user) {
  const role = String(user?.role || '').toUpperCase();
  if (role === 'ADMIN') return {};
  if (role === 'GM') {
    const ccmIds = getAttachedGmCcmIds(user);
    if (!ccmIds?.length) return { id: 'no-access' };
    return {
      physicalVehicle: {
        is: {
          vehicles: { some: { ccmId: { in: ccmIds } } },
        },
      },
    };
  }
  if (role === 'CCM') {
    const ccmFilter = ccmIdFilter(getCcmPartitionIds(user));
    return {
      physicalVehicle: {
        is: {
          vehicles: { some: { ccmId: ccmFilter } },
        },
      },
    };
  }
  const ccmId = user?.ccmId || 'no-access';
  if (role === 'CRE') {
    return {
      physicalVehicle: {
        is: {
          vehicles: { some: { ccmId, ...creVehicleWhere(user) } },
        },
      },
    };
  }
  return { id: 'no-access' };
}

export function isVehicleAssignedToCre(vehicle, user) {
  const ccmId = user?.ccmId ? String(user.ccmId).trim() : 'no-access';
  const hasWorkshop = Boolean(user?.workshopId);
  return Boolean(
    vehicle?.allocations?.some((allocation) => allocation.creId === user?.id
      && (hasWorkshop || allocation.ccmId === ccmId)
      && allocation.status === 'assigned')
    || vehicle?.masterCallListEntries?.some((entry) => entry.ownerUserId === user?.id
      && (hasWorkshop || entry.ccmId === ccmId)),
  );
}
