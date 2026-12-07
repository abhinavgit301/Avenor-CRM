import { useEffect, useState } from 'react';
import api from '../../lib/api.js';
import DeactivationRequestButton from '../DeactivationRequestButton.jsx';

const tabs = ['Accepted', 'Pending', 'Rejected', 'All'];
const initialFilters = Object.fromEntries(tabs.map((tab) => [tab, { search: '', page: 0 }]));
const dateText = (value) => value ? new Date(value).toLocaleString() : '—';

export default function DeactivationPage({ role, onChanged }) {
  const [tab, setTab] = useState('Pending');
  const [filters, setFilters] = useState(initialFilters);
  const [result, setResult] = useState({ tickets: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [detailError, setDetailError] = useState('');
  const [remarks, setRemarks] = useState('');
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);
  const { search, page } = filters[tab];

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setLoading(true);
      setError('');
      try {
        const response = await api.get('/deactivation-tickets', {
          params: { status: tab === 'All' ? '' : tab.toUpperCase(), search, limit: 20, offset: page * 20 },
          signal: controller.signal,
        });
        if (response.data.total > 0 && page * 20 >= response.data.total) {
          setFilters((current) => ({ ...current, [tab]: { ...current[tab], page: Math.ceil(response.data.total / 20) - 1 } }));
        } else {
          setResult(response.data);
        }
      } catch (requestError) {
        if (requestError.code !== 'ERR_CANCELED') setError(requestError.response?.data?.message || 'Could not load tickets.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [tab, search, page, version]);

  async function openTicket(ticket) {
    setSelected(null);
    setRemarks('');
    setDetailError('');
    try {
      const response = await api.get(`/deactivation-tickets/${encodeURIComponent(ticket.id)}`);
      setSelected(response.data.ticket);
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Could not load ticket details.');
    }
  }

  async function decide(decision) {
    setSaving(true);
    setDetailError('');
    try {
      await api.post(`/deactivation-tickets/${encodeURIComponent(selected.id)}/decision`, {
        decision, rejectionRemarks: remarks,
      });
      setSelected(null);
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setDetailError(requestError.response?.data?.message || 'Could not update the ticket.');
    } finally {
      setSaving(false);
    }
  }

  const pages = Math.ceil(result.total / 20);
  const updateFilter = (changes) => setFilters((current) => ({ ...current, [tab]: { ...current[tab], ...changes } }));
  return (
    <section className="panel">
      <div className="customer-profile-tabs" role="tablist" aria-label="Deactivation tickets">
        {tabs.map((name) => <button key={name} type="button" role="tab" aria-selected={tab === name}
          className={`customer-profile-tab ${tab === name ? 'active' : ''}`}
          onClick={() => { setTab(name); setSelected(null); setResult({ tickets: [], total: 0 }); }}>{name}</button>)}
      </div>
      <label>Search ticket ID, registration or customer
        <input value={search} maxLength="200" onChange={(event) => updateFilter({ search: event.target.value, page: 0 })} />
      </label>
      {error && <p className="form-alert error" role="alert">{error}</p>}
      {loading && <p role="status">Loading tickets…</p>}
      <div className="table-scroll"><table>
        <thead><tr><th>Ticket</th><th>Customer</th><th>Registration</th><th>Status</th><th>Submitted</th><th /></tr></thead>
        <tbody>
          {result.tickets.map((ticket) => <tr key={ticket.id}>
            <td>{ticket.ticketCode}</td><td>{ticket.customerNameSnapshot}</td><td>{ticket.registrationSnapshot || '—'}</td>
            <td>{ticket.status}</td><td>{dateText(ticket.createdAt)}</td>
            <td><button type="button" className="outline-btn compact-btn" onClick={() => openTicket(ticket)}>View</button></td>
          </tr>)}
          {!loading && !result.tickets.length && <tr><td colSpan="6" className="empty-state">No tickets found.</td></tr>}
        </tbody>
      </table></div>
      <div className="form-actions">
        <button type="button" className="outline-btn" disabled={loading || page === 0} onClick={() => updateFilter({ page: page - 1 })}>Previous</button>
        <span>Page {pages ? page + 1 : 0} of {pages}</span>
        <button type="button" className="outline-btn" disabled={loading || !result.hasMore} onClick={() => updateFilter({ page: page + 1 })}>Next</button>
      </div>
      {selected && <section className="panel" aria-label="Ticket details">
        <div className="panel-header"><h3>{selected.ticketCode}</h3><button type="button" className="outline-btn" onClick={() => setSelected(null)}>Close</button></div>
        {detailError && <p className="form-alert error" role="alert">{detailError}</p>}
        <dl className="master-detail-grid">
          {[
            ['Customer', selected.customerNameSnapshot], ['Mobile', selected.customerMobileSnapshot],
            ['Registration', selected.registrationSnapshot], ['VIN', selected.vinSnapshot],
            ['Raised by', selected.createdByNameSnapshot], ['Submitted CCM', selected.submittedCcmId],
            ['Reason', selected.reason === 'CAR_SOLD' ? 'Car Sold' : 'Other'],
            ['Reported sale date', selected.reportedSaleDate?.slice(0, 10)], ['CRE remarks', selected.remarks],
            ['Submitted', dateText(selected.createdAt)], ['Status', selected.status],
            ['Decision by', selected.decisionByNameSnapshot], ['Decision time', selected.decisionAt ? dateText(selected.decisionAt) : null],
            ['Rejection remarks', selected.rejectionRemarks], ['Previous ticket', selected.previousTicket?.ticketCode],
          ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || '—'}</dd></div>)}
        </dl>
        {role === 'CCM' && selected.status === 'PENDING' && <>
          <label>Rejection remarks (required to reject)
            <textarea maxLength="2000" rows="3" value={remarks} onChange={(event) => setRemarks(event.target.value)} />
          </label>
          <div className="form-actions">
            <button type="button" className="outline-btn" disabled={saving || !remarks.trim()} onClick={() => decide('REJECTED')}>Reject</button>
            <button type="button" className="primary-btn" disabled={saving} onClick={() => decide('ACCEPTED')}>Approve</button>
          </div>
        </>}
        {role === 'CRE' && selected.status === 'REJECTED' && <DeactivationRequestButton
          vehicleId={selected.vehicleId} vehicleLabel={selected.registrationSnapshot || selected.vinSnapshot}
          previousTicketId={selected.id} onSubmitted={() => { setSelected(null); setVersion((value) => value + 1); }} />}
      </section>}
    </section>
  );
}
