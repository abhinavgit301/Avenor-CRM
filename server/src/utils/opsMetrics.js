import { monitorEventLoopDelay } from 'node:perf_hooks';

const STARTED_AT = Date.now();
const MAX_LATENCY_SAMPLES = 500;
const MAX_RECENT_ITEMS = 25;

let loopMonitor = null;
try {
  loopMonitor = monitorEventLoopDelay({ resolution: 20 });
  loopMonitor.enable();
} catch {
  loopMonitor = null;
}

const latencySamples = [];
const endpointStats = new Map();
const recentErrors = [];
const recentSecurityEvents = [];
const statusTotals = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
const securityTotals = { authFailures401: 0, forbidden403: 0 };
let totalRequests = 0;

function normalizeRouteLabel(req) {
  const base = req.baseUrl || '';
  const routePath = req.route?.path ? String(req.route.path) : req.path || '/unknown';
  const combined = `${base}${routePath}`.replace(/\/+/g, '/');
  // Replace raw IDs/UUIDs/VINs with :id to prevent high-cardinality labels or PII leakage.
  return combined
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:uuid')
    .replace(/\/c[a-z0-9]{20,}/gi, '/:id')
    .replace(/\/\d+/g, '/:num')
    .slice(0, 120) || '/';
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export function recordSecurityEvent(type, route, statusCode) {
  if (statusCode === 401) securityTotals.authFailures401 += 1;
  if (statusCode === 403) securityTotals.forbidden403 += 1;
  recentSecurityEvents.unshift({
    timestamp: new Date().toISOString(),
    type,
    route: String(route || '/').slice(0, 120),
    statusCode,
  });
  if (recentSecurityEvents.length > MAX_RECENT_ITEMS) recentSecurityEvents.pop();
}

export function opsMetricsMiddleware(req, res, next) {
  if (req.path === '/metrics' || req.path.startsWith('/api/v1/ops')) {
    return next();
  }
  const startNs = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    const status = res.statusCode || 200;
    const route = normalizeRouteLabel(req);
    const key = `${req.method} ${route}`;

    totalRequests += 1;
    if (status >= 500) statusTotals['5xx'] += 1;
    else if (status >= 400) statusTotals['4xx'] += 1;
    else if (status >= 300) statusTotals['3xx'] += 1;
    else statusTotals['2xx'] += 1;

    latencySamples.push(durationMs);
    if (latencySamples.length > MAX_LATENCY_SAMPLES) latencySamples.shift();

    const current = endpointStats.get(key) || {
      endpoint: key,
      count: 0,
      errors5xx: 0,
      errors4xx: 0,
      totalMs: 0,
      maxMs: 0,
    };
    current.count += 1;
    if (status >= 500) current.errors5xx += 1;
    else if (status >= 400) current.errors4xx += 1;
    current.totalMs += durationMs;
    if (durationMs > current.maxMs) current.maxMs = durationMs;
    endpointStats.set(key, current);

    if (status >= 500) {
      recentErrors.unshift({
        timestamp: new Date().toISOString(),
        endpoint: key,
        statusCode: status,
        durationMs: Number(durationMs.toFixed(1)),
      });
      if (recentErrors.length > MAX_RECENT_ITEMS) recentErrors.pop();
    }
    if (status === 401 || status === 403) {
      recordSecurityEvent(status === 401 ? 'AUTH_FAILURE' : 'ACCESS_DENIED', key, status);
    }
  });
  return next();
}

export function getInProcessAppMetrics() {
  const sorted = [...latencySamples].sort((a, b) => a - b);
  const mem = process.memoryUsage();
  const eventLoopDelayMs = loopMonitor
    ? Number((loopMonitor.percentile(95) / 1e6).toFixed(2))
    : null;
  const uptimeSeconds = Math.floor(process.uptime());
  const avgMs = sorted.length
    ? Number((sorted.reduce((sum, v) => sum + v, 0) / sorted.length).toFixed(2))
    : 0;

  const slowestEndpoints = [...endpointStats.values()]
    .map((e) => ({
      endpoint: e.endpoint,
      count: e.count,
      avgMs: Number((e.totalMs / e.count).toFixed(2)),
      maxMs: Number(e.maxMs.toFixed(2)),
      errors5xx: e.errors5xx,
      errors4xx: e.errors4xx,
    }))
    .sort((a, b) => b.avgMs - a.avgMs)
    .slice(0, 8);

  return {
    startedAt: new Date(STARTED_AT).toISOString(),
    uptimeSeconds,
    totalRequests,
    requestsPerMinute: uptimeSeconds > 0 ? Number(((totalRequests / uptimeSeconds) * 60).toFixed(2)) : 0,
    statusTotals: { ...statusTotals },
    latencyMs: {
      avg: avgMs,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
    },
    memoryBytes: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
    },
    eventLoopDelayP95Ms: eventLoopDelayMs,
    slowestEndpoints,
    recentErrors: [...recentErrors],
    securityTotals: { ...securityTotals },
    recentSecurityEvents: [...recentSecurityEvents],
  };
}

export function renderPrometheusMetrics() {
  const m = getInProcessAppMetrics();
  const lines = [
    '# HELP avenor_app_uptime_seconds Express process uptime in seconds',
    '# TYPE avenor_app_uptime_seconds gauge',
    `avenor_app_uptime_seconds ${m.uptimeSeconds}`,
    '# HELP avenor_http_requests_total Total HTTP requests handled by status class',
    '# TYPE avenor_http_requests_total counter',
    `avenor_http_requests_total{status_class="2xx"} ${m.statusTotals['2xx']}`,
    `avenor_http_requests_total{status_class="3xx"} ${m.statusTotals['3xx']}`,
    `avenor_http_requests_total{status_class="4xx"} ${m.statusTotals['4xx']}`,
    `avenor_http_requests_total{status_class="5xx"} ${m.statusTotals['5xx']}`,
    '# HELP avenor_http_request_duration_ms HTTP request latency percentiles in ms',
    '# TYPE avenor_http_request_duration_ms gauge',
    `avenor_http_request_duration_ms{quantile="0.5"} ${m.latencyMs.p50}`,
    `avenor_http_request_duration_ms{quantile="0.95"} ${m.latencyMs.p95}`,
    `avenor_http_request_duration_ms{quantile="0.99"} ${m.latencyMs.p99}`,
    '# HELP avenor_process_memory_rss_bytes Resident set size in bytes',
    '# TYPE avenor_process_memory_rss_bytes gauge',
    `avenor_process_memory_rss_bytes ${m.memoryBytes.rss}`,
    '# HELP avenor_process_memory_heap_used_bytes V8 heap used in bytes',
    '# TYPE avenor_process_memory_heap_used_bytes gauge',
    `avenor_process_memory_heap_used_bytes ${m.memoryBytes.heapUsed}`,
    '# HELP avenor_security_events_total Security-relevant HTTP denials',
    '# TYPE avenor_security_events_total counter',
    `avenor_security_events_total{type="401"} ${m.securityTotals.authFailures401}`,
    `avenor_security_events_total{type="403"} ${m.securityTotals.forbidden403}`,
  ];
  if (m.eventLoopDelayP95Ms !== null) {
    lines.push(
      '# HELP avenor_event_loop_delay_p95_ms Node.js event loop delay p95 in ms',
      '# TYPE avenor_event_loop_delay_p95_ms gauge',
      `avenor_event_loop_delay_p95_ms ${m.eventLoopDelayP95Ms}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function isLoopbackAddress(remoteAddress = '') {
  const addr = String(remoteAddress || '').trim();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}
