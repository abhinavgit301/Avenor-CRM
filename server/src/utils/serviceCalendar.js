// Business rules for Free Service milestones, warranty windows, call-quota evaluation and
// follow-up routing. Everything here is pure so it can be tested without a database.
import { addMonths, getLatestServiceDate, parseStoredDate } from './serviceDue.js';
import { zonedStartOfDay } from './workshopTime.js';
import { classifyMasterRepairType } from './repairTypes.js';

export const DAILY_TARGETS = { callsMade: 120, callsPickedUp: 80 };

export const FREE_SERVICE_MILESTONES = [
  { milestone: 1, months: 2, name: 'First free service' },
  { milestone: 2, months: 12, name: 'Second free service' },
  { milestone: 3, months: 24, name: 'Third free service' },
];
export const FREE_SERVICE_GRACE_MONTHS = 3;
export const FREE_SERVICE_CALL_LEAD_DAYS = 14;
export const WARRANTY_YEARS = 3;

// Outcomes where the customer did not actually pick up and speak: no answer, or a wrong number.
const UNANSWERED_OUTCOMES = ['NO_RESPONSE', 'WRONG_NUMBER'];

export function isAnsweredOutcome(outcome) {
  return Boolean(outcome) && !UNANSWERED_OUTCOMES.includes(outcome);
}

export const FOLLOW_UP_SOURCE_BY_LIST = {
  '1y': 'SERVICE',
  '6m': 'SERVICE',
  free: 'FREE_SERVICE',
  warranty: 'WARRANTY',
};

export function routeFollowUpSource(list) {
  return FOLLOW_UP_SOURCE_BY_LIST[list] || 'SERVICE';
}

// A sale date is only usable when it parses to a real calendar date that is not in the future.
// Missing or invalid dates are never replaced by an import or current date.
export function normalizeSaleDate(value, now = new Date()) {
  const parsed = parseStoredDate(value);
  if (!parsed) return null;
  const calendar = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  return calendar > now ? null : calendar;
}

export function freeServiceDueDate(saleDate, milestone) {
  const definition = FREE_SERVICE_MILESTONES.find((entry) => entry.milestone === milestone);
  return definition ? addMonths(saleDate, definition.months) : null;
}

export function freeServiceExpiryDate(dueDate) {
  return addMonths(dueDate, FREE_SERVICE_GRACE_MONTHS);
}

export function thirdFreeServiceExpiryDate(saleDate) {
  const thirdMilestone = FREE_SERVICE_MILESTONES[FREE_SERVICE_MILESTONES.length - 1];
  return freeServiceExpiryDate(freeServiceDueDate(saleDate, thirdMilestone.milestone));
}

function freeServiceExpiryMonthOffset() {
  return FREE_SERVICE_MILESTONES[FREE_SERVICE_MILESTONES.length - 1].months
    + FREE_SERVICE_GRACE_MONTHS;
}

export function freeServiceExpirySaleDateRanges(referenceDateRanges) {
  const monthOffset = freeServiceExpiryMonthOffset();
  return referenceDateRanges.map(({ gte, lt }) => {
    const firstReferenceMonth = new Date(gte.getFullYear(), gte.getMonth(), 1);
    const lastReferenceDay = new Date(lt.getFullYear(), lt.getMonth(), lt.getDate() - 1);
    const firstSaleMonth = addMonths(firstReferenceMonth, -monthOffset);
    const lastSaleMonth = addMonths(
      new Date(lastReferenceDay.getFullYear(), lastReferenceDay.getMonth(), 1),
      -monthOffset,
    );
    const saleDateStart = new Date(firstSaleMonth.getFullYear(), firstSaleMonth.getMonth(), 1);
    const saleDateEnd = new Date(lastSaleMonth.getFullYear(), lastSaleMonth.getMonth() + 1, 1);
    saleDateStart.setDate(saleDateStart.getDate() - 2);
    saleDateEnd.setDate(saleDateEnd.getDate() + 2);
    return {
      gte: saleDateStart,
      lt: saleDateEnd,
    };
  });
}

export function freeServiceExpirySaleDateBefore(referenceDateExclusive) {
  const lastReferenceDay = new Date(
    referenceDateExclusive.getFullYear(),
    referenceDateExclusive.getMonth(),
    referenceDateExclusive.getDate() - 1,
  );
  const lastSaleMonth = addMonths(
    new Date(lastReferenceDay.getFullYear(), lastReferenceDay.getMonth(), 1),
    -freeServiceExpiryMonthOffset(),
  );
  const lt = new Date(lastSaleMonth.getFullYear(), lastSaleMonth.getMonth() + 1, 1);
  lt.setDate(lt.getDate() + 2);
  return { lt };
}

export function classifyFreeServiceStatus(dueDate, today) {
  if (today < dueDate) return 'upcoming';
  return today <= freeServiceExpiryDate(dueDate) ? 'grace' : 'expired';
}

export function freeServiceCallStart(dueDate) {
  return new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate() - FREE_SERVICE_CALL_LEAD_DAYS);
}

export function isFreeServiceWorkType(workType) {
  return /\b(free|foc)\b/i.test(String(workType || ''));
}

function visitWorkType(visit) {
  return visit?.importedDetails?.workType || visit?.importedDetails?.serviceType;
}

export function isPaidServiceVisit(visit) {
  return classifyMasterRepairType(visitWorkType(visit)) === 'Paid';
}

export function getServiceLifecycle(record, asOf = new Date()) {
  const visits = record.workshopVisits || [];
  const paidVisits = visits.filter((visit) => {
    if (!isPaidServiceVisit(visit)) return false;
    const visitDate = parseStoredDate(visit.visitDate);
    return !visitDate || visitDate <= asOf;
  });
  if (paidVisits.length) {
    return {
      phase: 'paid',
      completedMilestones: [],
      referenceDate: getLatestServiceDate(paidVisits, asOf),
    };
  }

  const saleDate = resolveSaleDate(record, asOf);
  if (!saleDate) {
    return { phase: 'unknown', completedMilestones: [], referenceDate: null };
  }

  const completedMilestones = [...freeServiceVisitsByMilestone(saleDate, visits, asOf).keys()];
  if (completedMilestones.length === FREE_SERVICE_MILESTONES.length) {
    return {
      phase: 'post-free',
      completedMilestones,
      referenceDate: getLatestServiceDate(visits.filter((visit) => isFreeServiceWorkType(visitWorkType(visit))), asOf),
    };
  }

  const thirdMilestoneExpiry = thirdFreeServiceExpiryDate(saleDate);
  const today = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  if (today > thirdMilestoneExpiry) {
    return { phase: 'post-free', completedMilestones, referenceDate: thirdMilestoneExpiry };
  }

  return { phase: 'free', completedMilestones, referenceDate: null };
}

// Visible to the CRE only when the calling window has opened (14 days before due) AND the due date
// is today or later and no later than one calendar month from today (inclusive).
export function isFreeServiceCallable(dueDate, today) {
  return today >= freeServiceCallStart(dueDate) && dueDate >= today && dueDate <= addMonths(today, 1);
}

// Milestones are listed from the calling window until the grace period ends, so only vehicles whose
// sale date puts one milestone's due date between (today - 3 months) and (today + 1 month) can appear.
// Ranges carry a few days of margin; isFreeServiceListVisible stays the authoritative check.
export function freeServiceSaleDateRanges(today) {
  const dueStart = addMonths(today, -3);
  const dueEnd = addMonths(today, 1);
  return FREE_SERVICE_MILESTONES.map(({ months }) => {
    const gte = addMonths(dueStart, -months);
    const lt = addMonths(dueEnd, -months);
    gte.setDate(gte.getDate() - 3);
    lt.setDate(lt.getDate() + 4);
    return { gte, lt };
  });
}

// Shown from the calling window until the end of the grace period; expired milestones leave the list.
export function isFreeServiceListVisible(dueDate, today) {
  return isFreeServiceCallable(dueDate, today) || (today > dueDate && today <= freeServiceExpiryDate(dueDate));
}

// Each visit completes the earliest uncompleted milestone that had not expired on that date.
export function freeServiceVisitsByMilestone(saleDate, visits, asOf = new Date()) {
  const sale = normalizeSaleDate(saleDate, asOf);
  if (!sale) return new Map();
  const today = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  const seenIds = new Set();
  const eligible = [];
  for (const visit of visits || []) {
    if (!isFreeServiceWorkType(visitWorkType(visit))) continue;
    const parsed = parseStoredDate(visit.visitDate);
    if (!parsed) continue;
    const date = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
    if (date < sale || date > today || (visit.id && seenIds.has(visit.id))) continue;
    if (visit.id) seenIds.add(visit.id);
    eligible.push({ visit, date });
  }
  eligible.sort((a, b) => a.date - b.date || String(a.visit.id || '').localeCompare(String(b.visit.id || '')));
  const completed = new Map();
  for (const { visit, date } of eligible) {
    const next = FREE_SERVICE_MILESTONES.find(({ milestone }) => !completed.has(milestone)
      && date <= freeServiceExpiryDate(freeServiceDueDate(sale, milestone)));
    if (next) completed.set(next.milestone, visit);
  }
  return completed;
}

export function freeServiceOverlapsMonth(dueDate, year, month) {
  const monthStart = new Date(year, month - 1, 1);
  const monthEnd = new Date(year, month, 0);
  return freeServiceCallStart(dueDate) <= monthEnd && dueDate >= monthStart;
}

// Prefers the sale date stored on the vehicle and falls back to the imported repair-order details.
export function resolveSaleDate(record, now = new Date()) {
  const stored = normalizeSaleDate(record.saleDate, now);
  if (stored) return stored;
  return (record.workshopVisits || []).map((visit) => normalizeSaleDate(visit.importedDetails?.saleDate, now)).find(Boolean) || null;
}

export function getNextFreeServiceDueDate(record, asOf = new Date(), lifecycle = getServiceLifecycle(record, asOf)) {
  if (lifecycle.phase !== 'free') return null;
  const saleDate = resolveSaleDate(record, asOf);
  if (!saleDate) return null;

  const completed = new Set(lifecycle.completedMilestones);
  const today = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());
  for (const { milestone } of FREE_SERVICE_MILESTONES) {
    if (completed.has(milestone)) continue;
    const dueDate = freeServiceDueDate(saleDate, milestone);
    if (today > freeServiceExpiryDate(dueDate)) continue;
    return dueDate;
  }
  return null;
}

export function countRemainingFreeServiceMilestones(record, now = new Date()) {
  if (getServiceLifecycle(record, now).phase === 'paid') return 0;
  const saleDate = resolveSaleDate(record, now);
  if (!saleDate) return null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const completed = freeServiceVisitsByMilestone(saleDate, record.workshopVisits, now);
  // Remaining = neither completed nor expired; an expired milestone is gone whether or not the customer came.
  return FREE_SERVICE_MILESTONES.filter(({ milestone }) => {
    const dueDate = freeServiceDueDate(saleDate, milestone);
    if (today > freeServiceExpiryDate(dueDate)) return false;
    return !completed.has(milestone);
  }).length;
}

// Customers with at least one uncompleted free-service milestone whose calling window overlaps the month.
export function freeServiceCustomerIdsForMonth(records, year, month, now = new Date(), getLifecycle = getServiceLifecycle) {
  const ids = new Set();
  for (const record of records) {
    const saleDate = resolveSaleDate(record, now);
    if (!saleDate || !record.customerId) continue;
    const lifecycle = getLifecycle(record, now);
    if (lifecycle.phase !== 'free') continue;
    if (FREE_SERVICE_MILESTONES.some(({ milestone }) => {
      const dueDate = freeServiceDueDate(saleDate, milestone);
      return freeServiceOverlapsMonth(dueDate, year, month)
        && !lifecycle.completedMilestones.includes(milestone);
    })) {
      ids.add(record.customerId);
    }
  }
  return ids;
}

export function warrantyExpiryDate(saleDate) {
  return addMonths(saleDate, WARRANTY_YEARS * 12);
}

// The whole calendar month before the expiry month, first to last day inclusive.
export function warrantyCallingWindow(expiryDate) {
  return {
    start: new Date(expiryDate.getFullYear(), expiryDate.getMonth() - 1, 1),
    end: new Date(expiryDate.getFullYear(), expiryDate.getMonth(), 0),
  };
}

// A warranty is callable during the calendar month before its expiry month, so only vehicles sold
// exactly (WARRANTY_YEARS * 12 - 1) months before today's month can qualify. The range is widened by one
// day on each side so time-zone storage differences can never drop a vehicle; isWarrantyCallable stays
// the authoritative check.
export function warrantySaleDateRange(today) {
  const offset = WARRANTY_YEARS * 12 - 1;
  const start = new Date(today.getFullYear(), today.getMonth() - offset, 1);
  const end = new Date(today.getFullYear(), today.getMonth() - offset + 1, 1);
  start.setDate(start.getDate() - 1);
  end.setDate(end.getDate() + 1);
  return { gte: start, lt: end };
}

export function isWarrantyCallable(expiryDate, today) {
  const { start, end } = warrantyCallingWindow(expiryDate);
  return today >= start && today <= end;
}

// The instant the warranty has lapsed: the start of the day after the expiry date in the workshop timezone.
export function warrantyLapseInstant(expiryDate, timeZone) {
  return zonedStartOfDay(expiryDate.getFullYear(), expiryDate.getMonth() + 1, expiryDate.getDate() + 1, timeZone);
}

// A case is one vehicle's warranty. It is missed when it has lapsed with no answered warranty call before the lapse.
export function classifyWarrantyCase({ expiryDate, calls, now = new Date(), timeZone, includeProfileCalls = false }) {
  const lapse = warrantyLapseInstant(expiryDate, timeZone);
  const expired = now >= lapse;
  const contacted = (calls || []).some((call) => (call.callSource === 'WARRANTY'
    || (includeProfileCalls && call.callSource === 'SERVICE' && call.callOrigin === 'PROFILE'))
    && isAnsweredOutcome(call.outcome)
    && new Date(call.createdAt) < lapse);
  return { expired, contacted, missed: expired && !contacted };
}

// One case per vehicle (duplicates collapse), missed when it lapsed with no answered warranty call before the lapse.
export function findMissedCases(entries, { now = new Date(), timeZone } = {}) {
  const byVehicle = new Map();
  for (const entry of entries) if (!byVehicle.has(entry.vehicleId)) byVehicle.set(entry.vehicleId, entry);
  return [...byVehicle.values()]
    .filter((entry) => classifyWarrantyCase({ expiryDate: entry.expiryDate, calls: entry.calls, now, timeZone }).missed);
}

export function evaluateQuota({ callsMade = 0, callsPickedUp = 0 }, targets = DAILY_TARGETS) {
  return {
    callsMade,
    callsMadeTarget: targets.callsMade,
    callsMadeMet: callsMade >= targets.callsMade,
    callsMadeShortfall: Math.max(0, targets.callsMade - callsMade),
    callsPickedUp,
    callsPickedUpTarget: targets.callsPickedUp,
    callsPickedUpMet: callsPickedUp >= targets.callsPickedUp,
    callsPickedUpShortfall: Math.max(0, targets.callsPickedUp - callsPickedUp),
  };
}

// One row per CRE, including CREs with no calls at all.
export function buildQuotaRows(cres, countsByCre, targets = DAILY_TARGETS) {
  return cres.map((cre) => ({
    creId: cre.id,
    creName: cre.name,
    ...evaluateQuota(countsByCre.get(cre.id) || {}, targets),
  }));
}

export function buildQuotaNotifications(rows) {
  return {
    callsMadeMissed: rows.filter((row) => !row.callsMadeMet).map((row) => ({
      creId: row.creId, creName: row.creName, actual: row.callsMade, target: row.callsMadeTarget, shortfall: row.callsMadeShortfall,
    })),
    callsPickedUpMissed: rows.filter((row) => !row.callsPickedUpMet).map((row) => ({
      creId: row.creId, creName: row.creName, actual: row.callsPickedUp, target: row.callsPickedUpTarget, shortfall: row.callsPickedUpShortfall,
    })),
  };
}
