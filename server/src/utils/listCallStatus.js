import { isAnsweredOutcome } from './serviceCalendar.js';

const freeServiceStatus = {
  ALREADY_SERVICED: 'Already serviced',
  APPOINTMENT_SET: 'Appointment',
  CALLBACK: 'Follow-up',
  FOLLOW_UP_LATER: 'Follow-up',
};

export function freeServiceCallStatus(calls) {
  const last = calls[0];
  const answered = calls.find((call) => isAnsweredOutcome(call.outcome));
  return {
    callStatus: answered ? (freeServiceStatus[answered.outcome] || 'Contacted') : 'Not contacted',
    lastCall: last ? { createdAt: last.createdAt, outcome: last.outcome } : null,
  };
}

export function warrantyDisplayContactStatus({ contacted, calls = [], followUp = null }) {
  if (!contacted) return 'Not contacted';
  const answered = calls.find((call) => isAnsweredOutcome(call.outcome));
  if (answered?.outcome === 'ALREADY_SERVICED') return 'Already serviced';
  if (followUp || answered?.outcome === 'CALLBACK' || answered?.outcome === 'FOLLOW_UP_LATER') return 'Follow-up';
  if (answered?.outcome === 'APPOINTMENT_SET') return 'Appointment';
  return 'Contacted';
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
