import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import { evictAllAuthUsers } from '../utils/authUserCache.js';
import { isValidUsername, normalizeUsername, validateOptionalPhone } from '../utils/userRules.js';
import {
  allocatePendingCreRedistribution,
  allocateUnassignedMasterCallListEntries,
  lockCcmAllocationTeam,
  lockCcmAllocationTeams,
  lockCreAssignmentTeams,
  lockAndValidateCreCcmTransfer,
  unassignCreAssignments,
} from '../utils/customerAllocation.js';
import { resolveCreServicePermissions } from '../utils/creServicePermissions.js';
import { validateAssignmentReason } from '../utils/creAssignmentHistory.js';
import { noteCreAccountChangeIfAffected, noteCreDeleted } from '../utils/creCallAggregates.js';
import { lockUserRowForUpdate } from '../utils/navigationRowLocks.js';
import { resolveCcmScopeIds } from '../utils/gmScope.js';
import { clearWorkshopPerformanceCache } from './workshopPerformanceController.js';


const MANAGED_ROLES = ['ADMIN', 'GM', 'CCM', 'CRE', 'FREE_SERVICE_CRE'];

function roleFromInput(role) {
  const normalized = String(role || '').trim().toUpperCase();
  return MANAGED_ROLES.includes(normalized) ? normalized : null;
}

async function activeGmExists(gmId) {
  if (!gmId) return false;
  return Boolean(await prisma.user.findFirst({ where: { id: gmId, role: 'GM', status: 'active' }, select: { id: true } }));
}

async function activeCcmExists(ccmId) {
  if (!ccmId) return false;
  return Boolean(await prisma.user.findFirst({
    where: { role: 'CCM', ccmId, status: 'active' },
    select: { id: true },
  }));
}

async function ccmIdIsAvailable(ccmId, exceptUserId) {
  if (!ccmId) return false;
  return !await prisma.user.findFirst({
    where: { role: 'CCM', ccmId, ...(exceptUserId ? { id: { not: exceptUserId } } : {}) },
    select: { id: true },
  });
}

function sanitizeUser(user) {
  return {
    id: user.id,
    username: user.username || user.email?.split('@')[0] || '',
    name: user.name,
    phone: user.phone || null,
    role: user.role,
    ccmId: user.ccmId,
    gmId: user.gmId || null,
    franchiseId: user.franchiseId || null,
    workshopId: user.workshopId || null,
    dealerCode: user.dealerCode || null,
    freeServiceEnabled: user.freeServiceEnabled === true,
    warrantyEnabled: user.warrantyEnabled === true,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export async function listUsers(_req, res) {
  const users = await prisma.user.findMany({
    where: { role: { in: MANAGED_ROLES } },
    orderBy: { createdAt: 'desc' },
  });

  return res.json({ users: users.map(sanitizeUser) });
}

async function createUserHandler(req, res) {
  const { name, username, password, role, phone, dealerCode, gmId, ccmId, franchiseId, workshopId } = req.body || {};
  for (const field of ['freeServiceEnabled', 'warrantyEnabled']) {
    if (req.body?.[field] !== undefined && typeof req.body[field] !== 'boolean') {
      return res.status(400).json({ message: `${field} must be a boolean.` });
    }
  }

  if (!name || !username || !password) {
    return res.status(400).json({ message: 'Name, username, and password are required.' });
  }

  const normalizedRole = roleFromInput(role);
  if (!normalizedRole) {
    return res.status(400).json({ message: 'Role must be Admin, GM, CCM, CRE, or Free-Service CRE.' });
  }

  const cleanName = String(name).trim();
  const normalizedUsername = normalizeUsername(username);
  const phoneResult = validateOptionalPhone(phone);
  if (phoneResult.error) return res.status(400).json({ message: phoneResult.error });
  const cleanCcmId = normalizedRole === 'CCM'
    ? String(ccmId || `ccm-${randomUUID().replaceAll('-', '').slice(0, 8)}`).trim()
    : ['CRE', 'FREE_SERVICE_CRE'].includes(normalizedRole) ? String(ccmId || '').trim() : null;

  if (!cleanName || cleanName.length > 200 || !isValidUsername(normalizedUsername) || String(password).length < 8) {
    return res.status(400).json({ message: 'Name must be valid, username must be 3-40 characters using lowercase letters, numbers, @, ., _, or -, and password must be at least 8 characters.' });
  }

  const duplicateUsername = await prisma.user.findUnique({ where: { username: normalizedUsername }, select: { id: true } });
  if (duplicateUsername) return res.status(409).json({ message: 'This username is already in use.' });

  if (normalizedRole === 'CCM' && !await ccmIdIsAvailable(cleanCcmId)) {
    return res.status(409).json({ message: 'This CCM ID is already assigned.' });
  }

  if (['CRE', 'FREE_SERVICE_CRE'].includes(normalizedRole) && !await activeCcmExists(cleanCcmId)) {
    return res.status(400).json({ message: 'CRE accounts must be assigned to an active CCM.' });
  }

  const cleanGmId = normalizedRole === 'CCM' ? String(gmId || '').trim() : null;
  if (normalizedRole === 'CCM' && !await activeGmExists(cleanGmId)) {
    return res.status(400).json({ message: 'CCM accounts must be assigned to an active GM.' });
  }

  const cleanFranchiseId = normalizedRole === 'GM' && franchiseId ? String(franchiseId).trim() : null;
  if (cleanFranchiseId) {
    const franchise = await prisma.franchise.findFirst({
      where: { id: cleanFranchiseId, status: 'active' },
      select: { id: true },
    });
    if (!franchise) return res.status(400).json({ message: 'Selected franchise is invalid or inactive.' });
  }

  const cleanWorkshopId = normalizedRole === 'CCM' && workshopId ? String(workshopId).trim() : null;
  if (cleanWorkshopId) {
    const workshop = await prisma.workshop.findFirst({
      where: { id: cleanWorkshopId, gmUserId: cleanGmId, status: 'active' },
      select: { id: true },
    });
    if (!workshop) return res.status(400).json({ message: 'Selected workshop must be active and belong to the CCM’s GM.' });
  }

  let resolvedCreWorkshopId = null;
  if (['CRE', 'FREE_SERVICE_CRE'].includes(normalizedRole) && cleanCcmId) {
    const ownerCcm = await prisma.user.findFirst({
      where: { role: 'CCM', ccmId: cleanCcmId },
      select: { workshopId: true },
    });
    resolvedCreWorkshopId = ownerCcm?.workshopId || null;
  }

  let created;
  try {
    created = await prisma.$transaction(async (transaction) => {
      if (normalizedRole === 'CRE' && cleanCcmId) {
        await lockCcmAllocationTeam(transaction, cleanCcmId);
        const activeCcm = await transaction.user.findFirst({
          where: { role: 'CCM', status: 'active', ccmId: cleanCcmId },
          select: { id: true, workshopId: true },
        });
        if (!activeCcm) return { error: 'ccm-inactive' };
        resolvedCreWorkshopId = activeCcm.workshopId || resolvedCreWorkshopId;
      }
      const user = await transaction.user.create({
        data: {
          username: normalizedUsername,
          name: cleanName,
          phone: phoneResult.value,
          dealerCode: dealerCode ? String(dealerCode).trim() : null,
          password: await bcrypt.hash(String(password), 10),
          role: normalizedRole,
          ccmId: cleanCcmId || null,
          gmId: cleanGmId,
          franchiseId: cleanFranchiseId,
          workshopId: normalizedRole === 'CCM' ? cleanWorkshopId : resolvedCreWorkshopId,
          freeServiceEnabled: normalizedRole === 'CRE' && req.body?.freeServiceEnabled === true,
          warrantyEnabled: normalizedRole === 'CRE' && req.body?.warrantyEnabled === true,
          status: 'active',
        },
      });
      if (normalizedRole === 'CRE' && cleanCcmId) {
        await allocateUnassignedMasterCallListEntries(transaction, cleanCcmId, req.user.id);
      }
      return user;
    });
  } catch (error) {
    const target = error?.meta?.target;
    const targetFields = Array.isArray(target) ? target : [target];
    if (error?.code === 'P2002'
      && targetFields.some((field) => String(field || '').toLowerCase().includes('username'))) {
      return res.status(409).json({ message: 'This username is already in use.' });
    }
    throw error;
  }
  if (created?.error === 'ccm-inactive') {
    return res.status(400).json({ message: 'CRE accounts must be assigned to an active CCM.' });
  }

  return res.status(201).json({ user: sanitizeUser(created) });
}

export async function getManagedUser(req, res) {
  const user = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!user || !MANAGED_ROLES.includes(user.role)) {
    return res.status(404).json({ message: 'User not found.' });
  }
  return res.json({ user: sanitizeUser(user) });
}

async function updateManagedUserHandler(req, res) {
  const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!existing || !MANAGED_ROLES.includes(existing.role)) {
    return res.status(404).json({ message: 'User not found.' });
  }

  const { name, username, password, role, phone, dealerCode, gmId, ccmId, franchiseId, workshopId, freeServiceEnabled, warrantyEnabled } = req.body || {};
  const nextRole = role == null ? existing.role : roleFromInput(role);
  if (!nextRole) return res.status(400).json({ message: 'Role must be Admin, GM, CCM, CRE, or Free-Service CRE.' });

  const nextName = name == null ? existing.name : String(name).trim();
  const nextUsername = normalizeUsername(username ?? existing.username ?? existing.email?.split('@')[0]);
  const phoneResult = validateOptionalPhone(phone === undefined ? existing.phone : phone);
  if (phoneResult.error) return res.status(400).json({ message: phoneResult.error });
  if (!nextName || nextName.length > 200 || !isValidUsername(nextUsername)) {
    return res.status(400).json({ message: 'Name and username are required and must be valid.' });
  }
  if (password != null && String(password).length < 8) {
    return res.status(400).json({ message: 'Password must be at least 8 characters.' });
  }
  for (const [field, value] of Object.entries({ freeServiceEnabled, warrantyEnabled })) {
    if (value !== undefined && typeof value !== 'boolean') {
      return res.status(400).json({ message: `${field} must be a boolean.` });
    }
  }

  if (nextUsername !== existing.username) {
    const duplicateUsername = await prisma.user.findUnique({ where: { username: nextUsername }, select: { id: true } });
    if (duplicateUsername && duplicateUsername.id !== existing.id) return res.status(409).json({ message: 'This username is already in use.' });
  }

  if (existing.role === 'CCM' && nextRole !== 'CCM') {
    const [assignedCre, hasCustomers, hasVehicles, hasDatasets] = await Promise.all([
      prisma.user.findFirst({ where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: existing.ccmId }, select: { id: true } }),
      prisma.customer.findFirst({ where: { ccmId: existing.ccmId }, select: { id: true } }),
      prisma.vehicle.findFirst({ where: { ccmId: existing.ccmId }, select: { id: true } }),
      prisma.monthlyCustomerDataset.findFirst({ where: { OR: [{ ccmUserId: existing.id }, { ccmId: existing.ccmId }] }, select: { id: true } }),
    ]);
    if (assignedCre || hasCustomers || hasVehicles || hasDatasets) {
      return res.status(409).json({ message: 'Reassign the CCM team data and CRE accounts before changing this role.' });
    }
  }

  if (existing.role === 'CCM' && nextRole === 'CRE' && (ccmId == null || String(ccmId).trim() === existing.ccmId)) {
    return res.status(400).json({ message: 'Choose a different active CCM before changing this CCM account to CRE.' });
  }

  if (existing.role === 'CCM' && nextRole === 'CCM' && ccmId != null && String(ccmId).trim() !== existing.ccmId) {
    return res.status(409).json({ message: 'CCM ID is permanent because it owns customer and monthly history.' });
  }

  if (existing.role === 'CRE' && nextRole !== 'CRE' && nextRole !== 'FREE_SERVICE_CRE') {
    const [assignedAllocation, assignedCustomer] = await Promise.all([
      prisma.allocation.findFirst({ where: { creId: existing.id, status: 'assigned' }, select: { id: true } }),
      prisma.masterCallList.findFirst({ where: { ownerUserId: existing.id }, select: { id: true } }),
    ]);
    if (assignedAllocation || assignedCustomer) {
      return res.status(409).json({ message: 'Reassign this CRE’s customers and active vehicle allocations before changing their role.' });
    }
  }

  let nextCcmId = null;
  let nextGmId = null;
  let nextFranchiseId = null;
  let nextWorkshopId = null;
  if (nextRole === 'GM') {
    const requestedFranchiseId = franchiseId === undefined
      ? (existing.franchiseId || null)
      : (franchiseId ? String(franchiseId).trim() : null);
    if (existing.role === 'GM' && existing.franchiseId && requestedFranchiseId !== existing.franchiseId) {
      return res.status(409).json({ message: 'GM Franchise assignment is permanent and cannot be transferred.' });
    }
    if (requestedFranchiseId && requestedFranchiseId !== existing.franchiseId) {
      const franchise = await prisma.franchise.findFirst({
        where: { id: requestedFranchiseId, status: 'active' },
        select: { id: true },
      });
      if (!franchise) return res.status(400).json({ message: 'Selected franchise is invalid or inactive.' });
    }
    nextFranchiseId = requestedFranchiseId;
  } else if (nextRole === 'CCM') {
    nextCcmId = ccmId == null ? existing.ccmId : String(ccmId).trim();
    if (!nextCcmId) nextCcmId = `ccm-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    if (!await ccmIdIsAvailable(nextCcmId, existing.id)) {
      return res.status(409).json({ message: 'This CCM ID is already assigned.' });
    }
    nextGmId = String(gmId ?? existing.gmId ?? '').trim();
    if (existing.role === 'CCM' && existing.workshopId && nextGmId !== existing.gmId) {
      return res.status(409).json({ message: 'CCM cannot be moved to another GM once assigned to a workshop.' });
    }
    if (!await activeGmExists(nextGmId)) return res.status(400).json({ message: 'CCM accounts must be assigned to an active GM.' });

    const requestedWorkshopId = workshopId === undefined
      ? (existing.workshopId || null)
      : (workshopId ? String(workshopId).trim() : null);
    if (existing.role === 'CCM' && existing.workshopId && requestedWorkshopId !== existing.workshopId) {
      return res.status(409).json({ message: 'CCM Workshop assignment is permanent and cannot be transferred.' });
    }
    if (requestedWorkshopId && requestedWorkshopId !== existing.workshopId) {
      const workshop = await prisma.workshop.findFirst({
        where: { id: requestedWorkshopId, gmUserId: nextGmId, status: 'active' },
        select: { id: true },
      });
      if (!workshop) return res.status(400).json({ message: 'Selected workshop must be active and belong to the CCM’s GM.' });
    }
    nextWorkshopId = requestedWorkshopId;
  } else if (nextRole === 'CRE' || nextRole === 'FREE_SERVICE_CRE') {
    nextCcmId = ccmId == null ? existing.ccmId : String(ccmId).trim();
    if (!await activeCcmExists(nextCcmId)) {
      return res.status(400).json({ message: 'CRE accounts must be assigned to an active CCM.' });
    }
  }

  const updated = await prisma.$transaction(async (transaction) => {
    const targetCcmIds = [
      existing.ccmId,
      ['CRE', 'FREE_SERVICE_CRE'].includes(nextRole) ? nextCcmId : null,
    ];
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)) {
      await lockCreAssignmentTeams(transaction, existing.id, targetCcmIds);
    } else {
      await lockCcmAllocationTeams(transaction, targetCcmIds);
    }
    if (!await lockUserRowForUpdate(transaction, existing.id)) return { error: 'user-changed' };
    const lockedUser = await transaction.user.findUnique({ where: { id: existing.id } });
    if (!lockedUser || lockedUser.role !== existing.role || lockedUser.ccmId !== existing.ccmId
      || lockedUser.status !== existing.status) return { error: 'user-changed' };
    if (existing.role === 'CCM' && nextRole !== 'CCM') {
      const assignedCre = await transaction.user.findFirst({
        where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: existing.ccmId },
        select: { id: true },
      });
      if (assignedCre) return { error: 'ccm-has-cre' };
    }
    if (['CRE', 'FREE_SERVICE_CRE'].includes(nextRole) && nextCcmId) {
      const activeCcm = await transaction.user.findFirst({
        where: { role: 'CCM', status: 'active', ccmId: nextCcmId },
        select: { id: true },
      });
      if (!activeCcm) return { error: 'ccm-inactive' };
    }
    let pendingCustomers = 0;
    const isCreCcmTransfer = ['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)
      && ['CRE', 'FREE_SERVICE_CRE'].includes(nextRole)
      && existing.ccmId !== nextCcmId;
    if (isCreCcmTransfer) {
      const transfer = await lockAndValidateCreCcmTransfer(transaction, {
        creId: existing.id,
        expectedOldCcmId: existing.ccmId,
        newCcmId: nextCcmId,
      });
      if (transfer.error) return { error: transfer.error };
    }
    const leavingStandardCrew = ['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)
      && existing.status === 'active'
      && existing.ccmId
      && (isCreCcmTransfer || existing.role !== nextRole);
    if (leavingStandardCrew) {
      pendingCustomers = await unassignCreAssignments(transaction, {
        ccmId: existing.ccmId,
        departingCreId: existing.id,
        actorId: req.user?.id ?? null,
        reason: isCreCcmTransfer
          ? `CRE transferred from CCM ${existing.ccmId} to CCM ${nextCcmId}`
          : `CRE role changed from ${existing.role} to ${nextRole}`,
        eventType: isCreCcmTransfer ? 'TRANSFERRED_PENDING_REDISTRIBUTION' : 'PENDING_REDISTRIBUTION',
      });
    }
    const user = await transaction.user.update({
      where: { id: existing.id },
      data: {
      username: nextUsername,
      name: nextName,
      phone: phoneResult.value,
      dealerCode: dealerCode === undefined ? existing.dealerCode : String(dealerCode || '').trim() || null,
      role: nextRole,
      ccmId: nextCcmId,
      gmId: nextGmId,
      franchiseId: nextFranchiseId,
      workshopId: nextWorkshopId,
      ...resolveCreServicePermissions({
        existingRole: existing.role,
        nextRole,
        existingFreeServiceEnabled: existing.freeServiceEnabled,
        existingWarrantyEnabled: existing.warrantyEnabled,
        freeServiceEnabled,
        warrantyEnabled,
      }),
      ...(password ? { password: await bcrypt.hash(String(password), 10) } : {}),
      },
    });
    if (existing.role === 'FREE_SERVICE_CRE' && nextRole === 'CRE' && nextCcmId) {
      await allocateUnassignedMasterCallListEntries(transaction, nextCcmId, req.user.id);
    }
    noteCreAccountChangeIfAffected(transaction, existing, user);
    if (isCreCcmTransfer) {
      await transaction.auditLog.create({
        data: {
          userId: req.user?.id ?? null,
          entityType: 'User',
          entityId: existing.id,
          action: 'CRE_CCM_TRANSFERRED',
          details: JSON.stringify({ previousCcmId: existing.ccmId, newCcmId: nextCcmId, pendingCustomers }),
        },
      });
    }
    return { user, pendingCustomers };
  });
  if (updated.error) {
    const message = {
      'cre-changed': 'CRE status or CCM assignment changed before the update. Reload and try again.',
      'ccm-inactive': 'CRE accounts must be assigned to an active CCM.',
      'ccm-has-cre': 'Reassign or delete this CCM CRE accounts before changing this role.',
      'user-changed': 'User changed before the update. Reload and try again.',
    }[updated.error];
    return res.status(updated.error === 'ccm-inactive' ? 400 : 409).json({ message });
  }
  return res.json({ user: sanitizeUser(updated.user), pendingCustomers: updated.pendingCustomers });
}

async function updateUserStatusHandler(req, res) {
  const { id } = req.params;
  const { status } = req.body || {};

  const allowedStatuses = ['active', 'inactive'];
  if (!allowedStatuses.includes(String(status || '').toLowerCase())) {
    return res.status(400).json({ message: 'Status must be active or inactive.' });
  }
  const reasonValidation = validateAssignmentReason(req.body?.reason);
  if (reasonValidation.error) return res.status(400).json({ message: reasonValidation.error });
  const reason = reasonValidation.value;
  if (req.user?.id === id && String(status).toLowerCase() === 'inactive') {
    return res.status(403).json({ message: 'You cannot deactivate your own account.' });
  }

  const existing = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, ccmId: true, status: true } });
  if (!existing || !MANAGED_ROLES.includes(existing.role)) {
    return res.status(404).json({ message: 'User not found.' });
  }
  if (existing.role === 'CCM' && String(status).toLowerCase() === 'inactive') {
    const activeCre = await prisma.user.findFirst({
      where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: existing.ccmId, status: 'active' },
      select: { id: true },
    });
    if (activeCre) return res.status(409).json({ message: 'Deactivate or reassign active CRE accounts before deactivating this CCM.' });
  }

  const nextStatus = String(status).toLowerCase();
  const updated = await prisma.$transaction(async (transaction) => {
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)) {
      await lockCreAssignmentTeams(transaction, existing.id, [existing.ccmId]);
    } else {
      await lockCcmAllocationTeams(transaction, [existing.ccmId]);
    }
    if (!await lockUserRowForUpdate(transaction, id)) return { error: 'user-changed' };
    const lockedUser = await transaction.user.findUnique({ where: { id } });
    if (!lockedUser || lockedUser.role !== existing.role || lockedUser.ccmId !== existing.ccmId
      || lockedUser.status !== existing.status) return { error: 'user-changed' };
    if (existing.role === 'CCM' && nextStatus === 'inactive') {
      const activeCre = await transaction.user.findFirst({
        where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: existing.ccmId, status: 'active' },
        select: { id: true },
      });
      if (activeCre) return { error: 'ccm-has-active-cre' };
    }
    let pendingCustomers = 0;
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)
      && existing.status === 'active'
      && nextStatus === 'inactive') {
      pendingCustomers = await unassignCreAssignments(transaction, {
        departingCreId: existing.id,
        actorId: req.user.id,
        reason,
      });
    }
    const user = await transaction.user.update({ where: { id }, data: { status: nextStatus } });
    noteCreAccountChangeIfAffected(transaction, existing, user);
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)
      && existing.status === 'active'
      && nextStatus === 'inactive') {
      await transaction.auditLog.create({
        data: {
          userId: req.user?.id ?? null,
          entityType: 'User',
          entityId: existing.id,
          action: 'ACCOUNT_DEACTIVATED',
          details: JSON.stringify({ ccmId: existing.ccmId, reason }),
        },
      });
    }
    if (existing.role === 'CRE' && existing.ccmId && nextStatus === 'active') {
      await allocateUnassignedMasterCallListEntries(transaction, existing.ccmId, req.user.id);
    }
    return { user, pendingCustomers };
  });
  if (updated.error) {
    const message = updated.error === 'ccm-has-active-cre'
      ? 'Deactivate or reassign active CRE accounts before deactivating this CCM.'
      : 'User changed before the update. Reload and try again.';
    return res.status(409).json({ message });
  }

  return res.json({ user: sanitizeUser(updated.user), pendingCustomers: updated.pendingCustomers });
}

async function assignUserToCcmHandler(req, res) {
  const { id } = req.params;
  const { ccmId } = req.body || {};

  if (!ccmId) {
    return res.status(400).json({ message: 'CCM ID is required.' });
  }

  const existing = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, ccmId: true, status: true } });
  if (!existing || existing.role !== 'CRE') {
    return res.status(404).json({ message: 'User not found.' });
  }
  if (!await activeCcmExists(String(ccmId).trim())) {
    return res.status(400).json({ message: 'CCM assignment must reference an active CCM.' });
  }
  const nextCcmId = String(ccmId).trim();
  const transferResult = await prisma.$transaction(async (transaction) => {
    await lockCreAssignmentTeams(transaction, id, [existing.ccmId, nextCcmId]);
    if (!await lockUserRowForUpdate(transaction, id)) return { error: 'cre-changed' };
    const lockedUser = await transaction.user.findUnique({ where: { id } });
    if (!lockedUser || lockedUser.role !== existing.role || lockedUser.ccmId !== existing.ccmId
      || lockedUser.status !== existing.status) return { error: 'cre-changed' };
    const transfer = await lockAndValidateCreCcmTransfer(transaction, {
      creId: id,
      expectedOldCcmId: existing.ccmId,
      newCcmId: nextCcmId,
    });
    if (transfer.error) return transfer;
    let pendingCustomers = 0;
    if (existing.ccmId && existing.ccmId !== nextCcmId) {
      pendingCustomers = await unassignCreAssignments(transaction, {
        ccmId: existing.ccmId,
        departingCreId: existing.id,
        actorId: req.user.id,
        reason: `CRE transferred from CCM ${existing.ccmId} to CCM ${nextCcmId}`,
        eventType: 'TRANSFERRED_PENDING_REDISTRIBUTION',
      });
      await transaction.auditLog.create({
        data: {
          userId: req.user.id,
          entityType: 'User',
          entityId: existing.id,
          action: 'CRE_CCM_TRANSFERRED',
          details: JSON.stringify({ previousCcmId: existing.ccmId, newCcmId: nextCcmId, pendingCustomers }),
        },
      });
    }
    const assignedUser = await transaction.user.update({
      where: { id },
      data: { ccmId: nextCcmId },
    });
    noteCreAccountChangeIfAffected(transaction, existing, assignedUser);
    return { user: assignedUser, pendingCustomers };
  });
  if (transferResult.error) {
    const messages = {
      'cre-changed': 'CRE status or CCM assignment changed before the update. Reload and try again.',
      'ccm-inactive': 'CCM assignment must reference an active CCM.',
    };
    return res.status(409).json({ message: messages[transferResult.error] });
  }

  return res.json({
    user: sanitizeUser(transferResult.user),
    pendingCustomers: transferResult.pendingCustomers,
  });
}

async function deleteManagedUserHandler(req, res) {
  if (req.user?.id === req.params.id) {
    return res.status(403).json({ message: 'You cannot delete your own account.' });
  }

  const existing = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!existing || !MANAGED_ROLES.includes(existing.role)) {
    return res.status(404).json({ message: 'User not found.' });
  }

  const result = await prisma.$transaction(async (transaction) => {
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)) {
      await lockCreAssignmentTeams(transaction, existing.id, [existing.ccmId]);
    } else if (existing.ccmId) {
      await lockCcmAllocationTeams(transaction, [existing.ccmId]);
    }
    if (!await lockUserRowForUpdate(transaction, existing.id)) return { error: 'cre-changed' };
    let redistribution = null;
    let target = await transaction.user.findUnique({ where: { id: existing.id } });
    if (!target || target.role !== existing.role || target.ccmId !== existing.ccmId
      || target.status !== existing.status) return { error: 'cre-changed' };
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)) {
      const [foreignMasterEntry, foreignAllocation] = target.ccmId
        ? await Promise.all([
          transaction.masterCallList.findFirst({
            where: { ownerUserId: target.id, ccmId: { not: target.ccmId } },
            select: { id: true },
          }),
          transaction.allocation.findFirst({
            where: { creId: target.id, ccmId: { not: target.ccmId } },
            select: { id: true },
          }),
        ])
        : [null, null];
      if (foreignMasterEntry || foreignAllocation) return { error: 'cross-ccm-assignments' };

      if (!target.ccmId) {
        const [unscopedEntry, unscopedAllocation] = await Promise.all([
          transaction.masterCallList.findFirst({ where: { ownerUserId: target.id }, select: { id: true } }),
          transaction.allocation.findFirst({ where: { creId: target.id }, select: { id: true } }),
        ]);
        if (unscopedEntry || unscopedAllocation) return { error: 'missing-ccm' };
      } else {
        redistribution = await unassignCreAssignments(transaction, {
          ccmId: target.ccmId,
          departingCreId: target.id,
          actorId: req.user.id,
          reason: 'CRE permanently deleted; customers are pending CCM allocation',
          eventType: 'PENDING_REDISTRIBUTION',
        });
      }
    }

    let archivedFranchiseId = target.franchiseId || null;
    if (!archivedFranchiseId && target.workshopId && transaction.workshop?.findUnique) {
      const w = await transaction.workshop.findUnique({ where: { id: target.workshopId }, select: { franchiseId: true } });
      archivedFranchiseId = w?.franchiseId || null;
    }
    if (!archivedFranchiseId && target.gmId && transaction.user?.findUnique) {
      const g = await transaction.user.findUnique({ where: { id: target.gmId }, select: { franchiseId: true } });
      archivedFranchiseId = g?.franchiseId || null;
    }

    await transaction.deletedUserIdentity.create({
      data: {
        id: target.id,
        name: target.name,
        username: target.username,
        role: target.role,
        ccmId: target.ccmId,
        ...(target.gmId ? { gmId: target.gmId } : {}),
        ...(target.workshopId ? { workshopId: target.workshopId } : {}),
        ...(archivedFranchiseId ? { franchiseId: archivedFranchiseId } : {}),
      },
    });
    await snapshotDeletedUserReferences(transaction, target);
    noteCreDeleted(transaction, { creId: target.id });

    if (target.role === 'GM') {
      // Preserve Workshops under their Franchise for future GM reassignment.
      if (transaction.workshop?.updateMany) {
        await transaction.workshop.updateMany({
          where: { gmUserId: target.id },
          data: { gmUserId: null },
        });
      }
      if (typeof transaction.user?.updateMany === 'function') {
        await transaction.user.updateMany({
          where: { role: 'CCM', gmId: target.id },
          data: { gmId: null },
        });
      }
      if (transaction.deletedUserIdentity?.updateMany) {
        await transaction.deletedUserIdentity.updateMany({
          where: { role: 'CCM', gmId: target.id },
          data: { gmId: null },
        });
      }
    }

    if (existing.role === 'CCM' && existing.ccmId) {
      // Preserve surviving CREs under their Workshop as independent/unassigned CREs
      // without resetting their customer allocations or historical data.
      if (typeof transaction.user?.updateMany === 'function') {
        await transaction.user.updateMany({
          where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: existing.ccmId },
          data: {
            ccmId: null,
            ...(target.workshopId ? { workshopId: target.workshopId } : {}),
          },
        });
      }
      await transaction.monthlyCustomerDataset.updateMany({
        where: { OR: [{ ccmUserId: existing.id }, { ccmId: existing.ccmId }] },
        data: { ccmId: existing.ccmId, ccmUserId: null },
      });
    }
    const redistributionResult = redistribution === null ? null : {
      affectedCustomers: redistribution,
      redistributedCustomers: 0,
      unassignedCustomers: redistribution,
      pendingCustomers: redistribution,
      remainingCreCount: await transaction.user.count({
        where: { role: 'CRE', status: 'active', ccmId: target.ccmId, id: { not: target.id } },
      }),
    };
    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        entityType: 'User',
        entityId: target.id,
        action: 'ACCOUNT_DELETED',
        details: JSON.stringify({
          username: target.username || target.email?.split('@')[0],
          name: target.name,
          role: target.role,
          ccmId: target.ccmId,
          ...(redistributionResult ? { redistribution: redistributionResult } : {}),
        }),
      },
    });
    await transaction.user.delete({ where: { id: target.id } });
    return { deleted: true, redistribution: redistributionResult };
  });

  if (result?.error) {
    const message = {
      'cre-changed': 'CRE role or CCM assignment changed before deletion. Reload and try again.',
      'ccm-has-cre': 'Reassign or delete this CCM CRE accounts before deleting the CCM.',
      'cross-ccm-assignments': 'This CRE has assignments in another CCM. Resolve those assignments before deletion.',
      'missing-ccm': 'This CRE has assignments but is not assigned to a CCM. Resolve its assignments before deletion.',
    }[result.error];
    return res.status(409).json({ message });
  }
  return res.json({ id: existing.id, deleted: true, redistribution: result.redistribution });
}

async function snapshotDeletedUserReferences(transaction, user) {
  const { id: userId, name, username } = user;
  await Promise.all([
    transaction.callLog.updateMany({
      where: { assignedToId: userId },
      data: {
        assignedToIdSnapshot: userId,
        assignedToNameSnapshot: name,
        assignedToUsernameSnapshot: username,
        assignedToId: null,
      },
    }),
    transaction.callLog.updateMany({
      where: { createdById: userId },
      data: {
        createdByIdSnapshot: userId,
        createdByNameSnapshot: name,
        createdByUsernameSnapshot: username,
        createdById: null,
      },
    }),
    transaction.appointment.updateMany({
      where: { assigneeId: userId },
      data: {
        assigneeIdSnapshot: userId,
        assigneeNameSnapshot: name,
        assigneeUsernameSnapshot: username,
        assigneeId: null,
      },
    }),
    transaction.appointment.updateMany({
      where: { createdById: userId },
      data: {
        createdByIdSnapshot: userId,
        createdByNameSnapshot: name,
        createdByUsernameSnapshot: username,
        createdById: null,
      },
    }),
    transaction.followUp.updateMany({
      where: { creId: userId },
      data: { creIdSnapshot: userId, creNameSnapshot: name, creUsernameSnapshot: username, creId: null },
    }),
    transaction.allocation.updateMany({
      where: { creId: userId },
      data: { creIdSnapshot: userId, creNameSnapshot: name, creUsernameSnapshot: username, creId: null },
    }),
    transaction.auditLog.updateMany({
      where: { userId },
      data: { userIdSnapshot: userId, userNameSnapshot: name, userUsernameSnapshot: username, userId: null },
    }),
    transaction.monthlyCustomerDataEntry.updateMany({
      where: { createdById: userId },
      data: { createdByIdSnapshot: userId, createdByNameSnapshot: name, createdByUsernameSnapshot: username, createdById: null },
    }),
    transaction.monthlyCustomerDataImport.updateMany({
      where: { importedById: userId },
      data: {
        importedByIdSnapshot: userId,
        importedByNameSnapshot: name,
        importedByUsernameSnapshot: username,
        importedById: null,
      },
    }),
    transaction.monthlyCustomerDataset.updateMany({
      where: { ccmUserId: userId },
      data: {
        ccmUserIdSnapshot: userId,
        ccmUserNameSnapshot: name,
        ccmUserUsernameSnapshot: username,
        ccmUserId: null,
      },
    }),
    transaction.cRETarget.updateMany({
      where: { creId: userId },
      data: { creNameSnapshot: name, creUsernameSnapshot: username },
    }),
  ]);
}

export async function listTeams(req, res) {
  const role = String(req.user?.role || '').toUpperCase();
  const ccmScopeIds = role === 'CCM'
    ? (req.user?.workshopId ? await resolveCcmScopeIds(req.user, prisma) : (req.user.ccmId ? [req.user.ccmId] : []))
    : [];
  const teamScope = role === 'CCM'
    ? (ccmScopeIds.length > 1
      ? { ccmId: { in: ccmScopeIds } }
      : { ccmId: ccmScopeIds[0] || req.user.ccmId || 'no-access' })
    : {};
  const gmTeamScope = role === 'GM' ? { gmId: req.user?.id || 'no-access' } : {};
  const ccmWhere = { role: 'CCM', status: 'active', ...teamScope, ...gmTeamScope };
  const ccms = await prisma.user.findMany({
    where: ccmWhere,
    select: { id: true, name: true, username: true, ccmId: true, gmId: true, workshopId: true, dealerCode: true },
    orderBy: { name: 'asc' },
  });
  const gmAllowedCcmIds = ccms.map(({ ccmId }) => ccmId).filter(Boolean);

  let franchises = [];
  let workshops = [];
  try {
    if (role === 'ADMIN' && typeof prisma?.franchise?.findMany === 'function') {
      franchises = await prisma.franchise.findMany({
        select: { id: true, name: true, status: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
    }
    if (typeof prisma?.workshop?.findMany === 'function') {
      if (role === 'ADMIN') {
        workshops = await prisma.workshop.findMany({
          select: { id: true, name: true, franchiseId: true, gmUserId: true, operationalCcmId: true, status: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
      } else if (role === 'GM' && req.user?.id) {
        workshops = await prisma.workshop.findMany({
          where: { gmUserId: req.user.id },
          select: { id: true, name: true, franchiseId: true, gmUserId: true, operationalCcmId: true, status: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
      } else if (role === 'CCM' && req.user?.workshopId) {
        workshops = await prisma.workshop.findMany({
          where: { id: req.user.workshopId },
          select: { id: true, name: true, franchiseId: true, gmUserId: true, operationalCcmId: true, status: true },
        });
      }
    }
  } catch (err) {
    if (err?.code !== 'P1000' && err?.code !== 'P1001' && !String(err?.message || '').includes('Authentication failed')) {
      throw err;
    }
  }

  const gmWorkshopIds = role === 'GM' ? workshops.map((w) => w.id) : [];
  const gmPartitionIds = role === 'GM'
    ? [...new Set([...gmAllowedCcmIds, ...workshops.map((w) => w.operationalCcmId).filter(Boolean)])]
    : [];

  const gms = await prisma.user.findMany({
    where: {
      role: 'GM',
      status: 'active',
      ...(role === 'GM' ? { id: req.user?.id || 'no-access' } : {}),
    },
    select: { id: true, name: true, username: true, franchiseId: true, dealerCode: true },
    orderBy: { name: 'asc' },
  });

  const creWhereForRole = (targetRole) => {
    if (role === 'GM') {
      if (gmWorkshopIds.length === 0) {
        return { role: targetRole, status: 'active', ccmId: { in: gmAllowedCcmIds } };
      }
      return {
        role: targetRole,
        status: 'active',
        OR: [
          ...(gmPartitionIds.length
            ? [{ ccmId: { in: gmPartitionIds }, OR: [{ workshopId: null }, { workshopId: { in: gmWorkshopIds } }] }]
            : []),
          { ccmId: null, workshopId: { in: gmWorkshopIds } },
        ],
      };
    }
    if (role === 'CCM' && req.user?.workshopId) {
      return {
        role: targetRole,
        status: 'active',
        OR: [
          ...(ccmScopeIds.length
            ? [{ ccmId: { in: ccmScopeIds }, OR: [{ workshopId: null }, { workshopId: req.user.workshopId }] }]
            : []),
          { ccmId: null, workshopId: req.user.workshopId },
        ],
      };
    }
    return {
      role: targetRole,
      status: 'active',
      ...teamScope,
    };
  };

  const cres = await prisma.user.findMany({
    where: creWhereForRole('CRE'),
    select: { id: true, name: true, username: true, ccmId: true, workshopId: true, franchiseId: true, dealerCode: true },
    orderBy: { name: 'asc' },
  });

  const freeServiceCres = await prisma.user.findMany({
    where: creWhereForRole('FREE_SERVICE_CRE'),
    select: { id: true, name: true, username: true, ccmId: true, workshopId: true, franchiseId: true, dealerCode: true },
    orderBy: { name: 'asc' },
  });

  return res.json({ franchises, workshops, gms, ccms, cres, freeServiceCres });
}

// Every user write evicts the auth cache in the same tick as the response (and on failure, which is harmless),
// so a deactivation, role change or CCM change is never served from a stale cached user by this process.
function evictAuthCacheAfter(handler) {
  return async (req, res) => {
    try {
      return await handler(req, res);
    } finally {
      evictAllAuthUsers();
      clearWorkshopPerformanceCache();
    }
  };
}

export const createUser = evictAuthCacheAfter(createUserHandler);
export const updateManagedUser = evictAuthCacheAfter(updateManagedUserHandler);
export const updateUserStatus = evictAuthCacheAfter(updateUserStatusHandler);
export const assignUserToCcm = evictAuthCacheAfter(assignUserToCcmHandler);
export const deleteManagedUser = evictAuthCacheAfter(deleteManagedUserHandler);
