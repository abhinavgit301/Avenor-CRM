import { memo } from 'react';
import { X } from 'lucide-react';
import { MASTER_REPAIR_TYPE_ORDER } from '../utils/repairTypes.js';
import DateComponentFilters from './DateComponentFilters.jsx';

function AccordionFiltersBase({
  search,
  onSearchChange,
  ariaLabel,
  kind,
  dueCategory,
  onDueCategoryChange,
  repairType,
  onRepairTypeChange,
  filters = {},
  defaultFilters = {},
  onFilterChange,
  currentRole,
  allocationCres = [],
  onClear,
  dateFilters,
  onDateFilterChange,
}) {
  const isDue = kind === 'due';
  const isFree = kind === 'free' || kind === 'followup-free';
  const isWarranty = kind === 'warranty' || kind === 'followup-warranty';
  const isFollowUp = kind?.startsWith('followup-');
  const isFollowUpService = ariaLabel === 'Follow-up filters' && !kind && Boolean(dateFilters);
  const isFollowUpFree = ariaLabel === 'Follow-up filters' && kind === 'followup-free' && Boolean(dateFilters);
  const isFollowUpWarranty = ariaLabel === 'Follow-up filters' && kind === 'followup-warranty' && Boolean(dateFilters);
  const hasSeparateFollowUpDateRow = isFollowUpFree;
  const hasInlineFollowUpSearch = isFollowUpService || isFollowUpFree || isFollowUpWarranty;
  const searchPlaceholder = isDue ? 'Name, mobile, VIN, registration or RO' : 'Name, mobile, VIN or registration';
  const atDefaults = Object.keys({ ...filters, ...defaultFilters }).every((key) => (filters[key] || '') === (defaultFilters[key] || ''));
  const searchField = (
    <label className="master-list-search accordion-search-row">
      Search customers
      <span className="master-list-search-control">
        <input
          type="search"
          value={search}
          placeholder={searchPlaceholder}
          aria-label={`Search by customer ${searchPlaceholder.toLowerCase()}`}
          onChange={(event) => onSearchChange(event.target.value)}
        />
        {search && (
          <button type="button" className="master-list-clear-search" aria-label="Clear search" onClick={() => onSearchChange('')}>
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </span>
    </label>
  );
  return (
    <div className="accordion-list-filters" aria-label={ariaLabel}>
      {!hasInlineFollowUpSearch && searchField}
      <div className={`master-list-filters accordion-filter-row${isFollowUpService ? ' followup-service-filter-row' : ''}${isFollowUpFree ? ' followup-free-filter-row' : ''}${isFollowUpWarranty ? ' followup-warranty-filter-row' : ''}`}>
        {hasInlineFollowUpSearch && searchField}
        {isDue && <>
          <label>
            Due category
            <select value={dueCategory} onChange={(event) => onDueCategoryChange(event.target.value)}>
              <option value="">All customers</option>
              <option value="6m">6 Months Due</option>
              <option value="1y">1 Year Due</option>
              <option value="allDue">All Due Customers</option>
            </select>
          </label>
          <label>
            Repair type
            <select value={repairType} onChange={(event) => onRepairTypeChange(event.target.value)}>
              <option value="">All repair types</option>
              {MASTER_REPAIR_TYPE_ORDER.map((type) => (
                <option key={type} value={type}>{type === 'Free' ? 'Free Service' : type === 'Paid' ? 'Paid Service' : type}</option>
              ))}
            </select>
          </label>
          <label>
            Due status
            <select value={filters.pastDueOnly || ''} onChange={(event) => onFilterChange('pastDueOnly', event.target.value)}>
              <option value="">All due dates</option>
              <option value="true">Past due</option>
            </select>
          </label>
        </>}
        {isFree && <>
          <label>Milestone
            <select value={filters.milestone || ''} onChange={(event) => onFilterChange('milestone', event.target.value)}>
              <option value="">All milestones</option>
              <option value="1">1st free service</option>
              <option value="2">2nd free service</option>
              <option value="3">3rd free service</option>
            </select>
          </label>
          <label>Service status
            <select value={filters.graceStatus ?? ''} onChange={(event) => onFilterChange('graceStatus', event.target.value)}>
              <option value="active">Upcoming + Grace</option>
              <option value="upcoming">Upcoming</option>
              <option value="grace">Grace period</option>
              <option value="expired">Expired</option>
              <option value="">All statuses</option>
            </select>
          </label>
        </>}
        {(isFree || isWarranty) && currentRole === 'CCM' && <label>Assigned CRE
          <select value={filters.assigneeId || ''} onChange={(event) => onFilterChange('assigneeId', event.target.value)}>
            <option value="">All CREs</option>
            {allocationCres.map((cre) => <option key={cre.id} value={cre.id}>{cre.name || cre.username}</option>)}
          </select>
        </label>}
        {(isFree || isWarranty) && !isFollowUp && <label>Follow-up
          <select value={filters.followUpStatus || ''} onChange={(event) => onFilterChange('followUpStatus', event.target.value)}>
            <option value="">Any follow-up status</option>
            <option value="scheduled">Scheduled</option>
            <option value="notScheduled">Not scheduled</option>
          </select>
        </label>}
        {dateFilters && !hasSeparateFollowUpDateRow && (
          <DateComponentFilters
            filters={dateFilters}
            onChange={onDateFilterChange}
            showViewSelector={!isFollowUpService && !isFollowUpWarranty}
          />
        )}
        {!hasSeparateFollowUpDateRow && (
          <label>Contact status
            <select
              aria-label="Filter by contact status"
              value={filters.contactStatus || ''}
              onChange={(event) => onFilterChange('contactStatus', event.target.value)}
            >
              <option value="">All contact statuses</option>
              <option value="Not contacted">Not contacted</option>
              <option value="Follow-up">Follow-up</option>
              <option value="Appointment">Appointment</option>
              <option value="Contacted">Contacted</option>
              <option value="Already serviced">Already serviced</option>
            </select>
          </label>
        )}
        <button
          type="button"
          className="outline-btn master-list-clear-filters"
          disabled={!search && !dueCategory && !repairType && atDefaults && !Object.values(dateFilters || {}).some(Boolean)}
          onClick={() => {
            onSearchChange('');
            if (isDue) {
              onDueCategoryChange('');
              onRepairTypeChange('');
            }
            onClear?.();
          }}
        >Clear filters</button>
      </div>
      {hasSeparateFollowUpDateRow && (
        <div className={`master-list-filters followup-date-filter-row${isFollowUpFree ? ' followup-free-date-filter-row' : ''}${isFollowUpWarranty ? ' followup-warranty-date-filter-row' : ''}`}>
          <DateComponentFilters
            filters={dateFilters}
            onChange={onDateFilterChange}
            showViewSelector={false}
          />
          <label>Contact status
            <select
              aria-label="Filter by contact status"
              value={filters.contactStatus || ''}
              onChange={(event) => onFilterChange('contactStatus', event.target.value)}
            >
              <option value="">All contact statuses</option>
              <option value="Not contacted">Not contacted</option>
              <option value="Follow-up">Follow-up</option>
              <option value="Appointment">Appointment</option>
              <option value="Contacted">Contacted</option>
              <option value="Already serviced">Already serviced</option>
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

export default memo(AccordionFiltersBase);
