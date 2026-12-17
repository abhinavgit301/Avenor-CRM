import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

test('Phase 0 organizational scope resolution, listTeams, lifecycle transitions, and shared VIN isolation in PostgreSQL 18', async (t) => {
  const pgBin = findPgBin();
  if (!pgBin) {
    t.skip('Local PostgreSQL binaries not installed');
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'avenor-phase0-scope-'));
  const dataDir = path.join(tmpRoot, 'pgdata');
  const logFile = path.join(tmpRoot, 'postgres.log');
  const port = await getFreePort();
  const dbName = 'avenor_phase0_scope_test';
  const ext = process.platform === 'win32' ? '.exe' : '';

  try {
    const initResult = spawnSync(
      path.join(pgBin, `initdb${ext}`),
      ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8'],
      { encoding: 'utf8' },
    );
    assert.equal(initResult.status, 0, initResult.stderr);

    const pgOptions = process.platform === 'win32'
      ? `-p ${port} -h 127.0.0.1`
      : `-p ${port} -h 127.0.0.1 -k ${dataDir}`;
    const startResult = spawnSync(
      path.join(pgBin, `pg_ctl${ext}`),
      ['-D', dataDir, '-l', logFile, '-o', pgOptions, 'start'],
      { stdio: 'ignore' },
    );
    const pgLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    assert.equal(startResult.status, 0, `pg_ctl start failed:\n${pgLog}`);

    const createDb = spawnSync(
      path.join(pgBin, `createdb${ext}`),
      ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', dbName],
      { encoding: 'utf8' },
    );
    assert.equal(createDb.status, 0, createDb.stderr);

    const dbUrl = `postgresql://postgres@127.0.0.1:${port}/${dbName}`;
    process.env.DATABASE_URL = dbUrl;

    const prismaCli = path.join(serverDirectory, 'node_modules', 'prisma', 'build', 'index.js');
    const pushResult = spawnSync(process.execPath, [prismaCli, 'db', 'push'], {
      cwd: serverDirectory,
      env: { ...process.env, DATABASE_URL: dbUrl, ALLOW_LOCAL_PRISMA_SCHEMA_MUTATION: 'true' },
      encoding: 'utf8',
    });
    assert.equal(pushResult.status, 0, `${pushResult.stdout}\n${pushResult.stderr}`);

    const { prisma } = await import('../src/config/prisma.js');
    await prisma.$executeRawUnsafe('INSERT INTO "performance_snapshot_revisions" ("scope") VALUES (\'global\') ON CONFLICT ("scope") DO NOTHING;');
    for (const mig of ['20261217120000_org_lifecycle_deletion_reassignment', '20261217130000_org_lifecycle_audit_remediation']) {
      const sql = readFileSync(path.join(serverDirectory, 'prisma', 'migrations', mig, 'migration.sql'), 'utf8');
      await prisma.$executeRawUnsafe(sql);
    }

    const {
      assertGmCcmAccess,
      assertGmCreAccess,
      resolveCcmScopeIds,
      resolveFranchiseScope,
      resolveGmCcmIds,
      resolveWorkshopScope,
    } = await import('../src/utils/gmScope.js');
    const { deleteManagedUser, listTeams } = await import('../src/controllers/userController.js');
    const { executeOrgReassignment } = await import('../src/services/orgLifecycleService.js');

    const admin = await prisma.user.create({
      data: { id: 'admin-p0', username: 'adminp0', name: 'Admin P0', password: 'x', role: 'ADMIN', status: 'active' },
    });
    const f1 = await prisma.franchise.create({ data: { id: 'f-p0', name: 'Franchise P0' } });
    const gmA = await prisma.user.create({
      data: { id: 'gm-a', username: 'gma', name: 'GM A', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' },
    });
    const gmB = await prisma.user.create({
      data: { id: 'gm-b', username: 'gmb', name: 'GM B', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' },
    });

    const wsZero = await prisma.workshop.create({
      data: { id: 'ws-zero', name: 'Zero CCM WS', franchiseId: f1.id, gmUserId: gmA.id, operationalCcmId: 'ws-ws-zero' },
    });
    const wsMulti = await prisma.workshop.create({
      data: { id: 'ws-multi', name: 'Multi CCM WS', franchiseId: f1.id, gmUserId: gmA.id, operationalCcmId: 'ws-ws-multi' },
    });
    const wsB = await prisma.workshop.create({
      data: { id: 'ws-b', name: 'GM B WS', franchiseId: f1.id, gmUserId: gmB.id, operationalCcmId: 'ws-ws-b' },
    });
    const wsUnassigned = await prisma.workshop.create({
      data: { id: 'ws-unassigned', name: 'Unassigned WS', franchiseId: f1.id, gmUserId: null, operationalCcmId: 'ws-ws-unassigned' },
    });

    const ccm1 = await prisma.user.create({
      data: { id: 'ccm-1', username: 'ccm1', name: 'CCM 1', password: 'x', role: 'CCM', ccmId: 'ccm-m1', gmId: gmA.id, workshopId: wsMulti.id, franchiseId: f1.id, status: 'active' },
    });
    const ccm2 = await prisma.user.create({
      data: { id: 'ccm-2', username: 'ccm2', name: 'CCM 2', password: 'x', role: 'CCM', ccmId: 'ccm-m2', gmId: gmA.id, workshopId: wsMulti.id, franchiseId: f1.id, status: 'active' },
    });
    await prisma.user.create({
      data: { id: 'ccm-inact', username: 'ccminact', name: 'CCM Inactive', password: 'x', role: 'CCM', ccmId: 'ccm-m-inact', gmId: gmA.id, workshopId: wsMulti.id, franchiseId: f1.id, status: 'inactive' },
    });
    await prisma.user.create({
      data: { id: 'ccm-b', username: 'ccmb', name: 'CCM B', password: 'x', role: 'CCM', ccmId: 'ccm-b1', gmId: gmB.id, workshopId: wsB.id, franchiseId: f1.id, status: 'active' },
    });

    // Independent CRE in 0-CCM workshop, CCM-assigned CRE in wsMulti, and Franchise-pool CRE
    const creIndep = await prisma.user.create({
      data: { id: 'cre-indep', username: 'creindep', name: 'CRE Indep', password: 'x', role: 'CRE', ccmId: null, workshopId: wsZero.id, status: 'active' },
    });
    const creAssigned = await prisma.user.create({
      data: { id: 'cre-m1', username: 'crem1', name: 'CRE M1', password: 'x', role: 'CRE', ccmId: 'ccm-m1', workshopId: wsMulti.id, status: 'active' },
    });
    const crePool = await prisma.user.create({
      data: { id: 'cre-pool', username: 'crepool', name: 'CRE Pool', password: 'x', role: 'CRE', ccmId: null, workshopId: null, franchiseId: f1.id, status: 'active' },
    });

    // Ambiguous historical partition without workshopId
    await prisma.deletedUserIdentity.create({
      data: { id: 'ccm-hist', name: 'Legacy CCM', role: 'CCM', ccmId: 'ccm-legacy-orphan', franchiseId: f1.id, workshopId: null },
    });

    // Shared VIN across GM A and GM B
    const pv = await prisma.physicalVehicle.create({
      data: { id: 'pv-shared', vin: 'MA3PHASE0SHARED01' },
    });
    const custA = await prisma.customer.create({
      data: { id: 'cust-a', customerCode: 'CUST-A', fullName: 'Cust A', ccmId: 'ccm-m1' },
    });
    const custB = await prisma.customer.create({
      data: { id: 'cust-b', customerCode: 'CUST-B', fullName: 'Cust B', ccmId: 'ccm-b1' },
    });
    await prisma.vehicle.create({
      data: { id: 'veh-a', physicalVehicleId: pv.id, vin: pv.vin, model: 'Swift', customerId: custA.id, ccmId: 'ccm-m1', status: 'ACTIVE' },
    });
    await prisma.vehicle.create({
      data: { id: 'veh-b', physicalVehicleId: pv.id, vin: pv.vin, model: 'Swift', customerId: custB.id, ccmId: 'ccm-b1', status: 'ACTIVE' },
    });

    // 1. Verify 0-CCM, multi-CCM, and same-Franchise isolation
    const zeroRes = await resolveWorkshopScope(wsZero.id, gmA, prisma);
    assert.equal(zeroRes.allowed, true);
    assert.deepEqual(zeroRes.partitionIds, ['ws-ws-zero']);
    assert.deepEqual(zeroRes.creIds, [creIndep.id]);

    const multiRes = await resolveWorkshopScope(wsMulti.id, gmA, prisma);
    assert.equal(multiRes.allowed, true);
    assert.deepEqual(multiRes.partitionIds.sort(), ['ccm-m-inact', 'ccm-m1', 'ccm-m2', 'ws-ws-multi']);
    assert.deepEqual(multiRes.creIds, [creAssigned.id]);

    assert.equal((await resolveWorkshopScope(wsB.id, gmA, prisma)).status, 403);
    assert.equal((await resolveWorkshopScope(wsUnassigned.id, gmA, prisma)).status, 403);
    assert.equal((await resolveFranchiseScope(f1.id, gmA, prisma)).status, 403);

    // 2. Verify independent CRE & Franchise-pool CRE access
    assert.equal((await assertGmCreAccess(gmA, creIndep.id, null, prisma)).allowed, true);
    assert.equal((await assertGmCreAccess(gmA, crePool.id, null, prisma)).allowed, false);
    assert.equal((await assertGmCreAccess(gmB, creIndep.id, null, prisma)).allowed, false);

    // 3. Verify CCM sibling access & cross-workshop denial
    const ccm1Scope = await resolveCcmScopeIds(ccm1, prisma);
    assert.deepEqual(ccm1Scope.sort(), ['ccm-m-inact', 'ccm-m1', 'ccm-m2', 'ws-ws-multi']);
    assert.equal((await assertGmCcmAccess(ccm1, 'ccm-m2', prisma)).allowed, true);
    assert.equal((await assertGmCcmAccess(ccm1, 'ws-ws-multi', prisma)).allowed, true);
    assert.equal((await assertGmCcmAccess(ccm1, 'ccm-b1', prisma)).allowed, false);

    // 4. Verify listTeams metadata per role
    const gmTeamsRes = mockRes();
    await listTeams({ user: gmA }, gmTeamsRes);
    assert.equal(gmTeamsRes.statusCode, 200);
    assert.deepEqual(gmTeamsRes.body.franchises, []);
    assert.deepEqual(gmTeamsRes.body.workshops.map((w) => w.id).sort(), [wsMulti.id, wsZero.id]);
    assert.deepEqual(gmTeamsRes.body.cres.map((c) => c.id).sort(), [creIndep.id, creAssigned.id]);
    assert.ok(!gmTeamsRes.body.cres.some((c) => c.id === crePool.id));

    const adminTeamsRes = mockRes();
    await listTeams({ user: admin }, adminTeamsRes);
    assert.equal(adminTeamsRes.statusCode, 200);
    assert.equal(adminTeamsRes.body.franchises.length, 1);
    assert.equal(adminTeamsRes.body.workshops.length, 4);

    // 5. Verify Admin Franchise scope surfaces ambiguous historical partition without assigning to a Workshop
    const fScope = await resolveFranchiseScope(f1.id, admin, prisma);
    assert.equal(fScope.allowed, true);
    assert.ok(!fScope.creIds.includes(crePool.id));
    assert.deepEqual(fScope.unassignedHistoricalCcmIds, ['ccm-legacy-orphan']);

    // 6. Verify CCM deletion preserves partition in DeletedUserIdentity and keeps shared VIN isolated
    const delCcmRes = mockRes();
    await deleteManagedUser({ params: { id: ccm2.id }, user: admin }, delCcmRes);
    assert.equal(delCcmRes.statusCode, 200);
    const postDelMulti = await resolveWorkshopScope(wsMulti.id, gmA, prisma);
    assert.ok(postDelMulti.deletedCcmIds.includes('ccm-m2'));
    assert.ok(postDelMulti.partitionIds.includes('ccm-m2'));

    // 7. Verify Workshop reassignment moves wsZero from GM A to GM B
    const reassignRes = await executeOrgReassignment({
      kind: 'WORKSHOP_TO_GM',
      workshopId: wsZero.id,
      targetGmId: gmB.id,
      reason: 'Transfer zero-CCM workshop',
    }, admin.id);
    assert.equal(reassignRes.reassigned, true);
    assert.equal((await resolveWorkshopScope(wsZero.id, gmA, prisma)).status, 403);
    assert.equal((await resolveWorkshopScope(wsZero.id, gmB, prisma)).allowed, true);
    assert.ok(!(await resolveGmCcmIds(gmA, prisma)).includes('ws-ws-zero'));
    assert.ok((await resolveGmCcmIds(gmB, prisma)).includes('ws-ws-zero'));

    // 8. Verify GM deletion leaves wsB unassigned (Admin-only, hidden from GM A)
    const delGmRes = mockRes();
    await deleteManagedUser({ params: { id: gmB.id }, user: admin }, delGmRes);
    assert.equal(delGmRes.statusCode, 200);
    assert.equal((await resolveWorkshopScope(wsB.id, gmA, prisma)).status, 403);
    assert.equal((await resolveWorkshopScope(wsB.id, admin, prisma)).allowed, true);

    await prisma.$disconnect();
  } finally {
    spawnSync(path.join(pgBin, `pg_ctl${ext}`), ['-D', dataDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
