export async function requireDueShadowCurrentScope(tx, snapshotId) {
  if (typeof snapshotId !== 'string' || !snapshotId.trim()) throw new Error('A snapshot ID is required.');
  const rows = await tx.$queryRaw`
    SELECT "userId", "ccmId", "role", "asOf", "oneYearCount", "sixMonthCount"
    FROM "due_shadow_snapshots" WHERE "id" = ${snapshotId}
  `;
  const snapshot = rows[0];
  if (!snapshot) throw new Error('Due shadow snapshot not found.');
  if (!(snapshot.asOf instanceof Date) || Number.isNaN(snapshot.asOf.getTime())) {
    throw new Error('Due shadow snapshot has an invalid date.');
  }
  const user = await tx.user.findFirst({
    where: { id: snapshot.userId, status: 'active', role: { in: ['CRE', 'CCM'] } },
    select: { id: true, role: true, ccmId: true },
  });
  if (!user || !['CRE', 'CCM'].includes(user.role) || !user.ccmId?.trim()
    || user.role !== snapshot.role || user.ccmId !== snapshot.ccmId) {
    throw new Error('The snapshot user is inactive or its role or CCM has changed.');
  }
  return { snapshot, user };
}
