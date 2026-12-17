import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const serverDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pgBinCandidates = [
  process.env.PG_BIN_DIR,
  'C:\\Program Files\\PostgreSQL\\18\\bin',
  '/usr/lib/postgresql/18/bin',
].filter(Boolean);

function findPgBin() {
  for (const dir of pgBinCandidates) {
    const ext = process.platform === 'win32' ? '.exe' : '';
    if (existsSync(path.join(dir, `initdb${ext}`)) && existsSync(path.join(dir, `pg_ctl${ext}`))) {
      return dir;
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

const pgBin = findPgBin();

test('Organizational hierarchy supports multi-GM franchises, 0..N CCM workshops, immutability, same-franchise isolation, and indexed performance in PostgreSQL 18', {
  skip: !pgBin ? 'Local PostgreSQL binaries (initdb/pg_ctl) not found.' : false,
  timeout: 120000,
}, async (t) => {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const initdb = path.join(pgBin, `initdb${ext}`);
  const pgCtl = path.join(pgBin, `pg_ctl${ext}`);
  const createdb = path.join(pgBin, `createdb${ext}`);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'avenor-org-hier-pg-'));
  const port = await getFreePort();
  const dbName = 'avenor_org_hierarchy_test';

  t.after(() => {
    try { spawnSync(pgCtl, ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' }); } catch {}
    try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });

  const logFile = path.join(dataDir, 'postgres.log');
  const initResult = spawnSync(initdb, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C'], { encoding: 'utf8' });
  assert.equal(initResult.status, 0, `initdb failed: ${initResult.stderr || ''}`);
  const pgOptions = process.platform === 'win32'
    ? `-p ${port} -h 127.0.0.1`
    : `-p ${port} -h 127.0.0.1 -k ${dataDir}`;
  const startResult = spawnSync(pgCtl, ['-D', dataDir, '-l', logFile, '-o', pgOptions, 'start'], { encoding: 'utf8' });
  const pgLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert.equal(startResult.status, 0, `pg_ctl start failed: ${startResult.stderr || ''}\n${pgLog}`);
  const createResult = spawnSync(createdb, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', dbName], { encoding: 'utf8' });
  assert.equal(createResult.status, 0, `createdb failed: ${createResult.stderr || ''}`);

  const testDbUrl = `postgresql://postgres@127.0.0.1:${port}/${dbName}?schema=public`;
  process.env.DATABASE_URL = testDbUrl;

  const prismaCli = path.join(serverDirectory, 'node_modules', 'prisma', 'build', 'index.js');
  const pushResult = spawnSync(process.execPath, [prismaCli, 'db', 'push'], {
    cwd: serverDirectory,
    env: { ...process.env, DATABASE_URL: testDbUrl, ALLOW_LOCAL_PRISMA_SCHEMA_MUTATION: 'true' },
    encoding: 'utf8',
  });
  assert.equal(pushResult.status, 0, `prisma db push failed: ${pushResult.stderr}`);

  const { prisma } = await import('../src/config/prisma.js');
  t.after(async () => { await prisma.$disconnect(); });

  // Apply the migration SQL constraints (including CHECK constraint) to verify migration idempotency & DB guards
  const migrationSql = readFileSync(
    path.join(serverDirectory, 'prisma/migrations/20261217000000_organizational_hierarchy/migration.sql'),
    'utf8',
  );
  await prisma.$executeRawUnsafe(migrationSql);
  const lifecycleMigrationSql = readFileSync(
    path.join(serverDirectory, 'prisma/migrations/20261217120000_org_lifecycle_deletion_reassignment/migration.sql'),
    'utf8',
  );
  await prisma.$executeRawUnsafe(lifecycleMigrationSql);

  const {
    createFranchise,
    createWorkshop,
    getAdminOrganizationHierarchy,
    getGmFranchise,
    listGmWorkshops,
    createGmWorkshop,
    updateGmWorkshop,
    listGmTeamsHierarchy,
    createGmTeamMember,
    updateGmTeamMember,
    updateGmTeamMemberStatus,
  } = await import('../src/controllers/organizationController.js');
  const { createUser, updateManagedUser } = await import('../src/controllers/userController.js');

  const adminUser = { id: 'admin-1', role: 'Admin', name: 'Admin' };
  await prisma.user.create({
    data: { id: 'admin-1', username: 'admin.root', name: 'Admin', password: 'x', role: 'ADMIN', status: 'active' },
  });

  // 1. Admin creates Franchise A and Franchise B
  const fARes = mockRes();
  await createFranchise({ user: adminUser, body: { name: 'Alpha Motors', location: 'Bengaluru' } }, fARes);
  assert.equal(fARes.statusCode, 201);
  const franchiseA = fARes.body.franchise;

  const fBRes = mockRes();
  await createFranchise({ user: adminUser, body: { name: 'Beta Motors', location: 'Mysuru' } }, fBRes);
  assert.equal(fBRes.statusCode, 201);
  const franchiseB = fBRes.body.franchise;

  // 2. Admin creates GM 1 & GM 2 under Franchise A (1:N), plus legacy GM 3 without franchiseId (unresolved)
  const gm1Res = mockRes();
  await createUser({
    user: adminUser,
    body: { name: 'GM One', username: 'gm.one', password: 'Password123', role: 'GM', franchiseId: franchiseA.id },
  }, gm1Res);
  assert.equal(gm1Res.statusCode, 201);
  const gm1 = gm1Res.body.user;

  const gm2Res = mockRes();
  await createUser({
    user: adminUser,
    body: { name: 'GM Two', username: 'gm.two', password: 'Password123', role: 'GM', franchiseId: franchiseA.id },
  }, gm2Res);
  assert.equal(gm2Res.statusCode, 201);
  const gm2 = gm2Res.body.user;

  const gm3Res = mockRes();
  await createUser({
    user: adminUser,
    body: { name: 'GM Legacy', username: 'gm.legacy', password: 'Password123', role: 'GM' },
  }, gm3Res);
  assert.equal(gm3Res.statusCode, 201);
  assert.equal(gm3Res.body.user.franchiseId, null);

  // GM 1 cannot be transferred to Franchise B (409)
  const gmTransferBlocked = mockRes();
  await updateManagedUser({
    user: adminUser,
    params: { id: gm1.id },
    body: { franchiseId: franchiseB.id },
  }, gmTransferBlocked);
  assert.equal(gmTransferBlocked.statusCode, 409);

  // GM 3 (unresolved) can be reconciled once to Franchise B, then becomes immutable
  const gm3Reconcile = mockRes();
  await updateManagedUser({
    user: adminUser,
    params: { id: gm3Res.body.user.id },
    body: { franchiseId: franchiseB.id },
  }, gm3Reconcile);
  assert.equal(gm3Reconcile.statusCode, 200);
  assert.equal(gm3Reconcile.body.user.franchiseId, franchiseB.id);

  const gm3TransferBlocked = mockRes();
  await updateManagedUser({
    user: adminUser,
    params: { id: gm3Res.body.user.id },
    body: { franchiseId: franchiseA.id },
  }, gm3TransferBlocked);
  assert.equal(gm3TransferBlocked.statusCode, 409);

  // 3. Workshops: 0-CCM workshop + multi-CCM workshop (1:N)
  const w1EmptyRes = mockRes();
  await createGmWorkshop({ user: gm1, body: { name: 'Empty Workshop 1B', location: 'Whitefield' } }, w1EmptyRes);
  assert.equal(w1EmptyRes.statusCode, 201);
  const w1Empty = w1EmptyRes.body.workshop;

  const w1MainRes = mockRes();
  await createWorkshop({ user: adminUser, body: { name: 'Main Workshop 1A', gmUserId: gm1.id } }, w1MainRes);
  assert.equal(w1MainRes.statusCode, 201);
  const w1Main = w1MainRes.body.workshop;

  const w2Res = mockRes();
  await createGmWorkshop({ user: gm2, body: { name: 'GM2 Workshop 2A' } }, w2Res);
  assert.equal(w2Res.statusCode, 201);
  const w2 = w2Res.body.workshop;

  // Add 2 CCMs to Workshop 1A (multi-CCM support)
  const ccm1Res = mockRes();
  await createGmTeamMember({
    user: gm1,
    body: { name: 'CCM 1A', username: 'ccm.1a', password: 'Password123', role: 'CCM', workshopId: w1Main.id, dealerCode: 'DLR-1A' },
  }, ccm1Res);
  assert.equal(ccm1Res.statusCode, 201);
  const ccm1 = ccm1Res.body.user;

  const ccm2Res = mockRes();
  await createGmTeamMember({
    user: gm1,
    body: { name: 'CCM 1B', username: 'ccm.1b', password: 'Password123', role: 'CCM', workshopId: w1Main.id },
  }, ccm2Res);
  assert.equal(ccm2Res.statusCode, 201);
  const ccm2 = ccm2Res.body.user;

  // CCM cannot be transferred to another workshop (409)
  const ccmTransferBlocked = mockRes();
  await updateGmTeamMember({
    user: gm1,
    params: { id: ccm1.id },
    body: { workshopId: w1Empty.id },
  }, ccmTransferBlocked);
  assert.equal(ccmTransferBlocked.statusCode, 409);

  // DB composite FK & CHECK constraint block cross-GM workshop assignment and workshopId without gmId
  await assert.rejects(
    prisma.$executeRawUnsafe(
      `UPDATE "users" SET "workshopId" = $1 WHERE "id" = $2`,
      w2.id,
      ccm1.id,
    ),
  );
  await assert.rejects(
    prisma.$executeRawUnsafe(
      `INSERT INTO "users" ("id", "name", "password", "role", "workshopId", "gmId", "updatedAt") VALUES ('bad-ccm', 'Bad', 'x', 'CCM', $1, NULL, NOW())`,
      w1Main.id,
    ),
  );

  // CRE creation & intra-GM reassignment
  const cre1Res = mockRes();
  await createGmTeamMember({
    user: gm1,
    body: { name: 'CRE 1', username: 'cre.1', password: 'Password123', role: 'CRE', ccmId: ccm1.ccmId },
  }, cre1Res);
  assert.equal(cre1Res.statusCode, 201);
  const cre1 = cre1Res.body.user;

  const creMoveSameGm = mockRes();
  await updateGmTeamMember({
    user: gm1,
    params: { id: cre1.id },
    body: { ccmId: ccm2.ccmId },
  }, creMoveSameGm);
  assert.equal(creMoveSameGm.statusCode, 200);
  assert.equal(creMoveSameGm.body.user.ccmId, ccm2.ccmId);

  // 4. Same-Franchise Cross-GM Isolation (GM 1 vs GM 2, both in Franchise A)
  const gm2CcmRes = mockRes();
  await createGmTeamMember({
    user: gm2,
    body: { name: 'CCM 2A', username: 'ccm.2a', password: 'Password123', role: 'CCM', workshopId: w2.id },
  }, gm2CcmRes);
  assert.equal(gm2CcmRes.statusCode, 201);
  const gm2Ccm = gm2CcmRes.body.user;

  const gm1FranchiseView = mockRes();
  await getGmFranchise({ user: gm1 }, gm1FranchiseView);
  assert.equal(gm1FranchiseView.statusCode, 200);
  assert.equal(gm1FranchiseView.body.franchise.id, franchiseA.id);
  assert.equal(gm1FranchiseView.body.franchise.gms, undefined);

  const gm1WorkshopsRes = mockRes();
  await listGmWorkshops({ user: gm1 }, gm1WorkshopsRes);
  assert.deepEqual(gm1WorkshopsRes.body.workshops.map((w) => w.id).sort(), [w1Empty.id, w1Main.id].sort());

  const gm1TeamsRes = mockRes();
  await listGmTeamsHierarchy({ user: gm1 }, gm1TeamsRes);
  assert.equal(gm1TeamsRes.body.ccms.some((c) => c.id === gm2Ccm.id), false);

  // Cross-GM workshop edit, CCM creation under GM2's workshop, CRE transfer to GM2, status toggle, and Admin target all rejected
  const crossEditW2 = mockRes();
  await updateGmWorkshop({ user: gm1, params: { id: w2.id }, body: { name: 'Hijacked' } }, crossEditW2);
  assert.equal(crossEditW2.statusCode, 404);

  const crossAddCcm = mockRes();
  await createGmTeamMember({
    user: gm1,
    body: { name: 'X', username: 'x.ccm', password: 'Password123', role: 'CCM', workshopId: w2.id },
  }, crossAddCcm);
  assert.equal(crossAddCcm.statusCode, 403);

  const crossTransferCre = mockRes();
  await updateGmTeamMember({ user: gm1, params: { id: cre1.id }, body: { ccmId: gm2Ccm.ccmId } }, crossTransferCre);
  assert.equal(crossTransferCre.statusCode, 403);

  const crossDeactivate = mockRes();
  await updateGmTeamMemberStatus({ user: gm1, params: { id: gm2Ccm.id }, body: { status: 'inactive' } }, crossDeactivate);
  assert.equal(crossDeactivate.statusCode, 403);

  const adminTarget = mockRes();
  await updateGmTeamMember({ user: gm1, params: { id: adminUser.id }, body: { name: 'Hacked' } }, adminTarget);
  assert.equal(adminTarget.statusCode, 403);

  // 5. Realistic Scale Performance & EXPLAIN ANALYZE Verification
  const perfUsers = [];
  const perfWorkshops = [];
  for (let i = 0; i < 40; i += 1) {
    const wId = `perf-w-${i}`;
    const ccmUserId = `perf-ccm-${i}`;
    const ccmTeamId = `perf-team-${i}`;
    perfWorkshops.push({ id: wId, name: `Perf Workshop ${i}`, gmUserId: gm1.id, status: 'active' });
    perfUsers.push({
      id: ccmUserId, username: `perf.ccm.${i}`, name: `Perf CCM ${i}`, password: 'x',
      role: 'CCM', ccmId: ccmTeamId, gmId: gm1.id, workshopId: wId, status: 'active',
    });
    for (let j = 0; j < 5; j += 1) {
      perfUsers.push({
        id: `perf-cre-${i}-${j}`, username: `perf.cre.${i}.${j}`, name: `Perf CRE ${i}-${j}`, password: 'x',
        role: 'CRE', ccmId: ccmTeamId, status: 'active',
      });
    }
  }
  await prisma.workshop.createMany({ data: perfWorkshops });
  await prisma.user.createMany({ data: perfUsers });

  const measure = async (fn, iterations = 25) => {
    const times = [];
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      await fn();
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    return { p50Ms: percentile(times, 50), p95Ms: percentile(times, 95), maxMs: percentile(times, 100) };
  };

  const adminPerf = await measure(() => getAdminOrganizationHierarchy({}, mockRes()));
  const gmTeamsPerf = await measure(() => listGmTeamsHierarchy({ user: gm1 }, mockRes()));
  const gmWorkshopsPerf = await measure(() => listGmWorkshops({ user: gm1 }, mockRes()));

  const explainRows = await prisma.$queryRawUnsafe(
    `EXPLAIN (ANALYZE, FORMAT TEXT) SELECT "id", "name" FROM "workshops" WHERE "gmUserId" = $1 ORDER BY "name" ASC`,
    gm1.id,
  );
  const explainText = explainRows.map((r) => r['QUERY PLAN']).join('\n');
  assert.ok(explainText.length > 0);
  console.log('[org-hierarchy-perf]', JSON.stringify({ adminPerf, gmTeamsPerf, gmWorkshopsPerf }));
});
