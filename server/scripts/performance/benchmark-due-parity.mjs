import { startScript } from './perf-db.mjs';
import { compareDueSources, dueParityMatches, summarizeDurations } from './due-parity.mjs';
import { assertProcessMatchesWorkshopTimezone } from '../../src/utils/workshopTime.js';

const timezone = assertProcessMatchesWorkshopTimezone();
const { args, prisma } = await startScript('benchmark-due-parity', { write: false, requireTables: false });

function boundedInteger(value, fallback, max, name) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new Error(`--${name} must be an integer between 1 and ${max}.`);
  }
  return number;
}

let phase = 'validation';
try {
  const allowedValues = new Set(['samples', 'users-per-role', 'env-file', 'expect-db']);
  const allowedFlags = new Set(['allow-non-bench']);
  if ([...Object.keys(args.values)].some((name) => !allowedValues.has(name))
    || [...args.flags].some((name) => !allowedFlags.has(name))) {
    throw new Error('Unsupported or malformed option.');
  }
  const samples = boundedInteger(args.values.samples, 3, 10, 'samples');
  const usersPerRole = boundedInteger(args.values['users-per-role'], 1, 3, 'users-per-role');
  const { classifyDueCohorts, creDueWhere, loadCallListRecords, loadDueCohorts } =
    await import('../../src/controllers/recordsController.js');
  phase = 'selecting scopes';
  const usersByRole = {};
  for (const role of ['CRE', 'CCM']) {
    const users = await prisma.user.findMany({
      where: { role, status: 'active', AND: [{ ccmId: { not: null } }, { ccmId: { not: '' } }] },
      orderBy: { id: 'asc' },
      take: usersPerRole,
      select: { id: true, role: true, ccmId: true },
    });
    if (users.length !== usersPerRole) throw new Error(`Not enough active ${role} accounts with a CCM.`);
    usersByRole[role] = users;
  }

  const reports = {};
  let matches = true;
  for (const [role, users] of Object.entries(usersByRole)) {
    const roleReport = { scopes: users.length, comparisons: [], timings: { full: [], candidate: [] } };
    for (const user of users) {
      const where = role === 'CRE' ? creDueWhere(user.id, user.ccmId) : { ccmId: user.ccmId };
      for (let index = 0; index < samples; index += 1) {
        phase = `${role} comparison`;
        const asOf = new Date();
        const result = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '55s'`;
          return compareDueSources({
            fullScan: async () => classifyDueCohorts(await loadCallListRecords(where, asOf, user, { db: tx }), asOf),
            candidateScan: () => loadDueCohorts(where, asOf, user, { db: tx }),
            candidateFirst: index % 2 === 1,
          });
        }, { isolationLevel: 'RepeatableRead', timeout: 120000, maxWait: 2000 });
        roleReport.comparisons.push(result.comparison);
        roleReport.timings.full.push(result.times.full);
        roleReport.timings.candidate.push(result.times.candidate);
        if (!dueParityMatches(result.comparison)) matches = false;
      }
    }
    reports[role] = {
      scopes: roleReport.scopes,
      comparisons: roleReport.comparisons,
      timings: {
        full: summarizeDurations(roleReport.timings.full),
        candidate: summarizeDurations(roleReport.timings.candidate),
      },
    };
  }
  console.log(JSON.stringify({
    kind: 'due-parity',
    timezone: timezone.effective,
    mode: 'read-only repeatable-read controller comparison; excludes HTTP and network',
    samplesPerScope: samples,
    reports,
    matches,
  }, null, 2));
  if (!matches) process.exitCode = 1;
} catch (error) {
  const detail = phase === 'validation' || (phase === 'selecting scopes' && error.message.startsWith('Not enough active '))
    ? error.message
    : `${error.name}${error.code ? ` (${error.code})` : ''}`;
  console.error(`benchmark-due-parity failed during ${phase}: ${detail}`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
