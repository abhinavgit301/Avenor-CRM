import { randomUUID } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import { creVehicleWhere } from '../utils/creAccess.js';
import {
  normalizeMobileDigits,
  validateBuyerCustomerFields,
  validateMobileNumber,
} from '../utils/customerRules.js';
import { lockCcmAllocationTeam } from '../utils/customerAllocation.js';
import { recordCreAssignmentEvent } from '../utils/creAssignmentHistory.js';
import { flushCreCallAggregates, noteCreCallEntityScopeChange, noteCreOwnershipChange } from '../utils/creCallAggregates.js';
import { findCanonicalMasterCallListEntry, lockMasterCallListsByVin } from '../utils/masterCallList.js';
import { invalidateSnapshotSourceWrite } from '../utils/performanceSnapshotState.js';
import { signalSnapshotRefresh } from '../utils/performanceRefreshSignal.js';
import { scopeCacheInvalidation } from '../utils/callListCache.js';
import { clearWorkshopPerformanceCache } from '../controllers/workshopPerformanceController.js';
import { lockPhysicalVehicleIdentity } from '../utils/physicalVehicle.js';
import { lockPhysicalVehicles } from '../utils/physicalVehicleMilestones.js';
import { ccmIdFilter, getCcmPartitionIds, resolveGmCcmIds, resolvePeerGmCcmIdsForCcm } from '../utils/gmScope.js';

const roleOf = (user) => String(user?.role || '').toUpperCase();

export function parseIsoDateOnly(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text ? date : false;
}

export async function findCustomersByNormalizedMobile(database, mobile, { ccmId = null, ccmIds = null, excludeCustomerId = null } = {}) {
  const digits = normalizeMobileDigits(mobile);
  if (digits.length < 7) return [];
  const lastTenDigits = digits.length >= 10 ? digits.slice(-10) : digits;
  const normalizedCcmIds = Array.isArray(ccmIds) ? ccmIds.filter(Boolean) : null;
  if (Array.isArray(ccmIds) && !normalizedCcmIds.length) return [];
  const rows = await database.$queryRaw`
    SELECT c."id", c."customerCode", c."fullName", c."mobileNumber", c."email", c."address", c."city", c."pin", c."ccmId"
    FROM "customers" c
    WHERE (
      regexp_replace(COALESCE(c."mobileNumber", ''), '\\D', '', 'g') = ${digits}
      OR (
        length(regexp_replace(COALESCE(c."mobileNumber", ''), '\\D', '', 'g')) >= 10
        AND right(regexp_replace(COALESCE(c."mobileNumber", ''), '\\D', '', 'g'), 10) = ${lastTenDigits}
      )
    )
    AND (${ccmId}::text IS NULL OR c."ccmId" = ${ccmId})
    AND (${normalizedCcmIds}::text[] IS NULL OR c."ccmId" = ANY(${normalizedCcmIds}::text[]))
    AND (${excludeCustomerId}::text IS NULL OR c."id" <> ${excludeCustomerId})
    ORDER BY c."updatedAt" DESC, c."id" ASC
    LIMIT 20
  `;
  return rows;
}

export async function lookupCustomersByMobileHandler(req, res) {
  const role = roleOf(req.user);
  if (!['CRE', 'CCM', 'GM'].includes(role)) {
    return res.status(403).json({ message: 'You do not have permission to search buyer customers.' });
  }
  const mobile = String(req.query?.mobile || '').trim();
  const digits = normalizeMobileDigits(mobile);
  if (!mobile || digits.length < 7 || digits.length > 15) {
    return res.status(400).json({ message: 'Enter a valid mobile number (7 to 15 digits).' });
  }
  const ccmId = ['CRE', 'CCM'].includes(role) ? (req.user?.ccmId || 'no-access') : null;
  const ccmIds = role === 'GM' ? await resolveGmCcmIds(req.user, prisma) : null;
  if (role === 'GM' && !ccmIds.length) {
    return res.json({ customers: [] });
  }
  const excludeCustomerId = req.query?.excludeCustomerId ? String(req.query.excludeCustomerId).trim() : null;
  const matches = await findCustomersByNormalizedMobile(prisma, mobile, { ccmId, ccmIds, excludeCustomerId });
  return res.json({
    customers: matches.map((customer) => ({
      id: customer.id,
      customerCode: customer.customerCode,
      fullName: customer.fullName === '-' ? '' : customer.fullName,
      mobileNumber: customer.mobileNumber,
      email: customer.email || '',
      address: customer.address || '',
      city: customer.city || '',
      pin: customer.pin || '',
      ccmId: customer.ccmId || null,
    })),
  });
}

async function resolveOrCreateBuyerCustomer(transaction, {
  ccmId,
  previousCustomerId,
  newCustomerId = null,
  buyerInput = {},
}) {
  if (newCustomerId) {
    const existing = await transaction.customer.findUnique({ where: { id: newCustomerId } });
    if (!existing || (existing.ccmId && existing.ccmId !== ccmId)) {
      return { conflict: 'Selected buyer customer could not be found in this CCM team.', statusCode: 404 };
    }
    if (existing.id === previousCustomerId) {
      return { conflict: 'The selected buyer is already the current owner of this vehicle.', statusCode: 409 };
    }
    const mobileCheck = validateMobileNumber(buyerInput?.mobileNumber ?? existing.mobileNumber, { required: false });
    if (mobileCheck.error) return { error: mobileCheck.error };

    // Only enrich missing fields when an existing customer is selected; never erase saved details.
    const updates = {};
    if (['', '-', '—'].includes(String(existing.fullName || '').trim()) && buyerInput.fullName) {
      updates.fullName = buyerInput.fullName;
    }
    if (['', '-', '—'].includes(String(existing.mobileNumber || '').trim()) && mobileCheck.value) {
      updates.mobileNumber = mobileCheck.value;
    }
    if (!existing.email && buyerInput.email) updates.email = buyerInput.email;
    if (!existing.address && buyerInput.address) updates.address = buyerInput.address;
    if (!existing.city && buyerInput.city) updates.city = buyerInput.city;
    if (!existing.pin && buyerInput.pin) updates.pin = buyerInput.pin;

    const customer = Object.keys(updates).length
      ? await transaction.customer.update({ where: { id: existing.id }, data: updates })
      : existing;
    return { customer, created: false };
  }

  const validation = validateBuyerCustomerFields(buyerInput, { mobileRequired: true });
  if (validation.error) return { error: validation.error };
  const buyer = validation.value;

  const existingMatches = await findCustomersByNormalizedMobile(transaction, buyer.mobileNumber, { ccmId });
  if (existingMatches.some((match) => match.id === previousCustomerId) && existingMatches.length === 1) {
    return { conflict: 'This mobile number belongs to the current owner. Enter the buyer details or select a different customer.', statusCode: 409 };
  }
  const nonOwnerMatches = existingMatches.filter((match) => match.id !== previousCustomerId);
  if (nonOwnerMatches.length === 1) {
    const matched = nonOwnerMatches[0];
    const updates = {};
    if (['', '-', '—'].includes(String(matched.fullName || '').trim()) && buyer.fullName) {
      updates.fullName = buyer.fullName;
    }
    if (!matched.email && buyer.email) updates.email = buyer.email;
    if (!matched.address && buyer.address) updates.address = buyer.address;
    if (!matched.city && buyer.city) updates.city = buyer.city;
    if (!matched.pin && buyer.pin) updates.pin = buyer.pin;
    const customer = Object.keys(updates).length
      ? await transaction.customer.update({ where: { id: matched.id }, data: updates })
      : matched;
    return { customer, created: false };
  }
  if (nonOwnerMatches.length > 1) {
    return {
      conflict: 'Multiple existing customers match this mobile number. Select the intended customer from the search list.',
      statusCode: 409,
    };
  }

  const createdCustomer = await transaction.customer.create({
    data: {
      customerCode: `CUS-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`,
      fullName: buyer.fullName || '-',
      mobileNumber: buyer.mobileNumber,
      email: buyer.email,
      address: buyer.address,
      city: buyer.city,
      pin: buyer.pin,
      ccmId,
    },
  });
  return { customer: createdCustomer, created: true };
}

/**
 * Removes active CRE allocations, clears Master Call List ownership, and closes open
 * follow-ups on deactivated/ownership-pending vehicles without deleting historical logs.
 */
export async function clearActiveAssignmentsForVehicles(transaction, {
  vehicles = [],
  actorUserId = null,
  reason = 'Vehicle deactivated',
} = {}) {
  const vehicleList = vehicles.filter((vehicle) => vehicle?.id && vehicle?.ccmId);
  if (!vehicleList.length) return;
  const vehicleIds = vehicleList.map((vehicle) => vehicle.id);

  const [activeAllocations, masterEntries] = await Promise.all([
    transaction.allocation.findMany({
      where: { vehicleId: { in: vehicleIds }, status: 'assigned' },
      select: { id: true, vehicleId: true, ccmId: true, creId: true },
    }),
    transaction.masterCallList.findMany({
      where: {
        OR: [
          { vehicleId: { in: vehicleIds }, ownerUserId: { not: null } },
          ...vehicleList.map((vehicle) => ({ vin: vehicle.vin, ccmId: vehicle.ccmId, ownerUserId: { not: null } })),
        ],
      },
      select: { id: true, vehicleId: true, ccmId: true, ownerUserId: true },
    }),
  ]);

  for (const allocation of activeAllocations) {
    await transaction.allocation.update({
      where: { id: allocation.id },
      data: { status: 'cancelled', creId: null, assignmentNeedsReview: false },
    });
    if (allocation.creId) {
      noteCreOwnershipChange(transaction, { ccmId: allocation.ccmId, creIds: [allocation.creId] });
      await recordCreAssignmentEvent(transaction, {
        vehicleId: allocation.vehicleId,
        allocationId: allocation.id,
        ccmId: allocation.ccmId,
        previousCreId: allocation.creId,
        newCreId: null,
        actorUserId,
        reason,
        eventType: 'DEACTIVATED',
      });
    }
  }

  for (const entry of masterEntries) {
    await transaction.masterCallList.update({
      where: { id: entry.id },
      data: { ownerUserId: null, assignmentNeedsReview: false },
    });
    if (entry.ownerUserId) {
      noteCreOwnershipChange(transaction, { ccmId: entry.ccmId, creIds: [entry.ownerUserId] });
      await recordCreAssignmentEvent(transaction, {
        vehicleId: entry.vehicleId || vehicleList.find((vehicle) => vehicle.ccmId === entry.ccmId)?.id || null,
        masterCallListId: entry.id,
        ccmId: entry.ccmId,
        previousCreId: entry.ownerUserId,
        newCreId: null,
        actorUserId,
        reason,
        eventType: 'DEACTIVATED',
      });
    }
  }

  await transaction.followUp.updateMany({
    where: { vehicleId: { in: vehicleIds }, status: 'pending' },
    data: { status: 'cancelled' },
  });
}

async function syncMasterCallListBuyerDetails(transaction, { vin, ccmId, vehicleId, customer, ownerUserId = undefined }) {
  await lockMasterCallListsByVin(transaction, ccmId, vin);
  const existing = await findCanonicalMasterCallListEntry(transaction, vin, ccmId, { lock: false });
  if (existing) {
    const updateData = {
      customerName: customer.fullName || existing.customerName || '-',
      mobileNumber: customer.mobileNumber || existing.mobileNumber || '-',
      vehicleId,
      assignmentNeedsReview: false,
      ...(ownerUserId !== undefined ? { ownerUserId } : {}),
    };
    return transaction.masterCallList.update({ where: { id: existing.id }, data: updateData });
  }
  return transaction.masterCallList.create({
    data: {
      customerName: customer.fullName || '-',
      mobileNumber: customer.mobileNumber || '-',
      vin,
      vehicleId,
      ccmId,
      ownerUserId: ownerUserId ?? null,
    },
  });
}

export async function directOwnershipTransferHandler(req, res) {
  const role = roleOf(req.user);
  if (!['CRE', 'CCM'].includes(role) || !req.user?.ccmId) {
    return res.status(403).json({ message: 'Only the assigned CRE or responsible CCM can transfer ownership.' });
  }

  const body = req.body || {};
  const vehicleId = typeof body.vehicleId === 'string' ? body.vehicleId.trim() : '';
  const customerId = body.customerId === undefined || body.customerId === null ? null
    : typeof body.customerId === 'string' ? body.customerId.trim() : '';
  const newCustomerId = typeof body.newCustomerId === 'string' && body.newCustomerId.trim()
    ? body.newCustomerId.trim()
    : null;
  const remarks = typeof body.remarks === 'string' ? body.remarks.trim() : '';
  const effectiveDate = parseIsoDateOnly(body.effectiveDate ?? body.reportedSaleDate);
  const idempotencyHeader = req.get?.('Idempotency-Key') || body.idempotencyKey;
  const idempotencyKey = typeof idempotencyHeader === 'string' && idempotencyHeader.trim()
    ? idempotencyHeader.trim().slice(0, 200)
    : null;

  if (!vehicleId || vehicleId.length > 200) {
    return res.status(400).json({ message: 'Select a valid vehicle.' });
  }
  if (customerId !== null && (!customerId || customerId.length > 200)) {
    return res.status(400).json({ message: 'Select a valid current customer.' });
  }
  if (remarks.length > 2000) {
    return res.status(400).json({ message: 'Remarks must be 2000 characters or fewer.' });
  }
  if (effectiveDate === false) {
    return res.status(400).json({ message: 'Sale/transfer date must be a valid YYYY-MM-DD date.' });
  }

  const buyerValidation = newCustomerId
    ? validateBuyerCustomerFields(body.newOwner || body, { mobileRequired: false })
    : validateBuyerCustomerFields(body.newOwner || body, { mobileRequired: true });
  if (buyerValidation.error) {
    return res.status(400).json({ message: buyerValidation.error });
  }

  if (idempotencyKey) {
    const prior = await prisma.vehicleOwnershipHistory.findUnique({ where: { idempotencyKey } });
    if (prior) {
      return res.status(200).json({ transfer: prior, idempotent: true });
    }
  }

  const scopeWhere = role === 'CRE'
    ? { id: vehicleId, ccmId: req.user.ccmId, ...creVehicleWhere(req.user) }
    : { id: vehicleId, ccmId: req.user.ccmId };
  const identity = await prisma.vehicle.findFirst({
    where: scopeWhere,
    select: { vin: true, physicalVehicleId: true, ccmId: true },
  });
  if (!identity) {
    return res.status(404).json({ message: 'Vehicle not found.' });
  }

  const result = await prisma.$transaction(async (transaction) => {
    if (idempotencyKey) {
      const prior = await transaction.vehicleOwnershipHistory.findUnique({ where: { idempotencyKey } });
      if (prior) return { transfer: prior, idempotent: true };
    }

    await lockCcmAllocationTeam(transaction, identity.ccmId);
    await lockPhysicalVehicleIdentity(transaction, identity.vin);
    await lockPhysicalVehicles(transaction, [identity.physicalVehicleId]);
    await transaction.$queryRaw`SELECT "id" FROM "vehicles" WHERE "id" = ${vehicleId} FOR UPDATE`;

    const vehicle = await transaction.vehicle.findFirst({
      where: {
        ...scopeWhere,
        physicalVehicleId: identity.physicalVehicleId,
      },
      include: { physicalVehicle: true, customer: true },
    });
    if (!vehicle) return { missing: true };
    if (customerId && vehicle.customerId !== customerId) {
      return { conflict: 'The vehicle no longer belongs to this customer. Reload the profile and try again.' };
    }
    if (vehicle.status !== 'ACTIVE' || vehicle.deactivatedAt) {
      return { conflict: 'Inactive or scrapped vehicles cannot be directly transferred.' };
    }
    if (vehicle.transferStatus === 'PENDING') {
      return { conflict: 'This vehicle has an ownership-pending deactivation. Complete the transfer from the waiting list.' };
    }

    const gmCcmIds = await resolvePeerGmCcmIdsForCcm(transaction, vehicle.ccmId);
    const pendingTicket = await transaction.vehicleDeactivationTicket.findFirst({
      where: { physicalVehicleId: vehicle.physicalVehicleId, submittedCcmId: { in: gmCcmIds }, status: 'PENDING' },
      select: { id: true },
    });
    if (pendingTicket) {
      return { conflict: 'A pending deactivation request already exists for this vehicle.' };
    }

    const buyerResolution = await resolveOrCreateBuyerCustomer(transaction, {
      ccmId: vehicle.ccmId,
      previousCustomerId: vehicle.customerId,
      newCustomerId,
      buyerInput: buyerValidation.value,
    });
    if (buyerResolution.error) return { badRequest: buyerResolution.error };
    if (buyerResolution.conflict) {
      return buyerResolution.statusCode === 404
        ? { missingMessage: buyerResolution.conflict }
        : { conflict: buyerResolution.conflict };
    }

    const previousCustomerId = vehicle.customerId;
    const newCustomer = buyerResolution.customer;
    const transferDate = effectiveDate || new Date();

    // Update Vehicle customer association while preserving physicalVehicleId, VIN, ccmId, ACTIVE status, and saleDate.
    const updatedVehicle = await transaction.vehicle.update({
      where: { id: vehicle.id },
      data: {
        customerId: newCustomer.id,
        status: 'ACTIVE',
        transferStatus: 'CONFIRMED',
        serviceContactStatus: null,
        serviceStatusCohort: null,
        profileServiceContactStatus: null,
        profileServiceStatusCohort: null,
      },
    });

    // Preserve CCM and CRE allocations; update MasterCallList buyer fields only without changing ownerUserId.
    await syncMasterCallListBuyerDetails(transaction, {
      vin: vehicle.vin,
      ccmId: vehicle.ccmId,
      vehicleId: vehicle.id,
      customer: newCustomer,
    });

    // Previous owner's pending follow-ups remain historical on previousCustomerId and leave active queues.
    await transaction.followUp.updateMany({
      where: { vehicleId: vehicle.id, customerId: previousCustomerId, status: 'pending' },
      data: { status: 'cancelled' },
    });

    const ownershipHistory = await transaction.vehicleOwnershipHistory.create({
      data: {
        vehicleId: vehicle.id,
        physicalVehicleId: vehicle.physicalVehicleId,
        previousOwnerId: previousCustomerId,
        newOwnerId: newCustomer.id,
        changedById: req.user.id,
        reason: remarks || 'Vehicle sold (known new owner)',
        transferType: 'KNOWN_DIRECT',
        effectiveDate: transferDate,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    });

    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        userIdSnapshot: req.user.id,
        userNameSnapshot: req.user.name || null,
        userUsernameSnapshot: req.user.username || null,
        entityType: 'Vehicle',
        entityId: vehicle.id,
        action: 'VEHICLE_OWNERSHIP_TRANSFERRED',
        details: JSON.stringify({
          vehicleId: vehicle.id,
          physicalVehicleId: vehicle.physicalVehicleId,
          vin: vehicle.vin,
          ccmId: vehicle.ccmId,
          previousOwnerId: previousCustomerId,
          newOwnerId: newCustomer.id,
          effectiveDate: transferDate.toISOString(),
          allocationsPreserved: true,
        }),
      },
    });

    await noteCreCallEntityScopeChange(transaction, {
      customerIds: [previousCustomerId, newCustomer.id],
      vehicleIds: [vehicle.id],
    });
    await flushCreCallAggregates(transaction);
    await invalidateSnapshotSourceWrite(transaction, { ccmIds: [vehicle.ccmId] });

    return {
      transfer: ownershipHistory,
      vehicle: updatedVehicle,
      customer: newCustomer,
      createdCustomer: buyerResolution.created,
      ccmId: vehicle.ccmId,
    };
  });

  if (result.missing || result.missingMessage) {
    return res.status(404).json({ message: result.missingMessage || 'Vehicle not found.' });
  }
  if (result.badRequest) return res.status(400).json({ message: result.badRequest });
  if (result.conflict) return res.status(409).json({ message: result.conflict });

  if (!result.idempotent) {
    signalSnapshotRefresh();
    scopeCacheInvalidation(res, { ccmIds: [result.ccmId] });
    clearWorkshopPerformanceCache();
  }
  return res.status(result.idempotent ? 200 : 201).json(result);
}

export async function completePendingOwnershipTransferHandler(req, res) {
  const role = roleOf(req.user);
  if (!['CRE', 'CCM'].includes(role) || !req.user?.ccmId) {
    return res.status(403).json({ message: 'Only the responsible CCM or submitting CRE can complete a pending ownership transfer.' });
  }

  const ticketId = String(req.params?.id || '').trim();
  const body = req.body || {};
  const newCustomerId = typeof body.newCustomerId === 'string' && body.newCustomerId.trim()
    ? body.newCustomerId.trim()
    : null;
  const requestedCreId = typeof body.creId === 'string' && body.creId.trim() ? body.creId.trim() : null;
  const remarks = typeof body.remarks === 'string' ? body.remarks.trim() : '';
  const effectiveDate = parseIsoDateOnly(body.effectiveDate ?? body.reportedSaleDate);
  const idempotencyHeader = req.get?.('Idempotency-Key') || body.idempotencyKey;
  const idempotencyKey = typeof idempotencyHeader === 'string' && idempotencyHeader.trim()
    ? idempotencyHeader.trim().slice(0, 200)
    : null;

  if (!ticketId) return res.status(400).json({ message: 'A waiting-list ticket ID is required.' });
  if (requestedCreId && role !== 'CCM') {
    return res.status(403).json({ message: 'Only a CCM can reassign CRE ownership while completing a transfer.' });
  }
  if (remarks.length > 2000) {
    return res.status(400).json({ message: 'Remarks must be 2000 characters or fewer.' });
  }
  if (effectiveDate === false) {
    return res.status(400).json({ message: 'Transfer date must be a valid YYYY-MM-DD date.' });
  }

  const buyerValidation = newCustomerId
    ? validateBuyerCustomerFields(body.newOwner || body, { mobileRequired: false })
    : validateBuyerCustomerFields(body.newOwner || body, { mobileRequired: true });
  if (buyerValidation.error) {
    return res.status(400).json({ message: buyerValidation.error });
  }

  if (idempotencyKey) {
    const prior = await prisma.vehicleOwnershipHistory.findUnique({ where: { idempotencyKey } });
    if (prior) return res.status(200).json({ transfer: prior, idempotent: true });
  }

  const ticketScopeWhere = role === 'CRE'
    ? { id: ticketId, createdById: req.user.id, submittedCcmId: req.user.ccmId }
    : { id: ticketId, vehicle: { is: { ccmId: req.user.ccmId } } };
  const identity = await prisma.vehicleDeactivationTicket.findFirst({
    where: ticketScopeWhere,
    select: { id: true, vehicleId: true, physicalVehicleId: true, vinSnapshot: true, submittedCcmId: true },
  });
  if (!identity) return res.status(404).json({ message: 'Waiting-list ticket not found.' });

  const result = await prisma.$transaction(async (transaction) => {
    if (idempotencyKey) {
      const prior = await transaction.vehicleOwnershipHistory.findUnique({ where: { idempotencyKey } });
      if (prior) return { transfer: prior, idempotent: true };
    }

    const targetCcmId = req.user.ccmId;
    await lockCcmAllocationTeam(transaction, targetCcmId);
    await lockPhysicalVehicleIdentity(transaction, identity.vinSnapshot);
    await lockPhysicalVehicles(transaction, [identity.physicalVehicleId]);
    await transaction.$queryRaw`SELECT "id" FROM "vehicles" WHERE "id" = ${identity.vehicleId} FOR UPDATE`;
    await transaction.$queryRaw`SELECT "id" FROM "vehicle_deactivation_tickets" WHERE "id" = ${identity.id} FOR UPDATE`;

    const ticket = await transaction.vehicleDeactivationTicket.findFirst({
      where: { ...ticketScopeWhere, physicalVehicleId: identity.physicalVehicleId },
      include: { physicalVehicle: true, vehicle: true },
    });
    if (!ticket) return { missing: true };
    if (ticket.status !== 'ACCEPTED' || ticket.reason !== 'CAR_SOLD' || ticket.reversedAt) {
      return { conflict: 'Only accepted, un-reversed Car Sold tickets can complete ownership transfer.' };
    }
    if (ticket.transferStatus === 'CONFIRMED') {
      const existingHistory = await transaction.vehicleOwnershipHistory.findFirst({
        where: { deactivationTicketId: ticket.id },
        orderBy: { changedAt: 'desc' },
      });
      return { transfer: existingHistory, ticket, idempotent: true };
    }
    if (ticket.transferStatus !== 'PENDING' || ticket.vehicle?.deactivatedAt) {
      return { conflict: 'This vehicle is not currently awaiting pending ownership confirmation.' };
    }

    const responsibleCcm = await transaction.user.findFirst({
      where: { role: 'CCM', status: 'active', ccmId: targetCcmId },
      select: { ccmId: true },
    });
    if (!responsibleCcm) return { conflict: 'No active CCM is assigned to complete this transfer.' };

    let nextCreId = requestedCreId;
    if (nextCreId) {
      const cre = await transaction.user.findFirst({
        where: { id: nextCreId, role: 'CRE', status: 'active', ccmId: targetCcmId },
        select: { id: true },
      });
      if (!cre) return { badRequest: 'Selected CRE must be active and assigned to this CCM team.' };
    } else {
      // Preserve any existing active allocation if present; never wipe it during confirmation.
      const existingActiveAllocation = await transaction.allocation.findFirst({
        where: { vehicleId: ticket.vehicleId, ccmId: targetCcmId, status: 'assigned', creId: { not: null } },
        select: { creId: true },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      });
      nextCreId = existingActiveAllocation?.creId || null;
    }

    const buyerResolution = await resolveOrCreateBuyerCustomer(transaction, {
      ccmId: targetCcmId,
      previousCustomerId: ticket.customerId,
      newCustomerId,
      buyerInput: buyerValidation.value,
    });
    if (buyerResolution.error) return { badRequest: buyerResolution.error };
    if (buyerResolution.conflict) {
      return buyerResolution.statusCode === 404
        ? { missingMessage: buyerResolution.conflict }
        : { conflict: buyerResolution.conflict };
    }

    const now = new Date();
    const newCustomer = buyerResolution.customer;
    const transferDate = effectiveDate || ticket.effectiveDate || ticket.reportedSaleDate || now;

    const updatedVehicle = await transaction.vehicle.update({
      where: { id: ticket.vehicleId },
      data: {
        customerId: newCustomer.id,
        ccmId: targetCcmId,
        status: 'ACTIVE',
        deactivatedAt: null,
        deactivatedReason: null,
        transferStatus: 'CONFIRMED',
        serviceContactStatus: null,
        serviceStatusCohort: null,
        profileServiceContactStatus: null,
        profileServiceStatusCohort: null,
      },
    });

    // Associate any workshop visits flagged ownership-pending during the interim to the confirmed owner.
    const gmCcmIds = await resolvePeerGmCcmIdsForCcm(transaction, targetCcmId);
    await transaction.workshopVisit.updateMany({
      where: { physicalVehicleId: ticket.physicalVehicleId, ccmId: { in: gmCcmIds }, ownershipPending: true },
      data: { customerId: newCustomer.id, ownershipPending: false },
    });

    if (requestedCreId) {
      const existingActiveAllocations = await transaction.allocation.findMany({
        where: { vehicleId: ticket.vehicleId, ccmId: targetCcmId, status: 'assigned' },
        select: { id: true, creId: true },
      });
      if (existingActiveAllocations.length) {
        for (const allocation of existingActiveAllocations) {
          if (allocation.creId === requestedCreId) continue;
          await transaction.allocation.update({
            where: { id: allocation.id },
            data: { creId: requestedCreId, assignmentNeedsReview: false },
          });
          await recordCreAssignmentEvent(transaction, {
            vehicleId: ticket.vehicleId,
            allocationId: allocation.id,
            ccmId: targetCcmId,
            previousCreId: allocation.creId,
            newCreId: requestedCreId,
            actorUserId: req.user.id,
            reason: remarks || 'Assigned during pending ownership completion',
          });
        }
      } else {
        const createdAllocation = await transaction.allocation.create({
          data: {
            vehicleId: ticket.vehicleId,
            creId: requestedCreId,
            ccmId: targetCcmId,
            serviceType: 'Periodic Service',
            category: 'Ownership Transfer',
            status: 'assigned',
          },
        });
        await recordCreAssignmentEvent(transaction, {
          vehicleId: ticket.vehicleId,
          allocationId: createdAllocation.id,
          ccmId: targetCcmId,
          newCreId: requestedCreId,
          actorUserId: req.user.id,
          reason: remarks || 'Assigned during pending ownership completion',
        });
      }
    }

    const syncedCallList = await syncMasterCallListBuyerDetails(transaction, {
      vin: ticket.vehicle.vin,
      ccmId: targetCcmId,
      vehicleId: ticket.vehicleId,
      customer: newCustomer,
      ...(nextCreId ? { ownerUserId: nextCreId } : {}),
    });
    if (requestedCreId) {
      noteCreOwnershipChange(transaction, { ccmId: targetCcmId, creIds: [requestedCreId] });
      await recordCreAssignmentEvent(transaction, {
        vehicleId: ticket.vehicleId,
        masterCallListId: syncedCallList.id,
        ccmId: targetCcmId,
        newCreId: requestedCreId,
        actorUserId: req.user.id,
        reason: remarks || 'Assigned during pending ownership completion',
      });
    }

    const updatedTicket = await transaction.vehicleDeactivationTicket.update({
      where: { id: ticket.id },
      data: {
        transferStatus: 'CONFIRMED',
        newCustomerId: newCustomer.id,
        effectiveDate: transferDate,
        confirmedAt: now,
        confirmedById: req.user.id,
        confirmedByNameSnapshot: req.user.name || null,
        confirmedByUsernameSnapshot: req.user.username || null,
      },
    });

    const ownershipHistory = await transaction.vehicleOwnershipHistory.create({
      data: {
        vehicleId: ticket.vehicleId,
        physicalVehicleId: ticket.physicalVehicleId,
        previousOwnerId: ticket.customerId,
        newOwnerId: newCustomer.id,
        changedById: req.user.id,
        reason: remarks || `Completed pending ownership transfer (${ticket.ticketCode})`,
        transferType: 'PENDING_CONFIRMED',
        effectiveDate: transferDate,
        deactivationTicketId: ticket.id,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    });

    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        userIdSnapshot: req.user.id,
        userNameSnapshot: req.user.name || null,
        userUsernameSnapshot: req.user.username || null,
        entityType: 'VehicleDeactivationTicket',
        entityId: ticket.id,
        action: 'OWNERSHIP_TRANSFER_CONFIRMED',
        details: JSON.stringify({
          ticketCode: ticket.ticketCode,
          vehicleId: ticket.vehicleId,
          physicalVehicleId: ticket.physicalVehicleId,
          previousOwnerId: ticket.customerId,
          newOwnerId: newCustomer.id,
          ccmId: targetCcmId,
          creId: nextCreId,
          effectiveDate: transferDate.toISOString(),
        }),
      },
    });

    await noteCreCallEntityScopeChange(transaction, {
      customerIds: [ticket.customerId, newCustomer.id],
      vehicleIds: [ticket.vehicleId],
    });
    await flushCreCallAggregates(transaction);
    await invalidateSnapshotSourceWrite(transaction, { ccmIds: [targetCcmId] });

    return {
      transfer: ownershipHistory,
      ticket: updatedTicket,
      vehicle: updatedVehicle,
      customer: newCustomer,
      createdCustomer: buyerResolution.created,
      ccmId: targetCcmId,
    };
  });

  if (result.missing || result.missingMessage) {
    return res.status(404).json({ message: result.missingMessage || 'Waiting-list ticket not found.' });
  }
  if (result.badRequest) return res.status(400).json({ message: result.badRequest });
  if (result.conflict) return res.status(409).json({ message: result.conflict });

  if (!result.idempotent) {
    signalSnapshotRefresh();
    scopeCacheInvalidation(res, { ccmIds: [result.ccmId] });
    clearWorkshopPerformanceCache();
  }
  return res.json(result);
}

export async function reverseDeactivationTicketHandler(req, res) {
  const role = roleOf(req.user);
  if (!['CCM', 'GM'].includes(role) || (role === 'CCM' && !req.user?.ccmId)) {
    return res.status(403).json({ message: 'Only the responsible CCM or GM can reverse an accepted deactivation.' });
  }

  const ticketId = String(req.params?.id || '').trim();
  const correctionReason = typeof req.body?.correctionReason === 'string'
    ? req.body.correctionReason.trim()
    : '';
  if (!ticketId) return res.status(400).json({ message: 'Ticket ID is required.' });
  if (!correctionReason || correctionReason.length > 2000) {
    return res.status(400).json({ message: 'A correction reason is required (2000 characters or fewer).' });
  }

  const gmCcmIds = role === 'GM' ? await resolveGmCcmIds(req.user, prisma) : null;
  const scopeWhere = role === 'CCM'
    ? { id: ticketId, vehicle: { is: { ccmId: req.user.ccmId } } }
    : gmCcmIds.length
      ? { id: ticketId, submittedCcmId: { in: gmCcmIds }, vehicle: { is: { ccmId: { in: gmCcmIds } } } }
      : { id: 'no-access' };
  const identity = await prisma.vehicleDeactivationTicket.findFirst({
    where: scopeWhere,
    select: { id: true, vehicleId: true, physicalVehicleId: true, vinSnapshot: true, submittedCcmId: true },
  });
  if (!identity) return res.status(404).json({ message: 'Deactivation ticket not found.' });

  const result = await prisma.$transaction(async (transaction) => {
    const teamCcmId = role === 'CCM' ? req.user.ccmId : identity.submittedCcmId;
    await lockCcmAllocationTeam(transaction, teamCcmId);
    await lockPhysicalVehicleIdentity(transaction, identity.vinSnapshot);
    await lockPhysicalVehicles(transaction, [identity.physicalVehicleId]);
    await transaction.$queryRaw`SELECT "id" FROM "vehicles" WHERE "id" = ${identity.vehicleId} FOR UPDATE`;
    await transaction.$queryRaw`SELECT "id" FROM "vehicle_deactivation_tickets" WHERE "id" = ${identity.id} FOR UPDATE`;

    const ticket = await transaction.vehicleDeactivationTicket.findFirst({
      where: { ...scopeWhere, physicalVehicleId: identity.physicalVehicleId },
      include: { physicalVehicle: true, vehicle: true },
    });
    if (!ticket) return { missing: true };
    if (ticket.status !== 'ACCEPTED') {
      return { conflict: 'Only accepted deactivation tickets can be reversed.' };
    }
    if (ticket.reversedAt) {
      return { conflict: 'This deactivation ticket has already been reversed.' };
    }
    if (ticket.transferStatus === 'CONFIRMED') {
      return { conflict: 'Confirmed ownership transfers cannot be reversed directly; initiate a new transfer.' };
    }

    const now = new Date();
    const updatedTicket = await transaction.vehicleDeactivationTicket.update({
      where: { id: ticket.id },
      data: {
        reversedAt: now,
        reversedById: req.user.id,
        reversedByNameSnapshot: req.user.name || null,
        reversedByUsernameSnapshot: req.user.username || null,
        correctionReason,
        ...(ticket.transferStatus === 'PENDING' ? { transferStatus: 'NOT_APPLICABLE' } : {}),
      },
    });

    const gmCcmIds = await resolvePeerGmCcmIdsForCcm(transaction, ticket.submittedCcmId);
    await transaction.vehicle.updateMany({
      where: { physicalVehicleId: ticket.physicalVehicleId, ccmId: { in: gmCcmIds }, status: 'INACTIVE' },
      data: {
        status: 'ACTIVE',
        deactivatedAt: null,
        deactivatedReason: null,
        transferStatus: 'NOT_APPLICABLE',
      },
    });

    await transaction.workshopVisit.updateMany({
      where: { physicalVehicleId: ticket.physicalVehicleId, ccmId: { in: gmCcmIds }, ownershipPending: true },
      data: { ownershipPending: false },
    });

    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        userIdSnapshot: req.user.id,
        userNameSnapshot: req.user.name || null,
        userUsernameSnapshot: req.user.username || null,
        entityType: 'VehicleDeactivationTicket',
        entityId: ticket.id,
        action: 'DEACTIVATION_REVERSED',
        details: JSON.stringify({
          ticketCode: ticket.ticketCode,
          reason: ticket.reason,
          vehicleId: ticket.vehicleId,
          physicalVehicleId: ticket.physicalVehicleId,
          correctionReason,
        }),
      },
    });

    await invalidateSnapshotSourceWrite(transaction, { ccmIds: [ticket.vehicle.ccmId] });
    return { ticket: updatedTicket, ccmId: ticket.vehicle.ccmId };
  });

  if (result.missing) return res.status(404).json({ message: 'Deactivation ticket not found.' });
  if (result.conflict) return res.status(409).json({ message: result.conflict });

  signalSnapshotRefresh();
  scopeCacheInvalidation(res, { ccmIds: [result.ccmId] });
  clearWorkshopPerformanceCache();
  return res.json({ ticket: result.ticket });
}

export async function confirmRoImportOwnershipHandler(req, res) {
  const role = roleOf(req.user);
  if (!['CCM', 'GM', 'ADMIN'].includes(role)) {
    return res.status(403).json({ message: 'Only an authorised CCM, GM, or Admin can confirm RO-import ownership changes.' });
  }
  if (role === 'CCM' && !req.user?.ccmId) {
    return res.status(403).json({ message: 'An active CCM assignment is required.' });
  }

  const ticketId = String(req.params?.id || '').trim();
  const body = req.body || {};
  const idempotencyHeader = req.get?.('Idempotency-Key') || body.idempotencyKey;
  const idempotencyKey = typeof idempotencyHeader === 'string' && idempotencyHeader.trim()
    ? idempotencyHeader.trim().slice(0, 200)
    : null;
  if (!ticketId) return res.status(400).json({ message: 'An RO-import pending record ID is required.' });

  if (idempotencyKey) {
    const prior = await prisma.vehicleOwnershipHistory.findUnique({ where: { idempotencyKey } });
    if (prior) return res.status(200).json({ transfer: prior, idempotent: true });
  }

  const ccmPartitionFilter = role === 'CCM' ? ccmIdFilter(getCcmPartitionIds(req.user)) : null;
  const gmCcmIds = role === 'GM' ? await resolveGmCcmIds(req.user, prisma) : null;
  const ticketScopeWhere = role === 'CCM'
    ? { id: ticketId, source: 'RO_IMPORT', submittedCcmId: ccmPartitionFilter }
    : role === 'GM'
      ? (gmCcmIds.length ? { id: ticketId, source: 'RO_IMPORT', submittedCcmId: { in: gmCcmIds } } : { id: 'no-access' })
      : { id: ticketId, source: 'RO_IMPORT' };
  const identity = await prisma.vehicleDeactivationTicket.findFirst({
    where: ticketScopeWhere,
    select: { id: true, vehicleId: true, physicalVehicleId: true, vinSnapshot: true, submittedCcmId: true },
  });
  if (!identity) return res.status(404).json({ message: 'RO-import ownership candidate not found.' });

  const result = await prisma.$transaction(async (transaction) => {
    if (idempotencyKey) {
      const prior = await transaction.vehicleOwnershipHistory.findUnique({ where: { idempotencyKey } });
      if (prior) return { transfer: prior, idempotent: true };
    }

    await lockCcmAllocationTeam(transaction, identity.submittedCcmId);
    await lockPhysicalVehicleIdentity(transaction, identity.vinSnapshot);
    await lockPhysicalVehicles(transaction, [identity.physicalVehicleId]);
    await transaction.$queryRaw`SELECT "id" FROM "vehicles" WHERE "id" = ${identity.vehicleId} FOR UPDATE`;
    await transaction.$queryRaw`SELECT "id" FROM "vehicle_deactivation_tickets" WHERE "id" = ${identity.id} FOR UPDATE`;

    const ticket = await transaction.vehicleDeactivationTicket.findFirst({
      where: ticketScopeWhere,
      include: { physicalVehicle: true, vehicle: true },
    });
    if (!ticket) return { missing: true };
    if (ticket.transferStatus === 'CONFIRMED') {
      const existingHistory = await transaction.vehicleOwnershipHistory.findFirst({
        where: { deactivationTicketId: ticket.id },
        orderBy: { changedAt: 'desc' },
      });
      return { transfer: existingHistory, ticket, idempotent: true };
    }
    if (ticket.transferStatus !== 'PENDING') {
      return { conflict: 'Only pending RO-import ownership candidates can be confirmed.' };
    }
    if (ticket.vehicle?.deactivatedAt) {
      return { conflict: 'This vehicle is permanently deactivated in this GM scope and cannot be transferred.' };
    }
    if (ticket.vehicle.customerId !== ticket.customerId) {
      return { conflict: 'Current vehicle owner has changed since this RO-import candidate was created. Reload and review before confirming.' };
    }

    const buyerResolution = await resolveOrCreateBuyerCustomer(transaction, {
      ccmId: ticket.vehicle.ccmId,
      previousCustomerId: ticket.customerId,
      newCustomerId: typeof body.newCustomerId === 'string' && body.newCustomerId.trim() ? body.newCustomerId.trim() : null,
      buyerInput: {
        fullName: body.newOwner?.fullName ?? ticket.importedCustomerName,
        mobileNumber: body.newOwner?.mobileNumber ?? ticket.importedCustomerMobile,
        email: body.newOwner?.email ?? ticket.importedCustomerEmail,
        address: body.newOwner?.address ?? ticket.importedCustomerAddress,
        city: body.newOwner?.city ?? ticket.importedCustomerCity,
        pin: body.newOwner?.pin ?? ticket.importedCustomerPin,
      },
    });
    if (buyerResolution.error) return { badRequest: buyerResolution.error };
    if (buyerResolution.conflict) {
      return buyerResolution.statusCode === 404
        ? { missingMessage: buyerResolution.conflict }
        : { conflict: buyerResolution.conflict };
    }

    const now = new Date();
    const newCustomer = buyerResolution.customer;
    const transferDate = ticket.effectiveDate || ticket.createdAt || now;

    // Update vehicle customer association while preserving physicalVehicleId, VIN, ACTIVE status, and CCM/CRE allocations.
    const updatedVehicle = await transaction.vehicle.update({
      where: { id: ticket.vehicleId },
      data: {
        customerId: newCustomer.id,
        status: 'ACTIVE',
        deactivatedAt: null,
        deactivatedReason: null,
        transferStatus: 'CONFIRMED',
        serviceContactStatus: null,
        serviceStatusCohort: null,
        profileServiceContactStatus: null,
        profileServiceStatusCohort: null,
      },
    });

    if (ticket.workshopVisitId) {
      await transaction.workshopVisit.updateMany({
        where: { id: ticket.workshopVisitId },
        data: { customerId: newCustomer.id, ownershipPending: false },
      });
    }

    await syncMasterCallListBuyerDetails(transaction, {
      vin: ticket.vehicle.vin,
      ccmId: ticket.vehicle.ccmId,
      vehicleId: ticket.vehicleId,
      customer: newCustomer,
    });

    await transaction.followUp.updateMany({
      where: { vehicleId: ticket.vehicleId, customerId: ticket.customerId, status: 'pending' },
      data: { status: 'cancelled' },
    });

    const updatedTicket = await transaction.vehicleDeactivationTicket.update({
      where: { id: ticket.id },
      data: {
        transferStatus: 'CONFIRMED',
        newCustomerId: newCustomer.id,
        confirmedAt: now,
        confirmedById: req.user.id,
        confirmedByNameSnapshot: req.user.name || null,
        confirmedByUsernameSnapshot: req.user.username || null,
      },
    });

    const ownershipHistory = await transaction.vehicleOwnershipHistory.create({
      data: {
        vehicleId: ticket.vehicleId,
        physicalVehicleId: ticket.physicalVehicleId,
        previousOwnerId: ticket.customerId,
        newOwnerId: newCustomer.id,
        changedById: req.user.id,
        reason: body.remarks || `Confirmed from RO import ${ticket.repairOrderNo || ''}`.trim(),
        transferType: 'RO_IMPORT_CONFIRMED',
        effectiveDate: transferDate,
        deactivationTicketId: ticket.id,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    });

    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        userIdSnapshot: req.user.id,
        userNameSnapshot: req.user.name || null,
        userUsernameSnapshot: req.user.username || null,
        entityType: 'Vehicle',
        entityId: ticket.vehicleId,
        action: 'RO_IMPORT_OWNERSHIP_CONFIRMED',
        details: JSON.stringify({
          ticketId: ticket.id,
          ticketCode: ticket.ticketCode,
          repairOrderNo: ticket.repairOrderNo,
          importBatchId: ticket.importBatchId,
          previousOwnerId: ticket.customerId,
          newOwnerId: newCustomer.id,
          allocationsPreserved: true,
        }),
      },
    });

    await noteCreCallEntityScopeChange(transaction, {
      customerIds: [ticket.customerId, newCustomer.id],
      vehicleIds: [ticket.vehicleId],
    });
    await flushCreCallAggregates(transaction);
    await invalidateSnapshotSourceWrite(transaction, { ccmIds: [ticket.vehicle.ccmId] });

    return {
      transfer: ownershipHistory,
      ticket: updatedTicket,
      vehicle: updatedVehicle,
      customer: newCustomer,
      ccmId: ticket.vehicle.ccmId,
    };
  });

  if (result.missing || result.missingMessage) {
    return res.status(404).json({ message: result.missingMessage || 'RO-import ownership candidate not found.' });
  }
  if (result.badRequest) return res.status(400).json({ message: result.badRequest });
  if (result.conflict) return res.status(409).json({ message: result.conflict });

  if (!result.idempotent) {
    signalSnapshotRefresh();
    scopeCacheInvalidation(res, { ccmIds: [result.ccmId] });
    clearWorkshopPerformanceCache();
  }
  return res.status(200).json(result);
}

export async function rejectRoImportOwnershipHandler(req, res) {
  const role = roleOf(req.user);
  if (!['CCM', 'GM', 'ADMIN'].includes(role)) {
    return res.status(403).json({ message: 'Only an authorised CCM, GM, or Admin can reject RO-import ownership changes.' });
  }
  if (role === 'CCM' && !req.user?.ccmId) {
    return res.status(403).json({ message: 'An active CCM assignment is required.' });
  }

  const ticketId = String(req.params?.id || '').trim();
  const reason = String(req.body?.rejectionRemarks || req.body?.reason || '').trim();
  if (!ticketId) return res.status(400).json({ message: 'An RO-import pending record ID is required.' });
  if (!reason) return res.status(400).json({ message: 'Rejection reason is required.' });
  if (reason.length > 2000) return res.status(400).json({ message: 'Rejection reason must be 2000 characters or fewer.' });

  const ccmPartitionFilter = role === 'CCM' ? ccmIdFilter(getCcmPartitionIds(req.user)) : null;
  const gmCcmIds = role === 'GM' ? await resolveGmCcmIds(req.user, prisma) : null;
  const ticketScopeWhere = role === 'CCM'
    ? { id: ticketId, source: 'RO_IMPORT', submittedCcmId: ccmPartitionFilter }
    : role === 'GM'
      ? (gmCcmIds.length ? { id: ticketId, source: 'RO_IMPORT', submittedCcmId: { in: gmCcmIds } } : { id: 'no-access' })
      : { id: ticketId, source: 'RO_IMPORT' };

  const result = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "vehicle_deactivation_tickets" WHERE "id" = ${ticketId} FOR UPDATE`;
    const ticket = await transaction.vehicleDeactivationTicket.findFirst({ where: ticketScopeWhere });
    if (!ticket) return { missing: true };
    if (ticket.transferStatus === 'REJECTED') {
      return { ticket, idempotent: true };
    }
    if (ticket.transferStatus !== 'PENDING') {
      return { conflict: 'Only pending RO-import ownership candidates can be rejected.' };
    }

    const now = new Date();
    const updatedTicket = await transaction.vehicleDeactivationTicket.update({
      where: { id: ticket.id },
      data: {
        transferStatus: 'REJECTED',
        rejectedAt: now,
        rejectedById: req.user.id,
        rejectedByNameSnapshot: req.user.name || null,
        rejectedByUsernameSnapshot: req.user.username || null,
        rejectionRemarks: reason,
      },
    });

    await transaction.auditLog.create({
      data: {
        userId: req.user.id,
        userIdSnapshot: req.user.id,
        userNameSnapshot: req.user.name || null,
        userUsernameSnapshot: req.user.username || null,
        entityType: 'VehicleDeactivationTicket',
        entityId: ticket.id,
        action: 'RO_IMPORT_OWNERSHIP_REJECTED',
        details: JSON.stringify({
          ticketId: ticket.id,
          ticketCode: ticket.ticketCode,
          repairOrderNo: ticket.repairOrderNo,
          importBatchId: ticket.importBatchId,
          existingCustomerId: ticket.customerId,
          rejectionRemarks: reason,
        }),
      },
    });

    return { ticket: updatedTicket, ccmId: ticket.submittedCcmId };
  });

  if (result.missing) return res.status(404).json({ message: 'RO-import ownership candidate not found.' });
  if (result.conflict) return res.status(409).json({ message: result.conflict });

  if (!result.idempotent) {
    scopeCacheInvalidation(res, { ccmIds: [result.ccmId] });
  }
  return res.status(200).json({ ticket: result.ticket, idempotent: Boolean(result.idempotent) });
}
