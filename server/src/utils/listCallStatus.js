import { isAnsweredOutcome } from './serviceCalendar.js';

const freeServiceStatus = {
  ALREADY_SERVICED: 'Contacted',
  APPOINTMENT_SET: 'Appointment',
  CALLBACK: 'Follow-up',
  FOLLOW_UP_LATER: 'Follow-up',
};

export function freeServiceCallStatus(calls) {
  const last = calls[0];
  const answered = calls.find((call) => isAnsweredOutcome(call.outcome));
  return {
    callStatus: answered ? (freeServiceStatus[answered.outcome] || 'Called') : 'Not called',
    lastCall: last ? { createdAt: last.createdAt, outcome: last.outcome } : null,
  };
}

export function warrantyDisplayCallsWhere(visibility, vehicleIds) {
  return {
    ...visibility,
    vehicleId: { in: vehicleIds },
    AND: [
      ...(visibility.AND || []),
      { OR: [{ callSource: 'WARRANTY' }, { callSource: 'SERVICE', callOrigin: 'PROFILE' }] },
    ],
  };
}
