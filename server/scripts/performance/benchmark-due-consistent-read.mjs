// Read-only controller benchmark for the opt-in due consistent-read gate.
//
// node scripts/performance/benchmark-due-consistent-read.mjs [--iterations 100]
//
// It never enables the flag or writes a snapshot. It uses the guarded benchmark database
// and excludes HTTP/network authentication time.
import { performance } from 'node:perf_hooks';
import { startScript } from './perf-db.mjs';
import { summarizeDurations } from './due-parity.mjs';
import { assertProcessMatchesWorkshopTimezone } from '../../src/utils/workshopTime.js';

const timezone = assertProcessMatchesWorkshopTimezone();
const iterationIndex = process.argv.indexOf('--iterations');
const iterations = iterationIndex >= 0
  ? Number(process.argv[iterationIndex + 1])
  : 100;
if (!Number.isInteger(iterations) || iterations < 20 || iterations > 200) {
  console.error('benchmark-due-consistent-read: --iterations must be an integer between 20 and 200');
  process.exit(2);
}

process.env.CALL_LIST_CACHE_TTL_SECONDS = '0';
const { prisma } = await startScript('benchmark-due-consistent-read', { write: false, requireTables: false });

async function invoke(getDueCallList, user, consistent) {
  const previousConsistent = process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED;
  const previousBypass = process.env.DUE_CALL_LIST_CACHE_BYPASS;
  process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = String(consistent);
  process.env.DUE_CALL_LIST_CACHE_BYPASS = 'false';
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const started = performance.now();
  try {
    await getDueCallList({
      method: 'GET',
      user,
      query: { window: '1y', limit: '50' },
    }, response);
    return { elapsedMs: performance.now() - started, statusCode: response.statusCode };
  } finally {
    if (previousConsistent === undefined) delete process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED;
    else process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = previousConsistent;
    if (previousBypass === undefined) delete process.env.DUE_CALL_LIST_CACHE_BYPASS;
    else process.env.DUE_CALL_LIST_CACHE_BYPASS = previousBypass;
  }
}

try {
  const users = await prisma.user.findMany({
    where: { role: 'CRE', status: 'active', ccmId: { not: null } },
    orderBy: { id: 'asc' },
    take: 1,
    select: { id: true, role: true, ccmId: true },
  });
  if (users.length !== 1) throw new Error('No active benchmark CRE with a CCM was found.');
  const user = users[0];
  const { getDueCallList } = await import('../../src/controllers/recordsController.js');

  await invoke(getDueCallList, user, false);
  await invoke(getDueCallList, user, true);

  const timings = { baseline: [], consistent: [] };
  for (let index = 0; index < iterations; index += 1) {
    const order = index % 2 === 0
      ? [{ key: 'baseline', value: false }, { key: 'consistent', value: true }]
      : [{ key: 'consistent', value: true }, { key: 'baseline', value: false }];
    for (const entry of order) {
      const result = await invoke(getDueCallList, user, entry.value);
      if (result.statusCode !== 200) throw new Error(`Due benchmark returned HTTP ${result.statusCode}.`);
      timings[entry.key].push(result.elapsedMs);
    }
  }

  console.log(JSON.stringify({
    kind: 'due-consistent-read',
    database: 'lakshmi_hyundai_crm_bench',
    timezone: timezone.effective,
    mode: 'read-only controller benchmark; excludes HTTP, network and authentication',
    iterations,
    baseline: summarizeDurations(timings.baseline),
    consistent: summarizeDurations(timings.consistent),
  }, null, 2));
} finally {
  await prisma.$disconnect();
}
