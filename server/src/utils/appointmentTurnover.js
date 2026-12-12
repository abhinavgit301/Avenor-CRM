import { getWorkshopTimezone, workshopDayRange, workshopMonthRange, zonedDateKey } from './workshopTime.js';
import { describeSnapshot } from './performanceSnapshotState.js';

export async function computeAppointmentTurnover({ db, creId, ccmId, year, month, now = new Date() }) {
  const { start, end } = workshopMonthRange(year, month);
  const today = workshopDayRange(now).start;
  const completedEnd = today < end ? today : end;
  const completedBefore = zonedDateKey(completedEnd);
  if (completedEnd <= start) return { completedBefore, days: [] };

  const timezone = getWorkshopTimezone();
  const days = await db.$queryRaw`
    WITH own_vehicles AS (
      SELECT DISTINCT a."vehicleId"
      FROM "appointments" a
      WHERE a."ccmId" = ${ccmId}
        AND a."createdById" = ${creId}
        AND a."vehicleId" IS NOT NULL
        AND a."scheduledAt" >= (${start}::timestamptz AT TIME ZONE 'UTC')
        AND a."scheduledAt" < (${completedEnd}::timestamptz AT TIME ZONE 'UTC')
        AND a."status" IN ('PENDING', 'CONFIRMED', 'NO_SHOW', 'CANCELLED')
    ), ranked AS (
      SELECT a."createdById", a."vehicleId", v."physicalVehicleId",
        ((a."scheduledAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date AS day,
        ROW_NUMBER() OVER (
          PARTITION BY a."vehicleId", ((a."scheduledAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date
          ORDER BY a."scheduledAt", a."createdAt", a."id"
        ) AS position
      FROM "appointments" a
      JOIN own_vehicles own ON own."vehicleId" = a."vehicleId"
      JOIN "vehicles" v ON v."id" = a."vehicleId" AND v."ccmId" = ${ccmId}
      WHERE a."ccmId" = ${ccmId}
        AND a."scheduledAt" >= (${start}::timestamptz AT TIME ZONE 'UTC')
        AND a."scheduledAt" < (${completedEnd}::timestamptz AT TIME ZONE 'UTC')
        AND a."status" IN ('PENDING', 'CONFIRMED', 'NO_SHOW', 'CANCELLED')
    )
    SELECT to_char(day, 'YYYY-MM-DD') AS date, COUNT(*)::int AS scheduled,
      COUNT(*) FILTER (WHERE position = 1 AND EXISTS (
        SELECT 1 FROM "workshop_visits" visit
        WHERE visit."physicalVehicleId" = ranked."physicalVehicleId"
          AND visit."vehicleId" = ranked."vehicleId"
          AND visit."ccmId" = ${ccmId}
          AND visit."visitDate" >= ((day::timestamp AT TIME ZONE ${timezone}) AT TIME ZONE 'UTC')
          AND visit."visitDate" < (((day + 1)::timestamp AT TIME ZONE ${timezone}) AT TIME ZONE 'UTC')
      ))::int AS matched
    FROM ranked
    WHERE "createdById" = ${creId}
    GROUP BY day ORDER BY day
  `;
  return { completedBefore, days };
}

export function selectAppointmentTurnover(row, { year, month, range, date, now = new Date() }) {
  const data = row?.computedAt && row.details?.appointmentTurnover;
  const snapshot = describeSnapshot(row, {
    now,
    isCurrentMonth: zonedDateKey(now).slice(0, 7) === `${year}-${String(month).padStart(2, '0')}`,
  });
  if (!data) return { status: snapshot.status === 'failed' ? 'failed' : 'pending' };

  const monthEnd = workshopMonthRange(year, month).end;
  const today = workshopDayRange(now).start;
  const expectedBefore = zonedDateKey(today < monthEnd ? today : monthEnd);
  const isStale = snapshot.isStale || data.completedBefore < expectedBefore;
  if (range === 'day' && date >= data.completedBefore) {
    return {
      status: date >= zonedDateKey(today) ? 'not-complete' : 'pending',
      isStale,
      computedAt: row.computedAt,
      completedBefore: data.completedBefore,
    };
  }
  const days = range === 'day' ? data.days.filter((entry) => entry.date === date) : data.days;
  const scheduled = days.reduce((sum, entry) => sum + entry.scheduled, 0);
  const matched = days.reduce((sum, entry) => sum + entry.matched, 0);
  return {
    status: snapshot.status,
    isStale,
    computedAt: row.computedAt,
    completedBefore: data.completedBefore,
    scheduled,
    matched,
    percent: scheduled ? Math.round((matched / scheduled) * 100) : null,
  };
}
