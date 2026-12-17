import { Activity, BarChart3, Upload, UserCog, UserRoundPlus } from 'lucide-react';

export default function AdminDashboard(props) {
  const {
    dashboardData,
    openImports,
    openReports,
    openUserManagement,
    setActiveView,
    startUserEdit,
  } = props;

  const userStats = dashboardData?.admin?.userStats;
  const franchises = dashboardData?.admin?.franchiseSummaries || [];
  const workshops = dashboardData?.admin?.workshopSummaries || [];
  const recentBatches = dashboardData?.admin?.recentBatches || [];
  const unassignedWorkshops = workshops.filter((w) => !w.gmUserId || w.ccmCount === 0).length;
  const creTotal = (userStats?.byRole?.cre ?? userStats?.cre ?? 0) + (userStats?.byRole?.freeServiceCre ?? 0);

  return (
    <section className="customer-workspace admin-dashboard">
      <div className="quick-actions-bar">
        <span className="quick-actions-label">Admin Actions:</span>
        <button type="button" className="quick-action-btn primary" onClick={openUserManagement}>
          <UserCog size={15} aria-hidden="true" /> User Management
        </button>
        <button type="button" className="quick-action-btn" onClick={() => { openUserManagement(); startUserEdit(); }}>
          <UserRoundPlus size={15} aria-hidden="true" /> + New User Account
        </button>
        <button type="button" className="quick-action-btn" onClick={openImports}>
          <Upload size={15} aria-hidden="true" /> Import Repair Orders
        </button>
        <button type="button" className="quick-action-btn" onClick={openReports}>
          <BarChart3 size={15} aria-hidden="true" /> Workshop Reports
        </button>
        {setActiveView && (
          <button type="button" className="quick-action-btn" onClick={() => setActiveView('Operations')}>
            <Activity size={15} aria-hidden="true" /> System Operations
          </button>
        )}
      </div>

      <section className="stats-grid">
        <article className="stat-card">
          <p>Organization Coverage</p>
          <strong>{franchises.length} Franchises · {workshops.length} Workshops</strong>
          <span>
            {unassignedWorkshops > 0
              ? `${unassignedWorkshops} workshop${unassignedWorkshops === 1 ? '' : 's'} need GM/CCM assignment`
              : 'All workshops assigned'}
          </span>
        </article>

        <article className="stat-card">
          <p>Active Workforce</p>
          <strong>{userStats?.active ?? 0} / {userStats?.total ?? 0}</strong>
          <span>
            {creTotal} CREs · {userStats?.byRole?.ccm ?? userStats?.ccm ?? 0} CCMs · {userStats?.byRole?.gm ?? userStats?.gm ?? 0} GMs · {userStats?.byRole?.admin ?? userStats?.admin ?? 0} Admins
          </span>
        </article>

        <article className="stat-card">
          <p>Platform Business Today</p>
          <strong>{dashboardData?.todaysCalls ?? 0} calls</strong>
          <span>
            {(dashboardData?.totalCustomers ?? 0).toLocaleString()} customers · {(dashboardData?.activeVehicles ?? 0).toLocaleString()} active fleet · {dashboardData?.conversionRate ?? 0}% conv.
          </span>
        </article>

        <article className="stat-card">
          <p>Pending Admin Actions</p>
          <strong>{dashboardData?.pendingVinConflicts ?? 0} VIN conflicts</strong>
          <span>
            {dashboardData?.flaggedImportRows ?? 0} flagged import rows · {dashboardData?.pendingFollowUps ?? 0} pending follow-ups
          </span>
        </article>
      </section>

      <section className="content-grid">
        <article className="panel">
          <div className="panel-header">
            <h3>Franchise Overview</h3>
            <span>{franchises.length} franchises</span>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Franchise</th>
                  <th>GMs</th>
                  <th>Workshops</th>
                  <th>Active Fleet</th>
                  <th>Calls Today</th>
                </tr>
              </thead>
              <tbody>
                {franchises.map((f) => (
                  <tr key={f.id}>
                    <td><strong>{f.name}</strong></td>
                    <td>{f.gmCount}</td>
                    <td>{f.workshopCount}</td>
                    <td>{f.vehiclesCount}</td>
                    <td>{f.callsToday}</td>
                  </tr>
                ))}
                {franchises.length === 0 && (
                  <tr>
                    <td colSpan="5" className="empty-state">No franchises configured yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </article>

        <article className="panel">
          <div className="panel-header">
            <h3>Workshop Overview</h3>
            <span>{workshops.length} workshops</span>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Workshop</th>
                  <th>GM</th>
                  <th>CCMs</th>
                  <th>CREs</th>
                  <th>Active Fleet</th>
                  <th>Calls Today</th>
                </tr>
              </thead>
              <tbody>
                {workshops.map((w) => (
                  <tr key={w.id}>
                    <td><strong>{w.name}</strong></td>
                    <td>{w.gmName || 'Unassigned'}</td>
                    <td>{w.ccmCount}</td>
                    <td>{w.creCount}</td>
                    <td>{w.vehiclesCount}</td>
                    <td>{w.callsToday}</td>
                  </tr>
                ))}
                {workshops.length === 0 && (
                  <tr>
                    <td colSpan="6" className="empty-state">No workshops configured yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </article>
      </section>

      <article className="panel">
        <div className="panel-header">
          <h3>Recent Repair Order Imports</h3>
          <button type="button" className="text-link" onClick={openImports}>View import workspace</button>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>File Name</th>
                <th>Date</th>
                <th>Total Rows</th>
                <th>Created</th>
                <th>Appended</th>
                <th>Flagged</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {recentBatches.map((b) => (
                <tr key={b.id}>
                  <td><strong>{b.fileName}</strong></td>
                  <td>{new Date(b.createdAt).toLocaleDateString()}</td>
                  <td>{b.totalRows}</td>
                  <td>{b.createdRows}</td>
                  <td>{b.appendedRows}</td>
                  <td>{b.flaggedRows ?? 0}</td>
                  <td><span className={`badge ${b.status === 'completed' ? 'badge-success' : 'badge-neutral'}`}>{b.status}</span></td>
                </tr>
              ))}
              {recentBatches.length === 0 && (
                <tr>
                  <td colSpan="7" className="empty-state">No import batches recorded yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </article>
    </section>
  );
}
