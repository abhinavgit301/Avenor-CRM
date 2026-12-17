import { useEffect, useMemo, useState } from 'react';
import api from '../../lib/api.js';

export default function AllocationsPanel(props) {
  const {
    allocationCres,
    allocationError,
    allocationForm,
    allocationFormOpen,
    allocationMessage,
    pendingRedistribution,
    allocationSaving,
    allocationSearch,
    allocationTeamId,
    allocationVehicles,
    allocationsLoading,
    callError,
    currentRole,
    currentUser,
    customerPanel,
    customerSearch,
    setCustomerSearch,
    customersLoading,
    customersError,
    customersHasMore,
    loadMoreCustomers,
    masterListCcms,
    masterListError,
    masterListLoadingMore,
    masterListTeam,
    renderCustomerActionPanel,
    renderMasterCallTable,
    setAllocationForm,
    setAllocationFormOpen,
    setAllocationSearch,
    setMasterListTeam,
    submitAllocation,
    allocatePendingCustomers,
    allocationPageInfo,
    loadMoreAllocationRecords,
    visibleAllocationRecords,
  } = props;

  const [orgData, setOrgData] = useState({ franchises: [], workshops: [], users: [] });
  const [orgLoading, setOrgLoading] = useState(false);
  const [reassignmentKind, setReassignmentKind] = useState('WORKSHOP_TO_GM');
  const [reassignmentForm, setReassignmentForm] = useState({ workshopId: '', targetGmId: '', creId: '', targetWorkshopId: '', targetCcmId: '', reason: '' });
  const [reassignmentPreview, setReassignmentPreview] = useState(null);
  const [reassignmentError, setReassignmentError] = useState('');
  const [reassignmentMessage, setReassignmentMessage] = useState('');
  const [reassignmentBusy, setReassignmentBusy] = useState(false);

  async function loadOrgData() {
    if (currentRole !== 'ADMIN') return;
    setOrgLoading(true);
    try {
      const response = await api.get('/organization/hierarchy');
      setOrgData({
        franchises: response.data.franchises || [],
        workshops: response.data.workshops || [],
        users: response.data.users || [],
      });
    } catch (_err) {
      // Keep existing allocation view usable even if hierarchy load fails
    } finally {
      setOrgLoading(false);
    }
  }

  useEffect(() => {
    if (currentRole === 'ADMIN') loadOrgData();
  }, [currentRole]);

  const orgOptions = useMemo(() => {
    const gms = orgData.users.filter((u) => u.role === 'GM' && u.status === 'active');
    const ccms = orgData.users.filter((u) => u.role === 'CCM' && u.status === 'active' && u.workshopId);
    const cres = orgData.users.filter((u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role));
    const poolCres = cres.filter((u) => !u.workshopId && u.franchiseId);
    const workshopCres = cres.filter((u) => Boolean(u.workshopId));
    return { gms, ccms, cres, poolCres, workshopCres };
  }, [orgData]);

  const selectedWorkshop = useMemo(
    () => orgData.workshops.find((w) => w.id === reassignmentForm.workshopId) || null,
    [orgData.workshops, reassignmentForm.workshopId],
  );
  const selectedCre = useMemo(
    () => orgOptions.cres.find((c) => c.id === reassignmentForm.creId) || null,
    [orgOptions.cres, reassignmentForm.creId],
  );

  async function requestReassignmentPreview(event) {
    event.preventDefault();
    setReassignmentError('');
    setReassignmentMessage('');
    setReassignmentBusy(true);
    try {
      const response = await api.post('/organization/reassignments/preview', {
        kind: reassignmentKind,
        ...reassignmentForm,
      });
      setReassignmentPreview(response.data);
    } catch (err) {
      setReassignmentError(err.response?.data?.message || 'Could not preview reassignment.');
    } finally {
      setReassignmentBusy(false);
    }
  }

  async function confirmReassignment() {
    setReassignmentError('');
    setReassignmentBusy(true);
    try {
      await api.post('/organization/reassignments/execute', {
        kind: reassignmentKind,
        ...reassignmentForm,
      });
      setReassignmentPreview(null);
      setReassignmentForm({ workshopId: '', targetGmId: '', creId: '', targetWorkshopId: '', targetCcmId: '', reason: '' });
      setReassignmentMessage('Organizational reassignment completed with existing customer allocations preserved.');
      await loadOrgData();
    } catch (err) {
      setReassignmentError(err.response?.data?.message || 'Reassignment failed.');
    } finally {
      setReassignmentBusy(false);
    }
  }

  return (
    <>
          <section className="customer-workspace">
            {allocationError && <p className="form-alert error" role="alert">{allocationError}</p>}
            {allocationMessage && <p className="form-alert success" role="status">{allocationMessage}</p>}
            {currentRole === 'CCM' && pendingRedistribution?.pendingCustomers > 0 && (
              <div className="panel" role="status">
                <div className="panel-header">
                  <div>
                    <h3>Customers awaiting allocation</h3>
                    <span>{pendingRedistribution.pendingCustomers} customer{pendingRedistribution.pendingCustomers === 1 ? '' : 's'} are pending after CRE removal or transfer.</span>
                  </div>
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={allocatePendingCustomers}
                    disabled={allocationSaving || !pendingRedistribution.activeCreCount}
                  >
                    {allocationSaving ? 'Allocating…' : `Allocate Customers (${pendingRedistribution.pendingCustomers})`}
                  </button>
                </div>
                {!pendingRedistribution.activeCreCount && <p>No active CREs are available. Add a CRE, then allocate this pending customer pool.</p>}
              </div>
            )}
            {allocationFormOpen && ['ADMIN', 'GM'].includes(currentRole) && (
              <form className="panel customer-form" onSubmit={submitAllocation}>
                <div className="panel-header"><h3>Assign vehicle to CRE</h3><span>Assignments are limited to the vehicle&apos;s CCM team</span></div>
                <div className="form-grid">
                  <label>Find customer or vehicle
                    <input type="search" maxLength="200" value={customerSearch} onChange={(event) => setCustomerSearch(event.target.value)} placeholder="Name, mobile, VIN, registration or model" />
                  </label>
                  <label>Vehicle
                    <select required value={allocationForm.vehicleId} onChange={(event) => setAllocationForm({ ...allocationForm, vehicleId: event.target.value })}>
                      <option value="">{customersLoading ? 'Loading…' : 'Choose vehicle'}</option>
                      {allocationVehicles.map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{[vehicle.customerName, vehicle.model, vehicle.registrationNumber || vehicle.vin].filter(Boolean).join(' · ')}</option>)}
                    </select>
                    {customersError && <span className="form-alert error" role="alert">{customersError}</span>}
                    {customersHasMore && <button type="button" className="outline-btn" disabled={customersLoading} onClick={loadMoreCustomers}>Load more</button>}
                  </label>
                  <label>CRE
                    <select required value={allocationForm.creId} onChange={(event) => setAllocationForm({ ...allocationForm, creId: event.target.value })}>
                      <option value="">Choose CRE</option>
                      {allocationCres
                        .filter((cre) => (!cre.role || cre.role === 'CRE') && (allocationTeamId ? cre.ccmId === allocationTeamId : currentUser.role !== 'CCM' || cre.ccmId === currentUser.ccmId))
                        .map((cre) => <option key={cre.id} value={cre.id}>{cre.name}</option>)}
                    </select>
                  </label>
                  <label>Service type<input required maxLength="100" value={allocationForm.serviceType} onChange={(event) => setAllocationForm({ ...allocationForm, serviceType: event.target.value })} placeholder="Periodic service" /></label>
                  <label>Category<input maxLength="100" value={allocationForm.category} onChange={(event) => setAllocationForm({ ...allocationForm, category: event.target.value })} placeholder="Due service" /></label>
                </div>
                <div className="form-actions"><button type="button" className="outline-btn" onClick={() => setAllocationFormOpen(false)}>Cancel</button><button type="submit" className="primary-btn" disabled={allocationSaving || !allocationForm.vehicleId || allocationCres.length === 0}>{allocationSaving ? 'Assigning…' : 'Assign vehicle'}</button></div>
              </form>
            )}
            {masterListError && <p className="form-alert error" role="alert">{masterListError}</p>}
            <section className="panel customer-list-panel">
              <div className="panel-header">
                <h3>{currentRole === 'CCM' ? 'Allocated customers' : 'Allocation queue'}</h3>
                {['ADMIN', 'GM'].includes(currentRole) && (
                  <label className="inline-filter">Team
                    <select value={masterListTeam} onChange={(event) => setMasterListTeam(event.target.value)}>
                      <option value="">All teams</option>
                      {masterListCcms.map((ccm) => <option key={ccm.ccmId} value={ccm.ccmId}>{ccm.name}{ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''}</option>)}
                    </select>
                  </label>
                )}
                <label className="inline-filter">Search
                  <input type="search" value={allocationSearch} placeholder="Name, number, VIN, model or reg. no." onChange={(event) => setAllocationSearch(event.target.value)} />
                </label>
                <span>{allocationsLoading ? 'Loading…' : `${visibleAllocationRecords.length} of ${allocationPageInfo.total} records loaded`}</span>
              </div>
              {renderMasterCallTable(visibleAllocationRecords, allocationsLoading, { assignable: currentRole === 'CCM' })}
              {allocationPageInfo.hasMore && <div className="list-pagination"><button type="button" className="outline-btn" disabled={allocationsLoading || masterListLoadingMore} onClick={loadMoreAllocationRecords}>{masterListLoadingMore ? 'Loading…' : 'Load 50 More'}</button></div>}
            </section>
            {callError && <p className="form-alert error" role="alert">{callError}</p>}
            {customerPanel.mode === 'call' && renderCustomerActionPanel()}

            {currentRole === 'ADMIN' && (
              <section className="panel" style={{ marginTop: '1rem' }}>
                <div className="panel-header">
                  <div>
                    <h3>Organizational Reassignment</h3>
                    <span className="performance-note">Reassign Workshops to GMs, Franchise-pool CREs to Workshops, or independent CREs to CCMs without resetting customer allocations.</span>
                  </div>
                  <div className="inline-actions">
                    <button type="button" className={reassignmentKind === 'WORKSHOP_TO_GM' ? 'primary-btn compact-btn' : 'outline-btn compact-btn'} onClick={() => { setReassignmentKind('WORKSHOP_TO_GM'); setReassignmentPreview(null); setReassignmentError(''); }}>Workshop → GM</button>
                    <button type="button" className={reassignmentKind === 'CRE_TO_WORKSHOP' ? 'primary-btn compact-btn' : 'outline-btn compact-btn'} onClick={() => { setReassignmentKind('CRE_TO_WORKSHOP'); setReassignmentPreview(null); setReassignmentError(''); }}>CRE → Workshop</button>
                    <button type="button" className={reassignmentKind === 'CRE_TO_CCM' ? 'primary-btn compact-btn' : 'outline-btn compact-btn'} onClick={() => { setReassignmentKind('CRE_TO_CCM'); setReassignmentPreview(null); setReassignmentError(''); }}>CRE → CCM</button>
                  </div>
                </div>
                {reassignmentError && <p className="form-alert error" role="alert">{reassignmentError}</p>}
                {reassignmentMessage && <p className="form-alert success" role="status">{reassignmentMessage}</p>}
                <form className="form-grid" onSubmit={requestReassignmentPreview} style={{ marginTop: '0.75rem' }}>
                  {reassignmentKind === 'WORKSHOP_TO_GM' && (
                    <>
                      <label>Workshop
                        <select required value={reassignmentForm.workshopId} onChange={(e) => setReassignmentForm({ ...reassignmentForm, workshopId: e.target.value, targetGmId: '' })}>
                          <option value="">{orgLoading ? 'Loading…' : 'Select workshop'}</option>
                          {orgData.workshops.map((w) => <option key={w.id} value={w.id}>{w.name}{w.gmUserId ? '' : ' (Unassigned GM)'}</option>)}
                        </select>
                      </label>
                      <label>Target GM (same Franchise)
                        <select required value={reassignmentForm.targetGmId} onChange={(e) => setReassignmentForm({ ...reassignmentForm, targetGmId: e.target.value })}>
                          <option value="">Select target GM</option>
                          {orgOptions.gms
                            .filter((gm) => !selectedWorkshop?.franchiseId || gm.franchiseId === selectedWorkshop.franchiseId)
                            .filter((gm) => gm.id !== selectedWorkshop?.gmUserId)
                            .map((gm) => <option key={gm.id} value={gm.id}>{gm.name} ({gm.username})</option>)}
                        </select>
                      </label>
                    </>
                  )}
                  {reassignmentKind === 'CRE_TO_WORKSHOP' && (
                    <>
                      <label>CRE (Franchise Pool or Workshop)
                        <select required value={reassignmentForm.creId} onChange={(e) => setReassignmentForm({ ...reassignmentForm, creId: e.target.value, targetWorkshopId: '' })}>
                          <option value="">{orgLoading ? 'Loading…' : 'Select CRE'}</option>
                          {orgOptions.cres.map((cre) => <option key={cre.id} value={cre.id}>{cre.name} ({cre.username}){cre.workshopId ? '' : ' · Franchise Pool'}</option>)}
                        </select>
                      </label>
                      <label>Target Workshop (same Franchise)
                        <select required value={reassignmentForm.targetWorkshopId} onChange={(e) => setReassignmentForm({ ...reassignmentForm, targetWorkshopId: e.target.value })}>
                          <option value="">Select target Workshop</option>
                          {orgData.workshops
                            .filter((w) => w.status === 'active' && w.id !== selectedCre?.workshopId)
                            .filter((w) => {
                              const creFranchise = selectedCre?.franchiseId
                                || orgData.workshops.find((ow) => ow.id === selectedCre?.workshopId)?.franchiseId;
                              return !creFranchise || w.franchiseId === creFranchise;
                            })
                            .map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                        </select>
                      </label>
                    </>
                  )}
                  {reassignmentKind === 'CRE_TO_CCM' && (
                    <>
                      <label>CRE (Independent or Workshop CRE)
                        <select required value={reassignmentForm.creId} onChange={(e) => setReassignmentForm({ ...reassignmentForm, creId: e.target.value, targetCcmId: '' })}>
                          <option value="">{orgLoading ? 'Loading…' : 'Select CRE'}</option>
                          {orgOptions.workshopCres.map((cre) => <option key={cre.id} value={cre.id}>{cre.name} ({cre.username}){cre.ccmId ? '' : ' · Unassigned CCM'}</option>)}
                        </select>
                      </label>
                      <label>Target CCM (same Workshop)
                        <select required value={reassignmentForm.targetCcmId} onChange={(e) => setReassignmentForm({ ...reassignmentForm, targetCcmId: e.target.value })}>
                          <option value="">Select target CCM</option>
                          {orgOptions.ccms
                            .filter((c) => !selectedCre?.workshopId || c.workshopId === selectedCre.workshopId)
                            .filter((c) => c.ccmId !== selectedCre?.ccmId)
                            .map((c) => <option key={c.id} value={c.ccmId}>{c.name} ({c.ccmId})</option>)}
                        </select>
                      </label>
                    </>
                  )}
                  <label>Reason (optional)
                    <input type="text" maxLength={200} value={reassignmentForm.reason} onChange={(e) => setReassignmentForm({ ...reassignmentForm, reason: e.target.value })} placeholder="Reason for audit log" />
                  </label>
                  <div className="form-actions" style={{ alignSelf: 'end' }}>
                    <button type="submit" className="primary-btn" disabled={reassignmentBusy}>
                      {reassignmentBusy ? 'Checking…' : 'Preview Reassignment'}
                    </button>
                  </div>
                </form>

                {reassignmentPreview && (
                  <div className="panel" style={{ marginTop: '0.75rem', border: '1px solid #cbd5e1', background: '#f8fafc' }}>
                    <div className="panel-header">
                      <h4>Reassignment Impact Preview</h4>
                      <span className="badge badge-blue">Customer allocations preserved</span>
                    </div>
                    <p><strong>Source:</strong> {reassignmentPreview.source?.name} (Current: {reassignmentPreview.source?.currentAssignment})</p>
                    <p><strong>Destination:</strong> {reassignmentPreview.destination?.name}</p>
                    <p><strong>Affected CREs:</strong> {reassignmentPreview.affectedCres} · <strong>Preserved Customer Allocations:</strong> {reassignmentPreview.affectedCustomers}</p>
                    <div className="form-actions" style={{ marginTop: '0.5rem' }}>
                      <button type="button" className="outline-btn" onClick={() => setReassignmentPreview(null)}>Cancel</button>
                      <button type="button" className="primary-btn" disabled={reassignmentBusy} onClick={confirmReassignment}>
                        {reassignmentBusy ? 'Applying…' : 'Confirm Reassignment'}
                      </button>
                    </div>
                  </div>
                )}
              </section>
            )}
          </section>
    </>
  );
}
