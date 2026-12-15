import { useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../lib/api.js';
import { EMPTY_BUYER_FORM } from '../utils/crmHelpers.js';
import BuyerTransferFields from './BuyerTransferFields.jsx';

export default function DeactivationRequestButton({ vehicleId, vehicleLabel, previousTicketId, onSubmitted, customer, vehicles }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [ownerKnown, setOwnerKnown] = useState('');
  const [reportedSaleDate, setReportedSaleDate] = useState('');
  const [remarks, setRemarks] = useState('');
  const [selectedVehicleId, setSelectedVehicleId] = useState('');
  const [buyerForm, setBuyerForm] = useState(EMPTY_BUYER_FORM);
  const [selectedBuyer, setSelectedBuyer] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const isProfile = Boolean(customer && vehicles);
  const selectedVehicle = isProfile ? vehicles.find((vehicle) => vehicle.id === selectedVehicleId) : null;
  const isKnownOwnerSale = reason === 'CAR_SOLD' && !previousTicketId && ownerKnown === 'known';

  function resetForm() {
    setReason('');
    setOwnerKnown('');
    setReportedSaleDate('');
    setRemarks('');
    setBuyerForm(EMPTY_BUYER_FORM);
    setSelectedBuyer(null);
  }

  async function submit(event) {
    event.preventDefault();
    const targetVehicleId = isProfile ? selectedVehicle?.id : vehicleId;
    if (isProfile && !selectedVehicle) {
      setError('Select the vehicle for this request.');
      return;
    }
    if (reason === 'CAR_SOLD' && !previousTicketId && !ownerKnown) {
      setError('Select whether the new owner is known or unknown.');
      return;
    }
    if (reason === 'OTHER' && !remarks.trim()) {
      setError('Reason / Additional Details is required for Other.');
      return;
    }
    if (isKnownOwnerSale) {
      const mobileDigits = String(buyerForm.mobileNumber || '').replace(/\D/g, '');
      if (!selectedBuyer && (mobileDigits.length < 7 || mobileDigits.length > 15)) {
        setError('A valid buyer mobile number (7 to 15 digits) is required.');
        return;
      }
    }

    setSaving(true);
    setError('');
    try {
      if (isKnownOwnerSale) {
        const response = await api.post('/ownership-transfers/direct', {
          vehicleId: targetVehicleId,
          ...(isProfile ? { customerId: customer.id } : {}),
          ...(selectedBuyer ? { newCustomerId: selectedBuyer.id } : {}),
          newOwner: buyerForm,
          ...(reportedSaleDate ? { effectiveDate: reportedSaleDate } : {}),
          remarks,
        });
        setMessage('Ownership transferred directly; vehicle remains active.');
        setOpen(false);
        resetForm();
        onSubmitted?.({ directTransfer: true, data: response.data });
      } else {
        const endpoint = previousTicketId
          ? `/deactivation-tickets/${encodeURIComponent(previousTicketId)}/resubmit`
          : '/deactivation-tickets';
        const response = await api.post(endpoint, {
          vehicleId: targetVehicleId,
          ...(isProfile ? { customerId: customer.id } : {}),
          reason,
          ...(reason === 'CAR_SOLD' ? { ownerKnown: false } : {}),
          ...(reason === 'CAR_SOLD' && reportedSaleDate ? { reportedSaleDate } : {}),
          remarks,
        });
        setMessage(`Ticket ${response.data.ticket.ticketCode} submitted.`);
        setOpen(false);
        resetForm();
        onSubmitted?.({ directTransfer: false, data: response.data });
      }
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Could not submit the request.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={isProfile ? 'danger-btn customer-profile-deactivation-btn' : 'outline-btn'}
        disabled={isProfile ? !customer.id || !vehicles.length : !vehicleId}
        onClick={() => {
          setError('');
          setMessage('');
          resetForm();
          if (isProfile) {
            setSelectedVehicleId(
              vehicles.some((vehicle) => vehicle.id === vehicleId)
                ? vehicleId
                : vehicles.length === 1 ? vehicles[0].id : '',
            );
          }
          setOpen(true);
        }}
      >
        {isProfile ? 'Deactivation' : previousTicketId ? 'Resubmit request' : 'Request deactivation'}
      </button>
      {message && <span className="performance-note" role="status">{message}</span>}
      {open && createPortal(
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !saving) {
              setOpen(false);
              setError('');
            }
          }}
        >
          <section className="modal-card deactivation-request-modal" role="dialog" aria-modal="true" aria-labelledby="deactivation-request-title">
            <h2 id="deactivation-request-title">{previousTicketId ? 'Resubmit deactivation' : 'Request vehicle deactivation'}</h2>
            <p>
              {isKnownOwnerSale
                ? 'Known-owner sales transfer the existing vehicle directly to the buyer while preserving CCM/CRE allocations and service lifecycle.'
                : 'The vehicle will remain active until the responsible CCM approves this request.'}
            </p>
            <form className="customer-form" onSubmit={submit}>
              {error && <p className="form-alert error" role="alert">{error}</p>}
              {isProfile && (
                <>
                  {vehicles.length > 1 && (
                    <label>
                      Vehicle
                      <select required value={selectedVehicleId} onChange={(event) => setSelectedVehicleId(event.target.value)}>
                        <option value="">Select a vehicle</option>
                        {vehicles.map((vehicle) => (
                          <option key={vehicle.id} value={vehicle.id}>
                            {[vehicle.registrationNumber, vehicle.model, vehicle.vin].filter(Boolean).join(' / ') || 'Vehicle details unavailable'}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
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
                </>
              )}
              {!isProfile && vehicleLabel && <p className="performance-note">{vehicleLabel}</p>}

              <label>
                Reason for Deactivation
                <select
                  required
                  value={reason}
                  onChange={(event) => {
                    const nextReason = event.target.value;
                    setReason(nextReason);
                    if (nextReason !== 'CAR_SOLD') {
                      setOwnerKnown('');
                      setReportedSaleDate('');
                      setBuyerForm(EMPTY_BUYER_FORM);
                      setSelectedBuyer(null);
                    }
                  }}
                >
                  <option value="">Select a reason</option>
                  <option value="CAR_SOLD">Car Sold</option>
                  <option value="CAR_SCRAPPED">Car Scrapped</option>
                  <option value="OTHER">Other</option>
                </select>
              </label>

              {reason === 'CAR_SOLD' && !previousTicketId && (
                <>
                  <fieldset className="full-width-field next-action">
                    <legend>Is the new owner known?</legend>
                    <label className={`radio-option ${ownerKnown === 'known' ? 'selected' : ''}`}>
                      <input
                        type="radio"
                        name="ownerKnown"
                        value="known"
                        checked={ownerKnown === 'known'}
                        onChange={() => setOwnerKnown('known')}
                      />
                      <span>New owner is known.</span>
                    </label>
                    <label className={`radio-option ${ownerKnown === 'unknown' ? 'selected' : ''}`}>
                      <input
                        type="radio"
                        name="ownerKnown"
                        value="unknown"
                        checked={ownerKnown === 'unknown'}
                        onChange={() => {
                          setOwnerKnown('unknown');
                          setSelectedBuyer(null);
                          setBuyerForm(EMPTY_BUYER_FORM);
                        }}
                      />
                      <span>New owner is unknown.</span>
                    </label>
                  </fieldset>

                  <label>
                    Sale / Transfer Date (optional)
                    <input
                      type="date"
                      value={reportedSaleDate}
                      onChange={(event) => setReportedSaleDate(event.target.value)}
                    />
                  </label>
                </>
              )}

              {isKnownOwnerSale && (
                <BuyerTransferFields
                  buyerForm={buyerForm}
                  setBuyerForm={setBuyerForm}
                  selectedCustomer={selectedBuyer}
                  onSelectCustomer={setSelectedBuyer}
                  excludeCustomerId={customer?.id || null}
                />
              )}

              <label>
                Reason / Additional Details {reason === 'OTHER' ? '(required)' : '(optional)'}
                <textarea
                  required={reason === 'OTHER'}
                  maxLength="2000"
                  rows="3"
                  value={remarks}
                  onChange={(event) => setRemarks(event.target.value)}
                />
              </label>

              <div className="form-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setOpen(false)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}>
                  {saving ? 'Saving…' : isKnownOwnerSale ? 'Transfer ownership' : 'Save'}
                </button>
              </div>
            </form>
          </section>
        </div>,
        document.body,
      )}
    </>
  );
}
