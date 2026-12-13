import { useEffect, useState } from 'react';
import api from '../lib/api.js';

export default function BuyerTransferFields({
  buyerForm,
  setBuyerForm,
  selectedCustomer,
  onSelectCustomer,
  excludeCustomerId = null,
}) {
  const [lookupState, setLookupState] = useState({ matches: [], loading: false, error: '', queriedDigits: '' });
  const mobileDigits = String(buyerForm.mobileNumber || '').replace(/\D/g, '');
  const canLookup = !selectedCustomer && mobileDigits.length >= 7 && mobileDigits.length <= 15;

  useEffect(() => {
    if (!canLookup) return undefined;

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLookupState((prev) => ({ ...prev, loading: true, error: '' }));
      try {
        const response = await api.get('/deactivation-tickets/customers/by-mobile', {
          params: {
            mobile: buyerForm.mobileNumber,
            ...(excludeCustomerId ? { excludeCustomerId } : {}),
          },
          signal: controller.signal,
        });
        setLookupState({
          matches: response.data?.customers || [],
          loading: false,
          error: '',
          queriedDigits: mobileDigits,
        });
      } catch (error) {
        if (error.code !== 'ERR_CANCELED') {
          setLookupState({
            matches: [],
            loading: false,
            error: error.response?.data?.message || 'Could not search existing customers.',
            queriedDigits: mobileDigits,
          });
        }
      }
    }, 300);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canLookup, buyerForm.mobileNumber, mobileDigits, excludeCustomerId]);

  const matches = canLookup && lookupState.queriedDigits === mobileDigits ? lookupState.matches : [];
  const lookupLoading = canLookup && lookupState.loading;
  const lookupError = canLookup ? lookupState.error : '';

  const selectExistingCustomer = (customer) => {
    onSelectCustomer(customer);
    setBuyerForm({
      fullName: customer.fullName || '',
      mobileNumber: customer.mobileNumber || buyerForm.mobileNumber || '',
      email: customer.email || '',
      address: customer.address || '',
      city: customer.city || '',
      pin: customer.pin || '',
    });
    setLookupState({ matches: [], loading: false, error: '', queriedDigits: '' });
  };

  return (
    <div className="buyer-transfer-fields">
      {selectedCustomer && (
        <div className="form-alert info" role="status" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <span>
            Selected existing customer: <strong>{selectedCustomer.fullName || selectedCustomer.mobileNumber}</strong> ({selectedCustomer.mobileNumber})
          </span>
          <button
            type="button"
            className="outline-btn compact-btn"
            onClick={() => onSelectCustomer(null)}
          >
            Change / Create New
          </button>
        </div>
      )}

      <div className="form-grid">
        <label>
          Mobile Number (required)
          <input
            required
            type="tel"
            inputMode="tel"
            maxLength="50"
            value={buyerForm.mobileNumber}
            onChange={(event) => {
              if (selectedCustomer) onSelectCustomer(null);
              setBuyerForm({ ...buyerForm, mobileNumber: event.target.value });
            }}
            placeholder="Enter 10-digit buyer mobile"
          />
        </label>
        <label>
          Customer Name (optional)
          <input
            maxLength="200"
            value={buyerForm.fullName}
            onChange={(event) => setBuyerForm({ ...buyerForm, fullName: event.target.value })}
            placeholder="Optional"
          />
        </label>
        <label>
          Email (optional)
          <input
            type="email"
            maxLength="254"
            value={buyerForm.email}
            onChange={(event) => setBuyerForm({ ...buyerForm, email: event.target.value })}
            placeholder="Optional"
          />
        </label>
        <label>
          City (optional)
          <input
            maxLength="100"
            value={buyerForm.city}
            onChange={(event) => setBuyerForm({ ...buyerForm, city: event.target.value })}
            placeholder="Optional"
          />
        </label>
        <label>
          PIN Code (optional)
          <input
            maxLength="20"
            value={buyerForm.pin}
            onChange={(event) => setBuyerForm({ ...buyerForm, pin: event.target.value })}
            placeholder="Optional"
          />
        </label>
        <label className="full-width-field">
          Address (optional)
          <textarea
            rows="2"
            maxLength="500"
            value={buyerForm.address}
            onChange={(event) => setBuyerForm({ ...buyerForm, address: event.target.value })}
            placeholder="Optional"
          />
        </label>
      </div>

      {lookupLoading && <p className="performance-note" role="status">Checking existing customers for this mobile number…</p>}
      {lookupError && <p className="form-alert error" role="alert">{lookupError}</p>}
      {!selectedCustomer && matches.length > 0 && (
        <div className="panel buyer-match-list" role="region" aria-label="Matching existing customers">
          <div className="panel-header">
            <h4>Matching existing customers</h4>
            <span>Select to avoid creating duplicate records</span>
          </div>
          <ul className="stack-list">
            {matches.map((customer) => (
              <li key={customer.id}>
                <div>
                  <strong>{customer.fullName || 'Unnamed customer'}</strong>
                  <small>{[customer.mobileNumber, customer.city, customer.email].filter(Boolean).join(' · ')}</small>
                </div>
                <button
                  type="button"
                  className="outline-btn compact-btn"
                  onClick={() => selectExistingCustomer(customer)}
                >
                  Select customer
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
