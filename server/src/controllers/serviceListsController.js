import { prisma } from '../config/prisma.js';
import { ccmIdFilter, getCcmPartitionIds } from '../utils/gmScope.js';
import {
  classifyWarrantyCase,
  classifyFreeServiceStatus,
  freeServiceCallStart,
  freeServiceExpiryDate,
  freeServiceSaleDateRanges,
  getServiceLifecycle,
  isFreeServiceListVisible,
  isWarrantyCallable,
  resolveSaleDate,
  warrantyCallingWindow,
  warrantyExpiryDate,
  warrantySaleDateRange,
} from '../utils/serviceCalendar.js';
import {
  filterMilestoneCompletionByVisits,
  readFreeServiceMilestones,
  syncFreeServiceMilestones,
} from '../utils/serviceLists.js';
import { getWorkshopTimezone, workshopToday, zonedDateKey } from '../utils/workshopTime.js';
import { canAccessServiceSource } from '../utils/creServicePermissions.js';
import { creCustomerWhere, creVehicleWhere } from '../utils/creAccess.js';
import { filterServiceListRecords, paginateRecords, parsePagination } from '../utils/pagination.js';
import { readByIdBatches } from '../utils/readByIdBatches.js';
import { freeServiceCallStatus, warrantyDisplayCallsWhere, warrantyDisplayContactStatus } from '../utils/listCallStatus.js';
import { traceDashboardPhase } from '../utils/dashboardTrace.js';
import { creDueWhere, getVisibilityWhere, loadCallListRecords } from './recordsController.js';

function scopeFor(user) {
  return String(user?.role || '').toUpperCase() === 'CCM'
    ? getVisibilityWhere(user)
    : creDueWhere(user?.id, user?.ccmId);
}

// One entry per vehicle; vehicles without a usable sale date are reported as data issues, never guessed.
function splitBySaleDate(records, now) {
  const seen = new Set();
  const dated = [];
  const dataIssues = [];
  for (const record of records) {
    if (!record.vehicleId || seen.has(record.vehicleId)) continue;
    seen.add(record.vehicleId);
    const saleDate = resolveSaleDate(record, now);
    if (saleDate) dated.push({ record, saleDate });
    else dataIssues.push({ recordId: record.id, vehicleId: record.vehicleId, name: record.name, vin: record.vin, registrationNumber: record.registrationNumber, reason: 'Sale date is missing or invalid' });
  }
  return { dated, dataIssues };
}

function baseRow(record, saleDate) {
  return {
    recordId: record.id,
    customerId: record.customerId,
    vehicleId: record.vehicleId,
    name: record.name,
    mobile: record.mobile,
    model: record.model,
    registrationNumber: record.registrationNumber,
    vin: record.vin,
    saleDate,
    assigneeId: record.assigneeId,
    assigneeName: record.assigneeName,
    ccmId: record.ccmId,
  };
}

function latestBy(items, key) {
  const result = new Map();
  for (const item of items) if (!result.has(item[key])) result.set(item[key], item);
  return result;
}

export function workflowVisibilityWhere(user) {
  const role = String(user?.role || '').toUpperCase();
  if (role === 'ADMIN' || role === 'GM') return {};
  const ccmId = user?.ccmId || 'no-access';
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
  if (role === 'CRE') {
    return {
      ccmId,
      customer: { is: creCustomerWhere(user) },
      AND: [{
        OR: [
          { vehicleId: null },
          { vehicle: { is: { ccmId, ...creVehicleWhere(user) } } },
        ],
      }],
    };
  }
  return { id: 'no-access' };
}

function summarizeServiceListStatusCounts(records, statusField = 'callStatus') {
  const counts = {
    pending: 0,
    followUp: 0,
    contacted: 0,
    serviced: 0,
  };
  for (const record of records) {
    const status = record[statusField];
    if (status === 'Already serviced') {
      counts.serviced += 1;
    } else if (status === 'Follow-up' || record.followUp) {
      counts.followUp += 1;
    } else if (status === 'Not contacted') {
      counts.pending += 1;
    } else {
      counts.contacted += 1;
    }
  }
  return counts;
}

export function getFreeServiceList(req, res) {
  return loadFreeServiceList(req, res);
}

export async function loadFreeServiceList(req, res, { readOnly = false, navigationOnly = false, db = prisma, trace = null } = {}) {
  if (!canAccessServiceSource(req.user, 'FREE_SERVICE')) {
    return res.status(403).json({ message: 'You do not have permission to access Free Service.' });
  }
  const pagination = parsePagination(req.query);
  if (pagination.error) return res.status(400).json({ message: pagination.error });
  const filterValidation = filterServiceListRecords([], req.query);
  if (filterValidation.error) return res.status(400).json({ message: filterValidation.error });
  const now = new Date();
  const today = workshopToday(now);
  // Vehicles with no stored sale date are kept so the repair-order fallback and data issues still work.
  const freeServiceScope = {
    AND: [
      scopeFor(req.user),
      { vehicle: { is: { OR: [{ saleDate: null }, ...freeServiceSaleDateRanges(today).map((range) => ({ saleDate: range }))] } } },
    ],
  };
  const records = await traceDashboardPhase(trace, 'service_record_loading', () => loadCallListRecords(freeServiceScope, now, req.user, {
    includeUpcomingAppointments: false,
    db,
  }));
  const { dated, dataIssues } = splitBySaleDate(records, now);
  const freePhaseVehicles = dated.filter(({ record }) => getServiceLifecycle(record, now).phase === 'free');
  const workflowWhere = workflowVisibilityWhere(req.user);

  const milestoneVehicles = freePhaseVehicles.map(({ record, saleDate }) => ({
    id: record.vehicleId,
    physicalVehicleId: record.physicalVehicleId,
    saleDate,
    workshopVisits: record.workshopVisits,
  }));
  const syncedMilestones = await traceDashboardPhase(trace, 'service_milestones', () => readOnly
    ? readFreeServiceMilestones(milestoneVehicles, db, now)
    : syncFreeServiceMilestones(milestoneVehicles, db));
  const milestones = filterMilestoneCompletionByVisits(
    syncedMilestones,
    freePhaseVehicles.map(({ record, saleDate }) => ({ ...record, saleDate })),
  );
  const visibleMilestones = milestones.filter((milestone) => milestone.status === 'pending'
    && isFreeServiceListVisible(milestone.dueDate, today));
  const allMilestoneIds = visibleMilestones.map(({ id }) => id);
  const [allOpenFollowUps, allMilestoneCalls] = await Promise.all([
    req.query.followUpStatus
      ? traceDashboardPhase(trace, 'service_workflow_filters', () => readByIdBatches(allMilestoneIds, (ids) => db.followUp.findMany({
        where: { ...workflowWhere, source: 'FREE_SERVICE', status: 'pending', milestoneId: { in: ids } },
        orderBy: { followUpAt: 'asc' },
        select: { id: true, milestoneId: true, followUpAt: true },
      })))
      : Promise.resolve([]),
    allMilestoneIds.length
      ? readByIdBatches(allMilestoneIds, (batch) => db.callLog.findMany({
        where: { ...workflowWhere, callSource: { in: ['FREE_SERVICE', 'SERVICE'] }, milestoneId: { in: batch } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { vehicleId: true, milestoneId: true, outcome: true, createdAt: true },
      }))
      : Promise.resolve([]),
  ]);
  const callsByMilestone = new Map();
  for (const call of allMilestoneCalls) {
    const key = `${call.vehicleId}\u0000${call.milestoneId}`;
    if (!callsByMilestone.has(key)) callsByMilestone.set(key, []);
    callsByMilestone.get(key).push(call);
  }
  const openFollowUpByMilestone = latestBy(allOpenFollowUps, 'milestoneId');
  const byVehicle = new Map(freePhaseVehicles.map((entry) => [entry.record.vehicleId, entry]));

  const rows = visibleMilestones.map((milestone) => {
    const { record, saleDate } = byVehicle.get(milestone.vehicleId);
    const expiryDate = freeServiceExpiryDate(milestone.dueDate);
    const callInfo = freeServiceCallStatus(callsByMilestone.get(`${record.vehicleId}\u0000${milestone.id}`) || []);
    return {
      id: milestone.id,
      milestoneId: milestone.id,
      ...baseRow(record, saleDate),
      milestone: milestone.milestone,
      milestoneName: ['First', 'Second', 'Third'][milestone.milestone - 1] + ' free service',
      dueDate: milestone.dueDate,
      expiryDate,
      graceStatus: classifyFreeServiceStatus(milestone.dueDate, today),
      callingStartDate: freeServiceCallStart(milestone.dueDate),
      ...callInfo,
      contactStatus: callInfo.callStatus,
      ...(req.query.followUpStatus ? { followUp: openFollowUpByMilestone.get(milestone.id) || null } : {}),
    };
  }).sort((left, right) => {
    const leftNotContacted = left.callStatus === 'Not contacted' ? 0 : 1;
    const rightNotContacted = right.callStatus === 'Not contacted' ? 0 : 1;
    return leftNotContacted - rightNotContacted
      || new Date(left.dueDate) - new Date(right.dueDate)
      || String(left.id).localeCompare(String(right.id));
  });

  const filtered = filterServiceListRecords(rows, req.query);
  if (filtered.error) return res.status(400).json({ message: filtered.error });
  const statusCounts = summarizeServiceListStatusCounts(filtered.records, 'callStatus');
  const page = pagination.hasPagination ? paginateRecords(filtered.records, pagination) : { records: filtered.records };
  if (navigationOnly) return res.json({ ...page, statusCounts, dataIssues, asOf: zonedDateKey(now) });
  const ids = page.records.map((record) => record.milestoneId);
  // Preserve the legacy page-detail fallback when no pending Free Service follow-up exists anywhere in scope.
  const hasOpenFreeServiceFollowUps = allOpenFollowUps.length > 0
    || Boolean(ids.length && req.query.followUpStatus && await db.followUp.findFirst({
      where: { ...workflowWhere, source: 'FREE_SERVICE', status: 'pending' },
      select: { id: true },
    }));
  const followUps = ids.length
    ? (hasOpenFreeServiceFollowUps
      ? allOpenFollowUps
      : await readByIdBatches(ids, (batch) => db.followUp.findMany({ where: { ...workflowWhere, milestoneId: { in: batch }, status: 'pending' }, orderBy: { followUpAt: 'asc' }, select: { id: true, milestoneId: true, followUpAt: true } })))
    : [];
  const openFollowUp = latestBy(followUps, 'milestoneId');
  page.records = page.records.map((record) => {
    const followUp = openFollowUp.get(record.milestoneId);
    return {
      ...record,
      followUp: followUp ? { id: followUp.id, followUpAt: followUp.followUpAt } : null,
    };
  });
  return res.json({
    ...page,
    statusCounts,
    dataIssues,
    asOf: zonedDateKey(now),
  });
}

export function getWarrantyList(req, res) {
  return loadWarrantyList(req, res);
}

export async function loadWarrantyList(req, res, db = prisma, { navigationOnly = false, trace = null } = {}) {
  if (!canAccessServiceSource(req.user, 'WARRANTY')) {
    return res.status(403).json({ message: 'You do not have permission to access Warranty.' });
  }
  const pagination = parsePagination(req.query);
  if (pagination.error) return res.status(400).json({ message: pagination.error });
  const filterValidation = filterServiceListRecords([], req.query);
  if (filterValidation.error) return res.status(400).json({ message: filterValidation.error });
  const now = new Date();
  const today = workshopToday(now);
  const timeZone = getWorkshopTimezone();
  // Vehicles with no stored sale date are kept so the repair-order fallback and data issues still work.
  const warrantyScope = {
    AND: [
      scopeFor(req.user),
      { vehicle: { is: { OR: [{ saleDate: null }, { saleDate: warrantySaleDateRange(today) }] } } },
    ],
  };
  const records = await traceDashboardPhase(trace, 'service_record_loading', () => loadCallListRecords(warrantyScope, now, req.user, {
    includeUpcomingAppointments: false,
    db,
  }));
  const { dated, dataIssues } = splitBySaleDate(records, now);
  const workflowWhere = workflowVisibilityWhere(req.user);

  const callable = dated
    .map((entry) => ({ ...entry, expiryDate: warrantyExpiryDate(entry.saleDate) }))
    .filter((entry) => isWarrantyCallable(entry.expiryDate, today));
  const followUpStatusRequested = Boolean(String(req.query.followUpStatus || '').trim());
  const allVehicleIds = callable.map((entry) => entry.record.vehicleId);
  const [statusCalls, statusFollowUps] = allVehicleIds.length
    ? await traceDashboardPhase(trace, 'service_workflow_filters', () => Promise.all([
      readByIdBatches(allVehicleIds, (ids) => db.callLog.findMany({ where: warrantyDisplayCallsWhere(workflowWhere, ids), orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { vehicleId: true, outcome: true, createdAt: true, callSource: true, callOrigin: true } })),
      followUpStatusRequested
        ? readByIdBatches(allVehicleIds, (ids) => db.followUp.findMany({ where: { ...workflowWhere, vehicleId: { in: ids }, source: 'WARRANTY', status: 'pending' }, orderBy: { followUpAt: 'asc' }, select: { id: true, vehicleId: true, followUpAt: true } }))
        : Promise.resolve([]),
    ]))
    : [[], []];
  const callsByVehicle = new Map();
  for (const call of statusCalls) {
    if (!callsByVehicle.has(call.vehicleId)) callsByVehicle.set(call.vehicleId, []);
    callsByVehicle.get(call.vehicleId).push(call);
  }
  const followUpByVehicle = latestBy(statusFollowUps, 'vehicleId');

  const rows = callable.map(({ record, saleDate, expiryDate }) => {
    const vehicleCalls = callsByVehicle.get(record.vehicleId) || [];
    const window = warrantyCallingWindow(expiryDate);
    const followUp = followUpStatusRequested ? followUpByVehicle.get(record.vehicleId) || null : null;
    const { contacted } = classifyWarrantyCase({ expiryDate, calls: vehicleCalls, now, timeZone, includeProfileCalls: true });
    return {
      id: `${record.vehicleId}:warranty`,
      ...baseRow(record, saleDate),
      warrantyExpiryDate: expiryDate,
      callingWindow: { start: window.start, end: window.end },
      lastCall: vehicleCalls[0] ? { createdAt: vehicleCalls[0].createdAt, outcome: vehicleCalls[0].outcome } : null,
      contactStatus: warrantyDisplayContactStatus({ contacted, calls: vehicleCalls, followUp }),
      followUp,
    };
  }).sort((left, right) => {
    const leftOrder = left.contactStatus === 'Not contacted' ? 0 : 1;
    const rightOrder = right.contactStatus === 'Not contacted' ? 0 : 1;
    return leftOrder - rightOrder
      || new Date(left.warrantyExpiryDate) - new Date(right.warrantyExpiryDate)
      || String(left.id).localeCompare(String(right.id));
  });

  const filtered = filterServiceListRecords(rows, req.query);
  if (filtered.error) return res.status(400).json({ message: filtered.error });
  const statusCounts = summarizeServiceListStatusCounts(filtered.records, 'contactStatus');
  const page = pagination.hasPagination ? paginateRecords(filtered.records, pagination) : { records: filtered.records };
  if (navigationOnly) return res.json({ ...page, statusCounts, dataIssues, asOf: zonedDateKey(now) });
  const pageVehicleIds = page.records.map((record) => record.vehicleId);
  const pageFollowUps = pageVehicleIds.length
    ? (followUpStatusRequested
      ? statusFollowUps
      : await readByIdBatches(pageVehicleIds, (ids) => db.followUp.findMany({ where: { ...workflowWhere, vehicleId: { in: ids }, source: 'WARRANTY', status: 'pending' }, orderBy: { followUpAt: 'asc' }, select: { id: true, vehicleId: true, followUpAt: true } })))
    : [];
  const pageFollowUpByVehicle = latestBy(pageFollowUps, 'vehicleId');
  page.records = page.records.map((record) => {
    const followUp = pageFollowUpByVehicle.get(record.vehicleId);
    const vehicleCalls = callsByVehicle.get(record.vehicleId) || [];
    return {
      ...record,
      contactStatus: warrantyDisplayContactStatus({
        contacted: record.contactStatus !== 'Not contacted',
        calls: vehicleCalls,
        followUp,
      }),
      followUp: followUp ? { id: followUp.id, followUpAt: followUp.followUpAt } : null,
    };
  });
  return res.json({
    ...page,
    statusCounts,
    dataIssues,
    asOf: zonedDateKey(now),
  });
}
