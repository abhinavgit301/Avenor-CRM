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

test('Workshop-level import system: Franchise -> Workshop permissions, 0/N CCM buckets, GM isolation, dry-run preview, and historical attribution in PG18', async (t) => {
  const pgBin = findPgBin();
  if (!pgBin) {
    t.skip('Local PostgreSQL binaries not installed');
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'avenor-import-system-'));
  const dataDir = path.join(tmpRoot, 'pgdata');
  const logFile = path.join(tmpRoot, 'postgres.log');
  const port = await getFreePort();
  const dbName = 'avenor_import_system_test';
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
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "vehicle_deactivation_tickets"
        DROP COLUMN IF EXISTS "ticketCode",
        ADD COLUMN "ticketCode" TEXT GENERATED ALWAYS AS ('DT-' || LPAD("ticketNumber"::text, 4, '0')) STORED;
      CREATE UNIQUE INDEX IF NOT EXISTS "vehicle_deactivation_tickets_ticketCode_key"
        ON "vehicle_deactivation_tickets" ("ticketCode");
    `);

    const { listImportDestinations, resolveImportTarget } = await import('../src/utils/importScope.js');
    const { canAccessCcmMonthlyData } = await import('../src/utils/monthlyCustomerDataRules.js');
    const { getImportDestinations, getImportHistory, importRepairOrders, previewRepairOrdersImport } = await import('../src/controllers/importController.js');
    const { importWorkshopMonthlyCustomerData, previewWorkshopMonthlyCustomerImport } = await import('../src/controllers/monthlyCustomerDataController.js');
    const { resolveGmCcmIds } = await import('../src/utils/gmScope.js');
    const { deleteManagedUser } = await import('../src/controllers/userController.js');
    const { executeOrgReassignment } = await import('../src/services/orgLifecycleService.js');

    const admin = await prisma.user.create({ data: { id: 'admin-1', username: 'admin1', name: 'Admin', password: 'x', role: 'ADMIN', status: 'active' } });
    const f1 = await prisma.franchise.create({ data: { id: 'f-1', name: 'Franchise Alpha' } });
    const f2 = await prisma.franchise.create({ data: { id: 'f-2', name: 'Franchise Beta' } });

    const gm1 = await prisma.user.create({ data: { id: 'gm-1', username: 'gm1', name: 'GM Alpha 1', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' } });
    const gm2 = await prisma.user.create({ data: { id: 'gm-2', username: 'gm2', name: 'GM Alpha 2', password: 'x', role: 'GM', franchiseId: f1.id, status: 'active' } });
    const gmF2 = await prisma.user.create({ data: { id: 'gm-f2', username: 'gmf2', name: 'GM Beta', password: 'x', role: 'GM', franchiseId: f2.id, status: 'active' } });

    const wsZeroCcm = await prisma.workshop.create({ data: { id: 'ws-zero', name: 'Zero-CCM Workshop', franchiseId: f1.id, gmUserId: gm1.id } });
    const wsMultiCcm = await prisma.workshop.create({ data: { id: 'ws-multi', name: 'Multi-CCM Workshop', franchiseId: f1.id, gmUserId: gm2.id } });
    const wsGmLess = await prisma.workshop.create({ data: { id: 'ws-gmless', name: 'GM-less Workshop', franchiseId: f1.id, gmUserId: null } });
    const wsBeta = await prisma.workshop.create({ data: { id: 'ws-beta', name: 'Beta Workshop', franchiseId: f2.id, gmUserId: gmF2.id } });

    const ccmA = await prisma.user.create({ data: { id: 'ccm-a', username: 'ccma', name: 'CCM A', password: 'x', role: 'CCM', ccmId: 'ccm-a', gmId: gm2.id, workshopId: wsMultiCcm.id, status: 'active' } });
    const ccmB = await prisma.user.create({ data: { id: 'ccm-b', username: 'ccmb', name: 'CCM B', password: 'x', role: 'CCM', ccmId: 'ccm-b', gmId: gm2.id, workshopId: wsMultiCcm.id, status: 'active' } });
    const cre1 = await prisma.user.create({ data: { id: 'cre-1', username: 'cre1', name: 'CRE One', password: 'x', role: 'CRE', ccmId: 'ccm-a', workshopId: wsMultiCcm.id, status: 'active' } });

    // 1. Authorization & Destinations
    assert.equal((await listImportDestinations(cre1, prisma)).status, 403);
    assert.equal((await resolveImportTarget(cre1, { workshopId: wsMultiCcm.id }, prisma)).status, 403);

    const gm1DestRes = mockRes();
    await getImportDestinations({ user: gm1 }, gm1DestRes);
    assert.equal(gm1DestRes.statusCode, 200);
    assert.deepEqual(gm1DestRes.body.workshops.map((w) => w.id), [wsZeroCcm.id]);

    // GM 1 cannot import into GM 2's workshop (same franchise) or Franchise 2
    assert.equal((await resolveImportTarget(gm1, { workshopId: wsMultiCcm.id }, prisma)).status, 403);
    assert.equal((await resolveImportTarget(gm1, { workshopId: wsBeta.id }, prisma)).status, 403);

    // CCM cannot import into another Workshop
    assert.equal((await resolveImportTarget(ccmA, { workshopId: wsZeroCcm.id }, prisma)).status, 403);

    // 2. Workshop-level buckets (0 CCMs and Multi-CCM) — no synthetic CCM users created
    const userCountBefore = await prisma.user.count();
    const zeroTarget = await resolveImportTarget(gm1, { workshopId: wsZeroCcm.id }, prisma);
    assert.equal(zeroTarget.ccmId, `ws-${wsZeroCcm.id}`);
    const multiTarget = await resolveImportTarget(gm2, { workshopId: wsMultiCcm.id }, prisma);
    assert.equal(multiTarget.ccmId, `ws-${wsMultiCcm.id}`);
    assert.equal(await prisma.user.count(), userCountBefore);

    // GM 1 & GM 2 resolve their operationalCcmId buckets via resolveGmCcmIds
    assert.ok((await resolveGmCcmIds({ id: gm1.id, role: 'GM' }, prisma)).includes(`ws-${wsZeroCcm.id}`));
    assert.ok((await resolveGmCcmIds({ id: gm2.id, role: 'GM' }, prisma)).includes(`ws-${wsMultiCcm.id}`));

    // 3. Dry-run preview & GM-isolated RO imports with same VIN & same mobile across GM 1 and GM 2 (and Franchise 2)
    const csvGm1 = [
      'repairOrderNo,vin,registrationNumber,customerName,mobileNumber',
      'RO-1001,MA3EJKD1S00123456,KA01AA1111,Ravi Alpha,9876543210',
      'RO-1001,MA3EJKD1S00123456,KA01AA1111,Ravi Alpha,9876543210',
      'RO-BAD,,KA01AA9999,Bad Row,9876543210',
    ].join('\n');

    const prevRes = mockRes();
    await previewRepairOrdersImport({ user: gm1, body: { franchiseId: f1.id, workshopId: wsZeroCcm.id, fileName: 'gm1.csv', content: csvGm1 } }, prevRes);
    assert.equal(prevRes.statusCode, 200);
    assert.equal(prevRes.body.summary.valid, 1);
    assert.equal(prevRes.body.summary.duplicate, 1);
    assert.equal(prevRes.body.summary.rejected, 1);

    const execGm1Res = mockRes();
    await importRepairOrders({
      user: gm1,
      body: { franchiseId: f1.id, workshopId: wsZeroCcm.id, fileName: 'gm1.csv', content: csvGm1 },
      get: (h) => (h === 'Idempotency-Key' ? 'idem-gm1-1' : ''),
    }, execGm1Res);
    assert.equal(execGm1Res.statusCode, 201);
    assert.equal(execGm1Res.body.batch.createdRows, 1);
    assert.equal(execGm1Res.body.batch.skippedRows, 1);
    assert.equal(execGm1Res.body.batch.rejectedRows, 1);

    // Idempotent retry returns same batch without duplicating
    const retryGm1Res = mockRes();
    await importRepairOrders({
      user: gm1,
      body: { franchiseId: f1.id, workshopId: wsZeroCcm.id, fileName: 'gm1.csv', content: csvGm1 },
      get: (h) => (h === 'Idempotency-Key' ? 'idem-gm1-1' : ''),
    }, retryGm1Res);
    assert.equal(retryGm1Res.statusCode, 200);
    assert.equal(retryGm1Res.body.batch.id, execGm1Res.body.batch.id);

    // GM 2 imports same VIN & same mobile into Multi-CCM Workshop -> NO cross-GM conflict, separate Vehicle/Customer
    const csvGm2 = 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-2001,MA3EJKD1S00123456,KA02BB2222,Priya Alpha2,9876543210';
    const execGm2Res = mockRes();
    await importRepairOrders({
      user: gm2,
      body: { franchiseId: f1.id, workshopId: wsMultiCcm.id, fileName: 'gm2.csv', content: csvGm2 },
      get: () => '',
    }, execGm2Res);
    assert.equal(execGm2Res.statusCode, 201);
    assert.equal(execGm2Res.body.batch.createdRows, 1);
    assert.equal(execGm2Res.body.batch.flaggedRows, 0);
    assert.equal(await prisma.vehicle.count({ where: { vin: 'MA3EJKD1S00123456' } }), 2);

    // Same-GM RO ownership conflict triggers RO_IMPORT pending ticket without overwriting Customer
    const csvGm1Conflict = 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-1002,MA3EJKD1S00123456,KA01AA1111,Different Buyer,9999988888';
    const conflictPrev = mockRes();
    await previewRepairOrdersImport({ user: gm1, body: { franchiseId: f1.id, workshopId: wsZeroCcm.id, fileName: 'c.csv', content: csvGm1Conflict } }, conflictPrev);
    assert.equal(conflictPrev.body.summary.ownershipConflict, 1);

    const execConflict = mockRes();
    await importRepairOrders({ user: gm1, body: { franchiseId: f1.id, workshopId: wsZeroCcm.id, fileName: 'c.csv', content: csvGm1Conflict }, get: () => '' }, execConflict);
    assert.equal(execConflict.statusCode, 201);
    const gm1Cust = await prisma.customer.findFirst({ where: { ccmId: `ws-${wsZeroCcm.id}` } });
    assert.equal(gm1Cust.fullName, 'Ravi Alpha'); // Preserved, not overwritten!
    assert.equal(await prisma.vehicleDeactivationTicket.count({ where: { submittedCcmId: `ws-${wsZeroCcm.id}`, source: 'RO_IMPORT' } }), 1);

    // 4. GM-less Workshop Monthly Customer Data Import by Admin
    const monthlyCsv = 'customerName,mobileNumber,vin,registrationNumber\nGMLess Customer,9111122222,GMLESSVIN00000001,KA03CC3333';
    const mPrev = mockRes();
    await previewWorkshopMonthlyCustomerImport({ user: admin, body: { franchiseId: f1.id, workshopId: wsGmLess.id, year: 2026, month: 12, fileName: 'm.csv', content: monthlyCsv } }, mPrev);
    assert.equal(mPrev.statusCode, 200);
    assert.equal(mPrev.body.addedRows, 1);

    const mExec = mockRes();
    await importWorkshopMonthlyCustomerData({ user: admin, body: { franchiseId: f1.id, workshopId: wsGmLess.id, year: 2026, month: 12, fileName: 'm.csv', content: monthlyCsv } }, mExec);
    assert.equal(mExec.statusCode, 201);
    assert.equal(mExec.body.import.addedRows, 1);

    // 5. Historical ImportBatch attribution survives GM deletion & Workshop reassignment
    await deleteManagedUser({ user: admin, params: { id: gm1.id } }, mockRes());
    await executeOrgReassignment({ kind: 'WORKSHOP_TO_GM', workshopId: wsZeroCcm.id, targetGmId: gm2.id }, admin.id);

    const histRes = mockRes();
    await getImportHistory({ user: admin, query: { workshopId: wsZeroCcm.id } }, histRes);
    assert.equal(histRes.statusCode, 200);
    const gm1Batch = histRes.body.imports.find((b) => b.id === execGm1Res.body.batch.id);
    assert.equal(gm1Batch.franchiseNameSnapshot, 'Franchise Alpha');
    assert.equal(gm1Batch.workshopNameSnapshot, 'Zero-CCM Workshop');
    assert.equal(gm1Batch.gmNameSnapshot, 'GM Alpha 1'); // Original GM snapshot preserved!
  } finally {
    try {
      const { prisma } = await import('../src/config/prisma.js');
      await prisma.$disconnect();
    } catch {}
    spawnSync(path.join(pgBin, `pg_ctl${ext}`), ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
