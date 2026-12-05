import { useState } from 'react';
import { monthOptions } from '../utils/months.js';

function isImpossibleDate({ dateYear, dateMonth, dateDay }) {
  const month = Number(dateMonth);
  const day = Number(dateDay);
  if (!month || !day) return false;
  const year = Number(dateYear);
  const leap = !year || (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0));
  return day > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export default function DateComponentFilters({ filters, onChange }) {
  const [draft, setDraft] = useState({ source: filters.dateYear || '', value: filters.dateYear || '' });
  const yearDraft = draft.source === (filters.dateYear || '') ? draft.value : filters.dateYear || '';
  const invalidYear = Boolean(filters.dateYear) && (!/^\d+$/.test(yearDraft) || Number(yearDraft) < 100 || Number(yearDraft) > 9998);
  return (
    <>
      <label>Year
        <select aria-label="Year" value={filters.dateYear ? 'specific' : ''} onChange={(event) => {
          const value = event.target.value ? String(new Date().getFullYear()) : '';
          setDraft({ source: value, value });
          onChange('dateYear', value);
        }}>
          <option value="">Every year</option>
          <option value="specific">Specific year</option>
        </select>
        {filters.dateYear && <input
          type="number" min="100" max="9998" aria-label="Specific year"
          value={yearDraft}
          onChange={(event) => {
            const value = event.target.value;
            const valid = /^\d+$/.test(value) && Number(value) >= 100 && Number(value) <= 9998;
            setDraft({ source: valid ? value : filters.dateYear, value });
            if (valid) onChange('dateYear', value);
          }}
        />}
      </label>
      <label>Month
        <select aria-label="Month" value={filters.dateMonth || ''} onChange={(event) => onChange('dateMonth', event.target.value)}>
          <option value="">Every month</option>
          {monthOptions.map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
        </select>
      </label>
      <label>Date
        <select aria-label="Date" value={filters.dateDay || ''} onChange={(event) => onChange('dateDay', event.target.value)}>
          <option value="">Every date</option>
          {Array.from({ length: 31 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
        </select>
      </label>
      {invalidYear && <span role="alert">Enter a year from 100 to 9998.</span>}
      {isImpossibleDate(filters) && <span role="status">The selected calendar date does not exist.</span>}
    </>
  );
}
