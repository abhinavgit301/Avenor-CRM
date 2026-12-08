import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import {
  discoverNavigationCustomerProfile,
  getNavigationDueCallList,
  getNavigationMasterList,
  hasAccessibleNavigationCustomer,
  revalidateNavigationCustomerProfile,
  withNavigationListSnapshot,
} from './recordsController.js';
import { followUpVisibility, getNavigationFollowUps } from './callWorkflowController.js';
import { loadFreeServiceList, loadWarrantyList } from './serviceListsController.js';
import { lockActiveAuthSession } from '../utils/authSessions.js';
import { lockNavigationRows } from '../utils/navigationRowLocks.js';
import { retryTransactionConflict, TransactionConflictExhausted } from '../utils/transactionConflictRetry.js';
import { lockCcmAllocationTeams } from '../utils/customerAllocation.js';
import { canAccessServiceSource } from '../utils/creServicePermissions.js';
import { createTimingTrace, traceDashboardPhase } from '../utils/dashboardTrace.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_ROWS = 100000;
const NAVIGATION_LISTS = [
  'master', 'due_6_month', 'due_1_year', 'free_service', 'warranty',
  'follow_up_free_service', 'follow_up_warranty',
];
const NAVIGATION_ROLES = ['ADMIN', 'GM', 'CCM', 'CRE', 'FREE_SERVICE_CRE'];
const SERVICE_FILTERS = [
  'milestone', 'graceStatus', 'contactStatus', 'assigneeId', 'followUpStatus',
  'saleFrom', 'saleTo', 'dueFrom', 'dueTo', 'expiryFrom', 'expiryTo',
];
const FOLLOW_UP_DATE_FILTERS = [
  'dateYear', 'dateMonth', 'dateDay', 'saleFrom', 'saleTo', 'dueFrom', 'dueTo',
  'expiryFrom', 'expiryTo', 'followUpFrom', 'followUpTo',
];

function activeFilterNames(filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return [];
  const active = (value) => typeof value === 'string' ? Boolean(value.trim()) : value !== undefined && value !== null;
  const names = ['search', 'dueCategory', 'repairType', 'creId', 'ccmId']
    .filter((key) => active(filters[key]));
  for (const [group, keys] of [
    ['serviceListFilters', [...SERVICE_FILTERS, 'pastDueOnly']],
    ['followUpDateFilters', FOLLOW_UP_DATE_FILTERS],
  ]) {
    const values = filters[group];
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    for (const key of keys) {
      if (key === 'pastDueOnly' ? values[key] === 'true' : active(values[key])) names.push(`${group}.${key}`);
    }
  }
  return names;
}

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
  if (['follow_up_free_service', 'follow_up_warranty'].includes(list)) {
    const source = list === 'follow_up_free_service' ? 'FREE_SERVICE' : 'WARRANTY';
    const serviceFilters = filters.serviceListFilters || {};
    const dateFilters = filters.followUpDateFilters || {};
    if (typeof serviceFilters !== 'object' || Array.isArray(serviceFilters)
      || typeof dateFilters !== 'object' || Array.isArray(dateFilters)) return null;
    for (const key of source === 'FREE_SERVICE'
      ? ['milestone', 'graceStatus', 'assigneeId']
      : ['contactStatus', 'assigneeId']) {
      if (!add(key, serviceFilters[key])) return null;
    }
    for (const key of FOLLOW_UP_DATE_FILTERS) if (!add(key, dateFilters[key])) return null;
    query.source = source;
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

async function readList(user, list, filters, trace) {
  const query = listQuery(list, filters);
  if (!query) return { error: 'Invalid navigation list or filters.', status: 400 };
  const isFollowUpList = ['follow_up_free_service', 'follow_up_warranty'].includes(list);
  if (list !== 'master' && !['CCM', 'CRE'].includes(String(user.role).toUpperCase())) {
    return { error: 'You do not have permission to access this list.', status: 403 };
  }
  if (isFollowUpList && !canAccessServiceSource(user, query.source)) {
    return { error: 'You do not have permission to access this list.', status: 403 };
  }
  const handler = list === 'master' ? getNavigationMasterList
    : list === 'free_service' ? (req, res) => withNavigationListSnapshot(
      (transaction) => loadFreeServiceList(req, res, { readOnly: true, navigationOnly: true, db: transaction, trace }), res,
    )
      : list === 'warranty' ? (req, res) => withNavigationListSnapshot(
        (transaction) => loadWarrantyList(req, res, transaction, { navigationOnly: true, trace }), res,
      ) : isFollowUpList ? getNavigationFollowUps : getNavigationDueCallList;
  const result = await capture(handler, { user, query, navigationTrace: trace });
  if (result.status !== 200) return { error: result.body?.message || 'List unavailable.', status: result.status };
  if (!Array.isArray(result.body?.records)) throw new Error('Navigation list response is invalid.');
  if (result.body.records.length > MAX_ROWS || result.body.hasMore) {
    return { error: 'This list is too large for navigation.', status: 413 };
  }
  const seen = new Set();
  const entries = [];
  for (const row of result.body.records) {
    const rowId = row.id;
    const customerId = isFollowUpList ? row.customer?.id : row.customerId;
    if (typeof rowId !== 'string' || !rowId || seen.has(rowId)) {
      throw new Error('Navigation list contains an invalid or duplicate row.');
    }
    seen.add(rowId);
    if (typeof customerId !== 'string' || !customerId) continue;
    if (!isFollowUpList && (typeof row.vehicleId !== 'string' || !row.vehicleId)) continue;
    entries.push({
      rowId,
      customerId,
      vehicleId: row.vehicleId || null,
      milestoneId: row.milestoneId || row.milestone?.id || null,
    });
  }
  return { entries };
}

function validEntry(entry) {
  return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)
    && ['rowId', 'customerId'].every((key) =>
      typeof entry[key] === 'string' && entry[key].length > 0 && entry[key].length <= 1024)
    && (entry.vehicleId === null
      || (typeof entry.vehicleId === 'string' && entry.vehicleId.length > 0 && entry.vehicleId.length <= 1024))
    && (entry.milestoneId === null
      || (typeof entry.milestoneId === 'string' && entry.milestoneId.length > 0 && entry.milestoneId.length <= 1024)));
}

async function discoverListAccess(transaction, user, list, entries) {
  if (!entries.every(validEntry)) return null;
  const role = String(user.role).toUpperCase();
  const isFollowUpList = ['follow_up_free_service', 'follow_up_warranty'].includes(list);
  if (!isFollowUpList && entries.some(({ vehicleId }) => !vehicleId)) return null;
  if (!['master', 'due_6_month', 'due_1_year', 'free_service', 'warranty',
    'follow_up_free_service', 'follow_up_warranty'].includes(list)
    || (list === 'master' ? !['ADMIN', 'GM', 'CCM', 'CRE'].includes(role) : !['CCM', 'CRE'].includes(role))) return null;
  if (['CCM', 'CRE'].includes(role) && !user.ccmId) return null;
  if (isFollowUpList && !canAccessServiceSource(user, list === 'follow_up_free_service' ? 'FREE_SERVICE' : 'WARRANTY')) {
    return null;
  }
  const vehicleIds = [...new Set(entries.map(({ vehicleId }) => vehicleId).filter(Boolean))];
  const ccmId = user.ccmId || 'no-access';
  const vehicles = await transaction.vehicle.findMany({
    where: { id: { in: vehicleIds } },
    select: { id: true, customerId: true, ccmId: true, physicalVehicleId: true },
  });
  const followUpRows = isFollowUpList ? await transaction.followUp.findMany({
    where: {
      id: { in: entries.map(({ rowId }) => rowId) },
      source: list === 'follow_up_free_service' ? 'FREE_SERVICE' : 'WARRANTY',
      ...followUpVisibility(user),
    },
    select: { id: true, customerId: true, vehicleId: true, ccmId: true },
  }) : [];
  const creMasters = role === 'CRE' && !isFollowUpList
    ? await transaction.masterCallList.findMany({
      where: { vehicleId: { in: vehicleIds }, ccmId, ownerUserId: user.id },
      select: { id: true },
    })
    : [];
  const creAllocations = role === 'CRE' && list !== 'master' && !isFollowUpList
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
    followUpIds: followUpRows.map(({ id }) => id),
    ccmIds: [...new Set([
      ...vehicles.map(({ ccmId }) => ccmId),
      ...followUpRows.map(({ ccmId }) => ccmId),
    ].filter(Boolean))],
    physicalVehicleIds: vehicles.map(({ physicalVehicleId }) => physicalVehicleId).filter(Boolean),
    creMasterIds: creMasters.map(({ id }) => id),
    creAllocationIds: creAllocations.map(({ id }) => id),
    teamIds: teams.map(({ id }) => id),
  };
}

async function revalidateListAccess(transaction, user, list, entries, plan) {
  if (!plan) return false;
  if (['follow_up_free_service', 'follow_up_warranty'].includes(list)) {
    if (!canAccessServiceSource(user, list === 'follow_up_free_service' ? 'FREE_SERVICE' : 'WARRANTY')) return false;
    const currentFollowUps = await transaction.followUp.findMany({
      where: {
        id: { in: plan.followUpIds },
        source: list === 'follow_up_free_service' ? 'FREE_SERVICE' : 'WARRANTY',
        ...followUpVisibility(user),
      },
      select: { id: true, customerId: true, vehicleId: true, vehicle: { select: { physicalVehicle: { select: { deactivatedAt: true } } } } },
    });
    const byId = new Map(currentFollowUps.map((followUp) => [followUp.id, followUp]));
    return entries.every((entry) => {
      const followUp = byId.get(entry.rowId);
      return followUp && !followUp.vehicle?.physicalVehicle?.deactivatedAt && followUp.customerId === entry.customerId
        && (followUp.vehicleId || null) === entry.vehicleId;
    });
  }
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
    select: { id: true, customerId: true, ccmId: true, physicalVehicleId: true, physicalVehicle: { select: { deactivatedAt: true } } },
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
    if (!vehicle || vehicle.physicalVehicle?.deactivatedAt || vehicle.customerId !== entry.customerId || !vehicle.ccmId
      || (vehicle.physicalVehicleId && !lockedPhysical.has(vehicle.physicalVehicleId))) return false;
    if (role === 'ADMIN') return true;
    if (role === 'GM') return currentTeams.some((team) => team.ccmId === vehicle.ccmId);
    if (vehicle.ccmId !== ccmId) return false;
    if (role === 'CCM') return true;
    return currentMasters.some((master) => master.vehicleId === vehicle.id)
      || currentAllocations.some((allocation) => allocation.vehicleId === vehicle.id);
  });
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
  const role = String(user.role || '').toUpperCase();
  const trace = createTimingTrace('customer_navigation_create', process.env.CUSTOMER_NAVIGATION_TIMING_LOG, {
    list: NAVIGATION_LISTS.includes(origin.list) ? origin.list : 'invalid',
    role: NAVIGATION_ROLES.includes(role) ? role : 'other',
    filterKeys: activeFilterNames(origin.filters),
  });
  const result = await traceDashboardPhase(trace, 'list_snapshot', () => readList(user, origin.list, origin.filters, trace));
  if (result.error) return response(res, result);
  let position = result.entries.findIndex((entry) => entry.rowId === origin.rowId && entry.customerId === customerId);
  if (position < 0 && origin.list === 'free_service'
    && typeof origin.vehicleId === 'string' && typeof origin.milestoneId === 'string') {
    position = result.entries.findIndex((entry) => entry.customerId === customerId
      && entry.vehicleId === origin.vehicleId && entry.milestoneId === origin.milestoneId);
  }
  if (position < 0 || !await traceDashboardPhase(trace, 'customer_preflight', () =>
    hasAccessibleNavigationCustomer(user, result.entries[position]))) {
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
  const inserted = await traceDashboardPhase(trace, 'sequence_insert', () => prisma.$transaction(async (tx) => {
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
  }));
  if (!inserted) return res.status(429).json({ message: 'Too many active navigation contexts. Try again later.' });
  return res.json({
    token,
    position,
    version: '0',
    hasPrevious: position > 0,
    hasNext: position + 1 < result.entries.length,
  });
}

export async function navigateCustomer(req, res) {
  const hash = tokenHash(req.body?.token);
  const direction = req.params.direction;
  if (!hash || !['next', 'previous', 'validate'].includes(direction)) {
    return res.status(400).json({ message: 'Invalid navigation request.' });
  }
  const body = req.body || {};
  const addressableValidation = direction === 'validate' && Object.hasOwn(body, 'position');
  const addressableStep = ['next', 'previous'].includes(direction)
    && ['fromPosition', 'fromCustomerId', 'expectedVersion'].some((key) => Object.hasOwn(body, key));
  if ((addressableValidation && (!Number.isSafeInteger(body.position) || body.position < 0
    || typeof body.customerId !== 'string' || !body.customerId || body.customerId.length > 1024))
    || (addressableStep && (!Number.isSafeInteger(body.fromPosition) || body.fromPosition < 0
      || typeof body.fromCustomerId !== 'string' || !body.fromCustomerId || body.fromCustomerId.length > 1024
      || typeof body.expectedVersion !== 'string' || !/^[0-9]+$/.test(body.expectedVersion)))) {
    return res.status(400).json({ message: 'Invalid navigation position.' });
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
    if (!sameScope(sequence.scope, scope(user))) {
      return prisma.$executeRaw`
        DELETE FROM "customer_navigation_sequences"
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "version" = ${sequence.version}::bigint
      `.then(() => ({ error: 'Your access changed. Reload the list.', status: 403 }));
    }

    let fromPosition = sequence.position;
    let position = sequence.position;
    if (addressableValidation) {
      position = body.position;
    } else if (addressableStep) {
      fromPosition = body.fromPosition;
      if (sequence.version !== body.expectedVersion || sequence.position !== fromPosition) {
        return { error: 'Navigation context changed. Reload the current customer and retry.', status: 409 };
      }
      position = fromPosition + (direction === 'next' ? 1 : -1);
    } else if (direction === 'next' || direction === 'previous') {
      position += direction === 'next' ? 1 : -1;
    } else if (typeof body.customerId === 'string'
      && sequence.entries[sequence.position]?.customerId !== body.customerId) {
      const matchingPosition = sequence.entries.findIndex(({ customerId }) => customerId === body.customerId);
      if (matchingPosition < 0) {
        return { error: 'Navigation context does not match this customer.', status: 409 };
      }
      position = matchingPosition;
    }

    if (position < 0 || position >= sequence.entries.length) {
      return { error: 'There are no more customers in this direction.', status: 409 };
    }
    if (addressableStep && sequence.entries[fromPosition]?.customerId !== body.fromCustomerId) {
      return { error: 'Navigation context does not match the current customer.', status: 409 };
    }
    if (addressableValidation && sequence.entries[position]?.customerId !== body.customerId) {
      return { error: 'Navigation context does not match this customer.', status: 409 };
    }
    if (!addressableValidation && !expectedSequence) {
      expectedSequence = { version: sequence.version, position: sequence.position };
    } else if (!addressableValidation && expectedSequence
      && (sequence.version !== expectedSequence.version || sequence.position !== expectedSequence.position)) {
      return { error: 'Navigation context changed or expired. Reload the list.', status: 409 };
    }
    const current = sequence.entries[fromPosition];
    const target = sequence.entries[position];

    return prisma.$transaction(async (transaction) => {
      const accessEntries = addressableValidation ? [target] : [current, target];
      const accessPlan = await discoverListAccess(transaction, user, sequence.list, accessEntries);
      if (!accessPlan) return { error: 'This list changed. Reload it to continue navigation.', status: 410 };
      const profilePlan = await discoverNavigationCustomerProfile(transaction, user, target);
      await lockCcmAllocationTeams(transaction, [
        user.ccmId,
        ...accessPlan.ccmIds,
        ...(profilePlan?.ccmIds || []),
      ]);
      await lockNavigationRows(transaction, 'users', [
        user.id,
        ...accessPlan.teamIds,
        ...(profilePlan?.dealerUserIds || []),
        ...(profilePlan?.personnelIds || []),
      ]);
      const finalUser = await currentUser(user.id, transaction);
      if (!finalUser || !sameScope(scope(user), scope(finalUser))) {
        return { error: 'Customer or account access is no longer available.', status: 403 };
      }
      if (req.authClaims?.sub !== finalUser.id || !await lockActiveAuthSession(transaction, req.authClaims)) {
        return { error: 'Session is invalid or expired.', status: 401 };
      }
      const locked = await transaction.$queryRaw`
        SELECT "list", "scope", "entries", "version"::text AS "version", "position"
        FROM "customer_navigation_sequences"
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id} AND "expiresAt" > clock_timestamp()
        FOR UPDATE
      `;
      if (locked.length !== 1) {
        return { error: 'Navigation context is invalid or expired.', status: 404 };
      }
      const lockedSequence = locked[0];
      if (!Array.isArray(lockedSequence.entries)
        || lockedSequence.list !== sequence.list
        || !sameScope(lockedSequence.scope, sequence.scope)) {
        throw new Error('Stored navigation sequence changed unexpectedly.');
      }
      if (addressableStep) {
        if (lockedSequence.version !== body.expectedVersion || lockedSequence.position !== fromPosition) {
          return { error: 'Navigation context changed. Reload the current customer and retry.', status: 409 };
        }
      } else if (!addressableValidation
        && (lockedSequence.version !== sequence.version || lockedSequence.position !== sequence.position)) {
        return { error: 'Navigation context changed or expired. Reload the list.', status: 409 };
      }
      const lockedCurrent = addressableValidation ? null : lockedSequence.entries[fromPosition];
      const lockedTarget = lockedSequence.entries[position];
      if (!validEntry(lockedTarget) || (lockedCurrent && !validEntry(lockedCurrent))
        || (addressableStep && lockedCurrent.customerId !== body.fromCustomerId)
        || (addressableValidation && lockedTarget.customerId !== body.customerId)) {
        return { error: 'Navigation context does not match this customer.', status: 409 };
      }
      const invalidateLocked = () => transaction.$executeRaw`
        DELETE FROM "customer_navigation_sequences"
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id}
          AND "version" = ${lockedSequence.version}::bigint
      `;
      if (!sameScope(lockedSequence.scope, scope(finalUser))) {
        await invalidateLocked();
        return { error: 'Your access changed. Reload the list.', status: 403 };
      }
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
      if (!await revalidateListAccess(transaction, finalUser, sequence.list, accessEntries, accessPlan)) {
        await invalidateLocked();
        return { error: 'This list changed. Reload it to continue navigation.', status: 410 };
      }
      const customer = await revalidateNavigationCustomerProfile(transaction, finalUser, profilePlan);
      if (!customer) {
        await invalidateLocked();
        return { error: 'Customer or account access is no longer available.', status: 403 };
      }
      const updated = await transaction.$queryRaw`
        UPDATE "customer_navigation_sequences" SET "position" = ${position}, "version" = "version" + 1
        WHERE "tokenHash" = ${hash} AND "ownerId" = ${user.id}
          AND "version" = ${lockedSequence.version}::bigint
          AND "expiresAt" > clock_timestamp()
        RETURNING "version"::text AS "version"
      `;
      if (updated.length !== 1) return { error: 'Navigation context changed or expired. Reload the list.', status: 409 };
      return {
        customer,
        vehicleId: target.vehicleId,
        position,
        version: updated[0].version,
        hasPrevious: position > 0,
        hasNext: position + 1 < lockedSequence.entries.length,
      };
    }, { isolationLevel: 'ReadCommitted', timeout: 30000, maxWait: 5000 });
  };
  let outcome;
  try {
    const trace = createTimingTrace(`customer_navigation_${direction}`, process.env.CUSTOMER_NAVIGATION_TIMING_LOG);
    outcome = await traceDashboardPhase(trace, 'navigation', () =>
      retryTransactionConflict(attemptNavigation, 'customer_navigation'));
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
