import { isValidVin, normalizeVin } from './roleAccess.js';

export function normalizeMobileDigits(value = '') {
  return String(value ?? '').replace(/\D/g, '');
}

export function validateMobileNumber(value, { required = true } = {}) {
  const mobileNumber = String(value ?? '').trim();
  if (!mobileNumber || ['-', '—'].includes(mobileNumber)) {
    return required ? { error: 'A valid customer mobile number is required.' } : { value: null };
  }
  const digits = normalizeMobileDigits(mobileNumber);
  if (digits.length < 7 || digits.length > 15 || mobileNumber.length > 50) {
    return { error: 'A valid customer phone number is required.' };
  }
  return { value: mobileNumber, digits };
}

export function validateBuyerCustomerFields(body = {}, { mobileRequired = true } = {}) {
  const mobileValidation = validateMobileNumber(body?.mobileNumber, { required: mobileRequired });
  if (mobileValidation.error) return { error: mobileValidation.error };

  const rawName = body?.fullName == null ? '' : String(body.fullName).trim();
  const email = body?.email == null ? '' : String(body.email).trim().toLowerCase();
  const address = body?.address == null ? '' : String(body.address).trim();
  const city = body?.city == null ? '' : String(body.city).trim();
  const pin = body?.pin == null ? '' : String(body.pin).trim();

  if (rawName.length > 200) {
    return { error: 'Customer name must be 200 characters or fewer.' };
  }
  if (email.length > 254 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return { error: 'Email address is invalid.' };
  }
  if (address.length > 500 || city.length > 100 || pin.length > 20) {
    return { error: 'Address, city, or PIN exceeds the allowed length.' };
  }

  return {
    value: {
      fullName: rawName || null,
      mobileNumber: mobileValidation.value,
      mobileDigits: mobileValidation.digits || '',
      email: email || null,
      address: address || null,
      city: city || null,
      pin: pin || null,
    },
  };
}

export function validateCustomerPayload(payload = {}) {
  const fullName = String(payload.fullName || '').trim();
  const mobileNumber = payload.mobileNumber ? String(payload.mobileNumber).trim() : null;
  const alternatePhone = payload.alternatePhone ? String(payload.alternatePhone).trim() : null;
  const email = payload.email ? String(payload.email).trim().toLowerCase() : null;
  const rawVehicles = payload.vehicles ?? [];

  if (!fullName) {
    return { error: 'Customer name is required.' };
  }

  if (fullName.length > 200 || (email && email.length > 254)) {
    return { error: 'Customer name or email is too long.' };
  }

  if (!Array.isArray(rawVehicles) || rawVehicles.length > 20) {
    return { error: 'Vehicles must be a list of no more than 20 entries.' };
  }

  const vehicles = [];
  const seenVins = new Set();

  for (const rawVehicle of rawVehicles) {
    const vin = normalizeVin(rawVehicle?.vin || '');
    if (!isValidVin(vin)) {
      return { error: 'Each vehicle must have a valid VIN.' };
    }
    if (seenVins.has(vin)) {
      return { error: 'A VIN can only be added once per customer.' };
    }
    seenVins.add(vin);

    const year = rawVehicle.year == null || rawVehicle.year === '' ? null : Number(rawVehicle.year);
    if (year !== null && (!Number.isInteger(year) || year < 1950 || year > new Date().getFullYear() + 1)) {
      return { error: 'Vehicle year is invalid.' };
    }

    vehicles.push({
      vin,
      ccmId: rawVehicle.ccmId == null || String(rawVehicle.ccmId).trim() === ''
        ? null
        : String(rawVehicle.ccmId).trim(),
      registrationNumber: rawVehicle.registrationNumber ? String(rawVehicle.registrationNumber).trim().toUpperCase() : null,
      make: rawVehicle.make ? String(rawVehicle.make).trim() : null,
      model: rawVehicle.model ? String(rawVehicle.model).trim() : null,
      variant: rawVehicle.variant ? String(rawVehicle.variant).trim() : null,
      year,
    });
  }

  return {
    value: {
      fullName,
      mobileNumber,
      alternatePhone,
      email,
      vehicles,
    },
  };
}