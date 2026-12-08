import { useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../lib/api.js';

export default function DeactivationRequestButton({ vehicleId, vehicleLabel, previousTicketId, onSubmitted, customer, vehicles }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [remarks, setRemarks] = useState('');
  const [reportedSaleDate, setReportedSaleDate] = useState('');
  const [selectedVehicleId, setSelectedVehicleId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const isProfile = Boolean(customer && vehicles);
  const selectedVehicle = isProfile ? vehicles.find((vehicle) => vehicle.id === selectedVehicleId) : null;

  async function submit(event) {
    event.preventDefault();
    if (isProfile && !selectedVehicle) {
      setError('Select the vehicle for this request.');
      return;
    }
    if (reason === 'OTHER' && !remarks.trim()) {
      setError('Reason / Additional Details is required for Other.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const endpoint = previousTicketId
        ? `/deactivation-tickets/${encodeURIComponent(previousTicketId)}/resubmit`
        : '/deactivation-tickets';
      const response = await api.post(endpoint, {
        vehicleId: isProfile ? selectedVehicle.id : vehicleId,
        ...(isProfile ? { customerId: customer.id } : {}),
        reason, remarks, reportedSaleDate,
      });
      setMessage(`Ticket ${response.data.ticket.ticketCode} submitted.`);
      setOpen(false);
      setReason('');
      setRemarks('');
      setReportedSaleDate('');
      onSubmitted?.();
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Could not submit the deactivation ticket.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button type="button" className={isProfile ? 'danger-btn customer-profile-deactivation-btn' : 'outline-btn'}
        disabled={isProfile ? !customer.id || !vehicles.length : !vehicleId}
        onClick={() => {
          setError('');
          setMessage('');
          if (isProfile) setSelectedVehicleId(vehicles.some((vehicle) => vehicle.id === vehicleId)
            ? vehicleId : vehicles.length === 1 ? vehicles[0].id : '');
          setOpen(true);
        }}>
        {isProfile ? 'Deactivation' : previousTicketId ? 'Resubmit request' : 'Request deactivation'}
      </button>
      {message && <span className="performance-note" role="status">{message}</span>}
      {open && createPortal(
        <div className="modal-backdrop" role="presentation">
          <section className="modal-card deactivation-request-modal" role="dialog" aria-modal="true" aria-labelledby="deactivation-request-title">
            <h2 id="deactivation-request-title">{previousTicketId ? 'Resubmit deactivation' : 'Request vehicle deactivation'}</h2>
            <p>The vehicle will remain active until the responsible CCM approves this request.</p>
            <form className="customer-form" onSubmit={submit}>
              {error && <p className="form-alert error" role="alert">{error}</p>}
              {isProfile && <>
                {vehicles.length > 1 && <label>Vehicle
                  <select required value={selectedVehicleId} onChange={(event) => setSelectedVehicleId(event.target.value)}>
                    <option value="">Select a vehicle</option>
                    {vehicles.map((vehicle) => <option key={vehicle.id} value={vehicle.id}>
                      {[vehicle.registrationNumber, vehicle.model, vehicle.vin].filter(Boolean).join(' / ') || 'Vehicle details unavailable'}
                    </option>)}
                  </select>
                </label>}
                <div className="deactivation-request-summary">
                  <section aria-label="Customer Details">
                    <h3>Customer Details</h3>
                    <dl>
                      <div><dt>Customer name</dt><dd>{customer.name || '—'}</dd></div>
                      <div><dt>Mobile number</dt><dd>{customer.mobile || '—'}</dd></div>
                    </dl>
                  </section>
                  <section aria-label="Vehicle Details">
                    <h3>Vehicle Details</h3>
                    <dl>
                      <div><dt>Registration number</dt><dd>{selectedVehicle?.registrationNumber || '—'}</dd></div>
                      <div><dt>Model</dt><dd>{selectedVehicle?.model || '—'}</dd></div>
                      <div><dt>VIN / Chassis number</dt><dd>{selectedVehicle?.vin || '—'}</dd></div>
                    </dl>
                  </section>
                </div>
              </>}
              {!isProfile && vehicleLabel && <p className="performance-note">{vehicleLabel}</p>}
              <label>Reason for Deactivation
                <select required value={reason} onChange={(event) => setReason(event.target.value)}>
                  <option value="">Select a reason</option>
                  <option value="CAR_SOLD">Car Sold</option>
                  <option value="CAR_SCRAPPED">Car Scrapped</option>
                  <option value="OTHER">Other</option>
                </select>
              </label>
              <label>Sale date (optional)
                <input type="date" value={reportedSaleDate} onChange={(event) => setReportedSaleDate(event.target.value)} />
              </label>
              <label>Reason / Additional Details {reason === 'OTHER' ? '(required)' : '(optional)'}
                <textarea required={reason === 'OTHER'} maxLength="2000" rows="3" value={remarks} onChange={(event) => setRemarks(event.target.value)} />
              </label>
              <div className="form-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setOpen(false)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
              </div>
            </form>
          </section>
        </div>,
        document.body,
      )}
    </>
  );
}
