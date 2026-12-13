import { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import api from '../lib/api.js';
import { formatDate } from '../utils/crmHelpers.js';
import { monthOptions } from '../utils/months.js';

const FIRST_LIFECYCLE_YEAR = 2015;

export default function VehicleLifecycleSection({ role, ccmId: forcedCcmId, teams = [], onExportFiltersChange }) {
  const now = new Date();
  const [year, setYear] = useState(String(now.getFullYear()));
  const [month, setMonth] = useState(String(now.getMonth() + 1));
  const [selectedCcmId, setSelectedCcmId] = useState('');
  const [disposition, setDisposition] = useState('ALL');
  const [transferStatus, setTransferStatus] = useState('ALL');
  const [ticketStatus, setTicketStatus] = useState('ACCEPTED');
  const [page, setPage] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reversingRecord, setReversingRecord] = useState(null);
  const [correctionReason, setCorrectionReason] = useState('');
  const [reversalError, setReversalError] = useState('');
  const [reversalSaving, setReversalSaving] = useState(false);

  const effectiveCcmId = role === 'CCM' ? (forcedCcmId || '') : selectedCcmId;
  const years = Array.from({ length: now.getFullYear() - FIRST_LIFECYCLE_YEAR + 1 }, (_, index) => now.getFullYear() - index);

  useEffect(() => {
    onExportFiltersChange?.({
      lifecycleYear: year,
      lifecycleMonth: year ? month : '',
      ...(role === 'CCM' ? {} : { lifecycleCcmId: selectedCcmId }),
    });
  }, [onExportFiltersChange, year, month, role, selectedCcmId]);

  useEffect(() => {
    const controller = new AbortController();
    async function fetchLifecycle() {
      setLoading(true);
      setError('');
      try {
        const response = await api.get('/performance/vehicle-lifecycle', {
          params: {
            ...(year ? { year } : {}),
            ...(year && month ? { month } : {}),
            ...(effectiveCcmId ? { ccmId: effectiveCcmId } : {}),
            disposition,
            transferStatus,
            ticketStatus,
            limit: 20,
            offset: page * 20,
          },
          signal: controller.signal,
        });
        setData(response.data);
      } catch (requestError) {
        if (requestError.code !== 'ERR_CANCELED') {
          setError(requestError.response?.data?.message || 'Could not load vehicle lifecycle metrics.');
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    fetchLifecycle();
    return () => controller.abort();
  }, [year, month, effectiveCcmId, disposition, transferStatus, ticketStatus, page, refreshTick]);

  async function submitReversal(event) {
    event.preventDefault();
    if (!reversingRecord) return;
    setReversalSaving(true);
    setReversalError('');
    try {
      await api.post(`/deactivation-tickets/${encodeURIComponent(reversingRecord.id)}/reverse`, {
        correctionReason,
      });
      setReversingRecord(null);
      setCorrectionReason('');
      setRefreshTick((tick) => tick + 1);
    } catch (requestError) {
      setReversalError(requestError.response?.data?.message || 'Could not reverse this deactivation.');
    } finally {
      setReversalSaving(false);
    }
  }

  const summary = data?.summary || {};
  const permanentDeactivationSeries = data?.permanentDeactivationSeries || [];
  const hasPermanentDeactivationBars = permanentDeactivationSeries.some((entry) => entry.total > 0);
  const selectedMonthLabel = month ? monthOptions[Number(month) - 1] : '';
  const seriesGranularityLabel = year
    ? (selectedMonthLabel ? `Daily breakdown · ${selectedMonthLabel} ${year}` : `Monthly breakdown · ${year}`)
    : 'Monthly breakdown · All years';
  const records = data?.records || [];
  const pagination = data?.pagination || { total: 0, hasMore: false };
  const pages = Math.ceil((pagination.total || 0) / 20);

  return (
    <section className="panel vehicle-lifecycle-section" aria-label="Vehicle Lifecycle Analytics">
      <div className="panel-header">
        <div>
          <h3>Vehicle Lifecycle</h3>
          <span>Actual accepted deactivations, physical fleet changes, and ownership transfers</span>
        </div>
      </div>

      <section className="panel service-filters" aria-label="Vehicle lifecycle filters">
        <label>
          Year
          <select value={year} onChange={(event) => {
            const nextYear = event.target.value;
            setYear(nextYear);
            if (!nextYear) setMonth('');
            setPage(0);
          }}>
            <option value="">All years</option>
            {years.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <label>
          Month
          <select value={month} disabled={!year} onChange={(event) => { setMonth(event.target.value); setPage(0); }}>
            <option value="">All months</option>
            {monthOptions.map((label, index) => (
              <option key={label} value={index + 1}>{label}</option>
            ))}
          </select>
        </label>
        {role !== 'CCM' && (
          <label>
            Team / CCM
            <select value={selectedCcmId} onChange={(event) => { setSelectedCcmId(event.target.value); setPage(0); }}>
              <option value="">All teams</option>
              {teams.map((team) => (
                <option key={team.ccmId} value={team.ccmId}>{team.name}{team.dealerCode ? ` · ${team.dealerCode}` : ''}</option>
              ))}
            </select>
          </label>
        )}
        <label>
          Disposition
          <select value={disposition} onChange={(event) => { setDisposition(event.target.value); setPage(0); }}>
            <option value="ALL">All dispositions</option>
            <option value="CAR_SCRAPPED">Scrapped</option>
            <option value="CAR_SOLD">Sold</option>
            <option value="OTHER">Other</option>
          </select>
        </label>
        <label>
          Transfer status
          <select value={transferStatus} onChange={(event) => { setTransferStatus(event.target.value); setPage(0); }}>
            <option value="ALL">All transfer statuses</option>
            <option value="PENDING">Ownership pending</option>
            <option value="CONFIRMED">Confirmed</option>
            <option value="NOT_APPLICABLE">Not applicable</option>
          </select>
        </label>
        <label>
          Request status
          <select value={ticketStatus} onChange={(event) => { setTicketStatus(event.target.value); setPage(0); }}>
            <option value="ACCEPTED">Accepted</option>
            <option value="PENDING">Pending</option>
            <option value="REJECTED">Rejected</option>
            <option value="ALL">All requests</option>
          </select>
        </label>
      </section>

      {error && <p className="form-alert error" role="alert">{error}</p>}

      <section className="stats-grid" aria-label="Vehicle lifecycle summary cards">
        <article className="stat-card"><p>Scrapped vehicles</p><strong>{summary.scrappedVehicles ?? 0}</strong><span>Permanent scrap deactivations</span></article>
        <article className="stat-card"><p>Sold vehicles</p><strong>{summary.soldVehicles ?? 0}</strong><span>Direct + pending-sale tickets</span></article>
        <article className="stat-card"><p>Other inactive vehicles</p><strong>{summary.otherInactiveVehicles ?? 0}</strong><span>Permanent other removals</span></article>
        <article className="stat-card"><p>Total permanent fleet removals</p><strong>{summary.totalPermanentFleetRemovals ?? 0}</strong><span>Scrapped + other removals</span></article>
        <article className="stat-card"><p>Net physical fleet change</p><strong>{summary.netPhysicalFleetChange ?? 0}</strong><span>+{summary.newPhysicalVehiclesAdded ?? 0} added / -{summary.totalPermanentFleetRemovals ?? 0} removed</span></article>
        <article className="stat-card"><p>Ownership transfers confirmed</p><strong>{summary.ownershipTransfersConfirmed ?? 0}</strong><span>Direct + completed waiting list</span></article>
        <article className="stat-card"><p>Ownership transfers pending</p><strong>{summary.ownershipTransfersPending ?? 0}</strong><span>Awaiting buyer details</span></article>
      </section>

      <section className="panel" aria-label="Permanent deactivated vehicles chart">
        <div className="panel-header">
          <div>
            <h3>Permanent deactivated vehicles</h3>
            <span>{seriesGranularityLabel}</span>
          </div>
          <span>{summary.totalPermanentFleetRemovals ?? 0} total</span>
        </div>
        {hasPermanentDeactivationBars ? (
          <div className="service-chart">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={permanentDeactivationSeries} margin={{ top: 12, right: 18, left: 0, bottom: 12 }}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="label" />
                <YAxis allowDecimals={false} />
                <Tooltip />
                <Legend />
                <Bar dataKey="scrapped" name="Scrapped" stackId="permanent" fill="#b44335" />
                <Bar dataKey="other" name="Other inactive" stackId="permanent" fill="#d28a39" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <p className="form-alert info" role="status">
            No permanent deactivations (Scrapped or Other) recorded in this period.
          </p>
        )}
      </section>

      <div className="panel-header">
        <h4>Lifecycle request ledger</h4>
        <span>{loading ? 'Loading…' : `${pagination.total} matching requests`}</span>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Ticket number</th>
              <th>Accepted date</th>
              <th>Disposition</th>
              <th>Previous customer</th>
              <th>Registration number</th>
              <th>VIN</th>
              <th>Submitted by CRE</th>
              <th>Submitted to CCM</th>
              <th>Current status</th>
              <th>New owner</th>
              <th>Transfer status</th>
              <th>Reversal/correction status</th>
            </tr>
          </thead>
          <tbody>
            {records.map((record) => (
              <tr key={record.id}>
                <td><strong>{record.ticketCode}</strong></td>
                <td>{record.acceptedAt ? formatDate(record.acceptedAt) : '—'}</td>
                <td>{record.disposition?.replaceAll('_', ' ') || '—'}</td>
                <td>{record.previousCustomerName || '—'}</td>
                <td>{record.registrationNumber || '—'}</td>
                <td>{record.vin || '—'}</td>
                <td>{record.submittedByCreName || '—'}</td>
                <td>{record.submittedCcmName || record.submittedCcmId || '—'}</td>
                <td><span className="badge badge-neutral">{record.currentStatus}</span></td>
                <td>{record.newOwnerName || '—'}</td>
                <td><span className="badge badge-blue">{record.transferStatus}</span></td>
                <td>
                  {record.reversalStatus === 'REVERSED' ? (
                    <span title={record.correctionReason || undefined}>Reversed ({record.reversedAt ? formatDate(record.reversedAt) : 'Done'})</span>
                  ) : record.ticketStatus === 'ACCEPTED' && record.transferStatus !== 'CONFIRMED' && ['CCM', 'GM'].includes(role) ? (
                    <button
                      type="button"
                      className="outline-btn compact-btn"
                      onClick={() => {
                        setCorrectionReason('');
                        setReversalError('');
                        setReversingRecord(record);
                      }}
                    >
                      Reverse
                    </button>
                  ) : 'None'}
                </td>
              </tr>
            ))}
            {!loading && records.length === 0 && (
              <tr><td colSpan="12" className="empty-state">No lifecycle records match the active filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="deactivation-pagination">
        <span className="deactivation-pagination-summary">
          {!loading && pagination.total > 0
            ? `Showing ${page * 20 + 1}–${Math.min(page * 20 + records.length, pagination.total)} of ${pagination.total}`
            : ''}
        </span>
        <div className="deactivation-pagination-controls">
          <button type="button" className="outline-btn" disabled={loading || page === 0} onClick={() => setPage((current) => current - 1)}>Previous</button>
          <span>{pages ? `Page ${page + 1} of ${pages}` : 'No pages'}</span>
          <button type="button" className="outline-btn" disabled={loading || !pagination.hasMore} onClick={() => setPage((current) => current + 1)}>Next</button>
        </div>
      </div>

      {reversingRecord && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reverse-lifecycle-title">
          <div className="modal-card">
            <h3 id="reverse-lifecycle-title">Reverse deactivation · {reversingRecord.ticketCode}</h3>
            <p>Restoring VIN {reversingRecord.vin} preserves the original ticket and logs an audited correction.</p>
            {reversalError && <p className="form-alert error" role="alert">{reversalError}</p>}
            <form onSubmit={submitReversal}>
              <label>
                Correction / reversal reason (required)
                <textarea required maxLength="2000" rows="3" value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} />
              </label>
              <div className="form-actions">
                <button type="button" className="outline-btn" disabled={reversalSaving} onClick={() => setReversingRecord(null)}>Cancel</button>
                <button type="submit" className="danger-btn" disabled={reversalSaving || !correctionReason.trim()}>
                  {reversalSaving ? 'Reversing…' : 'Confirm reversal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
