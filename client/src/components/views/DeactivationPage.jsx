import { useEffect, useState } from 'react';
import { ClipboardList, Search, X } from 'lucide-react';
import api from '../../lib/api.js';
import DeactivationRequestButton from '../DeactivationRequestButton.jsx';

const tabs = ['Accepted', 'Pending', 'Rejected', 'All'];
const initialFilters = Object.fromEntries(tabs.map((tab) => [tab, { search: '', page: 0 }]));
const dateText = (value) => value ? new Date(value).toLocaleString() : '—';

export default function DeactivationPage({ role, onChanged, openCustomerProfile }) {
  const [tab, setTab] = useState('Pending');
  const [filters, setFilters] = useState(initialFilters);
  const [result, setResult] = useState({ tickets: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [detailError, setDetailError] = useState('');
  const [remarks, setRemarks] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingTicket, setDeletingTicket] = useState(null);
  const [deleteError, setDeleteError] = useState('');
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

  async function deleteTicket(ticket) {
    setSaving(true);
    setDeleteError('');
    try {
      await api.delete(`/deactivation-tickets/${encodeURIComponent(ticket.id)}`);
      setDeletingTicket(null);
      setSelected((current) => current?.id === ticket.id ? null : current);
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setDeleteError(requestError.response?.data?.message || 'Could not delete the ticket.');
    } finally {
      setSaving(false);
    }
  }

  const pages = Math.ceil(result.total / 20);
  const updateFilter = (changes) => {
    setLoading(true);
    setError('');
    setFilters((current) => ({ ...current, [tab]: { ...current[tab], ...changes } }));
  };
  return (
    <section className="panel deactivation-panel">
      <div className="deactivation-intro">
        <div>
          <h3>Deactivation requests</h3>
          <p>Track and review vehicle deactivation requests.</p>
        </div>
      </div>
      <div className="customer-profile-tabs deactivation-tabs" role="tablist" aria-label="Deactivation tickets">
        {tabs.map((name) => <button key={name} type="button" role="tab" aria-selected={tab === name}
          className={`customer-profile-tab ${tab === name ? 'active' : ''}`}
          onClick={() => {
            if (name === tab) return;
            setLoading(true);
            setError('');
            setTab(name);
            setSelected(null);
            setResult({ tickets: [], total: 0 });
          }}>{name}</button>)}
      </div>
      <div className="deactivation-toolbar">
        <div className="deactivation-search">
          <label htmlFor="deactivation-search">Search ticket ID, registration or customer</label>
          <span className="deactivation-search-field">
            <Search size={18} aria-hidden="true" />
            <input id="deactivation-search" type="search" value={search} maxLength="200" placeholder="Search requests"
              onChange={(event) => updateFilter({ search: event.target.value, page: 0 })} />
            {search && <button type="button" className="deactivation-clear-search" aria-label="Clear search input"
              onClick={() => updateFilter({ search: '', page: 0 })}><X size={16} aria-hidden="true" /></button>}
          </span>
        </div>
        {!loading && !error && <p className="deactivation-count" aria-live="polite">
          {result.total} {result.total === 1 ? 'request' : 'requests'}
        </p>}
      </div>
      {error && <p className="form-alert error" role="alert">{error}</p>}
      {loading && <p className="deactivation-loading" role="status">Loading tickets…</p>}
      {result.tickets.length > 0 && <div className="table-scroll deactivation-table"><table>
        <thead><tr><th>Ticket</th><th>Customer</th><th>Registration</th><th>VIN</th><th>Status</th><th>Submitted</th><th>Actions</th></tr></thead>
        <tbody>
          {result.tickets.map((ticket) => <tr key={ticket.id}>
            <td className="deactivation-ticket-code"><button type="button" className="text-link deactivation-ticket-link"
              aria-label={`Open ticket ${ticket.ticketCode}`} onClick={() => openTicket(ticket)}>{ticket.ticketCode}</button></td>
            <td><button type="button" className="text-link"
              aria-label={`Open customer profile for ${ticket.customerNameSnapshot}`}
              onClick={() => openCustomerProfile?.({ customerId: ticket.customerId, vehicleId: ticket.vehicleId }, ticket)}>
              {ticket.customerNameSnapshot}
            </button></td>
            <td>{ticket.registrationSnapshot || '—'}</td><td>{ticket.vinSnapshot || '—'}</td>
            <td><span className={`deactivation-status deactivation-status-${ticket.status.toLowerCase()}`}>{ticket.status}</span></td><td>{dateText(ticket.createdAt)}</td>
            <td>{role === 'CRE' && ticket.status === 'PENDING' && <button type="button" className="danger-btn compact-btn"
              aria-label={`Delete request ${ticket.ticketCode}`} disabled={saving}
              onClick={() => { setDeleteError(''); setDeletingTicket(ticket); }}>Delete request</button>}</td>
          </tr>)}
        </tbody>
      </table></div>}
      {!loading && !error && !result.tickets.length && <div className="deactivation-empty">
        <span className="deactivation-empty-icon"><ClipboardList size={23} aria-hidden="true" /></span>
        <h4>{search ? 'No matching requests' : `No ${tab === 'All' ? '' : `${tab.toLowerCase()} `}requests yet`}</h4>
        <p>{search ? 'Try a different ticket ID, registration or customer name.' : 'Requests will appear here when they are available.'}</p>
        {search && <button type="button" className="text-link" onClick={() => updateFilter({ search: '', page: 0 })}>Clear search</button>}
      </div>}
      <div className="deactivation-pagination">
        <span className="deactivation-pagination-summary">
          {!loading && !error && result.total > 0
            ? `Showing ${page * 20 + 1}–${Math.min(page * 20 + result.tickets.length, result.total)} of ${result.total}`
            : ''}
        </span>
        <div className="deactivation-pagination-controls">
          <button type="button" className="outline-btn" disabled={loading || page === 0} onClick={() => updateFilter({ page: page - 1 })}>Previous</button>
          <span>{pages ? `Page ${page + 1} of ${pages}` : 'No pages'}</span>
          <button type="button" className="outline-btn" disabled={loading || !result.hasMore} onClick={() => updateFilter({ page: page + 1 })}>Next</button>
        </div>
      </div>
      {selected && <section className="panel deactivation-details" aria-label="Ticket details">
        <div className="panel-header"><h3>{selected.ticketCode}</h3><button type="button" className="outline-btn" onClick={() => setSelected(null)}>Close</button></div>
        {detailError && <p className="form-alert error" role="alert">{detailError}</p>}
        <dl className="master-detail-grid">
          {[
            ['Customer', selected.customerNameSnapshot], ['Mobile', selected.customerMobileSnapshot],
            ['Registration', selected.registrationSnapshot], ['VIN', selected.vinSnapshot],
            ['Raised by', selected.createdByNameSnapshot], ['Submitted CCM', selected.submittedCcmId],
            ['Reason', { CAR_SOLD: 'Car Sold', CAR_SCRAPPED: 'Car Scrapped', OTHER: 'Other' }[selected.reason] || selected.reason],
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
      {deletingTicket && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="delete-deactivation-title">
        <div className="modal-card">
          <h3 id="delete-deactivation-title">Delete deactivation request?</h3>
          <p>Delete {deletingTicket.ticketCode}? Deleting the request does not deactivate the vehicle. This cannot be undone.</p>
          {deleteError && <p className="form-alert error" role="alert">{deleteError}</p>}
          <div className="form-actions">
            <button type="button" className="outline-btn" disabled={saving} onClick={() => setDeletingTicket(null)}>Cancel</button>
            <button type="button" className="danger-btn" disabled={saving} onClick={() => deleteTicket(deletingTicket)}>
              {saving ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </div>
      </div>}
    </section>
  );
}
