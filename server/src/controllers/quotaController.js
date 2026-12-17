import { prisma } from '../config/prisma.js';
import { getCreCallCountsForScope } from '../utils/creCallAggregateReaders.js';
import { ccmIdFilter, resolveCcmScopeIds } from '../utils/gmScope.js';
import { DAILY_TARGETS, buildQuotaNotifications, buildQuotaRows } from '../utils/serviceCalendar.js';
import { getWorkshopTimezone, parseDateKey, workshopDayRange } from '../utils/workshopTime.js';

// Active CREs in the signed-in CCM's Workshop (including independent Workshop-assigned CREs).
async function loadQuotaRows(user, range) {
  const partitionIds = user?.workshopId
    ? await resolveCcmScopeIds(user)
    : (user?.ccmId ? [String(user.ccmId).trim()] : []);
  const partitionFilter = ccmIdFilter(partitionIds);
  const creWhere = user?.workshopId
    ? {
      role: 'CRE',
      status: 'active',
      OR: [
        ...(partitionIds.length
          ? [{ ccmId: partitionFilter, OR: [{ workshopId: null }, { workshopId: user.workshopId }] }]
          : []),
        { ccmId: null, workshopId: user.workshopId },
      ],
    }
    : { role: 'CRE', status: 'active', ccmId: partitionFilter };

  const cres = await prisma.user.findMany({
    where: creWhere,
    select: { id: true, name: true, ccmId: true },
    orderBy: { name: 'asc' },
  });
  const hasIndependentCre = cres.some((cre) => !cre.ccmId);
  const counts = await getCreCallCountsForScope({
    creIds: cres.map((cre) => cre.id),
    start: range.start,
    end: range.end,
    ccmId: !hasIndependentCre && partitionIds.length === 1 ? partitionIds[0] : null,
    ccmIds: !hasIndependentCre && partitionIds.length > 0 ? partitionIds : null,
    kind: 'TEAM',
    scopeWhere: {
      ccmId: partitionFilter,
      OR: [
        { vehicleId: null, customer: { is: { ccmId: partitionFilter } } },
        { vehicle: { is: { ccmId: partitionFilter } } },
      ],
    },
  });
  return buildQuotaRows(cres, counts);
}

// Daily quota table for the CCM's Workshop CREs. Defaults to the current reporting day.
export async function getPerformanceBoard(req, res) {
  if (!req.user?.ccmId && !req.user?.workshopId) {
    return res.status(403).json({ message: 'A CCM assignment is required.' });
  }

  const now = new Date();
  const range = req.query.date ? parseDateKey(req.query.date) : workshopDayRange(now);
  if (!range) return res.status(400).json({ message: 'date must be a valid YYYY-MM-DD date.' });
  if (range.start > now) return res.status(400).json({ message: 'date cannot be in the future.' });

  const rows = await loadQuotaRows(req.user, range);
  return res.json({ date: range.dateKey, timeZone: getWorkshopTimezone(), targets: DAILY_TARGETS, rows });
}

// Which CREs missed either daily target on the previous completed workshop day. Always computed from
// persisted call logs, so refreshes and repeat logins return identical results.
export async function getQuotaNotifications(req, res) {
  if (!req.user?.ccmId && !req.user?.workshopId) {
    return res.status(403).json({ message: 'A CCM assignment is required.' });
  }

  const range = workshopDayRange(new Date(), -1);
  const rows = await loadQuotaRows(req.user, range);
  return res.json({
    date: range.dateKey,
    timeZone: getWorkshopTimezone(),
    targets: DAILY_TARGETS,
    totalCres: rows.length,
    ...buildQuotaNotifications(rows),
  });
}
