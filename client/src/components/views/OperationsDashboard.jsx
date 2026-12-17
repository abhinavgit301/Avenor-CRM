import { useCallback, useEffect, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import api from '../../lib/api.js';

const RANGES = ['1h', '6h', '24h', '7d'];

function badgeClass(status) {
  if (status === 'HEALTHY') return 'badge-success';
  if (status === 'WARNING' || status === 'STALE') return 'badge-warning';
  if (status === 'CRITICAL') return 'badge-danger';
  return 'badge-neutral';
}

function StatusBadge({ status }) {
  return <span className={`badge ${badgeClass(status)}`}>{status || 'UNKNOWN'}</span>;
}

function formatMetric(metric, formatter = (v) => v) {
  if (!metric || metric.value === null || metric.value === undefined) return 'UNKNOWN';
  return `${formatter(metric.value)}${metric.unit && metric.unit !== 'bool' && metric.unit !== 'count' && metric.unit !== 'cumulative' ? ` ${metric.unit}` : ''}`;
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return 'UNKNOWN';
  const num = Number(bytes);
  if (!Number.isFinite(num)) return 'UNKNOWN';
  if (num >= 1024 ** 3) return `${(num / (1024 ** 3)).toFixed(2)} GB`;
  if (num >= 1024 ** 2) return `${(num / (1024 ** 2)).toFixed(1)} MB`;
  return `${Math.round(num / 1024)} KB`;
}

function formatUptime(seconds) {
  if (seconds === null || seconds === undefined) return 'UNKNOWN';
  const s = Math.floor(Number(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

function formatTs(iso) {
  if (!iso) return 'UNKNOWN';
  return new Date(iso).toLocaleString();
}

export default function OperationsDashboard() {
  const [overview, setOverview] = useState(null);
  const [history, setHistory] = useState(null);
  const [range, setRange] = useState('1h');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadData = useCallback(async (selectedRange) => {
    setError('');
    try {
      const [ovRes, histRes] = await Promise.all([
        api.get('/ops/overview'),
        api.get(`/ops/history?range=${encodeURIComponent(selectedRange)}`),
      ]);
      setOverview(ovRes.data);
      setHistory(histRes.data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load internal operations telemetry.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData(range);
  }, [loadData, range]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const id = window.setInterval(() => {
      loadData(range);
    }, 30000);
    return () => window.clearInterval(id);
  }, [autoRefresh, loadData, range]);

  const ov = overview?.overview;
  const infra = overview?.infrastructure;
  const pg = overview?.postgresql;
  const app = overview?.application;
  const backups = overview?.backups;
  const extUptime = overview?.externalUptime;
  const events = overview?.events;

  const buildChartSeries = (keys) => {
    const primary = keys.map((k) => history?.series?.[k]).find((arr) => Array.isArray(arr) && arr.length > 0) || [];
    const includeDate = range === '24h' || range === '7d';
    return primary.map((pt, idx) => {
      const dt = new Date(pt.timestamp);
      const row = {
        time: includeDate
          ? dt.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
          : dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      for (const k of keys) {
        row[k] = history?.series?.[k]?.[idx]?.value ?? null;
      }
      return row;
    });
  };

  const resourceChartData = buildChartSeries(['cpuPercent', 'memoryPercent']);
  const latencyChartData = buildChartSeries(['apiP95Ms']);
  const trafficDbChartData = buildChartSeries(['apiRpm', 'dbConnections']);

  return (
    <section className="customer-workspace ops-dashboard">
      {error && <p className="form-alert error" role="alert">{error}</p>}

      <section className="panel" style={{ marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '1.25rem' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', margin: 0 }}>
            <span className="performance-note" style={{ fontWeight: 600 }}>Historical Range</span>
            <select value={range} onChange={(e) => setRange(e.target.value)} style={{ width: 'auto', minWidth: '110px' }}>
              {RANGES.map((r) => <option key={r} value={r}>Last {r}</option>)}
            </select>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', margin: 0, cursor: 'pointer' }}>
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} style={{ width: 'auto', margin: 0 }} />
            <span className="performance-note" style={{ fontWeight: 600 }}>Auto-Refresh (30s)</span>
          </label>
        </div>
        <button type="button" className="outline-btn compact-btn" onClick={() => loadData(range)} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh Now'}
        </button>
      </section>

      {loading && !ov && (
        <section className="panel" role="status">
          <p className="empty-state">Loading infrastructure and application telemetry…</p>
        </section>
      )}

      {!loading && !ov && !error && (
        <section className="panel" role="status">
          <p className="empty-state">Operations telemetry is currently unavailable (UNKNOWN).</p>
        </section>
      )}

      {ov && (
        <>
          {ov.overallStatus && ov.overallStatus !== 'HEALTHY' && (
            <p
              className={`form-alert ${ov.overallStatus === 'CRITICAL' ? 'error' : 'info'}`}
              role="status"
              style={{ marginBottom: '1rem' }}
            >
              System status is <strong>{ov.overallStatus}</strong>
              {ov.activeIncidentsCount > 0 ? ` · ${ov.activeIncidentsCount} active incident${ov.activeIncidentsCount === 1 ? '' : 's'}` : ''}
              {' · '}Last successful collection: {formatTs(ov.lastSuccessfulCollection)}
            </p>
          )}

          <section className="stats-grid">
            <article className="stat-card">
              <p>Overall System</p>
              <strong><StatusBadge status={ov.overallStatus} /></strong>
              <span>
                Active incidents: {ov.activeIncidentsCount ?? 'UNKNOWN'}
                {' · '}Prometheus: <StatusBadge status={history?.status} />
              </span>
            </article>
            <article className="stat-card">
              <p>Backend API</p>
              <strong><StatusBadge status={ov.backendStatus} /></strong>
              <span>
                Uptime: {formatUptime(app?.uptimeSeconds)} · {app?.requestsPerMinute ?? 0} rpm · {app?.statusTotals?.['5xx'] ?? 0} 5xx
              </span>
            </article>
            <article className="stat-card">
              <p>PostgreSQL</p>
              <strong><StatusBadge status={ov.databaseStatus} /></strong>
              <span>
                Exporter: <StatusBadge status={pg?.exporterUp?.status} />
                {' · '}Conn: {pg?.activeConnections?.value ?? '?'}/{pg?.maxConnections?.value ?? '?'}
              </span>
            </article>
            <article className="stat-card">
              <p>Infrastructure &amp; Collector</p>
              <strong><StatusBadge status={ov.monitoringCollectorStatus} /></strong>
              <span>
                CPU {infra?.cpuPercent?.value != null ? `${infra.cpuPercent.value.toFixed(0)}%` : '?'}
                {' · '}RAM {infra?.memoryPercent?.value != null ? `${infra.memoryPercent.value.toFixed(0)}%` : '?'}
                {' · '}Last: {formatTs(ov.lastSuccessfulCollection)}
              </span>
            </article>
          </section>

          <section className="content-grid">
            <article className="panel">
              <div className="panel-header">
                <h3>Infrastructure (Host & Container)</h3>
                <StatusBadge status={infra?.collectorStatus} />
              </div>
              <div className="table-scroll">
                <table>
                  <tbody>
                    <tr><td>CPU Utilization</td><td><strong>{formatMetric(infra?.cpuPercent, (v) => v.toFixed(1))}</strong></td><td><StatusBadge status={infra?.cpuPercent?.status} /></td></tr>
                    <tr><td>Memory Utilization</td><td><strong>{formatMetric(infra?.memoryPercent, (v) => v.toFixed(1))}</strong></td><td><StatusBadge status={infra?.memoryPercent?.status} /></td></tr>
                    <tr><td>Swap Utilization</td><td><strong>{formatMetric(infra?.swapPercent, (v) => v.toFixed(1))}</strong></td><td><StatusBadge status={infra?.swapPercent?.status} /></td></tr>
                    <tr><td>Disk Usage (/)</td><td><strong>{formatMetric(infra?.diskPercent, (v) => v.toFixed(1))}</strong></td><td><StatusBadge status={infra?.diskPercent?.status} /></td></tr>
                    <tr><td>VPS Uptime</td><td><strong>{formatUptime(infra?.vpsUptimeSeconds?.value)}</strong></td><td><StatusBadge status={infra?.vpsUptimeSeconds?.status} /></td></tr>
                    <tr><td>Postgres Container</td><td><strong>{infra?.postgresContainerUp?.value === 1 ? 'Running' : infra?.postgresContainerUp?.value === 0 ? 'Down' : 'UNKNOWN'}</strong></td><td><StatusBadge status={infra?.postgresContainerUp?.status} /></td></tr>
                    <tr>
                      <td>Service Restarts (Current / 24h)</td>
                      <td>
                        <strong>
                          Backend: {app?.processRestarts?.value ?? 'UNKNOWN'} ({infra?.serviceRestartHistory?.backend?.events24h?.value ?? 'UNKNOWN'} in 24h)
                          {' · '}
                          PG: {infra?.postgresRestarts?.value ?? 'UNKNOWN'} ({infra?.serviceRestartHistory?.postgres?.events24h?.value ?? 'UNKNOWN'} in 24h)
                        </strong>
                      </td>
                      <td><StatusBadge status={infra?.postgresRestarts?.status || app?.processRestarts?.status} /></td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </article>

            <article className="panel">
              <div className="panel-header">
                <h3>PostgreSQL Health</h3>
                <StatusBadge status={pg?.availability?.status} />
              </div>
              <div className="table-scroll">
                <table>
                  <tbody>
                    <tr><td>Database Size</td><td><strong>{formatBytes(pg?.databaseSizeBytes?.value)}</strong></td><td><StatusBadge status={pg?.databaseSizeBytes?.status} /></td></tr>
                    <tr><td>Connections (Active / Idle / Max)</td><td><strong>{pg?.activeConnections?.value ?? '?'} / {pg?.idleConnections?.value ?? '?'} / {pg?.maxConnections?.value ?? '?'}</strong></td><td><StatusBadge status={pg?.connectionUtilizationPercent?.status} /></td></tr>
                    <tr><td>Cache Hit Ratio</td><td><strong>{formatMetric(pg?.cacheHitRatioPercent, (v) => v.toFixed(2))}</strong></td><td><StatusBadge status={pg?.cacheHitRatioPercent?.status} /></td></tr>
                    <tr><td>Waiting Locks</td><td><strong>{pg?.waitingLocksCount?.value ?? 'UNKNOWN'}</strong></td><td><StatusBadge status={pg?.waitingLocksCount?.status} /></td></tr>
                    <tr><td>Long-Running Queries (&gt;5s)</td><td><strong>{pg?.longRunningQueriesCount?.value ?? 'UNKNOWN'} ({pg?.longestQuerySeconds?.value != null ? `${pg.longestQuerySeconds.value.toFixed(1)}s max` : 'UNKNOWN'})</strong></td><td><StatusBadge status={pg?.longRunningQueriesCount?.status !== 'UNKNOWN' ? pg?.longRunningQueriesCount?.status : pg?.longestQuerySeconds?.status} /></td></tr>
                    <tr><td>Autovacuum (Active / Last)</td><td><strong>{pg?.autovacuumActiveWorkers?.value ?? 'UNKNOWN'} active · {pg?.lastAutovacuumAt?.value ? formatTs(pg.lastAutovacuumAt.value) : 'UNKNOWN'}</strong></td><td><StatusBadge status={pg?.autovacuumActiveWorkers?.status} /></td></tr>
                    <tr><td>Deadlocks (Cumulative)</td><td><strong>{pg?.deadlocksTotal?.value ?? 'UNKNOWN'}</strong></td><td><StatusBadge status={pg?.deadlocksTotal?.status} /></td></tr>
                    <tr><td>Temp-File Rate (5m)</td><td><strong>{pg?.tempBytesPerSec?.value !== null && pg?.tempBytesPerSec?.value !== undefined ? `${formatBytes(pg.tempBytesPerSec.value)}/s` : 'UNKNOWN'}</strong></td><td><StatusBadge status={pg?.tempBytesPerSec?.status} /></td></tr>
                  </tbody>
                </table>
              </div>
            </article>
          </section>

          <section className="content-grid">
            <article className="panel">
              <div className="panel-header">
                <h3>Application & API Performance</h3>
                <span>Release: <code>{app?.releaseCommit ? app.releaseCommit.slice(0, 8) : 'local'}</code></span>
              </div>
              <div className="table-scroll">
                <table>
                  <tbody>
                    <tr><td>Request Rate / Total</td><td><strong>{app?.requestsPerMinute ?? 0} rpm ({app?.totalRequests ?? 0} total)</strong></td></tr>
                    <tr><td>HTTP Statuses (2xx / 4xx / 5xx)</td><td><strong>{app?.statusTotals?.['2xx'] ?? 0} / {app?.statusTotals?.['4xx'] ?? 0} / {app?.statusTotals?.['5xx'] ?? 0}</strong></td></tr>
                    <tr><td>Latency (p50 / p95 / p99)</td><td><strong>{app?.latencyMs?.p50 ?? 0} / {app?.latencyMs?.p95 ?? 0} / {app?.latencyMs?.p99 ?? 0} ms</strong></td></tr>
                    <tr><td>Process Memory (RSS / Heap)</td><td><strong>{formatBytes(app?.memoryBytes?.rss)} / {formatBytes(app?.memoryBytes?.heapUsed)}</strong></td></tr>
                    <tr><td>Event Loop Delay (p95)</td><td><strong>{app?.eventLoopDelayP95Ms ?? 'UNKNOWN'} ms</strong></td></tr>
                    <tr><td>Service Restarts</td><td><StatusBadge status={app?.processRestarts?.status} /> ({app?.processRestarts?.value ?? 'UNKNOWN'})</td></tr>
                  </tbody>
                </table>
              </div>
            </article>

            <article className="panel">
              <div className="panel-header">
                <h3>Backup &amp; External Uptime</h3>
                <StatusBadge status={extUptime?.status} />
              </div>
              <p className="empty-state">{backups?.note || 'Automated backup status is UNKNOWN.'}</p>
              <div className="table-scroll">
                <table>
                  <tbody>
                    <tr><td>External Uptime ({extUptime?.provider || 'UptimeRobot'})</td><td><strong>{extUptime?.uptimeRatio24h != null ? `${extUptime.uptimeRatio24h}% (24h)` : 'UNKNOWN'}</strong></td><td><StatusBadge status={extUptime?.status} /></td></tr>
                    <tr><td>External Last Check</td><td><strong>{formatTs(extUptime?.lastCheckedAt)}</strong></td><td>{extUptime?.responseTimeMs != null ? `${extUptime.responseTimeMs} ms` : '—'}</td></tr>
                    <tr><td>Latest Successful Backup</td><td><StatusBadge status={backups?.status} /></td><td>—</td></tr>
                    <tr><td>Off-Server / Integrity</td><td><StatusBadge status={backups?.offServerStatus} /></td><td><StatusBadge status={backups?.integrityStatus} /></td></tr>
                  </tbody>
                </table>
              </div>
            </article>
          </section>

          <section className="panel">
            <div className="panel-header">
              <h3>Historical Trends ({range})</h3>
              <StatusBadge status={history?.status} />
            </div>
            {!history?.available ? (
              <p className="empty-state">Historical Prometheus time-series unavailable (UNKNOWN). Install and bind Prometheus on 127.0.0.1:9090 in Phase 2 to populate trends.</p>
            ) : (
              <div className="content-grid">
                <div>
                  <h4>Host Utilization (%)</h4>
                  <div style={{ width: '100%', height: 220 }}>
                    <ResponsiveContainer>
                      <LineChart data={resourceChartData}>
                        <CartesianGrid strokeDasharray="3 3" />
                        <XAxis dataKey="time" />
                        <YAxis domain={[0, 100]} unit="%" />
                        <Tooltip />
                        <Legend />
                        <Line type="monotone" dataKey="cpuPercent" name="CPU %" stroke="#145a62" dot={false} />
                        <Line type="monotone" dataKey="memoryPercent" name="RAM %" stroke="#398b80" dot={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
                <div>
                  <h4>API Latency p95 (ms)</h4>
                  <div style={{ width: '100%', height: 220 }}>
                    <ResponsiveContainer>
                      <LineChart data={latencyChartData}>
                        <CartesianGrid strokeDasharray="3 3" />
                        <XAxis dataKey="time" />
                        <YAxis unit="ms" />
                        <Tooltip />
                        <Legend />
                        <Line type="monotone" dataKey="apiP95Ms" name="API p95 (ms)" stroke="#d28a39" dot={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
                <div>
                  <h4>API Throughput (rpm) &amp; DB Connections</h4>
                  <div style={{ width: '100%', height: 220 }}>
                    <ResponsiveContainer>
                      <LineChart data={trafficDbChartData}>
                        <CartesianGrid strokeDasharray="3 3" />
                        <XAxis dataKey="time" />
                        <YAxis />
                        <Tooltip />
                        <Legend />
                        <Line type="monotone" dataKey="apiRpm" name="API req/min" stroke="#2563eb" dot={false} />
                        <Line type="monotone" dataKey="dbConnections" name="DB Connections" stroke="#7c3aed" dot={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>
            )}
          </section>

          <section className="content-grid">
            <article className="panel">
              <div className="panel-header">
                <h3>Slowest Endpoints (In-Process)</h3>
                <span>{(app?.slowestEndpoints || []).length} tracked</span>
              </div>
              <div className="table-scroll">
                <table>
                  <thead><tr><th>Endpoint</th><th>Count</th><th>Avg (ms)</th><th>Max (ms)</th><th>5xx</th></tr></thead>
                  <tbody>
                    {(app?.slowestEndpoints || []).map((ep) => (
                      <tr key={ep.endpoint}>
                        <td><code>{ep.endpoint}</code></td>
                        <td>{ep.count}</td>
                        <td>{ep.avgMs}</td>
                        <td>{ep.maxMs}</td>
                        <td>{ep.errors5xx}</td>
                      </tr>
                    ))}
                    {(!app?.slowestEndpoints || app.slowestEndpoints.length === 0) && (
                      <tr><td colSpan="5" className="empty-state">No API traffic recorded yet in this process.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </article>

            <article className="panel">
              <div className="panel-header">
                <h3>Operational & Security Events</h3>
                <span>
                  Failed Snapshots: <strong>{String(events?.failedSnapshotsCount ?? 'UNKNOWN')}</strong>
                  {' · '}Failed Imports: <strong>{(events?.recentFailedImports || []).length}</strong>
                  {' · '}401: {events?.securityTotals?.authFailures401 ?? 0} · 403: {events?.securityTotals?.forbidden403 ?? 0}
                </span>
              </div>
              <div className="table-scroll">
                <table>
                  <thead><tr><th>Time</th><th>Event</th><th>Target</th><th>Status</th></tr></thead>
                  <tbody>
                    {(events?.recentAppErrors || []).map((ev, i) => (
                      <tr key={`err-${i}`}>
                        <td>{formatTs(ev.timestamp)}</td>
                        <td>APP_5XX</td>
                        <td><code>{ev.endpoint}</code></td>
                        <td><span className="badge badge-danger">{ev.statusCode}</span></td>
                      </tr>
                    ))}
                    {(events?.recentSecurityEvents || []).slice(0, 8).map((ev, i) => (
                      <tr key={`sec-${i}`}>
                        <td>{formatTs(ev.timestamp)}</td>
                        <td>{ev.type}</td>
                        <td><code>{ev.route}</code></td>
                        <td><span className="badge badge-warning">{ev.statusCode}</span></td>
                      </tr>
                    ))}
                    {(events?.recentFailedImports || []).map((imp) => (
                      <tr key={`imp-${imp.id}`}>
                        <td>{formatTs(imp.createdAt)}</td>
                        <td>IMPORT_{String(imp.status || 'failed').toUpperCase()}</td>
                        <td><code>{imp.fileName || `Batch #${imp.id}`}</code> ({imp.rejectedRows ?? 0}/{imp.totalRows ?? 0} rejected)</td>
                        <td><span className="badge badge-warning">{imp.status}</span></td>
                      </tr>
                    ))}
                    {(!events?.recentAppErrors?.length && !events?.recentSecurityEvents?.length && !events?.recentFailedImports?.length) && (
                      <tr><td colSpan="4" className="empty-state">No recent 5xx errors, security denials, or failed/partial imports.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </article>
          </section>
        </>
      )}
    </section>
  );
}
