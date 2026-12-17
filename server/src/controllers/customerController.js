import { randomUUID } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import { invalidateSnapshotSourceWrite } from '../utils/performanceSnapshotState.js';
import { signalSnapshotRefresh } from '../utils/performanceRefreshSignal.js';
import { validateCustomerPayload } from '../utils/customerRules.js';
import { creCustomerWhere } from '../utils/creAccess.js';
import { findOrCreatePhysicalVehicle, lockPhysicalVehicleIdentities } from '../utils/physicalVehicle.js';
import { normalizeVin } from '../utils/roleAccess.js';
import { findGmVehicleLifecycleBlock, resolveGmCcmIds } from '../utils/gmScope.js';

function normalizedRole(role) {
  return String(role || '').toUpperCase();
}

export async function updateCreCustomerProfile(req, res) {
  if (normalizedRole(req.user?.role) !== 'CRE') {
    return res.status(403).json({ message: 'Only CRE users can update this customer profile.' });
  }

  const body = req.body || {};
  const editableFields = new Set(['fullName', 'mobileNumber', 'email', 'address', 'city', 'pin']);
  if (Object.keys(body).some((key) => !editableFields.has(key))) {
    return res.status(400).json({ message: 'Only name, phone, email, address, city, and PIN can be updated.' });
  }

  const fullName = String(body.fullName || '').trim();
  const mobileNumber = String(body.mobileNumber || '').trim();
  const phoneDigits = mobileNumber.replace(/\D/g, '');
  const email = String(body.email || '').trim().toLowerCase();
  const address = String(body.address || '').trim();
  const city = String(body.city || '').trim();
  const pin = String(body.pin || '').trim();

  if (!fullName || fullName.length > 200) {
    return res.status(400).json({ message: 'Customer name is required and must be 200 characters or fewer.' });
  }
  if (phoneDigits.length < 7 || phoneDigits.length > 15 || mobileNumber.length > 50) {
    return res.status(400).json({ message: 'A valid customer phone number is required.' });
  }
  if (email.length > 254 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return res.status(400).json({ message: 'Email address is invalid.' });
  }
  if (address.length > 500 || city.length > 100 || pin.length > 20) {
    return res.status(400).json({ message: 'Address, city, or PIN exceeds the allowed length.' });
  }

  const customerWhere = {
    id: req.params.id,
    ...creCustomerWhere(req.user),
  };
  const customer = await prisma.customer.findFirst({
    where: customerWhere,
    select: { id: true, mobileNumber: true, updatedAt: true },
  });
  if (!customer) return res.status(404).json({ message: 'Customer not found or not assigned to your team.' });
  const updated = await prisma.customer.updateMany({
    where: {
      ...customerWhere,
      mobileNumber: customer.mobileNumber,
      updatedAt: customer.updatedAt,
    },
    data: {
      fullName,
      mobileNumber,
      email: email || null,
      address: address || null,
      city: city || null,
      pin: pin || null,
    },
  });
  if (updated.count !== 1) {
    return res.status(409).json({ message: 'This profile was updated already. Reload it to view the saved details.' });
  }

  const savedCustomer = await prisma.customer.findUnique({
    where: { id: customer.id },
    select: {
      id: true,
      fullName: true,
      mobileNumber: true,
      email: true,
      address: true,
      city: true,
      pin: true,
    },
  });
  if (!savedCustomer) return res.status(404).json({ message: 'Customer profile was removed after it was updated.' });
  return res.json({ customer: savedCustomer });
}

export async function createCustomer(req, res) {
  const validation = validateCustomerPayload(req.body);
  if (validation.error) return res.status(400).json({ message: validation.error });

  const role = normalizedRole(req.user?.role);
  const requestedCcmId = req.body?.ccmId ? String(req.body.ccmId).trim() : null;
  if (!['ADMIN', 'GM', 'CCM'].includes(role)) {
    return res.status(403).json({ message: 'You are not permitted to create customers.' });
  }
  if (role === 'CCM' && requestedCcmId && requestedCcmId !== req.user.ccmId) {
    return res.status(403).json({ message: 'CCM users may only create customers for their authenticated CCM.' });
  }
  const ccmId = role === 'CCM' ? String(req.user.ccmId || '').trim() : requestedCcmId;

  if (!ccmId) {
    return res.status(400).json({ message: 'Select an active CCM assignment.' });
  }

  const { fullName, mobileNumber, alternatePhone, email, vehicles } = validation.value;
  const vehicleCcmIds = [...new Set(vehicles.map((vehicle) => {
    if (role === 'CCM' && vehicle.ccmId && vehicle.ccmId !== ccmId) return null;
    return role === 'CCM' ? ccmId : vehicle.ccmId || ccmId;
  }))];
  if (vehicleCcmIds.includes(null)) {
    return res.status(403).json({ message: 'CCM users may only create vehicles for their authenticated CCM.' });
  }
  if (role === 'GM') {
    const allowedCcmIds = await resolveGmCcmIds(req.user, prisma);
    const targetCcmIds = [...new Set([ccmId, ...vehicleCcmIds])];
    if (targetCcmIds.some((id) => !allowedCcmIds.includes(id))) {
      return res.status(403).json({ message: 'You are not permitted to create customers or vehicles for this CCM team.' });
    }
  }
  const activeCcms = await prisma.user.findMany({
    where: { role: 'CCM', ccmId: { in: [...new Set([ccmId, ...vehicleCcmIds])] }, status: 'active' },
    select: { ccmId: true },
  });
  const activeCcmIds = new Set(activeCcms.map(({ ccmId: activeId }) => activeId));
  if (!activeCcmIds.has(ccmId) || vehicleCcmIds.some((vehicleCcmId) => !activeCcmIds.has(vehicleCcmId))) {
    return res.status(400).json({ message: 'CCM assignment is invalid.' });
  }

  try {
    const customer = await prisma.$transaction(async (transaction) => {
      const createdCustomer = await transaction.customer.create({
        data: {
          customerCode: `CUS-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`,
          fullName,
          mobileNumber,
          alternatePhone,
          email,
          ccmId,
        },
      });
      await lockPhysicalVehicleIdentities(transaction, vehicles.map(({ vin }) => vin));
      for (const vehicle of vehicles) {
        const vehicleCcmId = role === 'CCM' ? ccmId : vehicle.ccmId || ccmId;
        const physicalVehicle = await findOrCreatePhysicalVehicle(transaction, vehicle.vin);
        const gmBlock = await findGmVehicleLifecycleBlock(transaction, physicalVehicle.id, vehicleCcmId);
        await transaction.vehicle.create({
          data: {
            ...vehicle,
            vin: normalizeVin(vehicle.vin),
            physicalVehicleId: physicalVehicle.id,
            status: gmBlock?.deactivatedAt ? 'INACTIVE' : 'ACTIVE',
            deactivatedAt: gmBlock?.deactivatedAt || null,
            deactivatedReason: gmBlock?.deactivatedReason || null,
            transferStatus: gmBlock?.transferStatus || 'NOT_APPLICABLE',
            ccmId: vehicleCcmId,
            customerId: createdCustomer.id,
          },
        });
      }
      await invalidateSnapshotSourceWrite(transaction, { ccmIds: [...new Set([ccmId, ...vehicleCcmIds])] });
      return transaction.customer.findUniqueOrThrow({
        where: { id: createdCustomer.id },
        include: { vehicles: true },
      });
    });

    signalSnapshotRefresh();
    return res.status(201).json({ customer });
  } catch (error) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ message: 'A vehicle with this VIN already exists for the selected CCM.' });
    }
    throw error;
  }
}