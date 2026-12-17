import { useMemo, useState } from 'react';
import { ArrowLeft, Building2, Plus, Save, Store, Trash2, Users, X } from 'lucide-react';
import api from '../lib/api.js';

export default function UserManagementPanel(props) {
  const {
    closeUserForm,
    currentRole,
    currentUser,
    deleteManagedAccount,
    deletedOrgUsers = [],
    editingUserId,
    franchises = [],
    workshops = [],
    unresolvedOrg = {
      gmsWithoutFranchise: [],
      workshopsWithoutGm: [],
      ccmsWithoutWorkshop: [],
      franchisePoolCres: [],
      cresWithoutValidCcm: [],
    },
    refreshHierarchy,
    managedTeams,
    managedUsers,
    managedUsersError,
    managedUsersLoading,
    managedUsersMessage,
    openCcmProfile,
    passwordUnlocked,
    setPasswordUnlocked,
    setUserForm,
    startUserEdit,
    submitManagedUser,
    toggleManagedUserStatus,
    userForm,
    userFormCloseButtonRef,
    userFormClosing,
    userFormDialogRef,
    userFormOpen,
    userSaving,
  } = props;

  const [selectedFranchiseId, setSelectedFranchiseId] = useState(null);
  const [selectedGmId, setSelectedGmId] = useState(null);
  const [selectedWorkshopId, setSelectedWorkshopId] = useState(null);
  const [selectedCcmId, setSelectedCcmId] = useState(null);
  const [orgModal, setOrgModal] = useState(null);
  const [orgSaving, setOrgSaving] = useState(false);
  const [orgError, setOrgError] = useState('');
  const [orgMessage, setOrgMessage] = useState('');
  const [deleteModal, setDeleteModal] = useState(null); // { kind: 'franchise'|'workshop', id, preview, loading, error }

  const editingAccount = useMemo(
    () => (editingUserId ? managedUsers.find((u) => u.id === editingUserId) : null),
    [editingUserId, managedUsers],
  );
  const gmFranchiseLocked = Boolean(editingAccount?.role === 'GM' && editingAccount?.franchiseId);
  const ccmWorkshopLocked = Boolean(editingAccount?.role === 'CCM' && editingAccount?.workshopId);

  const hierarchy = useMemo(() => {
    const gmsByFranchise = new Map();
    const workshopsByFranchise = new Map();
    const workshopsByGm = new Map();
    const ccmsByWorkshop = new Map();
    const cresByCcmId = new Map();
    const independentWorkshopCres = new Map();
    const franchisePoolCres = new Map();
    const ccmByCcmId = new Map();

    for (const u of managedUsers) {
      if (u.role === 'CCM' && u.ccmId) ccmByCcmId.set(u.ccmId, u);
    }

    for (const w of workshops) {
      const fId = w.franchiseId || null;
      if (fId) {
        if (!workshopsByFranchise.has(fId)) workshopsByFranchise.set(fId, []);
        workshopsByFranchise.get(fId).push(w);
      }
      if (w.gmUserId) {
        if (!workshopsByGm.has(w.gmUserId)) workshopsByGm.set(w.gmUserId, []);
        workshopsByGm.get(w.gmUserId).push(w);
      }
    }

    for (const u of managedUsers) {
      if (u.role === 'GM' && u.franchiseId) {
        if (!gmsByFranchise.has(u.franchiseId)) gmsByFranchise.set(u.franchiseId, []);
        gmsByFranchise.get(u.franchiseId).push(u);
      } else if (u.role === 'CCM' && u.workshopId) {
        if (!ccmsByWorkshop.has(u.workshopId)) ccmsByWorkshop.set(u.workshopId, []);
        ccmsByWorkshop.get(u.workshopId).push(u);
      } else if (['CRE', 'FREE_SERVICE_CRE'].includes(u.role)) {
        if (u.ccmId && ccmByCcmId.has(u.ccmId)) {
          if (!cresByCcmId.has(u.ccmId)) cresByCcmId.set(u.ccmId, []);
          cresByCcmId.get(u.ccmId).push(u);
        } else if (u.workshopId) {
          if (!independentWorkshopCres.has(u.workshopId)) independentWorkshopCres.set(u.workshopId, []);
          independentWorkshopCres.get(u.workshopId).push(u);
        } else if (u.franchiseId) {
          if (!franchisePoolCres.has(u.franchiseId)) franchisePoolCres.set(u.franchiseId, []);
          franchisePoolCres.get(u.franchiseId).push(u);
        }
      }
    }

    return {
      gmsByFranchise,
      workshopsByFranchise,
      workshopsByGm,
      ccmsByWorkshop,
      cresByCcmId,
      independentWorkshopCres,
      franchisePoolCres,
      ccmByCcmId,
    };
  }, [managedUsers, workshops]);

  const selectedFranchise = useMemo(
    () => franchises.find((f) => f.id === selectedFranchiseId) || null,
    [franchises, selectedFranchiseId],
  );
  const selectedGm = useMemo(
    () => managedUsers.find((u) => u.id === selectedGmId && u.role === 'GM') || null,
    [managedUsers, selectedGmId],
  );
  const selectedWorkshop = useMemo(
    () => workshops.find((w) => w.id === selectedWorkshopId) || null,
    [workshops, selectedWorkshopId],
  );
  const selectedCcm = useMemo(
    () => managedUsers.find((u) => u.id === selectedCcmId && u.role === 'CCM') || null,
    [managedUsers, selectedCcmId],
  );

  const openFranchiseModal = (franchise = null) => {
    setOrgError('');
    setOrgModal({
      kind: 'franchise',
      id: franchise?.id || null,
      form: {
        name: franchise?.name || '',
        location: franchise?.location || '',
        address: franchise?.address || '',
        contactName: franchise?.contactName || '',
        contactPhone: franchise?.contactPhone || '',
        contactEmail: franchise?.contactEmail || '',
        status: franchise?.status || 'active',
      },
    });
  };

  const openWorkshopModal = (workshop = null, defaultGmUserId = '') => {
    setOrgError('');
    setOrgModal({
      kind: 'workshop',
      id: workshop?.id || null,
      form: {
        name: workshop?.name || '',
        gmUserId: workshop?.gmUserId || defaultGmUserId || '',
        location: workshop?.location || '',
        address: workshop?.address || '',
        contactName: workshop?.contactName || '',
        contactPhone: workshop?.contactPhone || '',
        contactEmail: workshop?.contactEmail || '',
        status: workshop?.status || 'active',
      },
    });
  };

  const saveOrgModal = async (event) => {
    event.preventDefault();
    if (!orgModal) return;
    setOrgSaving(true);
    setOrgError('');
    try {
      const { kind, id, form } = orgModal;
      if (kind === 'franchise') {
        if (id) await api.patch(`/franchises/${id}`, form);
        else await api.post('/franchises', form);
      } else {
        if (id) await api.patch(`/workshops/${id}`, form);
        else await api.post('/workshops', form);
      }
      setOrgModal(null);
      setOrgMessage(`${kind === 'franchise' ? 'Franchise' : 'Workshop'} saved.`);
      await refreshHierarchy();
    } catch (error) {
      setOrgError(error.response?.data?.message || 'Could not save record.');
    } finally {
      setOrgSaving(false);
    }
  };

  const openOrgDeletePreview = async (kind, id) => {
    setDeleteModal({ kind, id, preview: null, loading: true, error: '' });
    try {
      const endpoint = kind === 'franchise' ? `/franchises/${id}/deletion-preview` : `/workshops/${id}/deletion-preview`;
      const response = await api.get(endpoint);
      setDeleteModal({ kind, id, preview: response.data, loading: false, error: '' });
    } catch (err) {
      setDeleteModal({ kind, id, preview: null, loading: false, error: err.response?.data?.message || 'Could not load deletion preview.' });
    }
  };

  const confirmOrgDelete = async () => {
    if (!deleteModal) return;
    setDeleteModal((m) => ({ ...m, loading: true, error: '' }));
    try {
      const endpoint = deleteModal.kind === 'franchise' ? `/franchises/${deleteModal.id}` : `/workshops/${deleteModal.id}`;
      await api.delete(endpoint);
      if (deleteModal.kind === 'franchise' && selectedFranchiseId === deleteModal.id) {
        setSelectedFranchiseId(null);
        setSelectedGmId(null);
        setSelectedWorkshopId(null);
        setSelectedCcmId(null);
      }
      if (deleteModal.kind === 'workshop' && selectedWorkshopId === deleteModal.id) {
        setSelectedWorkshopId(null);
        setSelectedCcmId(null);
      }
      setOrgMessage(`${deleteModal.kind === 'franchise' ? 'Franchise' : 'Workshop'} permanently deleted.`);
      setDeleteModal(null);
      await refreshHierarchy();
    } catch (err) {
      setDeleteModal((m) => ({ ...m, loading: false, error: err.response?.data?.message || 'Deletion failed.' }));
    }
  };

  const gmWorkshopsForForm = useMemo(
    () => workshops.filter((w) => w.gmUserId === userForm.gmId && w.status === 'active'),
    [workshops, userForm.gmId],
  );

  const unresolvedTotal =
    (unresolvedOrg.gmsWithoutFranchise?.length || 0)
    + (unresolvedOrg.workshopsWithoutGm?.length || 0)
    + (unresolvedOrg.ccmsWithoutWorkshop?.length || 0)
    + (unresolvedOrg.cresWithoutValidCcm?.length || 0);

  const renderUserCardActions = (user) => (
    <div className="inline-actions" style={{ marginTop: '0.5rem' }}>
      <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(user)}>Edit</button>
      {!(currentRole === 'ADMIN' && user.id === currentUser.id) && (
        <>
          <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(user)}>
            {user.status === 'active' ? 'Deactivate' : 'Activate'}
          </button>
          <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(user)}>
            Delete
          </button>
        </>
      )}
    </div>
  );

  const currentLevel = selectedCcm
    ? 5
    : selectedWorkshop
      ? 4
      : selectedGm
        ? 3
        : selectedFranchise
          ? 2
          : 1;

  return (
    <section className="customer-workspace">
      <section className="panel" style={{ marginBottom: '1rem' }}>
        <div className="panel-header">
          <div>
            <h2>User &amp; Organizational Management</h2>
            <p className="performance-note">
              {currentLevel === 1 && 'Level 1: Select a Franchise KPI card to inspect GMs, Workshops, CCMs, and CREs.'}
              {currentLevel === 2 && `Level 2: ${selectedFranchise?.name} — GMs, Workshops, CCMs, and Franchise-pool CREs.`}
              {currentLevel === 3 && `Level 3: GM ${selectedGm?.name} — Assigned Workshops.`}
              {currentLevel === 4 && `Level 4: Workshop ${selectedWorkshop?.name} — CCMs and Independent CREs.`}
              {currentLevel === 5 && `Level 5: CCM ${selectedCcm?.name} — Assigned CREs.`}
            </p>
          </div>
          <div className="inline-actions">
            {currentLevel > 1 && (
              <button
                type="button"
                className="outline-btn compact-btn"
                onClick={() => {
                  if (currentLevel === 5) setSelectedCcmId(null);
                  else if (currentLevel === 4) setSelectedWorkshopId(null);
                  else if (currentLevel === 3) setSelectedGmId(null);
                  else setSelectedFranchiseId(null);
                }}
              >
                <ArrowLeft size={14} aria-hidden="true" /> Back
              </button>
            )}
            <button type="button" className="outline-btn compact-btn" onClick={() => openFranchiseModal()}>
              <Plus size={14} aria-hidden="true" /> New Franchise
            </button>
            <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopModal(null, selectedGm?.id || '')}>
              <Plus size={14} aria-hidden="true" /> New Workshop
            </button>
            <button type="button" className="primary-btn compact-btn" onClick={() => startUserEdit()}>
              <Plus size={14} aria-hidden="true" /> New User
            </button>
          </div>
        </div>
        {managedUsersError && <p className="form-alert error" role="alert">{managedUsersError}</p>}
        {managedUsersMessage && <p className="form-alert success" role="status">{managedUsersMessage}</p>}
        {orgMessage && <p className="form-alert success" role="status">{orgMessage}</p>}
      </section>

      {currentLevel === 1 && unresolvedTotal > 0 && (
        <section className="panel" style={{ marginBottom: '1rem' }}>
          <div className="panel-header">
            <div>
              <h3>Unassigned &amp; Independent Entities ({unresolvedTotal})</h3>
              <p className="performance-note">Legacy or standalone accounts awaiting Franchise or Workshop assignment.</p>
            </div>
            <span className="badge badge-warning">{unresolvedTotal} pending assignment</span>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Role</th>
                  <th>Name</th>
                  <th>Identifier</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {unresolvedOrg.gmsWithoutFranchise?.map((gm) => (
                  <tr key={gm.id}>
                    <td><span className="badge badge-blue">GM</span></td>
                    <td><strong>{gm.name}</strong></td>
                    <td><code>{gm.username}</code></td>
                    <td className="performance-note">No Franchise assigned</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(gm)}>Assign Franchise</button>
                    </td>
                  </tr>
                ))}
                {unresolvedOrg.workshopsWithoutGm?.map((w) => (
                  <tr key={w.id}>
                    <td><span className="badge badge-neutral">Workshop</span></td>
                    <td><strong>{w.name}</strong></td>
                    <td><code>{w.dealerCode || w.id}</code></td>
                    <td className="performance-note">No GM assigned</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="outline-btn compact-btn" onClick={() => { setSelectedFranchiseId(w.franchiseId); setSelectedWorkshopId(w.id); }}>Inspect Workshop</button>
                    </td>
                  </tr>
                ))}
                {unresolvedOrg.ccmsWithoutWorkshop?.map((ccm) => (
                  <tr key={ccm.id}>
                    <td><span className="badge badge-neutral">CCM</span></td>
                    <td><strong>{ccm.name}</strong></td>
                    <td><code>{ccm.ccmId || ccm.username}</code></td>
                    <td className="performance-note">No Workshop assigned</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(ccm)}>Assign Workshop</button>
                    </td>
                  </tr>
                ))}
                {unresolvedOrg.cresWithoutValidCcm?.map((cre) => (
                  <tr key={cre.id}>
                    <td><span className="badge badge-neutral">CRE</span></td>
                    <td><strong>{cre.name}</strong></td>
                    <td><code>{cre.username}</code></td>
                    <td className="performance-note">Unassigned CRE</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(cre)}>Edit CRE</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* LEVEL 1: Franchise KPI Cards */}
      {currentLevel === 1 && (
        franchises.length === 0 ? (
          <section className="panel" style={{ textAlign: 'center', padding: '2.25rem 1.5rem' }}>
            <Building2 size={28} aria-hidden="true" style={{ margin: '0 auto 0.65rem', opacity: 0.65 }} />
            <h3 style={{ marginBottom: '0.35rem' }}>No Franchises Created Yet</h3>
            <p className="performance-note" style={{ marginBottom: '1rem' }}>
              Create your first Franchise to organize GMs, Workshops, CCMs, and CREs.
            </p>
            <button type="button" className="primary-btn compact-btn" onClick={() => openFranchiseModal()}>
              <Plus size={14} aria-hidden="true" /> Create First Franchise
            </button>
          </section>
        ) : (
          <section className="stats-grid">
            {franchises.map((f) => (
              <article key={f.id} className="stat-card" style={{ cursor: 'pointer' }} onClick={() => setSelectedFranchiseId(f.id)}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <p style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                    <Building2 size={15} aria-hidden="true" /> {f.name}
                  </p>
                  <span className={`badge ${f.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{f.status}</span>
                </div>
                <strong>{f.counts?.fleet ?? 0} Vehicles</strong>
                <span>
                  {f.counts?.gms ?? 0} GMs · {f.counts?.workshops ?? 0} Workshops · {f.counts?.ccms ?? 0} CCMs · {f.counts?.cres ?? 0} CREs
                </span>
                {f.location && <span className="performance-note">{f.location}</span>}
              </article>
            ))}
          </section>
        )
      )}

      {/* LEVEL 2: Franchise Details */}
      {currentLevel === 2 && selectedFranchise && (
        <>
          <section className="panel" style={{ marginBottom: '1rem' }}>
            <div className="panel-header">
              <div>
                <h3>{selectedFranchise.name}</h3>
                <span className="performance-note">{selectedFranchise.location || 'No location'} · {selectedFranchise.counts?.fleet ?? 0} active vehicles</span>
              </div>
              <div className="inline-actions">
                <button type="button" className="outline-btn compact-btn" onClick={() => openFranchiseModal(selectedFranchise)}>Edit Franchise</button>
                <button type="button" className="danger-outline-btn compact-btn" onClick={() => openOrgDeletePreview('franchise', selectedFranchise.id)}>
                  <Trash2 size={14} aria-hidden="true" /> Delete Franchise
                </button>
              </div>
            </div>
          </section>

          <section className="panel" style={{ marginBottom: '1rem' }}>
            <div className="panel-header"><h3>GMs ({(hierarchy.gmsByFranchise.get(selectedFranchise.id) || []).length})</h3></div>
            <div className="stats-grid">
              {(hierarchy.gmsByFranchise.get(selectedFranchise.id) || []).map((gm) => {
                const gmWorkshops = hierarchy.workshopsByGm.get(gm.id) || [];
                return (
                  <article key={gm.id} className="stat-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <button type="button" className="text-link" onClick={() => setSelectedGmId(gm.id)}><strong>{gm.name}</strong></button>
                      <span className={`badge ${gm.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{gm.status}</span>
                    </div>
                    <p>{gm.username}</p>
                    <span>{gmWorkshops.length} Workshop{gmWorkshops.length === 1 ? '' : 's'}</span>
                    {renderUserCardActions(gm)}
                  </article>
                );
              })}
            </div>
          </section>

          <section className="panel" style={{ marginBottom: '1rem' }}>
            <div className="panel-header">
              <h3>Workshops ({(hierarchy.workshopsByFranchise.get(selectedFranchise.id) || []).length})</h3>
              <span className="performance-note">Includes independent Workshops without an assigned GM</span>
            </div>
            <div className="stats-grid">
              {(hierarchy.workshopsByFranchise.get(selectedFranchise.id) || []).map((w) => (
                <article key={w.id} className="stat-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button type="button" className="text-link" onClick={() => setSelectedWorkshopId(w.id)}>
                      <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}><Store size={14} /> {w.name}</strong>
                    </button>
                    <span className={`badge ${w.gmUserId ? 'badge-blue' : 'badge-neutral'}`}>{w.gmUserId ? 'GM Assigned' : 'No GM'}</span>
                  </div>
                  <strong>{w.counts?.fleet ?? 0} Vehicles</strong>
                  <span>{w.counts?.ccms ?? 0} CCMs · {w.counts?.cres ?? 0} CREs</span>
                  <div className="inline-actions" style={{ marginTop: '0.5rem' }}>
                    <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopModal(w)}>Edit</button>
                    <button type="button" className="danger-outline-btn compact-btn" onClick={() => openOrgDeletePreview('workshop', w.id)}>Delete</button>
                  </div>
                </article>
              ))}
            </div>
          </section>

          {(hierarchy.franchisePoolCres.get(selectedFranchise.id) || []).length > 0 && (
            <section className="panel" style={{ marginBottom: '1rem' }}>
              <div className="panel-header">
                <h3>Franchise Unassigned CRE Pool ({(hierarchy.franchisePoolCres.get(selectedFranchise.id) || []).length})</h3>
                <span className="performance-note">Surviving CREs ready for Workshop assignment via Allocations</span>
              </div>
              <div className="stats-grid">
                {(hierarchy.franchisePoolCres.get(selectedFranchise.id) || []).map((cre) => (
                  <article key={cre.id} className="stat-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <strong>{cre.name}</strong>
                      <span className="badge badge-neutral">Franchise Pool</span>
                    </div>
                    <p>{cre.username}</p>
                    <span>{cre.assignedCustomerCount || 0} assigned customers</span>
                    {renderUserCardActions(cre)}
                  </article>
                ))}
              </div>
            </section>
          )}

          {deletedOrgUsers.filter((d) => d.franchiseId === selectedFranchise.id).length > 0 && (
            <section className="panel">
              <div className="panel-header"><h3>Archived / Deleted Identities</h3></div>
              <div className="stats-grid">
                {deletedOrgUsers.filter((d) => d.franchiseId === selectedFranchise.id).map((d) => (
                  <article key={d.id} className="stat-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <strong>{d.name}</strong>
                      <span className="badge badge-neutral">Deleted {d.role}</span>
                    </div>
                    <p>{d.username || d.id}</p>
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {/* LEVEL 3: GM Details */}
      {currentLevel === 3 && selectedGm && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h3>GM: {selectedGm.name} ({selectedGm.username})</h3>
              <span className="performance-note">Workshops assigned to this GM</span>
            </div>
            {renderUserCardActions(selectedGm)}
          </div>
          <div className="stats-grid" style={{ marginTop: '0.75rem' }}>
            {(hierarchy.workshopsByGm.get(selectedGm.id) || []).map((w) => (
              <article key={w.id} className="stat-card" style={{ cursor: 'pointer' }} onClick={() => setSelectedWorkshopId(w.id)}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <strong>{w.name}</strong>
                  <span className={`badge ${w.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{w.status}</span>
                </div>
                <strong>{w.counts?.fleet ?? 0} Vehicles</strong>
                <span>{w.counts?.ccms ?? 0} CCMs · {w.counts?.cres ?? 0} CREs</span>
              </article>
            ))}
          </div>
        </section>
      )}

      {/* LEVEL 4: Workshop Details */}
      {currentLevel === 4 && selectedWorkshop && (
        <>
          <section className="panel" style={{ marginBottom: '1rem' }}>
            <div className="panel-header">
              <div>
                <h3>Workshop: {selectedWorkshop.name}</h3>
                <span className="performance-note">
                  {selectedWorkshop.counts?.fleet ?? 0} active vehicles · {selectedWorkshop.gmUserId ? 'GM assigned' : 'Independent (No GM)'}
                </span>
              </div>
              <div className="inline-actions">
                <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopModal(selectedWorkshop)}>Edit Workshop</button>
                <button type="button" className="danger-outline-btn compact-btn" onClick={() => openOrgDeletePreview('workshop', selectedWorkshop.id)}>Delete Workshop</button>
              </div>
            </div>
          </section>

          <section className="panel" style={{ marginBottom: '1rem' }}>
            <div className="panel-header"><h3>CCMs ({(hierarchy.ccmsByWorkshop.get(selectedWorkshop.id) || []).length})</h3></div>
            <div className="stats-grid">
              {(hierarchy.ccmsByWorkshop.get(selectedWorkshop.id) || []).map((ccm) => {
                const cCres = hierarchy.cresByCcmId.get(ccm.ccmId) || [];
                return (
                  <article key={ccm.id} className="stat-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <button type="button" className="text-link" onClick={() => setSelectedCcmId(ccm.id)}><strong>{ccm.name}</strong></button>
                      <span className={`badge ${ccm.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{ccm.status}</span>
                    </div>
                    <p>{ccm.ccmId}{ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''}</p>
                    <span>{cCres.length} CRE{cCres.length === 1 ? '' : 's'}</span>
                    <div className="inline-actions" style={{ marginTop: '0.5rem' }}>
                      <button type="button" className="outline-btn compact-btn" onClick={() => openCcmProfile(ccm)}>Profile</button>
                      {renderUserCardActions(ccm)}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <h3>Independent / Unassigned CREs ({(hierarchy.independentWorkshopCres.get(selectedWorkshop.id) || []).length})</h3>
              <span className="performance-note">CREs operating in this Workshop without a CCM</span>
            </div>
            <div className="stats-grid">
              {(hierarchy.independentWorkshopCres.get(selectedWorkshop.id) || []).map((cre) => (
                <article key={cre.id} className="stat-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <strong>{cre.name}</strong>
                    <span className="badge badge-neutral">Independent CRE</span>
                  </div>
                  <p>{cre.username}</p>
                  <span>{cre.assignedCustomerCount || 0} assigned customers</span>
                  {renderUserCardActions(cre)}
                </article>
              ))}
            </div>
          </section>
        </>
      )}

      {/* LEVEL 5: CCM Details */}
      {currentLevel === 5 && selectedCcm && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h3><Users size={16} aria-hidden="true" /> CCM: {selectedCcm.name} ({selectedCcm.ccmId})</h3>
              <span className="performance-note">Assigned CREs</span>
            </div>
            {renderUserCardActions(selectedCcm)}
          </div>
          <div className="stats-grid" style={{ marginTop: '0.75rem' }}>
            {(hierarchy.cresByCcmId.get(selectedCcm.ccmId) || []).map((cre) => (
              <article key={cre.id} className="stat-card">
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <strong>{cre.name}</strong>
                  <span className={`badge ${cre.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{cre.status}</span>
                </div>
                <p>{cre.username} · {cre.role === 'FREE_SERVICE_CRE' ? 'Free-Service CRE' : 'CRE'}</p>
                <span>{cre.assignedCustomerCount || 0} assigned customers</span>
                {renderUserCardActions(cre)}
              </article>
            ))}
          </div>
        </section>
      )}

      {deleteModal && (
        <div className="user-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !deleteModal.loading) setDeleteModal(null); }}>
          <section className="user-modal-dialog" role="dialog" aria-modal="true">
            <div className="user-modal-form">
              <header className="user-modal-header">
                <div>
                  <h3>Confirm {deleteModal.kind === 'franchise' ? 'Permanent Franchise Deletion' : 'Workshop Deletion'}</h3>
                  <p>Review deleted, retained, and shared records before confirming.</p>
                </div>
                <button type="button" className="user-modal-close" disabled={deleteModal.loading} onClick={() => setDeleteModal(null)}><X size={19} /></button>
              </header>
              {deleteModal.error && <p className="form-alert error" role="alert">{deleteModal.error}</p>}
              {deleteModal.loading && !deleteModal.preview ? (
                <p className="performance-note">Calculating impact preview…</p>
              ) : deleteModal.preview && (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  <p><strong>Will be deleted:</strong> {deleteModal.kind === 'franchise'
                    ? `${deleteModal.preview.deleted.gms} GMs, ${deleteModal.preview.deleted.workshops} Workshops, ${deleteModal.preview.deleted.ccms} CCMs, ${deleteModal.preview.deleted.cres} CREs, ${deleteModal.preview.deleted.vehicles} Vehicles, ${deleteModal.preview.deleted.customers} Customers`
                    : `${deleteModal.preview.deleted.ccms} CCMs, ${deleteModal.preview.deleted.vehicles} Vehicles, ${deleteModal.preview.deleted.customers} Customers, ${deleteModal.preview.deleted.allocations} Allocations`}
                  </p>
                  {deleteModal.kind === 'workshop' && (
                    <p><strong>Moved to Franchise CRE Pool:</strong> {deleteModal.preview.retained.survivingCres} surviving CRE(s) (preserving {deleteModal.preview.retained.creCallLogs} call logs)</p>
                  )}
                  <p><strong>Shared Physical Vehicles Preserved:</strong> {deleteModal.preview.retained.sharedPhysicalVehicles}</p>
                  {(deleteModal.preview.retained.sharedCustomers || 0) > 0 && (
                    <p><strong>Shared Customers Preserved:</strong> {deleteModal.preview.retained.sharedCustomers}</p>
                  )}
                </div>
              )}
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={deleteModal.loading} onClick={() => setDeleteModal(null)}>Cancel</button>
                <button type="button" className="danger-outline-btn" disabled={deleteModal.loading || !deleteModal.preview} onClick={confirmOrgDelete}>
                  {deleteModal.loading ? 'Deleting…' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {orgModal && (
        <div className="user-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !orgSaving) setOrgModal(null); }}>
          <section className="user-modal-dialog" role="dialog" aria-modal="true">
            <form className="user-modal-form" onSubmit={saveOrgModal}>
              <header className="user-modal-header">
                <div>
                  <h3>{orgModal.id ? `Edit ${orgModal.kind === 'franchise' ? 'Franchise' : 'Workshop'}` : `Create ${orgModal.kind === 'franchise' ? 'Franchise' : 'Workshop'}`}</h3>
                  <p>{orgModal.kind === 'workshop' ? 'A workshop may start with 0 CCMs and belongs to one GM.' : 'Official franchise details managed by Admin.'}</p>
                </div>
                <button type="button" className="user-modal-close" disabled={orgSaving} onClick={() => setOrgModal(null)}><X size={19} /></button>
              </header>
              {orgError && <p className="form-alert error user-modal-error" role="alert">{orgError}</p>}
              <fieldset className="user-modal-fields" disabled={orgSaving}>
                <div className="form-grid">
                  <label>Name<input required maxLength="200" value={orgModal.form.name} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, name: e.target.value } }))} /></label>
                  {orgModal.kind === 'workshop' && (
                    <label>Owning GM
                      <select required disabled={Boolean(orgModal.id)} value={orgModal.form.gmUserId} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, gmUserId: e.target.value } }))}>
                        <option value="">Select GM</option>
                        {managedTeams.gms.map((gm) => <option key={gm.id} value={gm.id}>{gm.name}</option>)}
                      </select>
                    </label>
                  )}
                  <label>Location<input maxLength="200" value={orgModal.form.location} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, location: e.target.value } }))} /></label>
                  <label>Address<input maxLength="500" value={orgModal.form.address} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, address: e.target.value } }))} /></label>
                  <label>Contact name<input maxLength="200" value={orgModal.form.contactName} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, contactName: e.target.value } }))} /></label>
                  <label>Contact phone<input value={orgModal.form.contactPhone} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, contactPhone: e.target.value } }))} /></label>
                  <label>Contact email<input type="email" value={orgModal.form.contactEmail} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, contactEmail: e.target.value } }))} /></label>
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={orgSaving} onClick={() => setOrgModal(null)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={orgSaving}><Save size={16} />{orgSaving ? 'Saving…' : 'Save'}</button>
              </div>
            </form>
          </section>
        </div>
      )}

      {userFormOpen && (
        <div
          className={`user-modal-backdrop${userFormClosing ? ' is-closing' : ''}`}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !userSaving) closeUserForm();
          }}
        >
          <section
            className="user-modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="user-form-dialog-title"
            aria-describedby="user-form-dialog-description"
            tabIndex={-1}
            ref={userFormDialogRef}
          >
            <form className="user-modal-form" onSubmit={submitManagedUser}>
              <header className="user-modal-header">
                <div>
                  <h3 id="user-form-dialog-title">{editingUserId ? 'Edit User' : 'Create New Account'}</h3>
                  <p id="user-form-dialog-description">Admin, GM, CCM, CRE, and Free-Service CRE accounts</p>
                </div>
                <button
                  ref={userFormCloseButtonRef}
                  type="button"
                  className="user-modal-close"
                  aria-label="Close user form"
                  title="Close"
                  disabled={userSaving}
                  onClick={() => closeUserForm()}
                >
                  <X size={19} aria-hidden="true" />
                </button>
              </header>
              {managedUsersError && <p className="form-alert error user-modal-error" role="alert">{managedUsersError}</p>}
              <fieldset className="user-modal-fields" disabled={userSaving}>
                <div className="form-grid">
                  <label>Full name<input required maxLength="200" value={userForm.name} onChange={(event) => setUserForm({ ...userForm, name: event.target.value })} /></label>
                  <label>Username<input required minLength="3" maxLength="40" autoComplete="off" name="managed-username" value={userForm.username} onChange={(event) => setUserForm({ ...userForm, username: event.target.value.toLowerCase().replace(/[^a-z0-9@._-]/g, '') })} /></label>
                  <label>Password<input required={!editingUserId} minLength="8" type="password" autoComplete="new-password" name="managed-password" readOnly={!passwordUnlocked} onFocus={() => setPasswordUnlocked(true)} value={userForm.password} onChange={(event) => setUserForm({ ...userForm, password: event.target.value })} placeholder={editingUserId ? 'Leave empty to keep current password' : 'At least 8 characters'} /></label>
                  <label><span>Phone no. <span className="field-optional">(Optional)</span></span><input inputMode="tel" value={userForm.phone} onChange={(event) => setUserForm({ ...userForm, phone: event.target.value })} /></label>
                  <label>Role<select value={userForm.role} onChange={(event) => setUserForm({ ...userForm, role: event.target.value, ccmId: '', gmId: '', franchiseId: '', workshopId: '' })}><option value="ADMIN">ADMIN</option><option value="GM">GM</option><option value="CCM">CCM</option><option value="CRE">CRE</option><option value="FREE_SERVICE_CRE">Free-Service CRE</option></select></label>
                  <label>Dealer code<input value={userForm.dealerCode} onChange={(event) => setUserForm({ ...userForm, dealerCode: event.target.value })} /></label>
                  {userForm.role === 'GM' && (
                    <label>Franchise {gmFranchiseLocked ? '(Permanent)' : ''}
                      <select disabled={gmFranchiseLocked} value={userForm.franchiseId || ''} onChange={(event) => setUserForm({ ...userForm, franchiseId: event.target.value })}>
                        <option value="">Unassigned (Reconcile later)</option>
                        {franchises.map((f) => <option key={f.id} value={f.id}>{f.name}{f.location ? ` · ${f.location}` : ''}</option>)}
                      </select>
                    </label>
                  )}
                  {userForm.role === 'CCM' && <label>GM team<select required disabled={ccmWorkshopLocked} value={userForm.gmId} onChange={(event) => setUserForm({ ...userForm, gmId: event.target.value, workshopId: '' })}><option value="">Select GM</option>{managedTeams.gms.map((gm) => <option key={gm.id} value={gm.id}>{gm.name}{gm.dealerCode ? ` · ${gm.dealerCode}` : ''}</option>)}</select></label>}
                  {userForm.role === 'CCM' && (
                    <label>Workshop {ccmWorkshopLocked ? '(Permanent)' : ''}
                      <select disabled={ccmWorkshopLocked} value={userForm.workshopId || ''} onChange={(event) => setUserForm({ ...userForm, workshopId: event.target.value })}>
                        <option value="">Unassigned (Reconcile later)</option>
                        {gmWorkshopsForForm.map((w) => <option key={w.id} value={w.id}>{w.name}{w.location ? ` · ${w.location}` : ''}</option>)}
                      </select>
                    </label>
                  )}
                  {['CRE', 'FREE_SERVICE_CRE'].includes(userForm.role) && <label>CCM team<select required value={userForm.ccmId} onChange={(event) => setUserForm({ ...userForm, ccmId: event.target.value })}><option value="">Select CCM</option>{managedTeams.ccms.map((ccm) => <option key={ccm.id} value={ccm.ccmId}>{ccm.name}{ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''}</option>)}</select></label>}
                  {userForm.role === 'CRE' && (
                    <fieldset className="full-width-field service-permissions">
                      <legend>Service list access</legend>
                      <div className="service-permission-toggle">
                        <span>Free Service</span>
                        <button type="button" role="switch" aria-checked={userForm.freeServiceEnabled} aria-label="Free Service access" className={`permission-switch ${userForm.freeServiceEnabled ? 'is-on' : ''}`} onClick={() => setUserForm((current) => ({ ...current, freeServiceEnabled: !current.freeServiceEnabled }))}>
                          <span />
                        </button>
                      </div>
                      <div className="service-permission-toggle">
                        <span>Warranty</span>
                        <button type="button" role="switch" aria-checked={userForm.warrantyEnabled} aria-label="Warranty access" className={`permission-switch ${userForm.warrantyEnabled ? 'is-on' : ''}`} onClick={() => setUserForm((current) => ({ ...current, warrantyEnabled: !current.warrantyEnabled }))}>
                          <span />
                        </button>
                      </div>
                    </fieldset>
                  )}
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={userSaving} onClick={() => closeUserForm()}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={userSaving}>
                  <Save size={16} aria-hidden="true" />
                  {userSaving ? 'Saving…' : editingUserId ? 'Save account' : 'Create account'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </section>
  );
}
