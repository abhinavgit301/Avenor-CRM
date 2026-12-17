import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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

test('Full migration chain on populated DB, CCM Workshop mutations, and cross-Workshop IDOR protection in PG18', async (t) => {
  const pgBin = findPgBin();
  if (!pgBin) {
    t.skip('Local PostgreSQL binaries not installed');
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'avenor-mig-chain-'));
  const dataDir = path.join(tmpRoot, 'pgdata');
  const logFile = path.join(tmpRoot, 'postgres.log');
  const port = await getFreePort();
  const dbName = 'avenor_mig_chain_test';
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

    const migrationsDir = path.join(serverDirectory, 'prisma', 'migrations');
    const targetMigrations = [
      '20261216000000_per_gm_vehicle_lifecycle',
      '20261217000000_organizational_hierarchy',
      '20261217120000_org_lifecycle_deletion_reassignment',
      '20261217130000_org_lifecycle_audit_remediation',
      '20261217140000_workshop_import_system',
    ];

    const prismaCli = path.join(serverDirectory, 'node_modules', 'prisma', 'build', 'index.js');
    const pushResult = spawnSync(process.execPath, [prismaCli, 'db', 'push'], {
      cwd: serverDirectory,
      env: { ...process.env, DATABASE_URL: dbUrl, ALLOW_LOCAL_PRISMA_SCHEMA_MUTATION: 'true' },
      encoding: 'utf8',
    });
    assert.equal(pushResult.status, 0, `${pushResult.stdout}\n${pushResult.stderr}`);

    const { prisma } = await import('../src/config/prisma.js');
    await prisma.$executeRawUnsafe('INSERT INTO "performance_snapshot_revisions" ("scope") VALUES (\'global\') ON CONFLICT ("scope") DO NOTHING;');
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "vehicle_deactivation_tickets"
        DROP COLUMN IF EXISTS "ticketCode",
        ADD COLUMN "ticketCode" TEXT GENERATED ALWAYS AS ('DT-' || LPAD("ticketNumber"::text, 4, '0')) STORED;
      CREATE UNIQUE INDEX IF NOT EXISTS "vehicle_deactivation_tickets_ticketCode_key"
        ON "vehicle_deactivation_tickets" ("ticketCode");
    `);

    // 2. Seed representative populated production-like data BEFORE running the 5 migrations
    await prisma.$executeRawUnsafe(`
      INSERT INTO "users" ("id", "username", "name", "password", "role", "status", "updatedAt")
      VALUES ('gm-legacy-1', 'gmlegacy1', 'Legacy GM 1', 'x', 'GM', 'active', NOW()),
             ('gm-legacy-2', 'gmlegacy2', 'Legacy GM 2', 'x', 'GM', 'active', NOW());
      INSERT INTO "users" ("id", "username", "name", "password", "role", "ccmId", "gmId", "status", "updatedAt")
      VALUES ('ccm-legacy-1', 'ccmlegacy1', 'Legacy CCM 1', 'x', 'CCM', 'ccm-leg-1', 'gm-legacy-1', 'active', NOW()),
             ('ccm-legacy-2', 'ccmlegacy2', 'Legacy CCM 2', 'x', 'CCM', 'ccm-leg-2', 'gm-legacy-2', 'active', NOW());
      INSERT INTO "users" ("id", "username", "name", "password", "role", "ccmId", "status", "updatedAt")
      VALUES ('cre-legacy-1', 'crelegacy1', 'Legacy CRE 1', 'x', 'CRE', 'ccm-leg-1', 'active', NOW());
      INSERT INTO "customers" ("id", "customerCode", "fullName", "mobileNumber", "ccmId", "updatedAt")
      VALUES ('cust-leg-1', 'CUS-LEG-1', 'Legacy Cust 1', '9800011111', 'ccm-leg-1', NOW()),
             ('cust-leg-2', 'CUS-LEG-2', 'Legacy Cust 2', '9800011111', 'ccm-leg-2', NOW());
      INSERT INTO "physical_vehicles" ("id", "vin", "updatedAt")
      VALUES ('pv-leg-1', 'MA3EJKD1S00999999', NOW());
      INSERT INTO "vehicles" ("id", "vin", "physicalVehicleId", "customerId", "ccmId", "status", "updatedAt")
      VALUES ('veh-leg-1', 'MA3EJKD1S00999999', 'pv-leg-1', 'cust-leg-1', 'ccm-leg-1', 'ACTIVE', NOW()),
             ('veh-leg-2', 'MA3EJKD1S00999999', 'pv-leg-1', 'cust-leg-2', 'ccm-leg-2', 'ACTIVE', NOW());
      INSERT INTO "vehicle_deactivation_tickets" (
        "id", "vehicleId", "physicalVehicleId", "customerId", "vinSnapshot", "customerNameSnapshot",
        "createdById", "createdByNameSnapshot", "submittedCcmId", "reason", "status", "decisionAt", "updatedAt"
      ) VALUES (
        'tkt-leg-1', 'veh-leg-1', 'pv-leg-1', 'cust-leg-1', 'MA3EJKD1S00999999', 'Legacy Cust 1',
        'cre-legacy-1', 'Legacy CRE 1', 'ccm-leg-1', 'CAR_SCRAPPED', 'ACCEPTED', NOW(), NOW()
      );
      INSERT INTO "import_batches" ("id", "fileName", "ccmId", "status")
      VALUES ('batch-leg-1', 'legacy.csv', 'ccm-leg-1', 'completed');
    `);

    // 3. Apply the 5 new migrations in exact order on the populated database
    for (const mig of targetMigrations) {
      const sql = readFileSync(path.join(migrationsDir, mig, 'migration.sql'), 'utf8');
      if (sql.trim()) await prisma.$executeRawUnsafe(sql);
    }

    // Verify legacy data preservation & deterministic per-GM vehicle lifecycle backfill
    const veh1 = await prisma.vehicle.findUnique({ where: { id: 'veh-leg-1' } });
    const veh2 = await prisma.vehicle.findUnique({ where: { id: 'veh-leg-2' } });
    assert.ok(veh1.deactivatedAt);
    assert.equal(veh1.deactivatedReason, 'CAR_SCRAPPED');
    assert.equal(veh2.status, 'ACTIVE'); // GM 2 unaffected by GM 1's scrapped ticket!
    assert.equal(veh2.deactivatedAt, null);
    assert.equal(await prisma.importBatch.count(), 1);

    // 4. Verify CCM Workshop-level mutations (updateCallListAssignee, updateAllocation, confirmRoImportOwnershipHandler) & IDOR protection
    const { updateCallListAssignee } = await import('../src/controllers/recordsController.js');
    const { updateAllocation } = await import('../src/controllers/allocationController.js');
    const { confirmRoImportOwnershipHandler } = await import('../src/services/ownershipTransferService.js');
    const { importRepairOrders } = await import('../src/controllers/importController.js');
    const { resolveCcmScopeIds } = await import('../src/utils/gmScope.js');

    const admin = await prisma.user.create({ data: { id: 'admin-1', username: 'admin1', name: 'Admin', password: 'x', role: 'ADMIN', status: 'active' } });
    const f1 = await prisma.franchise.create({ data: { id: 'f-1', name: 'Franchise 1' } });
    await prisma.user.update({ where: { id: 'gm-legacy-1' }, data: { franchiseId: f1.id } });
    await prisma.user.update({ where: { id: 'gm-legacy-2' }, data: { franchiseId: f1.id } });

    const ws1 = await prisma.workshop.create({ data: { id: 'ws-1', name: 'WS 1', franchiseId: f1.id, gmUserId: 'gm-legacy-1' } });
    const ws2 = await prisma.workshop.create({ data: { id: 'ws-2', name: 'WS 2', franchiseId: f1.id, gmUserId: 'gm-legacy-2' } });
    await prisma.user.update({ where: { id: 'ccm-legacy-1' }, data: { workshopId: ws1.id } });
    await prisma.user.update({ where: { id: 'ccm-legacy-2' }, data: { workshopId: ws2.id } });
    await prisma.user.update({ where: { id: 'cre-legacy-1' }, data: { workshopId: ws1.id } });

    // Add second CCM to WS 1 so WS 1 uses operationalCcmId = 'ws-ws-1'
    const ccm1b = await prisma.user.create({
      data: { id: 'ccm-1b', username: 'ccm1b', name: 'CCM 1B', password: 'x', role: 'CCM', ccmId: 'ccm-1b', gmId: 'gm-legacy-1', workshopId: ws1.id, status: 'active' },
    });

    // Admin imports RO into WS 1 -> stored under ws-ws-1
    const imp1 = mockRes();
    await importRepairOrders({
      user: admin,
      body: { workshopId: ws1.id, fileName: 'ws1.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-WS1-1,MA3EJKD1S00888888,KA01WS1111,WS1 Buyer,9811111111' },
      get: () => '',
    }, imp1);
    assert.equal(imp1.statusCode, 201);

    // Trigger RO_IMPORT conflict in ws-ws-1
    const imp2 = mockRes();
    await importRepairOrders({
      user: admin,
      body: { workshopId: ws1.id, fileName: 'ws1c.csv', content: 'repairOrderNo,vin,registrationNumber,customerName,mobileNumber\nRO-WS1-2,MA3EJKD1S00888888,KA01WS1111,WS1 New Buyer,9822222222' },
      get: () => '',
    }, imp2);
    assert.equal(imp2.statusCode, 201);

    const ccm1bScoped = { ...ccm1b, role: 'CCM', allowedCcmIds: await resolveCcmScopeIds({ ...ccm1b, role: 'CCM' }, prisma) };
    const ccm2Row = await prisma.user.findUnique({ where: { id: 'ccm-legacy-2' } });
    const ccm2Scoped = { ...ccm2Row, role: 'CCM', allowedCcmIds: await resolveCcmScopeIds({ ...ccm2Row, role: 'CCM' }, prisma) };

    const mclWs1 = await prisma.masterCallList.findFirst({ where: { ccmId: `ws-${ws1.id}` } });
    assert.ok(mclWs1);

    // Cross-Workshop IDOR: CCM 2 (same Franchise!) cannot assign WS 1's MasterCallList entry
    const idorMclRes = mockRes();
    await updateCallListAssignee({ user: ccm2Scoped, params: { id: mclWs1.id }, body: { assigneeId: 'cre-legacy-1' } }, idorMclRes);
    assert.equal(idorMclRes.statusCode, 404);

    // Authorized CCM 1B (in WS 1) CAN assign WS 1's MasterCallList entry to cre-legacy-1!
    const okMclRes = mockRes();
    await updateCallListAssignee({ user: ccm1bScoped, params: { id: mclWs1.id }, body: { assigneeId: 'cre-legacy-1' } }, okMclRes);
    assert.equal(okMclRes.statusCode, 200);

    // Unassigned Allocation in ws-ws-1: CCM 1B CAN assign, CCM 2 gets 404
    const allocWs1 = await prisma.allocation.create({
      data: { id: 'alloc-ws1', vehicleId: mclWs1.vehicleId, creId: null, ccmId: `ws-${ws1.id}`, serviceType: 'Periodic', status: 'assigned' },
    });
    const idorAllocRes = mockRes();
    await updateAllocation({ user: ccm2Scoped, params: { id: allocWs1.id }, body: { creId: 'cre-legacy-1', status: 'assigned' } }, idorAllocRes);
    assert.equal(idorAllocRes.statusCode, 404);
    const okAllocRes = mockRes();
    await updateAllocation({ user: ccm1bScoped, params: { id: allocWs1.id }, body: { creId: 'cre-legacy-1', status: 'assigned' } }, okAllocRes);
    assert.equal(okAllocRes.statusCode, 200);

    // RO_IMPORT pending ticket in ws-ws-1: CCM 2 gets 404, CCM 1B CAN confirm!
    const roTicket = await prisma.vehicleDeactivationTicket.findFirst({ where: { submittedCcmId: `ws-${ws1.id}`, source: 'RO_IMPORT' } });
    assert.ok(roTicket);
    const idorRoRes = mockRes();
    await confirmRoImportOwnershipHandler({ user: ccm2Scoped, params: { id: roTicket.id }, body: {}, get: () => '' }, idorRoRes);
    assert.equal(idorRoRes.statusCode, 404);
    const okRoRes = mockRes();
    await confirmRoImportOwnershipHandler({ user: ccm1bScoped, params: { id: roTicket.id }, body: {}, get: () => '' }, okRoRes);
    assert.equal(okRoRes.statusCode, 200);
  } finally {
    try {
      const { prisma } = await import('../src/config/prisma.js');
      await prisma.$disconnect();
    } catch {}
    spawnSync(path.join(pgBin, `pg_ctl${ext}`), ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
