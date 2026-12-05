import { randomUUID } from 'node:crypto';
import { readNavigationAuthority, requireUnchangedNavigationAuthority } from './navigationAuthority.js';

// Experimental foundation only: callers must not use this as authorization or live provenance.
const MAX_LEASE_MS = 15 * 60 * 1000;
const MAX_CLEANUP_ROWS = 10000;
const MAX_ACTIVE_LEASES = 500;
const TRANSACTION_OPTIONS = { isolationLevel: 'ReadCommitted', timeout: 10000, maxWait: 2000 };
const SNAPSHOT_TRANSACTION_OPTIONS = { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 };

export async function navigationAuthorityTransaction(db, authorityPath, callback, options) {
  const authority = await readNavigationAuthority(authorityPath);
  const result = await db.$transaction(async (tx) => {
    const value = await callback(tx, authority);
    await requireUnchangedNavigationAuthority(authorityPath, authority);
    return value;
  }, options);
  await requireUnchangedNavigationAuthority(authorityPath, authority);
  return result;
}

export class NavigationJournalCapacityError extends Error {
  constructor() {
    super('Navigation journal lease limit reached.');
    this.name = 'NavigationJournalCapacityError';
  }
}

export class NavigationJournalStaleError extends Error {
  constructor() {
    super('Navigation snapshot became stale during the read.');
    this.name = 'NavigationJournalStaleError';
  }
}

export function requireNavigationJournalLease(lease) {
  if (!lease || typeof lease.id !== 'string' || typeof lease.fence !== 'string') {
    throw new Error('A navigation journal lease and fence are required.');
  }
}

export async function lockNavigationJournalRetention(tx) {
  await tx.$queryRaw`
    SELECT 1::int AS locked
    FROM (SELECT pg_advisory_xact_lock(hashtextextended('navigation-journal-retention', 0))) AS retention_lock
  `;
}

export async function registerNavigationJournalLease(db, { ttlMs, authorityPath }) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LEASE_MS) {
    throw new Error(`Navigation journal lease duration must be between 1 and ${MAX_LEASE_MS} milliseconds.`);
  }
  const lease = { id: randomUUID(), fence: randomUUID() };
  return navigationAuthorityTransaction(db, authorityPath, async (tx, authority) => {
    await lockNavigationJournalRetention(tx);
    const [capacity] = await tx.$queryRaw`
      SELECT EXISTS (
        SELECT 1 FROM "public"."navigation_journal_leases"
        WHERE "expiresAt" > statement_timestamp()
        OFFSET ${MAX_ACTIVE_LEASES - 1} LIMIT 1
      ) AS "full"
    `;
    if (!capacity || typeof capacity.full !== 'boolean') {
      throw new Error('Could not verify navigation journal lease capacity.');
    }
    if (capacity.full) throw new NavigationJournalCapacityError();
    const [row] = await tx.$queryRaw`
      INSERT INTO "public"."navigation_journal_leases"
        ("id", "fence", "incarnation", "authorityRevision", "registrationXid", "expiresAt")
      VALUES (${lease.id}::uuid, ${lease.fence}::uuid, ${authority.incarnation}, ${authority.revision}, pg_current_xact_id(),
        clock_timestamp() + ${ttlMs}::bigint * interval '1 millisecond')
      RETURNING "expiresAt"
    `;
    return { ...lease, expiresAt: row.expiresAt };
  }, TRANSACTION_OPTIONS);
}

export async function captureNavigationJournalSnapshot(tx) {
  const [row] = await tx.$queryRaw`
    WITH source_write_guard AS MATERIALIZED (
      SELECT set_config('navigation.source_write_prohibited', 'on', true) AS value
    )
    SELECT current_setting('transaction_isolation') AS isolation,
      pg_current_xact_id_if_assigned() IS NOT NULL AS "transactionIdAssigned",
      pg_current_snapshot()::text AS snapshot,
      source_write_guard.value AS "sourceWriteGuard"
    FROM source_write_guard
  `;
  if (!row || row.isolation !== 'repeatable read' || row.transactionIdAssigned !== false
    || row.sourceWriteGuard !== 'on' || typeof row.snapshot !== 'string' || !row.snapshot) {
    throw new Error('Navigation snapshot capture requires a repeatable-read transaction with no assigned transaction ID.');
  }
  return row.snapshot;
}

export async function protectNavigationJournalSnapshot(db, lease, snapshot, authorityPath) {
  requireNavigationJournalLease(lease);
  if (typeof snapshot !== 'string' || !snapshot.trim()) {
    throw new Error('A navigation database snapshot is required.');
  }
  return navigationAuthorityTransaction(db, authorityPath, async (tx, authority) => {
    await lockNavigationJournalRetention(tx);
    const rows = await tx.$queryRaw`
      UPDATE "public"."navigation_journal_leases" l
      SET "snapshot" = ${snapshot}::pg_snapshot
      WHERE l."id" = ${lease.id}::uuid AND l."fence" = ${lease.fence}::uuid
        AND l."incarnation" = ${authority.incarnation} AND l."authorityRevision" = ${authority.revision}
        AND l."snapshot" IS NULL AND l."expiresAt" > clock_timestamp()
        AND pg_visible_in_snapshot(l."registrationXid", ${snapshot}::pg_snapshot)
        AND NOT EXISTS (
          SELECT 1 FROM "public"."navigation_contexts" c
          WHERE c."leaseId" = l."id"
            AND (c."builtAt" IS NULL OR c."buildSnapshot"::text IS DISTINCT FROM (${snapshot}::pg_snapshot)::text)
        )
      RETURNING l."id"
    `;
    if (rows.length !== 1) throw new Error('Navigation journal lease is expired, fenced, or incompatible with the snapshot.');
  }, TRANSACTION_OPTIONS);
}

export async function inspectNavigationJournal(db, lease, authorityPath) {
  requireNavigationJournalLease(lease);
  return navigationAuthorityTransaction(db, authorityPath, async (tx, authority) => {
    await lockNavigationJournalRetention(tx);
    const rows = await tx.$queryRaw`
      SELECT EXISTS (
        SELECT 1 FROM "public"."navigation_change_journal" j
        WHERE j."transactionId" >= pg_snapshot_xmin(l."snapshot")
          AND NOT pg_visible_in_snapshot(j."transactionId", l."snapshot")
      ) AS "changesObserved"
      FROM "public"."navigation_journal_leases" l
      WHERE l."id" = ${lease.id}::uuid AND l."fence" = ${lease.fence}::uuid
        AND l."incarnation" = ${authority.incarnation} AND l."authorityRevision" = ${authority.revision}
        AND l."snapshot" IS NOT NULL AND l."expiresAt" > clock_timestamp()
    `;
    if (rows.length !== 1 || typeof rows[0].changesObserved !== 'boolean') {
      throw new Error('Navigation journal lease is expired, fenced, or not protected.');
    }
    return rows[0].changesObserved;
  }, TRANSACTION_OPTIONS);
}

// This only checks journal freshness at one instant; it does not certify response provenance or authorization.
export async function readNavigationJournalSnapshot(db, lease, read, authorityPath) {
  requireNavigationJournalLease(lease);
  if (typeof read !== 'function') throw new Error('A navigation snapshot read callback is required.');

  const result = await navigationAuthorityTransaction(db, authorityPath, async (tx, authority) => {
    const rows = await tx.$queryRaw`
      SELECT 1 FROM "public"."navigation_journal_leases" l
      WHERE l."id" = ${lease.id}::uuid AND l."fence" = ${lease.fence}::uuid
        AND l."incarnation" = ${authority.incarnation} AND l."authorityRevision" = ${authority.revision}
        AND l."snapshot" IS NULL AND l."expiresAt" > clock_timestamp()
    `;
    if (rows.length !== 1) throw new Error('Navigation journal lease is expired, fenced, or already protected.');
    const snapshot = await captureNavigationJournalSnapshot(tx);
    const value = await read(tx, snapshot, authority);
    return { snapshot, value };
  }, SNAPSHOT_TRANSACTION_OPTIONS);

  await protectNavigationJournalSnapshot(db, lease, result.snapshot, authorityPath);
  if (await inspectNavigationJournal(db, lease, authorityPath)) throw new NavigationJournalStaleError();
  return result;
}

export async function releaseNavigationJournalLease(db, lease) {
  requireNavigationJournalLease(lease);
  return db.$transaction(async (tx) => {
    await lockNavigationJournalRetention(tx);
    const revoked = await tx.$queryRaw`
      UPDATE "public"."navigation_journal_leases" l
      SET "expiresAt" = LEAST(l."expiresAt", clock_timestamp()), "releasedAt" = clock_timestamp()
      WHERE l."id" = ${lease.id}::uuid AND l."fence" = ${lease.fence}::uuid
        AND l."releasedAt" IS NULL
        AND EXISTS (SELECT 1 FROM "public"."navigation_contexts" c WHERE c."leaseId" = l."id")
      RETURNING l."id"
    `;
    if (revoked.length === 1) return;
    const rows = await tx.$queryRaw`
      DELETE FROM "public"."navigation_journal_leases" l
      WHERE l."id" = ${lease.id}::uuid AND l."fence" = ${lease.fence}::uuid
        AND l."releasedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "public"."navigation_contexts" c WHERE c."leaseId" = l."id")
      RETURNING l."id"
    `;
    if (rows.length !== 1) throw new Error('Navigation journal lease is missing or fenced.');
  }, TRANSACTION_OPTIONS);
}

export async function cleanupNavigationJournal(db, { maxRows, authorityPath }) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_CLEANUP_ROWS) {
    throw new Error(`Navigation journal cleanup batch must be between 1 and ${MAX_CLEANUP_ROWS} rows.`);
  }
  return navigationAuthorityTransaction(db, authorityPath, async (tx, authority) => {
    await lockNavigationJournalRetention(tx);
    const contexts = await tx.$queryRaw`
      SELECT c."id"::text AS "id"
      FROM "public"."navigation_contexts" c
      JOIN "public"."navigation_journal_leases" l ON l."id" = c."leaseId"
      WHERE l."expiresAt" <= statement_timestamp()
        OR l."incarnation" IS DISTINCT FROM ${authority.incarnation}
        OR l."authorityRevision" IS DISTINCT FROM ${authority.revision}
        OR c."incarnation" IS DISTINCT FROM ${authority.incarnation}
        OR c."authorityRevision" IS DISTINCT FROM ${authority.revision}
        OR (c."state" = 'building' AND c."builtAt" IS NULL
          AND c."buildExpiresAt" <= statement_timestamp())
      ORDER BY LEAST(l."expiresAt", c."buildExpiresAt"), c."id"
      LIMIT ${maxRows}
      FOR UPDATE OF c SKIP LOCKED
    `;
    const contextIds = JSON.stringify(contexts.map((context) => context.id));
    await tx.$executeRaw`
      UPDATE "public"."navigation_journal_leases" l
      SET "expiresAt" = LEAST(l."expiresAt", clock_timestamp()), "releasedAt" = clock_timestamp()
      WHERE l."releasedAt" IS NULL
        AND EXISTS (
          SELECT 1 FROM "public"."navigation_contexts" c
          WHERE c."leaseId" = l."id"
            AND c."id" IN (
              SELECT value::uuid FROM jsonb_array_elements_text(${contextIds}::jsonb)
            )
        )
    `;
    await tx.$executeRaw`
      DELETE FROM "public"."navigation_context_entries"
      WHERE ctid IN (
        SELECT e.ctid FROM "public"."navigation_context_entries" e
        WHERE e."contextId" IN (
          SELECT value::uuid FROM jsonb_array_elements_text(${contextIds}::jsonb)
        )
        ORDER BY e."contextId", e."ordinal"
        LIMIT ${maxRows}
      )
    `;
    await tx.$executeRaw`
      DELETE FROM "public"."navigation_contexts" c
      WHERE c."id" IN (
        SELECT value::uuid FROM jsonb_array_elements_text(${contextIds}::jsonb)
      )
      AND NOT EXISTS (
        SELECT 1 FROM "public"."navigation_context_entries" e WHERE e."contextId" = c."id"
      )
    `;
    await tx.$executeRaw`
      DELETE FROM "public"."navigation_journal_leases" l
      WHERE "id" IN (
        SELECT expired."id" FROM "public"."navigation_journal_leases" expired
        WHERE (expired."expiresAt" <= statement_timestamp()
          OR expired."incarnation" IS DISTINCT FROM ${authority.incarnation}
          OR expired."authorityRevision" IS DISTINCT FROM ${authority.revision})
          AND NOT EXISTS (
            SELECT 1 FROM "public"."navigation_contexts" c WHERE c."leaseId" = expired."id"
          )
        ORDER BY expired."expiresAt", expired."id"
        LIMIT ${maxRows}
      )
    `;
    const rows = await tx.$queryRaw`
      DELETE FROM "public"."navigation_change_journal"
      WHERE "id" IN (
        SELECT j."id"
        FROM "public"."navigation_change_journal" j
        WHERE NOT EXISTS (
          SELECT 1 FROM "public"."navigation_journal_leases" l
          WHERE l."snapshot" IS NULL
            OR NOT pg_visible_in_snapshot(j."transactionId", l."snapshot")
        )
        ORDER BY j."id"
        LIMIT ${maxRows}
      )
      RETURNING "id"
    `;
    return rows.length;
  }, TRANSACTION_OPTIONS);
}
