import { useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../lib/api.js';

export default function DeactivationRequestButton({ vehicleId, vehicleLabel, previousTicketId, onSubmitted }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('CAR_SOLD');
  const [remarks, setRemarks] = useState('');
  const [reportedSaleDate, setReportedSaleDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const endpoint = previousTicketId
        ? `/deactivation-tickets/${encodeURIComponent(previousTicketId)}/resubmit`
        : '/deactivation-tickets';
      const response = await api.post(endpoint, { vehicleId, reason, remarks, reportedSaleDate });
      setMessage(`Ticket ${response.data.ticket.ticketCode} submitted.`);
      setOpen(false);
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
      <button type="button" className="outline-btn" disabled={!vehicleId} onClick={() => { setError(''); setMessage(''); setOpen(true); }}>
        {previousTicketId ? 'Resubmit request' : 'Request deactivation'}
      </button>
      {message && <span className="performance-note" role="status">{message}</span>}
      {open && createPortal(
        <div className="modal-backdrop" role="presentation">
          <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="deactivation-request-title">
            <h2 id="deactivation-request-title">{previousTicketId ? 'Resubmit deactivation' : 'Request vehicle deactivation'}</h2>
            <p>{vehicleLabel || 'Selected vehicle'} will remain active until the responsible CCM approves this request.</p>
            <form className="customer-form" onSubmit={submit}>
              {error && <p className="form-alert error" role="alert">{error}</p>}
              <label>Reason
                <select value={reason} onChange={(event) => setReason(event.target.value)}>
                  <option value="CAR_SOLD">Car Sold</option>
                  <option value="OTHER">Other</option>
                </select>
              </label>
              <label>Sale date (optional)
                <input type="date" value={reportedSaleDate} onChange={(event) => setReportedSaleDate(event.target.value)} />
              </label>
              <label>Remarks {reason === 'OTHER' ? '(required)' : '(optional)'}
                <textarea required={reason === 'OTHER'} maxLength="2000" rows="3" value={remarks} onChange={(event) => setRemarks(event.target.value)} />
              </label>
              <div className="form-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setOpen(false)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}>{saving ? 'Submitting…' : 'Submit ticket'}</button>
              </div>
            </form>
          </section>
        </div>,
        document.body,
      )}
    </>
  );
}
