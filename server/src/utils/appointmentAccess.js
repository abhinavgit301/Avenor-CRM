import { creCustomerWhere, creVehicleWhere } from './creAccess.js';
import { ccmIdFilter, getAttachedGmCcmIds, getCcmPartitionIds } from './gmScope.js';

function normalizeRole(role) {
  const value = String(role || '').toUpperCase();
  if (value === 'ADMIN') return 'Admin';
  if (value === 'GM') return 'GM';
  if (value === 'CCM') return 'CCM';
  if (value === 'CRE') return 'CRE';
  if (value === 'FREE_SERVICE_CRE' || value === 'FREE-SERVICE CRE') return 'FREE_SERVICE_CRE';
  return value;
}

export function appointmentVisibilityWhere(user) {
  const role = normalizeRole(user?.role);
  if (role === 'Admin') return {};
  if (role === 'GM') {
    const ccmIds = getAttachedGmCcmIds(user);
    if (!ccmIds?.length) return { id: 'no-access' };
    return {
      ccmId: { in: ccmIds },
      OR: [
        { vehicleId: null, OR: [{ customerId: null }, { customer: { is: { ccmId: { in: ccmIds } } } }] },
        { vehicle: { is: { ccmId: { in: ccmIds } } } },
      ],
    };
  }
  if (role === 'CCM') {
    const ccmFilter = ccmIdFilter(getCcmPartitionIds(user));
    return {
      ccmId: ccmFilter,
      OR: [
        { vehicleId: null, OR: [{ customerId: null }, { customer: { is: { ccmId: ccmFilter } } }] },
        { vehicle: { is: { ccmId: ccmFilter } } },
      ],
    };
  }
  if (role === 'FREE_SERVICE_CRE') {
    const ccmId = user?.ccmId || 'no-access';
    return {
      ccmId,
      createdById: user?.id || 'no-access',
      customerId: null,
      OR: [{ vehicleId: null }, { vehicle: { is: { ccmId } } }],
    };
  }
  if (role !== 'CRE') return { id: 'no-access' };
  const creCcmId = user?.ccmId ? String(user.ccmId).trim() : 'no-access';
  const independentCre = Boolean(user?.workshopId);
  return {
    ...(independentCre ? {} : { ccmId: creCcmId }),
    OR: [
      { assigneeId: user?.id || 'no-access' },
      { createdById: user?.id || 'no-access' },
    ],
    AND: [
      { customer: { is: creCustomerWhere(user) } },
      {
        OR: [
          { vehicleId: null },
          { vehicle: { is: { ...(independentCre ? {} : { ccmId: creCcmId }), ...creVehicleWhere(user) } } },
        ],
      },
    ],
  };
}

export { normalizeRole as normalizeAppointmentRole };