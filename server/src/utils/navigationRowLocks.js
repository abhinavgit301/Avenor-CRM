const TABLES = new Set([
  'users', 'customers', 'physical_vehicles', 'vehicles', 'allocations',
  'master_call_lists', 'workshop_visits',
]);

export async function lockNavigationRows(transaction, table, ids) {
  if (!TABLES.has(table)) throw new Error('Unsupported navigation lock table.');
  const sorted = [...new Set(ids.filter(Boolean))].sort();
  if (!sorted.length) return;
  await transaction.$queryRawUnsafe(
    `SELECT "id" FROM "${table}" WHERE "id" IN (SELECT jsonb_array_elements_text($1::jsonb)) ORDER BY "id" COLLATE "C" FOR SHARE`,
    JSON.stringify(sorted),
  );
}

export async function lockUserRowForUpdate(transaction, userId) {
  const rows = await transaction.$queryRaw`
    SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE
  `;
  return rows.length === 1;
}
