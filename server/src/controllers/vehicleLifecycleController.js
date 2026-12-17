import { prisma } from '../config/prisma.js';
import { parsePagination } from '../utils/pagination.js';
import { getWorkshopTimezone, zonedDateKey, zonedStartOfDay } from '../utils/workshopTime.js';
import { countActiveCcmFleet, countActiveFleetByCcmIds, countActiveWorkshopFleet, countWorkshopPhysicalFleet } from '../utils/fleetCounts.js';
import {
  assertGmCcmAccess,
  assertGmCreAccess,
  resolveCcmScopeIds,
  resolveFranchiseScope,
  resolveGmWorkshopIds,
  resolveWorkshopScope,
} from '../utils/gmScope.js';

const roleOf = (user) => String(user?.role || '').toUpperCase();
const DISPOSITIONS = new Set(['ALL', 'CAR_SCRAPPED', 'CAR_SOLD', 'OTHER']);
const TRANSFER_STATUSES = new Set(['ALL', 'PENDING', 'CONFIRMED', 'NOT_APPLICABLE']);
const TICKET_STATUSES = new Set(['ACCEPTED', 'PENDING', 'REJECTED', 'ALL']);
const MONTH_SHORT_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function buildPermanentDeactivationSeries(events, period, timeZone) {
  const buckets = new Map();
  if (period.year && period.month) {
    const daysInMonth = new Date(Date.UTC(period.year, period.month, 0)).getUTCDate();
    const prefix = `${period.year}-${String(period.month).padStart(2, '0')}`;
    for (let day = 1; day <= daysInMonth; day += 1) {
      const key = `${prefix}-${String(day).padStart(2, '0')}`;
      buckets.set(key, { key, label: String(day), scrapped: 0, other: 0, total: 0 });
    }
  } else if (period.year) {
    for (let month = 1; month <= 12; month += 1) {
      const key = `${period.year}-${String(month).padStart(2, '0')}`;
      buckets.set(key, { key, label: MONTH_SHORT_LABELS[month - 1], scrapped: 0, other: 0, total: 0 });
    }
  }

  for (const event of events) {
    if (!event?.decisionAt) continue;
    if (event.reason !== 'CAR_SCRAPPED' && event.reason !== 'OTHER') continue;
    const dateKey = zonedDateKey(new Date(event.decisionAt), timeZone);
    const key = period.year && period.month ? dateKey : dateKey.slice(0, 7);
    let bucket = buckets.get(key);
    if (!bucket) {
      if (period.year) continue;
      const [yearPart, monthPart] = key.split('-');
      const monthIndex = Number(monthPart) - 1;
      bucket = {
        key,
        label: `${MONTH_SHORT_LABELS[monthIndex] || monthPart} ${yearPart}`,
        scrapped: 0,
        other: 0,
        total: 0,
      };
      buckets.set(key, bucket);
    }
    if (event.reason === 'CAR_SCRAPPED') bucket.scrapped += 1;
    else bucket.other += 1;
    bucket.total += 1;
  }

  return period.year
    ? [...buckets.values()]
    : [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function resolvePeriodBounds({ yearRaw, monthRaw }) {
  const hasYear = yearRaw !== undefined && yearRaw !== null && String(yearRaw).trim() !== '';
  const hasMonth = monthRaw !== undefined && monthRaw !== null && String(monthRaw).trim() !== '';
  if (!hasYear && !hasMonth) return { start: null, end: null, year: null, month: null };

  const year = hasYear ? Number(yearRaw) : null;
  const month = hasMonth ? Number(monthRaw) : null;
  if (!Number.isInteger(year) || year < 2015 || year > 2100) {
    return { error: 'Year must be a valid integer from 2015 onward.' };
  }
  if (month !== null && (!Number.isInteger(month) || month < 1 || month > 12)) {
    return { error: 'Month must be between 1 and 12.' };
  }

  const timeZone = getWorkshopTimezone();
  if (month !== null) {
    const start = zonedStartOfDay(year, month, 1, timeZone);
    const nextMonthYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const end = zonedStartOfDay(nextMonthYear, nextMonth, 1, timeZone);
    return { start, end, year, month };
  }
  const start = zonedStartOfDay(year, 1, 1, timeZone);
  const end = zonedStartOfDay(year + 1, 1, 1, timeZone);
  return { start, end, year, month: null };
}

export async function computeVehicleLifecycleMetrics({
  prismaClient = prisma,
  ccmId = null,
  ccmIds = null,
  creId = null,
  period,
}) {
  const scopedCcmIds = !ccmId && Array.isArray(ccmIds) ? ccmIds : null;
  if (scopedCcmIds && scopedCcmIds.length === 0) {
    return {
      summary: {
        scrappedVehicles: 0,
        soldVehicles: 0,
        otherInactiveVehicles: 0,
        totalPermanentFleetRemovals: 0,
        newPhysicalVehiclesAdded: 0,
        netPhysicalFleetChange: 0,
        ownershipTransfersConfirmed: 0,
        ownershipTransfersPending: 0,
        physicalFleetCount: 0,
        activeFleetCount: 0,
      },
      permanentDeactivationSeries: buildPermanentDeactivationSeries([], period, getWorkshopTimezone()),
    };
  }
  const ccmFilter = ccmId || (scopedCcmIds ? { in: scopedCcmIds } : undefined);
  const dateRange = period.start && period.end ? { gte: period.start, lt: period.end } : null;

  // Summary metrics always reflect actual ACCEPTED un-reversed outcomes and confirmed transfers only;
  // pending and rejected tickets never affect actual fleet-change calculations.
  const actualTicketBaseWhere = {
    status: 'ACCEPTED',
    reversedAt: null,
    ...(ccmFilter ? { submittedCcmId: ccmFilter } : {}),
    ...(creId ? { createdById: creId } : {}),
  };
  const acceptedPeriodWhere = {
    ...actualTicketBaseWhere,
    ...(dateRange ? { decisionAt: dateRange } : {}),
  };

  const directTransferWhere = {
    transferType: 'KNOWN_DIRECT',
    ...(dateRange ? { effectiveDate: dateRange } : {}),
    ...(creId ? { changedById: creId } : {}),
    ...(ccmFilter ? { vehicle: { is: { ccmId: ccmFilter } } } : {}),
  };

  const pendingConfirmedWhere = {
    ...actualTicketBaseWhere,
    reason: 'CAR_SOLD',
    transferStatus: 'CONFIRMED',
    ...(dateRange ? { confirmedAt: dateRange } : {}),
  };

  const newPhysicalPromise = ccmFilter
    ? prismaClient.vehicle.findMany({
      where: {
        ccmId: ccmFilter,
        ...(dateRange ? { createdAt: dateRange } : {}),
      },
      distinct: ['physicalVehicleId'],
      select: { physicalVehicleId: true },
    }).then((rows) => rows.length)
    : prismaClient.physicalVehicle.count({
      where: dateRange ? { createdAt: dateRange } : {},
    });

  const [
    acceptedByReason,
    permanentDeactivationEvents,
    pendingTransfersCount,
    pendingTransfersConfirmedCount,
    directTransfersCount,
    newPhysicalVehiclesAdded,
    physicalFleetCount,
    activeFleetCount,
  ] = await Promise.all([
    prismaClient.vehicleDeactivationTicket.groupBy({
      by: ['reason'],
      where: acceptedPeriodWhere,
      _count: { _all: true },
    }),
    prismaClient.vehicleDeactivationTicket.findMany({
      where: {
        ...acceptedPeriodWhere,
        reason: { in: ['CAR_SCRAPPED', 'OTHER'] },
        ...(dateRange ? {} : { decisionAt: { not: null } }),
      },
      select: { reason: true, decisionAt: true },
    }),
    prismaClient.vehicleDeactivationTicket.count({
      where: {
        ...actualTicketBaseWhere,
        reason: 'CAR_SOLD',
        transferStatus: 'PENDING',
        ...(dateRange ? { decisionAt: dateRange } : {}),
      },
    }),
    prismaClient.vehicleDeactivationTicket.count({ where: pendingConfirmedWhere }),
    prismaClient.vehicleOwnershipHistory.count({ where: directTransferWhere }),
    newPhysicalPromise,
    ccmId
      ? countActiveCcmFleet(prismaClient, ccmId)
      : scopedCcmIds
        ? prismaClient.vehicle.groupBy({
          by: ['physicalVehicleId'],
          where: { status: 'ACTIVE', ccmId: { in: scopedCcmIds } },
        }).then((rows) => rows.length)
        : countWorkshopPhysicalFleet(prismaClient),
    ccmId
      ? countActiveCcmFleet(prismaClient, ccmId)
      : scopedCcmIds
        ? countActiveFleetByCcmIds(prismaClient, scopedCcmIds).then((map) => [...map.values()].reduce((sum, count) => sum + count, 0))
        : countActiveWorkshopFleet(prismaClient),
  ]);

  const reasonCounts = new Map(acceptedByReason.map((entry) => [entry.reason, Number(entry._count?._all || 0)]));
  const scrappedVehicles = reasonCounts.get('CAR_SCRAPPED') || 0;
  const acceptedSoldTickets = reasonCounts.get('CAR_SOLD') || 0;
  const otherInactiveVehicles = reasonCounts.get('OTHER') || 0;
  const totalPermanentFleetRemovals = scrappedVehicles + otherInactiveVehicles;
  const ownershipTransfersConfirmed = directTransfersCount + pendingTransfersConfirmedCount;
  const soldVehicles = acceptedSoldTickets + directTransfersCount;
  const netPhysicalFleetChange = newPhysicalVehiclesAdded - totalPermanentFleetRemovals;
  const permanentDeactivationSeries = buildPermanentDeactivationSeries(
    permanentDeactivationEvents,
    period,
    getWorkshopTimezone(),
  );

  return {
    summary: {
      scrappedVehicles,
      soldVehicles,
      otherInactiveVehicles,
      totalPermanentFleetRemovals,
      newPhysicalVehiclesAdded,
      netPhysicalFleetChange,
      ownershipTransfersConfirmed,
      ownershipTransfersPending: pendingTransfersCount,
      physicalFleetCount,
      activeFleetCount,
    },
    permanentDeactivationSeries,
  };
}

export async function getVehicleLifecycle(req, res) {
  const role = roleOf(req.user);
  if (!['ADMIN', 'GM', 'CCM'].includes(role)) {
    return res.status(403).json({ message: 'You do not have permission to access vehicle lifecycle analytics.' });
  }

  let ccmScopeIds = [];
  if (role === 'CCM') {
    ccmScopeIds = await resolveCcmScopeIds(req.user);
    if (!ccmScopeIds.length) {
      return res.status(403).json({ message: 'A CCM assignment is required to access vehicle lifecycle analytics.' });
    }
  }

  const pagination = parsePagination(req.query, 20);
  if (pagination.error) return res.status(400).json({ message: pagination.error });

  const period = resolvePeriodBounds({
    yearRaw: req.query?.year,
    monthRaw: req.query?.month,
  });
  if (period.error) return res.status(400).json({ message: period.error });

  const franchiseId = String(req.query?.franchiseId || '').trim();
  const workshopId = String(req.query?.workshopId || '').trim();
  const requestedCcmId = String(req.query?.ccmId || req.query?.CCM || '').trim();
  const creId = String(req.query?.creId || req.query?.CRE || '').trim() || null;

  let scopedPartitionIds = null;
  if (franchiseId) {
    const fScope = await resolveFranchiseScope(franchiseId, req.user);
    if (!fScope.allowed) return res.status(fScope.status || 403).json({ message: fScope.error });
    scopedPartitionIds = fScope.partitionIds;
  }
  if (workshopId) {
    const wScope = await resolveWorkshopScope(workshopId, req.user);
    if (!wScope.allowed) return res.status(wScope.status || 403).json({ message: wScope.error });
    scopedPartitionIds = scopedPartitionIds
      ? scopedPartitionIds.filter((id) => wScope.partitionIds.includes(id))
      : wScope.partitionIds;
  }

  if (scopedPartitionIds && requestedCcmId && !scopedPartitionIds.includes(requestedCcmId)) {
    return res.status(403).json({ message: 'You are not permitted to access this CCM team.' });
  }

  const ccmId = role === 'CCM'
    ? (requestedCcmId && ccmScopeIds.includes(requestedCcmId)
      ? requestedCcmId
      : (ccmScopeIds.length === 1 ? ccmScopeIds[0] : null))
    : (requestedCcmId || null);
  let gmCcmIds = role === 'CCM' && !ccmId ? ccmScopeIds : scopedPartitionIds;
  if (role === 'GM') {
    const gmAccess = await assertGmCcmAccess(req.user, requestedCcmId);
    if (!gmAccess.allowed) {
      return res.status(403).json({ message: gmAccess.error });
    }
    if (!ccmId) {
      gmCcmIds = scopedPartitionIds
        ? gmAccess.ccmIds.filter((id) => scopedPartitionIds.includes(id))
        : gmAccess.ccmIds;
    }
    if (creId) {
      const gmWorkshops = await resolveGmWorkshopIds(req.user);
      const creAccess = await assertGmCreAccess(req.user, creId, gmAccess.ccmIds, prisma, gmWorkshops);
      if (!creAccess.allowed) {
        return res.status(403).json({ message: creAccess.error });
      }
    }
  }
  const disposition = String(req.query?.disposition || 'ALL').trim().toUpperCase();
  const transferStatus = String(req.query?.transferStatus || 'ALL').trim().toUpperCase();
  const ticketStatus = String(req.query?.ticketStatus || 'ACCEPTED').trim().toUpperCase();

  if (!DISPOSITIONS.has(disposition)) {
    return res.status(400).json({ message: 'Invalid disposition filter.' });
  }
  if (!TRANSFER_STATUSES.has(transferStatus)) {
    return res.status(400).json({ message: 'Invalid transferStatus filter.' });
  }
  if (!TICKET_STATUSES.has(ticketStatus)) {
    return res.status(400).json({ message: 'Invalid ticketStatus filter.' });
  }

  if (creId) {
    const cre = await prisma.user.findFirst({
      where: {
        id: creId,
        role: 'CRE',
        ...(ccmId ? { OR: [{ ccmId }, { ccmId: null, workshopId: { not: null } }] } : {}),
      },
      select: { id: true },
    });
    if (!cre) {
      return res.status(404).json({ message: ccmId ? 'CRE is not assigned to the selected CCM.' : 'CRE not found.' });
    }
  }

  const dateRange = period.start && period.end ? { gte: period.start, lt: period.end } : null;

  // Table filter query (can view accepted default, or pending/rejected rows without touching summary cards).
  const tableStatusFilter = ticketStatus === 'ALL' ? {} : { status: ticketStatus };
  const tableDateField = ticketStatus === 'ACCEPTED' ? 'decisionAt' : 'createdAt';
  const tableWhere = {
    ...tableStatusFilter,
    ...(ccmId
      ? { submittedCcmId: ccmId }
      : gmCcmIds
        ? { submittedCcmId: gmCcmIds.length ? { in: gmCcmIds } : '__no_access__' }
        : {}),
    ...(creId ? { createdById: creId } : {}),
    ...(disposition !== 'ALL' ? { reason: disposition } : {}),
    ...(transferStatus !== 'ALL' ? { transferStatus } : {}),
    ...(dateRange ? { [tableDateField]: dateRange } : {}),
  };

  const [
    { summary, permanentDeactivationSeries },
    rows,
    total,
  ] = await Promise.all([
    computeVehicleLifecycleMetrics({ prismaClient: prisma, ccmId, ccmIds: gmCcmIds, creId, period }),
    prisma.vehicleDeactivationTicket.findMany({
      where: tableWhere,
      orderBy: [{ decisionAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: pagination.offset,
      take: pagination.limit,
      select: {
        id: true,
        ticketNumber: true,
        ticketCode: true,
        vehicleId: true,
        physicalVehicleId: true,
        customerId: true,
        newCustomerId: true,
        customerNameSnapshot: true,
        customerMobileSnapshot: true,
        registrationSnapshot: true,
        vinSnapshot: true,
        createdById: true,
        createdByNameSnapshot: true,
        submittedCcmId: true,
        reason: true,
        reportedSaleDate: true,
        effectiveDate: true,
        status: true,
        transferStatus: true,
        decisionAt: true,
        decisionByNameSnapshot: true,
        confirmedAt: true,
        confirmedByNameSnapshot: true,
        reversedAt: true,
        reversedByNameSnapshot: true,
        correctionReason: true,
        createdAt: true,
        newCustomer: { select: { id: true, fullName: true, mobileNumber: true } },
        vehicle: { select: { status: true, ccmId: true, deactivatedAt: true, deactivatedReason: true, transferStatus: true } },
      },
    }),
    prisma.vehicleDeactivationTicket.count({ where: tableWhere }),
  ]);

  const ccmIds = [...new Set(rows.map((row) => row.submittedCcmId).filter(Boolean))];
  const [ccmUsers, deletedCcms, operationalWorkshops] = ccmIds.length
    ? await Promise.all([
      prisma.user.findMany({
        where: { role: 'CCM', ccmId: { in: ccmIds } },
        select: { ccmId: true, name: true, dealerCode: true },
      }),
      typeof prisma?.deletedUserIdentity?.findMany === 'function'
        ? prisma.deletedUserIdentity.findMany({
          where: { role: 'CCM', ccmId: { in: ccmIds } },
          select: { ccmId: true, name: true },
        }).catch(() => [])
        : Promise.resolve([]),
      typeof prisma?.workshop?.findMany === 'function'
        ? prisma.workshop.findMany({
          where: { operationalCcmId: { in: ccmIds } },
          select: { operationalCcmId: true, name: true },
        }).catch(() => [])
        : Promise.resolve([]),
    ])
    : [[], [], []];
  const ccmByTeamId = new Map();
  for (const ws of operationalWorkshops) {
    if (ws.operationalCcmId) ccmByTeamId.set(ws.operationalCcmId, { ccmId: ws.operationalCcmId, name: ws.name, dealerCode: null });
  }
  for (const del of deletedCcms) {
    if (del.ccmId) ccmByTeamId.set(del.ccmId, { ccmId: del.ccmId, name: `${del.name} (Archived)`, dealerCode: null });
  }
  for (const ccm of ccmUsers) {
    if (ccm.ccmId) ccmByTeamId.set(ccm.ccmId, ccm);
  }

  return res.json({
    period: { year: period.year, month: period.month },
    filters: { ccmId, creId, disposition, transferStatus, ticketStatus },
    summary,
    permanentDeactivationSeries,
    records: rows.map((row) => {
      const ccm = ccmByTeamId.get(row.submittedCcmId);
      const currentStatus = row.vehicle?.deactivatedAt
        ? (row.vehicle.deactivatedReason === 'CAR_SCRAPPED' ? 'SCRAPPED' : 'DEACTIVATED')
        : row.vehicle?.transferStatus === 'PENDING'
          ? 'OWNERSHIP_PENDING'
          : row.vehicle?.status || 'UNKNOWN';
      return {
        id: row.id,
        ticketNumber: row.ticketNumber,
        ticketCode: row.ticketCode,
        vehicleId: row.vehicleId,
        physicalVehicleId: row.physicalVehicleId,
        acceptedAt: row.decisionAt,
        effectiveDate: row.effectiveDate || row.reportedSaleDate || row.decisionAt,
        reportedSaleDate: row.reportedSaleDate,
        disposition: row.reason,
        previousCustomerId: row.customerId,
        previousCustomerName: row.customerNameSnapshot,
        previousCustomerMobile: row.customerMobileSnapshot,
        registrationNumber: row.registrationSnapshot,
        vin: row.vinSnapshot,
        submittedByCreId: row.createdById,
        submittedByCreName: row.createdByNameSnapshot,
        submittedCcmId: row.submittedCcmId,
        submittedCcmName: ccm?.name || row.submittedCcmId,
        submittedCcmDealerCode: ccm?.dealerCode || null,
        ticketStatus: row.status,
        currentStatus,
        newOwnerId: row.newCustomerId,
        newOwnerName: row.newCustomer ? (row.newCustomer.fullName === '-' ? row.newCustomer.mobileNumber : row.newCustomer.fullName) : null,
        newOwnerMobile: row.newCustomer?.mobileNumber || null,
        transferStatus: row.transferStatus,
        confirmedAt: row.confirmedAt,
        confirmedByName: row.confirmedByNameSnapshot,
        reversalStatus: row.reversedAt ? 'REVERSED' : 'NONE',
        reversedAt: row.reversedAt,
        reversedByName: row.reversedByNameSnapshot,
        correctionReason: row.correctionReason,
        createdAt: row.createdAt,
      };
    }),
    pagination: {
      total,
      limit: pagination.limit,
      offset: pagination.offset,
      hasMore: pagination.offset + rows.length < total,
    },
  });
}
