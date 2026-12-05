import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import {
  discoverNavigationCustomerProfile,
  getCustomerById,
  getNavigationDueCallList,
  getNavigationMasterList,
  revalidateNavigationCustomerProfile,
  withNavigationListSnapshot,
} from './recordsController.js';
import { loadFreeServiceList, loadWarrantyList } from './serviceListsController.js';
import { lockActiveAuthSession } from '../utils/authSessions.js';
import { lockNavigationRows } from '../utils/navigationRowLocks.js';
import { retryTransactionConflict, TransactionConflictExhausted } from '../utils/transactionConflictRetry.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_ROWS = 100000;
const SERVICE_FILTERS = [
  'milestone', 'graceStatus', 'contactStatus', 'assigneeId', 'followUpStatus',
  'saleFrom', 'saleTo', 'dueFrom', 'dueTo', 'expiryFrom', 'expiryTo',
];

function scope(user) {
  return {
    role: String(user.role).toUpperCase(),
    ccmId: user.ccmId || null,
    freeServiceEnabled: user.freeServiceEnabled === true,
    warrantyEnabled: user.warrantyEnabled === true,
  };
}

function sameScope(left, right) {
  return Boolean(left && right && left.role === right.role && left.ccmId === right.ccmId
    && left.freeServiceEnabled === right.freeServiceEnabled
    && left.warrantyEnabled === right.warrantyEnabled);
}

async function currentUser(id, database = prisma) {
  const user = await database.user.findUnique({ where: { id } });
  if (!user || user.status !== 'active') return null;
  return user;
}

function listQuery(list, filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return null;
  const query = {};
  const add = (key, value) => {
    if (value === undefined || value === null || value === '') return true;
    if (typeof value !== 'string' || value.length > 200) return false;
    query[key] = value;
    return true;
  };
  if (!add('search', filters.search) || !add('dueCategory', filters.dueCategory)
    || !add('repairType', filters.repairType)) return null;
  if (list === 'master') {
    if (['dateYear', 'dateMonth', 'dateDay'].some((key) => Object.hasOwn(filters, key)
      || (filters.serviceListFilters && Object.hasOwn(filters.serviceListFilters, key)))) return null;
    if (!add('creId', filters.creId) || !add('ccmId', filters.ccmId)) return null;
    return query;
  }
  if (!['due_6_month', 'due_1_year', 'free_service', 'warranty'].includes(list)) return null;
  const serviceFilters = filters.serviceListFilters || {};
  if (typeof serviceFilters !== 'object' || Array.isArray(serviceFilters)) return null;
  for (const key of SERVICE_FILTERS) if (!add(key, serviceFilters[key])) return null;
  if ((list === 'due_6_month' || list === 'due_1_year')
    && serviceFilters.pastDueOnly === 'true') query.pastDue = 'true';
  if (list === 'due_6_month' || list === 'due_1_year') query.window = list === 'due_6_month' ? '6m' : '1y';
  return query;
}

async function capture(handler, req) {
  let status = 200;
  let body;
  const res = {
    status(code) { status = code; return this; },
    json(value) { body = value; return this; },
  };
  await handler(req, res);
  return { status, body };
}

async function readList(user, list, filters) {
  const query = listQuery(list, filters);
  if (!query) return { error: 'Invalid navigation list or filters.', status: 400 };
  if (list !== 'master' && !['CCM', 'CRE'].includes(String(user.role).toUpperCase())) {
    return { error: 'You do not have permission to access this list.', status: 403 };
  }
  const handler = list === 'master' ? getNavigationMasterList
    : list === 'free_service' ? loadFreeServiceList
      : list === 'warranty' ? (req, res) => withNavigationListSnapshot(
        (transaction) => loadWarrantyList(req, res, transaction), res,
      ) : getNavigationDueCallList;
  const result = await capture(handler, { user, query });
  if (result.status !== 200) return { error: result.body?.message || 'List unavailable.', status: result.status };
  if (!Array.isArray(result.body?.records)) throw new Error('Navigation list response is invalid.');
  if (result.body.records.length > MAX_ROWS || result.body.hasMore) {
    return { error: 'This list is too large for navigation.', status: 413 };
  }
  const seen = new Set();
  const entries = [];
  for (const row of result.body.records) {
    if (typeof row.id !== 'string' || !row.id || seen.has(row.id)) {
      throw new Error('Navigation list contains an invalid or duplicate row.');
    }
    seen.add(row.id);
    if (typeof row.customerId !== 'string' || !row.customerId) continue;
    entries.push({
      rowId: row.id,
      customerId: row.customerId,
      vehicleId: row.vehicleId || null,
      milestoneId: row.milestoneId || null,
    });
  }
  return { entries };
}

function validEntry(entry) {
  return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)
    && ['rowId', 'customerId', 'vehicleId'].every((key) =>
      typeof entry[key] === 'string' && entry[key].length > 0 && entry[key].length <= 1024)
    && (entry.milestoneId === null
      || (typeof entry.milestoneId === 'string' && entry.milestoneId.length > 0 && entry.milestoneId.length <= 1024)));
}

async function discoverListAccess(transaction, user, list, entries) {
  if (!entries.every(validEntry)) return null;
  const role = String(user.role).toUpperCase();
  if (!['master', 'due_6_month', 'due_1_year', 'free_service', 'warranty'].includes(list)
    || (list === 'master' ? !['ADMIN', 'GM', 'CCM', 'CRE'].includes(role) : !['CCM', 'CRE'].includes(role))) return null;
  if (['CCM', 'CRE'].includes(role) && !user.ccmId) return null;
  const vehicleIds = [...new Set(entries.map(({ vehicleId }) => vehicleId))];
  const ccmId = user.ccmId || 'no-access';
  const vehicles = await transaction.vehicle.findMany({
    where: { id: { in: vehicleIds } },
    select: { id: true, customerId: true, ccmId: true, physicalVehicleId: true },
  });
  const creMasters = role === 'CRE'
    ? await transaction.masterCallList.findMany({
      where: { vehicleId: { in: vehicleIds }, ccmId, ownerUserId: user.id },
      select: { id: true },
    })
    : [];
  const creAllocations = role === 'CRE' && list !== 'master'
    ? await transaction.allocation.findMany({
      where: { vehicleId: { in: vehicleIds }, ccmId, creId: user.id, status: 'assigned' },
      select: { id: true },
    })
    : [];
  const teams = role === 'GM'
    ? await transaction.user.findMany({
      where: {
        role: 'CCM', status: 'active', ccmId: { in: vehicles.map(({ ccmId: id }) => id).filter(Boolean) },
        OR: [{ gmId: user.id }, { gmId: null }],
      },
      select: { id: true },
    })
    : [];
  return {
    vehicleIds,
    physicalVehicleIds: vehicles.map(({ physicalVehicleId }) => physicalVehicleId).filter(Boolean),
    creMasterIds: creMasters.map(({ id }) => id),
    creAllocationIds: creAllocations.map(({ id }) => id),
    teamIds: teams.map(({ id }) => id),
  };
}

async function revalidateListAccess(transaction, user, list, entries, plan) {
  if (!plan) return false;
  const role = String(user.role).toUpperCase();
  const ccmId = user.ccmId || 'no-access';
  const { vehicleIds, physicalVehicleIds, creMasterIds, creAllocationIds, teamIds } = plan;
  const lockedPhysical = new Set(physicalVehicleIds);
  const currentMasters = await transaction.masterCallList.findMany({
    where: { id: { in: creMasterIds }, ccmId, ownerUserId: user.id },
    select: { vehicleId: true },
  });
  const currentVehicles = await transaction.vehicle.findMany({
    where: { id: { in: vehicleIds } },
    select: { id: true, customerId: true, ccmId: true, physicalVehicleId: true },
  });
  const currentAllocations = await transaction.allocation.findMany({
    where: { id: { in: creAllocationIds }, ccmId, creId: user.id, status: 'assigned' },
    select: { vehicleId: true },
  });
  const currentTeams = await transaction.user.findMany({
    where: {
      id: { in: teamIds },
      role: 'CCM', status: 'active', OR: [{ gmId: user.id }, { gmId: null }],
    },
    select: { ccmId: true },
  });
  const vehicleById = new Map(currentVehicles.map((row) => [row.id, row]));
  return entries.every((entry) => {
    const vehicle = vehicleById.get(entry.vehicleId);
    if (!vehicle || vehicle.customerId !== entry.customerId || !vehicle.ccmId
      || (vehicle.physicalVehicleId && !lockedPhysical.has(vehicle.physicalVehicleId))) return false;
    if (role === 'ADMIN') return true;
    if (role === 'GM') return currentTeams.some((team) => team.ccmId === vehicle.ccmId);
    if (vehicle.ccmId !== ccmId) return false;
    if (role === 'CCM') return true;
    return currentMasters.some((master) => master.vehicleId === vehicle.id)
      || currentAllocations.some((allocation) => allocation.vehicleId === vehicle.id);
  });
}

async function readProfile(user, entry) {
  const result = await capture(getCustomerById, { user, params: { id: entry.customerId } });
  const customer = result.body?.customer;
  if (result.status !== 200 || !customer || customer.id !== entry.customerId
    || (entry.vehicleId && !customer.vehicles?.some((vehicle) => vehicle.id === entry.vehicleId))) return null;
  return customer;
}

function tokenHash(token) {
  if (typeof token !== 'string' || !TOKEN.test(token)
    || Buffer.from(token, 'base64url').toString('base64url') !== token) return null;
  return createHash('sha256').update(token, 'ascii').digest('hex');
}

function response(res, outcome) {
  return outcome.error
    ? res.status(outcome.status).json({ message: outcome.error })
    : res.json(outcome);
}

export async function createCustomerNavigation(req, res) {
  const { origin, customerId } = req.body || {};
  if (!origin || typeof origin !== 'object' || typeof origin.rowId !== 'string'
    || !origin.rowId || origin.rowId.length > 1024
    || typeof customerId !== 'string' || !customerId || customerId.length > 1024
    || Buffer.byteLength(JSON.stringify(origin.filters ?? null), 'utf8') > 8192) {
    return res.status(400).json({ message: 'A list row and customer are required.' });
  }
  const user = await currentUser(req.user.id);
  if (!user) return res.status(401).json({ message: 'Account is unavailable.' });
  const result = await readList(user, origin.list, origin.filters);
  if (result.error) return response(res, result);
  const position = result.entries.findIndex((entry) => entry.rowId === origin.rowId && entry.customerId === customerId);
  if (position < 0 || !await readProfile(user, result.entries[position])) {
    return res.status(404).json({ message: 'This list record is no longer available.' });
  }
  const finalUser = await currentUser(user.id);
  if (!finalUser || !sameScope(scope(user), scope(finalUser))) {
    return res.status(403).json({ message: 'Your access changed. Reload the list.' });
  }
  const token = randomBytes(32).toString('base64url');
  const encodedEntries = JSON.stringify(result.entries);
  if (Buffer.byteLength(encodedEntries, 'utf8') > 16 * 1024 * 1024) {
    return res.status(413).json({ message: 'This list is too large for navigation.' });
  }
  const inserted = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT 1::int AS locked
      FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`customer-navigation:${user.id}`}, 0))) AS owner_lock
    `;
    await tx.$executeRaw`
      DELETE FROM "customer_navigation_sequences" WHERE "tokenHash" IN (
        SELECT "tokenHash" FROM "customer_navigation_sequences"
        WHERE "expiresAt" <= clock_timestamp() ORDER BY "expiresAt" LIMIT 100
      )
    `;
    const [capacity] = await tx.$queryRaw`
      SELECT count(*)::int AS count FROM "customer_navigation_sequences"
      WHERE "ownerId" = ${user.id} AND "expiresAt" > clock_timestamp()
    `;
    if (!capacity || !Number.isInteger(capacity.count)) throw new Error('Could not verify navigation capacity.');
    if (capacity.count >= 50) return false;
    await tx.$executeRaw`
      INSERT INTO "customer_navigation_sequences"
        ("tokenHash", "ownerId", "list", "scope", "filters", "entries", "position", "expiresAt")
      VALUES (${tokenHash(token)}, ${user.id}, ${origin.list}, ${JSON.stringify(scope(user))}::jsonb,
        ${JSON.stringify(origin.filters)}::jsonb, ${encodedEntries}::jsonb, ${position},
        clock_timestamp() + interval '15 minutes')
    `;
    return true;
  });
  if (!inserted) return res.status(429).json({ message: 'Too many active navigation contexts. Try again later.' });
  return res.json({ token, hasPrevious: position > 0, hasNext: position + 1 < result.entries.length });
}

export async function navigateCustomer(req, res) {
  const hash = tokenHash(req.body?.token);
  const direction = req.params.direction;
  if (!hash || !['next', 'previous', 'validate'].includes(direction)) {
    return res.status(400).json({ message: 'Invalid navigation request.' });
  }
  let expectedSequence;
  const attemptNavigation = async () => {
    const user = await currentUser(req.user.id);
    if (!user) return { error: 'Account is unavailable.', status: 401 };
    const rows = await prisma.$queryRaw`
      SELECT "list", "scope", "entries", "position", "version"::text AS "version"
      FROM "customer_navigation_sequences"
      WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "expiresAt" > clock_timestamp()
    `;
    if (rows.length !== 1) return { error: 'Navigation context is invalid or expired.', status: 404 };
    const sequence = rows[0];
    if (!Array.isArray(sequence.entries) || !Number.isInteger(sequence.position)
      || sequence.position < 0 || sequence.position >= sequence.entries.length
      || typeof sequence.version !== 'string' || !/^[0-9]+$/.test(sequence.version)) {
      throw new Error('Stored navigation sequence is invalid.');
    }
    if (expectedSequence && (sequence.version !== expectedSequence.version
      || sequence.position !== expectedSequence.position)) {
      return { error: 'Navigation context changed or expired. Reload the list.', status: 409 };
    }
    expectedSequence ||= { version: sequence.version, position: sequence.position };
    const invalidate = () => prisma.$executeRaw`
      DELETE FROM "customer_navigation_sequences"
      WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "version" = ${sequence.version}::bigint
    `;
    if (!sameScope(sequence.scope, scope(user))) {
      await invalidate();
      return { error: 'Your access changed. Reload the list.', status: 403 };
    }
    const position = sequence.position + (direction === 'next' ? 1 : direction === 'previous' ? -1 : 0);
    if (position < 0 || position >= sequence.entries.length) {
      return { error: 'There are no more customers in this direction.', status: 409 };
    }
    const current = sequence.entries[sequence.position];
    const target = sequence.entries[position];
    return prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw`
        SELECT "version"::text AS "version", "position"
        FROM "customer_navigation_sequences"
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "expiresAt" > clock_timestamp()
        FOR UPDATE
      `;
      if (locked.length !== 1 || locked[0].version !== sequence.version || locked[0].position !== sequence.position) {
        return { error: 'Navigation context changed or expired. Reload the list.', status: 409 };
      }
      const invalidateLocked = () => transaction.$executeRaw`
        DELETE FROM "customer_navigation_sequences"
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "version" = ${sequence.version}::bigint
      `;
      await lockNavigationRows(transaction, 'users', [user.id]);
      const finalUser = await currentUser(user.id, transaction);
      if (!finalUser || !sameScope(scope(user), scope(finalUser))) {
        await invalidateLocked();
        return { error: 'Customer or account access is no longer available.', status: 403 };
      }
      if (req.authClaims?.sub !== finalUser.id || !await lockActiveAuthSession(transaction, req.authClaims)) {
        return { error: 'Session is invalid or expired.', status: 401 };
      }
      const accessPlan = await discoverListAccess(transaction, finalUser, sequence.list, [current, target]);
      if (!accessPlan) {
        await invalidateLocked();
        return { error: 'This list changed. Reload it to continue navigation.', status: 410 };
      }
      const profilePlan = await discoverNavigationCustomerProfile(transaction, finalUser, target);
      await lockNavigationRows(transaction, 'users', [
        ...accessPlan.teamIds,
        ...(profilePlan?.dealerUserIds || []),
        ...(profilePlan?.personnelIds || []),
      ]);
      await lockNavigationRows(transaction, 'physical_vehicles', [
        ...accessPlan.physicalVehicleIds,
        ...(profilePlan?.physicalIds || []),
      ]);
      await lockNavigationRows(transaction, 'allocations', [
        ...accessPlan.creAllocationIds,
        ...(profilePlan?.bounds.allocationIds || []),
        ...(profilePlan?.witnessAllocationIds || []),
      ]);
      await lockNavigationRows(transaction, 'customers', profilePlan ? [target.customerId] : []);
      await lockNavigationRows(transaction, 'master_call_lists', [
        ...accessPlan.creMasterIds,
        ...(profilePlan?.witnessMasterIds || []),
      ]);
      await lockNavigationRows(transaction, 'vehicles', [
        ...accessPlan.vehicleIds,
        ...(profilePlan?.linkedVehicles.map(({ id }) => id) || []),
      ]);
      await lockNavigationRows(transaction, 'workshop_visits', profilePlan ? profilePlan.bounds.visitIds : []);
      if (!await revalidateListAccess(transaction, finalUser, sequence.list, [current, target], accessPlan)) {
        await invalidateLocked();
        return { error: 'This list changed. Reload it to continue navigation.', status: 410 };
      }
      const customer = await revalidateNavigationCustomerProfile(transaction, finalUser, profilePlan);
      if (!customer) {
        await invalidateLocked();
        return { error: 'Customer or account access is no longer available.', status: 403 };
      }
      const updated = await transaction.$executeRaw`
        UPDATE "customer_navigation_sequences" SET "position" = ${position}, "version" = "version" + 1
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "version" = ${sequence.version}::bigint
          AND "expiresAt" > clock_timestamp()
      `;
      if (updated !== 1) return { error: 'Navigation context changed or expired. Reload the list.', status: 409 };
      return {
        customer,
        vehicleId: target.vehicleId,
        hasPrevious: position > 0,
        hasNext: position + 1 < sequence.entries.length,
      };
    }, { isolationLevel: 'ReadCommitted', timeout: 30000, maxWait: 5000 });
  };
  let outcome;
  try {
    outcome = await retryTransactionConflict(attemptNavigation, 'customer_navigation');
  } catch (error) {
    if (!(error instanceof TransactionConflictExhausted)) throw error;
    return res.status(409).json({ message: 'Navigation encountered a concurrent change. Please retry.' });
  }
  return response(res, outcome);
}

export async function invalidateCustomerNavigation(req, res) {
  const hash = tokenHash(req.body?.token);
  if (!hash) return res.status(400).json({ message: 'Invalid navigation request.' });
  const removed = await prisma.$executeRaw`
    DELETE FROM "customer_navigation_sequences" WHERE "tokenHash" = ${hash} AND "ownerId" = ${req.user.id}
  `;
  if (removed !== 1) return res.status(404).json({ message: 'Navigation context is invalid or expired.' });
  return res.status(204).end();
}
