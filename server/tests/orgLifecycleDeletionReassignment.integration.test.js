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

test('Organizational lifecycle, GM/CCM/Workshop/Franchise deletion, reassignment, shared VIN, and historical attribution in PostgreSQL 18', async (t) => {
  const pgBin = findPgBin();
  if (!pgBin) {
    t.skip('Local PostgreSQL binaries not installed');
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'avenor-org-lifecycle-'));
  const dataDir = path.join(tmpRoot, 'pgdata');
  const logFile = path.join(tmpRoot, 'postgres.log');
  const port = await getFreePort();
  const dbName = 'avenor_org_lifecycle_test';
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
    // Apply custom trigger & constraints from the new migration
    const migrationSql = readFileSync(
      path.join(serverDirectory, 'prisma', 'migrations', '20261217120000_org_lifecycle_deletion_reassignment', 'migration.sql'),
      'utf8',
    );
    await prisma.$executeRawUnsafe(migrationSql);
    const remediationSql = readFileSync(
      path.join(serverDirectory, 'prisma', 'migrations', '20261217130000_org_lifecycle_audit_remediation', 'migration.sql'),
      'utf8',
    );
    await prisma.$executeRawUnsafe(remediationSql);

    const { deleteManagedUser } = await import('../src/controllers/userController.js');
    const {
      executeFranchiseDeletion,
      executeOrgReassignment,
      executeWorkshopDeletion,
      getOrgKpiHierarchy,
      previewOrgReassignment,
      previewWorkshopDeletion,
    } = await import('../src/services/orgLifecycleService.js');
    const { resolveGmCcmIds } = await import('../src/utils/gmScope.js');
    const { creVehicleWhere, creCustomerWhere } = await import('../src/utils/creAccess.js');
    const { operationalReadScope } = await import('../src/controllers/recordsController.js');
    const { callLogVisibility, followUpVisibility } = await import('../src/controllers/callWorkflowController.js');
    const { queryWorkshopReportsData } = await import('../src/controllers/workshopPerformanceController.js');

    // Seed Admin, 2 Franchises, GMs, Workshops, CCMs, CREs, and shared PhysicalVehicle
    const admin = await prisma.user.create({
      data: { id: 'admin-1', username: 'admin1', name: 'Admin', password: 'x', role: 'ADMIN', status: 'active' },
    });
    const f1 = await prisma.franchise.create({ data: { id: 'f-1', name: 'Franchise Alpha' } });
    const f2 = await prisma.franchise.create({ data: { id: 'f-2', name: 'Franchise Beta' } });

    const gm1 = await prisma.user.create({
      data: { id: 'gm-1', username: 'gm1', name: 'GM One', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' },
    });
    const gm2 = await prisma.user.create({
      data: { id: 'gm-2', username: 'gm2', name: 'GM Two', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' },
    });
    const gmF2 = await prisma.user.create({
      data: { id: 'gm-f2', username: 'gmf2', name: 'GM Beta', password: 'x', role: 'GM', franchiseId: f2.id, status: 'active' },
    });

    const w1 = await prisma.workshop.create({
      data: { id: 'w-1', name: 'Workshop 1', franchiseId: f1.id, gmUserId: gm1.id },
    });
    const w2 = await prisma.workshop.create({
      data: { id: 'w-2', name: 'Workshop 2', franchiseId: f1.id, gmUserId: gm2.id },
    });
    const wBeta = await prisma.workshop.create({
      data: { id: 'w-beta', name: 'Workshop Beta', franchiseId: f2.id, gmUserId: gmF2.id },
    });

    const ccm1 = await prisma.user.create({
      data: { id: 'ccm-user-1', username: 'ccm1', name: 'CCM One', password: 'x', role: 'CCM', ccmId: 'ccm-1', gmId: gm1.id, workshopId: w1.id, status: 'active' },
    });
    const ccmBeta = await prisma.user.create({
      data: { id: 'ccm-user-beta', username: 'ccmbeta', name: 'CCM Beta', password: 'x', role: 'CCM', ccmId: 'ccm-beta', gmId: gmF2.id, workshopId: wBeta.id, status: 'active' },
    });

    const cre1 = await prisma.user.create({
      data: { id: 'cre-1', username: 'cre1', name: 'CRE One', password: 'x', role: 'CRE', ccmId: 'ccm-1', workshopId: w1.id, status: 'active' },
    });
    const cre2 = await prisma.user.create({
      data: { id: 'cre-2', username: 'cre2', name: 'CRE Two', password: 'x', role: 'CRE', ccmId: 'ccm-1', workshopId: w1.id, status: 'active' },
    });

    const pvShared = await prisma.physicalVehicle.create({
      data: { id: 'pv-shared', vin: 'SHAREDVIN00000001' },
    });
    const custW1 = await prisma.customer.create({
      data: { id: 'cust-w1', customerCode: 'CUS-W1', fullName: 'Customer W1', mobileNumber: '9876543210', ccmId: 'ccm-1' },
    });
    const custBeta = await prisma.customer.create({
      data: { id: 'cust-beta', customerCode: 'CUS-BETA', fullName: 'Customer Beta', mobileNumber: '9876543211', ccmId: 'ccm-beta' },
    });

    const vehW1 = await prisma.vehicle.create({
      data: { id: 'veh-w1', vin: pvShared.vin, physicalVehicleId: pvShared.id, customerId: custW1.id, ccmId: 'ccm-1', status: 'ACTIVE' },
    });
    const vehBeta = await prisma.vehicle.create({
      data: { id: 'veh-beta', vin: pvShared.vin, physicalVehicleId: pvShared.id, customerId: custBeta.id, ccmId: 'ccm-beta', status: 'ACTIVE' },
    });

    await prisma.allocation.create({
      data: { id: 'alloc-1', vehicleId: vehW1.id, creId: cre1.id, ccmId: 'ccm-1', serviceType: 'Periodic', status: 'assigned' },
    });
    await prisma.masterCallList.create({
      data: { id: 'mcl-1', customerName: custW1.fullName, mobileNumber: '9876543210', vin: pvShared.vin, vehicleId: vehW1.id, ccmId: 'ccm-1', ownerUserId: cre1.id },
    });

    const pv2 = await prisma.physicalVehicle.create({
      data: { id: 'pv-w1-2', vin: 'W1ONLYVIN00000002' },
    });
    const custW1b = await prisma.customer.create({
      data: { id: 'cust-w1-2', customerCode: 'CUS-W1-2', fullName: 'Customer W1 Two', mobileNumber: '9876543299', ccmId: 'ccm-1' },
    });
    const vehW1b = await prisma.vehicle.create({
      data: { id: 'veh-w1-2', vin: pv2.vin, physicalVehicleId: pv2.id, customerId: custW1b.id, ccmId: 'ccm-1', status: 'ACTIVE' },
    });
    await prisma.allocation.create({
      data: { id: 'alloc-2', vehicleId: vehW1b.id, creId: cre2.id, ccmId: 'ccm-1', serviceType: 'Periodic', status: 'assigned' },
    });
    await prisma.masterCallList.create({
      data: { id: 'mcl-2', customerName: custW1b.fullName, mobileNumber: '9876543299', vin: pv2.vin, vehicleId: vehW1b.id, ccmId: 'ccm-1', ownerUserId: cre2.id },
    });

    const now = new Date('2026-12-10T10:00:00.000Z');
    await prisma.callLog.create({
      data: {
        id: 'call-1',
        customerId: custW1.id,
        vehicleId: vehW1.id,
        ccmId: 'ccm-1',
        createdById: cre1.id,
        assignedToId: cre1.id,
        createdByIdSnapshot: cre1.id,
        createdByNameSnapshot: cre1.name,
        outcome: 'CONTACTED',
        createdAt: now,
      },
    });
    await prisma.followUp.create({
      data: {
        id: 'fu-1',
        customerId: custW1.id,
        vehicleId: vehW1.id,
        ccmId: 'ccm-1',
        creId: cre1.id,
        category: 'SERVICE_DUE',
        followUpAt: now,
      },
    });

    // 1. Verify KPI hierarchy summary
    const kpiBefore = await getOrgKpiHierarchy(prisma);
    const f1Card = kpiBefore.franchises.find((f) => f.id === f1.id);
    assert.equal(f1Card.counts.gms, 2);
    assert.equal(f1Card.counts.workshops, 2);
    assert.equal(f1Card.counts.ccms, 1);
    assert.equal(f1Card.counts.cres, 2);
    assert.equal(f1Card.counts.fleet, 2);

    // 2. Delete GM 1 -> Workshop 1 survives in Franchise 1 with GM = null
    const resDelGm = mockRes();
    await deleteManagedUser({ user: admin, params: { id: gm1.id } }, resDelGm);
    assert.equal(resDelGm.statusCode, 200);
    const w1AfterGmDelete = await prisma.workshop.findUnique({ where: { id: w1.id } });
    assert.equal(w1AfterGmDelete.gmUserId, null);
    assert.equal(w1AfterGmDelete.franchiseId, f1.id);

    // 3. Cross-Franchise Workshop reassignment rejected; Same-Franchise Workshop -> GM 2 succeeds
    const crossReassign = await previewOrgReassignment({ kind: 'WORKSHOP_TO_GM', workshopId: w1.id, targetGmId: gmF2.id }, prisma);
    assert.equal(crossReassign.status, 403);
    const sameFranchiseReassign = await executeOrgReassignment({ kind: 'WORKSHOP_TO_GM', workshopId: w1.id, targetGmId: gm2.id }, admin.id);
    assert.equal(sameFranchiseReassign.reassigned, true);

    // GM 2 now has allowedCcmIds including ccm-1; GM Beta does NOT
    assert.ok((await resolveGmCcmIds({ id: gm2.id, role: 'GM' }, prisma)).includes('ccm-1'));
    assert.equal((await resolveGmCcmIds({ id: gmF2.id, role: 'GM' }, prisma)).includes('ccm-1'), false);

    // 4. Delete CCM 1 -> CRE 1 & CRE 2 survive independently under Workshop 1, retaining customer allocations
    const resDelCcm = mockRes();
    await deleteManagedUser({ user: admin, params: { id: ccm1.id } }, resDelCcm);
    assert.equal(resDelCcm.statusCode, 200);
    const cre1AfterCcmDelete = await prisma.user.findUnique({ where: { id: cre1.id } });
    assert.equal(cre1AfterCcmDelete.ccmId, null);
    assert.equal(cre1AfterCcmDelete.workshopId, w1.id);
    assert.equal(await prisma.allocation.count({ where: { creId: cre1.id, status: 'assigned' } }), 1);

    // GM 2 STILL sees ccm-1 after CCM 1 deletion!
    assert.ok((await resolveGmCcmIds({ id: gm2.id, role: 'GM' }, prisma)).includes('ccm-1'));

    // CRE 1 STILL accesses its assigned vehicle/customer/callLog/followUp without an active CCM!
    const cre1Vehicles = await prisma.vehicle.findMany({ where: creVehicleWhere(cre1AfterCcmDelete) });
    assert.equal(cre1Vehicles.length, 1);
    const cre1Customers = await prisma.customer.findMany({ where: creCustomerWhere(cre1AfterCcmDelete) });
    assert.equal(cre1Customers.length, 1);
    const cre1Scope = operationalReadScope(cre1AfterCcmDelete);
    assert.equal((await prisma.vehicle.findMany({ where: cre1Scope.vehicle })).length, 1);
    assert.equal((await prisma.callLog.findMany({ where: callLogVisibility(cre1AfterCcmDelete) })).length, 1);
    assert.equal((await prisma.followUp.findMany({ where: followUpVisibility(cre1AfterCcmDelete) })).length, 1);

    // 5. Create CCM 2 in Workshop 1 and assign CRE 1 & CRE 2 -> allocations preserved & historical report keeps event-time ccm-1 attribution
    const ccm2 = await prisma.user.create({
      data: { id: 'ccm-user-2', username: 'ccm2', name: 'CCM Two', password: 'x', role: 'CCM', ccmId: 'ccm-2', gmId: gm2.id, workshopId: w1.id, status: 'active' },
    });
    const assignCre1 = await executeOrgReassignment({ kind: 'CRE_TO_CCM', creId: cre1.id, targetCcmId: ccm2.ccmId }, admin.id);
    assert.equal(assignCre1.reassigned, true);
    const assignCre2 = await executeOrgReassignment({ kind: 'CRE_TO_CCM', creId: cre2.id, targetCcmId: ccm2.ccmId }, admin.id);
    assert.equal(assignCre2.reassigned, true);
    // Idempotent repeat execution
    const assignCre1Repeat = await executeOrgReassignment({ kind: 'CRE_TO_CCM', creId: cre1.id, targetCcmId: ccm2.ccmId }, admin.id);
    assert.equal(assignCre1Repeat.idempotent, true);
    assert.equal(await prisma.allocation.count({ where: { creId: cre1.id, status: 'assigned' } }), 1);
    assert.equal(await prisma.allocation.count({ where: { creId: cre2.id, status: 'assigned' } }), 1);

    // CRE 1 under CCM 2 still accesses its preserved ccm-1 vehicle and can log new activity under ccm-2
    const cre1Reassigned = await prisma.user.findUnique({ where: { id: cre1.id } });
    assert.equal((await prisma.vehicle.findMany({ where: operationalReadScope(cre1Reassigned).vehicle })).length, 1);
    await prisma.callLog.create({
      data: {
        id: 'call-2',
        customerId: custW1.id,
        vehicleId: vehW1.id,
        ccmId: 'ccm-2',
        createdById: cre1.id,
        assignedToId: cre1.id,
        createdByIdSnapshot: cre1.id,
        createdByNameSnapshot: cre1.name,
        outcome: 'APPOINTMENT_SET',
        createdAt: now,
      },
    });

    const reportCcm1 = await queryWorkshopReportsData({ year: 2026, month: 12, tzOffset: 0, ccmId: 'ccm-1', now }, prisma);
    assert.equal(reportCcm1.totals.calls, 1);
    assert.equal(reportCcm1.breakdown.find((b) => b.id === cre1.id)?.name, cre1.name);
    const reportCcm2 = await queryWorkshopReportsData({ year: 2026, month: 12, tzOffset: 0, ccmId: 'ccm-2', now }, prisma);
    assert.equal(reportCcm2.totals.calls, 1);

    // 6. Preview & Delete Workshop 1 -> CRE 1 & CRE 2 move to Franchise 1 pool, CallLog/FollowUp snapshots preserved, shared PhysicalVehicle survives
    const w1Preview = await previewWorkshopDeletion(w1.id, prisma);
    assert.equal(w1Preview.retained.sharedPhysicalVehicles, 1);
    assert.equal(w1Preview.retained.survivingCres, 2);

    const wDelResult = await executeWorkshopDeletion(w1.id, admin.id, 'Consolidation');
    assert.equal(wDelResult.deleted, true);
    assert.equal(wDelResult.movedCresToFranchisePool, 2);
    // Duplicate deletion safely returns missing: true
    assert.equal((await executeWorkshopDeletion(w1.id, admin.id, 'Repeat')).missing, true);

    const cre1Pool = await prisma.user.findUnique({ where: { id: cre1.id } });
    assert.equal(cre1Pool.workshopId, null);
    assert.equal(cre1Pool.ccmId, null);
    assert.equal(cre1Pool.franchiseId, f1.id);
    const retainedCall1 = await prisma.callLog.findUnique({ where: { id: 'call-1' } });
    assert.equal(retainedCall1.customerNameSnapshot, custW1.fullName);
    assert.equal(retainedCall1.customerMobileSnapshot, custW1.mobileNumber);
    assert.equal(retainedCall1.vehicleVinSnapshot, pvShared.vin);
    const retainedFu1 = await prisma.followUp.findUnique({ where: { id: 'fu-1' } });
    assert.equal(retainedFu1.customerNameSnapshot, custW1.fullName);
    assert.equal(retainedFu1.vehicleVinSnapshot, pvShared.vin);
    assert.ok(await prisma.physicalVehicle.findUnique({ where: { id: pvShared.id } }));
    assert.ok(await prisma.vehicle.findUnique({ where: { id: vehBeta.id } }));

    // Reassign CRE 1 from Franchise 1 pool to Workshop 2 (same Franchise)
    const poolToW2 = await executeOrgReassignment({ kind: 'CRE_TO_WORKSHOP', creId: cre1.id, targetWorkshopId: w2.id }, admin.id);
    assert.equal(poolToW2.reassigned, true);

    // 7. Delete Franchise 1 -> Franchise 1 entities & exclusive data deleted; Franchise Beta & shared PhysicalVehicle remain intact!
    const fDelResult = await executeFranchiseDeletion(f1.id, admin.id, 'Closure');
    assert.equal(fDelResult.deleted, true);
    assert.equal(await prisma.franchise.findUnique({ where: { id: f1.id } }), null);
    assert.ok(await prisma.franchise.findUnique({ where: { id: f2.id } }));
    assert.ok(await prisma.physicalVehicle.findUnique({ where: { id: pvShared.id } }));
    assert.ok(await prisma.vehicle.findUnique({ where: { id: vehBeta.id } }));
    assert.ok(await prisma.customer.findUnique({ where: { id: custBeta.id } }));
  } finally {
    try {
      const { prisma } = await import('../src/config/prisma.js');
      await prisma.$disconnect();
    } catch {
      // ignore
    }
    spawnSync(path.join(pgBin, `pg_ctl${ext}`), ['-D', dataDir, '-m', 'immediate', 'stop'], { encoding: 'utf8' });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
