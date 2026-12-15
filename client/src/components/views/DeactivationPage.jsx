import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardList, Search, X } from 'lucide-react';
import api from '../../lib/api.js';
import { EMPTY_BUYER_FORM, formatDate } from '../../utils/crmHelpers.js';
import DeactivationRequestButton from '../DeactivationRequestButton.jsx';
import BuyerTransferFields from '../BuyerTransferFields.jsx';

const tabs = ['Accepted', 'Pending', 'Rejected', 'Waiting List', 'All'];
const initialFilters = Object.fromEntries(tabs.map((tab) => [tab, { search: '', page: 0 }]));
const dateText = (value) => value ? new Date(value).toLocaleString() : '—';
const reasonLabels = { CAR_SOLD: 'Car Sold', CAR_SCRAPPED: 'Car Scrapped', OTHER: 'Other' };

function TicketDetailsModal({ ticket, onClose }) {
  const dialogRef = useRef(null);
  const backdropPress = useRef(false);
  useEffect(() => {
    if (!dialogRef.current.open) dialogRef.current.showModal();
  }, []);

  const isBackdrop = (event) => {
    if (event.target !== event.currentTarget) return false;
    const bounds = event.currentTarget.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom;
  };

  return createPortal(
    <dialog ref={dialogRef} className="modal-card deactivation-request-modal deactivation-details-modal"
      aria-labelledby="deactivation-details-title" onClose={onClose}
      onPointerDown={(event) => { backdropPress.current = isBackdrop(event); }}
      onClick={(event) => {
        if (backdropPress.current && isBackdrop(event)) event.currentTarget.close();
        backdropPress.current = false;
      }}>
      <h2 id="deactivation-details-title">Deactivation request · {ticket.ticketCode}</h2>
      <div className="deactivation-request-summary">
        <section aria-label="Customer Details">
          <h3>Customer Details</h3>
          <dl>
            <div><dt>Customer name</dt><dd>{ticket.customerNameSnapshot || '—'}</dd></div>
            <div><dt>Mobile number</dt><dd>{ticket.customerMobileSnapshot || '—'}</dd></div>
          </dl>
        </section>
        <section aria-label="Vehicle Details">
          <h3>Vehicle Details</h3>
          <dl>
            <div><dt>Registration number</dt><dd>{ticket.registrationSnapshot || '—'}</dd></div>
            <div><dt>VIN / Chassis number</dt><dd>{ticket.vinSnapshot || '—'}</dd></div>
          </dl>
        </section>
        <section className="deactivation-details-request" aria-label="Request Details">
          <h3>Request Details</h3>
          <dl>
            <div><dt>Reason for Deactivation</dt><dd>{reasonLabels[ticket.reason] || ticket.reason || '—'}</dd></div>
            <div><dt>Reason / Additional Details</dt><dd className="deactivation-detail-remarks">{ticket.remarks || '—'}</dd></div>
            <div><dt>Status</dt><dd>{ticket.status}</dd></div>
            {ticket.transferStatus && ticket.transferStatus !== 'NOT_APPLICABLE' && (
              <div><dt>Transfer status</dt><dd>{ticket.transferStatus}</dd></div>
            )}
            {(ticket.effectiveDate || ticket.reportedSaleDate) && (
              <div><dt>Sale / effective date</dt><dd>{formatDate(ticket.effectiveDate || ticket.reportedSaleDate)}</dd></div>
            )}
            <div><dt>Submitted by</dt><dd>{ticket.createdByNameSnapshot || '—'}</dd></div>
            {ticket.status === 'REJECTED' && <div><dt>Rejection remarks</dt><dd className="deactivation-detail-remarks">{ticket.rejectionRemarks || '—'}</dd></div>}
            {ticket.reversedAt && <div><dt>Correction / reversal reason</dt><dd className="deactivation-detail-remarks">{ticket.correctionReason || 'Reversed'}</dd></div>}
          </dl>
        </section>
      </div>
      <div className="form-actions">
        <button type="button" className="outline-btn" onClick={() => dialogRef.current.close()}>Close</button>
      </div>
    </dialog>,
    document.body,
  );
}

export default function DeactivationPage({ role, onChanged, openCustomerProfile }) {
  const [tab, setTab] = useState('Pending');
  const [filters, setFilters] = useState(initialFilters);
  const [result, setResult] = useState({ tickets: [], total: 0, page: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [detailsTicket, setDetailsTicket] = useState(null);
  const [rejectingTicket, setRejectingTicket] = useState(null);
  const [decisionError, setDecisionError] = useState('');
  const [remarks, setRemarks] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingTicket, setDeletingTicket] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const [completingTicket, setCompletingTicket] = useState(null);
  const [buyerForm, setBuyerForm] = useState(EMPTY_BUYER_FORM);
  const [selectedBuyer, setSelectedBuyer] = useState(null);
  const [completeEffectiveDate, setCompleteEffectiveDate] = useState('');
  const [completeRemarks, setCompleteRemarks] = useState('');
  const [completeCreId, setCompleteCreId] = useState('');
  const [teamCres, setTeamCres] = useState([]);
  const [teams, setTeams] = useState([]);
  const [selectedCcmId, setSelectedCcmId] = useState('');
  const [completeError, setCompleteError] = useState('');
  const [reversingTicket, setReversingTicket] = useState(null);
  const [correctionReason, setCorrectionReason] = useState('');
  const [reverseError, setReverseError] = useState('');
  const [waitingSource, setWaitingSource] = useState('CRE_SUBMITTED');
  const [roStatusFilter, setRoStatusFilter] = useState('PENDING');
  const [rejectingRoTicket, setRejectingRoTicket] = useState(null);
  const [roRejectRemarks, setRoRejectRemarks] = useState('');
  const [roActionError, setRoActionError] = useState('');
  const [version, setVersion] = useState(0);
  const { search, page } = filters[tab];

  useEffect(() => {
    if (!['CCM', 'GM'].includes(role)) return undefined;
    let ignore = false;
    api.get('/teams')
      .then((response) => {
        if (ignore) return;
        const teamList = response.data?.teams || [];
        const ccmList = response.data?.ccms || teamList;
        if (role === 'CCM') setTeamCres(teamList[0]?.cres || []);
        if (role === 'GM') setTeams(ccmList);
      })
      .catch(() => {
        if (ignore) return;
        if (role === 'CCM') setTeamCres([]);
        if (role === 'GM') setTeams([]);
      });
    return () => { ignore = true; };
  }, [role]);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setLoading(true);
      setError('');
      try {
        const isWaitingList = tab === 'Waiting List';
        const response = await api.get(
          isWaitingList ? '/deactivation-tickets/waiting-list' : '/deactivation-tickets',
          {
            params: isWaitingList
              ? {
                search,
                limit: 20,
                offset: page * 20,
                source: waitingSource,
                ...(waitingSource === 'RO_IMPORT' ? { transferStatus: roStatusFilter } : {}),
                ...(role === 'GM' && selectedCcmId ? { ccmId: selectedCcmId } : {}),
              }
              : {
                status: tab === 'All' ? '' : tab.toUpperCase(),
                search,
                limit: 20,
                offset: page * 20,
                ...(role === 'GM' && selectedCcmId ? { ccmId: selectedCcmId } : {}),
              },
            signal: controller.signal,
          },
        );
        if (response.data.total > 0 && page * 20 >= response.data.total) {
          setFilters((current) => ({ ...current, [tab]: { ...current[tab], page: Math.ceil(response.data.total / 20) - 1 } }));
        } else {
          setResult({ ...response.data, page });
        }
      } catch (requestError) {
        if (requestError.code !== 'ERR_CANCELED') setError(requestError.response?.data?.message || 'Could not load tickets.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [tab, search, page, version, waitingSource, roStatusFilter, role, selectedCcmId]);

  async function confirmRoCandidate(ticket) {
    setSaving(true);
    setError('');
    try {
      await api.post(
        `/deactivation-tickets/${encodeURIComponent(ticket.id)}/confirm-ro-transfer`,
        {},
        { headers: { 'Idempotency-Key': `ro-confirm-${ticket.id}` } },
      );
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setError(requestError.response?.data?.message || 'Could not confirm RO-import ownership.');
    } finally {
      setSaving(false);
    }
  }

  async function submitRoReject(event) {
    event.preventDefault();
    if (!rejectingRoTicket) return;
    setSaving(true);
    setRoActionError('');
    try {
      await api.post(`/deactivation-tickets/${encodeURIComponent(rejectingRoTicket.id)}/reject-ro-transfer`, {
        rejectionRemarks: roRejectRemarks,
      });
      setRejectingRoTicket(null);
      setRoRejectRemarks('');
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setRoActionError(requestError.response?.data?.message || 'Could not reject RO-import ownership.');
    } finally {
      setSaving(false);
    }
  }

  async function decide(ticket, decision) {
    setSaving(true);
    setDecisionError('');
    try {
      await api.post(`/deactivation-tickets/${encodeURIComponent(ticket.id)}/decision`, {
        decision, rejectionRemarks: remarks,
      });
      setRejectingTicket(null);
      setRemarks('');
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      const message = requestError.response?.data?.message || 'Could not update the ticket.';
      if (decision === 'REJECTED') setDecisionError(message);
      else setError(message);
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
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setDeleteError(requestError.response?.data?.message || 'Could not delete the ticket.');
    } finally {
      setSaving(false);
    }
  }

  function openCompleteModal(ticket) {
    setCompletingTicket(ticket);
    setBuyerForm(EMPTY_BUYER_FORM);
    setSelectedBuyer(null);
    setCompleteEffectiveDate(ticket.effectiveDate ? String(ticket.effectiveDate).slice(0, 10) : '');
    setCompleteRemarks('');
    setCompleteCreId('');
    setCompleteError('');
  }

  async function submitCompleteTransfer(event) {
    event.preventDefault();
    if (!completingTicket) return;
    const mobileDigits = String(buyerForm.mobileNumber || '').replace(/\D/g, '');
    if (!selectedBuyer && (mobileDigits.length < 7 || mobileDigits.length > 15)) {
      setCompleteError('A valid buyer mobile number (7 to 15 digits) is required.');
      return;
    }
    setSaving(true);
    setCompleteError('');
    try {
      await api.post(`/deactivation-tickets/${encodeURIComponent(completingTicket.id)}/complete-transfer`, {
        ...(selectedBuyer ? { newCustomerId: selectedBuyer.id } : {}),
        newOwner: buyerForm,
        ...(completeEffectiveDate ? { effectiveDate: completeEffectiveDate } : {}),
        ...(completeRemarks ? { remarks: completeRemarks } : {}),
        ...(completeCreId && role === 'CCM' ? { creId: completeCreId } : {}),
      });
      setCompletingTicket(null);
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setCompleteError(requestError.response?.data?.message || 'Could not complete ownership transfer.');
    } finally {
      setSaving(false);
    }
  }

  async function submitReverse(event) {
    event.preventDefault();
    if (!reversingTicket) return;
    setSaving(true);
    setReverseError('');
    try {
      await api.post(`/deactivation-tickets/${encodeURIComponent(reversingTicket.id)}/reverse`, {
        correctionReason,
      });
      setReversingTicket(null);
      setCorrectionReason('');
      setVersion((value) => value + 1);
      onChanged?.();
    } catch (requestError) {
      setReverseError(requestError.response?.data?.message || 'Could not reverse deactivation.');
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
            setRejectingTicket(null);
            setResult({ tickets: [], total: 0, page: 0 });
          }}>{name}</button>)}
      </div>
      <div className="deactivation-toolbar">
        <div className="deactivation-toolbar-controls">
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
          {role === 'GM' && (
            <div className="deactivation-team-filter">
              <label htmlFor="deactivation-team-filter">Team / CCM</label>
              <select
                id="deactivation-team-filter"
                aria-label="Filter deactivation requests by team"
                value={selectedCcmId}
                onChange={(event) => {
                  setSelectedCcmId(event.target.value);
                  updateFilter({ page: 0 });
                }}
              >
                <option value="">All teams</option>
                {teams.map((team) => (
                  <option key={team.ccmId} value={team.ccmId}>
                    {team.name}{team.dealerCode ? ` · ${team.dealerCode}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        {!loading && !error && <p className="deactivation-count" aria-live="polite">
          {result.total} {result.total === 1 ? 'request' : 'requests'}
        </p>}
      </div>
      {tab === 'Waiting List' && (
        <div className="deactivation-waiting-bar">
          <div className="deactivation-subtabs" role="tablist" aria-label="Ownership pending queues">
            <button type="button" role="tab" aria-selected={waitingSource === 'CRE_SUBMITTED'}
              className={`deactivation-subtab ${waitingSource === 'CRE_SUBMITTED' ? 'active' : ''}`}
              onClick={() => { setWaitingSource('CRE_SUBMITTED'); updateFilter({ page: 0 }); }}>
              CRE-Submitted Updates
            </button>
            <button type="button" role="tab" aria-selected={waitingSource === 'RO_IMPORT'}
              className={`deactivation-subtab ${waitingSource === 'RO_IMPORT' ? 'active' : ''}`}
              onClick={() => { setWaitingSource('RO_IMPORT'); updateFilter({ page: 0 }); }}>
              RO-Import Updates
            </button>
          </div>
          {waitingSource === 'RO_IMPORT' && (
            <div className="deactivation-status-filter">
              <label htmlFor="ro-import-status-filter">Status</label>
              <select id="ro-import-status-filter" aria-label="RO import status filter" value={roStatusFilter}
                onChange={(event) => { setRoStatusFilter(event.target.value); updateFilter({ page: 0 }); }}>
                <option value="PENDING">Pending</option>
                <option value="CONFIRMED">Confirmed</option>
                <option value="REJECTED">Rejected</option>
                <option value="ALL">All</option>
              </select>
            </div>
          )}
        </div>
      )}
      {error && <p className="form-alert error" role="alert">{error}</p>}
      {loading && <p className="deactivation-loading" role="status">Loading tickets…</p>}
      {result.tickets.length > 0 && tab === 'Waiting List' && waitingSource === 'CRE_SUBMITTED' && <div className="table-scroll deactivation-table"><table>
        <thead>
          <tr>
            <th className="serial-number" scope="col">S.No.</th>
            <th>Ticket number</th>
            <th>Registration number</th>
            <th>VIN</th>
            <th>Previous customer</th>
            <th>Previous CCM</th>
            <th>Submitted by CRE</th>
            <th>Accepted date</th>
            <th>Sale date</th>
            <th>Transfer status</th>
            {role !== 'GM' && <th>Action</th>}
          </tr>
        </thead>
        <tbody>
          {result.tickets.map((ticket, index) => <tr key={ticket.id}>
            <td className="serial-number">{result.page * 20 + index + 1}</td>
            <td><button type="button" className="text-link deactivation-ticket-code"
              aria-label={`Open ticket ${ticket.ticketCode}`} onClick={() => setDetailsTicket(ticket)}>{ticket.ticketCode}</button></td>
            <td>{ticket.registrationSnapshot || '—'}</td>
            <td>{ticket.vinSnapshot || '—'}</td>
            <td><button type="button" className="text-link"
              aria-label={`Open customer profile for ${ticket.customerNameSnapshot}`}
              onClick={() => openCustomerProfile?.({ customerId: ticket.customerId, vehicleId: ticket.vehicleId }, ticket)}>
              {ticket.customerNameSnapshot}
            </button></td>
            <td>{ticket.submittedCcmName || ticket.submittedCcmId || '—'}</td>
            <td>{ticket.createdByNameSnapshot || '—'}</td>
            <td>{ticket.decisionAt ? formatDate(ticket.decisionAt) : '—'}</td>
            <td>{ticket.effectiveDate || ticket.reportedSaleDate ? formatDate(ticket.effectiveDate || ticket.reportedSaleDate) : '—'}</td>
            <td><span className="badge badge-blue">{ticket.transferStatus || 'PENDING'}</span></td>
            {role !== 'GM' && <td className="deactivation-actions">
              {['CRE', 'CCM'].includes(role) && ticket.transferStatus === 'PENDING' && (
                <button type="button" className="primary-btn compact-btn" disabled={saving}
                  aria-label={`Complete transfer ${ticket.ticketCode}`} onClick={() => openCompleteModal(ticket)}>Complete transfer</button>
              )}
              {role === 'CCM' && !ticket.reversedAt && (
                <button type="button" className="outline-btn compact-btn" disabled={saving}
                  aria-label={`Reverse ${ticket.ticketCode}`} onClick={() => {
                    setCorrectionReason('');
                    setReverseError('');
                    setReversingTicket(ticket);
                  }}>Reverse</button>
              )}
            </td>}
          </tr>)}
        </tbody>
      </table></div>}
      {result.tickets.length > 0 && tab === 'Waiting List' && waitingSource === 'RO_IMPORT' && <div className="table-scroll deactivation-table"><table>
        <thead>
          <tr>
            <th className="serial-number" scope="col">S.No.</th>
            <th>Pending ref</th>
            <th>Registration number</th>
            <th>VIN</th>
            <th>Existing customer</th>
            <th>Existing mobile</th>
            <th>Imported customer</th>
            <th>Imported mobile</th>
            <th>Imported email</th>
            <th>Imported address</th>
            <th>City</th>
            <th>PIN</th>
            <th>RO number</th>
            <th>Import batch</th>
            <th>Import date</th>
            <th>Status</th>
            <th>Resolution date</th>
            <th>Resolved by</th>
            {role !== 'GM' && <th>Action</th>}
          </tr>
        </thead>
        <tbody>
          {result.tickets.map((ticket, index) => {
            const resolvedAt = ticket.confirmedAt || ticket.rejectedAt;
            const resolvedBy = ticket.confirmedByNameSnapshot || ticket.rejectedByNameSnapshot;
            return (
              <tr key={ticket.id}>
                <td className="serial-number">{result.page * 20 + index + 1}</td>
                <td>{ticket.ticketCode}</td>
                <td>{ticket.registrationSnapshot || '—'}</td>
                <td>{ticket.vinSnapshot || '—'}</td>
                <td><button type="button" className="text-link"
                  onClick={() => openCustomerProfile?.({ customerId: ticket.customerId, vehicleId: ticket.vehicleId }, ticket)}>
                  {ticket.customerNameSnapshot}
                </button></td>
                <td>{ticket.customerMobileSnapshot || '—'}</td>
                <td>{ticket.importedCustomerName || '—'}</td>
                <td>{ticket.importedCustomerMobile || '—'}</td>
                <td>{ticket.importedCustomerEmail || '—'}</td>
                <td>{ticket.importedCustomerAddress || '—'}</td>
                <td>{ticket.importedCustomerCity || '—'}</td>
                <td>{ticket.importedCustomerPin || '—'}</td>
                <td>{ticket.repairOrderNo || '—'}</td>
                <td>{ticket.importBatchId || '—'}</td>
                <td>{ticket.createdAt ? formatDate(ticket.createdAt) : '—'}</td>
                <td><span className="badge badge-blue">{ticket.transferStatus || 'PENDING'}</span></td>
                <td>{resolvedAt ? formatDate(resolvedAt) : '—'}</td>
                <td>{resolvedBy || '—'}</td>
                {role !== 'GM' && <td className="deactivation-actions">
                  {['CCM', 'ADMIN'].includes(role) && ticket.transferStatus === 'PENDING' && (
                    <>
                      <button type="button" className="primary-btn compact-btn" disabled={saving}
                        onClick={() => confirmRoCandidate(ticket)}>Confirm ownership</button>
                      <button type="button" className="outline-btn compact-btn" disabled={saving}
                        onClick={() => { setRoRejectRemarks(''); setRoActionError(''); setRejectingRoTicket(ticket); }}>Reject</button>
                    </>
                  )}
                </td>}
              </tr>
            );
          })}
        </tbody>
      </table></div>}
      {result.tickets.length > 0 && tab !== 'Waiting List' && <div className="table-scroll deactivation-table"><table>
        <thead><tr><th className="serial-number" scope="col">S.No.</th><th>Ticket</th><th>Customer</th><th>Registration</th><th>VIN</th><th>Status</th><th>Submitted</th>{role !== 'GM' && <th>Actions</th>}</tr></thead>
        <tbody>
          {result.tickets.map((ticket, index) => <tr key={ticket.id}>
            <td className="serial-number">{result.page * 20 + index + 1}</td>
            <td><button type="button" className="text-link deactivation-ticket-code"
              aria-label={`Open ticket ${ticket.ticketCode}`} onClick={() => setDetailsTicket(ticket)}>{ticket.ticketCode}</button></td>
            <td><button type="button" className="text-link"
              aria-label={`Open customer profile for ${ticket.customerNameSnapshot}`}
              onClick={() => openCustomerProfile?.({ customerId: ticket.customerId, vehicleId: ticket.vehicleId }, ticket)}>
              {ticket.customerNameSnapshot}
            </button></td>
            <td>{ticket.registrationSnapshot || '—'}</td><td>{ticket.vinSnapshot || '—'}</td>
            <td><span className={`deactivation-status deactivation-status-${ticket.status.toLowerCase()}`}>{ticket.status}</span></td><td>{dateText(ticket.createdAt)}</td>
            {role !== 'GM' && <td className="deactivation-actions">
              {role === 'CCM' && ticket.status === 'PENDING' && <>
                <button type="button" className="primary-btn compact-btn" disabled={saving}
                  aria-label={`Approve ${ticket.ticketCode}`} onClick={() => decide(ticket, 'ACCEPTED')}>Approve</button>
                <button type="button" className="outline-btn compact-btn" disabled={saving}
                  aria-label={`Reject ${ticket.ticketCode}`} onClick={() => {
                    setRemarks('');
                    setDecisionError('');
                    setRejectingTicket(ticket);
                  }}>Reject</button>
              </>}
              {role === 'CRE' && ticket.status === 'REJECTED' && <DeactivationRequestButton
                vehicleId={ticket.vehicleId} vehicleLabel={ticket.registrationSnapshot || ticket.vinSnapshot}
                previousTicketId={ticket.id} onSubmitted={() => setVersion((value) => value + 1)} />}
              {role === 'CRE' && ticket.status === 'PENDING' && <button type="button" className="danger-btn compact-btn"
                aria-label={`Delete request ${ticket.ticketCode}`} disabled={saving}
                onClick={() => { setDeleteError(''); setDeletingTicket(ticket); }}>Delete request</button>}
              {role === 'CCM' && ticket.status === 'ACCEPTED' && !ticket.reversedAt && ticket.transferStatus !== 'CONFIRMED' && (
                <button type="button" className="outline-btn compact-btn" disabled={saving}
                  aria-label={`Reverse ${ticket.ticketCode}`} onClick={() => {
                    setCorrectionReason('');
                    setReverseError('');
                    setReversingTicket(ticket);
                  }}>Reverse</button>
              )}
            </td>}
          </tr>)}
        </tbody>
      </table></div>}
      {!loading && !error && !result.tickets.length && <div className="deactivation-empty">
        <span className="deactivation-empty-icon"><ClipboardList size={23} aria-hidden="true" /></span>
        <h4>
          {search
            ? 'No matching requests'
            : tab === 'Waiting List'
              ? (waitingSource === 'RO_IMPORT'
                ? `No ${roStatusFilter === 'ALL' ? '' : `${roStatusFilter.toLowerCase()} `}RO-import updates`
                : 'No CRE-submitted ownership updates')
              : `No ${tab === 'All' ? '' : `${tab.toLowerCase()} `}requests yet`}
        </h4>
        <p>
          {search
            ? 'Try a different ticket ID, registration or customer name.'
            : tab === 'Waiting List'
              ? (waitingSource === 'RO_IMPORT'
                ? 'When a repair-order import detects a different customer for an existing VIN, it will appear here for review.'
                : 'Unknown-buyer CAR_SOLD vehicles awaiting new owner details will appear here.')
              : 'Requests will appear here when they are available.'}
        </p>
        {search && <button type="button" className="text-link" onClick={() => updateFilter({ search: '', page: 0 })}>Clear search</button>}
        {!search && tab === 'Waiting List' && waitingSource === 'RO_IMPORT' && roStatusFilter !== 'ALL' && (
          <button type="button" className="text-link" onClick={() => { setRoStatusFilter('ALL'); updateFilter({ page: 0 }); }}>
            Show all statuses
          </button>
        )}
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
      {detailsTicket && <TicketDetailsModal ticket={detailsTicket} onClose={() => setDetailsTicket(null)} />}
      {rejectingTicket && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reject-deactivation-title"
        onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setRejectingTicket(null); }}>
        <div className="modal-card">
          <h3 id="reject-deactivation-title">Reject deactivation request?</h3>
          <p>Ticket {rejectingTicket.ticketCode}</p>
          {decisionError && <p className="form-alert error" role="alert">{decisionError}</p>}
          <label>Rejection remarks (required to reject)
            <textarea maxLength="2000" rows="3" value={remarks} onChange={(event) => setRemarks(event.target.value)} />
          </label>
          <div className="form-actions">
            <button type="button" className="outline-btn" disabled={saving} onClick={() => setRejectingTicket(null)}>Cancel</button>
            <button type="button" className="danger-btn" disabled={saving || !remarks.trim()}
              onClick={() => decide(rejectingTicket, 'REJECTED')}>Reject</button>
          </div>
        </div>
      </div>}
      {deletingTicket && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="delete-deactivation-title"
        onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setDeletingTicket(null); }}>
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
      {completingTicket && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="complete-transfer-title"
        onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setCompletingTicket(null); }}>
        <div className="modal-card deactivation-request-modal">
          <h3 id="complete-transfer-title">Complete ownership transfer · {completingTicket.ticketCode}</h3>
          <p>Assign the vehicle ({completingTicket.registrationSnapshot || completingTicket.vinSnapshot}) to the confirmed buyer while preserving full physical vehicle history.</p>
          {completeError && <p className="form-alert error" role="alert">{completeError}</p>}
          <form className="customer-form" onSubmit={submitCompleteTransfer}>
            <BuyerTransferFields
              buyerForm={buyerForm}
              setBuyerForm={setBuyerForm}
              selectedCustomer={selectedBuyer}
              onSelectCustomer={setSelectedBuyer}
              excludeCustomerId={completingTicket.customerId}
            />
            <div className="form-grid">
              <label>
                Sale / Transfer Date (optional)
                <input type="date" value={completeEffectiveDate} onChange={(event) => setCompleteEffectiveDate(event.target.value)} />
              </label>
              {role === 'CCM' && (
                <label>
                  CRE Assignment (optional)
                  <select value={completeCreId} onChange={(event) => setCompleteCreId(event.target.value)}>
                    <option value="">Preserve unassigned / current CRE</option>
                    {teamCres.map((cre) => <option key={cre.id} value={cre.id}>{cre.name}</option>)}
                  </select>
                </label>
              )}
            </div>
            <label>
              Notes / Remarks (optional)
              <textarea maxLength="2000" rows="2" value={completeRemarks} onChange={(event) => setCompleteRemarks(event.target.value)} />
            </label>
            <div className="form-actions">
              <button type="button" className="outline-btn" disabled={saving} onClick={() => setCompletingTicket(null)}>Cancel</button>
              <button type="submit" className="primary-btn" disabled={saving}>{saving ? 'Completing…' : 'Confirm transfer'}</button>
            </div>
          </form>
        </div>
      </div>}
      {reversingTicket && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reverse-deactivation-title"
        onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setReversingTicket(null); }}>
        <div className="modal-card">
          <h3 id="reverse-deactivation-title">Reverse deactivation · {reversingTicket.ticketCode}</h3>
          <p>Restoring this vehicle preserves the original ticket and logs an audited correction.</p>
          {reverseError && <p className="form-alert error" role="alert">{reverseError}</p>}
          <form onSubmit={submitReverse}>
            <label>
              Correction reason (required)
              <textarea required maxLength="2000" rows="3" value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} />
            </label>
            <div className="form-actions">
              <button type="button" className="outline-btn" disabled={saving} onClick={() => setReversingTicket(null)}>Cancel</button>
              <button type="submit" className="danger-btn" disabled={saving || !correctionReason.trim()}>
                {saving ? 'Reversing…' : 'Confirm reversal'}
              </button>
            </div>
          </form>
        </div>
      </div>}
      {rejectingRoTicket && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reject-ro-title"
        onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) setRejectingRoTicket(null); }}>
        <div className="modal-card">
          <h3 id="reject-ro-title">Reject RO-import ownership · {rejectingRoTicket.ticketCode}</h3>
          <p>The existing owner and allocations will remain unchanged and this decision will be audited.</p>
          {roActionError && <p className="form-alert error" role="alert">{roActionError}</p>}
          <form onSubmit={submitRoReject}>
            <label>
              Rejection reason (required)
              <textarea required maxLength="2000" rows="3" value={roRejectRemarks} onChange={(event) => setRoRejectRemarks(event.target.value)} />
            </label>
            <div className="form-actions">
              <button type="button" className="outline-btn" disabled={saving} onClick={() => setRejectingRoTicket(null)}>Cancel</button>
              <button type="submit" className="danger-btn" disabled={saving || !roRejectRemarks.trim()}>
                {saving ? 'Rejecting…' : 'Confirm rejection'}
              </button>
            </div>
          </form>
        </div>
      </div>}
    </section>
  );
}
