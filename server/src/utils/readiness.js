export function readExperimentalFlags(env = process.env) {
  const enabled = (name) => ['true', '1'].includes(String(env[name] || '').trim().toLowerCase());
  return {
    dueConsistentReads: enabled('DUE_CALL_LIST_CONSISTENT_READS_ENABLED'),
    dueCacheBypass: enabled('DUE_CALL_LIST_CACHE_BYPASS'),
    followUpConsistentReads: enabled('FOLLOW_UP_CONSISTENT_READS_ENABLED'),
    performanceAggregates: enabled('PERFORMANCE_AGGREGATES_ENABLED'),
  };
}

export async function getReadiness(db, env = process.env) {
  const timestamp = new Date().toISOString();
  try {
    await db.$queryRaw`SELECT 1`;
    return {
      statusCode: 200,
      body: {
        ok: true,
        service: 'lakshmi-hyundai-crm-api',
        database: 'ok',
        timestamp,
        experimentalFlags: readExperimentalFlags(env),
      },
    };
  } catch {
    return {
      statusCode: 503,
      body: {
        ok: false,
        service: 'lakshmi-hyundai-crm-api',
        database: 'unavailable',
        timestamp,
        experimentalFlags: readExperimentalFlags(env),
      },
    };
  }
}
