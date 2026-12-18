import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Building2, ChevronDown, ChevronRight, Eye, EyeOff, Plus, Save, Store, Trash2, UserCheck, UserCog, Users, X } from 'lucide-react';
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
    userFormContext,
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
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    setShowPassword(false);
  }, [userFormOpen, editingUserId]);
  const [orgModal, setOrgModal] = useState(null);
  const [orgSaving, setOrgSaving] = useState(false);
  const [orgError, setOrgError] = useState('');
  const [orgMessage, setOrgMessage] = useState('');
  const [deleteModal, setDeleteModal] = useState(null); // { kind: 'franchise'|'workshop', id, preview, loading, error }
  const [expandedNodes, setExpandedNodes] = useState({});
  const [topbarTarget, setTopbarTarget] = useState(null);

  useEffect(() => {
    setTopbarTarget(document.getElementById('user-mgmt-topbar-actions'));
  }, []);

  const isNodeExpanded = (key) => Boolean(expandedNodes[key]);
  const toggleTreeNode = (key) => setExpandedNodes((prev) => ({ ...prev, [key]: !prev[key] }));
  const hasAnyExpanded = Object.values(expandedNodes).some(Boolean);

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

  const openWorkshopModal = (workshop = null, defaultGmUserId = '', contextGm = null) => {
    setOrgError('');
    setOrgModal({
      kind: 'workshop',
      id: workshop?.id || null,
      lockedGmName: contextGm?.name || '',
      form: {
        name: workshop?.name || '',
        gmUserId: workshop?.gmUserId || defaultGmUserId || contextGm?.id || '',
        location: workshop?.location || '',
        address: workshop?.address || '',
        contactName: workshop?.contactName || '',
        contactPhone: workshop?.contactPhone || '',
        contactEmail: workshop?.contactEmail || '',
        status: workshop?.status || 'active',
      },
    });
  };

  const openAddGmModal = (franchise) => {
    if (!franchise) return;
    startUserEdit(null, {
      locked: true,
      role: 'GM',
      franchiseId: franchise.id,
      parentLabel: `Franchise: ${franchise.name}`,
    });
  };

  const openAddCcmModal = (workshop) => {
    if (!workshop?.gmUserId) return;
    startUserEdit(null, {
      locked: true,
      role: 'CCM',
      gmId: workshop.gmUserId,
      workshopId: workshop.id,
      parentLabel: `Workshop: ${workshop.name}`,
    });
  };

  const openAddCreModal = (ccm) => {
    if (!ccm?.ccmId) return;
    startUserEdit(null, {
      locked: true,
      role: 'CRE',
      allowCreTypeSwitch: true,
      ccmId: ccm.ccmId,
      parentLabel: `CCM: ${ccm.name} (${ccm.ccmId})`,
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

  const orgKpis = useMemo(() => {
    const gms = managedUsers.filter((u) => u.role === 'GM');
    const ccms = managedUsers.filter((u) => u.role === 'CCM');
    const cres = managedUsers.filter((u) => ['CRE', 'FREE_SERVICE_CRE'].includes(u.role));
    return {
      gms: {
        total: gms.length,
        active: gms.filter((u) => u.status === 'active').length,
        assigned: gms.filter((u) => Boolean(u.franchiseId)).length,
      },
      workshops: {
        total: workshops.length,
        active: workshops.filter((w) => w.status === 'active').length,
        withGm: workshops.filter((w) => Boolean(w.gmUserId)).length,
      },
      ccms: {
        total: ccms.length,
        active: ccms.filter((u) => u.status === 'active').length,
        assigned: ccms.filter((u) => Boolean(u.workshopId)).length,
      },
      cres: {
        total: cres.length,
        active: cres.filter((u) => u.status === 'active').length,
        freeService: cres.filter((u) => u.role === 'FREE_SERVICE_CRE').length,
      },
    };
  }, [managedUsers, workshops]);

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

  const topbarActions = (
    <>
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
      {currentLevel === 1 && (
        <button type="button" className="primary-btn" onClick={() => openFranchiseModal()}>
          <Plus size={16} aria-hidden="true" /> Add Franchise
        </button>
      )}
      {currentLevel === 2 && selectedFranchise && (
        <button type="button" className="primary-btn" onClick={() => openAddGmModal(selectedFranchise)}>
          <Plus size={16} aria-hidden="true" /> Add GM
        </button>
      )}
      {currentLevel === 3 && selectedGm && (
        <button type="button" className="primary-btn" onClick={() => openWorkshopModal(null, selectedGm.id, selectedGm)}>
          <Plus size={16} aria-hidden="true" /> Add Workshop
        </button>
      )}
      {currentLevel === 4 && selectedWorkshop && (
        <button
          type="button"
          className="primary-btn"
          disabled={!selectedWorkshop.gmUserId}
          title={!selectedWorkshop.gmUserId ? 'Assign a GM to this Workshop first before adding a CCM.' : 'Add CCM to this Workshop'}
          onClick={() => openAddCcmModal(selectedWorkshop)}
        >
          <Plus size={16} aria-hidden="true" /> Add CCM
        </button>
      )}
      {currentLevel === 5 && selectedCcm && (
        <button type="button" className="primary-btn" onClick={() => openAddCreModal(selectedCcm)}>
          <Plus size={16} aria-hidden="true" /> Add CRE
        </button>
      )}
    </>
  );

  return (
    <section className="customer-workspace">
      {topbarTarget && createPortal(topbarActions, topbarTarget)}

      {currentLevel > 1 && (
        <nav className="org-breadcrumbs" style={{ marginBottom: '0.75rem' }} aria-label="Organizational breadcrumb">
          <button
            type="button"
            className="org-breadcrumb-btn"
            onClick={() => {
              setSelectedFranchiseId(null);
              setSelectedGmId(null);
              setSelectedWorkshopId(null);
              setSelectedCcmId(null);
            }}
          >
            Organization
          </button>
          {selectedFranchise && (
            <>
              <span>›</span>
              <button
                type="button"
                className={currentLevel === 2 ? 'org-breadcrumb-current' : 'org-breadcrumb-btn'}
                style={currentLevel === 2 ? { border: 'none', background: 'transparent' } : undefined}
                onClick={() => {
                  setSelectedGmId(null);
                  setSelectedWorkshopId(null);
                  setSelectedCcmId(null);
                }}
              >
                {selectedFranchise.name}
              </button>
            </>
          )}
          {selectedGm && (
            <>
              <span>›</span>
              <button
                type="button"
                className={currentLevel === 3 ? 'org-breadcrumb-current' : 'org-breadcrumb-btn'}
                style={currentLevel === 3 ? { border: 'none', background: 'transparent' } : undefined}
                onClick={() => {
                  setSelectedWorkshopId(null);
                  setSelectedCcmId(null);
                }}
              >
                GM: {selectedGm.name}
              </button>
            </>
          )}
          {selectedWorkshop && (
            <>
              <span>›</span>
              <button
                type="button"
                className={currentLevel === 4 ? 'org-breadcrumb-current' : 'org-breadcrumb-btn'}
                style={currentLevel === 4 ? { border: 'none', background: 'transparent' } : undefined}
                onClick={() => setSelectedCcmId(null)}
              >
                Workshop: {selectedWorkshop.name}
              </button>
            </>
          )}
          {selectedCcm && (
            <>
              <span>›</span>
              <span className="org-breadcrumb-current">CCM: {selectedCcm.name}</span>
            </>
          )}
        </nav>
      )}

      {managedUsersError && <p className="form-alert error" role="alert" style={{ marginBottom: '0.75rem' }}>{managedUsersError}</p>}
      {managedUsersMessage && <p className="form-alert success" role="status" style={{ marginBottom: '0.75rem' }}>{managedUsersMessage}</p>}
      {orgMessage && <p className="form-alert success" role="status" style={{ marginBottom: '0.75rem' }}>{orgMessage}</p>}

      {currentLevel === 1 && (
        <section className="org-kpi-grid" aria-label="Organizational summary KPIs">
          <article className="org-kpi-card">
            <div className="org-kpi-top">
              <p className="org-kpi-label">General Managers (GMs)</p>
              <span className="org-kpi-icon org-kpi-icon--gm"><UserCog size={15} aria-hidden="true" /></span>
            </div>
            <strong className="org-kpi-value">{orgKpis.gms.total}</strong>
          </article>
          <article className="org-kpi-card">
            <div className="org-kpi-top">
              <p className="org-kpi-label">Workshops</p>
              <span className="org-kpi-icon org-kpi-icon--workshop"><Store size={15} aria-hidden="true" /></span>
            </div>
            <strong className="org-kpi-value">{orgKpis.workshops.total}</strong>
          </article>
          <article className="org-kpi-card">
            <div className="org-kpi-top">
              <p className="org-kpi-label">Customer Care Managers (CCMs)</p>
              <span className="org-kpi-icon org-kpi-icon--ccm"><Users size={15} aria-hidden="true" /></span>
            </div>
            <strong className="org-kpi-value">{orgKpis.ccms.total}</strong>
          </article>
          <article className="org-kpi-card">
            <div className="org-kpi-top">
              <p className="org-kpi-label">Customer Relationship Executives (CREs)</p>
              <span className="org-kpi-icon org-kpi-icon--cre"><UserCheck size={15} aria-hidden="true" /></span>
            </div>
            <strong className="org-kpi-value">{orgKpis.cres.total}</strong>
          </article>
        </section>
      )}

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

      {/* LEVEL 1: Connected Organizational Hierarchy */}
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
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3>Organizational Hierarchy</h3>
                <p className="performance-note">Franchise → General Manager → Workshop → CCM → CREs</p>
              </div>
              <div className="inline-actions">
                {hasAnyExpanded && (
                  <button type="button" className="outline-btn compact-btn" onClick={() => setExpandedNodes({})}>Collapse All</button>
                )}
              </div>
            </div>
            <div className="org-tree-scroll">
              <div className="org-tree-root">
                {franchises.map((f) => {
                  const fKey = `fr:${f.id}`;
                  const fExpanded = isNodeExpanded(fKey);
                  const fGms = hierarchy.gmsByFranchise.get(f.id) || [];
                  const fIndependentWorkshops = (hierarchy.workshopsByFranchise.get(f.id) || []).filter((w) => !w.gmUserId);
                  const fPoolCres = hierarchy.franchisePoolCres.get(f.id) || [];
                  const renderWorkshopBranch = (w) => {
                    const wKey = `ws:${w.id}`;
                    const wExpanded = isNodeExpanded(wKey);
                    const wCcms = hierarchy.ccmsByWorkshop.get(w.id) || [];
                    const wIndCres = hierarchy.independentWorkshopCres.get(w.id) || [];
                    return (
                      <div key={w.id} className="org-branch-item">
                        <div className="org-branch-group">
                          <div className="org-node-card org-node-card--workshop">
                            <div className="org-node-main">
                              <button type="button" className="org-node-toggle" aria-label="Toggle workshop children" onClick={() => toggleTreeNode(wKey)}>
                                {wExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              </button>
                              <div className="org-node-info">
                                <div className="org-node-title-row">
                                  <button type="button" className="text-link org-node-title" onClick={() => toggleTreeNode(wKey)}>
                                    <Store size={14} aria-hidden="true" style={{ marginRight: '0.3rem', verticalAlign: '-2px' }} />{w.name}
                                  </button>
                                  <span className="badge badge-neutral">Workshop</span>
                                  <span className={`badge ${w.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{w.status}</span>
                                  {!w.gmUserId && <span className="badge badge-warning">Independent (No GM)</span>}
                                </div>
                                <span className="org-node-meta">
                                  {w.location || 'No location'} · {w.counts?.fleet ?? 0} vehicles · {wCcms.length} CCM{wCcms.length === 1 ? '' : 's'} · {w.counts?.cres ?? 0} CREs
                                </span>
                              </div>
                            </div>
                            <div className="org-node-actions">
                              {w.gmUserId && (
                                <button type="button" className="outline-btn compact-btn" onClick={() => openAddCcmModal(w)}>+ CCM</button>
                              )}
                              <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopModal(w)}>Edit</button>
                              <button type="button" className="danger-outline-btn compact-btn" onClick={() => openOrgDeletePreview('workshop', w.id)}>Delete</button>
                            </div>
                          </div>
                          {wExpanded && (
                            <div className="org-children">
                              {wCcms.length === 0 && wIndCres.length === 0 ? (
                                <div className="org-branch-item">
                                  <div className="org-node-card org-node-card--empty">
                                    <span>0 CCMs assigned to this workshop</span>
                                  </div>
                                </div>
                              ) : (
                                <>
                                  {wCcms.map((ccm) => {
                                    const cKey = `ccm:${ccm.id}`;
                                    const cExpanded = isNodeExpanded(cKey);
                                    const cCres = hierarchy.cresByCcmId.get(ccm.ccmId) || [];
                                    return (
                                      <div key={ccm.id} className="org-branch-item">
                                        <div className="org-branch-group">
                                          <div className="org-node-card org-node-card--ccm">
                                            <div className="org-node-main">
                                              <button type="button" className="org-node-toggle" aria-label="Toggle CCM CREs" onClick={() => toggleTreeNode(cKey)}>
                                                {cExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                              </button>
                                              <div className="org-node-info">
                                                <div className="org-node-title-row">
                                                  <button type="button" className="text-link org-node-title" onClick={() => toggleTreeNode(cKey)}>{ccm.name}</button>
                                                  <span className="badge badge-warning">CCM</span>
                                                  <span className={`badge ${ccm.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{ccm.status}</span>
                                                </div>
                                                <span className="org-node-meta">
                                                  <code>{ccm.ccmId}</code>{ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''} · {cCres.length} CRE{cCres.length === 1 ? '' : 's'}
                                                </span>
                                              </div>
                                            </div>
                                            <div className="org-node-actions">
                                              <button type="button" className="outline-btn compact-btn" onClick={() => openAddCreModal(ccm)}>+ CRE</button>
                                              <button type="button" className="outline-btn compact-btn" onClick={() => openCcmProfile(ccm)}>Profile</button>
                                              <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(ccm)}>Edit</button>
                                              {!(currentRole === 'ADMIN' && ccm.id === currentUser.id) && (
                                                <>
                                                  <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(ccm)}>
                                                    {ccm.status === 'active' ? 'Deactivate' : 'Activate'}
                                                  </button>
                                                  <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(ccm)}>Delete</button>
                                                </>
                                              )}
                                            </div>
                                          </div>
                                          {cExpanded && (
                                            <div className="org-children">
                                              {cCres.length === 0 ? (
                                                <div className="org-branch-item">
                                                  <div className="org-node-card org-node-card--empty">
                                                    <span>No CREs assigned to this CCM</span>
                                                  </div>
                                                </div>
                                              ) : cCres.map((cre) => (
                                                <div key={cre.id} className="org-branch-item">
                                                  <div className="org-node-card org-node-card--cre">
                                                    <div className="org-node-main">
                                                      <div className="org-node-info">
                                                        <div className="org-node-title-row">
                                                          <span className="org-node-title">{cre.name}</span>
                                                          <span className="badge badge-neutral">{cre.role === 'FREE_SERVICE_CRE' ? 'Free-Service CRE' : 'CRE'}</span>
                                                          <span className={`badge ${cre.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{cre.status}</span>
                                                        </div>
                                                        <span className="org-node-meta">
                                                          <code>{cre.username}</code> · {cre.assignedCustomerCount || 0} assigned customers
                                                        </span>
                                                      </div>
                                                    </div>
                                                    <div className="org-node-actions">
                                                      <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(cre)}>Edit</button>
                                                      {!(currentRole === 'ADMIN' && cre.id === currentUser.id) && (
                                                        <>
                                                          <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(cre)}>
                                                            {cre.status === 'active' ? 'Deactivate' : 'Activate'}
                                                          </button>
                                                          <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(cre)}>Delete</button>
                                                        </>
                                                      )}
                                                    </div>
                                                  </div>
                                                </div>
                                              ))}
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                  {wIndCres.map((cre) => (
                                    <div key={cre.id} className="org-branch-item">
                                      <div className="org-node-card org-node-card--cre">
                                        <div className="org-node-main">
                                          <div className="org-node-info">
                                            <div className="org-node-title-row">
                                              <span className="org-node-title">{cre.name}</span>
                                              <span className="badge badge-neutral">Independent CRE</span>
                                              <span className={`badge ${cre.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{cre.status}</span>
                                            </div>
                                            <span className="org-node-meta">
                                              <code>{cre.username}</code> · {cre.assignedCustomerCount || 0} assigned customers
                                            </span>
                                          </div>
                                        </div>
                                        <div className="org-node-actions">
                                          <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(cre)}>Edit</button>
                                          <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(cre)}>
                                            {cre.status === 'active' ? 'Deactivate' : 'Activate'}
                                          </button>
                                          <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(cre)}>Delete</button>
                                        </div>
                                      </div>
                                    </div>
                                  ))}
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  };

                  return (
                    <div key={f.id} className="org-branch-group">
                      <div className="org-node-card org-node-card--franchise">
                        <div className="org-node-main">
                          <button type="button" className="org-node-toggle" aria-label="Toggle franchise hierarchy" onClick={() => toggleTreeNode(fKey)}>
                            {fExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </button>
                          <div className="org-node-info">
                            <div className="org-node-title-row">
                              <button type="button" className="text-link org-node-title" onClick={() => toggleTreeNode(fKey)}>
                                <Building2 size={15} aria-hidden="true" style={{ marginRight: '0.35rem', verticalAlign: '-2px' }} />{f.name}
                              </button>
                              <span className="badge badge-blue">Franchise</span>
                              <span className={`badge ${f.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{f.status}</span>
                            </div>
                            <span className="org-node-meta">
                              {f.location || 'No location'} · {f.counts?.fleet ?? 0} vehicles · {f.counts?.gms ?? 0} GMs · {f.counts?.workshops ?? 0} Workshops · {f.counts?.ccms ?? 0} CCMs · {f.counts?.cres ?? 0} CREs
                            </span>
                          </div>
                        </div>
                        <div className="org-node-actions">
                          <button type="button" className="outline-btn compact-btn" onClick={() => openAddGmModal(f)}>+ GM</button>
                          <button type="button" className="outline-btn compact-btn" onClick={() => openFranchiseModal(f)}>Edit</button>
                          <button type="button" className="danger-outline-btn compact-btn" onClick={() => openOrgDeletePreview('franchise', f.id)}>Delete</button>
                        </div>
                      </div>
                      {fExpanded && (
                        <div className="org-children">
                          {fGms.length === 0 && fIndependentWorkshops.length === 0 && fPoolCres.length === 0 ? (
                            <div className="org-branch-item">
                              <div className="org-node-card org-node-card--empty">
                                <span>No GMs or Workshops assigned to this franchise yet</span>
                              </div>
                            </div>
                          ) : (
                            <>
                              {fGms.map((gm) => {
                                const gmKey = `gm:${gm.id}`;
                                const gmExpanded = isNodeExpanded(gmKey);
                                const gmWorkshops = (hierarchy.workshopsByGm.get(gm.id) || []).filter(
                                  (w) => !w.franchiseId || w.franchiseId === f.id,
                                );
                                return (
                                  <div key={gm.id} className="org-branch-item">
                                    <div className="org-branch-group">
                                      <div className="org-node-card org-node-card--gm">
                                        <div className="org-node-main">
                                          <button type="button" className="org-node-toggle" aria-label="Toggle GM workshops" onClick={() => toggleTreeNode(gmKey)}>
                                            {gmExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                          </button>
                                          <div className="org-node-info">
                                            <div className="org-node-title-row">
                                              <button type="button" className="text-link org-node-title" onClick={() => toggleTreeNode(gmKey)}>{gm.name}</button>
                                              <span className="badge badge-blue">GM</span>
                                              <span className={`badge ${gm.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{gm.status}</span>
                                            </div>
                                            <span className="org-node-meta">
                                              <code>{gm.username}</code> · {gmWorkshops.length} Workshop{gmWorkshops.length === 1 ? '' : 's'}
                                            </span>
                                          </div>
                                        </div>
                                        <div className="org-node-actions">
                                          <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopModal(null, gm.id, gm)}>+ Workshop</button>
                                          <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(gm)}>Edit</button>
                                          <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(gm)}>
                                            {gm.status === 'active' ? 'Deactivate' : 'Activate'}
                                          </button>
                                          <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(gm)}>Delete</button>
                                        </div>
                                      </div>
                                      {gmExpanded && (
                                        <div className="org-children">
                                          {gmWorkshops.length === 0 ? (
                                            <div className="org-branch-item">
                                              <div className="org-node-card org-node-card--empty">
                                                <span>No Workshops assigned to this GM</span>
                                              </div>
                                            </div>
                                          ) : gmWorkshops.map((w) => renderWorkshopBranch(w))}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                              {fIndependentWorkshops.map((w) => renderWorkshopBranch(w))}
                              {fPoolCres.map((cre) => (
                                <div key={cre.id} className="org-branch-item">
                                  <div className="org-node-card org-node-card--cre">
                                    <div className="org-node-main">
                                      <div className="org-node-info">
                                        <div className="org-node-title-row">
                                          <span className="org-node-title">{cre.name}</span>
                                          <span className="badge badge-neutral">Franchise Pool CRE</span>
                                          <span className={`badge ${cre.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{cre.status}</span>
                                        </div>
                                        <span className="org-node-meta">
                                          <code>{cre.username}</code> · {cre.assignedCustomerCount || 0} assigned customers
                                        </span>
                                      </div>
                                    </div>
                                    <div className="org-node-actions">
                                      <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(cre)}>Edit</button>
                                      <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(cre)}>
                                        {cre.status === 'active' ? 'Deactivate' : 'Activate'}
                                      </button>
                                      <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(cre)}>Delete</button>
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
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

      {/* LEVEL 1: Platform Administrators (kept separate from Franchise hierarchy) */}
      {currentLevel === 1 && managedUsers.some((u) => u.role === 'ADMIN') && (
        <section className="panel" style={{ marginTop: '1rem' }}>
          <div className="panel-header">
            <div>
              <h3>Platform Administrators ({managedUsers.filter((u) => u.role === 'ADMIN').length})</h3>
              <p className="performance-note">System-wide Avenor administrators (managed outside dealership franchises).</p>
            </div>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Username</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {managedUsers.filter((u) => u.role === 'ADMIN').map((admin) => (
                  <tr key={admin.id}>
                    <td><strong>{admin.name}</strong></td>
                    <td><code>{admin.username}</code></td>
                    <td><span className={`badge ${admin.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{admin.status}</span></td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="inline-actions" style={{ justifyContent: 'flex-end' }}>
                        <button type="button" className="outline-btn compact-btn" onClick={() => startUserEdit(admin)}>Edit</button>
                        {admin.id !== currentUser?.id && (
                          <>
                            <button type="button" className="outline-btn compact-btn" onClick={() => toggleManagedUserStatus(admin)}>
                              {admin.status === 'active' ? 'Deactivate' : 'Activate'}
                            </button>
                            <button type="button" className="danger-outline-btn compact-btn" onClick={() => deleteManagedAccount(admin)}>Delete</button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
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
                <div className="table-scroll" style={{ marginBottom: '0.75rem' }}>
                  <table>
                    <tbody>
                      <tr>
                        <td><strong>Records to Delete</strong></td>
                        <td>
                          {deleteModal.kind === 'franchise'
                            ? `${deleteModal.preview.deleted.gms} GMs, ${deleteModal.preview.deleted.workshops} Workshops, ${deleteModal.preview.deleted.ccms} CCMs, ${deleteModal.preview.deleted.cres} CREs, ${deleteModal.preview.deleted.vehicles} Vehicles, ${deleteModal.preview.deleted.customers} Customers`
                            : `${deleteModal.preview.deleted.ccms} CCMs, ${deleteModal.preview.deleted.vehicles} Vehicles, ${deleteModal.preview.deleted.customers} Customers, ${deleteModal.preview.deleted.allocations} Allocations`}
                        </td>
                      </tr>
                      {deleteModal.kind === 'workshop' && (
                        <tr>
                          <td><strong>Moved to Franchise CRE Pool</strong></td>
                          <td>{deleteModal.preview.retained.survivingCres} surviving CRE(s) ({deleteModal.preview.retained.creCallLogs} call logs preserved)</td>
                        </tr>
                      )}
                      <tr>
                        <td><strong>Shared Physical Vehicles Preserved</strong></td>
                        <td>{deleteModal.preview.retained.sharedPhysicalVehicles}</td>
                      </tr>
                      {(deleteModal.preview.retained.sharedCustomers || 0) > 0 && (
                        <tr>
                          <td><strong>Shared Customers Preserved</strong></td>
                          <td>{deleteModal.preview.retained.sharedCustomers}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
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
                  <h3>{orgModal.id ? `Edit ${orgModal.kind === 'franchise' ? 'Franchise' : 'Workshop'}` : `Add ${orgModal.kind === 'franchise' ? 'Franchise' : 'Workshop'}`}</h3>
                  <p>{orgModal.kind === 'workshop' ? 'Workshops start with 0 CCMs and belong to one General Manager.' : 'Top-level dealership franchise managed by Admin.'}</p>
                </div>
                <button type="button" className="user-modal-close" disabled={orgSaving} onClick={() => setOrgModal(null)}><X size={19} /></button>
              </header>
              {orgError && <p className="form-alert error user-modal-error" role="alert">{orgError}</p>}
              {orgModal.kind === 'workshop' && orgModal.lockedGmName && (
                <div className="org-context-banner">
                  <span><strong>Parent GM:</strong> {orgModal.lockedGmName}</span>
                  <span className="badge badge-blue">Auto-assigned</span>
                </div>
              )}
              <fieldset className="user-modal-fields" disabled={orgSaving}>
                <div className="org-form-section">
                  <p className="org-form-section-title">General Details</p>
                  <div className="form-grid">
                    <label>
                      <span>{orgModal.kind === 'franchise' ? 'Franchise name' : 'Workshop name'}<span className="org-required-star">*</span></span>
                      <input required maxLength="200" placeholder={orgModal.kind === 'franchise' ? 'e.g. ABC Motors' : 'e.g. Ahmedabad Central'} value={orgModal.form.name} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, name: e.target.value } }))} />
                    </label>
                    {orgModal.kind === 'workshop' && !orgModal.lockedGmName && (
                      <label>
                        <span>Owning GM<span className="org-required-star">*</span></span>
                        <select required disabled={Boolean(orgModal.id)} value={orgModal.form.gmUserId} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, gmUserId: e.target.value } }))}>
                          <option value="">Select GM</option>
                          {managedTeams.gms.map((gm) => <option key={gm.id} value={gm.id}>{gm.name}</option>)}
                        </select>
                      </label>
                    )}
                    <label>Location<input maxLength="200" placeholder="City / Region" value={orgModal.form.location} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, location: e.target.value } }))} /></label>
                    <label>Address<input maxLength="500" placeholder="Street address" value={orgModal.form.address} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, address: e.target.value } }))} /></label>
                  </div>
                </div>
                <div className="org-form-section">
                  <p className="org-form-section-title">Primary Contact (Optional)</p>
                  <div className="form-grid">
                    <label>Contact name<input maxLength="200" value={orgModal.form.contactName} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, contactName: e.target.value } }))} /></label>
                    <label>Contact phone<input inputMode="tel" value={orgModal.form.contactPhone} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, contactPhone: e.target.value } }))} /></label>
                    <label>Contact email<input type="email" value={orgModal.form.contactEmail} onChange={(e) => setOrgModal((m) => ({ ...m, form: { ...m.form, contactEmail: e.target.value } }))} /></label>
                  </div>
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={orgSaving} onClick={() => setOrgModal(null)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={orgSaving}><Save size={16} />{orgSaving ? 'Saving…' : orgModal.id ? 'Save changes' : `Create ${orgModal.kind === 'franchise' ? 'Franchise' : 'Workshop'}`}</button>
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
                  <h3 id="user-form-dialog-title">
                    {editingUserId
                      ? `Edit ${editingAccount?.role === 'FREE_SERVICE_CRE' ? 'Free-Service CRE' : editingAccount?.role || 'User'}`
                      : userFormContext?.role === 'GM'
                        ? 'Add General Manager (GM)'
                        : userFormContext?.role === 'CCM'
                          ? 'Add Customer Care Manager (CCM)'
                          : userFormContext?.locked
                            ? 'Add Customer Relationship Executive (CRE)'
                            : 'Create Account'}
                  </h3>
                  <p id="user-form-dialog-description">
                    {userFormContext?.parentLabel
                      ? `Creating under ${userFormContext.parentLabel}`
                      : 'Update account credentials, contact details, and permissions.'}
                  </p>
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
              {userFormContext?.parentLabel && (
                <div className="org-context-banner">
                  <span><strong>Assigned to:</strong> {userFormContext.parentLabel}</span>
                  <span className="badge badge-blue">Locked by hierarchy</span>
                </div>
              )}
              <fieldset className="user-modal-fields" disabled={userSaving}>
                <div className="org-form-section">
                  <p className="org-form-section-title">Account Identity &amp; Credentials</p>
                  <div className="form-grid">
                    <label>
                      <span>Full name<span className="org-required-star">*</span></span>
                      <input required maxLength="200" placeholder="Full name" value={userForm.name} onChange={(event) => setUserForm({ ...userForm, name: event.target.value })} />
                    </label>
                    <label>
                      <span>Username<span className="org-required-star">*</span></span>
                      <input required minLength="3" maxLength="40" autoComplete="off" name="managed-username" placeholder="e.g. john.smith" value={userForm.username} onChange={(event) => setUserForm({ ...userForm, username: event.target.value.toLowerCase().replace(/[^a-z0-9@._-]/g, '') })} />
                    </label>
                    <label>
                      <span>Password{!editingUserId && <span className="org-required-star">*</span>}</span>
                      <div className="password-input-wrap">
                        <input
                          required={!editingUserId}
                          minLength="8"
                          type={showPassword ? 'text' : 'password'}
                          autoComplete="new-password"
                          name="managed-password"
                          readOnly={!passwordUnlocked}
                          onFocus={() => setPasswordUnlocked(true)}
                          value={userForm.password}
                          onChange={(event) => setUserForm({ ...userForm, password: event.target.value })}
                          placeholder={editingUserId ? 'Leave empty to keep current password' : 'At least 8 characters'}
                        />
                        <button
                          type="button"
                          className="password-toggle-btn"
                          onClick={() => setShowPassword((visible) => !visible)}
                          aria-label={showPassword ? 'Hide password' : 'Show password'}
                          title={showPassword ? 'Hide password' : 'Show password'}
                        >
                          {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                        </button>
                      </div>
                      {editingUserId && (
                        <small className="field-hint">Existing passwords are encrypted (one-way bcrypt) and cannot be retrieved; enter a new password to reset.</small>
                      )}
                    </label>
                    <label><span>Phone no. <span className="field-optional">(Optional)</span></span><input inputMode="tel" value={userForm.phone} onChange={(event) => setUserForm({ ...userForm, phone: event.target.value })} /></label>
                  </div>
                </div>

                <div className="org-form-section">
                  <p className="org-form-section-title">Role &amp; Organizational Assignment</p>
                  <div className="form-grid">
                    {userFormContext?.allowCreTypeSwitch ? (
                      <label>
                        <span>CRE Type<span className="org-required-star">*</span></span>
                        <select value={userForm.role} onChange={(event) => setUserForm({ ...userForm, role: event.target.value })}>
                          <option value="CRE">Standard CRE</option>
                          <option value="FREE_SERVICE_CRE">Free-Service CRE</option>
                        </select>
                      </label>
                    ) : !userFormContext?.locked && (
                      <label>
                        <span>Role<span className="org-required-star">*</span></span>
                        <select disabled={Boolean(editingUserId)} value={userForm.role} onChange={(event) => setUserForm({ ...userForm, role: event.target.value, ccmId: '', gmId: '', franchiseId: '', workshopId: '' })}>
                          <option value="ADMIN">ADMIN</option>
                          <option value="GM">GM</option>
                          <option value="CCM">CCM</option>
                          <option value="CRE">CRE</option>
                          <option value="FREE_SERVICE_CRE">Free-Service CRE</option>
                        </select>
                      </label>
                    )}
                    <label><span>Dealer code <span className="field-optional">(Optional)</span></span><input value={userForm.dealerCode} onChange={(event) => setUserForm({ ...userForm, dealerCode: event.target.value })} /></label>
                    {!userFormContext?.locked && userForm.role === 'GM' && (
                      <label>
                        <span>Franchise</span>
                        <select disabled={gmFranchiseLocked} value={userForm.franchiseId || ''} onChange={(event) => setUserForm({ ...userForm, franchiseId: event.target.value })}>
                          <option value="">Unassigned (Reconcile later)</option>
                          {franchises.map((f) => <option key={f.id} value={f.id}>{f.name}{f.location ? ` · ${f.location}` : ''}</option>)}
                        </select>
                        {gmFranchiseLocked && <span className="performance-note">Franchise assignment is permanent once assigned.</span>}
                      </label>
                    )}
                    {!userFormContext?.locked && userForm.role === 'CCM' && (
                      <label>
                        <span>GM team<span className="org-required-star">*</span></span>
                        <select required disabled={ccmWorkshopLocked} value={userForm.gmId} onChange={(event) => setUserForm({ ...userForm, gmId: event.target.value, workshopId: '' })}>
                          <option value="">Select GM</option>
                          {managedTeams.gms.map((gm) => <option key={gm.id} value={gm.id}>{gm.name}{gm.dealerCode ? ` · ${gm.dealerCode}` : ''}</option>)}
                        </select>
                      </label>
                    )}
                    {!userFormContext?.locked && userForm.role === 'CCM' && (
                      <label>
                        <span>Workshop</span>
                        <select disabled={ccmWorkshopLocked} value={userForm.workshopId || ''} onChange={(event) => setUserForm({ ...userForm, workshopId: event.target.value })}>
                          <option value="">Unassigned (Reconcile later)</option>
                          {gmWorkshopsForForm.map((w) => <option key={w.id} value={w.id}>{w.name}{w.location ? ` · ${w.location}` : ''}</option>)}
                        </select>
                        {ccmWorkshopLocked && <span className="performance-note">Workshop assignment is permanent once assigned.</span>}
                      </label>
                    )}
                    {!userFormContext?.locked && ['CRE', 'FREE_SERVICE_CRE'].includes(userForm.role) && (
                      <label>
                        <span>CCM team<span className="org-required-star">*</span></span>
                        <select required value={userForm.ccmId} onChange={(event) => setUserForm({ ...userForm, ccmId: event.target.value })}>
                          <option value="">Select CCM</option>
                          {managedTeams.ccms.map((ccm) => <option key={ccm.id} value={ccm.ccmId}>{ccm.name}{ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''}</option>)}
                        </select>
                      </label>
                    )}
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
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={userSaving} onClick={() => closeUserForm()}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={userSaving}>
                  <Save size={16} aria-hidden="true" />
                  {userSaving ? 'Saving…' : editingUserId ? 'Save account' : userFormContext?.role === 'GM' ? 'Create GM' : userFormContext?.role === 'CCM' ? 'Create CCM' : userFormContext?.locked ? 'Create CRE' : 'Create account'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </section>
  );
}
