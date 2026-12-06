import { monthOptions } from '../utils/months.js';

const FIRST_AVAILABLE_YEAR = 2015;

function isImpossibleDate({ dateYear, dateMonth, dateDay }) {
  const month = Number(dateMonth);
  const day = Number(dateDay);
  if (!month || !day) return false;
  const year = Number(dateYear);
  const leap = !year || (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0));
  return day > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function selectedView(filters) {
  if (filters.dateDay) return 'day';
  if (filters.dateMonth) return 'month';
  if (filters.dateYear) return 'year';
  return 'all';
}

function yearsForFilters(filters) {
  const currentYear = new Date().getFullYear();
  const years = Array.from(
    { length: currentYear - FIRST_AVAILABLE_YEAR + 1 },
    (_, index) => currentYear - index,
  );
  const selectedYear = Number(filters.dateYear);
  if (filters.dateYear && Number.isInteger(selectedYear) && !years.includes(selectedYear)) {
    years.push(selectedYear);
    years.sort((left, right) => right - left);
  }
  return years;
}

export default function DateComponentFilters({
  filters = {},
  onChange,
  viewLabel = 'View',
  dayLabel = 'Date',
  showViewSelector = true,
}) {
  const view = selectedView(filters);
  const showDaySelector = !showViewSelector || view === 'day';
  const now = new Date();
  const year = Number(filters.dateYear) || now.getFullYear();
  const month = Number(filters.dateMonth) || now.getMonth() + 1;

  function changeView(nextView) {
    if (nextView === 'all') {
      onChange(null, '');
      return;
    }

    const nextYear = String(year);
    onChange('dateYear', nextYear);
    if (nextView === 'day' || nextView === 'month') {
      onChange('dateMonth', String(month));
      onChange('dateDay', nextView === 'day'
        ? String(Number(filters.dateDay) || now.getDate())
        : '');
      return;
    }
    onChange('dateMonth', '');
    onChange('dateDay', '');
  }

  return (
    <>
      {showViewSelector && (
        <label className="date-component-filter">
          <span>{viewLabel}</span>
          <select aria-label={viewLabel} value={view} onChange={(event) => changeView(event.target.value)}>
            <option value="all">All dates</option>
            <option value="day">Single day</option>
            <option value="month">Whole month</option>
            <option value="year">Whole year</option>
          </select>
        </label>
      )}
      {showDaySelector && (
        <label className="date-component-filter">
          <span>{dayLabel}</span>
          <select aria-label={dayLabel} value={filters.dateDay || ''} onChange={(event) => onChange('dateDay', event.target.value)}>
            <option value="">All dates</option>
            {Array.from({ length: 31 }, (_, index) => (
              <option key={index + 1} value={index + 1}>{index + 1}</option>
            ))}
          </select>
        </label>
      )}
      <label className="date-component-filter">
        <span>Month</span>
        <select aria-label="Month" value={filters.dateMonth || ''} onChange={(event) => onChange('dateMonth', event.target.value)}>
          <option value="">All months</option>
          {monthOptions.map((monthName, index) => (
            <option key={monthName} value={index + 1}>{monthName}</option>
          ))}
        </select>
      </label>
      <label className="date-component-filter">
        <span>Year</span>
        <select aria-label="Year" value={filters.dateYear || ''} onChange={(event) => onChange('dateYear', event.target.value)}>
          <option value="">All years</option>
          {yearsForFilters(filters).map((availableYear) => (
            <option key={availableYear} value={availableYear}>{availableYear}</option>
          ))}
        </select>
      </label>
      {showDaySelector && isImpossibleDate(filters) && (
        <span role="status">The selected calendar date does not exist.</span>
      )}
    </>
  );
}
