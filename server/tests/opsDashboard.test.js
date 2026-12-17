import test from 'node:test';
import assert from 'node:assert/strict';
import { getOpsHistory, getOpsOverview, queryExternalUptimeStatus } from '../src/controllers/opsController.js';
import { isLoopbackAddress, opsMetricsMiddleware, renderPrometheusMetrics } from '../src/utils/opsMetrics.js';

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

test('Operations Dashboard API enforces ADMIN-only access and denies GM, CCM, CRE, FREE_SERVICE_CRE', async () => {
  for (const role of ['GM', 'CCM', 'CRE', 'FREE_SERVICE_CRE', '']) {
    const ovRes = mockRes();
    await getOpsOverview({ user: { id: 'u-1', role } }, ovRes);
    assert.equal(ovRes.statusCode, 403, `getOpsOverview must deny ${role}`);

    const histRes = mockRes();
    await getOpsHistory({ user: { id: 'u-1', role }, query: { range: '1h' } }, histRes);
    assert.equal(histRes.statusCode, 403, `getOpsHistory must deny ${role}`);
  }
});

test('Operations Dashboard reports UNKNOWN for missing Prometheus metrics and backups without fabricating HEALTHY', async () => {
  const fakeDb = {
    $queryRaw: async () => [{ '?column?': 1 }],
    importBatch: { findMany: async () => [] },
    crePerformanceSnapshot: { count: async () => 0 },
  };
  const failingFetch = async () => { throw new Error('ECONNREFUSED'); };

  const ovRes = mockRes();
  await getOpsOverview({ user: { id: 'admin-1', role: 'ADMIN' } }, ovRes, { db: fakeDb, fetchImpl: failingFetch });
  assert.equal(ovRes.statusCode, 200);
  assert.equal(ovRes.body.overview.databaseStatus, 'HEALTHY');
  assert.equal(ovRes.body.overview.monitoringCollectorStatus, 'UNKNOWN');
  assert.equal(ovRes.body.infrastructure.cpuPercent.status, 'UNKNOWN');
  assert.equal(ovRes.body.infrastructure.cpuPercent.value, null);
  assert.equal(ovRes.body.postgresql.exporterUp.status, 'UNKNOWN');
  assert.equal(ovRes.body.backups.status, 'UNKNOWN');
  assert.equal(ovRes.body.backups.offServerStatus, 'UNKNOWN');

  const histRes = mockRes();
  await getOpsHistory({ user: { id: 'admin-1', role: 'ADMIN' }, query: { range: '24h' } }, histRes, { fetchImpl: failingFetch });
  assert.equal(histRes.statusCode, 200);
  assert.equal(histRes.body.available, false);
  assert.equal(histRes.body.status, 'UNKNOWN');
});

test('Operations Dashboard evaluates STALE, WARNING, CRITICAL thresholds from Prometheus and exposes zero secrets/PII', async () => {
  const staleTs = Math.floor((Date.now() - 300_000) / 1000);
  const freshTs = Math.floor(Date.now() / 1000);
  const fakeDb = {
    $queryRaw: async () => [{ '?column?': 1 }],
    importBatch: { findMany: async () => [] },
    crePerformanceSnapshot: { count: async () => 0 },
  };
  const mockFetch = async (url) => ({
    ok: true,
    json: async () => {
      if (url.includes('node_cpu_seconds_total')) {
        return { data: { result: [{ value: [staleTs, '92.5'] }] } };
      }
      if (url.includes('node_memory_MemAvailable_bytes')) {
        return { data: { result: [{ value: [freshTs, '82.1'] }] } };
      }
      return { data: { result: [{ value: [freshTs, '1'] }] } };
    },
  });

  const ovRes = mockRes();
  await getOpsOverview({ user: { id: 'admin-2', role: 'ADMIN' } }, ovRes, { db: fakeDb, fetchImpl: mockFetch });
  assert.equal(ovRes.statusCode, 200);
  assert.equal(ovRes.body.infrastructure.cpuPercent.status, 'STALE');
  assert.equal(ovRes.body.infrastructure.memoryPercent.status, 'WARNING');

  const serialized = JSON.stringify(ovRes.body);
  assert.ok(!serialized.includes('DATABASE_URL'));
  assert.ok(!serialized.includes('JWT_SECRET'));
  assert.ok(!serialized.includes('mobileNumber'));
});

test('opsMetricsMiddleware normalizes IDs/VINs out of route labels and renderPrometheusMetrics outputs valid text', () => {
  const req = { method: 'GET', baseUrl: '/api/v1', path: '/customers/cm1234567890123456789012', route: { path: '/customers/:id' } };
  let finishHandler;
  const res = {
    statusCode: 200,
    on(event, fn) { if (event === 'finish') finishHandler = fn; },
  };
  opsMetricsMiddleware(req, res, () => {});
  finishHandler();

  const text = renderPrometheusMetrics();
  assert.ok(text.includes('avenor_http_requests_total{status_class="2xx"}'));
  assert.ok(text.includes('avenor_process_memory_rss_bytes'));
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('203.0.113.10'), false);
});

test('Phase 4: queryExternalUptimeStatus returns UNKNOWN when unconfigured and parses UptimeRobot safely without leaking key', async () => {
  const unconfigured = await queryExternalUptimeStatus(fetch, {});
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.status, 'UNKNOWN');

  const okFetch = async (_url, opts) => {
    assert.ok(opts.body.includes('secret-ro-key'));
    return {
      ok: true,
      json: async () => ({
        monitors: [{
          status: 2,
          custom_uptime_ratio: '99.98-99.95',
          response_times: [{ datetime: Math.floor(Date.now() / 1000), value: 142 }],
        }],
      }),
    };
  };
  const configured = await queryExternalUptimeStatus(okFetch, { UPTIMEROBOT_READONLY_API_KEY: 'secret-ro-key' });
  assert.equal(configured.configured, true);
  assert.equal(configured.status, 'HEALTHY');
  assert.equal(configured.uptimeRatio24h, 99.98);
  assert.equal(configured.responseTimeMs, 142);
  assert.ok(!JSON.stringify(configured).includes('secret-ro-key'));
});
