import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import { clearWorkshopPerformanceCache } from './workshopPerformanceController.js';
import { evictAllAuthUsers } from '../utils/authUserCache.js';
import { isValidUsername, normalizeUsername, validateOptionalPhone } from '../utils/userRules.js';
import {
  allocateUnassignedMasterCallListEntries,
  lockCcmAllocationTeam,
  lockCcmAllocationTeams,
  lockCreAssignmentTeams,
  lockAndValidateCreCcmTransfer,
  unassignCreAssignments,
} from '../utils/customerAllocation.js';
import { resolveCreServicePermissions } from '../utils/creServicePermissions.js';
import { validateAssignmentReason } from '../utils/creAssignmentHistory.js';
import { noteCreAccountChangeIfAffected } from '../utils/creCallAggregates.js';
import { lockUserRowForUpdate } from '../utils/navigationRowLocks.js';
import {
  executeFranchiseDeletion,
  executeOrgReassignment,
  executeWorkshopDeletion,
  getOrgKpiHierarchy,
  previewFranchiseDeletion,
  previewOrgReassignment,
  previewWorkshopDeletion,
} from '../services/orgLifecycleService.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GM_MANAGED_ROLES = ['CCM', 'CRE', 'FREE_SERVICE_CRE'];

function validateOrgDetails(body = {}, entityLabel = 'Record') {
  const name = String(body.name || '').trim();
  if (!name || name.length > 200) {
    return { error: `${entityLabel} name is required and must be 200 characters or fewer.` };
  }
  const location = body.location === undefined ? undefined : (String(body.location || '').trim() || null);
  const address = body.address === undefined ? undefined : (String(body.address || '').trim() || null);
  const contactName = body.contactName === undefined ? undefined : (String(body.contactName || '').trim() || null);
  const contactEmail = body.contactEmail === undefined
    ? undefined
    : (String(body.contactEmail || '').trim().toLowerCase() || null);
  const phoneResult = validateOptionalPhone(body.contactPhone);
  if (phoneResult.error) return { error: phoneResult.error };
  if (location && location.length > 200) return { error: 'Location must be 200 characters or fewer.' };
  if (address && address.length > 500) return { error: 'Address must be 500 characters or fewer.' };
  if (contactName && contactName.length > 200) return { error: 'Contact name must be 200 characters or fewer.' };
  if (contactEmail && (contactEmail.length > 254 || !EMAIL_RE.test(contactEmail))) {
    return { error: 'Contact email address is invalid.' };
  }
  const status = body.status === undefined ? undefined : String(body.status || '').trim().toLowerCase();
  if (status !== undefined && !['active', 'inactive'].includes(status)) {
    return { error: 'Status must be active or inactive.' };
  }
  return {
    value: {
      name,
      ...(location !== undefined ? { location } : {}),
      ...(address !== undefined ? { address } : {}),
      ...(contactName !== undefined ? { contactName } : {}),
      ...(body.contactPhone !== undefined ? { contactPhone: phoneResult.value } : {}),
      ...(contactEmail !== undefined ? { contactEmail } : {}),
      ...(status !== undefined ? { status } : {}),
    },
  };
}

function sanitizeOrgUser(user) {
  return {
    id: user.id,
    username: user.username || '',
    name: user.name,
    phone: user.phone || null,
    role: user.role,
    ccmId: user.ccmId || null,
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

function evictAuthAfter(handler) {
  return async (req, res) => {
    try {
      return await handler(req, res);
    } finally {
      evictAllAuthUsers();
    }
  };
}

// --- Admin Franchise Management ----------------------------------------------------------------

export async function listFranchises(_req, res) {
  const franchises = await prisma.franchise.findMany({
    select: {
      id: true,
      name: true,
      location: true,
      address: true,
      contactName: true,
      contactPhone: true,
      contactEmail: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      _count: { select: { gms: true } },
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return res.json({ franchises });
}

export async function createFranchise(req, res) {
  const validation = validateOrgDetails(req.body, 'Franchise');
  if (validation.error) return res.status(400).json({ message: validation.error });
  const franchise = await prisma.franchise.create({
    data: {
      ...validation.value,
      status: validation.value.status || 'active',
    },
  });
  clearWorkshopPerformanceCache();
  return res.status(201).json({ franchise });
}

export async function updateFranchise(req, res) {
  const existing = await prisma.franchise.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!existing) return res.status(404).json({ message: 'Franchise not found.' });
  const merged = { name: req.body?.name, ...req.body };
  const validation = validateOrgDetails(merged, 'Franchise');
  if (validation.error) return res.status(400).json({ message: validation.error });
  const franchise = await prisma.franchise.update({
    where: { id: existing.id },
    data: validation.value,
  });
  clearWorkshopPerformanceCache();
  return res.json({ franchise });
}

// --- Admin Workshop Management -----------------------------------------------------------------

export async function listWorkshops(req, res) {
  const gmUserId = req.query?.gmUserId ? String(req.query.gmUserId).trim() : null;
  const workshops = await prisma.workshop.findMany({
    where: gmUserId ? { gmUserId } : {},
    select: {
      id: true,
      name: true,
      location: true,
      address: true,
      contactName: true,
      contactPhone: true,
      contactEmail: true,
      gmUserId: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      _count: { select: { users: { where: { role: 'CCM' } } } },
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return res.json({ workshops });
}

export async function createWorkshop(req, res) {
  const validation = validateOrgDetails(req.body, 'Workshop');
  if (validation.error) return res.status(400).json({ message: validation.error });
  const gmUserId = String(req.body?.gmUserId || '').trim();
  if (!gmUserId) return res.status(400).json({ message: 'Select an active GM for this workshop.' });
  const gm = await prisma.user.findFirst({
    where: { id: gmUserId, role: 'GM', status: 'active' },
    select: { id: true, franchiseId: true },
  });
  if (!gm) return res.status(400).json({ message: 'Workshop must belong to an active GM.' });
  const workshop = await prisma.workshop.create({
    data: {
      ...validation.value,
      franchiseId: gm.franchiseId || null,
      gmUserId: gm.id,
      status: validation.value.status || 'active',
    },
    include: { _count: { select: { users: { where: { role: 'CCM' } } } } },
  });
  clearWorkshopPerformanceCache();
  return res.status(201).json({ workshop });
}

export async function updateWorkshop(req, res) {
  const existing = await prisma.workshop.findUnique({
    where: { id: req.params.id },
    select: { id: true, gmUserId: true },
  });
  if (!existing) return res.status(404).json({ message: 'Workshop not found.' });
  if (req.body?.gmUserId && String(req.body.gmUserId).trim() !== existing.gmUserId) {
    return res.status(409).json({ message: 'Workshop GM ownership cannot be transferred.' });
  }
  const validation = validateOrgDetails(req.body, 'Workshop');
  if (validation.error) return res.status(400).json({ message: validation.error });
  const workshop = await prisma.workshop.update({
    where: { id: existing.id },
    data: validation.value,
    include: { _count: { select: { users: { where: { role: 'CCM' } } } } },
  });
  clearWorkshopPerformanceCache();
  return res.json({ workshop });
}

// --- Admin Complete Hierarchy & Reconciliation View ----------------------------------------------

export async function getAdminOrganizationHierarchy(_req, res) {
  const payload = await getOrgKpiHierarchy(prisma);
  return res.json(payload);
}

export async function previewDeleteFranchise(req, res) {
  const preview = await previewFranchiseDeletion(req.params.id, prisma);
  if (!preview) return res.status(404).json({ message: 'Franchise not found.' });
  return res.json(preview);
}

export async function deleteFranchise(req, res) {
  const result = await executeFranchiseDeletion(req.params.id, req.user.id, req.body?.reason);
  if (result?.missing) return res.status(404).json({ message: 'Franchise not found.' });
  return res.json(result);
}

export async function previewDeleteWorkshop(req, res) {
  const preview = await previewWorkshopDeletion(req.params.id, prisma);
  if (!preview) return res.status(404).json({ message: 'Workshop not found.' });
  return res.json(preview);
}

export async function deleteWorkshop(req, res) {
  const result = await executeWorkshopDeletion(req.params.id, req.user.id, req.body?.reason);
  if (result?.missing) return res.status(404).json({ message: 'Workshop not found.' });
  return res.json(result);
}

export async function previewReassignment(req, res) {
  const result = await previewOrgReassignment(req.body, prisma);
  if (result?.error) return res.status(result.status || 400).json({ message: result.error });
  return res.json(result);
}

async function executeReassignmentHandler(req, res) {
  const result = await executeOrgReassignment(req.body, req.user.id);
  if (result?.error) return res.status(result.status || 400).json({ message: result.error });
  return res.json(result);
}

// --- GM Franchise & Workshop Self-Service ------------------------------------------------------

export async function getGmFranchise(req, res) {
  const gm = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: {
      franchise: {
        select: {
          id: true,
          name: true,
          location: true,
          address: true,
          contactName: true,
          contactPhone: true,
          contactEmail: true,
          status: true,
        },
      },
    },
  });
  return res.json({ franchise: gm?.franchise || null });
}

export async function listGmWorkshops(req, res) {
  const workshops = await prisma.workshop.findMany({
    where: { gmUserId: req.user.id },
    select: {
      id: true,
      name: true,
      location: true,
      address: true,
      contactName: true,
      contactPhone: true,
      contactEmail: true,
      gmUserId: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      _count: { select: { users: { where: { role: 'CCM' } } } },
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return res.json({ workshops });
}

export async function createGmWorkshop(req, res) {
  const validation = validateOrgDetails(req.body, 'Workshop');
  if (validation.error) return res.status(400).json({ message: validation.error });
  const gm = await prisma.user.findUnique({ where: { id: req.user.id }, select: { franchiseId: true } });
  const workshop = await prisma.workshop.create({
    data: {
      ...validation.value,
      franchiseId: gm?.franchiseId || null,
      gmUserId: req.user.id,
      status: validation.value.status || 'active',
    },
    include: { _count: { select: { users: { where: { role: 'CCM' } } } } },
  });
  clearWorkshopPerformanceCache();
  return res.status(201).json({ workshop });
}

export async function updateGmWorkshop(req, res) {
  const existing = await prisma.workshop.findFirst({
    where: { id: req.params.id, gmUserId: req.user.id },
    select: { id: true },
  });
  if (!existing) return res.status(404).json({ message: 'Workshop not found.' });
  const validation = validateOrgDetails(req.body, 'Workshop');
  if (validation.error) return res.status(400).json({ message: validation.error });
  const workshop = await prisma.workshop.update({
    where: { id: existing.id },
    data: validation.value,
    include: { _count: { select: { users: { where: { role: 'CCM' } } } } },
  });
  clearWorkshopPerformanceCache();
  return res.json({ workshop });
}

// --- GM Teams Management (Strictly Scoped to req.user.id) --------------------------------------

export async function listGmTeamsHierarchy(req, res) {
  const gmId = req.user.id;
  const [gmRow, workshops, ccms] = await Promise.all([
    prisma.user.findUnique({
      where: { id: gmId },
      select: {
        franchise: {
          select: {
            id: true,
            name: true,
            location: true,
            address: true,
            contactName: true,
            contactPhone: true,
            contactEmail: true,
            status: true,
          },
        },
      },
    }),
    prisma.workshop.findMany({
      where: { gmUserId: gmId },
      select: {
        id: true,
        name: true,
        location: true,
        address: true,
        contactName: true,
        contactPhone: true,
        contactEmail: true,
        gmUserId: true,
        status: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
    prisma.user.findMany({
      where: { role: 'CCM', gmId },
      select: {
        id: true,
        username: true,
        name: true,
        phone: true,
        role: true,
        ccmId: true,
        gmId: true,
        workshopId: true,
        dealerCode: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    }),
  ]);

  const ccmIds = [...new Set(ccms.map((c) => c.ccmId).filter(Boolean))];
  const cres = ccmIds.length
    ? await prisma.user.findMany({
      where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: { in: ccmIds } },
      select: {
        id: true,
        username: true,
        name: true,
        phone: true,
        role: true,
        ccmId: true,
        dealerCode: true,
        freeServiceEnabled: true,
        warrantyEnabled: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    })
    : [];

  return res.json({
    franchise: gmRow?.franchise || null,
    workshops,
    ccms: ccms.map(sanitizeOrgUser),
    cres: cres.map(sanitizeOrgUser),
  });
}

async function createGmTeamMemberHandler(req, res) {
  const { name, username, password, role, phone, dealerCode, workshopId, ccmId } = req.body || {};
  const normalizedRole = String(role || '').trim().toUpperCase();
  if (!GM_MANAGED_ROLES.includes(normalizedRole)) {
    return res.status(403).json({ message: 'GMs may only create CCM, CRE, or Free-Service CRE accounts.' });
  }
  for (const field of ['freeServiceEnabled', 'warrantyEnabled']) {
    if (req.body?.[field] !== undefined && typeof req.body[field] !== 'boolean') {
      return res.status(400).json({ message: `${field} must be a boolean.` });
    }
  }
  if (!name || !username || !password) {
    return res.status(400).json({ message: 'Name, username, and password are required.' });
  }
  const cleanName = String(name).trim();
  const normalizedUsername = normalizeUsername(username);
  const phoneResult = validateOptionalPhone(phone);
  if (phoneResult.error) return res.status(400).json({ message: phoneResult.error });
  if (!cleanName || cleanName.length > 200 || !isValidUsername(normalizedUsername) || String(password).length < 8) {
    return res.status(400).json({
      message: 'Name must be valid, username must be 3-40 characters using lowercase letters, numbers, @, ., _, or -, and password must be at least 8 characters.',
    });
  }

  const duplicateUsername = await prisma.user.findUnique({ where: { username: normalizedUsername }, select: { id: true } });
  if (duplicateUsername) return res.status(409).json({ message: 'This username is already in use.' });

  const gmId = req.user.id;
  let cleanCcmId = null;
  let cleanWorkshopId = null;

  if (normalizedRole === 'CCM') {
    cleanWorkshopId = String(workshopId || '').trim();
    if (!cleanWorkshopId) {
      return res.status(400).json({ message: 'Select an active workshop in your scope for this CCM.' });
    }
    const workshop = await prisma.workshop.findFirst({
      where: { id: cleanWorkshopId, gmUserId: gmId, status: 'active' },
      select: { id: true },
    });
    if (!workshop) {
      return res.status(403).json({ message: 'Workshop not found in your GM scope.' });
    }
    cleanCcmId = String(ccmId || `ccm-${randomUUID().replaceAll('-', '').slice(0, 8)}`).trim();
    const taken = await prisma.user.findFirst({ where: { role: 'CCM', ccmId: cleanCcmId }, select: { id: true } });
    if (taken) return res.status(409).json({ message: 'This CCM ID is already assigned.' });
  } else {
    cleanCcmId = String(ccmId || '').trim();
    if (!cleanCcmId) return res.status(400).json({ message: 'Select an active CCM in your scope.' });
    const ownedCcm = await prisma.user.findFirst({
      where: { role: 'CCM', ccmId: cleanCcmId, gmId, status: 'active' },
      select: { id: true, workshopId: true },
    });
    if (!ownedCcm) return res.status(403).json({ message: 'Selected CCM does not belong to your GM scope.' });
    cleanWorkshopId = ownedCcm.workshopId || null;
  }

  const created = await prisma.$transaction(async (transaction) => {
    if (['CRE', 'FREE_SERVICE_CRE'].includes(normalizedRole)) {
      await lockCcmAllocationTeam(transaction, cleanCcmId);
    }
    const user = await transaction.user.create({
      data: {
        username: normalizedUsername,
        name: cleanName,
        phone: phoneResult.value,
        dealerCode: dealerCode ? String(dealerCode).trim() : null,
        password: await bcrypt.hash(String(password), 10),
        role: normalizedRole,
        ccmId: cleanCcmId,
        gmId: normalizedRole === 'CCM' ? gmId : null,
        workshopId: cleanWorkshopId,
        freeServiceEnabled: normalizedRole === 'CRE' && req.body?.freeServiceEnabled === true,
        warrantyEnabled: normalizedRole === 'CRE' && req.body?.warrantyEnabled === true,
        status: 'active',
      },
    });
    if (normalizedRole === 'CRE') {
      await allocateUnassignedMasterCallListEntries(transaction, cleanCcmId, req.user.id);
    }
    return user;
  });

  return res.status(201).json({ user: sanitizeOrgUser(created) });
}

async function findGmScopedTargetUser(gmId, userId) {
  const target = await prisma.user.findUnique({ where: { id: userId } });
  if (!target) return { missing: true };
  if (!GM_MANAGED_ROLES.includes(target.role)) {
    return { forbidden: 'GMs cannot view or manage ADMIN or GM accounts.' };
  }
  if (target.role === 'CCM') {
    if (target.gmId !== gmId) return { forbidden: 'This CCM does not belong to your GM scope.' };
    return { user: target };
  }
  if (!target.ccmId) return { forbidden: 'This CRE is not assigned to your GM scope.' };
  const ownerCcm = await prisma.user.findFirst({
    where: { role: 'CCM', ccmId: target.ccmId, gmId },
    select: { id: true },
  });
  if (!ownerCcm) return { forbidden: 'This CRE does not belong to your GM scope.' };
  return { user: target };
}

async function updateGmTeamMemberHandler(req, res) {
  const gmId = req.user.id;
  const scoped = await findGmScopedTargetUser(gmId, req.params.id);
  if (scoped.missing) return res.status(404).json({ message: 'User not found.' });
  if (scoped.forbidden) return res.status(403).json({ message: scoped.forbidden });
  const existing = scoped.user;

  const { name, username, password, role, phone, dealerCode, workshopId, ccmId, freeServiceEnabled, warrantyEnabled } = req.body || {};
  const nextRole = role == null ? existing.role : String(role).trim().toUpperCase();
  if (!GM_MANAGED_ROLES.includes(nextRole)) {
    return res.status(403).json({ message: 'GMs may only manage CCM, CRE, or Free-Service CRE accounts.' });
  }
  if (existing.role === 'CCM' && nextRole !== 'CCM') {
    return res.status(409).json({ message: 'CCM role cannot be changed once assigned operational ownership.' });
  }
  if (existing.role !== 'CCM' && nextRole === 'CCM') {
    return res.status(403).json({ message: 'Create a new CCM account under a workshop instead of promoting a CRE.' });
  }
  if (existing.role === 'CCM' && ccmId != null && String(ccmId).trim() !== existing.ccmId) {
    return res.status(409).json({ message: 'CCM ID is permanent.' });
  }
  if (existing.role === 'CCM' && workshopId !== undefined) {
    const requestedWorkshopId = workshopId === null || workshopId === '' ? null : String(workshopId).trim();
    if (existing.workshopId && requestedWorkshopId !== existing.workshopId) {
      return res.status(409).json({ message: 'CCM Workshop assignment is permanent and cannot be transferred.' });
    }
    if (!existing.workshopId && requestedWorkshopId) {
      const workshop = await prisma.workshop.findFirst({
        where: { id: requestedWorkshopId, gmUserId: gmId, status: 'active' },
        select: { id: true },
      });
      if (!workshop) return res.status(403).json({ message: 'Workshop not found in your GM scope.' });
    }
  }

  const nextName = name == null ? existing.name : String(name).trim();
  const nextUsername = normalizeUsername(username ?? existing.username ?? '');
  const phoneResult = validateOptionalPhone(phone === undefined ? existing.phone : phone);
  if (phoneResult.error) return res.status(400).json({ message: phoneResult.error });
  if (!nextName || nextName.length > 200 || !isValidUsername(nextUsername)) {
    return res.status(400).json({ message: 'Name and username are required and must be valid.' });
  }
  if (password != null && String(password).length < 8) {
    return res.status(400).json({ message: 'Password must be at least 8 characters.' });
  }
  if (nextUsername !== existing.username) {
    const dup = await prisma.user.findUnique({ where: { username: nextUsername }, select: { id: true } });
    if (dup && dup.id !== existing.id) return res.status(409).json({ message: 'This username is already in use.' });
  }

  let nextCcmId = existing.ccmId;
  if (['CRE', 'FREE_SERVICE_CRE'].includes(nextRole) && ccmId != null) {
    nextCcmId = String(ccmId).trim();
    const targetCcm = await prisma.user.findFirst({
      where: { role: 'CCM', ccmId: nextCcmId, gmId, status: 'active' },
      select: { id: true },
    });
    if (!targetCcm) {
      return res.status(403).json({ message: 'Target CCM must be active and belong to your GM scope.' });
    }
  }

  const nextWorkshopId = existing.role === 'CCM'
    ? (existing.workshopId || (workshopId ? String(workshopId).trim() : null))
    : null;

  const updated = await prisma.$transaction(async (transaction) => {
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)) {
      await lockCreAssignmentTeams(transaction, existing.id, [existing.ccmId, nextCcmId]);
    } else {
      await lockCcmAllocationTeams(transaction, [existing.ccmId]);
    }
    if (!await lockUserRowForUpdate(transaction, existing.id)) return { error: 'user-changed' };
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
    let pendingCustomers = 0;
    const leavingStandardCrew = ['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)
      && existing.status === 'active'
      && existing.ccmId
      && (isCreCcmTransfer || existing.role !== nextRole);
    if (leavingStandardCrew) {
      pendingCustomers = await unassignCreAssignments(transaction, {
        ccmId: existing.ccmId,
        departingCreId: existing.id,
        actorId: req.user.id,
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
          userId: req.user.id,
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
    return res.status(409).json({ message: 'Account state changed before update. Reload and try again.' });
  }
  return res.json({ user: sanitizeOrgUser(updated.user), pendingCustomers: updated.pendingCustomers });
}

async function updateGmTeamMemberStatusHandler(req, res) {
  const gmId = req.user.id;
  const scoped = await findGmScopedTargetUser(gmId, req.params.id);
  if (scoped.missing) return res.status(404).json({ message: 'User not found.' });
  if (scoped.forbidden) return res.status(403).json({ message: scoped.forbidden });
  const existing = scoped.user;

  const nextStatus = String(req.body?.status || '').toLowerCase();
  if (!['active', 'inactive'].includes(nextStatus)) {
    return res.status(400).json({ message: 'Status must be active or inactive.' });
  }
  const reasonValidation = validateAssignmentReason(req.body?.reason);
  if (reasonValidation.error) return res.status(400).json({ message: reasonValidation.error });
  const reason = reasonValidation.value;

  if (existing.role === 'CCM' && nextStatus === 'inactive') {
    const activeCre = await prisma.user.findFirst({
      where: { role: { in: ['CRE', 'FREE_SERVICE_CRE'] }, ccmId: existing.ccmId, status: 'active' },
      select: { id: true },
    });
    if (activeCre) {
      return res.status(409).json({ message: 'Deactivate or reassign active CRE accounts before deactivating this CCM.' });
    }
  }

  const updated = await prisma.$transaction(async (transaction) => {
    if (['CRE', 'FREE_SERVICE_CRE'].includes(existing.role)) {
      await lockCreAssignmentTeams(transaction, existing.id, [existing.ccmId]);
    } else {
      await lockCcmAllocationTeams(transaction, [existing.ccmId]);
    }
    if (!await lockUserRowForUpdate(transaction, existing.id)) return { error: 'user-changed' };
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
    const user = await transaction.user.update({ where: { id: existing.id }, data: { status: nextStatus } });
    noteCreAccountChangeIfAffected(transaction, existing, user);
    if (existing.role === 'CRE' && existing.ccmId && nextStatus === 'active') {
      await allocateUnassignedMasterCallListEntries(transaction, existing.ccmId, req.user.id);
    }
    return { user, pendingCustomers };
  });

  if (updated.error) {
    return res.status(409).json({ message: 'Account state changed before update. Reload and try again.' });
  }
  return res.json({ user: sanitizeOrgUser(updated.user), pendingCustomers: updated.pendingCustomers });
}

export const createGmTeamMember = evictAuthAfter(createGmTeamMemberHandler);
export const updateGmTeamMember = evictAuthAfter(updateGmTeamMemberHandler);
export const updateGmTeamMemberStatus = evictAuthAfter(updateGmTeamMemberStatusHandler);
export const executeReassignment = evictAuthAfter(executeReassignmentHandler);
