import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { deriveNavigationAnchor, hashNavigationAnchor } from './navigationAnchors.js';
import { requireUnchangedNavigationAuthority } from './navigationAuthority.js';
import {
  lockNavigationJournalRetention,
  navigationAuthorityTransaction,
  readNavigationJournalSnapshot,
  requireNavigationJournalLease,
} from './navigationJournalRetention.js';

// Experimental staging only: these functions are not authorization or publication.
const LISTS = new Set(['master', 'due_6_month', 'due_1_year', 'free_service', 'warranty']);
const MAX_OWNER_CONTEXTS = 3;
const MAX_BUILDERS = 4;
const MAX_RESERVED_CONTEXTS = 128; // 128 * 16 MiB = 2 GiB of logical reservations.
const MAX_ROWS = 100000;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_ROWS = 500;
const MAX_ID_BYTES = 1024;
const ENTRY_FIXED_BYTES = 16 + 4 + 32;
const BUILD_LOCK_NAMESPACE = 1312904771;
const TRANSACTION_OPTIONS = { isolationLevel: 'ReadCommitted', timeout: 10000, maxWait: 2000 };

export class NavigationContextCapacityError extends Error {
  constructor() {
    super('Navigation context capacity limit reached.');
    this.name = 'NavigationContextCapacityError';
  }
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= MAX_ID_BYTES;
}

function hashEntry(hash, entry) {
  hash.update(`${JSON.stringify([entry.rowId, entry.customerId, entry.vehicleId, entry.milestoneId])}\n`, 'utf8');
}

export async function beginNavigationContext(db, { lease, ownerId, list, authorityPath }) {
  requireNavigationJournalLease(lease);
  if (!validId(ownerId) || !LISTS.has(list)) throw new Error('A valid navigation context owner and list are required.');

  const contextId = randomUUID();
  const anchorKey = randomBytes(32).toString('hex');
  await navigationAuthorityTransaction(db, authorityPath, async (tx, authority) => {
    await lockNavigationJournalRetention(tx);
    const [leaseRow] = await tx.$queryRaw`
      SELECT "id" FROM "public"."navigation_journal_leases"
      WHERE "id" = ${lease.id}::uuid AND "fence" = ${lease.fence}::uuid
        AND "incarnation" = ${authority.incarnation} AND "authorityRevision" = ${authority.revision}
        AND "snapshot" IS NULL AND "expiresAt" > clock_timestamp()
    `;
    if (!leaseRow) throw new Error('Navigation journal lease is expired, fenced, or already protected.');
    const [capacity] = await tx.$queryRaw`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE c."ownerId" = ${ownerId})::int AS owner,
        count(*) FILTER (
          WHERE c."state" = 'building' AND c."builtAt" IS NULL AND c."buildExpiresAt" > statement_timestamp()
            AND l."expiresAt" > statement_timestamp()
        )::int AS builders
      FROM "public"."navigation_contexts" c
      JOIN "public"."navigation_journal_leases" l ON l."id" = c."leaseId"
    `;
    if (!capacity || !Number.isInteger(capacity.total) || !Number.isInteger(capacity.owner)
      || !Number.isInteger(capacity.builders)) {
      throw new Error('Could not verify navigation context capacity.');
    }
    if (capacity.total >= MAX_RESERVED_CONTEXTS || capacity.owner >= MAX_OWNER_CONTEXTS
      || capacity.builders >= MAX_BUILDERS) throw new NavigationContextCapacityError();
    const inserted = await tx.$executeRaw`
      INSERT INTO "public"."navigation_contexts"
        ("id", "leaseId", "incarnation", "authorityRevision", "ownerId", "list", "anchorKey", "buildExpiresAt")
      SELECT ${contextId}::uuid, l."id", l."incarnation", l."authorityRevision", ${ownerId}, ${list}, decode(${anchorKey}, 'hex'),
        LEAST(l."expiresAt", clock_timestamp() + interval '60 seconds')
      FROM "public"."navigation_journal_leases" l
      WHERE l."id" = ${lease.id}::uuid AND l."fence" = ${lease.fence}::uuid
        AND l."incarnation" = ${authority.incarnation} AND l."authorityRevision" = ${authority.revision}
        AND l."snapshot" IS NULL AND l."expiresAt" > clock_timestamp()
    `;
    if (inserted !== 1) throw new Error('Navigation journal lease expired before context registration.');
  }, TRANSACTION_OPTIONS);
  return { id: contextId, lease };
}

async function stageNavigationContextEntries(tx, context, entries, authorityPath, authority) {
  if (!context || typeof context.id !== 'string') throw new Error('A navigation context is required.');
  requireNavigationJournalLease(context.lease);
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > MAX_BATCH_ROWS) {
    throw new Error(`Navigation staging batches must contain between 1 and ${MAX_BATCH_ROWS} rows.`);
  }
  const normalized = entries.map((entry) => {
    if (!entry || !validId(entry.rowId)
      || !['customerId', 'vehicleId', 'milestoneId'].every((key) => entry[key] == null || validId(entry[key]))) {
      throw new Error('Navigation staging requires valid row and optional entity identifiers.');
    }
    return {
      rowId: entry.rowId,
      customerId: entry.customerId ?? null,
      vehicleId: entry.vehicleId ?? null,
      milestoneId: entry.milestoneId ?? null,
    };
  });
  const bytes = normalized.reduce((total, entry) => total + ENTRY_FIXED_BYTES + Object.values(entry)
    .reduce((sum, value) => sum + (value === null ? 0 : Buffer.byteLength(value, 'utf8')), 0), 0);

  await requireUnchangedNavigationAuthority(authorityPath, authority);
  const rows = await tx.$queryRaw`
    UPDATE "public"."navigation_contexts" c
    SET "rowCount" = c."rowCount" + ${normalized.length},
        "logicalBytes" = c."logicalBytes" + ${bytes}
    FROM "public"."navigation_journal_leases" l
    WHERE c."id" = ${context.id}::uuid AND c."leaseId" = l."id"
      AND l."id" = ${context.lease.id}::uuid AND l."fence" = ${context.lease.fence}::uuid
      AND l."incarnation" = ${authority.incarnation} AND l."authorityRevision" = ${authority.revision}
      AND c."incarnation" = ${authority.incarnation} AND c."authorityRevision" = ${authority.revision}
      AND l."snapshot" IS NULL AND l."expiresAt" > clock_timestamp()
      AND c."state" = 'building' AND c."builtAt" IS NULL AND c."buildExpiresAt" > clock_timestamp()
      AND c."rowCount" + ${normalized.length} <= ${MAX_ROWS}
      AND c."logicalBytes" + ${bytes} <= ${MAX_BYTES}
      AND current_setting('transaction_isolation') = 'repeatable read'
      AND current_setting('navigation.source_write_prohibited', true) = 'on'
    RETURNING c."rowCount" - ${normalized.length} AS start, encode(c."anchorKey", 'hex') AS "anchorKey"
  `;
  if (rows.length !== 1 || !Number.isInteger(rows[0].start)
    || typeof rows[0].anchorKey !== 'string' || !/^[0-9a-f]{64}$/.test(rows[0].anchorKey)) {
    throw new Error('Navigation context is fenced, expired, over its staging limit, or outside a guarded snapshot.');
  }
  const key = Buffer.from(rows[0].anchorKey, 'hex');
  const staged = normalized.map((entry, index) => ({
    ...entry,
    anchorHash: hashNavigationAnchor(deriveNavigationAnchor(key, context.id, rows[0].start + index)),
  }));
  await tx.$executeRaw`
    INSERT INTO "public"."navigation_context_entries"
      ("contextId", "ordinal", "anchorHash", "rowId", "customerId", "vehicleId", "milestoneId")
    SELECT ${context.id}::uuid, ${rows[0].start} + item.ordinality::int - 1,
      decode(item.value->>'anchorHash', 'hex'),
      item.value->>'rowId', item.value->>'customerId', item.value->>'vehicleId', item.value->>'milestoneId'
    FROM jsonb_array_elements(${JSON.stringify(staged)}::jsonb) WITH ORDINALITY AS item(value, ordinality)
  `;
  return normalized;
}

export async function buildNavigationContext(db, context, build, authorityPath) {
  if (!context || typeof context.id !== 'string') throw new Error('A navigation context is required.');
  requireNavigationJournalLease(context.lease);
  if (typeof build !== 'function') throw new Error('A navigation context build callback is required.');

  return readNavigationJournalSnapshot(db, context.lease, async (tx, snapshot, authority) => {
    const slots = await tx.$queryRaw`
      SELECT slot FROM generate_series(1, ${MAX_BUILDERS}::int) AS slot
      WHERE pg_try_advisory_xact_lock(${BUILD_LOCK_NAMESPACE}::int, slot)
      LIMIT 1
    `;
    if (slots.length !== 1) throw new NavigationContextCapacityError();

    const contexts = await tx.$queryRaw`
      SELECT c."ownerId", c."list", c."leaseId"::text AS "leaseId",
        c."buildExpiresAt"::text AS "buildExpiresAt", encode(c."anchorKey", 'hex') AS "anchorKey"
      FROM "public"."navigation_contexts" c
      JOIN "public"."navigation_journal_leases" l ON l."id" = c."leaseId"
      WHERE c."id" = ${context.id}::uuid
        AND l."id" = ${context.lease.id}::uuid AND l."fence" = ${context.lease.fence}::uuid
        AND l."incarnation" = ${authority.incarnation} AND l."authorityRevision" = ${authority.revision}
        AND c."incarnation" = ${authority.incarnation} AND c."authorityRevision" = ${authority.revision}
        AND l."snapshot" IS NULL AND l."expiresAt" > clock_timestamp()
        AND c."state" = 'building' AND c."builtAt" IS NULL AND c."buildExpiresAt" > clock_timestamp()
      FOR UPDATE OF c SKIP LOCKED
    `;
    if (contexts.length !== 1 || !validId(contexts[0].ownerId) || !LISTS.has(contexts[0].list)
      || typeof contexts[0].leaseId !== 'string' || typeof contexts[0].buildExpiresAt !== 'string'
      || typeof contexts[0].anchorKey !== 'string' || !/^[0-9a-f]{64}$/.test(contexts[0].anchorKey)) {
      throw new Error('Navigation context is fenced, expired, already built, or being built.');
    }

    const [ownerLock] = await tx.$queryRaw`
      SELECT pg_try_advisory_xact_lock(
        hashtextextended(${`navigation-context-build-owner:${contexts[0].ownerId}`}, 0)
      ) AS acquired
    `;
    if (!ownerLock || typeof ownerLock.acquired !== 'boolean') {
      throw new Error('Could not verify navigation context build capacity.');
    }
    if (!ownerLock.acquired) throw new NavigationContextCapacityError();

    const expectedEntries = createHash('sha256');
    let stagingError;
    let pendingAppend;
    const append = (entries) => {
      if (pendingAppend) {
        const error = new Error('Navigation staging batches must be appended sequentially.');
        stagingError ??= error;
        throw error;
      }
      const operation = stageNavigationContextEntries(tx, context, entries, authorityPath, authority).then((staged) => {
        for (const entry of staged) hashEntry(expectedEntries, entry);
      });
      pendingAppend = operation;
      operation.then(
        () => { pendingAppend = null; },
        (error) => { pendingAppend = null; stagingError ??= error; },
      );
      return operation;
    };
    let value;
    try {
      value = await build(append);
    } catch (error) {
      if (pendingAppend) await Promise.allSettled([pendingAppend]);
      throw error;
    }
    if (pendingAppend) {
      await pendingAppend;
      throw new Error('Navigation staging batches must finish before the build callback returns.');
    }
    if (stagingError) throw stagingError;
    const key = Buffer.from(contexts[0].anchorKey, 'hex');
    const actualEntries = createHash('sha256');
    let afterOrdinal = -1;
    while (true) {
      const entries = await tx.$queryRaw`
        SELECT e."ordinal", encode(e."anchorHash", 'hex') AS "anchorHash",
          e."rowId", e."customerId", e."vehicleId", e."milestoneId"
        FROM "public"."navigation_context_entries" e
        WHERE e."contextId" = ${context.id}::uuid AND e."ordinal" > ${afterOrdinal}
        ORDER BY e."ordinal"
        LIMIT ${MAX_BATCH_ROWS}
      `;
      for (const entry of entries) {
        if (!Number.isInteger(entry.ordinal) || entry.ordinal <= afterOrdinal
          || !validId(entry.rowId)
          || !['customerId', 'vehicleId', 'milestoneId'].every((field) => entry[field] === null || validId(entry[field]))
          || entry.anchorHash !== hashNavigationAnchor(deriveNavigationAnchor(key, context.id, entry.ordinal))) {
          throw new Error('Navigation context staged sequence is inconsistent.');
        }
        hashEntry(actualEntries, entry);
        afterOrdinal = entry.ordinal;
      }
      if (entries.length < MAX_BATCH_ROWS) break;
    }
    if (!timingSafeEqual(expectedEntries.digest(), actualEntries.digest())) {
      throw new Error('Navigation context staged sequence is inconsistent.');
    }
    const valid = await tx.$queryRaw`
      UPDATE "public"."navigation_contexts" c
      SET "builtAt" = clock_timestamp(), "buildSnapshot" = ${snapshot}::pg_snapshot
      WHERE c."id" = ${context.id}::uuid AND c."state" = 'building' AND c."builtAt" IS NULL
        AND c."incarnation" = ${authority.incarnation} AND c."authorityRevision" = ${authority.revision}
        AND c."buildExpiresAt" > clock_timestamp()
        AND EXISTS (
          SELECT 1 FROM "public"."navigation_context_entries" e
          WHERE e."contextId" = c."id"
          HAVING count(*) = c."rowCount"
            AND COALESCE(min(e."ordinal"), 0) = 0
            AND COALESCE(max(e."ordinal"), -1) = c."rowCount" - 1
            AND COALESCE(sum(16 + 4 + octet_length(e."anchorHash")
              + octet_length(e."rowId") + COALESCE(octet_length(e."customerId"), 0)
              + COALESCE(octet_length(e."vehicleId"), 0) + COALESCE(octet_length(e."milestoneId"), 0)), 0)
              = c."logicalBytes"
        )
      RETURNING c."builtAt" <= c."buildExpiresAt" AS "beforeDeadline",
        c."ownerId", c."list", c."leaseId"::text AS "leaseId",
        c."buildExpiresAt"::text AS "buildExpiresAt", encode(c."anchorKey", 'hex') AS "anchorKey"
    `;
    if (valid.length !== 1 || valid[0].beforeDeadline !== true
      || ['ownerId', 'list', 'leaseId', 'buildExpiresAt', 'anchorKey']
        .some((field) => valid[0][field] !== contexts[0][field])) {
      throw new Error('Navigation context build deadline expired or staged sequence is inconsistent.');
    }
    return value;
  }, authorityPath);
}
