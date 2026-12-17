import { useEffect, useMemo, useState } from 'react';
import { Building2, ChevronDown, ChevronRight, Plus, Save, Store, UserPlus, X } from 'lucide-react';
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

  const toggleNode = (key) => setExpanded((prev) => ({ ...prev, [key]: prev[key] === false }));
  const isNodeOpen = (key) => expanded[key] !== false;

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
      {error && <p className="form-alert error" role="alert">{error}</p>}
      {message && <p className="form-alert success" role="status">{message}</p>}

      <section className="panel" style={{ marginBottom: '1rem' }}>
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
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
          <div className="inline-actions">
            <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopForm()}>
              <Plus size={14} aria-hidden="true" /> New Workshop
            </button>
            <button type="button" className="primary-btn compact-btn" onClick={() => openMemberForm(null, { role: 'CRE' })}>
              <UserPlus size={14} aria-hidden="true" /> Add Member
            </button>
          </div>
        </div>
      </section>

      {unassignedCcms.length > 0 && (
        <section className="panel" style={{ marginBottom: '1rem', borderLeft: '4px solid #d97706' }}>
          <div className="panel-header">
            <h3>CCMs Pending Workshop Assignment ({unassignedCcms.length})</h3>
          </div>
          <div style={{ display: 'grid', gap: '0.4rem' }}>
            {unassignedCcms.map((ccm) => (
              <div key={ccm.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span><strong>{ccm.name}</strong> ({ccm.ccmId})</span>
                <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(ccm)}>Assign Workshop</button>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="panel">
        <div className="panel-header">
          <h3>Your Workshops & Teams</h3>
          <span>{loading ? 'Loading…' : `${workshops.length} workshops · ${ccms.length} CCMs · ${cres.length} CREs`}</span>
        </div>
        {!loading && workshops.length === 0 ? (
          <p className="empty-state">No workshops created under your GM scope yet.</p>
        ) : (
          <div style={{ display: 'grid', gap: '0.6rem', marginTop: '0.5rem' }}>
            {workshops.map((w) => {
              const wKey = `gm-w:${w.id}`;
              const wCcms = grouped.ccmsByWorkshop.get(w.id) || [];
              return (
                <div key={w.id} style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.75rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button type="button" className="text-link" onClick={() => toggleNode(wKey)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontWeight: 600 }}>
                      {isNodeOpen(wKey) ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      <Store size={15} aria-hidden="true" />
                      {w.name}{w.location ? ` · ${w.location}` : ''}
                      <span className="badge badge-blue" style={{ marginLeft: '0.35rem' }}>{wCcms.length} CCM{wCcms.length === 1 ? '' : 's'}</span>
                    </button>
                    <div className="inline-actions">
                      <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(null, { role: 'CCM', workshopId: w.id })}>+ Add CCM</button>
                      <button type="button" className="outline-btn compact-btn" onClick={() => openWorkshopForm(w)}>Edit Workshop</button>
                    </div>
                  </div>
                  {isNodeOpen(wKey) && (
                    <div style={{ marginLeft: '1.25rem', marginTop: '0.5rem', display: 'grid', gap: '0.5rem' }}>
                      {wCcms.length === 0 && <p className="performance-note">0 CCMs assigned to this workshop yet.</p>}
                      {wCcms.map((ccm) => {
                        const cCres = grouped.cresByCcmId.get(ccm.ccmId) || [];
                        return (
                          <div key={ccm.id} style={{ borderLeft: '2px solid #cbd5e1', paddingLeft: '0.75rem' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span>
                                <strong>CCM: {ccm.name}</strong> ({ccm.username}){ccm.dealerCode ? ` · ${ccm.dealerCode}` : ''}
                                <span className={`badge ${ccm.status === 'active' ? 'badge-blue' : 'badge-neutral'}`} style={{ marginLeft: '0.4rem' }}>{ccm.status}</span>
                              </span>
                              <div className="inline-actions">
                                <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(null, { role: 'CRE', ccmId: ccm.ccmId })}>+ Add CRE</button>
                                <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(ccm)}>Edit</button>
                                <button type="button" className="outline-btn compact-btn" onClick={() => toggleStatus(ccm)}>{ccm.status === 'active' ? 'Deactivate' : 'Activate'}</button>
                              </div>
                            </div>
                            <div style={{ marginLeft: '0.75rem', marginTop: '0.35rem', display: 'grid', gap: '0.25rem' }}>
                              {cCres.length === 0 && <p className="performance-note">No CREs assigned.</p>}
                              {cCres.map((cre) => (
                                <div key={cre.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.9rem' }}>
                                  <span>
                                    {cre.name} ({cre.role === 'FREE_SERVICE_CRE' ? 'Free-Service CRE' : 'CRE'})
                                    <span className={`badge ${cre.status === 'active' ? 'badge-blue' : 'badge-neutral'}`} style={{ marginLeft: '0.4rem' }}>{cre.status}</span>
                                  </span>
                                  <div className="inline-actions">
                                    <button type="button" className="outline-btn compact-btn" onClick={() => openMemberForm(cre)}>Edit / Reassign</button>
                                    <button type="button" className="outline-btn compact-btn" onClick={() => toggleStatus(cre)}>{cre.status === 'active' ? 'Deactivate' : 'Activate'}</button>
                                  </div>
                                </div>
                              ))}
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
        )}
      </section>

      {workshopModal && (
        <div className="user-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setWorkshopModal(null); }}>
          <section className="user-modal-dialog" role="dialog" aria-modal="true">
            <form className="user-modal-form" onSubmit={saveWorkshop}>
              <header className="user-modal-header">
                <div>
                  <h3>{workshopModal.id ? 'Edit Workshop' : 'Create Workshop'}</h3>
                  <p>Workshops belong to your GM scope and can start with 0 CCMs.</p>
                </div>
                <button type="button" className="user-modal-close" disabled={saving} onClick={() => setWorkshopModal(null)}><X size={19} /></button>
              </header>
              <fieldset className="user-modal-fields" disabled={saving}>
                <div className="form-grid">
                  <label>Workshop name<input required maxLength="200" value={workshopModal.form.name} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, name: e.target.value } }))} /></label>
                  <label>Location<input maxLength="200" value={workshopModal.form.location} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, location: e.target.value } }))} /></label>
                  <label>Address<input maxLength="500" value={workshopModal.form.address} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, address: e.target.value } }))} /></label>
                  <label>Contact name<input maxLength="200" value={workshopModal.form.contactName} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, contactName: e.target.value } }))} /></label>
                  <label>Contact phone<input value={workshopModal.form.contactPhone} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, contactPhone: e.target.value } }))} /></label>
                  <label>Contact email<input type="email" value={workshopModal.form.contactEmail} onChange={(e) => setWorkshopModal((m) => ({ ...m, form: { ...m.form, contactEmail: e.target.value } }))} /></label>
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setWorkshopModal(null)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}><Save size={16} />{saving ? 'Saving…' : 'Save'}</button>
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
                  <h3>{memberModal.id ? 'Edit Team Member' : 'Add Team Member'}</h3>
                  <p>CCM, CRE, and Free-Service CRE accounts within your GM scope</p>
                </div>
                <button type="button" className="user-modal-close" disabled={saving} onClick={() => setMemberModal(null)}><X size={19} /></button>
              </header>
              <fieldset className="user-modal-fields" disabled={saving}>
                <div className="form-grid">
                  <label>Full name<input required maxLength="200" value={memberModal.form.name} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, name: e.target.value } }))} /></label>
                  <label>Username<input required minLength="3" maxLength="40" value={memberModal.form.username} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, username: e.target.value.toLowerCase().replace(/[^a-z0-9@._-]/g, '') } }))} /></label>
                  <label>Password<input required={!memberModal.id} minLength="8" type="password" value={memberModal.form.password} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, password: e.target.value } }))} placeholder={memberModal.id ? 'Leave blank to keep current' : 'At least 8 characters'} /></label>
                  <label>Phone<input value={memberModal.form.phone} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, phone: e.target.value } }))} /></label>
                  <label>Role
                    <select disabled={Boolean(memberModal.id && memberModal.form.role === 'CCM')} value={memberModal.form.role} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, role: e.target.value } }))}>
                      <option value="CCM">CCM</option>
                      <option value="CRE">CRE</option>
                      <option value="FREE_SERVICE_CRE">Free-Service CRE</option>
                    </select>
                  </label>
                  <label>Dealer code<input value={memberModal.form.dealerCode} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, dealerCode: e.target.value } }))} /></label>
                  {memberModal.form.role === 'CCM' && (
                    <label>Workshop {memberModal.lockedWorkshop ? '(Permanent)' : ''}
                      <select required disabled={memberModal.lockedWorkshop} value={memberModal.form.workshopId} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, workshopId: e.target.value } }))}>
                        <option value="">Select Workshop</option>
                        {workshops.filter((w) => w.status === 'active').map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                      </select>
                    </label>
                  )}
                  {['CRE', 'FREE_SERVICE_CRE'].includes(memberModal.form.role) && (
                    <label>CCM Team
                      <select required value={memberModal.form.ccmId} onChange={(e) => setMemberModal((m) => ({ ...m, form: { ...m.form, ccmId: e.target.value } }))}>
                        <option value="">Select CCM</option>
                        {activeCcms.map((c) => <option key={c.id} value={c.ccmId}>{c.name}{c.dealerCode ? ` · ${c.dealerCode}` : ''}</option>)}
                      </select>
                    </label>
                  )}
                </div>
              </fieldset>
              <div className="form-actions user-modal-actions">
                <button type="button" className="outline-btn" disabled={saving} onClick={() => setMemberModal(null)}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={saving}><Save size={16} />{saving ? 'Saving…' : 'Save'}</button>
              </div>
            </form>
          </section>
        </div>
      )}
    </section>
  );
}
