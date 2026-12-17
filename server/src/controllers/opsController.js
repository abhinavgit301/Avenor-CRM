import { readFileSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '../config/prisma.js';
import { getInProcessAppMetrics } from '../utils/opsMetrics.js';
import { getReadiness } from '../utils/readiness.js';

const STALE_THRESHOLD_SECONDS = 120;
const OPS_RATE_LIMIT_WINDOW_MS = 60_000;
const OPS_RATE_LIMIT_MAX = 60;
const opsRateMap = new Map();

function checkOpsRateLimit(userId) {
  const now = Date.now();
  const entry = opsRateMap.get(userId);
  if (!entry || now > entry.resetAt) {
    opsRateMap.set(userId, { count: 1, resetAt: now + OPS_RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (entry.count >= OPS_RATE_LIMIT_MAX) return false;
  entry.count += 1;
  return true;
}

function readReleaseCommit() {
  try {
    const markerPath = path.resolve(process.cwd(), '..', 'RELEASE_COMMIT');
    return readFileSync(markerPath, 'utf8').trim() || null;
  } catch {
    return process.env.RELEASE_COMMIT || null;
  }
}

function buildMetric({ value = null, unit = '', source = 'prometheus', collectedAt = null, status = 'UNKNOWN', note = '' }) {
  return { value, unit, source, collectedAt, status, ...(note ? { note } : {}) };
}

function evaluateThreshold(value, { warn, crit, collectedAt, unit = '', source = 'prometheus', invert = false } = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return buildMetric({ value: null, unit, source, collectedAt, status: 'UNKNOWN' });
  }
  const num = Number(value);
  if (collectedAt) {
    const ageSec = (Date.now() - new Date(collectedAt).getTime()) / 1000;
    if (ageSec > STALE_THRESHOLD_SECONDS) {
      return buildMetric({ value: num, unit, source, collectedAt, status: 'STALE' });
    }
  }
  let status = 'HEALTHY';
  if (invert) {
    if (crit !== undefined && num <= crit) status = 'CRITICAL';
    else if (warn !== undefined && num <= warn) status = 'WARNING';
  } else {
    if (crit !== undefined && num >= crit) status = 'CRITICAL';
    else if (warn !== undefined && num >= warn) status = 'WARNING';
  }
  return buildMetric({ value: num, unit, source, collectedAt, status });
}

export async function queryPrometheusInstant(promUrl, promql, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const url = `${promUrl.replace(/\/$/, '')}/api/v1/query?query=${encodeURIComponent(promql)}`;
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok) return { ok: false, value: null, collectedAt: null };
    const payload = await res.json();
    const first = payload?.data?.result?.[0];
    if (!first?.value) return { ok: true, value: null, collectedAt: null };
    const tsMs = Number(first.value[0]) * 1000;
    const val = Number(first.value[1]);
    return {
      ok: true,
      value: Number.isFinite(val) ? val : null,
      collectedAt: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : null,
    };
  } catch {
    return { ok: false, value: null, collectedAt: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function queryPrometheusRange(promUrl, promql, startSec, endSec, stepSec, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const params = new URLSearchParams({
      query: promql,
      start: String(startSec),
      end: String(endSec),
      step: String(stepSec),
    });
    const url = `${promUrl.replace(/\/$/, '')}/api/v1/query_range?${params}`;
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok) return { ok: false, points: [] };
    const payload = await res.json();
    const values = payload?.data?.result?.[0]?.values || [];
    return {
      ok: true,
      points: values.map(([ts, val]) => ({
        timestamp: new Date(Number(ts) * 1000).toISOString(),
        value: Number.isFinite(Number(val)) ? Number(Number(val).toFixed(2)) : null,
      })),
    };
  } catch {
    return { ok: false, points: [] };
  } finally {
    clearTimeout(timer);
  }
}

export function getMonitoredDbName(env = process.env) {
  const raw = String(env.PG_MONITOR_DBNAME || env.OPS_PG_DBNAME || 'lakshmi_hyundai_crm').trim();
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return safe || 'lakshmi_hyundai_crm';
}

async function querySafePgActivityAndAutovacuum(db) {
  if (typeof db?.$queryRaw !== 'function') return null;
  try {
    const [activityRows, vacuumRows] = await Promise.all([
      db.$queryRaw`
        SELECT
          COUNT(*) FILTER (WHERE state = 'active' AND now() - query_start > interval '5 seconds')::int AS long_running_count,
          COALESCE(MAX(EXTRACT(EPOCH FROM (now() - query_start))) FILTER (WHERE state = 'active' AND query_start IS NOT NULL), 0)::float8 AS max_query_seconds,
          COUNT(*) FILTER (WHERE backend_type = 'autovacuum worker')::int AS active_autovacuum_workers
        FROM pg_stat_activity
        WHERE datname = current_database()
      `,
      db.$queryRaw`
        SELECT
          COALESCE(SUM(n_dead_tup), 0)::bigint AS dead_tuples,
          MAX(last_autovacuum) AS last_autovacuum_at
        FROM pg_stat_user_tables
      `,
    ]);
    const act = Array.isArray(activityRows) ? activityRows[0] : null;
    const vac = Array.isArray(vacuumRows) ? vacuumRows[0] : null;
    if (!act || act.long_running_count === undefined) return null;
    return {
      longRunningCount: Number(act.long_running_count),
      maxQuerySeconds: Number.isFinite(Number(act.max_query_seconds)) ? Number(act.max_query_seconds) : null,
      activeAutovacuumWorkers: Number(act.active_autovacuum_workers),
      deadTuples: vac && vac.dead_tuples !== undefined ? Number(vac.dead_tuples) : null,
      lastAutovacuumAt: vac?.last_autovacuum_at ? new Date(vac.last_autovacuum_at).toISOString() : null,
    };
  } catch {
    return null;
  }
}

export async function getOpsOverview(req, res, deps = {}) {
  if (String(req.user?.role || '').toUpperCase() !== 'ADMIN') {
    return res.status(403).json({ message: 'Internal Operations Dashboard is restricted to Admin users.' });
  }
  if (!checkOpsRateLimit(req.user.id || 'admin')) {
    return res.status(429).json({ message: 'Too many monitoring requests. Please slow down.' });
  }

  const db = deps.db || prisma;
  const fetchImpl = deps.fetchImpl || fetch;
  const env = deps.env || process.env;
  const promUrl = env.PROMETHEUS_URL || 'http://127.0.0.1:9090';
  const dbName = getMonitoredDbName(env);
  const nowIso = new Date().toISOString();
  const appMetrics = getInProcessAppMetrics();

  const [readiness, failedBatches, failedSnapshots, pgRuntimeStats, externalUptime, promResults] = await Promise.all([
    getReadiness(db).catch(() => ({ statusCode: 503, body: { ok: false, database: 'unavailable' } })),
    typeof db?.importBatch?.findMany === 'function'
      ? db.importBatch.findMany({
        where: { status: { in: ['failed', 'partial'] } },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, fileName: true, status: true, totalRows: true, rejectedRows: true, createdAt: true },
      }).catch(() => null)
      : Promise.resolve([]),
    typeof db?.crePerformanceSnapshot?.count === 'function'
      ? db.crePerformanceSnapshot.count({ where: { status: 'failed' } }).catch(() => null)
      : Promise.resolve(0),
    querySafePgActivityAndAutovacuum(db),
    queryExternalUptimeStatus(fetchImpl, env),
    Promise.all([
      queryPrometheusInstant(promUrl, 'up{job="node"}', fetchImpl),
      queryPrometheusInstant(promUrl, '100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)', fetchImpl),
      queryPrometheusInstant(promUrl, '(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100', fetchImpl),
      queryPrometheusInstant(promUrl, '(1 - (node_memory_SwapFree_bytes / NULLIF(node_memory_SwapTotal_bytes, 0))) * 100', fetchImpl),
      queryPrometheusInstant(promUrl, '(1 - (node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"})) * 100', fetchImpl),
      queryPrometheusInstant(promUrl, 'time() - node_boot_time_seconds', fetchImpl),
      queryPrometheusInstant(promUrl, 'pg_up', fetchImpl),
      queryPrometheusInstant(promUrl, `pg_database_size_bytes{datname="${dbName}"}`, fetchImpl),
      queryPrometheusInstant(promUrl, `sum(pg_stat_activity_count{datname="${dbName}"})`, fetchImpl),
      queryPrometheusInstant(promUrl, 'pg_settings_max_connections', fetchImpl),
      queryPrometheusInstant(promUrl, `sum(pg_stat_activity_count{datname="${dbName}",state="active"})`, fetchImpl),
      queryPrometheusInstant(promUrl, `sum(pg_stat_activity_count{datname="${dbName}",state="idle"})`, fetchImpl),
      queryPrometheusInstant(promUrl, `sum(pg_stat_database_deadlocks{datname="${dbName}"})`, fetchImpl),
      queryPrometheusInstant(promUrl, `(sum(pg_stat_database_blks_hit{datname="${dbName}"}) / NULLIF(sum(pg_stat_database_blks_hit{datname="${dbName}"}) + sum(pg_stat_database_blks_read{datname="${dbName}"}), 0)) * 100`, fetchImpl),
      queryPrometheusInstant(promUrl, `rate(pg_stat_database_temp_bytes{datname="${dbName}"}[5m])`, fetchImpl),
      queryPrometheusInstant(promUrl, `sum(pg_locks_count{datname="${dbName}"})`, fetchImpl),
      queryPrometheusInstant(promUrl, 'max(avenor_service_active{service="lakshmi-postgres"})', fetchImpl),
      queryPrometheusInstant(promUrl, 'max(avenor_service_restarts{service="lakshmi-hyundai-backend"})', fetchImpl),
      queryPrometheusInstant(promUrl, 'max(avenor_service_restarts{service="lakshmi-postgres"})', fetchImpl),
      queryPrometheusInstant(promUrl, 'changes(avenor_service_restarts{service="lakshmi-hyundai-backend"}[24h])', fetchImpl),
      queryPrometheusInstant(promUrl, 'changes(avenor_service_restarts{service="lakshmi-postgres"}[24h])', fetchImpl),
      queryPrometheusInstant(promUrl, `max(pg_stat_activity_max_tx_duration{datname="${dbName}"})`, fetchImpl),
      queryPrometheusInstant(promUrl, `sum(pg_stat_user_tables_n_dead_tup{datname="${dbName}"})`, fetchImpl),
      queryPrometheusInstant(promUrl, `max(pg_stat_user_tables_last_autovacuum{datname="${dbName}"})`, fetchImpl),
    ]),
  ]);

  const [
    nodeUp, cpuPct, memPct, swapPct, diskPct, vpsUptime,
    pgUp, pgSizeBytes, pgConnTotal, pgMaxConn, pgActive, pgIdle,
    pgDeadlocks, pgCacheHit, pgTempRate, pgLocks, pgContainerUp, backendRestarts,
    pgRestarts, backendRestartEvents24h, pgRestartEvents24h,
    pgMaxTxDuration, pgDeadTuplesProm, pgLastAutovacuumProm,
  ] = promResults;

  const prometheusReachable = promResults.some((r) => r.ok);
  const dbHealthy = readiness.body?.database === 'ok';

  const connUtilPct = pgConnTotal.value !== null && pgMaxConn.value
    ? Number(((pgConnTotal.value / pgMaxConn.value) * 100).toFixed(2))
    : null;

  const infrastructure = {
    collectorStatus: prometheusReachable && nodeUp.value === 1
      ? 'HEALTHY'
      : prometheusReachable
        ? 'WARNING'
        : 'UNKNOWN',
    cpuPercent: evaluateThreshold(cpuPct.value, { warn: 75, crit: 90, collectedAt: cpuPct.collectedAt, unit: '%' }),
    memoryPercent: evaluateThreshold(memPct.value, { warn: 80, crit: 92, collectedAt: memPct.collectedAt, unit: '%' }),
    swapPercent: evaluateThreshold(swapPct.value, { warn: 50, crit: 80, collectedAt: swapPct.collectedAt, unit: '%' }),
    diskPercent: evaluateThreshold(diskPct.value, { warn: 75, crit: 88, collectedAt: diskPct.collectedAt, unit: '%' }),
    vpsUptimeSeconds: buildMetric({
      value: vpsUptime.value,
      unit: 's',
      collectedAt: vpsUptime.collectedAt,
      status: vpsUptime.value !== null ? 'HEALTHY' : 'UNKNOWN',
    }),
    postgresContainerUp: buildMetric({
      value: pgContainerUp.value,
      unit: 'bool',
      collectedAt: pgContainerUp.collectedAt,
      status: pgContainerUp.value === 1 ? 'HEALTHY' : pgContainerUp.value === 0 ? 'CRITICAL' : 'UNKNOWN',
    }),
    postgresRestarts: buildMetric({
      value: pgRestarts.value,
      unit: 'count',
      collectedAt: pgRestarts.collectedAt,
      status: pgRestarts.value !== null ? (pgRestarts.value > 0 ? 'WARNING' : 'HEALTHY') : 'UNKNOWN',
    }),
    serviceRestartHistory: {
      backend: {
        currentCount: buildMetric({
          value: backendRestarts.value,
          unit: 'count',
          collectedAt: backendRestarts.collectedAt,
          status: backendRestarts.value !== null ? (backendRestarts.value > 0 ? 'WARNING' : 'HEALTHY') : 'UNKNOWN',
        }),
        events24h: buildMetric({
          value: backendRestartEvents24h.value,
          unit: 'count',
          collectedAt: backendRestartEvents24h.collectedAt,
          status: backendRestartEvents24h.value !== null ? (backendRestartEvents24h.value > 0 ? 'WARNING' : 'HEALTHY') : 'UNKNOWN',
        }),
      },
      postgres: {
        currentCount: buildMetric({
          value: pgRestarts.value,
          unit: 'count',
          collectedAt: pgRestarts.collectedAt,
          status: pgRestarts.value !== null ? (pgRestarts.value > 0 ? 'WARNING' : 'HEALTHY') : 'UNKNOWN',
        }),
        events24h: buildMetric({
          value: pgRestartEvents24h.value,
          unit: 'count',
          collectedAt: pgRestartEvents24h.collectedAt,
          status: pgRestartEvents24h.value !== null ? (pgRestartEvents24h.value > 0 ? 'WARNING' : 'HEALTHY') : 'UNKNOWN',
        }),
      },
    },
  };

  const longestQuerySecValue = pgMaxTxDuration.value !== null
    ? pgMaxTxDuration.value
    : (pgRuntimeStats?.maxQuerySeconds ?? null);
  const longestQuerySource = pgMaxTxDuration.value !== null ? 'prometheus' : 'postgres-stats';
  const longestQueryCollectedAt = pgMaxTxDuration.value !== null ? pgMaxTxDuration.collectedAt : nowIso;

  const lastAutovacuumValue = pgLastAutovacuumProm.value && pgLastAutovacuumProm.value > 0
    ? new Date(pgLastAutovacuumProm.value * 1000).toISOString()
    : (pgRuntimeStats?.lastAutovacuumAt ?? null);
  const deadTuplesValue = pgDeadTuplesProm.value !== null
    ? pgDeadTuplesProm.value
    : (pgRuntimeStats?.deadTuples ?? null);

  const postgresql = {
    availability: buildMetric({
      value: dbHealthy ? 1 : 0,
      unit: 'bool',
      source: 'backend-readiness',
      collectedAt: nowIso,
      status: dbHealthy ? 'HEALTHY' : 'CRITICAL',
    }),
    exporterUp: buildMetric({
      value: pgUp.value,
      unit: 'bool',
      collectedAt: pgUp.collectedAt,
      status: pgUp.value === 1 ? 'HEALTHY' : pgUp.value === 0 ? 'CRITICAL' : 'UNKNOWN',
    }),
    databaseSizeBytes: buildMetric({
      value: pgSizeBytes.value,
      unit: 'bytes',
      collectedAt: pgSizeBytes.collectedAt,
      status: pgSizeBytes.value !== null ? 'HEALTHY' : 'UNKNOWN',
    }),
    connectionUtilizationPercent: evaluateThreshold(connUtilPct, { warn: 70, crit: 85, collectedAt: pgConnTotal.collectedAt, unit: '%' }),
    activeConnections: buildMetric({ value: pgActive.value, unit: 'count', collectedAt: pgActive.collectedAt, status: pgActive.value !== null ? 'HEALTHY' : 'UNKNOWN' }),
    idleConnections: buildMetric({ value: pgIdle.value, unit: 'count', collectedAt: pgIdle.collectedAt, status: pgIdle.value !== null ? 'HEALTHY' : 'UNKNOWN' }),
    maxConnections: buildMetric({ value: pgMaxConn.value, unit: 'count', collectedAt: pgMaxConn.collectedAt, status: pgMaxConn.value !== null ? 'HEALTHY' : 'UNKNOWN' }),
    deadlocksTotal: evaluateThreshold(pgDeadlocks.value, { warn: 1, crit: 5, collectedAt: pgDeadlocks.collectedAt, unit: 'cumulative' }),
    cacheHitRatioPercent: evaluateThreshold(pgCacheHit.value, { warn: 95, crit: 90, collectedAt: pgCacheHit.collectedAt, unit: '%', invert: true }),
    tempBytesPerSec: evaluateThreshold(pgTempRate.value, { warn: 5_000_000, crit: 25_000_000, collectedAt: pgTempRate.collectedAt, unit: 'B/s' }),
    waitingLocksCount: evaluateThreshold(pgLocks.value, { warn: 5, crit: 15, collectedAt: pgLocks.collectedAt, unit: 'count' }),
    longRunningQueriesCount: evaluateThreshold(pgRuntimeStats?.longRunningCount ?? null, {
      warn: 1,
      crit: 5,
      collectedAt: nowIso,
      unit: 'count',
      source: 'postgres-stats',
    }),
    longestQuerySeconds: evaluateThreshold(longestQuerySecValue, {
      warn: 5,
      crit: 30,
      collectedAt: longestQueryCollectedAt,
      unit: 's',
      source: longestQuerySource,
    }),
    autovacuumActiveWorkers: buildMetric({
      value: pgRuntimeStats?.activeAutovacuumWorkers ?? null,
      unit: 'count',
      source: 'postgres-stats',
      collectedAt: nowIso,
      status: pgRuntimeStats?.activeAutovacuumWorkers !== undefined && pgRuntimeStats?.activeAutovacuumWorkers !== null ? 'HEALTHY' : 'UNKNOWN',
    }),
    lastAutovacuumAt: buildMetric({
      value: lastAutovacuumValue,
      unit: 'timestamp',
      source: pgLastAutovacuumProm.value ? 'prometheus' : 'postgres-stats',
      collectedAt: pgLastAutovacuumProm.value ? pgLastAutovacuumProm.collectedAt : nowIso,
      status: lastAutovacuumValue ? 'HEALTHY' : 'UNKNOWN',
    }),
    deadTuplesTotal: buildMetric({
      value: deadTuplesValue,
      unit: 'count',
      source: pgDeadTuplesProm.value !== null ? 'prometheus' : 'postgres-stats',
      collectedAt: pgDeadTuplesProm.value !== null ? pgDeadTuplesProm.collectedAt : nowIso,
      status: deadTuplesValue !== null ? 'HEALTHY' : 'UNKNOWN',
    }),
  };

  const application = {
    status: 'HEALTHY',
    releaseCommit: readReleaseCommit(),
    uptimeSeconds: appMetrics.uptimeSeconds,
    requestsPerMinute: appMetrics.requestsPerMinute,
    totalRequests: appMetrics.totalRequests,
    statusTotals: appMetrics.statusTotals,
    latencyMs: appMetrics.latencyMs,
    memoryBytes: appMetrics.memoryBytes,
    eventLoopDelayP95Ms: appMetrics.eventLoopDelayP95Ms,
    processRestarts: buildMetric({
      value: backendRestarts.value,
      unit: 'count',
      collectedAt: backendRestarts.collectedAt,
      status: backendRestarts.value !== null ? (backendRestarts.value > 0 ? 'WARNING' : 'HEALTHY') : 'UNKNOWN',
    }),
    slowestEndpoints: appMetrics.slowestEndpoints,
  };

  const backups = {
    status: 'UNKNOWN',
    latestBackupAt: null,
    ageHours: null,
    offServerStatus: 'UNKNOWN',
    integrityStatus: 'UNKNOWN',
    note: 'Automated backup infrastructure not yet configured; displaying UNKNOWN.',
  };

  const events = {
    recentAppErrors: appMetrics.recentErrors,
    recentSecurityEvents: appMetrics.recentSecurityEvents,
    securityTotals: appMetrics.securityTotals,
    failedSnapshotsCount: failedSnapshots === null ? 'UNKNOWN' : failedSnapshots,
    recentFailedImports: failedBatches || [],
  };

  const activeIncidentsCount = (dbHealthy ? 0 : 1)
    + (prometheusReachable ? 0 : 1)
    + (failedSnapshots && failedSnapshots > 0 ? 1 : 0)
    + (appMetrics.recentErrors.length > 0 ? 1 : 0);

  const overallStatus = !dbHealthy
    ? 'CRITICAL'
    : (!prometheusReachable || activeIncidentsCount > 0)
      ? 'WARNING'
      : 'HEALTHY';

  return res.json({
    collectedAt: nowIso,
    overview: {
      overallStatus,
      backendStatus: 'HEALTHY',
      databaseStatus: dbHealthy ? 'HEALTHY' : 'CRITICAL',
      vpsStatus: infrastructure.collectorStatus,
      monitoringCollectorStatus: prometheusReachable ? 'HEALTHY' : 'UNKNOWN',
      externalUptimeStatus: externalUptime.status,
      activeIncidentsCount,
      lastSuccessfulCollection: prometheusReachable ? (cpuPct.collectedAt || nowIso) : nowIso,
    },
    infrastructure,
    postgresql,
    application,
    backups,
    externalUptime,
    events,
  });
}

const RANGE_SPECS = {
  '1h': { seconds: 3600, step: 60 },
  '6h': { seconds: 21600, step: 300 },
  '24h': { seconds: 86400, step: 900 },
  '7d': { seconds: 604800, step: 3600 },
};

export async function getOpsHistory(req, res, deps = {}) {
  if (String(req.user?.role || '').toUpperCase() !== 'ADMIN') {
    return res.status(403).json({ message: 'Internal Operations Dashboard is restricted to Admin users.' });
  }
  if (!checkOpsRateLimit(req.user.id || 'admin')) {
    return res.status(429).json({ message: 'Too many monitoring requests. Please slow down.' });
  }

  const rangeKey = String(req.query.range || '1h');
  const spec = RANGE_SPECS[rangeKey];
  if (!spec) {
    return res.status(400).json({ message: 'range must be one of 1h, 6h, 24h, 7d.' });
  }

  const fetchImpl = deps.fetchImpl || fetch;
  const env = deps.env || process.env;
  const promUrl = env.PROMETHEUS_URL || 'http://127.0.0.1:9090';
  const dbName = getMonitoredDbName(env);
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - spec.seconds;

  const [cpu, memory, dbConns, apiRpm, apiP95] = await Promise.all([
    queryPrometheusRange(promUrl, '100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)', startSec, endSec, spec.step, fetchImpl),
    queryPrometheusRange(promUrl, '(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100', startSec, endSec, spec.step, fetchImpl),
    queryPrometheusRange(promUrl, `sum(pg_stat_activity_count{datname="${dbName}"})`, startSec, endSec, spec.step, fetchImpl),
    queryPrometheusRange(promUrl, 'sum(rate(avenor_http_requests_total[5m])) * 60', startSec, endSec, spec.step, fetchImpl),
    queryPrometheusRange(promUrl, 'avenor_http_request_duration_ms{quantile="0.95"}', startSec, endSec, spec.step, fetchImpl),
  ]);

  const available = [cpu, memory, dbConns, apiRpm, apiP95].some((r) => r.ok && r.points.length > 0);
  return res.json({
    range: rangeKey,
    available,
    status: available ? 'HEALTHY' : 'UNKNOWN',
    series: {
      cpuPercent: cpu.points,
      memoryPercent: memory.points,
      dbConnections: dbConns.points,
      apiRpm: apiRpm.points,
      apiP95Ms: apiP95.points,
    },
  });
}

export async function queryExternalUptimeStatus(fetchImpl = fetch, env = process.env) {
  const apiKey = String(env.UPTIMEROBOT_READONLY_API_KEY || '').trim();
  if (!apiKey) {
    return {
      provider: 'UptimeRobot',
      configured: false,
      status: 'UNKNOWN',
      uptimeRatio24h: null,
      responseTimeMs: null,
      lastCheckedAt: null,
      note: 'External uptime monitor key not configured (Phase 4 pending provider activation).',
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetchImpl('https://api.uptimerobot.com/v2/getMonitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, format: 'json', custom_uptime_ratios: '1-7', response_times: 1, response_times_limit: 1 }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { provider: 'UptimeRobot', configured: true, status: 'UNKNOWN', uptimeRatio24h: null, responseTimeMs: null, lastCheckedAt: null, note: 'External provider unreachable.' };
    }
    const payload = await res.json();
    if (payload?.stat && payload.stat !== 'ok') {
      return { provider: 'UptimeRobot', configured: true, status: 'UNKNOWN', uptimeRatio24h: null, responseTimeMs: null, lastCheckedAt: null, note: 'External provider returned an error status.' };
    }
    const monitor = payload?.monitors?.[0];
    if (!monitor) {
      return { provider: 'UptimeRobot', configured: true, status: 'UNKNOWN', uptimeRatio24h: null, responseTimeMs: null, lastCheckedAt: null, note: 'No monitor found.' };
    }
    const status = monitor.status === 2 ? 'HEALTHY' : monitor.status === 9 ? 'CRITICAL' : monitor.status === 8 ? 'WARNING' : 'UNKNOWN';
    const latestRt = monitor.response_times?.[0];
    const lastCheckedAt = latestRt?.datetime ? new Date(Number(latestRt.datetime) * 1000).toISOString() : null;
    const ratios = String(monitor.custom_uptime_ratio || '').split('-');
    const ratioNum = ratios[0] !== '' && Number.isFinite(Number(ratios[0])) ? Number(ratios[0]) : null;
    const rtNum = latestRt?.value !== undefined && latestRt?.value !== null && Number.isFinite(Number(latestRt.value))
      ? Number(latestRt.value)
      : null;
    return {
      provider: 'UptimeRobot',
      configured: true,
      status,
      uptimeRatio24h: ratioNum,
      responseTimeMs: rtNum,
      lastCheckedAt,
    };
  } catch {
    return { provider: 'UptimeRobot', configured: true, status: 'UNKNOWN', uptimeRatio24h: null, responseTimeMs: null, lastCheckedAt: null, note: 'External uptime check failed.' };
  } finally {
    clearTimeout(timer);
  }
}
