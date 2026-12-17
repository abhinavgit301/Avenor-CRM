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

test('CCM access to Workshop-level partitions, 1<->N<->0 transitions, concurrency, rollback, recovery, and permanent deletion in PG18', async (t) => {
  const pgBin = findPgBin();
  if (!pgBin) {
    t.skip('Local PostgreSQL binaries not installed');
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'avenor-ws-transitions-'));
  const dataDir = path.join(tmpRoot, 'pgdata');
  const logFile = path.join(tmpRoot, 'postgres.log');
  const port = await getFreePort();
  const dbName = 'avenor_ws_transitions_test';
  const ext = process.platform === 'win32' ? '.exe' : '';

  try {
    const initResult = spawnSync(path.join(pgBin, `initdb${ext}`), ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8'], { encoding: 'utf8' });
    assert.equal(initResult.status, 0, `initdb failed: ${initResult.stderr || ''}`);
    const pgOptions = process.platform === 'win32'
      ? `-p ${port} -h 127.0.0.1`
      : `-p ${port} -h 127.0.0.1 -k ${dataDir}`;
    const startResult = spawnSync(path.join(pgBin, `pg_ctl${ext}`), ['-D', dataDir, '-l', logFile, '-o', pgOptions, 'start'], { stdio: 'ignore' });
    const pgLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    assert.equal(startResult.status, 0, `pg_ctl start failed:\n${pgLog}`);
    const createResult = spawnSync(path.join(pgBin, `createdb${ext}`), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', dbName], { encoding: 'utf8' });
    assert.equal(createResult.status, 0, `createdb failed: ${createResult.stderr || ''}`);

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
    for (const mig of [
      '20261217000000_organizational_hierarchy/migration.sql',
      '20261217120000_org_lifecycle_deletion_reassignment/migration.sql',
      '20261217130000_org_lifecycle_audit_remediation/migration.sql',
      '20261217140000_workshop_import_system/migration.sql',
    ]) {
      await prisma.$executeRawUnsafe(readFileSync(path.join(serverDirectory, 'prisma', 'migrations', mig), 'utf8'));
    }

    const { resolveCcmScopeIds, resolveGmCcmIds } = await import('../src/utils/gmScope.js');
    const { importRepairOrders } = await import('../src/controllers/importController.js');
    const { operationalReadScope, resolveMasterCallListVisibility } = await import('../src/controllers/recordsController.js');
    const { callLogVisibility, followUpVisibility } = await import('../src/controllers/callWorkflowController.js');
    const { appointmentVisibilityWhere } = await import('../src/utils/appointmentAccess.js');
    const { workflowVisibilityWhere } = await import('../src/controllers/serviceListsController.js');
    const { canAccessRecord } = await import('../src/utils/roleAccess.js');
    const { deleteManagedUser } = await import('../src/controllers/userController.js');
    const { executeOrgReassignment } = await import('../src/services/orgLifecycleService.js');
    const { rollbackImportBatch } = await import('../src/services/importRollbackService.js');
    const { permanentlyDeleteImportBatch, previewPermanentImportDeletion } = await import('../src/services/permanentImportDeletionService.js');

    const admin = await prisma.user.create({ data: { id: 'admin-1', username: 'admin1', name: 'Admin', password: 'x', role: 'ADMIN', status: 'active' } });
    const f1 = await prisma.franchise.create({ data: { id: 'f-1', name: 'Franchise Alpha' } });
    const gm1 = await prisma.user.create({ data: { id: 'gm-1', username: 'gm1', name: 'GM 1', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' } });
    const gm2 = await prisma.user.create({ data: { id: 'gm-2', username: 'gm2', name: 'GM 2', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' } });

    const wsA = await prisma.workshop.create({ data: { id: 'ws-a', name: 'Workshop A', franchiseId: f1.id, gmUserId: gm1.id } });
    const wsZero = await prisma.workshop.create({ data: { id: 'ws-zero', name: 'Workshop Zero', franchiseId: f1.id, gmUserId: gm2.id } });

    // Scenario A: 1 CCM -> Multiple CCMs
    const ccmA1 = await prisma.user.create({
      data: { id: 'ccm-a1', username: 'ccma1', name: 'CCM A1', password: 'x', role: 'CCM', ccmId: 'ccm-a1', gmId: gm1.id, workshopId: wsA.id, status: 'active' },
    });
    const res1 = mockRes();
    await importRepairOrders({
      user: admin,
      body: { workshopId: wsA.id, fileName: 'a1.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-A1,MA3EJKD1S00100001,KA01AA0001,Cust A1,9800000001' },
      get: () => '',
    }, res1);
    assert.equal(res1.statusCode, 201);

    // Add second CCM to Workshop A, then import RO-A2 (now uses operationalCcmId = ws-ws-a)
    const ccmA2 = await prisma.user.create({
      data: { id: 'ccm-a2', username: 'ccma2', name: 'CCM A2', password: 'x', role: 'CCM', ccmId: 'ccm-a2', gmId: gm1.id, workshopId: wsA.id, status: 'active' },
    });
    const res2 = mockRes();
    await importRepairOrders({
      user: admin,
      body: { workshopId: wsA.id, fileName: 'a2.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-A2,MA3EJKD1S00100002,KA01AA0002,Cust A2,9800000002' },
      get: () => '',
    }, res2);
    assert.equal(res2.statusCode, 201);

    // Both CCMs in Workshop A see BOTH RO-A1 (ccm-a1) and RO-A2 (ws-ws-a) across all visibility helpers!
    const ccmA1Scoped = { ...ccmA1, role: 'CCM', allowedCcmIds: await resolveCcmScopeIds({ ...ccmA1, role: 'CCM' }, prisma) };
    const ccmA2Scoped = { ...ccmA2, role: 'CCM', allowedCcmIds: await resolveCcmScopeIds({ ...ccmA2, role: 'CCM' }, prisma) };
    assert.equal((await prisma.vehicle.findMany({ where: operationalReadScope(ccmA1Scoped).vehicle })).length, 2);
    assert.equal((await prisma.vehicle.findMany({ where: operationalReadScope(ccmA2Scoped).vehicle })).length, 2);
    assert.equal((await prisma.customer.findMany({ where: operationalReadScope(ccmA2Scoped).customer })).length, 2);
    assert.equal((await prisma.masterCallList.findMany({ where: (await resolveMasterCallListVisibility(ccmA2Scoped, '', prisma)).where })).length, 2);
    assert.equal(canAccessRecord(ccmA2Scoped, { ccmId: `ws-${wsA.id}` }), true);
    assert.equal(canAccessRecord(ccmA2Scoped, { ccmId: 'ws-ws-zero' }), false); // Isolated from other Workshop!
    assert.ok(callLogVisibility(ccmA2Scoped).ccmId);
    assert.ok(followUpVisibility(ccmA2Scoped).ccmId);
    assert.ok(appointmentVisibilityWhere(ccmA2Scoped).ccmId);
    assert.ok(workflowVisibilityWhere(ccmA2Scoped).ccmId);

    // Scenario B: Multiple CCMs -> 1 CCM (delete ccmA2, leaving ccmA1)
    await deleteManagedUser({ user: admin, params: { id: ccmA2.id } }, mockRes());
    const res3 = mockRes();
    await importRepairOrders({
      user: admin,
      body: { workshopId: wsA.id, fileName: 'a3.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-A3,MA3EJKD1S00100003,KA01AA0003,Cust A3,9800000003' },
      get: () => '',
    }, res3);
    assert.equal(res3.statusCode, 201);
    assert.equal(res3.body.batch.ccmId, `ws-${wsA.id}`); // Same Workshop partition, no second model!
    const ccmA1AfterB = { ...ccmA1, role: 'CCM', allowedCcmIds: await resolveCcmScopeIds({ ...ccmA1, role: 'CCM' }, prisma) };
    assert.equal((await prisma.vehicle.findMany({ where: operationalReadScope(ccmA1AfterB).vehicle })).length, 3);

    // Scenario C: Multiple/1 CCM -> 0 CCMs (delete ccmA1)
    await deleteManagedUser({ user: admin, params: { id: ccmA1.id } }, mockRes());
    const gm1CcmIds = await resolveGmCcmIds({ id: gm1.id, role: 'GM' }, prisma);
    assert.ok(gm1CcmIds.includes(`ws-${wsA.id}`));
    assert.ok(gm1CcmIds.includes('ccm-a1'));

    // Scenario D: 0 CCMs -> 1 CCM (import into wsZero with 0 CCMs, then assign ccmZero1)
    const resZero = mockRes();
    await importRepairOrders({
      user: admin,
      body: { workshopId: wsZero.id, fileName: 'z1.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-Z1,MA3EJKD1S00200001,KA02BB0001,Cust Z1,9800000011' },
      get: () => '',
    }, resZero);
    assert.equal(resZero.statusCode, 201);
    const ccmZero1 = await prisma.user.create({
      data: { id: 'ccm-z1', username: 'ccmz1', name: 'CCM Z1', password: 'x', role: 'CCM', ccmId: 'ccm-z1', gmId: gm2.id, workshopId: wsZero.id, status: 'active' },
    });
    const ccmZScoped = { ...ccmZero1, role: 'CCM', allowedCcmIds: await resolveCcmScopeIds({ ...ccmZero1, role: 'CCM' }, prisma) };
    assert.equal((await prisma.vehicle.findMany({ where: operationalReadScope(ccmZScoped).vehicle })).length, 1);

    // Concurrent imports into wsZero
    const [c1, c2] = await Promise.all([
      (async () => {
        const r = mockRes();
        await importRepairOrders({
          user: admin,
          body: { workshopId: wsZero.id, fileName: 'conc1.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-Z2,MA3EJKD1S00200002,KA02BB0002,Cust Z2,9800000012' },
          get: () => '',
        }, r);
        return r;
      })(),
      (async () => {
        const r = mockRes();
        await importRepairOrders({
          user: admin,
          body: { workshopId: wsZero.id, fileName: 'conc2.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-Z3,MA3EJKD1S00200003,KA02BB0003,Cust Z3,9800000013' },
          get: () => '',
        }, r);
        return r;
      })(),
    ]);
    assert.equal(c1.statusCode, 201);
    assert.equal(c2.statusCode, 201);

    // Rollback after GM deletion & Workshop reassignment
    await deleteManagedUser({ user: admin, params: { id: gm1.id } }, mockRes());
    await executeOrgReassignment({ kind: 'WORKSHOP_TO_GM', workshopId: wsA.id, targetGmId: gm2.id }, admin.id);
    const rbResult = await rollbackImportBatch(res3.body.batch.id, admin.id);
    assert.equal(rbResult.batch.status, 'rolled_back');

    // Permanent deletion of a Workshop-level batch
    const pdPreview = await previewPermanentImportDeletion(c2.body.batch.id);
    assert.equal(pdPreview.deletionBlocked, false);
    const pdResult = await permanentlyDeleteImportBatch(
      c2.body.batch.id,
      admin.id,
      pdPreview.confirmationToken,
    );
    const pdBatch = await prisma.importBatch.findUnique({ where: { id: c2.body.batch.id } });
    assert.equal(pdBatch.status, 'permanently_deleted');
  } finally {
    try {
      const { prisma } = await import('../src/config/prisma.js');
      await prisma.$disconnect();
    } catch {}
    spawnSync(path.join(pgBin, `pg_ctl${ext}`), ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
