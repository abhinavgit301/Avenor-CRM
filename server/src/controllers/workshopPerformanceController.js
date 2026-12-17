import { prisma } from '../config/prisma.js';
import { consolidateMasterCallListEntries } from '../utils/masterCallList.js';
import { classifyServiceDue, getLatestServiceDate, getYearlyDueDate } from '../utils/serviceDue.js';
import {
  assertGmCcmAccess,
  assertGmCreAccess,
  isCreConsistentWithScope,
  resolveCcmScopeIds,
  resolveFranchiseScope,
  resolveGmWorkshopIds,
  resolveWorkshopScope,
} from '../utils/gmScope.js';

const OUTCOMES = ['CONTACTED', 'CALLBACK', 'NOT_INTERESTED', 'WRONG_NUMBER', 'APPOINTMENT_SET', 'FOLLOW_UP_LATER', 'NO_RESPONSE', 'OTHER', 'ALREADY_SERVICED'];

function percent(part, whole) {
  return whole ? Math.min(100, Math.round((part / whole) * 100)) : 0;
}

// The nested latest-visit load is not chunked by Prisma, so its IN list grows with the page size.
const REPORT_MASTER_LIST_PAGE_SIZE = Math.min(
  Math.max(Number.parseInt(process.env.REPORT_MASTER_LIST_PAGE_SIZE, 10) || 10000, 1),
  20000,
);

// Short-lived response cache (Admin/GM only route, identical data for both roles).
const parsedCacheTtl = Number.parseInt(process.env.REPORT_CACHE_TTL_SECONDS, 10);
const REPORT_CACHE_TTL_MS = (Number.isFinite(parsedCacheTtl) ? Math.max(parsedCacheTtl, 0) : 60) * 1000;
const REPORT_CACHE_MAX_ENTRIES = 100;
const reportCache = new Map();
const reportInFlight = new Map();

function rememberReport(key, data) {
  if (reportCache.size >= REPORT_CACHE_MAX_ENTRIES) reportCache.delete(reportCache.keys().next().value);
  reportCache.set(key, { data, expiresAt: Date.now() + REPORT_CACHE_TTL_MS });
}

export function clearWorkshopPerformanceCache() {
  reportCache.clear();
  reportInFlight.clear();
}

async function loadMasterCallListEntriesPaged(database, ccmIds, now) {
  const entries = [];
  let cursor;
  for (;;) {
    const page = await database.masterCallList.findMany({
      where: { ccmId: { in: ccmIds } },
      orderBy: { id: 'asc' },
      take: REPORT_MASTER_LIST_PAGE_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: {
        id: true,
        ccmId: true,
        vin: true,
        ownerUserId: true,
        createdAt: true,
        vehicle: {
          select: {
            status: true,
            deactivatedAt: true,
            transferStatus: true,
            physicalVehicle: {
              select: {
                workshopVisits: {
                  where: { visitDate: { lte: now } },
                  orderBy: { visitDate: 'desc' },
                  take: 1,
                  select: { visitDate: true },
                },
              },
            },
          },
        },
      },
    });
    entries.push(...page);
    if (page.length < REPORT_MASTER_LIST_PAGE_SIZE) return entries;
    cursor = page[page.length - 1].id;
  }
}

export async function queryWorkshopReportsData({
  year,
  month,
  tzOffset = 0,
  franchiseId = '',
  workshopId = '',
  ccmId = '',
  creId = '',
  allowedCcmIds = null,
  allowedWorkshopIds = null,
  scopeName = '',
  now = new Date(),
}, database = prisma) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12 || year < 2000 || year > 2100 || !Number.isFinite(tzOffset)) {
    return null;
  }

  const scopedCcmIds = Array.isArray(allowedCcmIds) ? allowedCcmIds : null;
  if (scopedCcmIds && ccmId && !scopedCcmIds.includes(ccmId)) {
    return { error: 'You are not permitted to view this CCM team.', status: 403 };
  }

  // Month boundaries in the viewer's local time.
  const monthStart = new Date(Date.UTC(year, month - 1, 1) + tzOffset * 60000);
  const monthEnd = new Date(Date.UTC(year, month, 1) + tzOffset * 60000);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  const scopedWorkshopIds = Array.isArray(allowedWorkshopIds) ? allowedWorkshopIds : null;
  const userScopeWhere = scopedCcmIds
    ? (scopedWorkshopIds?.length
      ? {
        OR: [
          ...(scopedCcmIds.length ? [{ ccmId: { in: scopedCcmIds } }] : []),
          { ccmId: null, workshopId: { in: scopedWorkshopIds } },
        ],
      }
      : { ccmId: { in: scopedCcmIds } })
    : { OR: [{ ccmId: { not: null } }, { ccmId: null, workshopId: { not: null } }] };

  const ccmScopeWhere = scopedCcmIds ? { ccmId: { in: scopedCcmIds } } : { ccmId: { not: null } };
  const [users, archivedUsers] = scopedCcmIds && scopedCcmIds.length === 0 && !scopedWorkshopIds?.length
    ? [[], []]
    : await Promise.all([
      database.user.findMany({
        where: { role: { in: ['CCM', 'CRE'] }, ...userScopeWhere },
        select: { id: true, name: true, role: true, ccmId: true, workshopId: true },
        orderBy: { name: 'asc' },
      }),
      database.deletedUserIdentity.findMany({
        where: { role: { in: ['CCM', 'CRE'] }, ...ccmScopeWhere },
        select: { id: true, name: true, role: true, ccmId: true, workshopId: true },
        orderBy: { name: 'asc' },
      }),
    ]);
  const reportUsers = [
    ...users.filter((user) => (
      user.role !== 'CRE'
      || !scopedCcmIds
      || !scopedWorkshopIds?.length
      || isCreConsistentWithScope(user, { allowedCcmIds: scopedCcmIds, allowedWorkshopIds: scopedWorkshopIds })
    )),
    ...archivedUsers.map((user) => ({ ...user, archived: true })),
  ];

  let scopeUsers = reportUsers;
  let scope = {
    type: 'all',
    id: workshopId || franchiseId || null,
    name: scopeName || 'All teams',
  };
  if (creId) {
    const cre = reportUsers.find((user) => user.id === creId && user.role === 'CRE' && (!ccmId || user.ccmId === ccmId));
    if (!cre) return { error: ccmId ? 'CRE is not assigned to the selected CCM.' : 'CRE not found.' };
    scopeUsers = [cre];
    scope = { type: 'cre', id: cre.id, name: cre.name };
  } else if (ccmId) {
    scopeUsers = reportUsers.filter((user) => user.ccmId === ccmId);
    if (!scopeUsers.length && !scopedCcmIds?.includes(ccmId) && !workshopId) {
      return { error: 'Team not found.' };
    }
    const ccm = scopeUsers.find((user) => user.role === 'CCM');
    scope = { type: 'ccm', id: ccmId, name: ccm?.name || scopeName || ccmId || 'Team' };
  }

  const userIds = scopeUsers.map((user) => user.id);
  const callWhere = ccmId && !creId
    ? {
      OR: [
        { ccmId },
        ...(userIds.length ? [{ ccmId: null, createdById: { in: userIds } }, { ccmId: null, createdByIdSnapshot: { in: userIds } }] : []),
      ],
      createdAt: { gte: monthStart, lt: monthEnd },
    }
    : (!creId && scopedCcmIds)
      ? {
        OR: [
          ...(scopedCcmIds.length ? [{ ccmId: { in: scopedCcmIds } }] : []),
          ...(userIds.length ? [{ createdById: { in: userIds } }, { createdByIdSnapshot: { in: userIds } }] : []),
        ],
        createdAt: { gte: monthStart, lt: monthEnd },
      }
      : {
        OR: [{ createdById: { in: userIds } }, { createdByIdSnapshot: { in: userIds } }],
        createdAt: { gte: monthStart, lt: monthEnd },
      };
  const appointmentWhere = ccmId && !creId
    ? {
      OR: [
        { ccmId },
        ...(userIds.length ? [{ ccmId: null, createdById: { in: userIds } }, { ccmId: null, createdByIdSnapshot: { in: userIds } }] : []),
      ],
      createdAt: { gte: monthStart, lt: monthEnd },
    }
    : (!creId && scopedCcmIds)
      ? {
        OR: [
          ...(scopedCcmIds.length ? [{ ccmId: { in: scopedCcmIds } }] : []),
          ...(userIds.length ? [{ createdById: { in: userIds } }, { createdByIdSnapshot: { in: userIds } }] : []),
        ],
        createdAt: { gte: monthStart, lt: monthEnd },
      }
      : {
        OR: [{ createdById: { in: userIds } }, { createdByIdSnapshot: { in: userIds } }],
        createdAt: { gte: monthStart, lt: monthEnd },
      };

  const masterListCcmIds = ccmId
    ? [ccmId]
    : [...new Set([...(scopedCcmIds || []), ...scopeUsers.map((user) => user.ccmId)].filter(Boolean))];
  const [calls, appointments, assigned, masterCallListEntries] = await Promise.all([
    database.callLog.findMany({
      where: callWhere,
      select: { createdById: true, createdByIdSnapshot: true, customerId: true, ccmId: true, outcome: true, createdAt: true },
    }),
    database.appointment.findMany({
      where: appointmentWhere,
      select: { createdById: true, createdByIdSnapshot: true, ccmId: true, createdAt: true },
    }),
    userIds.length
      ? database.masterCallList.groupBy({
        by: ['ownerUserId'],
        where: { ownerUserId: { in: userIds } },
        _count: { _all: true },
      })
      : Promise.resolve([]),
    masterListCcmIds.length
      ? loadMasterCallListEntriesPaged(database, masterListCcmIds, now)
      : Promise.resolve([]),
  ]);

  const dayKey = (date) => new Date(date.getTime() - tzOffset * 60000).toISOString().slice(0, 10);
  const daily = Array.from({ length: daysInMonth }, (_, index) => ({
    date: `${year}-${String(month).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`,
    calls: 0,
    appointments: 0,
  }));
  const dailyByDate = new Map(daily.map((entry) => [entry.date, entry]));
  calls.forEach((call) => { const entry = dailyByDate.get(dayKey(call.createdAt)); if (entry) entry.calls += 1; });
  appointments.forEach((appointment) => { const entry = dailyByDate.get(dayKey(appointment.createdAt)); if (entry) entry.appointments += 1; });

  const outcomeCounts = new Map(OUTCOMES.map((outcome) => [outcome, 0]));
  calls.forEach((call) => outcomeCounts.set(call.outcome, (outcomeCounts.get(call.outcome) || 0) + 1));

  const assignedByUser = new Map(assigned.map((row) => [row.ownerUserId, row._count._all]));
  const reportCreIds = new Set(scopeUsers.filter((user) => user.role === 'CRE').map((user) => user.id));
  const dueCustomersByUser = new Map();
  const canonicalMasterCallListEntries = consolidateMasterCallListEntries(
    masterCallListEntries.map((entry) => ({ ...entry, assigneeId: entry.ownerUserId })),
  );
  // Same rule as the CRE performance "Due services" card: the yearly due date (latest service + 12
  // months) has passed. Counted across the whole Master Call List in scope, including unassigned records.
  let dueServices = 0;
  for (const entry of canonicalMasterCallListEntries) {
    if (entry.vehicle && (
      (entry.vehicle.status && entry.vehicle.status !== 'ACTIVE')
      || entry.vehicle.deactivatedAt
      || entry.vehicle.transferStatus === 'PENDING'
    )) continue;
    const isScopedCre = reportCreIds.has(entry.ownerUserId);
    if (scope.type === 'cre' && !isScopedCre) continue;
    const visits = entry.vehicle?.physicalVehicle?.workshopVisits || [];
    const yearlyDueDate = getYearlyDueDate(visits);
    if (yearlyDueDate && yearlyDueDate < now) dueServices += 1;
    if (isScopedCre && classifyServiceDue(getLatestServiceDate(visits, now), now)) {
      dueCustomersByUser.set(entry.ownerUserId, (dueCustomersByUser.get(entry.ownerUserId) || 0) + 1);
    }
  }

  function summarize(members, teamCcmId = null, { includeAllTeamCcm = false } = {}) {
    const ids = new Set(members.map((member) => member.id));
    const memberCalls = calls.filter((call) => {
      const actorId = call.createdById || call.createdByIdSnapshot;
      if (includeAllTeamCcm && teamCcmId && call.ccmId) return call.ccmId === teamCcmId;
      if (teamCcmId && call.ccmId && call.ccmId !== teamCcmId) return false;
      return ids.has(actorId);
    });
    const memberAppointments = appointments.filter((appointment) => {
      const actorId = appointment.createdById || appointment.createdByIdSnapshot;
      if (includeAllTeamCcm && teamCcmId && appointment.ccmId) return appointment.ccmId === teamCcmId;
      if (teamCcmId && appointment.ccmId && appointment.ccmId !== teamCcmId) return false;
      return ids.has(actorId);
    });
    const reached = new Set(memberCalls.map((call) => call.customerId).filter(Boolean)).size;
    const assignedCount = members.reduce((sum, member) => sum + (assignedByUser.get(member.id) || 0), 0);
    const dueCustomers = members.reduce((sum, member) => sum + (dueCustomersByUser.get(member.id) || 0), 0);
    return {
      calls: memberCalls.length,
      customersReached: reached,
      appointmentsSet: memberCalls.filter((call) => call.outcome === 'APPOINTMENT_SET').length,
      appointmentsBooked: memberAppointments.length,
      assignedRecords: assignedCount,
      dueCustomers,
      reachPercent: percent(reached, assignedCount),
    };
  }

  const totals = summarize(scopeUsers, ccmId || null, {
    includeAllTeamCcm: scope.type === 'ccm' || scope.type === 'all',
  });
  totals.conversionPercent = percent(totals.appointmentsBooked, totals.calls);
  totals.dueServices = dueServices;

  let breakdown;
  if (scope.type === 'all') {
    const teamIds = [...new Set([
      ...scopeUsers.map((user) => user.ccmId),
      ...calls.map((c) => c.ccmId),
      ...appointments.map((a) => a.ccmId),
    ].filter(Boolean))];
    breakdown = teamIds.map((id) => {
      const members = scopeUsers.filter((user) => user.ccmId === id);
      return { id, name: members.find((user) => user.role === 'CCM')?.name || id, kind: 'Team', ...summarize(members, id, { includeAllTeamCcm: true }) };
    });
  } else if (scope.type === 'ccm') {
    const ccmMemberIds = new Set(scopeUsers.map((u) => u.id));
    const missingActorIds = new Set();
    const snapshotNames = new Map();
    for (const call of calls) {
      const actorId = call.createdById || call.createdByIdSnapshot;
      if (actorId && !ccmMemberIds.has(actorId)) {
        missingActorIds.add(actorId);
        if (call.createdByNameSnapshot) snapshotNames.set(actorId, call.createdByNameSnapshot);
      }
    }
    for (const appt of appointments) {
      const actorId = appt.createdById || appt.createdByIdSnapshot;
      if (actorId && !ccmMemberIds.has(actorId)) {
        missingActorIds.add(actorId);
        if (appt.createdByNameSnapshot) snapshotNames.set(actorId, appt.createdByNameSnapshot);
      }
    }
    const actorIds = [...missingActorIds];
    const [activeHistorical, deletedHistorical] = actorIds.length
      ? await Promise.all([
        database.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, role: true } }),
        database.deletedUserIdentity.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, role: true } }),
      ])
      : [[], []];
    const resolvedActors = new Map([...deletedHistorical, ...activeHistorical].map((u) => [u.id, u]));
    const historicalActors = actorIds.map((id) => {
      const found = resolvedActors.get(id);
      return {
        id,
        name: found?.name || snapshotNames.get(id) || `CRE (${id.slice(0, 6)})`,
        role: found?.role || 'CRE',
        ccmId,
      };
    });
    const ccmBreakdownUsers = [...scopeUsers, ...historicalActors];
    breakdown = ccmBreakdownUsers.map((user) => ({
      id: user.id,
      name: user.name,
      kind: user.role,
      ...summarize([user], ccmId),
    }));
  } else {
    breakdown = [];
  }

  return {
    scope,
    period: { year, month },
    totals,
    daily,
    outcomes: [...outcomeCounts].map(([outcome, count]) => ({ outcome, count })).filter((entry) => entry.count > 0),
    breakdown,
  };
}

export async function getWorkshopPerformance(req, res) {
  const year = Number(req.query.year);
  const month = Number(req.query.month);
  const tzOffset = Number(req.query.tzOffset || 0);
  const franchiseId = req.query.franchiseId ? String(req.query.franchiseId).trim() : '';
  const workshopId = req.query.workshopId ? String(req.query.workshopId).trim() : '';
  const ccmId = req.query.ccmId ? String(req.query.ccmId).trim() : '';
  const creId = req.query.creId ? String(req.query.creId).trim() : '';
  const role = String(req.user?.role || '').toUpperCase();

  let allowedCcmIds = null;
  let allowedWorkshopIds = null;
  let scopeName = '';

  if (franchiseId) {
    const fScope = await resolveFranchiseScope(franchiseId, req.user);
    if (!fScope.allowed) {
      return res.status(fScope.status || 403).json({ message: fScope.error });
    }
    allowedCcmIds = fScope.partitionIds;
    allowedWorkshopIds = fScope.workshopIds;
    scopeName = fScope.franchise?.name || '';
  }

  if (workshopId) {
    const wScope = await resolveWorkshopScope(workshopId, req.user);
    if (!wScope.allowed) {
      return res.status(wScope.status || 403).json({ message: wScope.error });
    }
    allowedCcmIds = allowedCcmIds
      ? allowedCcmIds.filter((id) => wScope.partitionIds.includes(id))
      : wScope.partitionIds;
    allowedWorkshopIds = [wScope.workshop.id];
    scopeName = wScope.workshop.name;
  }

  if (role === 'GM') {
    const gmAccess = await assertGmCcmAccess(req.user, ccmId);
    if (!gmAccess.allowed) {
      return res.status(403).json({ message: gmAccess.error });
    }
    const gmWorkshops = await resolveGmWorkshopIds(req.user);
    allowedCcmIds = allowedCcmIds
      ? gmAccess.ccmIds.filter((id) => allowedCcmIds.includes(id))
      : gmAccess.ccmIds;
    allowedWorkshopIds = allowedWorkshopIds
      ? allowedWorkshopIds.filter((id) => gmWorkshops.includes(id))
      : gmWorkshops;
    if (creId) {
      const creAccess = await assertGmCreAccess(req.user, creId, allowedCcmIds, prisma, allowedWorkshopIds);
      if (!creAccess.allowed) {
        return res.status(403).json({ message: creAccess.error });
      }
    }
  } else if (role === 'CCM') {
    const ccmScope = await resolveCcmScopeIds(req.user);
    if (!ccmScope.length) {
      return res.status(403).json({ message: 'A CCM assignment is required to view workshop performance.' });
    }
    if (ccmId && !ccmScope.includes(ccmId)) {
      return res.status(403).json({ message: 'You are not permitted to access this CCM team.' });
    }
    allowedCcmIds = allowedCcmIds
      ? ccmScope.filter((id) => allowedCcmIds.includes(id))
      : ccmScope;
    allowedWorkshopIds = req.user?.workshopId ? [String(req.user.workshopId).trim()] : [];
    if (creId) {
      const cre = await prisma.user.findFirst({
        where: {
          id: creId,
          role: 'CRE',
          OR: [
            { ccmId: { in: allowedCcmIds } },
            ...(allowedWorkshopIds.length ? [{ ccmId: null, workshopId: { in: allowedWorkshopIds } }] : []),
          ],
        },
        select: { id: true, ccmId: true, workshopId: true },
      });
      if (!cre || !isCreConsistentWithScope(cre, { allowedCcmIds, allowedWorkshopIds })) {
        return res.status(403).json({ message: 'You are not permitted to access this CRE.' });
      }
    }
  }

  const scopeCacheKey = role === 'GM'
    ? `GM:${req.user.id}`
    : role === 'CCM'
      ? `CCM:${req.user.workshopId || req.user.id}`
      : 'ADMIN';
  const cacheKey = [scopeCacheKey, year, month, tzOffset, franchiseId, workshopId, ccmId, creId].join('|');
  let data;
  if (REPORT_CACHE_TTL_MS > 0) {
    const cached = reportCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      data = cached.data;
    } else {
      // Concurrent identical requests share one query.
      let pending = reportInFlight.get(cacheKey);
      if (!pending) {
        pending = queryWorkshopReportsData({
          year,
          month,
          tzOffset,
          franchiseId,
          workshopId,
          ccmId,
          creId,
          allowedCcmIds,
          allowedWorkshopIds,
          scopeName,
        })
          .then((result) => {
            if (result && !result.error) rememberReport(cacheKey, result);
            return result;
          })
          .finally(() => reportInFlight.delete(cacheKey));
        reportInFlight.set(cacheKey, pending);
      }
      data = await pending;
    }
  } else {
    data = await queryWorkshopReportsData({
      year,
      month,
      tzOffset,
      franchiseId,
      workshopId,
      ccmId,
      creId,
      allowedCcmIds,
      allowedWorkshopIds,
      scopeName,
    });
  }
  if (!data) return res.status(400).json({ message: 'A valid year and month are required.' });
  if (data.error) return res.status(data.status || 404).json({ message: data.error });

  return res.json(data);
}
