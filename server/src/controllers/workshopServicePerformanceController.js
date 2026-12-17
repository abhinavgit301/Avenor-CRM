import { prisma } from '../config/prisma.js';
import { classifyMasterRepairType } from '../utils/repairTypes.js';
import { assertGmCcmAccess, getCcmPartitionIds, resolveCcmScopeIds, resolveFranchiseScope, resolveWorkshopScope } from '../utils/gmScope.js';

const SERVICE_CATEGORIES = ['Free Service', 'Paid Service', 'Accidental Repair', 'Running Repair', 'Others'];

function getServiceCategory(workType) {
  const type = classifyMasterRepairType(workType);
  if (type === 'Free') return 'Free Service';
  if (type === 'Paid') return 'Paid Service';
  return type === 'PMS' ? 'Others' : type;
}

function parseMonth(value) {
  if (!/^\d{4}-\d{2}$/.test(String(value || ''))) return null;
  const [year, month] = value.split('-').map(Number);
  return month >= 1 && month <= 12 ? { year, month } : null;
}

export { SERVICE_CATEGORIES, getServiceCategory, parseMonth };

export async function queryWorkshopServiceData({ startMonth, endMonth, serviceType = 'All', ccmId = null, ccmIds = null }) {
  const start = parseMonth(startMonth);
  const end = parseMonth(endMonth);
  if (!start || !end) return null;

  const startDate = new Date(start.year, start.month - 1, 1);
  const endDateExclusive = new Date(end.year, end.month, 1);
  const monthCount = (end.year - start.year) * 12 + end.month - start.month + 1;
  if (endDateExclusive <= startDate || monthCount > 122) return null;

  const effectiveCcmIds = ccmId ? [ccmId] : (Array.isArray(ccmIds) ? ccmIds : null);
  const [visits, historyCount, undatedHistoryCount] = effectiveCcmIds && effectiveCcmIds.length === 0
    ? [[], 0, 0]
    : await Promise.all([
      ccmId
        ? prisma.$queryRaw`
          SELECT
            EXTRACT(YEAR FROM "visitDate")::int AS "year",
            EXTRACT(MONTH FROM "visitDate")::int AS "month",
            EXTRACT(DAY FROM "visitDate")::int AS "day",
            "importedDetails"->>'workType' AS "workType",
            COUNT(*)::int AS "count"
          FROM workshop_visits
          WHERE "visitDate" >= ${startDate} AND "visitDate" < ${endDateExclusive} AND "ccmId" = ${ccmId}
          GROUP BY 1, 2, 3, 4
          ORDER BY 1, 2, 3
        `
        : effectiveCcmIds
          ? prisma.$queryRaw`
            SELECT
              EXTRACT(YEAR FROM "visitDate")::int AS "year",
              EXTRACT(MONTH FROM "visitDate")::int AS "month",
              EXTRACT(DAY FROM "visitDate")::int AS "day",
              "importedDetails"->>'workType' AS "workType",
              COUNT(*)::int AS "count"
            FROM workshop_visits
            WHERE "visitDate" >= ${startDate} AND "visitDate" < ${endDateExclusive} AND "ccmId" = ANY(${effectiveCcmIds}::text[])
            GROUP BY 1, 2, 3, 4
            ORDER BY 1, 2, 3
          `
          : prisma.$queryRaw`
            SELECT
              EXTRACT(YEAR FROM "visitDate")::int AS "year",
              EXTRACT(MONTH FROM "visitDate")::int AS "month",
              EXTRACT(DAY FROM "visitDate")::int AS "day",
              "importedDetails"->>'workType' AS "workType",
              COUNT(*)::int AS "count"
            FROM workshop_visits
            WHERE "visitDate" >= ${startDate} AND "visitDate" < ${endDateExclusive}
            GROUP BY 1, 2, 3, 4
            ORDER BY 1, 2, 3
          `,
      prisma.workshopVisit.count({ where: effectiveCcmIds ? { ccmId: { in: effectiveCcmIds } } : {} }),
      prisma.workshopVisit.count({ where: { visitDate: null, ...(effectiveCcmIds ? { ccmId: { in: effectiveCcmIds } } : {}) } }),
    ]);

  const months = Array.from({ length: monthCount }, (_, index) => {
    const date = new Date(start.year, start.month - 1 + index, 1);
    return {
      month: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`,
      total: 0,
      categories: Object.fromEntries(SERVICE_CATEGORIES.map((category) => [category, 0])),
    };
  });
  const monthMap = new Map(months.map((entry) => [entry.month, entry]));
  const dailyMap = new Map();
  let filteredRangeCount = 0;
  let rangeCount = 0;

  for (const visit of visits) {
    const month = `${visit.year}-${String(visit.month).padStart(2, '0')}`;
    const monthData = monthMap.get(month);
    if (!monthData) continue;
    const count = Number(visit.count);
    const category = getServiceCategory(visit.workType);
    monthData.categories[category] += count;
    monthData.total += count;
    rangeCount += count;
    if (serviceType === 'All' || serviceType === category) filteredRangeCount += count;

    const dateKey = `${month}-${String(visit.day).padStart(2, '0')}`;
    const dailyData = dailyMap.get(dateKey) || {
      date: dateKey,
      total: 0,
      categories: Object.fromEntries(SERVICE_CATEGORIES.map((name) => [name, 0])),
    };
    dailyData.categories[category] += count;
    dailyData.total += count;
    dailyMap.set(dateKey, dailyData);
  }

  return {
    categories: SERVICE_CATEGORIES,
    startMonth,
    endMonth,
    serviceType,
    ccmId: ccmId || null,
    rangeCount,
    filteredRangeCount,
    historyCount,
    undatedHistoryCount,
    months,
    daily: [...dailyMap.values()].sort((left, right) => left.date.localeCompare(right.date)),
  };
}

export async function getWorkshopServicePerformance(req, res) {
  const start = parseMonth(req.query.startMonth);
  const end = parseMonth(req.query.endMonth);
  const serviceType = String(req.query.serviceType || 'All');
  if (!start || !end || (!SERVICE_CATEGORIES.includes(serviceType) && serviceType !== 'All')) {
    return res.status(400).json({ message: 'Valid startMonth, endMonth, and serviceType filters are required.' });
  }

  const role = String(req.user?.role || '').toUpperCase();
  const franchiseId = String(req.query.franchiseId || '').trim();
  const workshopId = String(req.query.workshopId || '').trim();
  let ccmPartitionIds = [];
  if (role === 'CCM') {
    ccmPartitionIds = getCcmPartitionIds(req.user);
    if (!ccmPartitionIds.length) {
      ccmPartitionIds = await resolveCcmScopeIds(req.user);
    }
    if (ccmPartitionIds.length === 0) {
      return res.status(403).json({ message: 'A CCM assignment is required to view workshop performance.' });
    }
  }

  let scopedPartitionIds = null;
  if (franchiseId) {
    const fScope = await resolveFranchiseScope(franchiseId, req.user);
    if (!fScope.allowed) {
      return res.status(fScope.status || 403).json({ message: fScope.error });
    }
    scopedPartitionIds = fScope.partitionIds;
  }
  if (workshopId) {
    const wScope = await resolveWorkshopScope(workshopId, req.user);
    if (!wScope.allowed) {
      return res.status(wScope.status || 403).json({ message: wScope.error });
    }
    scopedPartitionIds = scopedPartitionIds
      ? scopedPartitionIds.filter((id) => wScope.partitionIds.includes(id))
      : wScope.partitionIds;
  }

  const requestedCcmId = String(req.query.ccmId || '').trim() || null;
  if (scopedPartitionIds && requestedCcmId && !scopedPartitionIds.includes(requestedCcmId)) {
    return res.status(403).json({ message: 'You are not permitted to access this CCM team.' });
  }

  // A CCM sees their own Workshop/team partitions; GM/Admin may optionally filter by franchise, workshop, or team.
  const ccmId = role === 'CCM'
    ? (requestedCcmId && ccmPartitionIds.includes(requestedCcmId)
      ? requestedCcmId
      : (ccmPartitionIds.length === 1 ? ccmPartitionIds[0] : null))
    : requestedCcmId;
  let gmCcmIds = role === 'CCM' && !ccmId ? ccmPartitionIds : scopedPartitionIds;
  if (role === 'GM') {
    const gmAccess = await assertGmCcmAccess(req.user, ccmId || '');
    if (!gmAccess.allowed) {
      return res.status(403).json({ message: gmAccess.error });
    }
    if (!ccmId) {
      gmCcmIds = scopedPartitionIds
        ? gmAccess.ccmIds.filter((id) => scopedPartitionIds.includes(id))
        : gmAccess.ccmIds;
    }
  }

  const result = await queryWorkshopServiceData({
    startMonth: req.query.startMonth,
    endMonth: req.query.endMonth,
    serviceType,
    ccmId,
    ccmIds: gmCcmIds,
  });

  if (!result) {
    return res.status(400).json({ message: 'The selected date range must be chronological and no longer than 10 years.' });
  }

  return res.json(result);
}
