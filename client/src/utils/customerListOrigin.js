const LISTS = {
  'Due 6-Month': 'due_6_month',
  'Due 1-Year': 'due_1_year',
  Warranty: 'warranty',
  'Free Service': 'free_service',
  'Master list': 'master',
};

// Browser history state is untrusted and is not a navigation permit.
export function customerListOrigin(view, record, filters) {
  const list = Object.hasOwn(LISTS, view) ? LISTS[view] : null;
  if (!list || typeof record?.id !== 'string' || !record.id) return null;
  return {
    list,
    rowId: record.id,
    vehicleId: record.vehicleId || null,
    milestoneId: record.milestoneId || null,
    filters: { ...filters, ...(filters.serviceListFilters && { serviceListFilters: { ...filters.serviceListFilters } }) },
  };
}
