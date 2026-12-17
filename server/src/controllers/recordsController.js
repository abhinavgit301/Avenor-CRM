import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma.js';
import { hasDateComponents } from '../utils/dateComponents.js';
import { appointmentVisibilityWhere } from '../utils/appointmentAccess.js';
import { evaluateRepairOrderRow } from '../utils/businessRules.js';
import { creCustomerWhere, creVehicleWhere, workshopVisitVisibilityWhere } from '../utils/creAccess.js';
import { normalizeVin } from '../utils/roleAccess.js';
import {
  assertGmCcmAccess,
  ccmIdFilter,
  findGmVehicleLifecycleBlock,
  getAttachedGmCcmIds,
  getCcmPartitionIds,
  gmCcmWhere,
  resolveCcmScopeIds,
  resolveGmCcmIds,
  resolveGmWorkshopIds,
} from '../utils/gmScope.js';
import { addMonths, classifyServiceDue, dueCohortServiceDateRanges, getYearlyDueDate, parseStoredDate } from '../utils/serviceDue.js';
import {
  normalizeSaleDate,
  countRemainingFreeServiceMilestones,
  DAILY_TARGETS,
  freeServiceCustomerIdsForMonth,
  freeServiceExpirySaleDateBefore,
  freeServiceExpirySaleDateRanges,
  getNextFreeServiceDueDate,
  getServiceLifecycle,
  buildQuotaRows,
  buildQuotaNotifications,
} from '../utils/serviceCalendar.js';
import { workshopDayRange, workshopMonthOf } from '../utils/workshopTime.js';
import { getCreCallCounts } from '../utils/callMetrics.js';
import { getCreCallCountsForScope } from '../utils/creCallAggregateReaders.js';
import { excludeIneligibleFreeServiceFollowUps, findMissedWarrantyCases } from '../utils/serviceLists.js';
import { lockCcmAllocationTeam } from '../utils/customerAllocation.js';
import { recordCreAssignmentEvent, validateAssignmentReason } from '../utils/creAssignmentHistory.js';
import { addCanonicalMasterCallListEntry, buildAllocationQueueRecords, findCanonicalMasterCallListEntry, lockMasterCallListsByVin } from '../utils/masterCallList.js';
import { allowedServiceSources, canAccessServiceSource } from '../utils/creServicePermissions.js';
import { classifyMasterRepairType } from '../utils/repairTypes.js';
import { filterMasterCallListRecords, validateMasterCallListFilters } from '../utils/masterCallListFilters.js';
import { isMasterCallListSqlEnabled, runMasterCallListPagePrisma } from '../utils/masterCallListSql.js';
import { compareByDueDateThenId, compareByServiceStatusThenDueDate, decodeDueCursor, encodeDueCursor, filterServiceListRecords, paginateByCursor, paginateRecords, parsePagination } from '../utils/pagination.js';
import { buildRepairOrderKey, normalizeRepairOrderNo } from '../utils/repairOrderIdentity.js';
import { latestWorkshopVisitOrderBy } from '../utils/workshopVisitOrdering.js';
import { addOriginatingDealerCodes, getOriginatingDealerCodeMap } from '../utils/serviceHistoryDealerCodes.js';
import { lockNavigationRows } from '../utils/navigationRowLocks.js';
import { conflictSqlstate } from '../utils/transactionConflictRetry.js';
import { findOrCreatePhysicalVehicleLifecycle } from '../utils/physicalVehicle.js';
import {
  countActiveCcmFleet,
  countActiveCreFleet,
  countActiveFleetByCcmIds,
  countActivePhysicalVehiclesInList,
  countActiveWorkshopFleet,
  countWorkshopPhysicalFleet,
} from '../utils/fleetCounts.js';
import { lockPhysicalVehicles, reconcilePhysicalVehicleMilestones } from '../utils/physicalVehicleMilestones.js';
import { cacheScopeCcm, invalidateCallListCache, scopeCacheInvalidation, withCachedResponse } from '../utils/callListCache.js';
import { activeMasterRows, activePhysicalVehicleWhere } from '../utils/deactivationEligibility.js';
import { isServiceContactStatusEnabled, resolveServiceContactStatus, serviceCohortKey } from '../utils/serviceContactStatus.js';
import { invalidateSnapshotSourceWrite } from '../utils/performanceSnapshotState.js';
import { signalSnapshotRefresh } from '../utils/performanceRefreshSignal.js';
import { noteCreOwnershipChange } from '../utils/creCallAggregates.js';
import { createSnapshotLifecycleResolver, loadSnapshotCallListRecords, summarizeDashboardCallList } from '../utils/snapshotCallList.js';
import { createDashboardTrace, createTimingTrace, traceDashboardPhase } from '../utils/dashboardTrace.js';

const CALL_LIST_QUERY_CHUNK_SIZE = 100;
const MASTER_STATUS_ORDER = {
  pending: 0,
  'follow-up': 1,
  contacted: 2,
  appointment: 2,
  serviced: 3,
};

function summarizeListStatusCounts(records = []) {
  const counts = { pending: 0, followUp: 0, contacted: 0, serviced: 0 };
  for (const record of records) {
    const status = String(record?.status || 'pending').toLowerCase();
    if (status === 'serviced') counts.serviced += 1;
    else if (status === 'follow-up') counts.followUp += 1;
    else if (status === 'contacted' || status === 'appointment') counts.contacted += 1;
    else counts.pending += 1;
  }
  return counts;
}

export async function attachLastCallsToRecords(records, user, db = prisma) {
  if (!records?.length || !db?.callLog?.findMany) return records;
  const vehicleIds = [...new Set(records.map((record) => record?.vehicleId).filter(Boolean))];
  if (!vehicleIds.length) return records;
  const role = normalizeRole(user?.role);
  const visibility = role === 'CCM'
    ? { ccmId: ccmIdFilter(getCcmPartitionIds(user)) }
    : role === 'CRE'
      ? { ccmId: user?.ccmId || 'no-access' }
      : ['Admin', 'GM'].includes(role)
        ? {}
        : { id: 'no-access' };
  const calls = await db.callLog.findMany({
    where: { ...visibility, vehicleId: { in: vehicleIds } },
    distinct: ['vehicleId'],
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { vehicleId: true, createdAt: true, outcome: true },
  });
  const byVehicleId = new Map(calls.map((call) => [call.vehicleId, { createdAt: call.createdAt, outcome: call.outcome }]));
  for (const record of records) {
    const call = record.vehicleId ? byVehicleId.get(record.vehicleId) : null;
    if (call) record.lastCall = call;
  }
  return records;
}
const RELATED_ID_QUERY_CHUNK_SIZE = 500;
const NAVIGATION_ID_QUERY_CHUNK_SIZE = 5000;
const CALL_LIST_SELECTION_CHUNK_SIZE = 500;
const DUE_TRACE = Symbol('dueTrace');
const DUE_AS_OF = Symbol('dueAsOf');
const DUE_BYPASS_CACHE = Symbol('dueBypassCache');
const DUE_NAVIGATION = Symbol('dueNavigation');
const DUE_CONSISTENT_READ_TIMEOUT_MS = 60 * 1000;
const DUE_CONSISTENT_READ_MAX_WAIT_MS = 2 * 1000;

export function isDueConsistentReadsEnabled(env = process.env) {
  return ['true', '1'].includes(String(env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED || '').trim().toLowerCase());
}

function isDueReadTimeout(error) {
  const message = String(error?.message || '');
  const code = String(error?.code || '');
  return code === 'P2024'
    || /statement timeout|idle in transaction timeout|transaction timeout|timed? out|pool timeout/i.test(message);
}
// Keeps each nested Prisma relation load far below PostgreSQL's 32,767 bind-parameter limit.
const CUSTOMER_QUERY_BATCH_SIZE = Math.min(
  Math.max(Number.parseInt(process.env.CUSTOMER_QUERY_BATCH_SIZE, 10) || 500, 1),
  2000,
);

function normalizeRole(role) {
  return String(role || '').toUpperCase();
}

function splitIntoChunks(values, chunkSize) {
  const chunks = [];
  for (let offset = 0; offset < values.length; offset += chunkSize) {
    chunks.push(values.slice(offset, offset + chunkSize));
  }
  return chunks;
}

function callListMemorySnapshot() {
  const usage = process.memoryUsage();
  return {
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
  };
}

function updateCallListMemoryPeak(peak, sample) {
  for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], sample[key] || 0);
}

function createCallListMemoryTracker() {
  const memory = callListMemorySnapshot();
  return {
    peak: { ...memory },
    metrics: {
      rows: 0,
      canonicalRecords: 0,
      matchingRecords: 0,
      visits: 0,
      memory,
    },
  };
}

function memoryInMegabytes(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

// Opt-in (CUSTOMERS_MEMORY_LOG=true). Logs only counts and process memory, never customer data.
function createCustomerMemoryLogger(enabled = process.env.CUSTOMERS_MEMORY_LOG === 'true') {
  if (!enabled) return () => {};
  const startedAt = Date.now();
  return (phase, counts = {}) => {
    const { rss, heapUsed } = process.memoryUsage();
    console.info('[customers-memory]', JSON.stringify({
      phase,
      ...counts,
      rssMb: memoryInMegabytes(rss),
      heapUsedMb: memoryInMegabytes(heapUsed),
      elapsedMs: Date.now() - startedAt,
    }));
  };
}

function logCallListMemory(phase, metrics, peak = metrics) {
  console.info('[call-list-memory]', JSON.stringify({
    phase,
    rows: metrics.rows,
    canonicalRecords: metrics.canonicalRecords,
    matchingRecords: metrics.matchingRecords,
    visits: metrics.visits,
    memoryMb: Object.fromEntries(
      Object.entries(metrics.memory).map(([key, value]) => [key, memoryInMegabytes(value)]),
    ),
    peakMemoryMb: Object.fromEntries(
      Object.entries(peak).map(([key, value]) => [key, memoryInMegabytes(value)]),
    ),
  }));
}

function importedMobileNumber(visits = []) {
  for (const visit of visits) {
    const details = visit.importedDetails || {};
    for (const key of ['mobileNumber', 'mobile', 'mobileNo', 'phoneNumber', 'phone']) {
      const value = usableMobileNumber(details[key]);
      if (value) return value;
    }
  }
  return null;
}

function importedCustomerDetail(visits = [], keys = []) {
  const wantedKeys = new Set(keys.map((key) => key.toLowerCase().replace(/[^a-z0-9]/g, '')));
  for (const visit of visits) {
    for (const [key, value] of Object.entries(visit.importedDetails || {})) {
      if (wantedKeys.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))
        && value != null && String(value).trim()) {
        return value;
      }
    }
  }
  return null;
}

function usableMobileNumber(value) {
  const mobile = String(value ?? '').trim();
  return mobile && mobile !== '-' && mobile !== '—' ? mobile : null;
}

function linkedVehicleCcmWhere(ccmId) {
  return {
    OR: [
      { vehicleId: null },
      { vehicle: { is: { ccmId } } },
    ],
  };
}

export function getVisibilityWhere(user) {
  const role = normalizeRole(user?.role);

  if (role === 'ADMIN') {
    return {};
  }

  if (role === 'GM') {
    const ccmIds = getAttachedGmCcmIds(user);
    if (!ccmIds?.length) return { id: 'no-access' };
    return {
      ccmId: { in: ccmIds },
      OR: [
        { vehicleId: null },
        { vehicle: { is: { ccmId: { in: ccmIds } } } },
      ],
    };
  }

  const ccmId = user?.ccmId || 'no-access';

  if (role === 'CCM') {
    const ccmFilter = ccmIdFilter(getCcmPartitionIds(user));
    return { ccmId: ccmFilter, ...linkedVehicleCcmWhere(ccmFilter) };
  }

  if (role === 'CRE') {
    const hasWorkshop = Boolean(user?.workshopId);
    return {
      ...(hasWorkshop ? {} : { ccmId }),
      ownerUserId: user?.id || 'no-access',
      ...(hasWorkshop ? {} : linkedVehicleCcmWhere(ccmId)),
    };
  }

  return { id: 'no-access' };
}

export async function resolveMasterCallListVisibility(user, requestedCcmId = '', database = prisma) {
  const role = normalizeRole(user?.role);
  if (role === 'ADMIN') return { where: requestedCcmId ? { ccmId: requestedCcmId } : {} };
  if (role === 'CCM') {
    const ccmIds = getCcmPartitionIds(user);
    if (requestedCcmId && !ccmIds.includes(requestedCcmId)) {
      return { error: 'You are not permitted to view this CCM team.' };
    }
    if (requestedCcmId) return { where: { ccmId: requestedCcmId } };
    return { where: ccmIds.length ? { ccmId: ccmIdFilter(ccmIds) } : { id: 'no-access' } };
  }
  if (role !== 'GM') return { where: getVisibilityWhere(user) };

  const allowedCcmIds = await resolveGmCcmIds(user, database);
  if (requestedCcmId && !allowedCcmIds.includes(requestedCcmId)) {
    return { error: 'You are not permitted to view this CCM team.' };
  }
  if (requestedCcmId) return { where: { ccmId: requestedCcmId } };
  return { where: allowedCcmIds.length ? { ccmId: { in: allowedCcmIds } } : { id: 'no-access' } };
}

export function operationalReadScope(user) {
  const role = normalizeRole(user?.role);
  if (role === 'ADMIN') {
    return {
      customer: {},
      vehicle: {},
      call: {},
      appointment: appointmentVisibilityWhere(user),
      followUp: {},
      importBatch: {},
      vinConflict: {},
      allocation: {},
    };
  }
  if (role === 'GM') {
    const ccmIds = getAttachedGmCcmIds(user);
    const hasTeams = Boolean(ccmIds?.length);
    const ccmInScope = hasTeams ? { ccmId: { in: ccmIds } } : { id: 'no-access' };
    const linkedScope = hasTeams
      ? {
        ccmId: { in: ccmIds },
        OR: [
          { vehicleId: null, customer: { is: { ccmId: { in: ccmIds } } } },
          { vehicle: { is: { ccmId: { in: ccmIds } } } },
        ],
      }
      : { id: 'no-access' };
    return {
      customer: hasTeams
        ? { OR: [{ ccmId: { in: ccmIds } }, { vehicles: { some: { ccmId: { in: ccmIds } } } }] }
        : { id: 'no-access' },
      vehicle: ccmInScope,
      call: linkedScope,
      appointment: appointmentVisibilityWhere(user),
      followUp: linkedScope,
      importBatch: ccmInScope,
      vinConflict: hasTeams ? { targetCcmId: { in: ccmIds } } : { id: 'no-access' },
      allocation: ccmInScope,
    };
  }
  if (role === 'CCM') {
    const ccmFilter = ccmIdFilter(getCcmPartitionIds(user));
    const customer = {
      OR: [{ ccmId: ccmFilter }, { vehicles: { some: { ccmId: ccmFilter } } }],
    };
    return {
      customer,
      vehicle: { ccmId: ccmFilter },
      call: {
        ccmId: ccmFilter,
        OR: [
          { vehicleId: null, customer: { is: { ccmId: ccmFilter } } },
          { vehicle: { is: { ccmId: ccmFilter } } },
        ],
      },
      appointment: appointmentVisibilityWhere(user),
      followUp: {
        ccmId: ccmFilter,
        OR: [
          { vehicleId: null, customer: { is: { ccmId: ccmFilter } } },
          { vehicle: { is: { ccmId: ccmFilter } } },
        ],
      },
      importBatch: { ccmId: ccmFilter },
      vinConflict: { targetCcmId: ccmFilter },
      allocation: { ccmId: ccmFilter },
    };
  }
  if (role === 'CRE') {
    const ccmId = user?.ccmId || 'no-access';
    const hasWorkshop = Boolean(user?.workshopId);
    const customer = creCustomerWhere(user);
    const linkedVehicle = {
      OR: [
        { vehicleId: null },
        { vehicle: { is: { ...(hasWorkshop ? {} : { ccmId }), ...creVehicleWhere(user) } } },
      ],
    };
    return {
      customer,
      vehicle: { ...(hasWorkshop ? {} : { ccmId }), ...creVehicleWhere(user) },
      call: {
        ...(hasWorkshop ? {} : { ccmId }),
        createdById: user?.id || 'no-access',
        callSource: { in: allowedServiceSources(user) },
        customer: { is: customer },
        AND: [linkedVehicle],
      },
      appointment: appointmentVisibilityWhere(user),
      followUp: {
        ...(hasWorkshop ? {} : { ccmId }),
        source: { in: allowedServiceSources(user) },
        customer: { is: customer },
        AND: [linkedVehicle],
      },
      importBatch: { importedByUserId: user?.id || 'no-access' },
      vinConflict: { targetCcmId: ccmId },
      allocation: { ...(hasWorkshop ? {} : { ccmId }), creId: user?.id || 'no-access' },
    };
  }
  const denied = { id: 'no-access' };
  return {
    customer: denied,
    vehicle: denied,
    call: denied,
    appointment: denied,
    followUp: denied,
    importBatch: denied,
    vinConflict: denied,
    allocation: denied,
  };
}

const cachedCreDashboardSummary = withCachedResponse('dashboard-cre', loadDashboardSummary, { kind: 'workflow' });

export function isDashboardSlimCallListEnabled(env = process.env) {
  return ['true', '1'].includes(String(env.DASHBOARD_SLIM_CALL_LIST_ENABLED || '').trim().toLowerCase());
}

export function isDashboardStreamedCallListEnabled(env = process.env) {
  return isDashboardSlimCallListEnabled(env)
    && ['true', '1'].includes(String(env.DASHBOARD_STREAMED_CALL_LIST_ENABLED || '').trim().toLowerCase());
}

// Only the CRE dashboard is cached: it loads the CRE's whole due cohort. The `workflow` kind is
// cleared by every write that can change calls, follow-ups, appointments, allocations or visits.
export function getDashboardSummary(req, res) {
  if (normalizeRole(req.user?.role) !== 'CRE') return loadDashboardSummary(req, res);
  return cachedCreDashboardSummary(req, res);
}

async function loadDashboardSummary(req, res) {
  const user = req.user;
  const role = normalizeRole(user?.role);
  const trace = createDashboardTrace();
  const now = new Date();
  const dayRange = workshopDayRange(now);
  const monthInfo = workshopMonthOf(now);
  const scope = operationalReadScope(user);
  if (role === 'FREE_SERVICE_CRE') {
    const teamCallScope = {
      ccmId: user.ccmId || 'no-access',
      OR: [
        { vehicleId: null, customer: { is: { ccmId: user.ccmId || 'no-access' } } },
        { vehicle: { is: { ccmId: user.ccmId || 'no-access' } } },
      ],
    };
    const counts = await getCreCallCountsForScope({
      creIds: [user.id],
      start: dayRange.start,
      end: dayRange.end,
      callSources: ['FREE_SERVICE'],
      ccmId: user.ccmId || 'no-access',
      kind: 'TEAM',
      scopeWhere: teamCallScope,
    });
    const activity = counts.get(user.id) || { callsMade: 0, callsPickedUp: 0 };
    const appointments = await prisma.appointment.findMany({
      where: {
        ...appointmentVisibilityWhere(user),
        scheduledAt: { gte: dayRange.start, lt: dayRange.end },
      },
      orderBy: { scheduledAt: 'asc' },
      select: { id: true, customerName: true, vehicleName: true, scheduledAt: true, status: true },
    });
    return res.json({
      role,
      freeServiceCre: {
        dailyTargets: {
          callsMade: { actual: activity.callsMade, target: DAILY_TARGETS.callsMade },
          callsPickedUp: { actual: activity.callsPickedUp, target: DAILY_TARGETS.callsPickedUp },
        },
        todayAppointments: appointments.map((appointment) => ({
          id: appointment.id,
          customer: appointment.customerName,
          vehicle: appointment.vehicleName,
          scheduledAt: appointment.scheduledAt,
          status: appointment.status,
        })),
      },
    });
  }

  const pendingFollowUpWhere = await traceDashboardPhase(trace, 'follow_up_eligibility', () => excludeIneligibleFreeServiceFollowUps({
    ...scope.followUp,
    status: 'pending',
  }, user));
  const gmCcmIds = role === 'GM' ? (getAttachedGmCcmIds(user) ?? await resolveGmCcmIds(user, prisma)) : null;
  const ccmScopeIds = role === 'CCM'
    ? (getAttachedGmCcmIds(user) ?? await resolveCcmScopeIds(user, prisma))
    : null;
  const fleetCountPromise = role === 'CRE'
    ? countActiveCreFleet(prisma, user.id, user.ccmId)
    : role === 'CCM'
      ? (ccmScopeIds.length
        ? countActiveFleetByCcmIds(prisma, ccmScopeIds).then((map) => [...map.values()].reduce((sum, count) => sum + count, 0))
        : Promise.resolve(0))
      : role === 'GM'
        ? (gmCcmIds.length
          ? countActiveFleetByCcmIds(prisma, gmCcmIds).then((map) => [...map.values()].reduce((sum, count) => sum + count, 0))
          : Promise.resolve(0))
        : countActiveWorkshopFleet(prisma);
  const physicalFleetCountPromise = role === 'ADMIN'
    ? countWorkshopPhysicalFleet(prisma)
    : role === 'GM'
      ? (gmCcmIds.length
        ? prisma.vehicle.groupBy({
          by: ['physicalVehicleId'],
          where: { status: 'ACTIVE', ccmId: { in: gmCcmIds } },
        }).then((rows) => rows.length)
        : Promise.resolve(0))
      : Promise.resolve(null);

  const [
    totalCustomers,
    activeVehicles,
    physicalFleetCount,
    todaysCalls,
    appointmentCount,
    pendingFollowUps,
    totalCalls,
    appointmentCalls,
    importTotals,
    pendingVinConflicts,
    assignedAllocations,
  ] = await traceDashboardPhase(trace, 'general_counts', () => Promise.all([
    prisma.customer.count({ where: scope.customer }),
    fleetCountPromise,
    physicalFleetCountPromise,
    prisma.callLog.count({
      where: {
        ...scope.call,
        createdAt: {
          gte: dayRange.start,
          lt: dayRange.end,
        },
      },
    }),
    prisma.appointment.count({
      where: {
        ...scope.appointment,
        scheduledAt: {
          gte: dayRange.start,
          lt: dayRange.end,
        },
      },
    }),
    prisma.followUp.count({ where: pendingFollowUpWhere }),
    prisma.callLog.count({ where: scope.call }),
    prisma.callLog.count({ where: { ...scope.call, outcome: 'APPOINTMENT_SET' } }),
    prisma.importBatch.aggregate({ where: scope.importBatch, _sum: { totalRows: true, flaggedRows: true } }),
    prisma.vINConflictReview.count({ where: { ...scope.vinConflict, status: 'pending' } }),
    prisma.allocation.count({ where: { ...scope.allocation, status: 'assigned' } }),
  ]));

  const summary = {
    role,
    totalCustomers,
    activeVehicles,
    ...(physicalFleetCount !== null ? { physicalFleetCount } : {}),
    todaysCalls,
    appointmentCount,
    conversionRate: totalCalls === 0 ? 0 : Number(((appointmentCalls / totalCalls) * 100).toFixed(1)),
    pendingFollowUps,
    importedRows: importTotals._sum.totalRows || 0,
    flaggedImportRows: importTotals._sum.flaggedRows || 0,
    pendingVinConflicts,
    assignedAllocations,
  };

  if (role === 'CRE') {
    const dueWhere = creDueWhere(user.id, user.ccmId);
    const slimCallList = isDashboardSlimCallListEnabled();
    const streamedCallList = isDashboardStreamedCallListEnabled();
    const includeFreeService = canAccessServiceSource(user, 'FREE_SERVICE');
    const resolveLifecycle = slimCallList ? createSnapshotLifecycleResolver() : undefined;
    const [callListResult, creCounts, followUps, todayAppointments, missedWarranty] = await traceDashboardPhase(trace, 'cre_queries', () => Promise.all([
      traceDashboardPhase(trace, 'call_list', () => streamedCallList
        ? summarizeDashboardCallList(dueWhere, now, user, { ...monthInfo, includeFreeService })
        : slimCallList
          ? loadSnapshotCallListRecords(dueWhere, now, user, { resolveLifecycle })
          : loadCallListRecords(dueWhere, now, user, { includeUpcomingAppointments: false })),
      traceDashboardPhase(trace, 'call_counts', () => getCreCallCountsForScope({
        creIds: [user.id],
        start: dayRange.start,
        end: dayRange.end,
        callSources: allowedServiceSources(user).filter((source) => source !== 'WARRANTY'),
        ccmId: user.ccmId || 'no-access',
        kind: 'OWNED',
        scopeWhere: {
          ccmId: user.ccmId || 'no-access',
          customer: { is: creCustomerWhere(user) },
          AND: [{
            OR: [
              { vehicleId: null },
              { vehicle: { is: { ccmId: user.ccmId || 'no-access', ...creVehicleWhere(user) } } },
            ],
          }],
        },
      })),
      traceDashboardPhase(trace, 'follow_ups', () => prisma.followUp.findMany({
        where: pendingFollowUpWhere,
        include: {
          customer: { select: { id: true, fullName: true, mobileNumber: true } },
          vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
        },
        orderBy: { followUpAt: 'asc' },
        take: 8,
      })),
      traceDashboardPhase(trace, 'appointments', () => prisma.appointment.findMany({
        where: {
          scheduledAt: { gte: dayRange.start, lt: dayRange.end },
          ...appointmentVisibilityWhere(user),
        },
        include: {
          customer: { select: { id: true, fullName: true, mobileNumber: true } },
          vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
        },
        orderBy: { scheduledAt: 'asc' },
      })),
      canAccessServiceSource(user, 'WARRANTY')
        ? traceDashboardPhase(trace, 'missed_warranty', () => findMissedWarrantyCases({
          scope: dueWhere,
          vehicleScope: scope.vehicle,
          callScope: scope.call,
          year: monthInfo.year,
          month: monthInfo.month,
          now,
        }))
        : Promise.resolve([]),
    ]));

    let callListMetrics = callListResult;
    if (!streamedCallList) {
      const cohorts = classifyDueCohorts(callListResult, now, resolveLifecycle);
      const freeServiceIds = includeFreeService
        ? freeServiceCustomerIdsForMonth(callListResult, monthInfo.year, monthInfo.month, now, resolveLifecycle)
        : new Set();
      const workloadCustomerIds = new Set([
        ...cohorts.oneYear.map((record) => record.customerId),
        ...cohorts.sixMonth.map((record) => record.customerId),
        ...freeServiceIds,
      ].filter(Boolean));
      callListMetrics = {
        oneYear: cohorts.oneYear.length,
        sixMonth: cohorts.sixMonth.length,
        freeService: includeFreeService ? freeServiceIds.size : null,
        assignedWorkload: workloadCustomerIds.size,
        dueServicesCount: countOverdueRecords(callListResult, now),
      };
    }

    const dayCallCounts = creCounts.get(user.id) || { callsMade: 0, callsPickedUp: 0 };
    const overdueFollowUpsCount = followUps.filter((f) => new Date(f.followUpAt) < now).length;

    summary.cre = {
      dailyTargets: {
        callsMade: {
          actual: dayCallCounts.callsMade,
          target: DAILY_TARGETS.callsMade,
          met: dayCallCounts.callsMade >= DAILY_TARGETS.callsMade,
          shortfall: Math.max(0, DAILY_TARGETS.callsMade - dayCallCounts.callsMade),
        },
        callsPickedUp: {
          actual: dayCallCounts.callsPickedUp,
          target: DAILY_TARGETS.callsPickedUp,
          met: dayCallCounts.callsPickedUp >= DAILY_TARGETS.callsPickedUp,
          shortfall: Math.max(0, DAILY_TARGETS.callsPickedUp - dayCallCounts.callsPickedUp),
        },
      },
      assignedWorkload: callListMetrics.assignedWorkload,
      categoryCounts: {
        oneYear: callListMetrics.oneYear,
        sixMonth: callListMetrics.sixMonth,
        freeService: callListMetrics.freeService,
        missedWarranty: canAccessServiceSource(user, 'WARRANTY') ? missedWarranty.length : null,
      },
      pendingFollowUps: followUps.length,
      overdueFollowUpsCount,
      urgentFollowUps: followUps.map((f) => ({
        id: f.id,
        customerId: f.customerId,
        customerName: f.customer.fullName,
        mobileNumber: f.customer.mobileNumber,
        vehicleModel: f.vehicle?.model || null,
        vehicleId: f.vehicleId,
        followUpAt: f.followUpAt,
        isOverdue: new Date(f.followUpAt) < now,
        category: f.category,
        notes: f.notes,
        source: f.source,
      })),
      todayAppointments: todayAppointments.map((a) => ({
        id: a.id,
        customer: a.customer?.fullName || a.customerName,
        customerId: a.customerId,
        vehicle: a.vehicle ? [a.vehicle.model, a.vehicle.registrationNumber].filter(Boolean).join(' · ') : a.vehicleName,
        vehicleId: a.vehicleId,
        scheduledAt: a.scheduledAt,
        time: new Date(a.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        status: a.status,
      })),
      dueServicesCount: callListMetrics.dueServicesCount,
    };
  }

  if (role === 'CCM') {
    const partitionIds = ccmScopeIds?.length ? ccmScopeIds : (user.ccmId ? [user.ccmId] : []);
    const partitionFilter = ccmIdFilter(partitionIds);
    const creWorkshopFilter = user.workshopId
      ? {
        OR: [
          ...(partitionIds.length
            ? [{ ccmId: partitionFilter, OR: [{ workshopId: null }, { workshopId: user.workshopId }] }]
            : []),
          { ccmId: null, workshopId: user.workshopId },
        ],
      }
      : { ccmId: partitionFilter };
    const [cres, freeServiceCres, teamAppointments, pendingAllocationsCount, teamFollowUpsCount] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'CRE', status: 'active', ...creWorkshopFilter },
        select: { id: true, name: true, ccmId: true },
        orderBy: { name: 'asc' },
      }),
      prisma.user.findMany({
        where: { role: 'FREE_SERVICE_CRE', status: 'active', ...creWorkshopFilter },
        select: { id: true, name: true, ccmId: true },
        orderBy: { name: 'asc' },
      }),
      prisma.appointment.findMany({
        where: { ...scope.appointment, ccmId: partitionFilter, scheduledAt: { gte: dayRange.start, lt: dayRange.end } },
        include: {
          customer: { select: { id: true, fullName: true, mobileNumber: true } },
          vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
          assignee: { select: { id: true, name: true } },
        },
        orderBy: { scheduledAt: 'asc' },
      }),
      prisma.masterCallList.count({
        where: {
          ccmId: partitionFilter,
          ownerUserId: null,
          vehicle: {
            is: {
              status: 'ACTIVE',
              deactivatedAt: null,
              transferStatus: { not: 'PENDING' },
            },
          },
        },
      }),
      prisma.followUp.count({ where: pendingFollowUpWhere }),
    ]);
    const totalTeamVehicles = activeVehicles;

    const creIds = cres.map((c) => c.id);
    const prevDayRange = workshopDayRange(now, -1);
    const singlePartitionCcmId = partitionIds.length === 1 && cres.every((c) => c.ccmId === partitionIds[0])
      ? partitionIds[0]
      : null;
    const [todayCounts, prevCounts] = await Promise.all([
      getCreCallCountsForScope({
        creIds,
        start: dayRange.start,
        end: dayRange.end,
        ccmId: singlePartitionCcmId,
        kind: 'TEAM',
        scopeWhere: scope.call,
      }),
      getCreCallCountsForScope({
        creIds,
        start: prevDayRange.start,
        end: prevDayRange.end,
        ccmId: singlePartitionCcmId,
        kind: 'TEAM',
        scopeWhere: scope.call,
      }),
    ]);

    const creBoard = buildQuotaRows(cres, todayCounts);
    const prevRows = buildQuotaRows(cres, prevCounts);
    const quotaNotices = {
      date: prevDayRange.dateKey,
      totalCres: cres.length,
      ...buildQuotaNotifications(prevRows),
    };

    summary.ccm = {
      teamCresCount: cres.length,
      teamFreeServiceCresCount: freeServiceCres.length,
      creBoard,
      teamCallsToday: creBoard.reduce((sum, r) => sum + r.callsMade, 0),
      teamCallsPickedUpToday: creBoard.reduce((sum, r) => sum + r.callsPickedUp, 0),
      pendingAllocationsCount,
      totalTeamVehicles,
      teamFollowUpsCount,
      quotaNotices,
      todayAppointments: teamAppointments.map((a) => ({
        id: a.id,
        customer: a.customer?.fullName || a.customerName,
        customerId: a.customerId,
        vehicle: a.vehicle ? [a.vehicle.model, a.vehicle.registrationNumber].filter(Boolean).join(' · ') : a.vehicleName,
        vehicleId: a.vehicleId,
        scheduledAt: a.scheduledAt,
        time: new Date(a.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        assigneeName: a.assignee?.name || 'Unassigned',
        status: a.status,
      })),
    };
  }

  if (role === 'GM') {
    const gmId = user.id || 'no-access';
    const [ccms, gmWorkshops, deletedCcms] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'CCM', status: 'active', gmId, ccmId: { not: null } },
        select: { id: true, name: true, ccmId: true, workshopId: true },
        orderBy: { name: 'asc' },
      }),
      typeof prisma?.workshop?.findMany === 'function'
        ? prisma.workshop.findMany({
          where: { gmUserId: gmId },
          select: { id: true, name: true, operationalCcmId: true, status: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }).catch(() => [])
        : Promise.resolve([]),
      typeof prisma?.deletedUserIdentity?.findMany === 'function'
        ? prisma.deletedUserIdentity.findMany({
          where: { role: 'CCM', gmId, ccmId: { not: null } },
          select: { ccmId: true, workshopId: true },
        }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const gmWorkshopIds = gmWorkshops.map((w) => w.id);
    const ccmIds = [...new Set([
      ...(gmCcmIds || []),
      ...ccms.map((ccm) => ccm.ccmId).filter(Boolean),
      ...gmWorkshops.map((w) => w.operationalCcmId).filter(Boolean),
    ])];
    const [
      todayCallsTotal,
      todayPickedUpTotal,
      appointmentStatusGroups,
      activeCresAllTeams,
      activeFleetByTeam,
      apptsByTeam,
      callsByTeam,
      pickedUpByTeam,
      todayAppointments,
    ] = await Promise.all([
      prisma.callLog.count({ where: { ...scope.call, createdAt: { gte: dayRange.start, lt: dayRange.end }, callSource: { not: 'WARRANTY' } } }),
      prisma.callLog.count({
        where: {
          ...scope.call,
          createdAt: { gte: dayRange.start, lt: dayRange.end },
          callSource: { not: 'WARRANTY' },
          outcome: { in: ['CONTACTED', 'CALLBACK', 'NOT_INTERESTED', 'APPOINTMENT_SET', 'FOLLOW_UP_LATER', 'OTHER', 'ALREADY_SERVICED'] },
        },
      }),
      prisma.appointment.groupBy({
        by: ['status'],
        where: { ...scope.appointment, scheduledAt: { gte: dayRange.start, lt: dayRange.end } },
        _count: { _all: true },
      }),
      ccmIds.length || gmWorkshopIds.length
        ? prisma.user.findMany({
          where: {
            role: 'CRE',
            status: 'active',
            ...(gmWorkshopIds.length
              ? {
                OR: [
                  ...(ccmIds.length ? [{ ccmId: { in: ccmIds }, OR: [{ workshopId: null }, { workshopId: { in: gmWorkshopIds } }] }] : []),
                  { ccmId: null, workshopId: { in: gmWorkshopIds } },
                ],
              }
              : { ccmId: { in: ccmIds } }),
          },
          select: { id: true, ccmId: true, workshopId: true },
        })
        : Promise.resolve([]),
      countActiveFleetByCcmIds(prisma, ccmIds),
      ccmIds.length
        ? prisma.appointment.groupBy({
          by: ['ccmId'],
          where: { ccmId: { in: ccmIds }, scheduledAt: { gte: dayRange.start, lt: dayRange.end } },
          _count: { _all: true },
        })
        : Promise.resolve([]),
      ccmIds.length
        ? prisma.callLog.groupBy({
          by: ['ccmId'],
          where: { ccmId: { in: ccmIds }, createdAt: { gte: dayRange.start, lt: dayRange.end }, callSource: { not: 'WARRANTY' } },
          _count: { _all: true },
        })
        : Promise.resolve([]),
      ccmIds.length
        ? prisma.callLog.groupBy({
          by: ['ccmId'],
          where: {
            ccmId: { in: ccmIds },
            createdAt: { gte: dayRange.start, lt: dayRange.end },
            callSource: { not: 'WARRANTY' },
            outcome: { in: ['CONTACTED', 'CALLBACK', 'NOT_INTERESTED', 'APPOINTMENT_SET', 'FOLLOW_UP_LATER', 'OTHER', 'ALREADY_SERVICED'] },
          },
          _count: { _all: true },
        })
        : Promise.resolve([]),
      prisma.appointment.findMany({
        where: { ...scope.appointment, scheduledAt: { gte: dayRange.start, lt: dayRange.end } },
        include: {
          customer: { select: { id: true, fullName: true } },
          vehicle: { select: { model: true, registrationNumber: true } },
          assignee: { select: { name: true } },
        },
        orderBy: { scheduledAt: 'asc' },
        take: 8,
      }),
    ]);

    const creIdsByTeam = new Map(ccmIds.map((id) => [id, []]));
    for (const cre of activeCresAllTeams) {
      if (cre.ccmId) creIdsByTeam.get(cre.ccmId)?.push(cre.id);
    }
    const countsByCreId = await getCreCallCounts({
      creIds: activeCresAllTeams.map((cre) => cre.id),
      start: dayRange.start,
      end: dayRange.end,
    });
    const apptsByTeamMap = new Map(apptsByTeam.map((row) => [row.ccmId, Number(row._count?._all || 0)]));
    const callsByPartitionMap = new Map(callsByTeam.map((row) => [row.ccmId, Number(row._count?._all || 0)]));
    const pickedUpByPartitionMap = new Map(pickedUpByTeam.map((row) => [row.ccmId, Number(row._count?._all || 0)]));
    const teamBreakdowns = ccms.map((ccm) => {
      const teamCcmId = ccm.ccmId || '';
      const teamCreIds = creIdsByTeam.get(teamCcmId) || [];
      let callsMade = 0;
      let callsPickedUp = 0;
      for (const creId of teamCreIds) {
        const entry = countsByCreId.get(creId);
        if (!entry) continue;
        callsMade += entry.callsMade;
        callsPickedUp += entry.callsPickedUp;
      }
      return {
        id: ccm.id,
        ccmId: teamCcmId,
        workshopId: ccm.workshopId || null,
        name: ccm.name,
        creCount: teamCreIds.length,
        vehiclesCount: activeFleetByTeam.get(teamCcmId) || 0,
        callsMade,
        callsPickedUp,
        appointmentsToday: apptsByTeamMap.get(teamCcmId) || 0,
      };
    });

    const workshopBreakdowns = gmWorkshops.map((ws) => {
      const wsPartitions = new Set();
      if (ws.operationalCcmId) wsPartitions.add(ws.operationalCcmId);
      for (const ccm of ccms) if (ccm.workshopId === ws.id && ccm.ccmId) wsPartitions.add(ccm.ccmId);
      for (const del of deletedCcms) if (del.workshopId === ws.id && del.ccmId) wsPartitions.add(del.ccmId);
      const wsCreIds = new Set(
        activeCresAllTeams
          .filter((cre) => (cre.workshopId === ws.id) || (cre.ccmId && wsPartitions.has(cre.ccmId)))
          .map((cre) => cre.id),
      );
      let vehiclesCount = 0;
      let appointmentsToday = 0;
      let callsMade = 0;
      let callsPickedUp = 0;
      for (const pid of wsPartitions) {
        vehiclesCount += activeFleetByTeam.get(pid) || 0;
        appointmentsToday += apptsByTeamMap.get(pid) || 0;
        callsMade += callsByPartitionMap.get(pid) || 0;
        callsPickedUp += pickedUpByPartitionMap.get(pid) || 0;
      }
      return {
        id: ws.id,
        name: ws.name,
        status: ws.status,
        ccmCount: ccms.filter((c) => c.workshopId === ws.id).length,
        creCount: wsCreIds.size,
        vehiclesCount,
        callsMade,
        callsPickedUp,
        appointmentsToday,
      };
    });

    summary.gm = {
      todayCallsTotal,
      todayPickedUpTotal,
      physicalFleetCount,
      appointmentStatusCounts: Object.fromEntries(appointmentStatusGroups.map((g) => [g.status, g._count._all])),
      teamBreakdowns,
      workshopBreakdowns,
      todayAppointments: todayAppointments.map((a) => ({
        id: a.id,
        customer: a.customer?.fullName || a.customerName,
        vehicle: a.vehicle ? [a.vehicle.model, a.vehicle.registrationNumber].filter(Boolean).join(' · ') : a.vehicleName,
        time: new Date(a.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        assigneeName: a.assignee?.name || 'Unassigned',
        status: a.status,
      })),
    };
  }

  if (role === 'ADMIN') {
    const [allUsers, recentBatches, franchises, workshops, deletedCcms] = await Promise.all([
      prisma.user.findMany({ select: { id: true, name: true, role: true, status: true, ccmId: true, workshopId: true, franchiseId: true } }),
      prisma.importBatch.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, fileName: true, ccmId: true, totalRows: true, createdRows: true, appendedRows: true, skippedRows: true, rejectedRows: true, flaggedRows: true, status: true, createdAt: true },
      }),
      typeof prisma?.franchise?.findMany === 'function'
        ? prisma.franchise.findMany({ select: { id: true, name: true, status: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }).catch(() => [])
        : Promise.resolve([]),
      typeof prisma?.workshop?.findMany === 'function'
        ? prisma.workshop.findMany({ select: { id: true, name: true, franchiseId: true, gmUserId: true, operationalCcmId: true, status: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }).catch(() => [])
        : Promise.resolve([]),
      typeof prisma?.deletedUserIdentity?.findMany === 'function'
        ? prisma.deletedUserIdentity.findMany({ where: { role: 'CCM', ccmId: { not: null } }, select: { ccmId: true, workshopId: true } }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const activeUsers = allUsers.filter((u) => String(u.status || '').toLowerCase() === 'active');
    const byRole = {
      admin: allUsers.filter((u) => String(u.role || '').toUpperCase() === 'ADMIN').length,
      gm: allUsers.filter((u) => String(u.role || '').toUpperCase() === 'GM').length,
      ccm: allUsers.filter((u) => String(u.role || '').toUpperCase() === 'CCM').length,
      cre: allUsers.filter((u) => String(u.role || '').toUpperCase() === 'CRE').length,
      freeServiceCre: allUsers.filter((u) => String(u.role || '').toUpperCase() === 'FREE_SERVICE_CRE').length,
    };
    const activeByRole = {
      admin: activeUsers.filter((u) => String(u.role || '').toUpperCase() === 'ADMIN').length,
      gm: activeUsers.filter((u) => String(u.role || '').toUpperCase() === 'GM').length,
      ccm: activeUsers.filter((u) => String(u.role || '').toUpperCase() === 'CCM').length,
      cre: activeUsers.filter((u) => String(u.role || '').toUpperCase() === 'CRE').length,
      freeServiceCre: activeUsers.filter((u) => String(u.role || '').toUpperCase() === 'FREE_SERVICE_CRE').length,
    };

    const userStats = {
      total: allUsers.length,
      active: activeUsers.length,
      inactive: allUsers.length - activeUsers.length,
      byRole,
      activeByRole,
      ...byRole,
    };

    const allPartitionIds = [...new Set([
      ...workshops.map((w) => w.operationalCcmId).filter(Boolean),
      ...allUsers.filter((u) => u.role === 'CCM' && u.ccmId).map((u) => u.ccmId),
      ...deletedCcms.map((d) => d.ccmId).filter(Boolean),
    ])];
    const [fleetByPartition, callsByPartition] = allPartitionIds.length
      ? await Promise.all([
        countActiveFleetByCcmIds(prisma, allPartitionIds),
        prisma.callLog.groupBy({
          by: ['ccmId'],
          where: { ccmId: { in: allPartitionIds }, createdAt: { gte: dayRange.start, lt: dayRange.end }, callSource: { not: 'WARRANTY' } },
          _count: { _all: true },
        }),
      ])
      : [new Map(), []];
    const callsMap = new Map(callsByPartition.map((r) => [r.ccmId, Number(r._count?._all || 0)]));
    const userById = new Map(allUsers.map((u) => [u.id, u]));

    const workshopSummaries = workshops.map((ws) => {
      const wsPartitions = new Set();
      if (ws.operationalCcmId) wsPartitions.add(ws.operationalCcmId);
      for (const u of allUsers) if (u.role === 'CCM' && u.workshopId === ws.id && u.ccmId) wsPartitions.add(u.ccmId);
      for (const d of deletedCcms) if (d.workshopId === ws.id && d.ccmId) wsPartitions.add(d.ccmId);
      let vehiclesCount = 0;
      let callsToday = 0;
      for (const pid of wsPartitions) {
        vehiclesCount += fleetByPartition.get(pid) || 0;
        callsToday += callsMap.get(pid) || 0;
      }
      return {
        id: ws.id,
        name: ws.name,
        franchiseId: ws.franchiseId || null,
        gmUserId: ws.gmUserId || null,
        gmName: ws.gmUserId ? (userById.get(ws.gmUserId)?.name || 'Assigned GM') : 'Unassigned',
        status: ws.status,
        ccmCount: allUsers.filter((u) => u.role === 'CCM' && u.workshopId === ws.id && u.status === 'active').length,
        creCount: allUsers.filter((u) => u.role === 'CRE' && u.workshopId === ws.id && u.status === 'active').length,
        vehiclesCount,
        callsToday,
      };
    });

    const franchiseSummaries = franchises.map((f) => {
      const fWorkshops = workshopSummaries.filter((w) => w.franchiseId === f.id);
      return {
        id: f.id,
        name: f.name,
        status: f.status,
        gmCount: allUsers.filter((u) => u.role === 'GM' && u.franchiseId === f.id && u.status === 'active').length,
        workshopCount: fWorkshops.length,
        vehiclesCount: fWorkshops.reduce((sum, w) => sum + w.vehiclesCount, 0),
        callsToday: fWorkshops.reduce((sum, w) => sum + w.callsToday, 0),
      };
    });

    summary.admin = {
      userStats,
      recentBatches,
      franchiseSummaries,
      workshopSummaries,
    };
  }

  return res.json(summary);
}

function getAgeInMonths(saleDate, now) {
  if (!saleDate || saleDate > now) return null;
  let months = (now.getFullYear() - saleDate.getFullYear()) * 12 + now.getMonth() - saleDate.getMonth();
  if (now.getDate() < saleDate.getDate()) months -= 1;
  return Math.max(0, months);
}

function upcomingAppointmentSelection(now, user) {
  const where = {
    scheduledAt: { gte: now },
    status: { in: ['PENDING', 'CONFIRMED', 'RESCHEDULED'] },
    ...appointmentVisibilityWhere(user || {}),
  };
  const select = { id: true, scheduledAt: true, status: true };
  return {
    appointments: { where, orderBy: { scheduledAt: 'asc' }, take: 1, select },
    customer: {
      select: {
        appointments: { where: { ...where, vehicleId: null }, orderBy: { scheduledAt: 'asc' }, take: 1, select },
      },
    },
  };
}

function earliestUpcomingAppointment(vehicle) {
  return [
    ...(vehicle?.appointments || []),
    ...(vehicle?.customer?.appointments || []),
  ].sort((left, right) => left.scheduledAt - right.scheduledAt)[0] || null;
}

export async function loadCallListRecords(
  where,
  now = new Date(),
  user = null,
  {
    trackMemory = false,
    memoryTracker: providedMemoryTracker = null,
    page: pageOptions = null,
    filters = null,
    allocationQueueRecords = [],
    snapshotTrace = null,
    selectionOnly = false,
    includeUpcomingAppointments = true,
    includeProfileCallStatus = false,
    eligibilityAsOf = null,
    db = prisma,
    maxSourceRows = null,
    maxVisitsPerVehicle = null,
    maxVisitsPerLoad = null,
    lifecycleByRecord = null,
  } = {},
) {
  for (const [name, value] of Object.entries({ maxSourceRows, maxVisitsPerVehicle, maxVisitsPerLoad })) {
    if (value !== null && (!Number.isSafeInteger(value) || value < 1 || value >= Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${name} must be a positive safe integer below Number.MAX_SAFE_INTEGER.`);
    }
  }
  const role = normalizeRole(user?.role);
  const ccmId = user?.ccmId || 'no-access';
  const allocationWhere = role === 'ADMIN' || role === 'GM'
    ? { status: 'assigned' }
    : role === 'CCM'
      ? { status: 'assigned', ccmId }
      : role === 'CRE'
        ? { status: 'assigned', ccmId, creId: user?.id || 'no-access' }
        : { id: 'no-access' };
  const monthlyEntryWhere = role === 'ADMIN' || role === 'GM'
    ? {}
    : role === 'CCM' || role === 'CRE'
      ? { dataset: { is: { ccmId } } }
      : { id: 'no-access' };
  const visitWhere = workshopVisitVisibilityWhere(user);
  const serviceStatusEnabled = isServiceContactStatusEnabled();
  const select = {
    id: true,
    createdAt: true,
    ccmId: true,
    ownerUserId: true,
    customerName: true,
    mobileNumber: true,
    vin: true,
    status: true,
    registrationNumber: true,
    vehicle: {
      select: {
        id: true,
        status: true,
        customerId: true,
        model: true,
        saleDate: true,
        serviceContactStatus: true,
        serviceStatusCohort: true,
        ...(includeProfileCallStatus ? { profileServiceContactStatus: true, profileServiceStatusCohort: true } : {}),
        registrationNumber: true,
        deactivatedAt: true,
        transferStatus: true,
        physicalVehicleId: true,
        physicalVehicle: {
          select: {
            workshopVisits: {
              where: visitWhere,
              orderBy: latestWorkshopVisitOrderBy,
              ...(maxVisitsPerVehicle !== null ? { take: maxVisitsPerVehicle + 1 } : {}),
              select: {
                id: true,
                repairOrderNo: true,
                ccmId: true,
                visitDate: true,
                closingDate: true,
                gpDate: true,
                totalLaborCost: true,
                totalPartsCost: true,
                totalAmount: true,
                importedDetails: true,
              },
            },
          },
        },
        allocations: {
          where: allocationWhere,
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { serviceType: true },
        },
        monthlyDataEntries: {
          where: {
            ...monthlyEntryWhere,
            OR: [
              { serviceType: { not: null } },
              { nextServiceDueDate: { not: null } },
            ],
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { serviceType: true, nextServiceDueDate: true },
        },
        ...(!selectionOnly && includeUpcomingAppointments ? upcomingAppointmentSelection(now, user) : {}),
      },
    },
  };
  const canonicalRecords = new Map();
  const canonicalMatches = pageOptions ? new Map() : null;
  const allocationQueueVinKeys = new Set(
    allocationQueueRecords.map((record) => `${record.ccmId}\u0000${record.vin}`),
  );
  const ownerIds = new Set();
  const ownerNames = new Map();
  const dealerCodeByCcmId = new Map();
  const memoryTracker = providedMemoryTracker || (trackMemory ? createCallListMemoryTracker() : null);
  if (memoryTracker) logCallListMemory('start', memoryTracker.metrics, memoryTracker.peak);
  let processedRows = 0;
  let processedVisits = 0;
  let loggedFirstChunk = false;
  let cursor = null;
  let snapshotPages = 0;
  let snapshotRows = 0;
  let sourceRows = 0;
  let sourceVisits = 0;
  const queryChunkSize = selectionOnly ? CALL_LIST_SELECTION_CHUNK_SIZE : CALL_LIST_QUERY_CHUNK_SIZE;
  while (true) {
    const pageWhere = cursor
      ? {
        AND: [
          where,
          {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          },
        ],
      }
      : where;
    const take = maxSourceRows === null ? queryChunkSize : Math.min(queryChunkSize, maxSourceRows - sourceRows + 1);
    const rawPage = await db.masterCallList.findMany({
      where: pageWhere,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      select,
    });
    sourceRows += rawPage.length;
    if (maxSourceRows !== null && sourceRows > maxSourceRows) {
      throw new Error('Call list exceeds maxSourceRows.');
    }
    if (snapshotTrace) {
      snapshotPages += 1;
      snapshotRows += rawPage.length;
      if (snapshotPages === 1 || snapshotPages % 10 === 0 || rawPage.length < take) {
        snapshotTrace.emit('call_list_progress', { pages: snapshotPages, rows: snapshotRows });
      }
    }
    if (!rawPage.length) break;
    if (memoryTracker) {
      const sample = callListMemorySnapshot();
      updateCallListMemoryPeak(memoryTracker.peak, sample);
      memoryTracker.metrics.memory = sample;
    }
    const lastRow = rawPage.at(-1);
    const hasMoreRows = rawPage.length === take;
    if (hasMoreRows) cursor = { createdAt: lastRow.createdAt, id: lastRow.id };
    const page = await activeMasterRows(rawPage, db, eligibilityAsOf);

    const visitCcmIds = new Set();
    for (const row of page) {
      if (!pageOptions && row.ownerUserId) {
        ownerIds.add(row.ownerUserId);
      }
      const visits = row.vehicle?.physicalVehicle?.workshopVisits || [];
      if (maxVisitsPerVehicle !== null && visits.length > maxVisitsPerVehicle) {
        throw new Error('Call list exceeds maxVisitsPerVehicle.');
      }
      sourceVisits += visits.length;
      if (maxVisitsPerLoad !== null && sourceVisits > maxVisitsPerLoad) {
        throw new Error('Call list exceeds maxVisitsPerLoad.');
      }
      for (const visit of visits) {
        if (memoryTracker) processedVisits += 1;
        if (!pageOptions && visit.ccmId) visitCcmIds.add(visit.ccmId);
      }
    }

    const uncachedVisitCcmIds = pageOptions
      ? []
      : [...visitCcmIds].filter((visitCcmId) => !dealerCodeByCcmId.has(visitCcmId));
    const pageDealerCodes = pageOptions ? new Map() : await getOriginatingDealerCodeMap(uncachedVisitCcmIds, db);
    for (const visitCcmId of uncachedVisitCcmIds) {
      dealerCodeByCcmId.set(visitCcmId, pageDealerCodes.get(visitCcmId) || null);
    }
    const previousRows = processedRows;
    for (const row of page) {
      const visits = row.vehicle?.physicalVehicle?.workshopVisits || [];
      const serviceRecord = {
        saleDate: row.vehicle?.saleDate,
        workshopVisits: visits,
      };
      const serviceLifecycle = getServiceLifecycle(serviceRecord, now);
      const record = {
        id: row.id,
        createdAt: row.createdAt,
        customerId: row.vehicle?.customerId || null,
        vehicleId: row.vehicle?.id || null,
        name: row.customerName,
        customerName: row.customerName,
        vin: row.vin,
        mobile: usableMobileNumber(row.mobileNumber) || importedMobileNumber(visits),
        model: row.vehicle?.model || null,
        vehicleAgeMonths: getAgeInMonths(
          row.vehicle?.saleDate
            || visits.map((visit) => parseStoredDate(visit.importedDetails?.saleDate)).find(Boolean),
          now,
        ),
        registrationNumber: row.registrationNumber || row.vehicle?.registrationNumber || null,
        saleDate: row.vehicle?.saleDate || null,
        type: classifyMasterRepairType(visits[0]?.importedDetails?.workType
          || row.vehicle?.monthlyDataEntries[0]?.serviceType
          || row.vehicle?.allocations[0]?.serviceType),
        dueCategory: classifyServiceDue(serviceLifecycle.referenceDate, now),
        dueDate: serviceLifecycle.referenceDate
          ? getYearlyDueDate([{ visitDate: serviceLifecycle.referenceDate }])
          : null,
        freeServiceNextDueDate: getNextFreeServiceDueDate(serviceRecord, now, serviceLifecycle),
        scheduledAppointment: earliestUpcomingAppointment(row.vehicle),
        ccm: row.ccmId || 'Unassigned',
        status: row.vehicle && !serviceStatusEnabled && includeProfileCallStatus && row.vehicle.profileServiceContactStatus
          ? resolveServiceContactStatus({
            serviceContactStatus: row.vehicle.profileServiceContactStatus,
            serviceStatusCohort: row.vehicle.profileServiceStatusCohort,
          }, classifyServiceDue(serviceLifecycle.referenceDate, now), now)
          : row.vehicle && (serviceStatusEnabled || row.vehicle.serviceContactStatus === 'serviced')
          ? resolveServiceContactStatus(row.vehicle, classifyServiceDue(serviceLifecycle.referenceDate, now), now)
          : row.status,
        assigneeId: row.ownerUserId,
        assigneeName: null,
        ccmId: row.ccmId,
        importedDetails: visits[0]?.importedDetails || null,
        physicalVehicleId: row.vehicle?.physicalVehicleId || null,
        workshopVisits: visits.map((visit) => ({
          ...visit,
          dealerCode: dealerCodeByCcmId.get(visit.ccmId) || null,
        })),
      };
      if (pageOptions) {
        const key = `${record.ccmId}\u0000${record.vin}`;
        const compactRecord = {
          ...record,
          importedDetails: null,
          workshopVisits: [],
          allocationQueue: !record.assigneeId && allocationQueueVinKeys.has(key),
        };
        const matches = filterMasterCallListRecords([record], filters, user?.role).length > 0;
        addCanonicalMasterCallListEntry(canonicalRecords, compactRecord);
        if (canonicalRecords.get(key) === compactRecord) {
          canonicalMatches.set(key, matches);
        }
      } else {
        if (lifecycleByRecord) lifecycleByRecord.set(record, serviceLifecycle);
        addCanonicalMasterCallListEntry(canonicalRecords, record);
      }
      if (memoryTracker) processedRows += 1;
    }

    page.length = 0;
    visitCcmIds.clear();
    pageDealerCodes.clear();
    uncachedVisitCcmIds.length = 0;
    if (memoryTracker) {
      const sample = callListMemorySnapshot();
      updateCallListMemoryPeak(memoryTracker.peak, sample);
      memoryTracker.metrics.rows = processedRows;
      memoryTracker.metrics.canonicalRecords = canonicalRecords.size;
      memoryTracker.metrics.visits = processedVisits;
      memoryTracker.metrics.memory = sample;
      if (!loggedFirstChunk || Math.floor(processedRows / 1000) > Math.floor(previousRows / 1000)) {
        logCallListMemory('processing', memoryTracker.metrics, memoryTracker.peak);
        loggedFirstChunk = true;
      }
    }
    if (!hasMoreRows) break;
  }

  for (const chunk of splitIntoChunks([...ownerIds], RELATED_ID_QUERY_CHUNK_SIZE)) {
    const owners = await db.user.findMany({
      where: { id: { in: chunk } },
      select: { id: true, name: true },
    });
    for (const owner of owners) ownerNames.set(owner.id, owner.name);
  }
  if (pageOptions) {
    for (const queueRecord of allocationQueueRecords) {
      const key = `${queueRecord.ccmId}\u0000${queueRecord.vin}`;
      if (canonicalRecords.has(key)) {
        const canonical = canonicalRecords.get(key);
        if (!canonical.assigneeId) canonical.allocationQueue = true;
        continue;
      }
      if (!canonicalMatches.has(key)) {
        canonicalRecords.set(key, queueRecord);
        canonicalMatches.set(
          key,
          filterMasterCallListRecords([queueRecord], filters, user?.role).length > 0,
        );
      }
    }

    const matchingRecords = [];
    for (const [key, record] of canonicalRecords) {
      if (canonicalMatches.get(key)) matchingRecords.push(record);
    }
    matchingRecords.sort((left, right) => (MASTER_STATUS_ORDER[left.status] ?? 0) - (MASTER_STATUS_ORDER[right.status] ?? 0)
      || new Date(right.createdAt || 0) - new Date(left.createdAt || 0)
      || String(left.id).localeCompare(String(right.id)));
    const statusCounts = summarizeListStatusCounts(matchingRecords);
    const total = matchingRecords.length;
    const pageRecords = matchingRecords.slice(pageOptions.offset, pageOptions.offset + pageOptions.limit);
    matchingRecords.length = 0;
    const ownerPageIds = new Set();
    for (const record of pageRecords) {
      if (record.assigneeId) ownerPageIds.add(record.assigneeId);
    }
    const pageOwnerNames = new Map();
    for (const chunk of splitIntoChunks(selectionOnly ? [] : [...ownerPageIds], RELATED_ID_QUERY_CHUNK_SIZE)) {
      const owners = await db.user.findMany({
        where: { id: { in: chunk } },
        select: { id: true, name: true },
      });
      for (const owner of owners) pageOwnerNames.set(owner.id, owner.name);
    }
    const records = pageRecords.map((record) => ({
      ...record,
      assigneeName: pageOwnerNames.get(record.assigneeId) || null,
    }));
    if (!selectionOnly) await attachLastCallsToRecords(records, user, db);
    const hasMore = pageOptions.offset + records.length < total;
    canonicalRecords.clear();
    canonicalMatches.clear();
    if (memoryTracker) {
      const finalSample = callListMemorySnapshot();
      updateCallListMemoryPeak(memoryTracker.peak, finalSample);
      memoryTracker.metrics.rows = processedRows;
      memoryTracker.metrics.canonicalRecords = total;
      memoryTracker.metrics.matchingRecords = total;
      memoryTracker.metrics.visits = processedVisits;
      memoryTracker.metrics.memory = finalSample;
      logCallListMemory('complete', memoryTracker.metrics, memoryTracker.peak);
    }
    return { records, total, statusCounts, limit: pageOptions.limit, offset: pageOptions.offset, hasMore };
  }

  const records = [...canonicalRecords.values()];
  for (const record of records) record.assigneeName = ownerNames.get(record.assigneeId) || null;

  ownerIds.clear();
  ownerNames.clear();
  dealerCodeByCcmId.clear();
  canonicalRecords.clear();
  if (memoryTracker) {
    const finalSample = callListMemorySnapshot();
    updateCallListMemoryPeak(memoryTracker.peak, finalSample);
    memoryTracker.metrics.rows = processedRows;
    memoryTracker.metrics.canonicalRecords = records.length;
    memoryTracker.metrics.visits = processedVisits;
    memoryTracker.metrics.memory = finalSample;
    logCallListMemory('complete', memoryTracker.metrics, memoryTracker.peak);
  }
  return records;
}

export async function getCallList(req, res) {
  return readCallList(req, res, false);
}

export async function getNavigationMasterList(req, res) {
  return withNavigationListSnapshot((transaction) => readCallList(req, res, true, transaction), res);
}

export async function withNavigationListSnapshot(read, res, { rethrowConflicts = false } = {}) {
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET TRANSACTION READ ONLY`;
      await transaction.$executeRaw`SET LOCAL statement_timeout = '60s'`;
      await transaction.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      return read(transaction);
    }, {
      isolationLevel: 'RepeatableRead',
      timeout: DUE_CONSISTENT_READ_TIMEOUT_MS,
      maxWait: DUE_CONSISTENT_READ_MAX_WAIT_MS,
    });
  } catch (error) {
    if (rethrowConflicts && conflictSqlstate(error)) throw error;
    if (isDueReadTimeout(error) || error?.code === 'P2034'
      || (error?.code === 'P2028' && /expired|timeout/i.test(String(error.message)))
      || /lock timeout/i.test(String(error?.message || ''))) {
      return res.status(503).json({ message: 'Customer navigation list temporarily unavailable. Please retry.' });
    }
    throw error;
  }
}

async function readCallList(req, res, navigation, db = prisma) {
  if (normalizeRole(req.user?.role) === 'FREE_SERVICE_CRE') {
    return res.status(403).json({ message: 'Free-Service CRE accounts cannot access the Master Call List.' });
  }
  const validated = validateMasterCallListFilters(req.query);
  if (validated.error) return res.status(400).json({ message: validated.error });
  const paginationResult = parsePagination(req.query);
  if (paginationResult.error) return res.status(400).json({ message: paginationResult.error });
  if (req.query.fresh === '1') invalidateCallListCache({ ccmIds: [cacheScopeCcm(req.user)], kinds: ['master'] });
  if (navigation) Object.assign(paginationResult, { limit: 100001, offset: 0, hasPagination: true });
  const loadPage = (_key, loader) => loader();
  const role = normalizeRole(req.user?.role);
  const lifecycleDueFilter = ['6m', '1y', 'allDue', 'pastDue'].includes(validated.filters.dueCategory);
  if (isMasterCallListSqlEnabled() && !lifecycleDueFilter && !hasDateComponents(validated.filters)) {
    const requestedCcmId = ['ADMIN', 'GM'].includes(role) ? String(req.query.ccmId || '').trim() : '';
    const cacheKey = `${req.user?.id}|${role}|${req.user?.ccmId || ''}|${JSON.stringify(req.query)}`;
    let sqlResult;
    try {
      sqlResult = await loadPage(cacheKey, async () => {
        const page = await loadCallListPageTwoPhase({
          user: req.user,
          requestedCcmId,
          filters: validated.filters,
          pagination: paginationResult,
          db,
          navigationOnly: navigation,
          trace: req.navigationTrace,
          runPage: (params) => runMasterCallListPagePrisma(db, params),
        });
        // Not cached: a forbidden team request must be re-evaluated against the current GM team list.
        if (page.error) throw Object.assign(new Error(page.error), { forbidden: true });
        return page;
      }, { kind: 'master', ccmId: cacheScopeCcm(req.user) });
    } catch (error) {
      if (error?.forbidden) return res.status(403).json({ message: error.message });
      throw error;
    }
    return res.json(sqlResult);
  }
  const scope = await resolveMasterCallListVisibility(
    req.user,
    ['ADMIN', 'GM'].includes(role) ? String(req.query.ccmId || '').trim() : '',
    db,
  );
  if (scope.error) return res.status(403).json({ message: scope.error });
  const cacheKey = `${req.user?.id}|${role}|${req.user?.ccmId || ''}|${JSON.stringify(req.query)}`;
  const response = await traceDashboardPhase(req.navigationTrace, 'master_legacy_loading', () => loadPage(cacheKey, () => loadCallListPageResponse({
    user: req.user,
    scope,
    pagination: paginationResult,
    filters: validated.filters,
    narrowDueCandidates: lifecycleDueFilter && isMasterCallListDueCandidateEnabled(),
    db,
  }), { kind: 'master', ccmId: cacheScopeCcm(req.user) }));
  return res.json(response);
}

// SQL-backed page selection (MASTER_CALL_LIST_SQL_ENABLED). `runPage` executes the page statement and returns
// { forbidden, total, ids, queueIds }; only those ids are then loaded and enriched by the existing record builder.
export async function loadCallListPageTwoPhase({
  user,
  requestedCcmId = '',
  filters,
  pagination,
  now = new Date(),
  today = now,
  options = {},
  db = prisma,
  runPage,
  navigationOnly = false,
  trace = null,
}) {
  const role = normalizeRole(user?.role);
  if (role === 'FREE_SERVICE_CRE') return { error: 'Free-Service CRE accounts cannot access the Master Call List.' };
  const page = await traceDashboardPhase(trace, 'master_sql_selection', () =>
    runPage({ user, filters, pagination, requestedCcmId, now, today, options }));
  if (page.forbidden) return { error: 'You are not permitted to view this CCM team.' };

  // The SQL page already selects the canonical, filtered order; navigation needs only its identities.
  if (navigationOnly) {
    return traceDashboardPhase(trace, 'master_identity_loading', async () => {
      if (page.total > 100000) {
        return { records: [], total: page.total, limit: pagination.limit, offset: pagination.offset, hasMore: true };
      }
      if (role !== 'CCM' && page.queueIds.length) throw new Error('Unexpected allocation queue in Master Call List page.');
      const queueIds = new Set(page.queueIds);
      const byId = new Map();
      const canonicalKeys = new Set();
      for (const ids of splitIntoChunks(page.ids.filter((id) => !queueIds.has(id)), NAVIGATION_ID_QUERY_CHUNK_SIZE)) {
        const rows = await db.masterCallList.findMany({
          where: { AND: [getVisibilityWhere(user), { id: { in: ids } }] },
          select: {
            id: true, vin: true, ccmId: true,
            vehicle: { select: { id: true, customerId: true, deactivatedAt: true, transferStatus: true } },
          },
        });
        for (const row of await activeMasterRows(rows, db)) {
          const key = `${row.ccmId}\u0000${row.vin}`;
          if (canonicalKeys.has(key)) throw new Error('Duplicate canonical Master Call List entry.');
          canonicalKeys.add(key);
          byId.set(row.id, { id: row.id, customerId: row.vehicle?.customerId || null, vehicleId: row.vehicle?.id || null });
        }
      }
      for (const ids of splitIntoChunks(page.queueIds, NAVIGATION_ID_QUERY_CHUNK_SIZE)) {
        const allocationIds = ids.map((id) => {
          if (!id.startsWith('allocation:')) throw new Error('Invalid allocation queue ID in Master Call List page.');
          return id.slice('allocation:'.length);
        });
        const allocations = await db.allocation.findMany({
          where: {
            id: { in: allocationIds }, ccmId: user?.ccmId || 'no-access', status: 'assigned', creId: null,
            vehicle: { is: activePhysicalVehicleWhere },
          },
          select: { id: true, ccmId: true, vehicle: { select: { id: true, vin: true, customerId: true } } },
        });
        for (const allocation of allocations) {
          const key = `${allocation.ccmId}\u0000${allocation.vehicle.vin}`;
          if (!allocation.vehicle.vin || canonicalKeys.has(key)) throw new Error('Duplicate or invalid canonical Master Call List entry.');
          canonicalKeys.add(key);
          const id = `allocation:${allocation.id}`;
          byId.set(id, { id, customerId: allocation.vehicle.customerId || null, vehicleId: allocation.vehicle.id });
        }
      }
      const missing = page.ids.filter((id) => !byId.has(id));
      if (missing.length) {
        throw Object.assign(
          new Error(`Master Call List page could not be assembled: ${missing.length} selected record(s) were not loadable.`),
          { code: 'MASTER_CALL_LIST_PAGE_INCOMPLETE', missingIds: missing },
        );
      }
      return {
        records: page.ids.map((id) => byId.get(id)),
        total: page.total, limit: pagination.limit, offset: pagination.offset,
        hasMore: pagination.offset + page.ids.length < page.total,
      };
    });
  }

  const queueIds = new Set(page.queueIds);
  const masterIds = page.ids.filter((id) => !queueIds.has(id));
  let allocationQueueRecords = [];
  if (role === 'CCM' && page.ids.length) {
    const ccmId = user?.ccmId || 'no-access';
    const selectedMasters = masterIds.length
      ? await db.masterCallList.findMany({
        where: { AND: [getVisibilityWhere(user), { id: { in: masterIds } }] },
        select: { vin: true },
      })
      : [];
    const vins = [...new Set(selectedMasters.map(({ vin }) => vin).filter(Boolean))];
    const selectedAllocationIds = page.queueIds.map((id) => {
      if (!id.startsWith('allocation:')) throw new Error('Invalid allocation queue ID in Master Call List page.');
      return id.slice('allocation:'.length);
    });
    const queueScope = [
      ...(vins.length ? [{ vehicle: { is: { vin: { in: vins } } } }] : []),
      ...(selectedAllocationIds.length ? [{ id: { in: selectedAllocationIds } }] : []),
    ];
    const unassignedAllocations = queueScope.length ? await db.allocation.findMany({
      where: { ccmId, status: 'assigned', creId: null, vehicle: { is: activePhysicalVehicleWhere }, OR: queueScope },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        ccmId: true,
        serviceType: true,
        vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true, customer: { select: { id: true } } } },
      },
    }) : [];
    allocationQueueRecords = buildAllocationQueueRecords([], unassignedAllocations, ccmId);
  }

  const byId = new Map();
  if (masterIds.length) {
    const roleScope = ['CCM', 'CRE'].includes(role) ? getVisibilityWhere(user) : {};
    // Visibility is enforced again here; the id list narrows the load to the selected page only.
    const detail = await loadCallListRecords(
      { AND: [roleScope, { id: { in: masterIds } }] },
      now,
      user,
      {
        page: { limit: Number.MAX_SAFE_INTEGER, offset: 0 },
        filters: { creId: '', dueCategory: '', repairType: '', search: '' },
        allocationQueueRecords,
        includeProfileCallStatus: true,
        db,
      },
    );
    for (const record of detail.records) byId.set(record.id, record);
  }
  for (const record of allocationQueueRecords) byId.set(record.id, record);

  // The SQL page and the record builder read the database separately. If a selected id cannot be built (a concurrent
  // delete, or any divergence), fail loudly instead of returning a short or mis-counted page. Nothing is cached.
  const missing = page.ids.filter((id) => !byId.has(id));
  if (missing.length) {
    throw Object.assign(
      new Error(`Master Call List page could not be assembled: ${missing.length} selected record(s) were not loadable.`),
      { code: 'MASTER_CALL_LIST_PAGE_INCOMPLETE', missingIds: missing },
    );
  }
  const records = page.ids.map((id) => byId.get(id));
  await attachLastCallsToRecords(records, user, db);
  return {
    records,
    total: page.total,
    statusCounts: page.statusCounts,
    limit: pagination.limit,
    offset: pagination.offset,
    hasMore: pagination.offset + records.length < page.total,
  };
}

async function loadCallListPageResponse({ user, scope, pagination, filters, narrowDueCandidates = false, db = prisma }) {
  const startedAt = Date.now();
  const memoryTracker = createCallListMemoryTracker();
  let allocationQueueRecords = [];
  if (normalizeRole(user?.role) === 'CCM') {
    const ccmId = user?.ccmId || 'no-access';
    const unassignedAllocations = await db.allocation.findMany({
      where: { ccmId, status: 'assigned', creId: null, vehicle: { is: activePhysicalVehicleWhere } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        ccmId: true,
        serviceType: true,
        vehicle: {
          select: {
            id: true,
            vin: true,
            model: true,
            registrationNumber: true,
            customer: { select: { id: true } },
          },
        },
      },
    });
    allocationQueueRecords = buildAllocationQueueRecords([], unassignedAllocations, ccmId);
  }
  const now = new Date();
  const response = narrowDueCandidates
    ? await loadMasterDueCandidatePage({ where: scope.where, now, user, pagination, filters, allocationQueueRecords, db })
    : await loadCallListRecords(
      scope.where,
      now,
      user,
      {
        memoryTracker,
        page: pagination,
        filters,
        allocationQueueRecords,
        includeProfileCallStatus: true,
        db,
      },
    );
  if (!narrowDueCandidates) {
    memoryTracker.metrics.matchingRecords = response.total;
    const sample = callListMemorySnapshot();
    updateCallListMemoryPeak(memoryTracker.peak, sample);
    memoryTracker.metrics.memory = sample;
    logCallListMemory('filtered', memoryTracker.metrics, memoryTracker.peak);
    logCallListMemory('response-ready', memoryTracker.metrics, memoryTracker.peak);
  }
  if (filters.dueCategory && process.env.MASTER_CALL_LIST_DUE_TIMING_LOG === 'true') {
    console.info('[call-list-due-response]', JSON.stringify({
      category: filters.dueCategory,
      path: narrowDueCandidates ? 'candidates' : 'fallback',
      matchingRecords: response.total,
      elapsedMs: Date.now() - startedAt,
    }));
  }
  return response;
}

export function isMasterCallListDueCandidateEnabled(env = process.env) {
  const value = String(env.MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED ?? '').trim().toLowerCase();
  return value === '' || value === 'true' || value === '1';
}

export function masterDueCandidateWhere(category, now) {
  const { oneYear, sixMonth } = dueCohortServiceDateRanges(now);
  let visitDate;
  let expirySaleDateRanges;
  if (category === 'pastDue') {
    // The yearly due date uses calendar-year arithmetic. The margin covers leap days and
    // the local-day boundary; the lifecycle classifier remains the authoritative filter.
    visitDate = { lt: new Date(now.getFullYear() - 1, now.getMonth(), now.getDate() + 3) };
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const referenceDateExclusive = addMonths(today, -12);
    referenceDateExclusive.setDate(referenceDateExclusive.getDate() + 2);
    expirySaleDateRanges = [freeServiceExpirySaleDateBefore(referenceDateExclusive)];
  } else if (category === '1y') {
    visitDate = oneYear;
    expirySaleDateRanges = freeServiceExpirySaleDateRanges([oneYear]);
  } else if (category === '6m') {
    visitDate = sixMonth;
    expirySaleDateRanges = freeServiceExpirySaleDateRanges([sixMonth]);
  } else if (category === 'allDue') {
    return dueCohortCandidateWhere(now);
  } else {
    throw new Error(`Unsupported master due category: ${category}`);
  }
  return {
    OR: [
      { vehicle: { is: { physicalVehicle: { is: { workshopVisits: { some: { visitDate } } } } } } },
      ...expiredFreeServiceSaleDateCandidates(expirySaleDateRanges),
    ],
  };
}

export async function loadMasterDueCandidatePage({
  where, now, user, pagination, filters, allocationQueueRecords = [], db = prisma,
}) {
  const startedAt = Date.now();
  const vins = new Set();
  let afterId = null;
  while (true) {
    const rows = await db.masterCallList.findMany({
      where: {
        AND: [where, masterDueCandidateWhere(filters.dueCategory, now), ...(afterId ? [{ id: { gt: afterId } }] : [])],
      },
      orderBy: { id: 'asc' },
      take: RELATED_ID_QUERY_CHUNK_SIZE,
      select: { id: true, vin: true },
    });
    for (const row of rows) vins.add(row.vin);
    if (rows.length < RELATED_ID_QUERY_CHUNK_SIZE) break;
    afterId = rows.at(-1).id;
  }
  const candidatesMs = Date.now() - startedAt;
  const matching = [];
  for (const chunk of splitIntoChunks([...vins], RELATED_ID_QUERY_CHUNK_SIZE)) {
    const page = await loadCallListRecords(
      { AND: [where, { vin: { in: chunk } }] },
      now,
      user,
      {
        page: { limit: Number.MAX_SAFE_INTEGER, offset: 0 },
        filters,
        allocationQueueRecords,
        selectionOnly: true,
        db,
      },
    );
    for (const { id, createdAt, status } of page.records) matching.push({ id, createdAt, status });
  }
  matching.sort((left, right) => (MASTER_STATUS_ORDER[left.status] ?? 0) - (MASTER_STATUS_ORDER[right.status] ?? 0)
    || new Date(right.createdAt || 0) - new Date(left.createdAt || 0)
    || String(left.id).localeCompare(String(right.id)));
  const statusCounts = summarizeListStatusCounts(matching);
  const total = matching.length;
  const ids = matching.slice(pagination.offset, pagination.offset + pagination.limit).map(({ id }) => id);
  const selectionMs = Date.now() - startedAt - candidatesMs;
  const detail = ids.length
    ? await loadCallListRecords(
      { AND: [where, { id: { in: ids } }] },
      now,
      user,
      {
        page: { limit: Number.MAX_SAFE_INTEGER, offset: 0 },
        filters: { creId: '', dueCategory: '', repairType: '', search: '' },
        allocationQueueRecords,
        includeProfileCallStatus: true,
        db,
      },
    )
    : { records: [] };
  const byId = new Map(detail.records.map((record) => [record.id, record]));
  if (ids.some((id) => !byId.has(id))) {
    throw Object.assign(new Error('Master Call List due page could not be assembled after selection.'), {
      code: 'MASTER_CALL_LIST_PAGE_INCOMPLETE',
    });
  }
  if (process.env.MASTER_CALL_LIST_DUE_TIMING_LOG === 'true') {
    console.info('[call-list-due-timing]', JSON.stringify({
      category: filters.dueCategory,
      candidateVins: vins.size,
      matchingRecords: total,
      candidatesMs,
      selectionMs,
      detailMs: Date.now() - startedAt - candidatesMs - selectionMs,
      elapsedMs: Date.now() - startedAt,
    }));
  }
  return {
    records: ids.map((id) => byId.get(id)),
    total,
    statusCounts,
    limit: pagination.limit,
    offset: pagination.offset,
    hasMore: pagination.offset + ids.length < total,
  };
}

// The MasterCallList scope for one CRE's own due-list and performance figures: vehicles they
// directly own on the master list, or that are actively allocated to them.
export function creDueWhere(creId, ccmId) {
  const authorizedCcmId = ccmId || 'no-access';
  return {
    ccmId: authorizedCcmId,
    OR: [
      { ownerUserId: creId || 'no-access' },
      { vehicle: { is: { allocations: { some: { creId: creId || 'no-access', ccmId: authorizedCcmId, status: 'assigned' } } } } },
    ],
    AND: [linkedVehicleCcmWhere(authorizedCcmId)],
  };
}

// Classifies loaded records into a due cohort ('1y' or '6m') as of `asOf`, so the same logic can
// recompute a past month's cohort for performance history, not just "right now".
export async function loadDueRecords(where, dueWindow, asOf = new Date(), user = null) {
  const cohorts = await loadDueCohorts(where, asOf, user);
  return dueWindow === '1y' ? cohorts.oneYear : cohorts.sixMonth;
}

export function dueCohortCandidateWhere(asOf, window = null) {
  const { oneYear, sixMonth } = dueCohortServiceDateRanges(asOf);
  if (window !== null && !['1y', '6m'].includes(window)) {
    throw new Error('Due cohort window must be 1y or 6m.');
  }
  const ranges = window === '1y' ? [oneYear] : window === '6m' ? [sixMonth] : [oneYear, sixMonth];
  return {
    OR: [
      {
        vehicle: {
          is: {
            physicalVehicle: {
              is: {
                workshopVisits: {
                  some: { OR: ranges.map((range) => ({ visitDate: range })) },
                },
              },
            },
          },
        },
      },
      ...expiredFreeServiceSaleDateCandidates(
        freeServiceExpirySaleDateRanges(ranges),
      ),
    ],
  };
}

function expiredFreeServiceSaleDateCandidates(saleDateRanges) {
  // The range is only a superset; lifecycle classification enforces the exact cohort window.
  return [
    ...saleDateRanges.map((range) => ({
      vehicle: { is: { saleDate: range } },
    })),
    {
      vehicle: {
        is: {
          saleDate: null,
          physicalVehicle: {
            is: {
              workshopVisits: {
                some: { importedDetails: { path: ['saleDate'], not: Prisma.DbNull } },
              },
            },
          },
        },
      },
    },
  ];
}

// Candidate windows include physical visits and sale dates whose third Free Service expiry can
// fall in an exact cohort month. Lifecycle classification remains authoritative after loading.
export async function loadDueCohorts(where, asOf = new Date(), user = null, {
  db = prisma, trace = null, navigationOnly = false, window = null,
  includeUpcomingAppointments = !navigationOnly, includeProfileCallStatus = false, maxCandidateVins = null, maxCandidateRows = null,
  maxDetailRowsPerChunk = null, maxVisitsPerVehicle = null, maxVisitsPerChunk = null, maxDueRecords = null,
} = {}) {
  for (const [name, value] of Object.entries({
    maxCandidateVins, maxCandidateRows, maxDetailRowsPerChunk, maxVisitsPerVehicle, maxVisitsPerChunk, maxDueRecords,
  })) {
    if (value !== null && (!Number.isSafeInteger(value) || value < 1 || value >= Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${name} must be a positive safe integer below Number.MAX_SAFE_INTEGER.`);
    }
  }
  const vins = new Set();
  const candidateWhere = dueCohortCandidateWhere(asOf, window);
  await traceDashboardPhase(trace, 'candidate_selection', async () => {
    let afterId = null;
    let candidateRows = 0;
    while (true) {
      const take = maxCandidateRows === null
        ? RELATED_ID_QUERY_CHUNK_SIZE
        : Math.min(RELATED_ID_QUERY_CHUNK_SIZE, maxCandidateRows - candidateRows + 1);
      const page = await db.masterCallList.findMany({
        where: {
          AND: [where, candidateWhere, ...(afterId ? [{ id: { gt: afterId } }] : [])],
        },
        orderBy: { id: 'asc' },
        take,
        select: { id: true, vin: true },
      });
      candidateRows += page.length;
      if (maxCandidateRows !== null && candidateRows > maxCandidateRows) {
        throw new Error('Due cohort exceeds maxCandidateRows.');
      }
      for (const row of page) {
        vins.add(row.vin);
        if (maxCandidateVins !== null && vins.size > maxCandidateVins) {
          throw new Error('Due cohort exceeds maxCandidateVins.');
        }
      }
      if (page.length < take) break;
      afterId = page.at(-1).id;
    }
  });
  const cohorts = { oneYear: [], sixMonth: [] };
  for (const chunk of splitIntoChunks([...vins], RELATED_ID_QUERY_CHUNK_SIZE)) {
    const lifecycleByRecord = new WeakMap();
    const records = await traceDashboardPhase(trace, 'record_loading', () =>
      loadCallListRecords({ AND: [where, { vin: { in: chunk } }] }, asOf, user, {
        db, includeUpcomingAppointments, includeProfileCallStatus,
        maxSourceRows: maxDetailRowsPerChunk, maxVisitsPerVehicle, maxVisitsPerLoad: maxVisitsPerChunk,
        lifecycleByRecord,
      }));
    const classified = await traceDashboardPhase(trace, 'cohort_classification', () =>
      classifyDueCohorts(records, asOf, (record) => {
        const lifecycle = lifecycleByRecord.get(record);
        if (!lifecycle) throw new Error('Due cohort record is missing its service lifecycle.');
        return lifecycle;
      }));
    if (maxDueRecords !== null && cohorts.oneYear.length + cohorts.sixMonth.length
      + classified.oneYear.length + classified.sixMonth.length > maxDueRecords) {
      throw new Error('Due cohort exceeds maxDueRecords.');
    }
    cohorts.oneYear.push(...classified.oneYear);
    cohorts.sixMonth.push(...classified.sixMonth);
  }
  cohorts.oneYear.sort(compareByDueDateThenId);
  cohorts.sixMonth.sort(compareByDueDateThenId);
  trace?.counts(vins.size, window === '6m' ? null : cohorts.oneYear.length,
    window === '1y' ? null : cohorts.sixMonth.length);
  return cohorts;
}

export function classifyDueCohorts(records, asOf = new Date(), getLifecycle = getServiceLifecycle) {
  const classified = records
    .map((record) => ({ record, lastServiceDate: getLifecycle(record, asOf).referenceDate }))
    .map((entry) => ({ ...entry, window: classifyServiceDue(entry.lastServiceDate, asOf) }));
  const cohort = (window) => classified
    .filter((entry) => entry.window === window)
    .map(({ record, lastServiceDate }) => ({
      ...record,
      lastServiceDate,
      serviceCohortKey: serviceCohortKey(window, asOf),
      dueDate: addMonths(lastServiceDate, window === '1y' ? 12 : 6),
    }))
    .sort(compareByDueDateThenId);
  return { oneYear: cohort('1y'), sixMonth: cohort('6m') };
}

// A live (not month-scoped) count of master-call-list records whose service due date has already
// passed, shown as the "Due services" performance card. This intentionally does not reset monthly,
// unlike the 1-Year/6-Month Due cohorts.
export function countOverdueRecords(records, now = new Date()) {
  return records.filter((record) => record.dueDate && new Date(record.dueDate) < now).length;
}

// Only the CRE's own assigned vehicles (or, for a CCM, their whole team), classified from the
// latest dated repair order.
export async function getDueCallList(req, res) {
  return readDueCallList(req, res, false);
}

export async function getNavigationDueCallList(req, res) {
  return readDueCallList(req, res, true);
}

async function readDueCallList(req, res, navigation) {
  const trace = req.navigationTrace || createTimingTrace('due_call_list', process.env.DUE_CALL_LIST_TIMING_LOG);
  req[DUE_AS_OF] = new Date(Date.now());
  req[DUE_NAVIGATION] = navigation;
  if (req.query.fresh === '1') invalidateCallListCache({ ccmIds: [cacheScopeCcm(req.user)], kinds: ['master'] });
  req[DUE_BYPASS_CACHE] = navigation || req.query.fresh === '1' || process.env.DUE_CALL_LIST_CACHE_BYPASS === 'true'
    || isDueConsistentReadsEnabled();
  if (trace) req[DUE_TRACE] = trace;
  try {
    const handler = loadDueCallListResponse;
    return trace
      ? await traceDashboardPhase(trace, 'request', () => handler(req, res))
      : await handler(req, res);
  } catch (error) {
    if (isDueReadTimeout(error)) {
      return res.status(503).json({ message: 'Due list temporarily unavailable. Please retry.' });
    }
    if (error?.code === 'DUE_LIST_PAGE_CHANGED') {
      return res.status(409).json({ message: 'The due list changed while loading. Please reload and try again.' });
    }
    throw error;
  } finally {
    delete req[DUE_TRACE];
    delete req[DUE_AS_OF];
    delete req[DUE_BYPASS_CACHE];
    delete req[DUE_NAVIGATION];
  }
}

async function addDuePageAppointments(records, where, now, user, db) {
  if (!records.length) return;
  const rows = await db.masterCallList.findMany({
    where: { AND: [where, { id: { in: records.map(({ id }) => id) } }] },
    select: {
      id: true,
      vin: true,
      vehicle: {
        select: {
          id: true,
          customerId: true,
          deactivatedAt: true,
          transferStatus: true,
          ...upcomingAppointmentSelection(now, user),
        },
      },
    },
  });
  const activeRows = await activeMasterRows(rows, db);
  const byId = new Map(activeRows.map((row) => [row.id, row]));
  for (const record of records) {
    const row = byId.get(record.id);
    if (!row || row.vin !== record.vin || (row.vehicle?.id || null) !== record.vehicleId
      || (row.vehicle?.customerId || null) !== record.customerId) {
      throw Object.assign(new Error('Due list page changed while loading appointments.'), { code: 'DUE_LIST_PAGE_CHANGED' });
    }
    record.scheduledAppointment = earliestUpcomingAppointment(row.vehicle);
  }
}

async function loadDueCallListResponse(req, res) {
  const dueWindow = req.query.window;
  if (!['1y', '6m'].includes(dueWindow)) {
    return res.status(400).json({ message: 'window must be 1y or 6m.' });
  }
  const paginationResult = parsePagination(req.query);
  if (paginationResult.error) return res.status(400).json({ message: paginationResult.error });
  const filterValidation = filterServiceListRecords([], req.query);
  if (filterValidation.error) return res.status(400).json({ message: filterValidation.error });
  let cursor = null;
  if (req.query.cursor) {
    cursor = decodeDueCursor(req.query.cursor);
    if (!cursor) return res.status(400).json({ message: 'cursor is not valid.' });
  }

  const role = normalizeRole(req.user?.role);
  const where = role === 'CCM'
    ? getVisibilityWhere(req.user)
    : creDueWhere(req.user?.id, req.user?.ccmId);
  const asOf = req[DUE_AS_OF];
  const trace = req[DUE_TRACE];
  const deferAppointments = paginationResult.hasPagination && !req[DUE_NAVIGATION];
  const loadResponse = async (db = prisma) => {
    const cohorts = await traceDashboardPhase(trace, 'cohort_cache', () => loadDueCohorts(where, asOf, req.user, {
      db, trace, navigationOnly: req[DUE_NAVIGATION], window: dueWindow,
      includeUpcomingAppointments: !req[DUE_NAVIGATION] && !deferAppointments,
      includeProfileCallStatus: true,
    }));
    const due = dueWindow === '1y' ? cohorts.oneYear : cohorts.sixMonth;
    const filtered = filterServiceListRecords(due, req.query);
    if (filtered.error) return { status: 400, body: { message: filtered.error } };
    const statusOrdering = isServiceContactStatusEnabled();
    if (statusOrdering) filtered.records.sort(compareByServiceStatusThenDueDate);
    const statusCounts = summarizeListStatusCounts(filtered.records);
    if (!paginationResult.hasPagination) return { status: 200, body: { records: filtered.records, statusCounts } };
    if (cursor && statusOrdering && cursor.status == null) {
      return { status: 400, body: { message: 'Due-list cursor is outdated. Reload the list.' } };
    }
    const page = cursor
      ? paginateByCursor(filtered.records, { limit: paginationResult.limit, cursor, statusOrdering })
      : paginateRecords(filtered.records, paginationResult);
    page.statusCounts = statusCounts;
    if (!cursor) page.nextCursor = page.hasMore ? encodeDueCursor(page.records.at(-1), { statusOrdering }) : null;
    if (deferAppointments) {
      await traceDashboardPhase(trace, 'page_appointments', () =>
        addDuePageAppointments(page.records, where, asOf, req.user, db));
    }
    await attachLastCallsToRecords(page.records, req.user, db);
    return { status: 200, body: page };
  };
  const result = req[DUE_BYPASS_CACHE]
    ? await traceDashboardPhase(trace, 'consistent_read', () => prisma.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET TRANSACTION READ ONLY`;
      await transaction.$executeRaw`SET LOCAL statement_timeout = '60s'`;
      await transaction.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      return loadResponse(transaction);
    }, {
      isolationLevel: 'RepeatableRead',
      timeout: DUE_CONSISTENT_READ_TIMEOUT_MS,
      maxWait: DUE_CONSISTENT_READ_MAX_WAIT_MS,
    }))
    : await loadResponse();
  return res.status(result.status).json(result.body);
}

export async function updateCallListAssignee(req, res) {
  const reasonValidation = validateAssignmentReason(req.body?.reason);
  if (reasonValidation.error) return res.status(400).json({ message: reasonValidation.error });
  const reason = reasonValidation.value;
  const entry = await prisma.masterCallList.findFirst({
    where: { id: req.params.id, ccmId: ccmIdFilter(getCcmPartitionIds(req.user)) },
    select: { id: true, ccmId: true, ownerUserId: true, vin: true, vehicle: { select: { id: true, ccmId: true } } },
  });
  if (!entry) return res.status(404).json({ message: 'Allocated customer not found.' });
  if (!entry.vehicle) return res.status(409).json({ message: 'The call-list vehicle no longer exists.' });
  if (!entry.vehicle.ccmId || entry.vehicle.ccmId !== entry.ccmId) {
    return res.status(409).json({ message: 'The call-list CCM does not own this vehicle.' });
  }

  const assigneeId = req.body?.assigneeId == null || req.body.assigneeId === ''
    ? null
    : String(req.body.assigneeId).trim();
  if (!assigneeId) return res.status(400).json({ message: 'Choose an active CRE assigned to your team.' });

  const updated = await prisma.$transaction(async (transaction) => {
    await lockCcmAllocationTeam(transaction, entry.ccmId);
    const currentEntry = await transaction.masterCallList.findFirst({
      where: { id: entry.id, ccmId: entry.ccmId },
      select: { id: true, ownerUserId: true, vin: true, vehicle: { select: { id: true, ccmId: true } } },
    });
    if (!currentEntry?.vehicle || currentEntry.vehicle.ccmId !== entry.ccmId) return 'ownership-conflict';
    const assignee = await transaction.user.findFirst({
      where: {
        id: assigneeId,
        role: 'CRE',
        status: 'active',
        OR: [
          { ccmId: entry.ccmId },
          ...(req.user?.workshopId ? [{ workshopId: req.user.workshopId }] : []),
        ],
      },
      select: { id: true, name: true },
    });
    if (!assignee) return null;
    const previousCreId = currentEntry.ownerUserId;
    const record = await transaction.masterCallList.update({
      where: { id: currentEntry.id },
      data: { ownerUserId: assignee.id, assignmentNeedsReview: false },
    });
    await recordCreAssignmentEvent(transaction, {
      vehicleId: currentEntry.vehicle.id,
      masterCallListId: record.id,
      ccmId: entry.ccmId,
      previousCreId,
      newCreId: assignee.id,
      actorUserId: req.user.id,
      reason,
    });
    // Active allocations follow the Master Call List owner so the previous CRE loses access.
    const allocationScope = { status: 'assigned', vehicle: { is: { vin: currentEntry.vin } }, ccmId: entry.ccmId };
    const allocations = await transaction.allocation.findMany({
      where: allocationScope,
      select: { id: true, vehicleId: true, creId: true },
    });
    for (const allocation of allocations) {
      if (allocation.creId === assignee.id) continue;
      const previousCreId = allocation.creId;
      await transaction.allocation.update({
        where: { id: allocation.id },
        data: { creId: assignee.id, assignmentNeedsReview: false },
      });
      await recordCreAssignmentEvent(transaction, {
        vehicleId: allocation.vehicleId,
        allocationId: allocation.id,
        ccmId: entry.ccmId,
        previousCreId,
        newCreId: assignee.id,
        actorUserId: req.user.id,
        reason,
      });
    }
    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        entityType: 'MasterCallList',
        entityId: record.id,
        action: 'CRE_REASSIGNED',
        details: JSON.stringify({
          previousAssigneeId: currentEntry.ownerUserId,
          assigneeId: assignee.id,
        }),
      },
    });
    return { record, assignee };
  });
  if (updated === 'ownership-conflict') {
    return res.status(409).json({ message: 'Call-list vehicle ownership changed before reassignment.' });
  }
  if (!updated) return res.status(400).json({ message: 'Choose an active CRE assigned to your team.' });

  scopeCacheInvalidation(res, { ccmIds: [entry.ccmId] });
  return res.json({
    record: {
      id: updated.record.id,
      assigneeId: updated.record.ownerUserId,
      assigneeName: updated.assignee.name,
    },
  });
}

export async function createManualCallListEntry(req, res) {
  const row = req.body || {};
  const roNumber = String(row.roNumber || '').trim();
  const vin = normalizeVin(row.vin || '');
  const customerName = String(row.customerName || '').trim();
  const mobileNumber = String(row.mobileNumber || '').trim();
  const role = normalizeRole(req.user?.role);
  const requestedCcmId = String(row.ccmId || '').trim();
  if (!['ADMIN', 'GM', 'CCM'].includes(role)) {
    return res.status(403).json({ message: 'You are not permitted to create workshop records.' });
  }
  if (role === 'CCM' && requestedCcmId && !getCcmPartitionIds(req.user).includes(requestedCcmId)) {
    return res.status(403).json({ message: 'CCM users may only create records for their authenticated CCM.' });
  }
  const ccmId = role === 'CCM' ? (requestedCcmId || String(req.user.ccmId || '').trim()) : requestedCcmId;
  const laborCost = row.totalLaborCost == null || String(row.totalLaborCost).trim() === ''
    ? null
    : Number(row.totalLaborCost);
  const partsCost = row.totalPartsCost == null || String(row.totalPartsCost).trim() === ''
    ? null
    : Number(row.totalPartsCost);
  const visitDate = row.visitDate == null || String(row.visitDate).trim() === ''
    ? null
    : new Date(row.visitDate);
  const closingDate = row.closingDate == null || String(row.closingDate).trim() === ''
    ? null
    : new Date(row.closingDate);
  const gpDate = row.gpDate == null || String(row.gpDate).trim() === ''
    ? null
    : new Date(row.gpDate);
  const saleDate = row.saleDate == null || String(row.saleDate).trim() === ''
    ? null
    : new Date(row.saleDate);
  const ucSaleDate = row.ucSaleDate == null || String(row.ucSaleDate).trim() === ''
    ? null
    : new Date(row.ucSaleDate);
  const mileage = row.mileage == null || String(row.mileage).trim() === ''
    ? null
    : Number(String(row.mileage).replaceAll(',', '').trim());
  const year = row.year == null || String(row.year).trim() === '' ? null : Number(row.year);

  if (!roNumber || !vin || !customerName || !mobileNumber) {
    return res.status(400).json({ message: 'RO Number, VIN, Customer Name, and Mobile are required.' });
  }
  if (roNumber.length > 255 || customerName.length > 200 || mobileNumber.length > 50) {
    return res.status(400).json({ message: 'RO Number, Customer Name, or Mobile is too long.' });
  }
  if ((laborCost != null && (!Number.isFinite(laborCost) || laborCost < 0))
    || (partsCost != null && (!Number.isFinite(partsCost) || partsCost < 0))) {
    return res.status(400).json({ message: 'Labor and parts costs must be non-negative numbers.' });
  }
  if ([visitDate, closingDate, gpDate, saleDate, ucSaleDate].some((date) => date && Number.isNaN(date.getTime()))) {
    return res.status(400).json({ message: 'A repair-order, closing, G.P., sale, or UC sale date is invalid.' });
  }
  if (mileage != null && (!Number.isFinite(mileage) || mileage < 0)) {
    return res.status(400).json({ message: 'Mileage must be a non-negative number.' });
  }
  if (year != null && (!Number.isInteger(year) || year < 1950 || year > new Date().getFullYear() + 1)) {
    return res.status(400).json({ message: 'Year is invalid.' });
  }

  if (!ccmId) {
    return res.status(400).json({ message: 'Select an active CCM assignment.' });
  }
  if (role === 'GM') {
    const gmAccess = await assertGmCcmAccess(req.user, ccmId);
    if (!gmAccess.allowed) {
      return res.status(403).json({ message: gmAccess.error });
    }
  }
  const activeCcm = await prisma.user.findFirst({
    where: { role: 'CCM', ccmId, status: 'active' },
    select: { ccmId: true },
  });
  if (!activeCcm) return res.status(400).json({ message: 'CCM assignment is invalid.' });

  const [vehicleOwner, matchingVisits] = await Promise.all([
    prisma.vehicle.findFirst({
      where: { vin, ccmId },
      select: { id: true, registrationNumber: true },
    }),
    prisma.workshopVisit.findMany({
      where: { ccmId, normalizedRepairOrderNo: normalizeRepairOrderNo(roNumber) },
      include: { vehicle: { select: { vin: true } } },
    }),
  ]);
  const registrationNumber = String(row.registrationNumber || '').trim().toUpperCase();
  const registrationOwner = registrationNumber
    ? await prisma.vehicle.findFirst({
      where: {
        registrationNumber: { equals: registrationNumber, mode: 'insensitive' },
        ccmId,
        vin: { not: vin },
      },
      select: { id: true },
    })
    : null;
  if (registrationOwner) {
    return res.status(409).json({ message: 'This registration number is already assigned to another vehicle.' });
  }
  if (vehicleOwner && registrationNumber && vehicleOwner.registrationNumber
    && vehicleOwner.registrationNumber.trim().toUpperCase() !== registrationNumber) {
    return res.status(409).json({ message: 'Registration number does not match the existing VIN record.' });
  }
  const repairOrder = matchingVisits[0];
  const existingKeys = new Map(matchingVisits.map((visit) => [
    buildRepairOrderKey(visit.ccmId, visit.normalizedRepairOrderNo),
    normalizeVin(visit.vehicle.vin),
  ]));
  const result = evaluateRepairOrderRow({
    ...row,
    vin,
    roNumber,
    ccmId,
    ownerCcmId: ccmId,
  }, existingKeys);
  if (result.status === 'skipped') {
    return res.status(409).json({ message: 'This repair order number is already in the system.' });
  }
  if (result.status === 'rejected') {
    return res.status(400).json({ message: result.reason });
  }
  if (result.status === 'flagged') {
    await prisma.vINConflictReview.create({
      data: {
        vin,
        sourceCcmId: ccmId,
        targetCcmId: ccmId,
        reason: result.reason,
      },
    });
    return res.status(409).json({ message: 'This VIN belongs to another CCM team and requires conflict review.' });
  }
  if (repairOrder && repairOrder.vehicle.vin !== vin) {
    return res.status(409).json({ message: 'This repair order number is already in use for another VIN.' });
  }
  try {
    const record = await prisma.$transaction(async (transaction) => {
      await lockCcmAllocationTeam(transaction, ccmId);
      const physicalVehicle = await findOrCreatePhysicalVehicleLifecycle(transaction, vin);
      await lockPhysicalVehicles(transaction, [physicalVehicle.id]);
      const gmBlock = await findGmVehicleLifecycleBlock(transaction, physicalVehicle.id, ccmId);
      if (gmBlock?.deactivatedAt) {
        throw Object.assign(new Error('This vehicle has been permanently deactivated and cannot be added manually.'), { code: 'IDENTITY_CONFLICT' });
      }
      if (gmBlock?.transferStatus === 'PENDING') {
        throw Object.assign(new Error('This vehicle has a pending ownership transfer. Complete the transfer in Deactivation > Waiting List first.'), { code: 'IDENTITY_CONFLICT' });
      }
      await lockMasterCallListsByVin(transaction, ccmId, vin);
      let vehicle = await transaction.vehicle.findFirst({ where: { vin, ccmId }, include: { customer: true } });
      let customer = vehicle?.customer;

      if (!customer) {
        customer = await transaction.customer.create({
          data: {
            customerCode: `CUS-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`,
            fullName: customerName,
            mobileNumber,
            email: String(row.email || '').trim().toLowerCase() || null,
            ccmId,
          },
        });
      }

      if (!vehicle) {
        vehicle = await transaction.vehicle.create({
          data: {
            vin,
            physicalVehicleId: physicalVehicle.id,
            status: gmBlock?.deactivatedAt ? 'INACTIVE' : 'ACTIVE',
            deactivatedAt: gmBlock?.deactivatedAt || null,
            deactivatedReason: gmBlock?.deactivatedReason || null,
            transferStatus: gmBlock?.transferStatus || 'NOT_APPLICABLE',
            registrationNumber: String(row.registrationNumber || '').trim().toUpperCase() || null,
            make: String(row.make || '').trim() || null,
            model: String(row.model || '').trim() || null,
            variant: String(row.variant || '').trim() || null,
            year: year || (saleDate ? saleDate.getFullYear() : null),
            saleDate: normalizeSaleDate(saleDate),
            customerId: customer.id,
            ccmId,
          },
        });
      } else if (vehicle.ccmId !== ccmId) {
        throw Object.assign(new Error('Existing VIN ownership does not match the selected CCM.'), { code: 'IDENTITY_CONFLICT' });
      } else if (!vehicle.registrationNumber && registrationNumber) {
        vehicle = await transaction.vehicle.update({
          where: { id: vehicle.id },
          data: { registrationNumber },
          include: { customer: true },
        });
      }
      if (!vehicle.saleDate && normalizeSaleDate(saleDate)) {
        vehicle = await transaction.vehicle.update({ where: { id: vehicle.id }, data: { saleDate: normalizeSaleDate(saleDate) }, include: { customer: true } });
      }

      await transaction.workshopVisit.create({
        data: {
          repairOrderNo: roNumber,
          normalizedRepairOrderNo: normalizeRepairOrderNo(roNumber),
          customerId: customer.id,
          vehicleId: vehicle.id,
          physicalVehicleId: physicalVehicle.id,
          ccmId,
          totalLaborCost: laborCost,
          totalPartsCost: partsCost,
          totalAmount: laborCost == null && partsCost == null ? null : (laborCost || 0) + (partsCost || 0),
          visitDate,
          closingDate,
          gpDate,
          importedDetails: { ...row, ccmId },
        },
      });
      await reconcilePhysicalVehicleMilestones(transaction, [physicalVehicle.id]);

      const existingEntry = await findCanonicalMasterCallListEntry(transaction, vin, ccmId);
      if (existingEntry?.ownerUserId && existingEntry.vehicleId !== vehicle.id) {
        noteCreOwnershipChange(transaction, { ccmId, creIds: [existingEntry.ownerUserId] });
      }
      const callListEntry = existingEntry
        ? await transaction.masterCallList.update({
          where: { id: existingEntry.id },
          data: { customerName, mobileNumber, registrationNumber: vehicle.registrationNumber, vehicleId: vehicle.id },
        })
        : await transaction.masterCallList.create({
          data: {
            customerName,
            mobileNumber,
            vin,
            vehicleId: vehicle.id,
            registrationNumber: vehicle.registrationNumber,
            ccmId,
          },
        });

      await transaction.auditLog.create({
        data: {
          userId: req.user.id,
          entityType: 'MasterCallList',
          entityId: callListEntry.id,
          action: 'MANUAL_CUSTOMER_ADDED',
          details: JSON.stringify({ roNumber, vin, ccmId }),
        },
      });

      await invalidateSnapshotSourceWrite(transaction);
      return {
        id: callListEntry.id,
        name: customerName,
        customerName,
        vin,
        mobile: mobileNumber,
        model: vehicle.model,
        vehicleAgeMonths: getAgeInMonths(saleDate, new Date()),
        registrationNumber: vehicle.registrationNumber,
        type: classifyMasterRepairType(row.workType),
        dueDate: getYearlyDueDate([{ visitDate }]),
        scheduledAppointment: null,
        ccm: ccmId,
        ccmId,
        status: callListEntry.status,
        assigneeId: callListEntry.ownerUserId,
        assigneeName: null,
        importedDetails: { ...row, ccmId },
        workshopVisits: [{
          repairOrderNo: roNumber,
          visitDate,
          closingDate,
          gpDate,
          totalLaborCost: laborCost,
          totalPartsCost: partsCost,
          totalAmount: laborCost == null && partsCost == null ? null : (laborCost || 0) + (partsCost || 0),
          importedDetails: { ...row, ccmId },
        }],
      };
    });
    signalSnapshotRefresh();
    return res.status(201).json({ record });
  } catch (error) {
    if (error?.code === 'P2002' || error?.code === 'IDENTITY_CONFLICT') {
      return res.status(409).json({ message: error.message || 'This VIN, registration number, or repair order already exists.' });
    }
    throw error;
  }
}

function customerReadScope(user) {
  const role = normalizeRole(user?.role);
  const gmCcmIds = role === 'GM' ? getAttachedGmCcmIds(user) : null;
  const where = role === 'ADMIN'
    ? {}
    : role === 'GM'
      ? (gmCcmIds?.length
        ? {
          OR: [
            { ccmId: { in: gmCcmIds } },
            { vehicles: { some: { ccmId: { in: gmCcmIds } } } },
          ],
        }
        : { id: 'no-access' })
      : role === 'CCM'
        ? {
          OR: [
            { ccmId: user?.ccmId || 'no-access' },
            { vehicles: { some: { ccmId: user?.ccmId || 'no-access' } } },
          ],
        }
        : role === 'CRE'
          ? creCustomerWhere(user)
          : { id: 'no-access' };
  const allocationWhere = role === 'ADMIN'
    ? {}
    : role === 'GM'
      ? gmCcmWhere(gmCcmIds)
      : role === 'CCM'
        ? { ccmId: user?.ccmId || 'no-access' }
        : role === 'CRE'
          ? { ccmId: user?.ccmId || 'no-access', creId: user?.id || 'no-access', status: 'assigned' }
          : { id: 'no-access' };
  return { role, where, allocationWhere };
}

function createCustomerBatchLoader(user, database = prisma, bounds = null) {
  const { where, allocationWhere } = customerReadScope(user);
  const vehicleWhere = customerVehicleScope(user);
  const visitWhere = workshopVisitVisibilityWhere(user);
  const loadCustomerBatch = (ids) => database.customer.findMany({
    where: { AND: [where, { id: { in: ids } }] },
    include: {
      vehicles: {
        where: bounds
          ? { AND: [vehicleWhere, { id: { in: bounds.vehicleIds } }] }
          : vehicleWhere,
        include: {
          physicalVehicle: {
            include: {
              workshopVisits: {
                where: bounds
                  ? { AND: [visitWhere, { id: { in: bounds.visitIds } }] }
                  : visitWhere,
                orderBy: latestWorkshopVisitOrderBy,
                select: {
                  id: true,
                  vehicleId: true,
                  repairOrderNo: true,
                  ccmId: true,
                  visitDate: true,
                  createdAt: true,
                  closingDate: true,
                  gpDate: true,
                  totalAmount: true,
                  importedDetails: true,
                },
              },
            },
          },
          allocations: {
            where: bounds
              ? { AND: [allocationWhere, { id: { in: bounds.allocationIds } }] }
              : allocationWhere,
            include: {
              cre: { select: { id: true, name: true, username: true } },
            },
          },
        },
      },
      visits: {
        where: bounds
          ? { AND: [visitWhere, { id: { in: bounds.visitIds } }] }
          : visitWhere,
        orderBy: latestWorkshopVisitOrderBy,
        select: {
          id: true,
          vehicleId: true,
          repairOrderNo: true,
          ccmId: true,
          visitDate: true,
          closingDate: true,
          gpDate: true,
          totalAmount: true,
          importedDetails: true,
        },
      },
    },
  });
  // Ordered relation loads are not chunked by Prisma, so a batch whose vehicles exceed the
  // bind-parameter limit is split in half and retried instead of failing the request.
  const loadCustomerBatchSafely = async (ids) => {
    try {
      return await loadCustomerBatch(ids);
    } catch (error) {
      if (error?.code !== 'P2029' || ids.length < 2) throw error;
      const middle = Math.ceil(ids.length / 2);
      return [
        ...await loadCustomerBatchSafely(ids.slice(0, middle)),
        ...await loadCustomerBatchSafely(ids.slice(middle)),
      ];
    }
  };
  return async (idChunk) => {
    const batch = await loadCustomerBatchSafely(idChunk);
    const position = new Map(idChunk.map((id, index) => [id, index]));
    return batch.sort((left, right) => position.get(left.id) - position.get(right.id));
  };
}

const SLIM_VISIT_FIELDS = ['id', 'vehicleId', 'repairOrderNo', 'ccmId', 'visitDate', 'createdAt', 'closingDate', 'gpDate', 'totalAmount'];

function slimVisit(visit) {
  return Object.fromEntries(SLIM_VISIT_FIELDS.map((field) => [field, visit[field]]));
}

// `detail` keeps the full repair-order history (importedDetails, dealer codes) for one customer;
// the list form drops it so large customer lists stay small in memory and on the wire.
async function serializeCustomerBatch(rows, { detail, database = prisma, dealerUserIds = null }) {
  const now = new Date();
  const historyVisits = detail
    ? rows.flatMap((customer) => [
      ...(customer.visits || []),
      ...(customer.vehicles || []).flatMap((vehicle) => vehicle.physicalVehicle?.workshopVisits || []),
    ])
    : [];
  const visitsWithDealerCodes = await addOriginatingDealerCodes(historyVisits, database, dealerUserIds);
  const dealerCodeByVisitId = new Map(visitsWithDealerCodes.map((visit) => [visit.id, visit]));

  return rows.map((customer) => {
      const allVisits = new Map((customer.visits || []).map((visit) => [
        visit.id,
        dealerCodeByVisitId.get(visit.id) || { ...visit, dealerCode: null },
      ]));
      for (const vehicle of customer.vehicles || []) {
        for (const visit of vehicle.physicalVehicle?.workshopVisits || []) {
          allVisits.set(visit.id, {
            ...(dealerCodeByVisitId.get(visit.id) || { ...visit, dealerCode: null }),
            vehicleId: vehicle.id,
          });
        }
      }
      const visits = [...allVisits.values()].sort((left, right) => {
        const dateDifference = (right.visitDate ? new Date(right.visitDate).getTime() : Number.NEGATIVE_INFINITY)
          - (left.visitDate ? new Date(left.visitDate).getTime() : Number.NEGATIVE_INFINITY);
        if (dateDifference) return dateDifference;
        const createdDifference = new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime();
        return createdDifference || String(right.id).localeCompare(String(left.id));
      });
      return {
        id: customer.id,
        name: customer.fullName,
        customerName: customer.fullName,
        mobile: usableMobileNumber(customer.mobileNumber) || importedMobileNumber(visits),
        ccmId: customer.ccmId,
        email: customer.email,
        address: customer.address || importedCustomerDetail(visits, ['address', 'addressLine', 'customerAddress']),
        city: customer.city || importedCustomerDetail(visits, ['city', 'customerCity']),
        pin: customer.pin || importedCustomerDetail(visits, ['pin', 'pinCode', 'customerPin']),
        vehicleCount: countActivePhysicalVehiclesInList(customer.vehicles),
        vehicles: (customer.vehicles || []).map(({ physicalVehicle, ...vehicle }) => ({
          ...vehicle,
          status: vehicle.deactivatedAt ? 'INACTIVE' : vehicle.status,
          transferStatus: vehicle.transferStatus || 'NOT_APPLICABLE',
          vehicleAgeMonths: getAgeInMonths(vehicle.saleDate, now),
          ...(detail ? {
            workshopVisits: (physicalVehicle?.workshopVisits || [])
              .map((visit) => dealerCodeByVisitId.get(visit.id) || { ...visit, dealerCode: null }),
          } : {}),
          freeServicesRemaining: countRemainingFreeServiceMilestones({
            saleDate: vehicle.saleDate,
            workshopVisits: physicalVehicle?.workshopVisits || [],
          }, now),
        })),
        visits: detail ? visits : visits.map(slimVisit),
      };
  });
}

function navigationProfileShape(customer) {
  const sorted = (values) => [...values].sort();
  return JSON.stringify({
    id: customer.id,
    visits: sorted((customer.visits || []).map(({ id }) => id)),
    vehicles: (customer.vehicles || []).map((vehicle) => ({
      id: vehicle.id,
      physicalVehicleId: vehicle.physicalVehicleId,
      allocations: (vehicle.allocations || []).map(({ id, creId, cre }) => ({
        id, creId, personnelId: cre?.id || null,
      })).sort((left, right) => left.id.localeCompare(right.id)),
      visits: sorted((vehicle.physicalVehicle?.workshopVisits || []).map(({ id }) => id)),
    })).sort((left, right) => left.id.localeCompare(right.id)),
  });
}

export async function discoverNavigationCustomerProfile(database, user, entry) {
  const [discovered] = await createCustomerBatchLoader(user, database)([entry.customerId]);
  if (!discovered || (entry.vehicleId
    && !discovered.vehicles.some(({ id }) => id === entry.vehicleId))) return null;

  const visits = [
    ...(discovered.visits || []),
    ...discovered.vehicles.flatMap((vehicle) => vehicle.physicalVehicle?.workshopVisits || []),
  ];
  const bounds = {
    vehicleIds: discovered.vehicles.map(({ id }) => id),
    allocationIds: discovered.vehicles.flatMap((vehicle) => vehicle.allocations.map(({ id }) => id)),
    visitIds: [...new Set(visits.map(({ id }) => id))],
  };
  const visitLinks = await database.workshopVisit.findMany({
    where: { id: { in: bounds.visitIds } },
    select: { id: true, customerId: true, vehicleId: true, physicalVehicleId: true, ccmId: true },
  });
  if (visitLinks.length !== bounds.visitIds.length) return null;
  const physicalIds = [...new Set([
    ...discovered.vehicles.map(({ physicalVehicleId }) => physicalVehicleId),
    ...visitLinks.map(({ physicalVehicleId }) => physicalVehicleId),
  ])];
  const role = normalizeRole(user.role);
  const ccmId = user.ccmId || 'no-access';
  const linkedVehicles = await database.vehicle.findMany({
    where: {
      OR: [
        { id: { in: bounds.vehicleIds } },
        { physicalVehicleId: { in: physicalIds }, ccmId },
      ],
    },
    select: {
      id: true, customerId: true, ccmId: true, physicalVehicleId: true,
      allocations: {
        where: { ccmId, creId: user.id, status: 'assigned' },
        select: { id: true },
      },
      masterCallListEntries: {
        where: { ccmId, ownerUserId: user.id },
        select: { id: true },
      },
    },
  });
  const witnessAllocationIds = linkedVehicles.flatMap(({ allocations }) => allocations.map(({ id }) => id));
  const witnessMasterIds = linkedVehicles.flatMap(({ masterCallListEntries }) => masterCallListEntries.map(({ id }) => id));
  const dealerUsers = await database.user.findMany({
    where: { role: 'CCM', ccmId: { in: [...new Set(visits.map(({ ccmId: id }) => id).filter(Boolean))] } },
    select: { id: true },
  });
  const dealerUserIds = dealerUsers.map(({ id }) => id);
  const personnelIds = discovered.vehicles.flatMap((vehicle) =>
    vehicle.allocations.map(({ creId }) => creId).filter(Boolean));

  return {
    entry,
    discovered,
    bounds,
    visitLinks,
    physicalIds,
    linkedVehicles,
    witnessAllocationIds,
    witnessMasterIds,
    dealerUserIds,
    personnelIds,
    ccmIds: [...new Set(linkedVehicles.map(({ ccmId }) => ccmId).filter(Boolean))],
  };
}

export async function revalidateNavigationCustomerProfile(database, user, plan) {
  if (!plan) return null;
  const {
    entry,
    discovered,
    bounds,
    visitLinks,
    linkedVehicles,
    witnessAllocationIds,
    witnessMasterIds,
    dealerUserIds,
  } = plan;
  const role = normalizeRole(user.role);
  const ccmId = user.ccmId || 'no-access';

  const currentVehicles = await database.vehicle.findMany({
    where: { id: { in: linkedVehicles.map(({ id }) => id) } },
    select: {
      id: true, customerId: true, ccmId: true, physicalVehicleId: true,
      allocations: {
        where: { id: { in: witnessAllocationIds }, ccmId, creId: user.id, status: 'assigned' },
        select: { id: true },
      },
      masterCallListEntries: {
        where: { id: { in: witnessMasterIds }, ccmId, ownerUserId: user.id },
        select: { id: true },
      },
    },
  });
  const currentVisitLinks = await database.workshopVisit.findMany({
    where: { id: { in: bounds.visitIds } },
  select: { id: true, customerId: true, vehicleId: true, physicalVehicleId: true, ccmId: true },
  });
  const linksById = new Map(currentVisitLinks.map((visit) => [visit.id, visit]));
  if (visitLinks.some((visit) => {
    const current = linksById.get(visit.id);
    return !current || current.customerId !== visit.customerId
      || current.vehicleId !== visit.vehicleId || current.physicalVehicleId !== visit.physicalVehicleId
      || current.ccmId !== visit.ccmId;
  })) return null;

  const [customer] = await createCustomerBatchLoader(user, database, bounds)([entry.customerId]);
  if (!customer || navigationProfileShape(customer) !== navigationProfileShape(discovered)) return null;
  const hasCreWitness = (vehicle) => Boolean(vehicle.allocations.length || vehicle.masterCallListEntries.length);
  const customerVehicles = currentVehicles.filter((vehicle) => vehicle.customerId === customer.id);
  if (role === 'CCM' && customer.ccmId !== ccmId && !customerVehicles.some((vehicle) => vehicle.ccmId === ccmId)) return null;
  if (role === 'CRE' && !customerVehicles.some((vehicle) => vehicle.ccmId === ccmId && hasCreWitness(vehicle))) return null;
  const vehicleById = new Map(currentVehicles.map((vehicle) => [vehicle.id, vehicle]));
  for (const vehicle of customer.vehicles) {
    const witness = vehicleById.get(vehicle.id);
    if (!witness || witness.customerId !== customer.id
      || witness.physicalVehicleId !== vehicle.physicalVehicleId
      || (role === 'CCM' && witness.ccmId !== ccmId)
      || (role === 'CRE' && !hasCreWitness(witness))) return null;
  }
  if (role === 'CCM' || role === 'CRE') {
    for (const visit of currentVisitLinks) {
      if (!currentVehicles.some((vehicle) => vehicle.physicalVehicleId === visit.physicalVehicleId
        && vehicle.ccmId === ccmId && (role === 'CCM' || hasCreWitness(vehicle)))) return null;
    }
  }
  const [profile] = await serializeCustomerBatch([customer], { detail: true, database, dealerUserIds });
  return profile;
}

export async function loadNavigationCustomerProfile(database, user, entry) {
  const plan = await discoverNavigationCustomerProfile(database, user, entry);
  if (!plan) return null;
  await lockNavigationRows(database, 'users', [...plan.dealerUserIds, ...plan.personnelIds]);
  await lockNavigationRows(database, 'physical_vehicles', plan.physicalIds);
  await lockNavigationRows(database, 'allocations', [...plan.bounds.allocationIds, ...plan.witnessAllocationIds]);
  await lockNavigationRows(database, 'customers', [entry.customerId]);
  await lockNavigationRows(database, 'master_call_lists', plan.witnessMasterIds);
  await lockNavigationRows(database, 'vehicles', plan.linkedVehicles.map(({ id }) => id));
  await lockNavigationRows(database, 'workshop_visits', plan.bounds.visitIds);
  return revalidateNavigationCustomerProfile(database, user, plan);
}

function customersForbidden(req, res) {
  if (normalizeRole(req.user?.role) !== 'FREE_SERVICE_CRE') return false;
  res.status(403).json({ message: 'Customer records are not available to the Free-Service CRE role.' });
  return true;
}

const CUSTOMER_SEARCH_MAX_LENGTH = 200;

function customerVehicleScope(user) {
  const role = normalizeRole(user?.role);
  if (role === 'GM') return gmCcmWhere(getAttachedGmCcmIds(user));
  if (role === 'CCM') return { ccmId: ccmIdFilter(getCcmPartitionIds(user)) };
  if (role === 'CRE') return creVehicleWhere(user);
  return {};
}

export async function hasAccessibleNavigationCustomer(user, entry, database = prisma) {
  if (normalizeRole(user?.role) === 'FREE_SERVICE_CRE') return false;
  const { where } = customerReadScope(user);
  const customer = await database.customer.findFirst({
    where: {
      AND: [
        where,
        { id: entry.customerId },
        ...(entry.vehicleId ? [{ vehicles: { some: { AND: [customerVehicleScope(user), { id: entry.vehicleId }] } } }] : []),
      ],
    },
    select: { id: true },
  });
  return Boolean(customer);
}

// Case-insensitive contains match in PostgreSQL. Vehicle fields only match the vehicles the caller may see.
function customerSearchWhere(search, user) {
  if (!search) return null;
  const contains = { contains: search, mode: 'insensitive' };
  return {
    OR: [
      { fullName: contains },
      { mobileNumber: contains },
      { customerCode: contains },
      {
        vehicles: {
          some: {
            AND: [
              customerVehicleScope(user),
              { OR: [{ vin: contains }, { registrationNumber: contains }, { model: contains }] },
            ],
          },
        },
      },
    ],
  };
}

const CUSTOMER_LIST_ORDER = [{ createdAt: 'desc' }, { id: 'desc' }];

// Light projection for selection controls: no visit history, only the fields a picker shows.
async function loadCustomerPickerPage(user, where, pagination) {
  const [rows, total] = await Promise.all([
    prisma.customer.findMany({
      where,
      orderBy: CUSTOMER_LIST_ORDER,
      skip: pagination.offset,
      take: pagination.limit,
      select: {
        id: true,
        fullName: true,
        mobileNumber: true,
        ccmId: true,
        vehicles: {
          where: customerVehicleScope(user),
          select: {
            id: true,
            vin: true,
            model: true,
            registrationNumber: true,
            ccmId: true,
            status: true,
            deactivatedAt: true,
            transferStatus: true,
            physicalVehicleId: true,
          },
        },
      },
    }),
    prisma.customer.count({ where }),
  ]);
  return {
    customers: rows.map(({ mobileNumber, vehicles, ...customer }) => ({
      ...customer,
      name: customer.fullName,
      customerName: customer.fullName,
      mobile: usableMobileNumber(mobileNumber),
      vehicleCount: countActivePhysicalVehiclesInList(vehicles),
      vehicles: vehicles.map(({ physicalVehicle: _pv, ...vehicle }) => vehicle),
    })),
    total,
  };
}

export async function getCustomers(req, res) {
  if (customersForbidden(req, res)) return undefined;
  const query = req.query || {};
  const pagination = Object.hasOwn(query, 'limit') || Object.hasOwn(query, 'offset') ? parsePagination(query) : null;
  if (pagination?.error) return res.status(400).json({ message: pagination.error });
  const search = String(query.search || '').trim();
  if (search.length > CUSTOMER_SEARCH_MAX_LENGTH) {
    return res.status(400).json({ message: `search must be ${CUSTOMER_SEARCH_MAX_LENGTH} characters or fewer.` });
  }
  const picker = query.fields === 'picker';
  if (query.fields !== undefined && !picker) return res.status(400).json({ message: 'fields must be picker.' });
  if (picker && !pagination) return res.status(400).json({ message: 'The picker projection requires limit and offset.' });

  const { where: scopeWhere } = customerReadScope(req.user);
  const searchWhere = customerSearchWhere(search, req.user);
  const where = searchWhere ? { AND: [scopeWhere, searchWhere] } : scopeWhere;

  if (picker) {
    const { customers, total } = await loadCustomerPickerPage(req.user, where, pagination);
    return res.json({
      customers,
      total,
      limit: pagination.limit,
      offset: pagination.offset,
      hasMore: pagination.offset + customers.length < total,
    });
  }

  const logMemory = createCustomerMemoryLogger();
  logMemory('start');
  const loadBatch = createCustomerBatchLoader(req.user);
  let pageIds;
  let total;
  if (pagination) {
    [pageIds, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        select: { id: true },
        orderBy: CUSTOMER_LIST_ORDER,
        skip: pagination.offset,
        take: pagination.limit,
      }).then((rows) => rows.map((customer) => customer.id)),
      prisma.customer.count({ where }),
    ]);
  } else {
    pageIds = [...new Set((await prisma.customer.findMany({
      where,
      select: { id: true },
      orderBy: CUSTOMER_LIST_ORDER,
    })).map((customer) => customer.id))];
    total = pageIds.length;
  }
  logMemory('ids-loaded', { totalIds: total, pageIds: pageIds.length });

  const customers = [];
  let batchNumber = 0;
  for (const idChunk of splitIntoChunks(pageIds, CUSTOMER_QUERY_BATCH_SIZE)) {
    customers.push(...await serializeCustomerBatch(await loadBatch(idChunk), { detail: false }));
    batchNumber += 1;
    logMemory('batch-done', { batch: batchNumber, customers: customers.length });
  }
  logMemory('response-ready', { customers: customers.length });
  return res.json({
    customers,
    ...(pagination ? {
      total,
      limit: pagination.limit,
      offset: pagination.offset,
      hasMore: pagination.offset + pageIds.length < total,
    } : {}),
  });
}

export async function getCustomerById(req, res) {
  if (customersForbidden(req, res)) return undefined;
  const rows = await createCustomerBatchLoader(req.user)([String(req.params?.id || '')]);
  if (!rows.length) return res.status(404).json({ message: 'Customer not found.' });
  const [customer] = await serializeCustomerBatch(rows, { detail: true });
  return res.json({ customer });
}

const APPOINTMENT_STATUSES = new Set(['PENDING', 'CONFIRMED', 'RESCHEDULED', 'CANCELLED', 'NO_SHOW']);

function parseAppointmentDate(value) {
  if (value === undefined || value === '') return { value: undefined };
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? { error: true } : { value: parsed };
}

// Optional filters AND-ed onto the unchanged visibility scope, so they can only narrow results.
function appointmentFilterWhere(query = {}) {
  const from = parseAppointmentDate(query.from);
  const to = parseAppointmentDate(query.to);
  if (from.error || to.error) return { error: 'from and to must be valid dates.' };
  const clauses = [];
  if (from.value || to.value) {
    clauses.push({ scheduledAt: { ...(from.value ? { gte: from.value } : {}), ...(to.value ? { lt: to.value } : {}) } });
  }
  const status = String(query.status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (status) {
    if (!APPOINTMENT_STATUSES.has(status)) return { error: 'status is not a valid appointment status.' };
    clauses.push({ status });
  }
  const search = String(query.search || '').trim().slice(0, 200);
  if (search) {
    const contains = { contains: search, mode: 'insensitive' };
    clauses.push({
      OR: [
        { customerName: contains },
        { vehicleName: contains },
        { customer: { is: { fullName: contains } } },
        { vehicle: { is: { OR: [{ vin: contains }, { registrationNumber: contains }, { model: contains }] } } },
      ],
    });
  }
  return { clauses };
}

export async function getAppointments(req, res) {
  const pagination = parsePagination(req.query || {});
  if (pagination.error) return res.status(400).json({ message: pagination.error });
  const filters = appointmentFilterWhere(req.query || {});
  if (filters.error) return res.status(400).json({ message: filters.error });

  const visibility = appointmentVisibilityWhere(req.user);
  const where = filters.clauses.length ? { AND: [visibility, ...filters.clauses] } : visibility;
  const paged = pagination.hasPagination;
  const rangePaged = paged
    && (String(req.query?.from || '').trim() !== '' || String(req.query?.to || '').trim() !== '');
  let rows;
  let total = null;
  let rangeHasMore = false;
  if (rangePaged) {
    const fetched = await prisma.appointment.findMany({
      where,
      select: {
        id: true,
        customerId: true,
        customerName: true,
        vehicleId: true,
        vehicleName: true,
        scheduledAt: true,
        status: true,
        confirmationCall: true,
        ccmId: true,
        assigneeId: true,
        assigneeNameSnapshot: true,
        customer: { select: { fullName: true } },
        vehicle: { select: { model: true } },
        assignee: { select: { name: true } },
      },
      orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
      skip: pagination.offset,
      take: pagination.limit + 1,
    });
    rangeHasMore = fetched.length > pagination.limit;
    rows = fetched.slice(0, pagination.limit);
  } else {
    [rows, total] = await Promise.all([
      prisma.appointment.findMany({
        where,
        select: {
          id: true,
          customerId: true,
          customerName: true,
          vehicleId: true,
          vehicleName: true,
          scheduledAt: true,
          status: true,
          confirmationCall: true,
          ccmId: true,
          assigneeId: true,
          assigneeNameSnapshot: true,
          customer: { select: { fullName: true } },
          vehicle: { select: { model: true } },
          assignee: { select: { name: true } },
        },
        orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
        ...(paged ? { skip: pagination.offset, take: pagination.limit } : {}),
      }),
      paged ? prisma.appointment.count({ where }) : Promise.resolve(null),
    ]);
  }

  return res.json({
    ...(paged ? {
      total: rangePaged ? null : total,
      limit: pagination.limit,
      offset: pagination.offset,
      hasMore: rangePaged
        ? rangeHasMore
        : pagination.offset + rows.length < total,
    } : {}),
    appointments: rows.map((appointment) => ({
      id: appointment.id,
      customer: appointment.customer?.fullName || appointment.customerName,
      customerId: appointment.customerId,
      vehicle: appointment.vehicle?.model || appointment.vehicleName,
      vehicleId: appointment.vehicleId,
      scheduledAt: appointment.scheduledAt,
      time: new Date(appointment.scheduledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      date: new Date(appointment.scheduledAt).toISOString().slice(0, 10),
      status: appointment.status,
      confirmationCall: appointment.confirmationCall,
      ccmId: appointment.ccmId,
      assigneeId: appointment.assigneeId,
      assigneeName: appointment.assignee?.name || appointment.assigneeNameSnapshot || null,
    })),
  });
}
