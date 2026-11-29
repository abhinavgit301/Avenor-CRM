import {
  compareByDueDateThenId,
  compareByServiceStatusThenDueDate,
  decodeDueCursor,
  encodeDueCursor,
  filterServiceListRecords,
  paginateByCursor,
  paginateRecords,
  parsePagination,
} from '../../src/utils/pagination.js';

export function compareDuePresentation(expectedRecords, actualRecords, {
  query = {},
  statusOrdering = false,
  cursor = null,
} = {}) {
  if (!Array.isArray(expectedRecords) || !Array.isArray(actualRecords)) {
    throw new Error('Presentation comparison requires two record arrays.');
  }
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    throw new Error('Presentation query must be an object.');
  }

  const pagination = parsePagination(query);
  if (pagination.error) throw new Error(pagination.error);
  const filtering = filterServiceListRecords(expectedRecords, query);
  if (filtering.error) throw new Error(filtering.error);

  const records = [...filtering.records].sort(statusOrdering
    ? compareByServiceStatusThenDueDate
    : compareByDueDateThenId);
  const actualFilter = filterServiceListRecords(actualRecords, query);
  if (actualFilter.error) throw new Error(actualFilter.error);
  const actualSorted = [...actualFilter.records].sort(statusOrdering
    ? compareByServiceStatusThenDueDate
    : compareByDueDateThenId);

  const decodedCursor = cursor ? decodeDueCursor(cursor) : null;
  if (cursor && !decodedCursor) throw new Error('Due-list cursor is not valid.');
  if (cursor && statusOrdering && decodedCursor.status == null) {
    throw new Error('Due-list cursor is outdated. Reload the list.');
  }

  const page = cursor
    ? paginateByCursor(records, { limit: pagination.limit, cursor: decodedCursor, statusOrdering })
    : pagination.hasPagination
      ? paginateRecords(records, pagination)
      : { records, total: records.length };
  const actualPage = cursor
    ? paginateByCursor(actualSorted, { limit: pagination.limit, cursor: decodedCursor, statusOrdering })
    : pagination.hasPagination
      ? paginateRecords(actualSorted, pagination)
      : { records: actualSorted, total: actualSorted.length };

  const actualIds = actualSorted.map((record) => record?.id);
  const pageIds = page.records.map((record) => record?.id);
  const actualPageIds = actualPage.records.map((record) => record?.id);
  const pageDifference = pageIds.length === actualPageIds.length
    && pageIds.every((id, index) => id === actualPageIds[index])
    ? 0
    : Math.max(pageIds.length, actualPageIds.length);
  const expectedIdSet = new Set(records.map((record) => record?.id));
  const actualIdSet = new Set(actualIds);
  const missing = [...expectedIdSet].filter((id) => id != null && !actualIdSet.has(id)).length;
  const unexpected = [...actualIdSet].filter((id) => id != null && !expectedIdSet.has(id)).length;

  let orderDifference = 0;
  for (let index = 0; index < Math.max(actualIds.length, records.length); index += 1) {
    if (actualIds[index] !== records[index]?.id) orderDifference += 1;
  }

  const pageValid = pageIds.length === page.records.length && pageDifference === 0;
  const nextCursor = pageIds.length
    ? cursor
      ? page.nextCursor
      : page.hasMore
        ? encodeDueCursor(page.records.at(-1), { statusOrdering })
        : null
    : null;

  return {
    expectedCount: records.length,
    actualCount: actualSorted.length,
    missing,
    unexpected,
    orderDifference,
    pageCount: pageIds.length,
    pageValid,
    nextCursor,
    matches: missing === 0 && unexpected === 0 && orderDifference === 0 && pageValid,
  };
}
