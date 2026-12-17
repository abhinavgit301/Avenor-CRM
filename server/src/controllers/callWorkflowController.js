import { prisma } from '../config/prisma.js';
import { creCustomerWhere, creVehicleWhere, isVehicleAssignedToCre, workshopVisitVisibilityWhere } from '../utils/creAccess.js';
import { validateCallLogPayload, validateFollowUpPayload } from '../utils/workflowRules.js';
import { getCreCallCounts } from '../utils/callMetrics.js';
import {
  classifyWarrantyCase,
  classifyFreeServiceStatus,
  DAILY_TARGETS,
  freeServiceCustomerIdsForMonth,
  freeServiceCallStart,
  freeServiceExpiryDate,
  getServiceLifecycle,
  isAnsweredOutcome,
  isFreeServiceListVisible,
  resolveSaleDate,
  warrantyExpiryDate,
} from '../utils/serviceCalendar.js';
import { excludeIneligibleFreeServiceFollowUps, filterMilestoneCompletionByVisits, findMissedWarrantyCases, readFreeServiceMilestones } from '../utils/serviceLists.js';
import { getWorkshopTimezone, parseDateKey, workshopDayRange, workshopMonthOf, workshopMonthRange, workshopToday, zonedDateKey } from '../utils/workshopTime.js';
import { allowedServiceSources, canAccessServiceSource } from '../utils/creServicePermissions.js';
import { appointmentVisibilityWhere } from '../utils/appointmentAccess.js';
import { ccmIdFilter, getAttachedGmCcmIds, getCcmPartitionIds, resolveCcmScopeIds } from '../utils/gmScope.js';
import { scopeCacheInvalidation, withCachedResponse } from '../utils/callListCache.js';
import { appointmentConversionRatePercent } from '../utils/performanceMetrics.js';
import { addCallToAggregates } from '../utils/creCallAggregates.js';
import { readCreCallCounts, readCreDailyRows } from '../utils/creCallAggregateReaders.js';
import { describeSnapshot, invalidateSnapshotSourceWrite, isPerformanceAggregateMaintenanceEnabled, isPerformanceAggregatesEnabled } from '../utils/performanceSnapshotState.js';
import { signalSnapshotRefresh } from '../utils/performanceRefreshSignal.js';
import { traceSnapshotPhase } from '../utils/performanceSnapshotTrace.js';
import { getSnapshot, requestSnapshotRefresh } from '../services/performanceSnapshotService.js';
import { parsePagination } from '../utils/pagination.js';
import { createDateComponentMatcher, dateComponentRange, hasDateComponents, impossibleDateComponents, parseDateComponents } from '../utils/dateComponents.js';
import { attachLastCallsToRecords, classifyDueCohorts, countOverdueRecords, creDueWhere, getVisibilityWhere, loadCallListRecords } from './recordsController.js';
import { isServiceContactStatusEnabled, saveServiceContactStatus, serviceCohortKey, statusForServiceCall } from '../utils/serviceContactStatus.js';
import { createSnapshotLifecycleResolver, isSnapshotSlimCallListEnabled, isSnapshotStreamedCallListEnabled, loadSnapshotCallListRecords, summarizeSnapshotCallList } from '../utils/snapshotCallList.js';
import { classifyServiceDue } from '../utils/serviceDue.js';
import { lockCcmAllocationTeam } from '../utils/customerAllocation.js';
import { lockPhysicalVehicles } from '../utils/physicalVehicleMilestones.js';
import { lockCallableVehicle } from '../utils/deactivationEligibility.js';
import { traceDashboardPhase } from '../utils/dashboardTrace.js';
import { freeServiceCallStatus, warrantyDisplayCallsWhere } from '../utils/listCallStatus.js';
import { normalizeContactStatusLabel, VALID_CONTACT_STATUSES } from '../utils/masterCallListFilters.js';
import { readByIdBatches } from '../utils/readByIdBatches.js';
import { latestWorkshopVisitOrderBy } from '../utils/workshopVisitOrdering.js';
import { workflowVisibilityWhere } from './serviceListsController.js';
import { computeAppointmentTurnover, selectAppointmentTurnover } from '../utils/appointmentTurnover.js';

function normalizeRole(role) {
  const value = String(role || '').toUpperCase();
  if (value === 'ADMIN') return 'Admin';
  if (value === 'GM') return 'GM';
  if (value === 'CCM') return 'CCM';
  if (value === 'FREE_SERVICE_CRE' || value === 'FREE-SERVICE CRE') return 'FREE_SERVICE_CRE';
  return value;
}

const PERFORMANCE_CALLS_PAGE_SIZE = 25;

function parsePerformanceCallsPage(value) {
  const page = value === undefined ? 1 : Number(value);
  const skip = (page - 1) * PERFORMANCE_CALLS_PAGE_SIZE;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(skip)) {
    return { error: 'callsPage must be a positive safe integer.' };
  }
  return { page, pageSize: PERFORMANCE_CALLS_PAGE_SIZE, skip };
}

function performanceCallsPagination(page, total) {
  return {
    page: page.page,
    pageSize: page.pageSize,
    total,
    totalPages: Math.ceil(total / page.pageSize),
  };
}

function freeServiceCallScope(ccmId) {
  const teamCcmId = ccmId || 'no-access';
  return {
    ccmId: teamCcmId,
    OR: [
      { vehicleId: null, customer: { is: { ccmId: teamCcmId } } },
      { vehicle: { is: { ccmId: teamCcmId } } },
    ],
  };
}

async function findAccessibleCustomer(customerId, user, vehicleId = null, db = prisma) {
  const customer = await db.customer.findUnique({
    where: { id: customerId },
    include: {
      vehicles: {
        include: { allocations: true, masterCallListEntries: true },
      },
    },
  });

  if (!customer) return null;
  const role = normalizeRole(user?.role);
  if (role === 'Admin' || role === 'GM') return customer;
  if (role === 'CCM') {
    const ccmIds = getCcmPartitionIds(user);
    if (!ccmIds.length) return null;
    if (vehicleId) {
      return customer.vehicles.some((vehicle) => vehicle.id === vehicleId && ccmIds.includes(vehicle.ccmId))
        ? customer
        : null;
    }
    return ccmIds.includes(customer.ccmId) ? customer : null;
  }
  if (role !== 'CRE') return null;
  const independentOrWorkshopCre = Boolean(user?.workshopId);
  if (!independentOrWorkshopCre && !user?.ccmId) return null;
  if (!customer.vehicles.some((vehicle) => (
    (!vehicleId || vehicle.id === vehicleId)
      && (independentOrWorkshopCre || vehicle.ccmId === user.ccmId)
      && isVehicleAssignedToCre(vehicle, user)
  ))) return null;

  return customer;
}

export function callLogVisibility(user, customerId = '') {
  const role = normalizeRole(user?.role);
  let visibility;
  if (role === 'Admin' || role === 'GM') visibility = {};
  else if (role === 'CCM') {
    const ccmFilter = ccmIdFilter(getCcmPartitionIds(user));
    visibility = {
      ccmId: ccmFilter,
      OR: [
        { vehicleId: null, customer: { is: { ccmId: ccmFilter } } },
        { vehicle: { is: { ccmId: ccmFilter } } },
      ],
    };
  } else if (role === 'CRE') {
    const ccmId = user.ccmId || 'no-access';
    const hasWorkshop = Boolean(user?.workshopId);
    visibility = {
      ...(hasWorkshop ? {} : { ccmId }),
      assignedToId: user.id,
      customer: { is: creCustomerWhere(user) },
      callSource: { in: allowedServiceSources(user) },
      AND: [{
        OR: [
          { vehicleId: null },
          { vehicle: { is: { ...(hasWorkshop ? {} : { ccmId }), ...creVehicleWhere(user) } } },
        ],
      }],
    };
  } else {
    visibility = { id: 'no-access' };
  }

  return { ...visibility, ...(customerId ? { customerId } : {}) };
}

export function followUpVisibility(user) {
  const role = normalizeRole(user?.role);
  if (role === 'Admin') return {};
  if (role === 'GM') {
    const ccmIds = getAttachedGmCcmIds(user);
    if (!ccmIds?.length) return { id: 'no-access' };
    return {
      ccmId: { in: ccmIds },
      OR: [
        { vehicleId: null, customer: { is: { ccmId: { in: ccmIds } } } },
        { vehicle: { is: { ccmId: { in: ccmIds } } } },
      ],
    };
  }
  if (role === 'CCM') {
    const ccmFilter = ccmIdFilter(getCcmPartitionIds(user));
    return {
      ccmId: ccmFilter,
      OR: [
        { vehicleId: null, customer: { is: { ccmId: ccmFilter } } },
        { vehicle: { is: { ccmId: ccmFilter } } },
      ],
    };
  }

  if (role !== 'CRE') return { id: 'no-access' };
  const ccmId = user.ccmId || 'no-access';
  const hasWorkshop = Boolean(user?.workshopId);
  return {
    ...(hasWorkshop ? {} : { ccmId }),
    customer: { is: creCustomerWhere(user) },
    source: { in: allowedServiceSources(user) },
    AND: [{
      OR: [
        { vehicleId: null },
        { vehicle: { is: { ...(hasWorkshop ? {} : { ccmId }), ...creVehicleWhere(user) } } },
      ],
    }],
  };
}

async function loadVisibleVehicleHistory(vehicle, user, db = prisma) {
  if (!vehicle?.physicalVehicleId) return [];
  return db.workshopVisit.findMany({
    where: {
      physicalVehicleId: vehicle.physicalVehicleId,
      ...workshopVisitVisibilityWhere(user),
    },
    select: { id: true, visitDate: true, importedDetails: true },
  });
}

async function isFreeServiceVehicleEligible(vehicle, user, milestone = null) {
  if (!vehicle?.physicalVehicleId) return false;
  const visits = await loadVisibleVehicleHistory(vehicle, user);
  const lifecycle = getServiceLifecycle({ saleDate: vehicle.saleDate, workshopVisits: visits });
  if (lifecycle.phase !== 'free') return false;
  if (milestone && lifecycle.completedMilestones.includes(milestone.milestone)) {
    return false;
  }
  return true;
}

async function profileFreeServiceMilestone(transaction, vehicle, user, now) {
  const currentVehicle = await transaction.vehicle.findUnique({
    where: { id: vehicle.id },
    select: { id: true, physicalVehicleId: true, saleDate: true },
  });
  if (!currentVehicle?.physicalVehicleId) return null;
  const visits = await loadVisibleVehicleHistory(currentVehicle, user, transaction);
  const record = { vehicleId: currentVehicle.id, saleDate: currentVehicle.saleDate, workshopVisits: visits };
  const saleDate = resolveSaleDate(record, now);
  if (!saleDate || getServiceLifecycle(record, now).phase !== 'free') return null;
  const milestones = await readFreeServiceMilestones([{
    id: currentVehicle.id, physicalVehicleId: currentVehicle.physicalVehicleId, saleDate, workshopVisits: visits,
  }], transaction, now);
  const visible = filterMilestoneCompletionByVisits(milestones, [{ ...record, saleDate }])
    .filter((milestone) => milestone.status === 'pending'
      && isFreeServiceListVisible(milestone.dueDate, workshopToday(now)));
  if (visible.length > 1) return { error: 'Multiple Free Service milestones are active for this vehicle. Use the Free Service list to select the correct milestone.' };
  if (!visible.length) return null;
  const milestone = visible[0];
  if (milestone.id !== `navigation:${currentVehicle.id}:${milestone.milestone}`) return milestone.id;
  const created = await transaction.freeServiceMilestone.upsert({
    where: { vehicleId_milestone: { vehicleId: currentVehicle.id, milestone: milestone.milestone } },
    create: {
      vehicleId: currentVehicle.id,
      physicalVehicleId: currentVehicle.physicalVehicleId,
      milestone: milestone.milestone,
      dueDate: milestone.dueDate,
    },
    update: {},
    select: { id: true },
  });
  return created.id;
}

async function validateAlreadyServicedContext(transaction, { customerId, vehicle, ccmId, user, callOrigin, originRecordId, milestoneId, expectedCohortKey }) {
  await lockCcmAllocationTeam(transaction, ccmId);
  await lockPhysicalVehicles(transaction, [vehicle.physicalVehicleId]);
  const customer = await findAccessibleCustomer(customerId, user, vehicle.id, transaction);
  const currentVehicle = customer?.vehicles.find((entry) => entry.id === vehicle.id);
  if (!currentVehicle || currentVehicle.ccmId !== ccmId || currentVehicle.physicalVehicleId !== vehicle.physicalVehicleId) {
    return { error: 'Vehicle ownership or assignment changed. Reload the list and try again.' };
  }
  if (callOrigin !== 'PROFILE') {
    const role = normalizeRole(user.role);
    const scope = callOrigin === 'MASTER' || role === 'CCM'
      ? getVisibilityWhere(user)
      : creDueWhere(user.id, user.ccmId);
    const record = await transaction.masterCallList.findFirst({
      where: { AND: [scope, { id: originRecordId, vehicleId: vehicle.id, ccmId }] },
      select: { id: true },
    });
    if (!record) return { error: 'The originating list entry is no longer available. Reload the list and try again.' };
  }

  const now = new Date();
  const visits = await loadVisibleVehicleHistory(currentVehicle, user, transaction);
  const lifecycle = getServiceLifecycle({ saleDate: currentVehicle.saleDate, workshopVisits: visits }, now);
  const window = classifyServiceDue(lifecycle.referenceDate, now);
  const cohortKey = serviceCohortKey(window, now);
  if (callOrigin === 'SIX_MONTH' || callOrigin === 'ONE_YEAR') {
    const requiredWindow = callOrigin === 'SIX_MONTH' ? '6m' : '1y';
    if (window !== requiredWindow || expectedCohortKey !== cohortKey) {
      return { error: 'The service cohort has changed. Reload the list and try again.' };
    }
  }
  let milestone = null;
  if (callOrigin === 'FREE_SERVICE') {
    milestone = await transaction.freeServiceMilestone.findUnique({
      where: { id: milestoneId },
      select: { id: true, vehicleId: true, milestone: true, dueDate: true },
    });
    if (!milestone || milestone.vehicleId !== vehicle.id || lifecycle.phase !== 'free'
      || lifecycle.completedMilestones.includes(milestone.milestone)
      || !isFreeServiceListVisible(milestone.dueDate, workshopToday(now))) {
      return { error: 'The Free Service milestone is no longer eligible. Reload the list and try again.' };
    }
  }
  return { now, cohortKey, milestone };
}

export async function listCallLogs(req, res) {
  const customerId = String(req.query?.customerId || '').trim();
  const callLogs = await prisma.callLog.findMany({
    where: callLogVisibility(req.user, customerId),
    include: {
      customer: { select: { id: true, fullName: true, mobileNumber: true } },
      vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
      creator: { select: { id: true, name: true } },
      assignee: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'desc' },
    ...(!customerId ? { take: 200 } : {}),
  });

  return res.json({
    callLogs: callLogs.map((callLog) => ({
      ...callLog,
      creator: callLog.creator || (callLog.createdByIdSnapshot
        ? { id: callLog.createdByIdSnapshot, name: callLog.createdByNameSnapshot }
        : null),
      assignee: callLog.assignee || (callLog.assignedToIdSnapshot
        ? { id: callLog.assignedToIdSnapshot, name: callLog.assignedToNameSnapshot }
        : null),
    })),
  });
}

export async function getFreeServicePerformanceSummary(req, res) {
  const role = normalizeRole(req.user?.role);
  if (role !== 'FREE_SERVICE_CRE' && role !== 'CCM') {
    return res.status(403).json({ message: 'Not permitted.' });
  }

  const year = Number(req.query.year);
  const month = Number(req.query.month);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || year < 2000 || year > 2100) {
    return res.status(400).json({ message: 'A valid year and month are required.' });
  }
  const performanceDateKey = String(req.query.date || workshopDayRange().dateKey);
  const requestedDay = parseDateKey(performanceDateKey);
  const performanceRange = String(req.query.range || 'day');
  if (!requestedDay || performanceDateKey > workshopDayRange().dateKey
    || !['day', 'month'].includes(performanceRange)
    || requestedDay.dateKey.slice(0, 7) !== `${year}-${String(month).padStart(2, '0')}`) {
    return res.status(400).json({ message: 'date must be a valid workshop date no later than today.' });
  }

  let target;
  let workshopPartitionIds = [];
  if (role === 'CCM') {
    const userId = String(req.query.creId || '').trim();
    if (!userId) return res.status(400).json({ message: 'creId is required for a CCM to view performance.' });
    workshopPartitionIds = req.user.workshopId
      ? await resolveCcmScopeIds(req.user)
      : (req.user.ccmId ? [req.user.ccmId] : []);
    const targetWhere = req.user.workshopId
      ? {
        id: userId,
        role: 'FREE_SERVICE_CRE',
        OR: [
          ...(workshopPartitionIds.length
            ? [{ ccmId: { in: workshopPartitionIds }, OR: [{ workshopId: null }, { workshopId: req.user.workshopId }] }]
            : []),
          { ccmId: null, workshopId: req.user.workshopId },
        ],
      }
      : { id: userId, role: 'FREE_SERVICE_CRE', ccmId: req.user.ccmId };
    target = await prisma.user.findFirst({
      where: targetWhere,
      select: { id: true, name: true, ccmId: true, workshopId: true },
    });
    if (!target) return res.status(404).json({ message: 'Free-Service CRE not found in your team.' });
  } else {
    target = { id: req.user.id, name: req.user.name, ccmId: req.user.ccmId, workshopId: req.user.workshopId || null };
    if (!target.ccmId && target.workshopId) {
      workshopPartitionIds = await resolveCcmScopeIds({ role: 'CCM', workshopId: target.workshopId });
    }
  }

  const monthRange = workshopMonthRange(year, month);
  if (monthRange.start > workshopDayRange().start) {
    return res.status(400).json({ message: 'Performance is not available for a future month.' });
  }
  const { start, end } = monthRange;
  const selectedRange = performanceRange === 'month' ? monthRange : requestedDay;
  const respondFreeService = ({ dailyRows, callsThisMonth, selectedActivity, recentCalls, snapshot }) => res.json({
    user: { id: target.id, name: target.name, role: 'FREE_SERVICE_CRE' },
    performanceDate: performanceDateKey,
    performanceRange,
    dailyTargets: {
      callsMade: { actual: selectedActivity.callsMade, target: DAILY_TARGETS.callsMade },
      callsPickedUp: { actual: selectedActivity.callsPickedUp, target: DAILY_TARGETS.callsPickedUp },
    },
    callsThisMonth,
    dailyPerformance: dailyRows,
    recentCalls,
    ...(snapshot ? { snapshot } : {}),
  });
  const teamCallScope = target.ccmId
    ? freeServiceCallScope(target.ccmId)
    : freeServiceCallScope(ccmIdFilter(workshopPartitionIds));
  const recentCallsQuery = {
    where: {
      ...teamCallScope,
      createdById: target.id,
      callSource: 'FREE_SERVICE',
      createdAt: { gte: selectedRange.start, lt: selectedRange.end },
    },
    include: {
      customer: { select: { id: true, fullName: true, mobileNumber: true } },
      vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
    },
    orderBy: { createdAt: 'desc' },
    ...(performanceRange === 'day' ? { take: 6 } : {}),
  };

  // Daily activity is immediate; this endpoint's month total is its persisted snapshot-tier metric.
  if (isPerformanceAggregatesEnabled() && target.ccmId) {
    const snapshotKey = {
      creId: target.id,
      ccmId: target.ccmId,
      year,
      month,
      viewer: 'FREE_SERVICE_CRE',
    };
    const [dailyRows, recentCalls, snapshotRow] = await Promise.all([
      readCreDailyRows({
        userId: target.id, ccmId: target.ccmId, kind: 'TEAM', callSource: 'FREE_SERVICE', start, end,
      }),
      prisma.callLog.findMany(recentCallsQuery),
      getSnapshot(snapshotKey),
    ]);
    const selectedRows = performanceRange === 'month'
      ? dailyRows
      : dailyRows.filter((row) => row.date === performanceDateKey);
    const now = new Date();
    const snapshot = describeSnapshot(snapshotRow, { now, isCurrentMonth: true });
    if (['pending', 'dirty', 'stale'].includes(snapshot.status)) requestSnapshotRefresh(snapshotKey);
    return respondFreeService({
      dailyRows,
      callsThisMonth: snapshotRow?.computedAt ? snapshotRow.callsThisMonth : null,
      selectedActivity: {
        callsMade: selectedRows.reduce((sum, row) => sum + row.callsMade, 0),
        callsPickedUp: selectedRows.reduce((sum, row) => sum + row.callsPickedUp, 0),
      },
      recentCalls,
      snapshot,
    });
  }
  const calls = await prisma.callLog.findMany({
    where: {
      ...teamCallScope,
      createdById: target.id,
      callSource: 'FREE_SERVICE',
      createdAt: { gte: start, lt: end },
    },
    select: { outcome: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  const dailyRows = new Map();
  for (const call of calls) {
    const date = zonedDateKey(call.createdAt);
    const row = dailyRows.get(date) || { date, callsMade: 0, callsPickedUp: 0 };
    row.callsMade += 1;
    if (isAnsweredOutcome(call.outcome)) row.callsPickedUp += 1;
    dailyRows.set(date, row);
  }

  const selectedCounts = await getCreCallCounts({
    creIds: [target.id],
    start: selectedRange.start,
    end: selectedRange.end,
    callSources: ['FREE_SERVICE'],
    ccmId: target.ccmId || 'no-access',
    scopeWhere: teamCallScope,
  });
  const selectedActivity = selectedCounts.get(target.id) || { callsMade: 0, callsPickedUp: 0 };
  const recentCalls = await prisma.callLog.findMany({
    where: {
      ...teamCallScope,
      createdById: target.id,
      callSource: 'FREE_SERVICE',
      createdAt: { gte: selectedRange.start, lt: selectedRange.end },
    },
    include: {
      customer: { select: { id: true, fullName: true, mobileNumber: true } },
      vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
    },
    orderBy: { createdAt: 'desc' },
    ...(performanceRange === 'day' ? { take: 6 } : {}),
  });
  return res.json({
    user: { id: target.id, name: target.name, role: 'FREE_SERVICE_CRE' },
    performanceDate: performanceDateKey,
    performanceRange,
    dailyTargets: {
      callsMade: { actual: selectedActivity.callsMade, target: DAILY_TARGETS.callsMade },
      callsPickedUp: { actual: selectedActivity.callsPickedUp, target: DAILY_TARGETS.callsPickedUp },
    },
    callsThisMonth: calls.length,
    dailyPerformance: [...dailyRows.values()],
    recentCalls,
  });
}

export async function computeFreeServiceCrePerformanceMetrics({ targetCre, year, month, now = new Date(), db = prisma, trace }) {
  const { start, end } = workshopMonthRange(year, month);
  const ccmId = targetCre.ccmId || 'no-access';
  const callsThisMonth = await traceSnapshotPhase(trace, 'free_service_call_count', () => db.callLog.count({
    where: {
      ...freeServiceCallScope(ccmId),
      createdById: targetCre.id,
      callSource: 'FREE_SERVICE',
      createdAt: { gte: start, lt: end },
    },
  }));
  const current = workshopMonthOf(now);
  const isCurrentMonth = current.year === year && current.month === month;
  return {
    callsThisMonth,
    asOf: isCurrentMonth ? now : new Date(end.getTime() - 1),
  };
}

const cachedCrePerformanceSummary = withCachedResponse('performance-cre', loadCrePerformanceSummary, { kind: 'workflow' });

// Snapshot-tier metrics for one CRE and month, calculated with the same rules as the live summary above.
// The snapshot refresh job calls this, so a stored snapshot always equals what the live path would return.
// `viewer` is the role of the person looking at the CRE: a CCM sees every service category enabled, while a
// CRE viewer is evaluated with the CRE's own (default-off) Free Service and Warranty flags, as the live path does.
export async function computeCrePerformanceMetrics({ targetCre, viewer, year, month, now = new Date(), trace, db = prisma, deferClassification = false, includeAppointmentTurnover = false }) {
  const slimCallList = isSnapshotSlimCallListEnabled();
  const streamedCallList = isSnapshotStreamedCallListEnabled();
  const targetUser = {
    id: targetCre.id,
    role: 'CRE',
    ccmId: targetCre.ccmId,
    freeServiceEnabled: viewer === 'CCM' || targetCre.freeServiceEnabled === true,
    warrantyEnabled: viewer === 'CCM' || targetCre.warrantyEnabled === true,
  };
  const { start: monthStart, end: monthEnd } = workshopMonthRange(year, month);
  const current = workshopMonthOf(now);
  const isCurrentMonth = current.year === year && current.month === month;
  const asOf = isCurrentMonth ? now : new Date(monthEnd.getTime() - 1);

  const latestMonthlyImport = await traceSnapshotPhase(trace, 'latest_import', () => db.monthlyCustomerDataImport.findFirst({
    where: {
      status: 'completed',
      addedRows: { gt: 0 },
      dataset: { is: { ccmId: targetCre.ccmId, year, month } },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  }));
  const cycleStart = latestMonthlyImport && latestMonthlyImport.createdAt > monthStart ? latestMonthlyImport.createdAt : monthStart;

  const callVisibility = callLogVisibility(targetUser);
  const ordinaryCallSources = allowedServiceSources(targetUser).filter((source) => source !== 'WARRANTY');
  const monthFilter = {
    ...callVisibility,
    callSource: { in: ordinaryCallSources },
    createdAt: { gte: cycleStart, lt: monthEnd },
  };
  const dueWhere = creDueWhere(targetCre.id, targetCre.ccmId);
  const ccmScope = targetCre.ccmId || 'no-access';
  const ownedVehicleScope = {
    ccmId: ccmScope,
    customer: { is: creCustomerWhere(targetUser) },
    AND: [{ OR: [{ vehicleId: null }, { vehicle: { is: { ccmId: ccmScope, ...creVehicleWhere(targetUser) } } }] }],
  };
  const pendingFollowUpWhere = await excludeIneligibleFreeServiceFollowUps({
    ...followUpVisibility(targetUser),
    status: 'pending',
  }, targetUser, db);
  const resolveLifecycle = slimCallList ? createSnapshotLifecycleResolver() : undefined;

  const [callsThisMonth, customersReached, callListResult, pendingFollowUps, appointmentsSetThisMonth, missedWarrantyCases, lifetimeCalls, lifetimeAppointments, appointmentTurnover] = await Promise.all([
    traceSnapshotPhase(trace, 'monthly_calls', () => db.callLog.count({ where: monthFilter })),
    traceSnapshotPhase(trace, 'customers_reached', () => db.callLog.groupBy({ by: ['customerId'], where: monthFilter })),
    traceSnapshotPhase(trace, 'call_list', () => (
      streamedCallList
        ? summarizeSnapshotCallList(dueWhere, now, targetUser, {
          year, month, asOf, includeFreeService: canAccessServiceSource(targetUser, 'FREE_SERVICE'), snapshotTrace: trace, db,
        })
        : slimCallList
        ? loadSnapshotCallListRecords(dueWhere, now, targetUser, { snapshotTrace: trace, db, resolveLifecycle, eligibilityAsOf: asOf })
        : loadCallListRecords(dueWhere, now, targetUser, {
          snapshotTrace: trace, db, includeUpcomingAppointments: false, eligibilityAsOf: asOf,
        })
    )),
    traceSnapshotPhase(trace, 'pending_followups', () => db.followUp.count({ where: pendingFollowUpWhere })),
    traceSnapshotPhase(trace, 'monthly_appointments', () => db.callLog.count({ where: { ...monthFilter, outcome: 'APPOINTMENT_SET' } })),
    traceSnapshotPhase(trace, 'missed_warranty', () => canAccessServiceSource(targetUser, 'WARRANTY')
      ? findMissedWarrantyCases({
        scope: dueWhere,
        vehicleScope: viewer === 'CCM'
          ? { ccmId: ccmScope }
          : { ccmId: ccmScope, ...creVehicleWhere(targetUser) },
        callScope: callVisibility,
        year,
        month,
        now,
        eligibilityAsOf: asOf,
        db,
      })
      : Promise.resolve([])),
    traceSnapshotPhase(trace, 'lifetime_calls', () => db.callLog.count({
      where: {
        createdById: targetCre.id,
        callSource: { in: allowedServiceSources(targetUser) },
        ...ownedVehicleScope,
      },
    })),
    traceSnapshotPhase(trace, 'lifetime_appointments', () => db.appointment.count({ where: appointmentVisibilityWhere(targetUser) })),
    includeAppointmentTurnover
      ? traceSnapshotPhase(trace, 'appointment_turnover', () => computeAppointmentTurnover({
        db, creId: targetCre.id, ccmId: targetCre.ccmId, year, month, now,
      }))
      : Promise.resolve(null),
  ]);

  const finish = async () => {
    const metrics = await traceSnapshotPhase(trace, 'classification', () => {
      if (streamedCallList) return callListResult;
      const classified = classifyDueCohorts(callListResult, asOf, resolveLifecycle);
      const freeIds = canAccessServiceSource(targetUser, 'FREE_SERVICE')
        ? freeServiceCustomerIdsForMonth(callListResult, year, month, asOf, resolveLifecycle)
        : new Set();
      return {
        assignedWorkload: new Set([
          ...classified.oneYear.map((record) => record.customerId),
          ...classified.sixMonth.map((record) => record.customerId),
          ...freeIds,
        ].filter(Boolean)).size,
        dueServicesCount: countOverdueRecords(callListResult, now),
        oneYearCustomers: new Set(classified.oneYear.map((record) => record.customerId)).size,
        sixMonthCustomers: new Set(classified.sixMonth.map((record) => record.customerId)).size,
        freeService: canAccessServiceSource(targetUser, 'FREE_SERVICE') ? freeIds.size : null,
      };
    });
    const assignedCustomerCount = metrics.assignedWorkload;

    return {
      asOf,
      cycleStartedAt: cycleStart,
      callsThisMonth,
      assignedCustomerCount,
      pendingFollowUps,
      dueServicesCount: metrics.dueServicesCount,
      missedWarrantyCount: canAccessServiceSource(targetUser, 'WARRANTY') ? missedWarrantyCases.length : null,
      details: {
        ...(appointmentTurnover ? { appointmentTurnover } : {}),
        lifetimeCalls,
        lifetimeAppointments,
        appointmentConversionRatePercent: appointmentConversionRatePercent(lifetimeAppointments, lifetimeCalls),
        customersReachedThisMonth: customersReached.length,
        assignedBreakdown: {
          oneYear: metrics.oneYearCustomers,
          sixMonth: metrics.sixMonthCustomers,
          freeService: metrics.freeService,
        },
        customerReachPercent: assignedCustomerCount
          ? Math.min(100, Math.round((customersReached.length / assignedCustomerCount) * 100))
          : 0,
        appointmentsSetThisMonth,
      },
    };
  };
  return deferClassification ? finish : finish();
}

// The key carries user, role, CCM and the full query (including creId for a CCM), so one CRE's view is
// never served for another.
export function getCrePerformanceSummary(req, res) {
  const role = normalizeRole(req.user?.role);
  if (role !== 'CRE' && role !== 'CCM') return res.status(403).json({ message: 'Not permitted.' });
  return cachedCrePerformanceSummary(req, res);
}

function turnoverFromSnapshot(row, key, { now, performanceRange, performanceDateKey }) {
  const turnover = selectAppointmentTurnover(row, {
    year: key.year, month: key.month, range: performanceRange, date: performanceDateKey, now,
  });
  if (!row || turnover.status === 'pending' || turnover.isStale) {
    requestSnapshotRefresh(key, {
      outdatedComputedAt: row?.status === 'ok' ? row.computedAt : null,
    });
  }
  return turnover;
}

function addUtcDays(dateKey, days) {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function summarizeHeatmapDays(dayMap, startDateKey, endDateKey) {
  const days = [];
  let totalCalls = 0;
  let activeDays = 0;
  let maxStreak = 0;
  let runningStreak = 0;
  let totalWindowDays = 0;

  for (let cursor = startDateKey; cursor <= endDateKey; cursor = addUtcDays(cursor, 1)) {
    totalWindowDays += 1;
    const entry = dayMap.get(cursor);
    if (entry && entry.calls > 0) {
      days.push({ date: cursor, calls: entry.calls, pickedUp: entry.pickedUp });
      totalCalls += entry.calls;
      activeDays += 1;
      runningStreak += 1;
      if (runningStreak > maxStreak) maxStreak = runningStreak;
    } else {
      runningStreak = 0;
    }
  }

  let currentStreak = 0;
  const streakAnchor = (dayMap.get(endDateKey)?.calls || 0) > 0 ? endDateKey : addUtcDays(endDateKey, -1);
  for (let cursor = streakAnchor; cursor >= startDateKey; cursor = addUtcDays(cursor, -1)) {
    if ((dayMap.get(cursor)?.calls || 0) > 0) currentStreak += 1;
    else break;
  }

  return {
    startDate: startDateKey,
    endDate: endDateKey,
    totalCalls,
    activeDays,
    avgCallsPerActiveDay: activeDays ? Math.round((totalCalls / activeDays) * 10) / 10 : 0,
    avgCallsPerDay: totalWindowDays ? Math.round((totalCalls / totalWindowDays) * 10) / 10 : 0,
    maxStreak,
    currentStreak,
    days,
  };
}

async function loadCreActivityHeatmap({ targetCre, callVisibility, ordinaryCallSources, year, now, useAggregates }) {
  const currentYear = workshopMonthOf(now).year;
  const endDateKey = year < currentYear ? `${year}-12-31` : workshopDayRange(now).dateKey;
  const startDateKey = year < currentYear ? `${year}-01-01` : addUtcDays(endDateKey, -364);
  const dayMap = new Map();

  try {
    if (useAggregates && targetCre.ccmId && typeof prisma.creCallDaily?.findMany === 'function') {
      const rows = await prisma.creCallDaily.findMany({
        where: {
          userId: targetCre.id,
          ccmId: targetCre.ccmId,
          scopeKind: 'OWNED',
          callSource: { in: ordinaryCallSources },
          calls: { gt: 0 },
          workshopDate: {
            gte: new Date(`${startDateKey}T00:00:00.000Z`),
            lte: new Date(`${endDateKey}T00:00:00.000Z`),
          },
        },
        select: { workshopDate: true, calls: true, answeredCalls: true },
        orderBy: { workshopDate: 'asc' },
      });
      for (const row of rows || []) {
        const key = row.workshopDate instanceof Date
          ? row.workshopDate.toISOString().slice(0, 10)
          : String(row.workshopDate).slice(0, 10);
        const existing = dayMap.get(key) || { calls: 0, pickedUp: 0 };
        existing.calls += row.calls || 0;
        existing.pickedUp += row.answeredCalls || 0;
        dayMap.set(key, existing);
      }
    } else if (typeof prisma.callLog?.findMany === 'function') {
      const rangeStart = parseDateKey(startDateKey).start;
      const rangeEnd = parseDateKey(endDateKey).end;
      const calls = await prisma.callLog.findMany({
        where: {
          ...callVisibility,
          callSource: { in: ordinaryCallSources },
          createdAt: { gte: rangeStart, lt: rangeEnd },
        },
        select: { createdAt: true, outcome: true },
      });
      for (const call of calls || []) {
        if (!call?.createdAt) continue;
        const key = zonedDateKey(call.createdAt);
        const existing = dayMap.get(key) || { calls: 0, pickedUp: 0 };
        existing.calls += 1;
        if (isAnsweredOutcome(call.outcome)) existing.pickedUp += 1;
        dayMap.set(key, existing);
      }
    }
  } catch (error) {
    console.error('Activity heatmap query failed:', error);
  }

  return summarizeHeatmapDays(dayMap, startDateKey, endDateKey);
}

// Feature-flagged read path. Today's call activity comes from the transactional counters and never depends on a
// snapshot. The remaining fields come from the persisted snapshot; this path never recalculates them inline.
// A missing snapshot is queued for refresh and reported as "pending" with null values.
async function buildAggregatedCreSummary({
  role, targetCre, targetUser, year, month, now, isCurrentMonth, performanceDateKey, performanceRange, selectedRange, callsPage,
}) {
  const ccmId = targetCre.ccmId;
  const callVisibility = callLogVisibility(targetUser);
  const ordinaryCallSources = allowedServiceSources(targetUser).filter((source) => source !== 'WARRANTY');
  const key = { creId: targetCre.id, ccmId, year, month, viewer: role === 'CCM' ? 'CCM' : 'CRE' };

  const recentCallsWhere = {
    ...callVisibility,
    callSource: { in: ordinaryCallSources },
    createdAt: { gte: selectedRange.start, lt: selectedRange.end },
  };
  const [periodCounts, recentCalls, recentCallsTotal, row, activityHeatmap] = await Promise.all([
    readCreCallCounts({
      userId: targetCre.id, ccmId, kind: 'OWNED', callSources: ordinaryCallSources, start: selectedRange.start, end: selectedRange.end,
    }),
    prisma.callLog.findMany({
      where: recentCallsWhere,
      include: {
        customer: { select: { id: true, fullName: true, mobileNumber: true } },
        vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(performanceRange === 'month'
        ? { skip: callsPage.skip, take: callsPage.pageSize }
        : { take: 6 }),
    }),
    performanceRange === 'month' ? prisma.callLog.count({ where: recentCallsWhere }) : Promise.resolve(null),
    getSnapshot(key),
    loadCreActivityHeatmap({ targetCre, callVisibility, ordinaryCallSources, year, now, useAggregates: true }),
  ]);

  const snapshot = describeSnapshot(row, { now, isCurrentMonth });
  const hasValues = Boolean(row?.computedAt);
  const details = (hasValues && row.details) || {};
  const pick = (value) => (hasValues ? value : null);
  const appointmentTurnover = turnoverFromSnapshot(row, key, { now, performanceRange, performanceDateKey });

  return {
    cre: { id: targetCre.id, name: targetCre.name },
    period: { year, month, isCurrentMonth },
    performanceDate: performanceDateKey,
    performanceRange,
    callsToday: periodCounts.callsMade,
    dailyTargets: {
      callsMade: { actual: periodCounts.callsMade, target: DAILY_TARGETS.callsMade },
      callsPickedUp: { actual: periodCounts.callsPickedUp, target: DAILY_TARGETS.callsPickedUp },
    },
    callsThisMonth: pick(row?.callsThisMonth),
    lifetimeCalls: pick(details.lifetimeCalls),
    lifetimeAppointments: pick(details.lifetimeAppointments),
    appointmentConversionRatePercent: pick(details.appointmentConversionRatePercent),
    appointmentTurnover,
    customersReachedThisMonth: pick(details.customersReachedThisMonth),
    assignedCustomerCount: pick(row?.assignedCustomerCount),
    assignedBreakdown: hasValues
      ? details.assignedBreakdown
      : { oneYear: null, sixMonth: null, freeService: null },
    customerReachPercent: pick(details.customerReachPercent),
    pendingFollowUps: pick(row?.pendingFollowUps),
    appointmentsSetThisMonth: pick(details.appointmentsSetThisMonth),
    dueServicesCount: pick(row?.dueServicesCount),
    missedWarrantyCount: pick(row?.missedWarrantyCount),
    cycleStartedAt: hasValues ? row.cycleStartedAt : null,
    recentCalls,
    recentCallsPagination: performanceRange === 'month'
      ? performanceCallsPagination(callsPage, recentCallsTotal)
      : null,
    activityHeatmap,
    snapshot,
  };
}

async function loadCrePerformanceSummary(req, res) {
  const role = normalizeRole(req.user?.role);
  if (role !== 'CRE' && role !== 'CCM') return res.status(403).json({ message: 'Not permitted.' });

  const year = Number(req.query.year);
  const month = Number(req.query.month);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || year < 2000 || year > 2100) {
    return res.status(400).json({ message: 'A valid year and month are required.' });
  }
  const performanceDateKey = String(req.query.date || workshopDayRange().dateKey);
  const requestedDay = parseDateKey(performanceDateKey);
  const performanceRange = String(req.query.range || 'day');
  if (!requestedDay || performanceDateKey > workshopDayRange().dateKey
    || !['day', 'month'].includes(performanceRange)
    || requestedDay.dateKey.slice(0, 7) !== `${year}-${String(month).padStart(2, '0')}`) {
    return res.status(400).json({ message: 'date must be a valid workshop date no later than today.' });
  }
  const callsPage = parsePerformanceCallsPage(req.query.callsPage);
  if (callsPage.error) return res.status(400).json({ message: callsPage.error });

  let targetCre;
  if (role === 'CCM') {
    const creId = String(req.query.creId || '').trim();
    if (!creId) return res.status(400).json({ message: 'creId is required for a CCM to view a CRE\'s performance.' });
    const workshopPartitionIds = req.user.workshopId
      ? await resolveCcmScopeIds(req.user)
      : (req.user.ccmId ? [req.user.ccmId] : []);
    const creWhere = req.user.workshopId
      ? {
        id: creId,
        role: 'CRE',
        OR: [
          ...(workshopPartitionIds.length
            ? [{ ccmId: { in: workshopPartitionIds }, OR: [{ workshopId: null }, { workshopId: req.user.workshopId }] }]
            : []),
          { ccmId: null, workshopId: req.user.workshopId },
        ],
      }
      : { id: creId, role: 'CRE', ccmId: req.user.ccmId };
    targetCre = await prisma.user.findFirst({
      where: creWhere,
      select: { id: true, name: true, ccmId: true, workshopId: true },
    });
    if (!targetCre) return res.status(404).json({ message: 'CRE not found in your team.' });
  } else {
    targetCre = {
      id: req.user.id,
      name: req.user.name,
      ccmId: req.user.ccmId,
      workshopId: req.user.workshopId || null,
      freeServiceEnabled: req.user.freeServiceEnabled === true,
      warrantyEnabled: req.user.warrantyEnabled === true,
    };
  }
  // Reuses the CRE-shaped visibility helpers for whichever CRE is being viewed, whether that is
  // the signed-in CRE or, for a CCM, one of their team members.
  const targetUser = {
    id: targetCre.id,
    role: 'CRE',
    ccmId: targetCre.ccmId,
    workshopId: targetCre.workshopId || req.user.workshopId || null,
    freeServiceEnabled: role === 'CCM' || targetCre.freeServiceEnabled === true,
    warrantyEnabled: role === 'CCM' || targetCre.warrantyEnabled === true,
  };

  const now = new Date();
  const { start: monthStart, end: monthEnd } = workshopMonthRange(year, month);
  if (monthStart > workshopDayRange(now).start) {
    return res.status(400).json({ message: 'Performance is not available for a future month.' });
  }
  const selectedRange = performanceRange === 'month'
    ? { start: monthStart, end: monthEnd }
    : requestedDay;
  const current = workshopMonthOf(now);
  const isCurrentMonth = current.year === year && current.month === month;
  // Historical months are classified using only the service history that existed by their end,
  // so a past month's figures never change if a later repair order is imported today.
  const asOf = isCurrentMonth ? now : new Date(monthEnd.getTime() - 1);

  if (isPerformanceAggregatesEnabled() && targetCre.ccmId) {
    return res.json(await buildAggregatedCreSummary({
      role, targetCre, targetUser, year, month, now, isCurrentMonth, performanceDateKey, performanceRange, selectedRange, callsPage,
    }));
  }

  const turnoverKey = { creId: targetCre.id, ccmId: targetCre.ccmId, year, month, viewer: role === 'CCM' ? 'CCM' : 'CRE' };
  const turnoverPromise = isPerformanceAggregateMaintenanceEnabled() && targetCre.ccmId
    ? getSnapshot(turnoverKey)
      .then((row) => turnoverFromSnapshot(row, turnoverKey, { now, performanceRange, performanceDateKey }))
      .catch((error) => {
        console.error('Appointment turnover snapshot could not be read:', error);
        return { status: 'failed' };
      })
    : Promise.resolve({ status: 'unavailable' });

  const latestMonthlyImport = await prisma.monthlyCustomerDataImport.findFirst({
    where: {
      status: 'completed',
      addedRows: { gt: 0 },
      dataset: { is: { ccmId: targetCre.ccmId, year, month } },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const cycleStart = latestMonthlyImport && latestMonthlyImport.createdAt > monthStart ? latestMonthlyImport.createdAt : monthStart;

  const callVisibility = callLogVisibility(targetUser);
  const followUpVisibilityFilter = followUpVisibility(targetUser);
  // Warranty calls are separate from ordinary activity; CRE metrics honor category access.
  const ordinaryCallSources = allowedServiceSources(targetUser).filter((source) => source !== 'WARRANTY');
  const monthFilter = {
    ...callVisibility,
    callSource: { in: ordinaryCallSources },
    createdAt: { gte: cycleStart, lt: monthEnd },
  };
  const recentCallsWhere = {
    ...callVisibility,
    callSource: { in: ordinaryCallSources },
    createdAt: { gte: selectedRange.start, lt: selectedRange.end },
  };
  const dueWhere = creDueWhere(targetCre.id, targetCre.ccmId);
  const pendingFollowUpWhere = await excludeIneligibleFreeServiceFollowUps({
    ...followUpVisibilityFilter,
    status: 'pending',
  }, targetUser);

  const [callsThisMonth, customersReachedThisMonth, scopedRecords, pendingFollowUps, appointmentsSetThisMonth, recentCalls, recentCallsTotal, selectedCounts, missedWarrantyCases, lifetimeCalls, lifetimeAppointments, appointmentTurnover, activityHeatmap] = await Promise.all([
    prisma.callLog.count({ where: monthFilter }),
    prisma.callLog.groupBy({ by: ['customerId'], where: monthFilter }),
    loadCallListRecords(dueWhere, now, targetUser, { includeUpcomingAppointments: false }),
    prisma.followUp.count({ where: pendingFollowUpWhere }),
    prisma.callLog.count({ where: { ...monthFilter, outcome: 'APPOINTMENT_SET' } }),
    prisma.callLog.findMany({
      where: recentCallsWhere,
      include: {
        customer: { select: { id: true, fullName: true, mobileNumber: true } },
        vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(performanceRange === 'month'
        ? { skip: callsPage.skip, take: callsPage.pageSize }
        : { take: 6 }),
    }),
    performanceRange === 'month' ? prisma.callLog.count({ where: recentCallsWhere }) : Promise.resolve(null),
    getCreCallCounts({
      creIds: [targetCre.id],
      start: selectedRange.start,
      end: selectedRange.end,
      callSources: ordinaryCallSources,
      ccmId: targetCre.ccmId || 'no-access',
      scopeWhere: {
        ccmId: targetCre.ccmId || 'no-access',
        customer: { is: creCustomerWhere(targetUser) },
        AND: [{
          OR: [
            { vehicleId: null },
            { vehicle: { is: { ccmId: targetCre.ccmId || 'no-access', ...creVehicleWhere(targetUser) } } },
          ],
        }],
      },
    }),
    canAccessServiceSource(targetUser, 'WARRANTY')
      ? findMissedWarrantyCases({
        scope: dueWhere,
        vehicleScope: role === 'CCM'
          ? { ccmId: targetCre.ccmId || 'no-access' }
          : { ccmId: targetCre.ccmId || 'no-access', ...creVehicleWhere(targetUser) },
        callScope: callVisibility,
        year,
        month,
        now,
      })
      : Promise.resolve([]),
    prisma.callLog.count({
      where: {
        ccmId: targetCre.ccmId || 'no-access',
        createdById: targetCre.id,
        callSource: { in: allowedServiceSources(targetUser) },
        customer: { is: creCustomerWhere(targetUser) },
        AND: [{
          OR: [
            { vehicleId: null },
            { vehicle: { is: { ccmId: targetCre.ccmId || 'no-access', ...creVehicleWhere(targetUser) } } },
          ],
        }],
      },
    }),
    // Count each persisted appointment row once, including cancelled appointments. Deleted rows
    // are intentionally absent, matching the appointment system's existing hard-delete behavior.
    prisma.appointment.count({ where: appointmentVisibilityWhere(targetUser) }),
    turnoverPromise,
    loadCreActivityHeatmap({ targetCre, callVisibility, ordinaryCallSources, year, now, useAggregates: false }),
  ]);

  // Assigned workload is the unique customers across the month's 1-Year Due, 6-Month Due and Free Service
  // lists. Warranty customers are excluded, and repeat calls to one customer never inflate it.
  const cohorts = classifyDueCohorts(scopedRecords, asOf);
  const freeServiceIds = canAccessServiceSource(targetUser, 'FREE_SERVICE')
    ? freeServiceCustomerIdsForMonth(scopedRecords, year, month, asOf)
    : new Set();
  const workloadCustomerIds = new Set([
    ...cohorts.oneYear.map((record) => record.customerId),
    ...cohorts.sixMonth.map((record) => record.customerId),
    ...freeServiceIds,
  ].filter(Boolean));
  const assignedCustomerCount = workloadCustomerIds.size;
  const dueServicesCount = countOverdueRecords(scopedRecords, now);
  const periodCounts = selectedCounts.get(targetCre.id) || { callsMade: 0, callsPickedUp: 0 };

  return res.json({
    cre: { id: targetCre.id, name: targetCre.name },
    period: { year, month, isCurrentMonth },
    performanceDate: performanceDateKey,
    performanceRange,
    callsToday: periodCounts.callsMade,
    dailyTargets: {
      callsMade: { actual: periodCounts.callsMade, target: DAILY_TARGETS.callsMade },
      callsPickedUp: { actual: periodCounts.callsPickedUp, target: DAILY_TARGETS.callsPickedUp },
    },
    callsThisMonth,
    lifetimeCalls,
    lifetimeAppointments,
    appointmentConversionRatePercent: appointmentConversionRatePercent(lifetimeAppointments, lifetimeCalls),
    appointmentTurnover,
    customersReachedThisMonth: customersReachedThisMonth.length,
    assignedCustomerCount,
    assignedBreakdown: {
      oneYear: new Set(cohorts.oneYear.map((record) => record.customerId)).size,
      sixMonth: new Set(cohorts.sixMonth.map((record) => record.customerId)).size,
      freeService: canAccessServiceSource(targetUser, 'FREE_SERVICE') ? freeServiceIds.size : null,
    },
    customerReachPercent: assignedCustomerCount
      ? Math.min(100, Math.round((customersReachedThisMonth.length / assignedCustomerCount) * 100))
      : 0,
    pendingFollowUps,
    appointmentsSetThisMonth,
    dueServicesCount,
    missedWarrantyCount: canAccessServiceSource(targetUser, 'WARRANTY') ? missedWarrantyCases.length : null,
    cycleStartedAt: cycleStart,
    recentCalls,
    recentCallsPagination: performanceRange === 'month'
      ? performanceCallsPagination(callsPage, recentCallsTotal)
      : null,
    activityHeatmap,
  });
}

export async function applyCallFollowUpTransition(transaction, { open, followUpAt, customerId, callSource, creId, data }) {
  let followUp = null;
  if (followUpAt) {
    if (open.length) {
      const sameDay = zonedDateKey(open[0].followUpAt) === zonedDateKey(followUpAt);
      const duplicates = open.slice(1).map((entry) => entry.id);
      if (sameDay) {
        followUp = await transaction.followUp.update({ where: { id: open[0].id }, data });
      } else {
        await transaction.followUp.update({ where: { id: open[0].id }, data: { status: 'rescheduled' } });
        followUp = await transaction.followUp.create({ data: { customerId, source: callSource, creId, ...data } });
      }
      if (duplicates.length) await transaction.followUp.updateMany({ where: { id: { in: duplicates } }, data: { status: 'completed' } });
    } else {
      followUp = await transaction.followUp.create({ data: { customerId, source: callSource, creId, ...data } });
    }
  } else if (open.length) {
    await transaction.followUp.updateMany({ where: { id: { in: open.map((entry) => entry.id) } }, data: { status: 'completed' } });
  }
  return followUp;
}

export async function createCallLog(req, res) {
  const validation = validateCallLogPayload(req.body);
  if (validation.error) return res.status(400).json({ message: validation.error });

  const { customerId, vehicleId, outcome, callSource, milestoneId, notes, followUpAt, callOrigin, originRecordId, expectedCohortKey } = validation.value;
  if (!canAccessServiceSource(req.user, callSource)) {
    return res.status(403).json({ message: 'You do not have permission to log calls for this service category.' });
  }
  const customer = await findAccessibleCustomer(customerId, req.user, vehicleId);
  if (!customer) return res.status(404).json({ message: 'Customer not found.' });

  let vehicle = null;
  if (vehicleId) {
    vehicle = customer.vehicles.find((entry) => entry.id === vehicleId);
    if (!vehicle) return res.status(400).json({ message: 'Vehicle does not belong to this customer.' });
    if (!vehicle.ccmId
      || (['CCM', 'CRE'].includes(normalizeRole(req.user.role))
        && (!req.user.ccmId || vehicle.ccmId !== req.user.ccmId))) {
      return res.status(404).json({ message: 'Customer not found.' });
    }
    if (normalizeRole(req.user.role) === 'CRE' && !isVehicleAssignedToCre(vehicle, req.user)) {
      return res.status(404).json({ message: 'Customer not found.' });
    }
  }

  const ccmId = vehicle?.ccmId || customer.ccmId || null;
  if (['CCM', 'CRE'].includes(normalizeRole(req.user.role))
    && (!req.user.ccmId || ccmId !== req.user.ccmId)) {
    return res.status(404).json({ message: 'Customer not found.' });
  }

  if (milestoneId) {
    const milestone = await prisma.freeServiceMilestone.findUnique({
      where: { id: milestoneId },
      select: { vehicleId: true, milestone: true, dueDate: true, status: true },
    });
    if (!milestone || milestone.vehicleId !== vehicleId) {
      return res.status(400).json({ message: 'Free-service milestone does not belong to this vehicle.' });
    }
    if (callSource === 'FREE_SERVICE' && !await isFreeServiceVehicleEligible(vehicle, req.user, milestone)) {
      return res.status(409).json({ message: 'Vehicle is no longer eligible for Free Service.' });
    }
  }

  const creId = normalizeRole(req.user.role) === 'CRE' ? req.user.id : null;

  const result = await prisma.$transaction(async (transaction) => {
    if (vehicle && !await lockCallableVehicle(transaction, vehicle)) {
      return { error: 'Vehicle is no longer active. Reload the list and try again.' };
    }
    const context = outcome === 'ALREADY_SERVICED'
      ? await validateAlreadyServicedContext(transaction, { customerId, vehicle, ccmId, user: req.user, callOrigin, originRecordId, milestoneId, expectedCohortKey })
      : null;
    if (context?.error) return context;
    const profileMilestone = callOrigin === 'PROFILE' && callSource === 'SERVICE' && vehicle
      ? await profileFreeServiceMilestone(transaction, vehicle, req.user, context?.now || new Date())
      : null;
    if (profileMilestone?.error) return profileMilestone;
    const callLog = await transaction.callLog.create({
      data: {
        customerId,
        vehicleId,
        ccmId,
        outcome,
        callSource,
        callOrigin: callOrigin === 'PROFILE' ? 'PROFILE' : null,
        milestoneId: profileMilestone || milestoneId,
        notes,
        followUpAt,
        createdById: req.user.id,
        assignedToId: creId,
      },
      include: {
        customer: { select: { id: true, fullName: true, mobileNumber: true } },
        vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true } },
      },
    });
    await addCallToAggregates(transaction, callLog);

    // Follow-ups are isolated per list (Service, Free Service, Warranty). A new call settles this
    // customer's open follow-up in the same list: it is rescheduled in place when the call sets a new
    // date, and otherwise completed so the customer leaves the queue. Other lists are untouched.
    const openWhere = {
      ...followUpVisibility(req.user),
      customerId,
      ccmId: ccmId || 'no-access',
      source: callSource,
      status: 'pending',
      ...(milestoneId ? { milestoneId } : {}),
      ...(vehicleId ? { OR: [{ vehicleId }, { vehicleId: null }] } : {}),
    };
    const open = await transaction.followUp.findMany({ where: openWhere, orderBy: { createdAt: 'asc' } });

    const data = { followUpAt, category: outcome, notes, vehicleId, ccmId, milestoneId };
    const followUp = await applyCallFollowUpTransition(transaction, { open, followUpAt, customerId, callSource, creId, data });

    const serviceStatus = statusForServiceCall(outcome, followUpAt);
    if ((isServiceContactStatusEnabled() || outcome === 'ALREADY_SERVICED' || callOrigin === 'PROFILE')
      && callSource === 'SERVICE' && vehicleId && serviceStatus) {
      await saveServiceContactStatus(transaction, {
        vehicleId, ccmId, user: req.user, status: serviceStatus,
        profileOrigin: callOrigin === 'PROFILE',
        profileOnly: !isServiceContactStatusEnabled() && outcome !== 'ALREADY_SERVICED',
        ...(context ? { now: context.now } : {}),
      });
    }
    if (context) {
      await transaction.auditLog.create({
        data: {
          userId: req.user.id,
          userIdSnapshot: req.user.id,
          userNameSnapshot: req.user.name || null,
          userUsernameSnapshot: req.user.username || null,
          entityType: 'CallLog',
          entityId: callLog.id,
          action: 'ALREADY_SERVICED',
          details: JSON.stringify({
            callOrigin,
            originRecordId,
            vehicleId,
            ccmId,
            cohortKey: callOrigin === 'FREE_SERVICE' ? null : context.cohortKey,
            milestoneId: context.milestone?.id || null,
            milestone: context.milestone?.milestone || null,
            createdAt: callLog.createdAt,
          }),
        },
      });
    }
    await invalidateSnapshotSourceWrite(transaction, { ccmIds: [ccmId] });
    return { callLog, followUp };
  });

  if (result.error) return res.status(409).json({ message: result.error });
  signalSnapshotRefresh();
  scopeCacheInvalidation(res, {
    ccmIds: [ccmId],
    ...((isServiceContactStatusEnabled() || outcome === 'ALREADY_SERVICED' || callOrigin === 'PROFILE') && callSource === 'SERVICE' && vehicleId
      ? {} : { kinds: ['workflow'] }),
  });
  return res.status(201).json(result);
}

const FOLLOW_UP_INCLUDE = {
  customer: { select: { id: true, fullName: true, mobileNumber: true } },
  vehicle: { select: { id: true, vin: true, model: true, registrationNumber: true, saleDate: true, physicalVehicleId: true } },
  cre: { select: { id: true, name: true } },
  milestone: { select: { id: true, milestone: true, dueDate: true } },
};

function includeFormerFollowUpCre(followUp) {
  const withCre = followUp.cre || !followUp.creIdSnapshot ? followUp : {
    ...followUp,
    cre: {
      id: followUp.creIdSnapshot,
      name: followUp.creNameSnapshot,
      username: followUp.creUsernameSnapshot,
    },
  };
  const saleDate = followUp.vehicle?.saleDate;
  const dueDate = followUp.milestone?.dueDate;
  return {
    ...withCre,
    ...(followUp.source === 'FREE_SERVICE' && dueDate ? {
      expiryDate: freeServiceExpiryDate(dueDate),
      graceStatus: classifyFreeServiceStatus(dueDate, workshopToday()),
    } : {}),
    ...(followUp.source === 'WARRANTY' && saleDate ? {
      warrantyExpiryDate: warrantyExpiryDate(saleDate),
    } : {}),
  };
}

async function addServiceRecordsToFollowUps(followUps, user, db) {
  const serviceFollowUps = followUps.filter((followUp) => followUp.source === 'SERVICE');
  const vehicleIds = [...new Set(serviceFollowUps.map((followUp) => followUp.vehicleId).filter(Boolean))];
  if (!vehicleIds.length) return followUps;

  const role = normalizeRole(user?.role);
  const scope = role === 'CCM'
    ? getVisibilityWhere(user)
    : role === 'CRE'
      ? creDueWhere(user?.id, user?.ccmId)
      : role === 'Admin' || role === 'GM'
        ? {}
        : { id: 'no-access' };
  const records = await loadCallListRecords({
    AND: [scope, { vehicleId: { in: vehicleIds } }],
  }, new Date(), user, { db, includeUpcomingAppointments: false, includeProfileCallStatus: true });
  await attachLastCallsToRecords(records, user, db);
  const recordsByVehicleId = new Map(records.map((record) => [record.vehicleId, {
    vehicleId: record.vehicleId,
    vehicleAgeMonths: record.vehicleAgeMonths,
    type: record.type,
    dueDate: record.dueDate,
    status: record.status,
    lastCall: record.lastCall || null,
    scheduledAppointment: record.scheduledAppointment,
    assigneeName: record.assigneeName,
    assigneeId: record.assigneeId,
    model: record.model,
    vin: record.vin,
    registrationNumber: record.registrationNumber,
  }]));
  return followUps.map((followUp) => (
    followUp.source === 'SERVICE'
      ? { ...followUp, serviceRecord: recordsByVehicleId.get(followUp.vehicleId) || null }
      : followUp
  ));
}

function parseFollowUpDate(value) {
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3])
    ? date
    : null;
}

function makeDateRange(from, to) {
  if (!from && !to) return null;
  return {
    ...(from ? { gte: from } : {}),
    ...(to ? { lt: new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1) } : {}),
  };
}

function firstSaleDateWithWarrantyExpiryOnOrAfter(targetDate) {
  let date = new Date(targetDate.getFullYear() - 3, targetDate.getMonth(), targetDate.getDate());
  while (warrantyExpiryDate(date) < targetDate) date.setDate(date.getDate() + 1);
  while (true) {
    const previous = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1);
    if (warrantyExpiryDate(previous) < targetDate) break;
    date = previous;
  }
  return date;
}

function firstFreeServiceDueDateWithExpiryOnOrAfter(targetDate) {
  let date = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate());
  date.setMonth(date.getMonth() - 3);
  while (freeServiceExpiryDate(date) < targetDate) date.setDate(date.getDate() + 1);
  while (true) {
    const previous = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1);
    if (freeServiceExpiryDate(previous) < targetDate) break;
    date = previous;
  }
  return date;
}

function warrantySaleDateRange(expiryRange) {
  const from = expiryRange.gte
    ? firstSaleDateWithWarrantyExpiryOnOrAfter(expiryRange.gte)
    : undefined;
  const to = expiryRange.lt
    ? firstSaleDateWithWarrantyExpiryOnOrAfter(expiryRange.lt)
    : undefined;
  return { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) };
}

async function addWarrantyContactStatus(followUps, user, now = new Date(), db = prisma) {
  followUps = await addFollowUpSaleDates(followUps, user, db, now);
  const vehicleIds = [...new Set(followUps.map((followUp) => followUp.vehicleId).filter(Boolean))];
  const calls = vehicleIds.length
    ? await readByIdBatches(vehicleIds, (ids) => db.callLog.findMany({
      where: warrantyDisplayCallsWhere(workflowVisibilityWhere(user), ids),
      select: { vehicleId: true, outcome: true, callSource: true, callOrigin: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }))
    : [];
  const callsByVehicle = new Map();
  for (const call of calls) callsByVehicle.set(call.vehicleId, [...(callsByVehicle.get(call.vehicleId) || []), call]);
  const timeZone = getWorkshopTimezone();
  return followUps.map((followUp) => {
    const expiryDate = followUp.vehicle?.saleDate ? warrantyExpiryDate(followUp.vehicle.saleDate) : null;
    const contacted = expiryDate && classifyWarrantyCase({
      expiryDate,
      calls: callsByVehicle.get(followUp.vehicleId) || [],
      now,
      timeZone,
      includeProfileCalls: true,
    }).contacted;
    const last = callsByVehicle.get(followUp.vehicleId)?.[0];
    return {
      ...includeFormerFollowUpCre(followUp),
      contactStatus: contacted ? 'Contacted' : 'Not contacted',
      lastCall: last ? { createdAt: last.createdAt, outcome: last.outcome } : null,
    };
  });
}

async function addFreeServiceCallStatus(followUps, user, db) {
  followUps = await addFollowUpSaleDates(followUps, user, db);
  const milestoneIds = [...new Set(followUps.map((followUp) => followUp.milestoneId).filter(Boolean))];
  const visibility = workflowVisibilityWhere(user);
  const calls = await readByIdBatches(milestoneIds, (ids) => db.callLog.findMany({
    where: {
      ...visibility,
      milestoneId: { in: ids },
      AND: [...(visibility.AND || []), { callSource: { in: ['FREE_SERVICE', 'SERVICE'] } }],
    },
    select: { vehicleId: true, milestoneId: true, outcome: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  }));
  const callsByMilestone = new Map();
  for (const call of calls) {
    const key = `${call.vehicleId}\u0000${call.milestoneId}`;
    if (!callsByMilestone.has(key)) callsByMilestone.set(key, []);
    callsByMilestone.get(key).push(call);
  }
  return followUps.map((followUp) => ({
    ...includeFormerFollowUpCre(followUp),
    callingStartDate: followUp.milestone?.dueDate ? freeServiceCallStart(followUp.milestone.dueDate) : null,
    ...freeServiceCallStatus(callsByMilestone.get(`${followUp.vehicleId}\u0000${followUp.milestoneId}`) || []),
  }));
}

async function addFollowUpSaleDates(followUps, user, db, now = new Date()) {
  const physicalIds = [...new Set(followUps
    .filter((followUp) => followUp.vehicle?.physicalVehicleId && !followUp.vehicle.saleDate)
    .map((followUp) => followUp.vehicle.physicalVehicleId))];
  if (!physicalIds.length) return followUps;
  const visits = await readByIdBatches(physicalIds, (ids) => db.workshopVisit.findMany({
    where: { ...workshopVisitVisibilityWhere(user), physicalVehicleId: { in: ids } },
    select: { physicalVehicleId: true, importedDetails: true },
    orderBy: latestWorkshopVisitOrderBy,
  }));
  const byPhysical = new Map();
  for (const visit of visits) {
    if (!byPhysical.has(visit.physicalVehicleId)) byPhysical.set(visit.physicalVehicleId, []);
    byPhysical.get(visit.physicalVehicleId).push(visit);
  }
  return followUps.map((followUp) => {
    const vehicle = followUp.vehicle;
    if (!vehicle?.physicalVehicleId || vehicle.saleDate) return followUp;
    const saleDate = resolveSaleDate({ workshopVisits: byPhysical.get(vehicle.physicalVehicleId) || [] }, now);
    return saleDate ? { ...followUp, vehicle: { ...vehicle, saleDate } } : followUp;
  });
}

function followUpQueueContactStatus(followUp, source) {
  if (followUp?.status === 'rescheduled') return 'Follow-up';
  let raw = 'Not contacted';
  if (source === 'WARRANTY') raw = followUp.contactStatus || 'Not contacted';
  else if (source === 'FREE_SERVICE') raw = followUp.callStatus || 'Not contacted';
  else raw = followUp.serviceRecord?.status || 'pending';
  const label = normalizeContactStatusLabel(raw);
  return label === 'Follow-up' ? 'Not contacted' : label;
}

async function listFollowUpsByContactStatus(where, user, source, contactStatus, includeServiceRecords, pagination, db = prisma) {
  const limit = pagination.hasPagination ? pagination.limit : 200;
  const offset = pagination.hasPagination ? pagination.offset : 0;
  const orderBy = [{ followUpAt: 'asc' }, { id: 'asc' }];
  const now = new Date();
  const records = [];
  let total = 0;
  let scanned = 0;
  const batchSize = 100;

  while (true) {
    const batch = await db.followUp.findMany({
      where,
      include: FOLLOW_UP_INCLUDE,
      orderBy,
      skip: scanned,
      take: batchSize,
    });
    if (!batch.length) break;
    let enriched = source === 'WARRANTY'
      ? await addWarrantyContactStatus(batch, user, now, db)
      : source === 'FREE_SERVICE' && includeServiceRecords
        ? await addFreeServiceCallStatus(batch, user, db)
        : batch.map(includeFormerFollowUpCre);
    if (includeServiceRecords && source === 'SERVICE') {
      enriched = await addServiceRecordsToFollowUps(enriched, user, db);
    }
    for (const followUp of enriched) {
      if (followUpQueueContactStatus(followUp, source) !== contactStatus) continue;
      if (total >= offset && records.length < limit) records.push(followUp);
      total += 1;
    }
    scanned += batch.length;
    if (batch.length < batchSize) break;
  }

  return {
    records,
    total,
    limit,
    offset,
    hasPagination: pagination.hasPagination,
    hasMore: pagination.hasPagination && offset + records.length < total,
  };
}

async function listFollowUpsByDateComponents(where, user, source, contactStatus, includeServiceRecords, pagination, filters, db) {
  const limit = pagination.hasPagination ? pagination.limit : 200;
  const offset = pagination.hasPagination ? pagination.offset : 0;
  if (impossibleDateComponents(filters)) {
    return pagination.hasPagination
      ? { followUps: [], total: 0, limit, offset, hasMore: false }
      : { followUps: [] };
  }
  const matches = createDateComponentMatcher(filters);
  const orderBy = [{ followUpAt: 'asc' }, { id: 'asc' }];
  const records = [];
  const now = new Date();
  let total = 0;
  let cursor;
  const batchSize = 100;
  while (true) {
    const candidates = await db.followUp.findMany({
      where, select: { id: true, followUpAt: true }, orderBy,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: batchSize,
    });
    if (!candidates.length) break;
    cursor = candidates.at(-1).id;
    const ids = candidates.filter((row) => matches(row.followUpAt)).map((row) => row.id);
    if (ids.length) {
      let batchWhere = { ...where, AND: [...(where.AND || []), { id: { in: ids } }] };
      if ((!source || source === 'FREE_SERVICE') && canAccessServiceSource(user, 'FREE_SERVICE')) {
        batchWhere = await excludeIneligibleFreeServiceFollowUps(batchWhere, user, db);
      }
      let batch = await db.followUp.findMany({ where: batchWhere, include: FOLLOW_UP_INCLUDE, orderBy });
      batch = source === 'WARRANTY'
        ? await addWarrantyContactStatus(batch, user, now, db)
        : source === 'FREE_SERVICE' && (includeServiceRecords || contactStatus)
          ? await addFreeServiceCallStatus(batch, user, db)
          : batch.map(includeFormerFollowUpCre);
      if (source === 'SERVICE' && (includeServiceRecords || contactStatus)) {
        batch = await addServiceRecordsToFollowUps(batch, user, db);
      }
      for (const row of batch) {
        if (contactStatus && followUpQueueContactStatus(row, source) !== contactStatus) continue;
        if (total >= offset && records.length < limit) records.push(row);
        total += 1;
      }
    }
    if (candidates.length < batchSize || (!pagination.hasPagination && records.length >= limit)) break;
  }
  if (!pagination.hasPagination) return { followUps: records };
  return { followUps: records, total, limit, offset, hasMore: offset + records.length < total };
}

export function isFollowUpConsistentReadsEnabled(env = process.env) {
  return ['true', '1'].includes(String(env.FOLLOW_UP_CONSISTENT_READS_ENABLED || '').trim().toLowerCase());
}

function isReadTimeout(error) {
  const message = String(error?.message || '');
  const code = String(error?.code || '');
  return code === 'P2024'
    || /statement timeout|idle in transaction timeout|transaction timeout|timed? out|pool timeout/i.test(message);
}

export async function listFollowUps(req, res) {
  const dateRequested = ['dateYear', 'dateMonth', 'dateDay'].some((key) => Object.hasOwn(req.query, key));
  if (!dateRequested && !isFollowUpConsistentReadsEnabled()) return loadListFollowUps(req, res, prisma);
  try {
    const result = await prisma.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET TRANSACTION READ ONLY`;
      await transaction.$executeRaw`SET LOCAL statement_timeout = '60s'`;
      await transaction.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      if (!dateRequested) return loadListFollowUps(req, res, transaction);
      const captured = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await loadListFollowUps(req, captured, transaction);
      return { statusCode: captured.statusCode, body: captured.body };
    }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 });
    return dateRequested ? res.status(result.statusCode).json(result.body) : result;
  } catch (error) {
    if (isReadTimeout(error)) {
      return res.status(503).json({ message: 'Follow-up list temporarily unavailable. Please retry.' });
    }
    throw error;
  }
}

export async function getNavigationFollowUps(req, res) {
  try {
    const result = await prisma.$transaction(async (transaction) => {
      await transaction.$executeRaw`SET TRANSACTION READ ONLY`;
      await transaction.$executeRaw`SET LOCAL statement_timeout = '60s'`;
      await transaction.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      const captured = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await traceDashboardPhase(req.navigationTrace, 'followup_loading', () => loadListFollowUps({
        ...req,
        query: { ...req.query, limit: '50', offset: '0' },
      }, captured, transaction, { includeServiceRecords: false, navigationOnly: true }));
      if (captured.statusCode !== 200) return { statusCode: captured.statusCode, body: captured.body };
      if (!Array.isArray(captured.body?.followUps)) {
        throw new Error('Follow-up navigation query returned an invalid response.');
      }
      if (captured.body.followUps.length > 100000 || captured.body.hasMore) {
        return { statusCode: 413, body: { message: 'This follow-up list is too large for navigation.' } };
      }
      return { statusCode: 200, body: { records: captured.body.followUps, hasMore: false } };
    }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 });
    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    if (isReadTimeout(error)) {
      return res.status(503).json({ message: 'Follow-up list temporarily unavailable. Please retry.' });
    }
    throw error;
  }
}

async function loadListFollowUps(req, res, db, { includeServiceRecords = true, navigationOnly = false } = {}) {
  const source = req.query.source ? String(req.query.source).trim().toUpperCase() : null;
  if (source && !['SERVICE', 'FREE_SERVICE', 'WARRANTY'].includes(source)) {
    return res.status(400).json({ message: 'Follow-up source is invalid.' });
  }
  if (source && !canAccessServiceSource(req.user, source)) {
    return res.status(403).json({ message: 'You do not have permission to access this follow-up category.' });
  }
  let pagination = parsePagination(req.query);
  if (pagination.error) return res.status(400).json({ message: pagination.error });
  if (navigationOnly) pagination = { limit: 100001, offset: 0, hasPagination: true };
  const components = parseDateComponents(req.query);
  if (components.error) return res.status(400).json({ message: components.error });
  const search = String(req.query.search || '').trim().toLocaleLowerCase();
  if (search.length > 200) return res.status(400).json({ message: 'search must be 200 characters or fewer.' });
  const dateFilters = {};
  for (const key of ['saleFrom', 'saleTo', 'dueFrom', 'dueTo', 'expiryFrom', 'expiryTo', 'followUpFrom', 'followUpTo']) {
    const raw = String(req.query[key] || '').trim();
    if (!raw) continue;
    const parsed = parseFollowUpDate(raw);
    if (!parsed) return res.status(400).json({ message: `${key} must be a valid YYYY-MM-DD date.` });
    dateFilters[key] = parsed;
  }
  const milestone = String(req.query.milestone || '').trim();
  if (milestone && !['1', '2', '3'].includes(milestone)) {
    return res.status(400).json({ message: 'milestone must be 1, 2, or 3.' });
  }
  const graceStatus = String(req.query.graceStatus || '').trim();
  if (graceStatus && !['active', 'upcoming', 'grace', 'expired'].includes(graceStatus)) {
    return res.status(400).json({ message: 'graceStatus is not supported.' });
  }
  const contactStatus = String(req.query.contactStatus || '').trim();
  if (contactStatus && !VALID_CONTACT_STATUSES.includes(contactStatus)) {
    return res.status(400).json({ message: 'contactStatus is not supported.' });
  }
  for (const [fromKey, toKey] of [['saleFrom', 'saleTo'], ['dueFrom', 'dueTo'], ['expiryFrom', 'expiryTo'], ['followUpFrom', 'followUpTo']]) {
    if (dateFilters[fromKey] && dateFilters[toKey] && dateFilters[fromKey] > dateFilters[toKey]) {
      return res.status(400).json({ message: `${fromKey} must not be after ${toKey}.` });
    }
  }

  const visibility = followUpVisibility(req.user);
  const searchConditions = search ? [
    { id: { contains: search, mode: 'insensitive' } },
    { customer: { is: { fullName: { contains: search, mode: 'insensitive' } } } },
    { customer: { is: { mobileNumber: { contains: search, mode: 'insensitive' } } } },
    { vehicle: { is: { vin: { contains: search, mode: 'insensitive' } } } },
    { vehicle: { is: { model: { contains: search, mode: 'insensitive' } } } },
    { vehicle: { is: { registrationNumber: { contains: search, mode: 'insensitive' } } } },
  ] : [];
  const extraConditions = [{
    OR: [
      { vehicleId: null },
      { vehicle: { is: { deactivatedAt: null } } },
    ],
  }];
  if (search) extraConditions.push({ OR: searchConditions });
  const assigneeId = String(req.query.assigneeId || '').trim();
  if (assigneeId) extraConditions.push({ creId: assigneeId });
  if (milestone && source === 'FREE_SERVICE') extraConditions.push({ milestone: { is: { milestone: Number(milestone) } } });
  if (graceStatus && source === 'FREE_SERVICE') {
    const today = workshopToday();
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const graceStart = firstFreeServiceDueDateWithExpiryOnOrAfter(today);
    const dueDate = graceStatus === 'active'
      ? { gte: graceStart }
      : graceStatus === 'upcoming'
      ? { gte: tomorrow }
      : graceStatus === 'grace'
        ? { gte: graceStart, lt: tomorrow }
        : { lt: graceStart };
    extraConditions.push({ milestone: { is: { dueDate } } });
  }
  const saleRange = makeDateRange(dateFilters.saleFrom, dateFilters.saleTo);
  if (saleRange && (source === 'FREE_SERVICE' || source === 'WARRANTY')) {
    extraConditions.push({ vehicle: { is: { saleDate: saleRange } } });
  }
  const dueRange = makeDateRange(dateFilters.dueFrom, dateFilters.dueTo);
  if (dueRange && source === 'FREE_SERVICE') extraConditions.push({ milestone: { is: { dueDate: dueRange } } });
  const expiryRange = makeDateRange(dateFilters.expiryFrom, dateFilters.expiryTo);
  if (expiryRange && source === 'WARRANTY') {
    extraConditions.push({ vehicle: { is: { saleDate: warrantySaleDateRange(expiryRange) } } });
  }
  const followUpRange = makeDateRange(dateFilters.followUpFrom, dateFilters.followUpTo);
  if (followUpRange) extraConditions.push({ followUpAt: followUpRange });
  const componentRange = dateComponentRange(components.filters);
  if (componentRange) extraConditions.push({ followUpAt: componentRange });
  let where = {
    ...visibility,
    status: { in: ['pending', 'rescheduled'] },
    ...(source ? { source } : {}),
    ...(!source && normalizeRole(req.user.role) === 'CRE' ? { source: { in: allowedServiceSources(req.user) } } : {}),
    ...(extraConditions.length || visibility.AND ? {
      AND: [...(visibility.AND || []), ...extraConditions],
    } : {}),
  };
  if (hasDateComponents(components.filters)) {
    const result = await traceDashboardPhase(req.navigationTrace, 'followup_date_filter', () => listFollowUpsByDateComponents(
      where, req.user, source, contactStatus, includeServiceRecords, pagination, components.filters, db,
    ));
    return res.json(result);
  }
  if ((!source || source === 'FREE_SERVICE') && canAccessServiceSource(req.user, 'FREE_SERVICE')) {
    where = await traceDashboardPhase(req.navigationTrace, 'followup_eligibility', () =>
      excludeIneligibleFreeServiceFollowUps(where, req.user, db));
  }
  if (contactStatus && ['WARRANTY', 'FREE_SERVICE', 'SERVICE'].includes(source)) {
    const result = await traceDashboardPhase(req.navigationTrace, 'followup_contact_filter', () =>
      listFollowUpsByContactStatus(where, req.user, source, contactStatus, includeServiceRecords, pagination, db));
    if (!result.hasPagination) return res.json({ followUps: result.records });
    return res.json({
      followUps: result.records,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
      hasMore: result.hasMore,
    });
  }
  const orderBy = [{ followUpAt: 'asc' }, { id: 'asc' }];
  if (navigationOnly) {
    const followUps = await traceDashboardPhase(req.navigationTrace, 'followup_identity_query', () => db.followUp.findMany({
      where, orderBy, take: pagination.limit,
      select: { id: true, vehicleId: true, milestoneId: true, customer: { select: { id: true } } },
    }));
    return res.json({ followUps, hasMore: followUps.length > 100000 });
  }
  if (pagination.hasPagination) {
    const [followUps, total] = await Promise.all([
      db.followUp.findMany({
        where,
        include: FOLLOW_UP_INCLUDE,
        orderBy,
        skip: pagination.offset,
        take: pagination.limit,
      }),
      db.followUp.count({ where }),
    ]);
    const resultFollowUps = source === 'WARRANTY'
      ? await addWarrantyContactStatus(followUps, req.user, new Date(), db)
      : source === 'FREE_SERVICE' && includeServiceRecords
      ? await addFreeServiceCallStatus(followUps, req.user, db)
      : followUps.map(includeFormerFollowUpCre);
    const enrichedFollowUps = includeServiceRecords && source === 'SERVICE'
      ? await addServiceRecordsToFollowUps(resultFollowUps, req.user, db)
      : resultFollowUps;
    return res.json({
      followUps: enrichedFollowUps,
      total,
      limit: pagination.limit,
      offset: pagination.offset,
      hasMore: pagination.offset + followUps.length < total,
    });
  }
  const followUps = await db.followUp.findMany({
    where,
    include: FOLLOW_UP_INCLUDE,
    orderBy,
    take: 200,
  });
  const resultFollowUps = source === 'WARRANTY'
    ? await addWarrantyContactStatus(followUps, req.user, new Date(), db)
    : source === 'FREE_SERVICE' && includeServiceRecords
    ? await addFreeServiceCallStatus(followUps, req.user, db)
    : followUps.map(includeFormerFollowUpCre);
  const enrichedFollowUps = includeServiceRecords && source === 'SERVICE'
    ? await addServiceRecordsToFollowUps(resultFollowUps, req.user, db)
    : resultFollowUps;
  return res.json({
    followUps: enrichedFollowUps,
  });
}

export async function createFollowUp(req, res) {
  const validation = validateFollowUpPayload(req.body);
  if (validation.error) return res.status(400).json({ message: validation.error });

  const { customerId, category, notes, followUpAt, source, vehicleId, milestoneId } = validation.value;
  if (!canAccessServiceSource(req.user, source)) {
    return res.status(403).json({ message: 'You do not have permission to create follow-ups for this service category.' });
  }
  if (source === 'FREE_SERVICE' && !vehicleId) {
    return res.status(400).json({ message: 'A vehicle is required for free-service follow-ups.' });
  }
  const customer = await findAccessibleCustomer(customerId, req.user, vehicleId);
  if (!customer) return res.status(404).json({ message: 'Customer not found.' });
  let vehicle = null;
  if (vehicleId) {
    vehicle = customer.vehicles.find((entry) => entry.id === vehicleId);
    if (!vehicle) return res.status(400).json({ message: 'Vehicle does not belong to this customer.' });
    if (!vehicle.ccmId
      || (['CCM', 'CRE'].includes(normalizeRole(req.user.role))
        && (!req.user.ccmId || vehicle.ccmId !== req.user.ccmId))) {
      return res.status(404).json({ message: 'Customer not found.' });
    }
    if (normalizeRole(req.user.role) === 'CRE' && !isVehicleAssignedToCre(vehicle, req.user)) {
      return res.status(404).json({ message: 'Customer not found.' });
    }
  }
  const ccmId = vehicle?.ccmId || customer.ccmId || null;
  if (['CCM', 'CRE'].includes(normalizeRole(req.user.role))
    && (!req.user.ccmId || ccmId !== req.user.ccmId)) {
    return res.status(404).json({ message: 'Customer not found.' });
  }
  if (milestoneId) {
    const milestone = await prisma.freeServiceMilestone.findUnique({
      where: { id: milestoneId },
      select: { vehicleId: true, milestone: true, dueDate: true, status: true },
    });
    if (!milestone || milestone.vehicleId !== vehicleId) {
      return res.status(400).json({ message: 'Free-service milestone does not belong to this vehicle.' });
    }
    if (source === 'FREE_SERVICE' && !await isFreeServiceVehicleEligible(vehicle, req.user, milestone)) {
      return res.status(409).json({ message: 'Vehicle is no longer eligible for Free Service.' });
    }
  } else if (source === 'FREE_SERVICE' && !await isFreeServiceVehicleEligible(vehicle, req.user)) {
    return res.status(409).json({ message: 'Vehicle is no longer eligible for Free Service.' });
  }

  const createData = {
    data: {
      customerId,
      ccmId,
      category,
      notes,
      followUpAt,
      source,
      vehicleId,
      milestoneId,
      creId: normalizeRole(req.user.role) === 'CRE' ? req.user.id : null,
    },
    include: FOLLOW_UP_INCLUDE,
  };
  const trackService = isServiceContactStatusEnabled() && source === 'SERVICE' && vehicleId;
  const followUp = await prisma.$transaction(async (transaction) => {
    if (vehicle && !await lockCallableVehicle(transaction, vehicle)) return null;
    const created = await transaction.followUp.create(createData);
    if (trackService) {
      await saveServiceContactStatus(transaction, { vehicleId, ccmId, user: req.user, status: 'follow-up' });
    }
    await invalidateSnapshotSourceWrite(transaction, { ccmIds: [ccmId] });
    return created;
  });

  if (!followUp) return res.status(409).json({ message: 'Vehicle is no longer active. Reload the list and try again.' });
  signalSnapshotRefresh();
  scopeCacheInvalidation(res, { ccmIds: [ccmId], ...(trackService ? {} : { kinds: ['workflow'] }) });
  return res.status(201).json({ followUp });
}

export async function updateFollowUpStatus(req, res) {
  const status = String(req.body?.status || '').trim().toLowerCase();
  if (!['pending', 'completed', 'cancelled'].includes(status)) {
    return res.status(400).json({ message: 'Status must be pending, completed, or cancelled.' });
  }

  const existing = await prisma.followUp.findFirst({
    where: { id: req.params.id, ...followUpVisibility(req.user) },
  });
  if (!existing) return res.status(404).json({ message: 'Follow-up not found.' });

  const result = await prisma.$transaction(async (transaction) => {
    const updated = await transaction.followUp.updateMany({
      where: { id: existing.id, ...followUpVisibility(req.user) },
      data: { status },
    });
    if (updated.count === 1) await invalidateSnapshotSourceWrite(transaction, { ccmIds: [existing.ccmId] });
    return updated;
  });
  if (result.count !== 1) return res.status(404).json({ message: 'Follow-up not found.' });
  const followUp = await prisma.followUp.findUnique({ where: { id: existing.id } });

  signalSnapshotRefresh();
  scopeCacheInvalidation(res, { ccmIds: [existing.ccmId], kinds: ['workflow'] });
  return res.json({ followUp });
}