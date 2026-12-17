import { useMemo, useState } from 'react';
import { Flame, Gauge, CalendarCheck2 } from 'lucide-react';
import { formatDate } from '../../utils/crmHelpers.js';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_LABELS = ['', 'Mon', '', 'Wed', '', 'Fri', ''];

function parseUtcDate(dateKey) {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

function toUtcKey(date) {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function buildWeeksGrid(heatmap) {
  if (!heatmap?.startDate || !heatmap?.endDate) {
    return { weeks: [], monthLabels: [], maxCalls: 0 };
  }
  const dayLookup = new Map((heatmap.days || []).map((entry) => [entry.date, entry]));
  let maxCalls = 0;
  for (const entry of heatmap.days || []) {
    if (entry.calls > maxCalls) maxCalls = entry.calls;
  }

  const start = parseUtcDate(heatmap.startDate);
  const end = parseUtcDate(heatmap.endDate);
  const gridStart = addUtcDays(start, -start.getUTCDay());
  const gridEnd = addUtcDays(end, 6 - end.getUTCDay());

  const weeks = [];
  const monthLabels = [];
  let lastMonth = -1;

  for (let weekStart = gridStart; weekStart <= gridEnd; weekStart = addUtcDays(weekStart, 7)) {
    const columnIndex = weeks.length;
    const cells = [];
    let labeledThisWeek = false;

    for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
      const current = addUtcDays(weekStart, dayOffset);
      const dateKey = toUtcKey(current);
      const inRange = current >= start && current <= end;
      const stats = inRange ? dayLookup.get(dateKey) : null;
      const calls = stats?.calls || 0;
      const pickedUp = stats?.pickedUp || 0;

      if (inRange && !labeledThisWeek) {
        const month = current.getUTCMonth();
        if (month !== lastMonth && (current.getUTCDate() <= 7 || columnIndex === 0)) {
          monthLabels.push({ columnIndex, label: MONTH_SHORT[month] });
          lastMonth = month;
          labeledThisWeek = true;
        }
      }

      let level = 0;
      if (calls > 0 && maxCalls > 0) {
        const ratio = calls / maxCalls;
        if (ratio <= 0.25) level = 1;
        else if (ratio <= 0.5) level = 2;
        else if (ratio <= 0.75) level = 3;
        else level = 4;
      }

      cells.push({
        date: dateKey,
        inRange,
        calls,
        pickedUp,
        level,
      });
    }
    weeks.push(cells);
  }

  const visibleMonthLabels = monthLabels.filter((entry, index) => {
    const next = monthLabels[index + 1];
    return !next || next.columnIndex - entry.columnIndex >= 2;
  });

  return { weeks, monthLabels: visibleMonthLabels, maxCalls };
}

export default function CallActivityHeatmap({
  heatmap,
  loading,
  selectedDate,
  highlightSelectedDate,
}) {
  const [hoveredDay, setHoveredDay] = useState(null);
  const { weeks, monthLabels } = useMemo(() => buildWeeksGrid(heatmap), [heatmap]);

  const totalCalls = heatmap?.totalCalls ?? 0;
  const activeDays = heatmap?.activeDays ?? 0;
  const avgCallsPerActiveDay = heatmap?.avgCallsPerActiveDay ?? 0;
  const maxStreak = heatmap?.maxStreak ?? 0;
  const currentStreak = heatmap?.currentStreak ?? 0;

  const rangeSubtitle = heatmap?.startDate && heatmap?.endDate
    ? `${formatDate(`${heatmap.startDate}T12:00:00`)} – ${formatDate(`${heatmap.endDate}T12:00:00`)}`
    : 'Last 12 months';

  return (
    <section className="panel activity-heatmap-panel" aria-label="Call activity contribution heatmap">
      <div className="activity-heatmap-header">
        <div>
          <h3>Call activity</h3>
          <p className="activity-heatmap-subtitle">
            {loading && !heatmap
              ? 'Loading activity history…'
              : `${totalCalls.toLocaleString()} calls · ${rangeSubtitle}`}
          </p>
        </div>

        <div className="activity-wispr-stats" aria-label="Calling pace and streak metrics">
          <div className="activity-stat-pill primary">
            <div className="activity-stat-icon">
              <Gauge size={16} aria-hidden="true" />
            </div>
            <div>
              <span className="activity-stat-label">Calls per day</span>
              <strong>{loading && !heatmap ? '—' : avgCallsPerActiveDay}</strong>
              <small>{activeDays ? `avg over ${activeDays} active days` : 'No active days yet'}</small>
            </div>
          </div>

          <div className="activity-stat-pill">
            <div className="activity-stat-icon">
              <CalendarCheck2 size={16} aria-hidden="true" />
            </div>
            <div>
              <span className="activity-stat-label">Active days</span>
              <strong>{loading && !heatmap ? '—' : activeDays}</strong>
              <small>Days with logged calls</small>
            </div>
          </div>

          <div className="activity-stat-pill">
            <div className="activity-stat-icon">
              <Flame size={16} aria-hidden="true" />
            </div>
            <div>
              <span className="activity-stat-label">Streak</span>
              <strong>{loading && !heatmap ? '—' : `${currentStreak}d`}</strong>
              <small>{`Best: ${maxStreak}d`}</small>
            </div>
          </div>
        </div>
      </div>

      <div className="activity-heatmap-scroll">
        <div
          className="activity-heatmap-matrix"
          role="grid"
          aria-label="Daily call activity grid"
          style={{ '--heatmap-weeks': Math.max(weeks.length, 1) }}
        >
          <div className="activity-heatmap-months" aria-hidden="true">
            {weeks.map((_, columnIndex) => {
              const label = monthLabels.find((m) => m.columnIndex === columnIndex);
              return (
                <span key={columnIndex} className="activity-month-slot">
                  {label ? <span className="activity-month-label">{label.label}</span> : null}
                </span>
              );
            })}
          </div>

          <div className="activity-heatmap-body">
            <div className="activity-day-labels" aria-hidden="true">
              {DAY_LABELS.map((label, idx) => (
                <span key={idx}>{label}</span>
              ))}
            </div>

            <div className="activity-weeks-columns">
              {weeks.map((week, weekIndex) => (
                <div key={weekIndex} className="activity-week-col">
                  {week.map((cell) => {
                    if (!cell.inRange) {
                      return <span key={cell.date} className="activity-cell outside" aria-hidden="true" />;
                    }
                    const isSelected = highlightSelectedDate && cell.date === selectedDate;
                    const tooltip = cell.calls > 0
                      ? `${cell.calls} call${cell.calls === 1 ? '' : 's'} (${cell.pickedUp} picked up) on ${formatDate(`${cell.date}T12:00:00`)}`
                      : `No calls on ${formatDate(`${cell.date}T12:00:00`)}`;
                    return (
                      <button
                        key={cell.date}
                        type="button"
                        className={`activity-cell level-${cell.level}${isSelected ? ' selected' : ''}`}
                        title={tooltip}
                        aria-label={tooltip}
                        onMouseEnter={() => setHoveredDay(cell)}
                        onFocus={() => setHoveredDay(cell)}
                        onMouseLeave={() => setHoveredDay(null)}
                        onBlur={() => setHoveredDay(null)}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="activity-heatmap-footer">
        <span className="activity-hover-readout">
          {hoveredDay
            ? `${hoveredDay.calls} call${hoveredDay.calls === 1 ? '' : 's'} (${hoveredDay.pickedUp} picked up) · ${formatDate(`${hoveredDay.date}T12:00:00`)}`
            : 'Hover over any square to inspect daily call activity'}
        </span>
        <div className="activity-legend" aria-label="Activity intensity legend">
          <span>Less</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <span key={level} className={`activity-cell level-${level}`} aria-hidden="true" />
          ))}
          <span>More</span>
        </div>
      </div>
    </section>
  );
}
