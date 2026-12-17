import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Building2, ChevronDown, ChevronRight, Plus, Save, Store, UserCheck, Users, X } from 'lucide-react';
import api from '../../lib/api.js';

export default function GmTeamsPanel() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [franchise, setFranchise] = useState(null);
  const [workshops, setWorkshops] = useState([]);
  const [ccms, setCcms] = useState([]);
  const [cres, setCres] = useState([]);
  const [expanded, setExpanded] = useState({});

  const [workshopModal, setWorkshopModal] = useState(null);
  const [memberModal, setMemberModal] = useState(null);
  const [saving, setSaving] = useState(false);
  const [topbarTarget, setTopbarTarget] = useState(null);

  useEffect(() => {
    setTopbarTarget(document.getElementById('gm-teams-topbar-actions'));
  }, []);

  async function loadTeams() {
    setLoading(true);
    setError('');
    try {
      const response = await api.get('/gm/teams');
      setFranchise(response.data.franchise || null);
      setWorkshops(response.data.workshops || []);
      setCcms(response.data.ccms || []);
      setCres(response.data.cres || []);
    } catch (err) {
      setError(err.response?.data?.message || 'Could not load workshops and teams.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTeams();
  }, []);

  const toggleNode = (key) => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  const isNodeOpen = (key) => Boolean(expanded[key]);
  const hasAnyExpanded = Object.values(expanded).some(Boolean);

  const grouped = useMemo(() => {
    const ccmsByWorkshop = new Map();
    const cresByCcmId = new Map();
    for (const ccm of ccms) {
      const key = ccm.workshopId || '__unassigned__';
      if (!ccmsByWorkshop.has(key)) ccmsByWorkshop.set(key, []);
      ccmsByWorkshop.get(key).push(ccm);
    }
    for (const cre of cres) {
      if (!cre.ccmId) continue;
      if (!cresByCcmId.has(cre.ccmId)) cresByCcmId.set(cre.ccmId, []);
      cresByCcmId.get(cre.ccmId).push(cre);
    }
    return { ccmsByWorkshop, cresByCcmId };
  }, [ccms, cres]);

  const openWorkshopForm = (workshop = null) => {
    setError('');
    setMessage('');
    setWorkshopModal({
      id: workshop?.id || null,
      form: {
        name: workshop?.name || '',
        location: workshop?.location || '',
        address: workshop?.address || '',
        contactName: workshop?.contactName || '',
        contactPhone: workshop?.contactPhone || '',
        contactEmail: workshop?.contactEmail || '',
      },
    });
  };

  const openMemberForm = (member = null, defaults = {}) => {
    setError('');
    setMessage('');
    setMemberModal({
      id: member?.id || null,
      lockedWorkshop: Boolean(member?.role === 'CCM' && member?.workshopId),
      lockedContext: Boolean(!member && defaults.lockedContext),
      allowCreTypeSwitch: Boolean(!member && defaults.allowCreTypeSwitch),
      parentLabel: defaults.parentLabel || '',
      form: {
        name: member?.name || '',
        username: member?.username || '',
        password: '',
        role: member?.role || defaults.role || 'CRE',
        phone: member?.phone || '',
        dealerCode: member?.dealerCode || '',
        workshopId: member?.workshopId || defaults.workshopId || '',
        ccmId: member?.ccmId || defaults.ccmId || '',
        freeServiceEnabled: member?.freeServiceEnabled === true,
        warrantyEnabled: member?.warrantyEnabled === true,
      },
    });
  };

  async function saveWorkshop(event) {
    event.preventDefault();
    if (!workshopModal) return;
    setSaving(true);
    setError('');
    try {
      if (workshopModal.id) {
        await api.patch(`/gm/workshops/${workshopModal.id}`, workshopModal.form);
        setMessage('Workshop updated.');
      } else {
        await api.post('/gm/workshops', workshopModal.form);
        setMessage('Workshop created.');
      }
      setWorkshopModal(null);
      await loadTeams();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not save workshop.');
    } finally {
      setSaving(false);
    }
  }

  async function saveMember(event) {
    event.preventDefault();
    if (!memberModal) return;
    setSaving(true);
    setError('');
    try {
      const payload = {
        ...memberModal.form,
        phone: memberModal.form.phone || null,
        dealerCode: memberModal.form.dealerCode || null,
        password: memberModal.form.password || undefined,
        workshopId: memberModal.form.role === 'CCM' ? (memberModal.form.workshopId || undefined) : undefined,
        ccmId: ['CRE', 'FREE_SERVICE_CRE'].includes(memberModal.form.role)
          ? (memberModal.form.ccmId || undefined)
          : undefined,
      };
      if (memberModal.id) {
        const res = await api.patch(`/gm/teams/members/${memberModal.id}`, payload);
        setMessage(res.data.pendingCustomers
          ? `Member updated. ${res.data.pendingCustomers} customer(s) placed in pending redistribution.`
          : 'Team member updated.');
      } else {
        await api.post('/gm/teams/members', payload);
        setMessage('Team member created.');
      }
      setMemberModal(null);
      await loadTeams();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not save team member.');
    } finally {
      setSaving(false);
    }
  }

  async function toggleStatus(member) {
    const nextStatus = member.status === 'active' ? 'inactive' : 'active';
    setError('');
    setMessage('');
    try {
      await api.patch(`/gm/teams/members/${member.id}/status`, { status: nextStatus });
      setMessage(`${member.name} is now ${nextStatus}.`);
      await loadTeams();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not update member status.');
    }
  }

  const unassignedCcms = grouped.ccmsByWorkshop.get('__unassigned__') || [];
  const activeCcms = ccms.filter((c) => c.status === 'active');

  return (
    <section className="customer-workspace">
      {topbarTarget && createPortal(
        <button type="button" className="primary-btn" onClick={() => openWorkshopForm()}>
          <Plus size={16} aria-hidden="true" /> Add Workshop
        </button>,
        topbarTarget,
      )}

      {error && <p className="form-alert error" role="alert" style={{ marginBottom: '0.75rem' }}>{error}</p>}
      {message && <p className="form-alert success" role="status" style={{ marginBottom: '0.75rem' }}>{message}</p>}

      <section className="org-kpi-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }} aria-label="GM team summary KPIs">
        <article className="org-kpi-card">
          <div className="org-kpi-top">
            <p className="org-kpi-label">Workshops</p>
            <span className="org-kpi-icon org-kpi-icon--workshop"><Store size={15} aria-hidden="true" /></span>
          </div>
          <strong className="org-kpi-value">{workshops.length}</strong>
        </article>
        <article className="org-kpi-card">
          <div className="org-kpi-top">
            <p className="org-kpi-label">Customer Care Managers (CCMs)</p>
            <span className="org-kpi-icon org-kpi-icon--ccm"><Users size={15} aria-hidden="true" /></span>
          </div>
          <strong className="org-kpi-value">{ccms.length}</strong>
        </article>
        <article className="org-kpi-card">
          <div className="org-kpi-top">
            <p className="org-kpi-label">Customer Relationship Executives (CREs)</p>
            <span className="org-kpi-icon org-kpi-icon--cre"><UserCheck size={15} aria-hidden="true" /></span>
          </div>
          <strong className="org-kpi-value">{cres.length}</strong>
        </article>
      </section>

      <section className="panel" style={{ marginBottom: '1rem' }}>
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <Building2 size={18} aria-hidden="true" />
            <div>
              <h3>{franchise ? franchise.name : 'Franchise Not Yet Assigned'}</h3>
              <span className="performance-note">
                {franchise
                  ? [franchise.location, franchise.address, franchise.contactPhone].filter(Boolean).join(' · ') || 'Read-only franchise profile'
                  : 'Contact Admin to link your GM account to a Franchise.'}
              </span>
            </div>
          </div>
          <span className="badge badge-blue">Franchise</span>
        </div>
      </section>

      {unassignedCcms.length > 0 && (
        <section className="panel" style={{ marginBottom: '1rem' }}>
          <div className="panel-header">
            <div>
              <h3>CCMs Pending Workshop Assignment ({unassignedCcms.length})</h3>
              <p className="performance-note">Assign each CCM to an active workshop to complete team setup.</p>
            </div>
            <span className="badge badge-warning">{unassignedCcms.length} pending</span>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>CCM ID</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {unassignedCcms.map((ccm) => (
                  <tr key={ccm.id}>
                    <td><strong>{ccm.name}</strong></td>
                    <td><code>{ccm.ccmId}</code></td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(ccm)}>Assign Workshop</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <div>
            <h3>Workshops &amp; Teams Hierarchy</h3>
            <p className="performance-note">Workshop → Customer Care Manager (CCM) → CREs</p>
          </div>
          <div className="inline-actions">
            {hasAnyExpanded && (
              <button type="button" className="outline-btn compact-btn" onClick={() => setExpanded({})}>Collapse All</button>
            )}
          </div>
        </div>
        {!loading && workshops.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '1.75rem 1rem' }}>
            <Store size={26} aria-hidden="true" style={{ margin: '0 auto 0.5rem', opacity: 0.6 }} />
            <p className="empty-state" style={{ marginBottom: '0.75rem' }}>No workshops created under your GM scope yet.</p>
            <button type="button" className="primary-btn compact-btn" onClick={() => openWorkshopForm()}>
              <Plus size={14} aria-hidden="true" /> Add Workshop
            </button>
          </div>
        ) : (
          <div className="org-tree-scroll">
            <div className="org-tree-root">
              {workshops.map((w) => {
                const wKey = `gm-w:${w.id}`;
                const wOpen = isNodeOpen(wKey);
                const wCcms = grouped.ccmsByWorkshop.get(w.id) || [];
                return (
                  <div key={w.id} className="org-branch-group">
                    <div className="org-node-card org-node-card--workshop">
                      <div className="org-node-main">
                        <button type="button" className="org-node-toggle" aria-label="Toggle workshop CCMs" onClick={() => toggleNode(wKey)}>
                          {wOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                        <div className="org-node-info">
                          <div className="org-node-title-row">
                            <button type="button" className="text-link org-node-title" onClick={() => toggleNode(wKey)}>
                              <Store size={14} aria-hidden="true" style={{ marginRight: '0.3rem', verticalAlign: '-2px' }} />{w.name}
                            </button>
                            <span className="badge badge-neutral">Workshop</span>
                            <span className={`badge ${w.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{w.status || 'active'}</span>
                          </div>
                          <span className="org-node-meta">
                            {w.location || 'No location'} · {wCcms.length} CCM{wCcms.length === 1 ? '' : 's'}
                          </span>
                        </div>
                      </div>
                      <div className="org-node-actions">
                        <button
                          type="button"
                          className="outline-btn compact-btn"
                          onClick={() => openMemberForm(null, { role: 'CCM', workshopId: w.id, lockedContext: true, parentLabel: `Workshop: ${w.name}` })}
                        >
                          + Add CCM
                        </button>
                        <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopForm(w)}>Edit Workshop</button>
                      </div>
                    </div>

                    {wOpen && (
                      <div className="org-children">
                        {wCcms.length === 0 ? (
                          <div className="org-branch-item">
                            <div className="org-node-card org-node-card--empty">
                              <span>0 CCMs assigned to this workshop yet</span>
                            </div>
                          </div>
                        ) : wCcms.map((ccm) => {
                          const cKey = `gm-c:${ccm.id}`;
                          const cOpen = isNodeOpen(cKey);
                          const cCres = grouped.cresByCcmId.get(ccm.ccmId) || [];
                          return (
                            <div key={ccm.id} className="org-branch-item">
                              <div className="org-branch-group">
                                <div className="org-node-card org-node-card--ccm">
                                  <div className="org-node-main">
                                    <button type="button" className="org-node-toggle" aria-label="Toggle CCM CREs" onClick={() => toggleNode(cKey)}>
                                      {cOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                    </button>
                                    <div className="org-node-info">
                                      <div className="org-node-title-row">
                                        <button type="button" className="text-link org-node-title" onClick={() => toggleNode(cKey)}>{ccm.name}</button>
                                        <span className="badge badge-warning">CCM</span>
                                        <span className={`badge ${ccm.status === 'active' ? 'badge-blue' : 'badge-neutral'}`}>{ccm.status}</span>
                                      </div>
                                      <span className="org-node-meta">
                                        <code>{ccm.ccmId}</code>{ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''} · {cCres.length} CRE{cCres.length === 1 ? '' : 's'}
                                      </span>
                                    </div>
                                  </div>
                                  <div className="org-node-actions">
                                    <button
                                      type="button"
                                      className="outline-btn compact-btn"
                                      onClick={() => openMemberForm(null, { role: 'CRE', ccmId: ccm.ccmId, lockedContext: true, allowCreTypeSwitch: true, parentLabel: `CCM: ${ccm.name} (${ccm.ccmId})` })}
                                    >
                                      + Add CRE
                                    </button>
                                    <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(ccm)}>Edit</button>
                                    <button type="button" className="outline-btn compact-btn" onClick={() => toggleStatus(ccm)}>
                                      {ccm.status === 'active' ? 'Deactivate' : 'Activate'}
                                    </button>
                                  </div>
                                </div>

                                {cOpen && (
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
                                              <span className="org-node-meta"><code>{cre.username}</code></span>
                                            </div>
                                          </div>
                                          <div className="org-node-actions">
                                            <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(cre)}>Edit / Reassign</button>
                                            <button type="button" className="outline-btn compact-btn" onClick={() => toggleStatus(cre)}>
                                              {cre.status === 'active' ? 'Deactivate' : 'Activate'}
                                            </button>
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
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {workshopModal && (
        <div className="user-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setWorkshopModal(null); }}>
          <section className="user-modal-dialog" role="dialog" aria-modal="true">
            <form className="user-modal-form" onSubmit={saveWorkshop}>
              <header className="user-modal-header">
                <div>
                  <h3>{workshopModal.id ? 'Edit Workshop' : 'Add Workshop'}</h3>
                  <p>Workshops belong to your GM scope and start with 0 CCMs.</p>
                </div>
                <button type="button" className="user-modal-close" disabled={saving} onClick={() => setWorkshopModal(null)}><X size={19} /></button>
              </header>
              <fieldset className="user-modal-fields" disabled={saving}>
                <div className="org-form-section">
                  <p className="org-form-section-title">General Details</p>
                  <div className="form-grid">
                    <label><span>Workshop name<span className="org-required-star">*</span></span><input required maxLength="200" value={workshopModal.form.name} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, name: e.target.value } }))} /></label>
                    <label>Location<input maxLength="200" value={workshopModal.form.location} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, location: e.target.value } }))} /></label>
                    <label>Address<input maxLength="500" value={workshopModal.form.address} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, address: e.target.value } }))} /></label>
                  </div>
                </div>
                <div className="org-form-section">
                  <p className="org-form-section-title">Primary Contact (Optional)</p>
                  <div className="form-grid">
                    <label>Contact name<input maxLength="200" value={workshopModal.form.contactName} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, contactName: e.target.value } }))} /></label>
                    <label>Contact phone<input inputMode="tel" value={workshopModal.form.contactPhone} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, contactPhone: e.target.value } }))} /></label>
                    <label>Contact email<input type="email" value={workshopModal.form.contactEmail} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, contactEmail: e.target.value } }))} /></label>
                  </div>
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setWorkshopModal(null)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}><Save size={16} />{saving ? 'Saving…' : workshopModal.id ? 'Save changes' : 'Create Workshop'}</button>
              </div>
            </form>
          </section>
        </div>
      )}

      {memberModal && (
        <div className="user-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setMemberModal(null); }}>
          <section className="user-modal-dialog" role="dialog" aria-modal="true">
            <form className="user-modal-form" onSubmit={saveMember}>
              <header className="user-modal-header">
                <div>
                  <h3>
                    {memberModal.id
                      ? 'Edit Team Member'
                      : memberModal.form.role === 'CCM'
                        ? 'Add Customer Care Manager (CCM)'
                        : 'Add Customer Relationship Executive (CRE)'}
                  </h3>
                  <p>{memberModal.parentLabel ? `Creating under ${memberModal.parentLabel}` : 'CCM, CRE, and Free-Service CRE accounts within your GM scope'}</p>
                </div>
                <button type="button" className="user-modal-close" disabled={saving} onClick={() => setMemberModal(null)}><X size={19} /></button>
              </header>
              {memberModal.parentLabel && (
                <div className="org-context-banner">
                  <span><strong>Assigned to:</strong> {memberModal.parentLabel}</span>
                  <span className="badge badge-blue">Locked by hierarchy</span>
                </div>
              )}
              <fieldset className="user-modal-fields" disabled={saving}>
                <div className="org-form-section">
                  <p className="org-form-section-title">Account Identity &amp; Credentials</p>
                  <div className="form-grid">
                    <label><span>Full name<span className="org-required-star">*</span></span><input required maxLength="200" value={memberModal.form.name} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, name: e.target.value } }))} /></label>
                    <label><span>Username<span className="org-required-star">*</span></span><input required minLength="3" maxLength="40" value={memberModal.form.username} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, username: e.target.value.toLowerCase().replace(/[^a-z0-9@._-]/g, '') } }))} /></label>
                    <label><span>Password{!memberModal.id && <span className="org-required-star">*</span>}</span><input required={!memberModal.id} minLength="8" type="password" value={memberModal.form.password} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, password: e.target.value } }))} placeholder={memberModal.id ? 'Leave blank to keep current' : 'At least 8 characters'} /></label>
                    <label>Phone <span className="field-optional">(Optional)</span><input inputMode="tel" value={memberModal.form.phone} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, phone: e.target.value } }))} /></label>
                  </div>
                </div>
                <div className="org-form-section">
                  <p className="org-form-section-title">Role &amp; Team Assignment</p>
                  <div className="form-grid">
                    {memberModal.allowCreTypeSwitch ? (
                      <label><span>CRE Type<span className="org-required-star">*</span></span>
                        <select value={memberModal.form.role} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, role: e.target.value } }))}>
                          <option value="CRE">Standard CRE</option>
                          <option value="FREE_SERVICE_CRE">Free-Service CRE</option>
                        </select>
                      </label>
                    ) : !memberModal.lockedContext && (
                      <label><span>Role<span className="org-required-star">*</span></span>
                        <select disabled={Boolean(memberModal.id && memberModal.form.role === 'CCM')} value={memberModal.form.role} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, role: e.target.value } }))}>
                          <option value="CCM">CCM</option>
                          <option value="CRE">CRE</option>
                          <option value="FREE_SERVICE_CRE">Free-Service CRE</option>
                        </select>
                      </label>
                    )}
                    <label>Dealer code <span className="field-optional">(Optional)</span><input value={memberModal.form.dealerCode} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, dealerCode: e.target.value } }))} /></label>
                    {!memberModal.lockedContext && memberModal.form.role === 'CCM' && (
                      <label><span>Workshop<span className="org-required-star">*</span></span>
                        <select required disabled={memberModal.lockedWorkshop} value={memberModal.form.workshopId} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, workshopId: e.target.value } }))}>
                          <option value="">Select Workshop</option>
                          {workshops.filter((w) => w.status === 'active').map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                        </select>
                        {memberModal.lockedWorkshop && <span className="performance-note">Workshop assignment is permanent once assigned.</span>}
                      </label>
                    )}
                    {!memberModal.lockedContext && ['CRE', 'FREE_SERVICE_CRE'].includes(memberModal.form.role) && (
                      <label><span>CCM Team<span className="org-required-star">*</span></span>
                        <select required value={memberModal.form.ccmId} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, ccmId: e.target.value } }))}>
                          <option value="">Select CCM</option>
                          {activeCcms.map((c) => <option key={c.id} value={c.ccmId}>{c.name}{c.dealerCode ? ` · ${c.dealerCode}` : ''}</option>)}
                        </select>
                      </label>
                    )}
                  </div>
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setMemberModal(null)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}><Save size={16} />{saving ? 'Saving…' : memberModal.id ? 'Save changes' : memberModal.form.role === 'CCM' ? 'Create CCM' : 'Create CRE'}</button>
              </div>
            </form>
          </section>
        </div>
      )}
    </section>
  );
}
