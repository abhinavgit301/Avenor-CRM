import { prisma } from '../config/prisma.js';
import { creVehicleWhere } from '../utils/creAccess.js';
import { lockCcmAllocationTeam } from '../utils/customerAllocation.js';
import { lockPhysicalVehicleIdentity } from '../utils/physicalVehicle.js';
import { lockPhysicalVehicles } from '../utils/physicalVehicleMilestones.js';
import { parsePagination } from '../utils/pagination.js';
import { invalidateSnapshotSourceWrite } from '../utils/performanceSnapshotState.js';
import { signalSnapshotRefresh } from '../utils/performanceRefreshSignal.js';
import { flushCreCallAggregates, noteCreCallEntityScopeChange } from '../utils/creCallAggregates.js';
import { scopeCacheInvalidation } from '../utils/callListCache.js';
import { clearWorkshopPerformanceCache } from './workshopPerformanceController.js';
import { clearActiveAssignmentsForVehicles } from '../services/ownershipTransferService.js';
import { assertGmCcmAccess, ccmIdFilter, getAttachedGmCcmIds, getCcmPartitionIds, resolvePeerGmCcmIdsForCcm } from '../utils/gmScope.js';

const roleOf = (user) => String(user?.role || '').toUpperCase();

function ticketScope(user) {
  const role = roleOf(user);
  if (role === 'CRE') return { createdById: user.id };
  if (role === 'CCM') {
    const ccmIds = getCcmPartitionIds(user);
    return ccmIds.length ? { vehicle: { is: { ccmId: ccmIdFilter(ccmIds) } } } : { id: 'no-access' };
  }
  if (role === 'GM') {
    const ccmIds = getAttachedGmCcmIds(user);
    if (!ccmIds?.length) return { id: 'no-access' };
    return { submittedCcmId: { in: ccmIds }, vehicle: { is: { ccmId: { in: ccmIds } } } };
  }
  return { id: 'no-access' };
}

function validDate(value) {
  if (!value) return null;
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text ? date : false;
}

export function validateDeactivationRequest(body) {
  const vehicleId = typeof body?.vehicleId === 'string' ? body.vehicleId.trim() : '';
  const customerId = body?.customerId === undefined ? null
    : typeof body.customerId === 'string' ? body.customerId.trim() : '';
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  const remarks = typeof body?.remarks === 'string' ? body.remarks.trim() : '';
  const reportedSaleDate = validDate(body?.reportedSaleDate);
  if (!vehicleId || vehicleId.length > 200) return { error: 'Select a vehicle.' };
  if (customerId !== null && (!customerId || customerId.length > 200)) return { error: 'Select a valid customer.' };
  if (!['CAR_SOLD', 'CAR_SCRAPPED', 'OTHER'].includes(reason)) return { error: 'Select a valid deactivation reason.' };
  if (reason === 'CAR_SOLD' && body?.ownerKnown === true) {
    return { error: 'Known-owner vehicle sales must use direct ownership transfer instead of a deactivation ticket.' };
  }
  if (remarks.length > 2000) return { error: 'Remarks must be 2000 characters or fewer.' };
  if (reason === 'OTHER' && !remarks) return { error: 'Remarks are required for Other.' };
  if (reportedSaleDate === false) return { error: 'Sale date must be a valid YYYY-MM-DD date.' };
  return { value: { vehicleId, customerId, reason, remarks: remarks || null, reportedSaleDate } };
}

async function audit(transaction, user, ticket, action, details = {}) {
  await transaction.auditLog.create({
    data: {
      userId: user.id,
      userIdSnapshot: user.id,
      userNameSnapshot: user.name || null,
      userUsernameSnapshot: user.username || null,
      entityType: 'VehicleDeactivationTicket',
      entityId: ticket.id,
      action,
      details: JSON.stringify({ vehicleId: ticket.vehicleId, ticketCode: ticket.ticketCode, ...details }),
    },
  });
}

export async function listPendingOwnershipTransfers(req, res) {
  if (!['CRE', 'CCM', 'GM'].includes(roleOf(req.user))) {
    return res.status(403).json({ message: 'You do not have permission to access pending ownership transfers.' });
  }
  const pagination = parsePagination(req.query, 20);
  if (pagination.error) return res.status(400).json({ message: pagination.error });
  const search = String(req.query.search || '').trim();
  if (search.length > 200) return res.status(400).json({ message: 'Search must be 200 characters or fewer.' });
  const requestedCcmId = roleOf(req.user) === 'GM' ? String(req.query.ccmId || '').trim() : '';
  if (roleOf(req.user) === 'GM' && requestedCcmId) {
    const gmAccess = await assertGmCcmAccess(req.user, requestedCcmId);
    if (!gmAccess.allowed) {
      return res.status(403).json({ message: gmAccess.error });
    }
  }

  const sourceParam = String(req.query.source || 'CRE_SUBMITTED').trim().toUpperCase();
  if (!['CRE_SUBMITTED', 'RO_IMPORT'].includes(sourceParam)) {
    return res.status(400).json({ message: 'Invalid ownership pending source filter.' });
  }
  const transferStatusParam = String(req.query.transferStatus || 'PENDING').trim().toUpperCase();
  if (!['PENDING', 'CONFIRMED', 'REJECTED', 'ALL'].includes(transferStatusParam)) {
    return res.status(400).json({ message: 'Invalid transferStatus filter.' });
  }

  const baseQueueFilter = sourceParam === 'RO_IMPORT'
    ? {
      source: 'RO_IMPORT',
      ...(transferStatusParam === 'ALL' ? {} : { transferStatus: transferStatusParam }),
    }
    : {
      source: 'CRE_SUBMITTED',
      status: 'ACCEPTED',
      reason: 'CAR_SOLD',
      transferStatus: transferStatusParam === 'ALL' ? 'PENDING' : transferStatusParam,
      reversedAt: null,
    };

  const where = {
    AND: [
      ticketScope(req.user),
      ...(requestedCcmId ? [{ vehicle: { is: { ccmId: requestedCcmId } } }] : []),
      baseQueueFilter,
      ...(search ? [{ OR: [
        { ticketCode: { contains: search, mode: 'insensitive' } },
        { registrationSnapshot: { contains: search, mode: 'insensitive' } },
        { vinSnapshot: { contains: search, mode: 'insensitive' } },
        { customerNameSnapshot: { contains: search, mode: 'insensitive' } },
        { importedCustomerName: { contains: search, mode: 'insensitive' } },
        { importedCustomerMobile: { contains: search, mode: 'insensitive' } },
        { repairOrderNo: { contains: search, mode: 'insensitive' } },
      ] }] : []),
    ],
  };

  const [tickets, total] = await prisma.$transaction([
    prisma.vehicleDeactivationTicket.findMany({
      where,
      orderBy: sourceParam === 'RO_IMPORT'
        ? [{ createdAt: 'desc' }, { id: 'desc' }]
        : [{ decisionAt: 'desc' }, { id: 'desc' }],
      skip: pagination.offset,
      take: pagination.limit,
    }),
    prisma.vehicleDeactivationTicket.count({ where }),
  ], { isolationLevel: 'RepeatableRead' });

  const ccmIds = [...new Set(tickets.map(({ submittedCcmId }) => submittedCcmId).filter(Boolean))];
  const ccmUsers = ccmIds.length
    ? await prisma.user.findMany({
      where: { role: 'CCM', ccmId: { in: ccmIds } },
      select: { ccmId: true, name: true, dealerCode: true },
    })
    : [];
  const ccmByTeamId = new Map(ccmUsers.map((ccm) => [ccm.ccmId, ccm]));

  return res.json({
    tickets: tickets.map((ticket) => {
      const ccm = ccmByTeamId.get(ticket.submittedCcmId);
      return {
        ...ticket,
        submittedCcmName: ccm?.name || ticket.submittedCcmId,
        submittedCcmDealerCode: ccm?.dealerCode || null,
      };
    }),
    total,
    limit: pagination.limit,
    offset: pagination.offset,
    hasMore: pagination.offset + tickets.length < total,
  });
}

export async function listDeactivationTickets(req, res) {
  if (!['CRE', 'CCM', 'GM'].includes(roleOf(req.user))) {
    return res.status(403).json({ message: 'You do not have permission to access deactivation tickets.' });
  }
  const pagination = parsePagination(req.query, 20);
  if (pagination.error) return res.status(400).json({ message: pagination.error });
  const status = String(req.query.status || '').trim().toUpperCase();
  const search = String(req.query.search || '').trim();
  const requestedCcmId = roleOf(req.user) === 'GM' ? String(req.query.ccmId || '').trim() : '';
  if (roleOf(req.user) === 'GM' && requestedCcmId) {
    const gmAccess = await assertGmCcmAccess(req.user, requestedCcmId);
    if (!gmAccess.allowed) {
      return res.status(403).json({ message: gmAccess.error });
    }
  }
  if (status && !['PENDING', 'ACCEPTED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ message: 'Invalid ticket status.' });
  }
  if (search.length > 200) return res.status(400).json({ message: 'Search must be 200 characters or fewer.' });
  const where = {
    AND: [
      ticketScope(req.user),
      ...(requestedCcmId ? [{ vehicle: { is: { ccmId: requestedCcmId } } }] : []),
      { source: 'CRE_SUBMITTED' },
      ...(status ? [{ status }] : []),
      ...(search ? [{ OR: [
        { ticketCode: { contains: search, mode: 'insensitive' } },
        { registrationSnapshot: { contains: search, mode: 'insensitive' } },
        { customerNameSnapshot: { contains: search, mode: 'insensitive' } },
      ] }] : []),
    ],
  };
  const [tickets, total] = await prisma.$transaction([
    prisma.vehicleDeactivationTicket.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: pagination.offset, take: pagination.limit,
    }),
    prisma.vehicleDeactivationTicket.count({ where }),
  ], { isolationLevel: 'RepeatableRead' });
  return res.json({
    tickets, total, limit: pagination.limit, offset: pagination.offset,
    hasMore: pagination.offset + tickets.length < total,
  });
}

export async function getDeactivationTicket(req, res) {
  if (!['CRE', 'CCM', 'GM'].includes(roleOf(req.user))) {
    return res.status(403).json({ message: 'You do not have permission to access deactivation tickets.' });
  }
  const ticket = await prisma.vehicleDeactivationTicket.findFirst({
    where: { AND: [ticketScope(req.user), { id: String(req.params.id || '') }] },
    include: { previousTicket: { select: { id: true, ticketCode: true } } },
  });
  if (!ticket) return res.status(404).json({ message: 'Ticket not found.' });
  return res.json({ ticket });
}

async function createTicket(req, res, previousTicketId = null) {
  if (roleOf(req.user) !== 'CRE' || !req.user.ccmId) {
    return res.status(403).json({ message: 'Only a CRE can raise a deactivation ticket.' });
  }
  const validation = validateDeactivationRequest(req.body);
  if (validation.error) return res.status(400).json({ message: validation.error });
  const { vehicleId, customerId, reason, remarks, reportedSaleDate } = validation.value;
  const identity = await prisma.vehicle.findFirst({
    where: { id: vehicleId, ccmId: req.user.ccmId, ...creVehicleWhere(req.user) },
    select: { vin: true, physicalVehicleId: true },
  });
  if (!identity) return res.status(404).json({ message: 'Vehicle not found.' });

  let result;
  try {
    result = await prisma.$transaction(async (transaction) => {
      await lockCcmAllocationTeam(transaction, req.user.ccmId);
      await lockPhysicalVehicleIdentity(transaction, identity.vin);
      await lockPhysicalVehicles(transaction, [identity.physicalVehicleId]);
      await transaction.$queryRaw`SELECT "id" FROM "vehicles" WHERE "id" = ${vehicleId} FOR UPDATE`;
      const vehicle = await transaction.vehicle.findFirst({
        where: { id: vehicleId, ccmId: req.user.ccmId, physicalVehicleId: identity.physicalVehicleId, ...creVehicleWhere(req.user) },
        include: { physicalVehicle: true, customer: true },
      });
      if (!vehicle) return { missing: true };
      if (customerId && vehicle.customerId !== customerId) return { conflict: 'The vehicle no longer belongs to this customer. Reload the profile and try again.' };
      if (vehicle.status !== 'ACTIVE') return { conflict: 'Vehicle is already inactive.' };
      if (previousTicketId) {
        const previous = await transaction.vehicleDeactivationTicket.findFirst({
          where: { id: previousTicketId, createdById: req.user.id, vehicleId, status: 'REJECTED' },
        });
        if (!previous) return { missing: true };
      }
      const gmCcmIds = await resolvePeerGmCcmIdsForCcm(transaction, vehicle.ccmId);
      const pending = await transaction.vehicleDeactivationTicket.findFirst({
        where: { physicalVehicleId: vehicle.physicalVehicleId, submittedCcmId: { in: gmCcmIds }, status: 'PENDING' },
        select: { id: true },
      });
      if (pending) return { conflict: 'A pending deactivation ticket already exists for this vehicle.' };
      const ccm = await transaction.user.findFirst({
        where: { role: 'CCM', status: 'active', ccmId: vehicle.ccmId },
        select: { id: true },
      });
      if (!ccm) return { conflict: 'The vehicle has no active responsible CCM.' };
      const ticket = await transaction.vehicleDeactivationTicket.create({
        data: {
          vehicleId: vehicle.id,
          physicalVehicleId: vehicle.physicalVehicleId,
          customerId: vehicle.customerId,
          registrationSnapshot: vehicle.registrationNumber,
          vinSnapshot: vehicle.vin,
          customerNameSnapshot: vehicle.customer.fullName,
          customerMobileSnapshot: vehicle.customer.mobileNumber,
          createdById: req.user.id,
          createdByNameSnapshot: req.user.name,
          createdByUsernameSnapshot: req.user.username || null,
          submittedCcmId: vehicle.ccmId,
          reason,
          remarks,
          reportedSaleDate,
          effectiveDate: reportedSaleDate || null,
          transferStatus: reason === 'CAR_SOLD' ? 'PENDING' : 'NOT_APPLICABLE',
          previousTicketId,
        },
      });
      await audit(transaction, req.user, ticket, previousTicketId ? 'DEACTIVATION_RESUBMITTED' : 'DEACTIVATION_SUBMITTED', { previousTicketId });
      return { ticket };
    });
  } catch (error) {
    const target = Array.isArray(error?.meta?.target) ? error.meta.target.join(',') : String(error?.meta?.target || error?.meta?.driverAdapterError?.cause?.constraint?.index || '');
    if (error?.code === 'P2002' && /physicalVehicleId|vehicle_deactivation_one_pending_per_physical/i.test(target)) {
      return res.status(409).json({ message: 'A pending deactivation ticket already exists for this vehicle.' });
    }
    throw error;
  }
  if (result.missing) return res.status(404).json({ message: 'Vehicle or rejected ticket not found.' });
  if (result.conflict) return res.status(409).json({ message: result.conflict });
  return res.status(201).json(result);
}

export function createDeactivationTicket(req, res) {
  return createTicket(req, res);
}

export function resubmitDeactivationTicket(req, res) {
  const previousTicketId = String(req.params.id || '').trim();
  if (!previousTicketId) return res.status(400).json({ message: 'A rejected ticket is required.' });
  return createTicket(req, res, previousTicketId);
}

export async function deleteDeactivationTicket(req, res) {
  if (roleOf(req.user) !== 'CRE') {
    return res.status(403).json({ message: 'Only the CRE who raised a ticket can delete it.' });
  }
  const id = String(req.params.id || '');
  const result = await prisma.$transaction(async (transaction) => {
    const ticket = await transaction.vehicleDeactivationTicket.findFirst({
      where: { id, createdById: req.user.id },
    });
    if (!ticket) return { missing: true };
    if (ticket.status !== 'PENDING') return { conflict: true };
    const deleted = await transaction.vehicleDeactivationTicket.deleteMany({
      where: { id, createdById: req.user.id, status: 'PENDING' },
    });
    if (deleted.count !== 1) return { conflict: true };
    await audit(transaction, req.user, ticket, 'DEACTIVATION_DELETED', {
      customerId: ticket.customerId, physicalVehicleId: ticket.physicalVehicleId,
      reason: ticket.reason, previousTicketId: ticket.previousTicketId,
    });
    return { id };
  });
  if (result.missing) return res.status(404).json({ message: 'Ticket not found.' });
  if (result.conflict) return res.status(409).json({ message: 'Only pending tickets can be deleted. Reload and retry.' });
  return res.json(result);
}

export async function decideDeactivationTicket(req, res) {
  const ccmPartitionIds = roleOf(req.user) === 'CCM' ? getCcmPartitionIds(req.user) : [];
  if (roleOf(req.user) !== 'CCM' || ccmPartitionIds.length === 0) {
    return res.status(403).json({ message: 'Only the responsible CCM can decide a ticket.' });
  }
  const decision = String(req.body?.decision || '').trim().toUpperCase();
  const rejectionRemarks = typeof req.body?.rejectionRemarks === 'string' ? req.body.rejectionRemarks.trim() : '';
  if (!['ACCEPTED', 'REJECTED'].includes(decision)) return res.status(400).json({ message: 'Select approve or reject.' });
  if (decision === 'ACCEPTED' && String(process.env.DEACTIVATION_APPROVAL_ENABLED || '').trim().toLowerCase() !== 'true') {
    return res.status(503).json({ message: 'Deactivation approval is temporarily unavailable.' });
  }
  if (rejectionRemarks.length > 2000 || (decision === 'REJECTED' && !rejectionRemarks)) {
    return res.status(400).json({ message: 'Rejection remarks are required and must be 2000 characters or fewer.' });
  }
  const identity = await prisma.vehicleDeactivationTicket.findFirst({
    where: { id: String(req.params.id || ''), ...ticketScope(req.user) },
    select: { physicalVehicleId: true, vinSnapshot: true, vehicleId: true, submittedCcmId: true },
  });
  if (!identity) return res.status(404).json({ message: 'Ticket not found.' });
  const result = await prisma.$transaction(async (transaction) => {
    await lockCcmAllocationTeam(transaction, identity.submittedCcmId || req.user.ccmId);
    await lockPhysicalVehicleIdentity(transaction, identity.vinSnapshot);
    await lockPhysicalVehicles(transaction, [identity.physicalVehicleId]);
    await transaction.$queryRaw`SELECT "id" FROM "vehicles" WHERE "id" = ${identity.vehicleId} FOR UPDATE`;
    const ticket = await transaction.vehicleDeactivationTicket.findFirst({
      where: { id: String(req.params.id || ''), physicalVehicleId: identity.physicalVehicleId, ...ticketScope(req.user) },
      include: { physicalVehicle: true, vehicle: true },
    });
    if (!ticket) return { missing: true };
    if (ticket.status !== 'PENDING') return { conflict: 'This ticket has already been decided.' };
    if (decision === 'ACCEPTED' && ticket.vehicle.status !== 'ACTIVE') {
      return { conflict: 'Vehicle is already inactive.' };
    }
    const decisionAt = new Date();
    const isSoldPending = decision === 'ACCEPTED' && ticket.reason === 'CAR_SOLD';
    const nextTransferStatus = decision === 'ACCEPTED'
      ? (isSoldPending ? 'PENDING' : 'NOT_APPLICABLE')
      : ticket.transferStatus;
    const effectiveDate = decision === 'ACCEPTED'
      ? (ticket.effectiveDate || ticket.reportedSaleDate || decisionAt)
      : ticket.effectiveDate;

    const updated = await transaction.vehicleDeactivationTicket.updateMany({
      where: { id: ticket.id, status: 'PENDING', vehicle: { is: { ccmId: ccmIdFilter(ccmPartitionIds) } } },
      data: {
        status: decision,
        decisionAt,
        decisionById: req.user.id,
        decisionByNameSnapshot: req.user.name,
        decisionByUsernameSnapshot: req.user.username || null,
        rejectionRemarks: decision === 'REJECTED' ? rejectionRemarks : null,
        ...(decision === 'ACCEPTED' ? { transferStatus: nextTransferStatus, effectiveDate } : {}),
      },
    });
    if (updated.count !== 1) return { conflict: 'Ticket ownership or status changed. Reload and retry.' };
    let affectedCcmIds = [req.user.ccmId];
    if (decision === 'ACCEPTED') {
      const gmCcmIds = await resolvePeerGmCcmIdsForCcm(transaction, ticket.submittedCcmId || req.user.ccmId);
      const affectedVehicles = await transaction.vehicle.findMany({
        where: { physicalVehicleId: ticket.physicalVehicleId, ccmId: { in: gmCcmIds }, status: 'ACTIVE' },
        select: { id: true, vin: true, ccmId: true, customerId: true },
      });
      affectedCcmIds = [...new Set([req.user.ccmId, ...affectedVehicles.map((item) => item.ccmId).filter(Boolean)])];

      await transaction.vehicle.updateMany({
        where: { physicalVehicleId: ticket.physicalVehicleId, ccmId: { in: gmCcmIds }, status: 'ACTIVE' },
        data: {
          status: 'INACTIVE',
          ...(isSoldPending
            ? { transferStatus: 'PENDING' }
            : {
              deactivatedAt: decisionAt,
              deactivatedReason: ticket.reason,
              transferStatus: 'NOT_APPLICABLE',
            }),
          serviceContactStatus: null,
          serviceStatusCohort: null,
          profileServiceContactStatus: null,
          profileServiceStatusCohort: null,
        },
      });
      await clearActiveAssignmentsForVehicles(transaction, {
        vehicles: affectedVehicles,
        actorUserId: req.user.id,
        reason: isSoldPending ? 'Vehicle sold (ownership pending)' : `Vehicle deactivated (${ticket.reason})`,
      });
      await noteCreCallEntityScopeChange(transaction, {
        vehicleIds: affectedVehicles.map((item) => item.id),
      });
      await flushCreCallAggregates(transaction);
      await invalidateSnapshotSourceWrite(transaction);
    }
    await audit(transaction, req.user, ticket, `DEACTIVATION_${decision}`, {
      ccmId: req.user.ccmId,
      reason: ticket.reason,
      transferStatus: nextTransferStatus,
      rejectionRemarks: decision === 'REJECTED' ? rejectionRemarks : null,
    });
    return {
      ticket: { id: ticket.id, ticketCode: ticket.ticketCode, status: decision, transferStatus: nextTransferStatus },
      affectedCcmIds,
    };
  });
  if (result.missing) return res.status(404).json({ message: 'Ticket not found.' });
  if (result.conflict) return res.status(409).json({ message: result.conflict });
  if (decision === 'ACCEPTED') {
    signalSnapshotRefresh();
    scopeCacheInvalidation(res, { ccmIds: result.affectedCcmIds });
    clearWorkshopPerformanceCache();
  }
  return res.json({ ticket: result.ticket });
}

export async function getDeactivationUnread(req, res) {
  if (roleOf(req.user) !== 'CCM' || !req.user.ccmId) return res.status(403).json({ message: 'CCM access required.' });
  const rows = await prisma.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM "vehicle_deactivation_tickets" t
      JOIN "vehicles" v ON v."id" = t."vehicleId"
      WHERE t."status" = 'PENDING' AND t."source" = 'CRE_SUBMITTED' AND v."ccmId" = ${req.user.ccmId}
        AND NOT EXISTS (
          SELECT 1 FROM "deactivation_ticket_reads" r
          WHERE r."ticketId" = t."id" AND r."ccmUserId" = ${req.user.id}
            AND r."ccmId" = ${req.user.ccmId} AND r."assignmentVersion" = t."assignmentVersion"
        )
    ) AS unread
  `;
  return res.json({ unread: rows[0].unread });
}

export async function markDeactivationRead(req, res) {
  if (roleOf(req.user) !== 'CCM' || !req.user.ccmId) return res.status(403).json({ message: 'CCM access required.' });
  // Keep pending tickets from being deleted before their read records are inserted.
  await prisma.$executeRaw`
    WITH pending AS MATERIALIZED (
      SELECT t."id", t."assignmentVersion"
      FROM "vehicle_deactivation_tickets" t
      JOIN "vehicles" v ON v."id" = t."vehicleId"
      WHERE v."ccmId" = ${req.user.ccmId} AND t."status" = 'PENDING' AND t."source" = 'CRE_SUBMITTED'
      FOR KEY SHARE OF t
    )
    INSERT INTO "deactivation_ticket_reads" ("ticketId", "ccmUserId", "ccmId", "assignmentVersion")
    SELECT pending."id", ${req.user.id}, ${req.user.ccmId}, pending."assignmentVersion"
    FROM pending
    ON CONFLICT ("ticketId", "ccmUserId", "ccmId") DO UPDATE
      SET "assignmentVersion" = GREATEST("deactivation_ticket_reads"."assignmentVersion", EXCLUDED."assignmentVersion"),
          "readAt" = CASE WHEN EXCLUDED."assignmentVersion" > "deactivation_ticket_reads"."assignmentVersion"
                          THEN CURRENT_TIMESTAMP ELSE "deactivation_ticket_reads"."readAt" END
  `;
  return res.json({ success: true });
}
