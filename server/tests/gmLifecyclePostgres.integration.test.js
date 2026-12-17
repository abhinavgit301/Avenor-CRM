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
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

const pgBin = findPgBin();

test('Per-GM physical vehicle lifecycle isolation holds in real PostgreSQL across scrapping, sale, pending transfer, RO import, and manual entry', {
  skip: !pgBin ? 'Local PostgreSQL binaries (initdb/pg_ctl) not found.' : false,
  timeout: 120000,
}, async (t) => {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const initdb = path.join(pgBin, `initdb${ext}`);
  const pgCtl = path.join(pgBin, `pg_ctl${ext}`);
  const createdb = path.join(pgBin, `createdb${ext}`);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'avenor-gm-lifecycle-pg-'));
  const port = await getFreePort();
  const dbName = 'avenor_gm_lifecycle_test';

  t.after(() => {
    try {
      spawnSync(pgCtl, ['-D', dataDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
    } catch {}
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  });

  const initResult = spawnSync(initdb, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C'], {
    encoding: 'utf8',
  });
  assert.equal(initResult.status, 0, `initdb failed: ${initResult.stderr}`);

  const logFile = path.join(dataDir, 'postgres.log');
  const pgOptions = process.platform === 'win32'
    ? `-p ${port} -h 127.0.0.1`
    : `-p ${port} -h 127.0.0.1 -k ${dataDir}`;
  const startResult = spawnSync(pgCtl, [
    '-D', dataDir,
    '-l', logFile,
    '-o', pgOptions,
    'start',
  ], { stdio: 'ignore' });
  const pgLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert.equal(startResult.status, 0, `pg_ctl start failed:\n${pgLog}`);

  const createResult = spawnSync(createdb, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', dbName], {
    encoding: 'utf8',
  });
  assert.equal(createResult.status, 0, `createdb failed: ${createResult.stderr}`);

  const testDbUrl = `postgresql://postgres@127.0.0.1:${port}/${dbName}?schema=public`;
  const previousApprovalFlag = process.env.DEACTIVATION_APPROVAL_ENABLED;
  process.env.DATABASE_URL = testDbUrl;
  process.env.WORKSHOP_TIMEZONE = 'Asia/Kolkata';
  process.env.DEACTIVATION_APPROVAL_ENABLED = 'true';
  t.after(() => {
    if (previousApprovalFlag === undefined) delete process.env.DEACTIVATION_APPROVAL_ENABLED;
    else process.env.DEACTIVATION_APPROVAL_ENABLED = previousApprovalFlag;
  });

  const prismaCli = path.join(serverDirectory, 'node_modules', 'prisma', 'build', 'index.js');
  const pushResult = spawnSync(process.execPath, [prismaCli, 'db', 'push'], {
    cwd: serverDirectory,
    env: {
      ...process.env,
      DATABASE_URL: testDbUrl,
      ALLOW_LOCAL_PRISMA_SCHEMA_MUTATION: 'true',
    },
    encoding: 'utf8',
  });
  assert.equal(pushResult.status, 0, `prisma db push failed: ${pushResult.stderr}\n${pushResult.stdout}`);

  const { prisma } = await import('../src/config/prisma.js');
  await prisma.$executeRawUnsafe('INSERT INTO "performance_snapshot_revisions" ("scope") VALUES (\'global\') ON CONFLICT ("scope") DO NOTHING;');
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "vehicle_deactivation_tickets" DROP COLUMN IF EXISTS "ticketCode";
    ALTER TABLE "vehicle_deactivation_tickets"
      ADD COLUMN "ticketCode" TEXT GENERATED ALWAYS AS ('DT-' || LPAD("ticketNumber"::text, GREATEST(3, LENGTH("ticketNumber"::text)), '0')) STORED;
    CREATE UNIQUE INDEX IF NOT EXISTS "vehicle_deactivation_tickets_ticketCode_key" ON "vehicle_deactivation_tickets"("ticketCode");
  `);
  const { createDeactivationTicket, decideDeactivationTicket, getDeactivationTicket } = await import('../src/controllers/deactivationController.js');
  const { directOwnershipTransferHandler, lookupCustomersByMobileHandler } = await import('../src/services/ownershipTransferService.js');
  const { createManualCallListEntry, getCustomerById } = await import('../src/controllers/recordsController.js');
  const { createCustomer } = await import('../src/controllers/customerController.js');
  const { importRepairOrders } = await import('../src/controllers/importController.js');
  const { countActiveCcmFleet, countActiveWorkshopFleet } = await import('../src/utils/fleetCounts.js');
  const { runMasterCallListPagePrisma } = await import('../src/utils/masterCallListSql.js');

  t.after(async () => {
    await prisma.$disconnect();
  });

  // Seed two isolated GM hierarchies: GM A -> CCM A -> CRE A, and GM B -> CCM B -> CRE B
  await prisma.user.createMany({
    data: [
      { id: 'gm-a', username: 'gm.a', name: 'GM A', password: 'x', role: 'GM', status: 'active' },
      { id: 'gm-b', username: 'gm.b', name: 'GM B', password: 'x', role: 'GM', status: 'active' },
      { id: 'ccm-user-a', username: 'ccm.a', name: 'CCM A', password: 'x', role: 'CCM', ccmId: 'ccm-a', gmId: 'gm-a', status: 'active' },
      { id: 'ccm-user-b', username: 'ccm.b', name: 'CCM B', password: 'x', role: 'CCM', ccmId: 'ccm-b', gmId: 'gm-b', status: 'active' },
      { id: 'cre-a', username: 'cre.a', name: 'CRE A', password: 'x', role: 'CRE', ccmId: 'ccm-a', status: 'active' },
      { id: 'cre-b', username: 'cre.b', name: 'CRE B', password: 'x', role: 'CRE', ccmId: 'ccm-b', status: 'active' },
    ],
  });

  const gmAUser = { id: 'gm-a', role: 'GM', name: 'GM A', allowedCcmIds: ['ccm-a'] };
  const gmBUser = { id: 'gm-b', role: 'GM', name: 'GM B', allowedCcmIds: ['ccm-b'] };
  const ccmAUser = { id: 'ccm-user-a', role: 'CCM', name: 'CCM A', ccmId: 'ccm-a' };
  const creAUser = { id: 'cre-a', role: 'CRE', name: 'CRE A', ccmId: 'ccm-a' };

  const vinScrap = '1HGCM82633A004351';
  const vinSold = '1HGCM82633A004352';

  const pvScrap = await prisma.physicalVehicle.create({ data: { vin: vinScrap } });
  const pvSold = await prisma.physicalVehicle.create({ data: { vin: vinSold } });

  const custA = await prisma.customer.create({
    data: { customerCode: 'CUSA1', fullName: 'Owner A', mobileNumber: '9000000001', ccmId: 'ccm-a' },
  });
  const custB = await prisma.customer.create({
    data: { customerCode: 'CUSB1', fullName: 'Owner B', mobileNumber: '9000000002', ccmId: 'ccm-b' },
  });

  const vehAScrap = await prisma.vehicle.create({
    data: { vin: vinScrap, physicalVehicleId: pvScrap.id, customerId: custA.id, ccmId: 'ccm-a', status: 'ACTIVE' },
  });
  const vehBScrap = await prisma.vehicle.create({
    data: { vin: vinScrap, physicalVehicleId: pvScrap.id, customerId: custB.id, ccmId: 'ccm-b', status: 'ACTIVE' },
  });

  const vehASold = await prisma.vehicle.create({
    data: { vin: vinSold, physicalVehicleId: pvSold.id, customerId: custA.id, ccmId: 'ccm-a', status: 'ACTIVE' },
  });
  const vehBSold = await prisma.vehicle.create({
    data: { vin: vinSold, physicalVehicleId: pvSold.id, customerId: custB.id, ccmId: 'ccm-b', status: 'ACTIVE' },
  });

  await prisma.masterCallList.createMany({
    data: [
      { id: 'mcl-a-scrap', customerName: 'Owner A', mobileNumber: '9000000001', vin: vinScrap, vehicleId: vehAScrap.id, ccmId: 'ccm-a', ownerUserId: 'cre-a' },
      { id: 'mcl-b-scrap', customerName: 'Owner B', mobileNumber: '9000000002', vin: vinScrap, vehicleId: vehBScrap.id, ccmId: 'ccm-b', ownerUserId: 'cre-b' },
      { id: 'mcl-a-sold', customerName: 'Owner A', mobileNumber: '9000000001', vin: vinSold, vehicleId: vehASold.id, ccmId: 'ccm-a', ownerUserId: 'cre-a' },
      { id: 'mcl-b-sold', customerName: 'Owner B', mobileNumber: '9000000002', vin: vinSold, vehicleId: vehBSold.id, ccmId: 'ccm-b', ownerUserId: 'cre-b' },
    ],
  });

  // --- Scenario A: GM A / CCM A scraps VINSHAREDSCRAP001; GM B remains active ---
  const createScrapRes = mockRes();
  await createDeactivationTicket({
    user: creAUser,
    body: { vehicleId: vehAScrap.id, customerId: custA.id, reason: 'CAR_SCRAPPED' },
  }, createScrapRes);
  assert.equal(createScrapRes.statusCode, 201);

  const acceptScrapRes = mockRes();
  await decideDeactivationTicket({
    user: ccmAUser,
    params: { id: createScrapRes.body.ticket.id },
    body: { decision: 'ACCEPTED' },
  }, acceptScrapRes);
  assert.equal(acceptScrapRes.statusCode, 200);

  const vehAScrapAfter = await prisma.vehicle.findUniqueOrThrow({ where: { id: vehAScrap.id } });
  const vehBScrapAfter = await prisma.vehicle.findUniqueOrThrow({ where: { id: vehBScrap.id } });
  const pvScrapAfter = await prisma.physicalVehicle.findUniqueOrThrow({ where: { id: pvScrap.id } });

  assert.equal(vehAScrapAfter.status, 'INACTIVE');
  assert.ok(vehAScrapAfter.deactivatedAt instanceof Date);
  assert.equal(vehAScrapAfter.deactivatedReason, 'CAR_SCRAPPED');
  assert.equal(vehBScrapAfter.status, 'ACTIVE');
  assert.equal(vehBScrapAfter.deactivatedAt, null);
  assert.equal(pvScrapAfter.deactivatedAt, null);

  // Fleet counts & Master Call List SQL isolation
  assert.equal(await countActiveCcmFleet(prisma, 'ccm-a'), 1); // vehASold only
  assert.equal(await countActiveCcmFleet(prisma, 'ccm-b'), 2); // vehBScrap + vehBSold
  assert.equal(await countActiveWorkshopFleet(prisma), 2); // pvScrap (via GM B) + pvSold

  const mclA = await runMasterCallListPagePrisma(prisma, {
    user: gmAUser,
    pagination: { limit: 50, offset: 0, hasPagination: true },
    timezone: 'Asia/Kolkata',
  });
  const mclB = await runMasterCallListPagePrisma(prisma, {
    user: gmBUser,
    pagination: { limit: 50, offset: 0, hasPagination: true },
    timezone: 'Asia/Kolkata',
  });
  assert.deepEqual(mclA.ids, ['mcl-a-sold']);
  assert.deepEqual(mclB.ids.sort(), ['mcl-b-scrap', 'mcl-b-sold']);

  // --- Scenario B & C: GM A marks VINSHAREDSOLD0002 as CAR_SOLD (PENDING); GM B unaffected ---
  const createSoldRes = mockRes();
  await createDeactivationTicket({
    user: creAUser,
    body: { vehicleId: vehASold.id, customerId: custA.id, reason: 'CAR_SOLD' },
  }, createSoldRes);
  assert.equal(createSoldRes.statusCode, 201);

  const acceptSoldRes = mockRes();
  await decideDeactivationTicket({
    user: ccmAUser,
    params: { id: createSoldRes.body.ticket.id },
    body: { decision: 'ACCEPTED' },
  }, acceptSoldRes);
  assert.equal(acceptSoldRes.statusCode, 200);
  assert.equal(acceptSoldRes.body.ticket.transferStatus, 'PENDING');

  const vehASoldAfter = await prisma.vehicle.findUniqueOrThrow({ where: { id: vehASold.id } });
  const vehBSoldAfter = await prisma.vehicle.findUniqueOrThrow({ where: { id: vehBSold.id } });
  assert.equal(vehASoldAfter.status, 'INACTIVE');
  assert.equal(vehASoldAfter.transferStatus, 'PENDING');
  assert.equal(vehBSoldAfter.status, 'ACTIVE');
  assert.equal(vehBSoldAfter.transferStatus, 'NOT_APPLICABLE');

  // Direct ownership transfer on GM B's vehicle succeeds while GM A's is PENDING
  const transferBRes = mockRes();
  await directOwnershipTransferHandler({
    user: { id: 'ccm-user-b', role: 'CCM', name: 'CCM B', ccmId: 'ccm-b' },
    body: {
      vehicleId: vehBSold.id,
      newOwner: { fullName: 'Buyer B2', mobileNumber: '9111111112' },
    },
  }, transferBRes);
  assert.equal(transferBRes.statusCode, 201);

  // --- Scenario D: RO import by GM B for VINSHAREDSOLD0002 is NOT blocked by GM A's pending transfer ---
  const roImportRes = mockRes();
  await importRepairOrders({
    user: gmBUser,
    body: {
      fileName: 'gm-b-ro.csv',
      ccmId: 'ccm-b',
      content: `RO Number,VIN,Customer Name,Mobile Number\nRO-B-100,${vinSold},Buyer B2,9111111112\n`,
    },
    get: () => null,
  }, roImportRes);
  assert.equal(roImportRes.statusCode, 201);
  assert.equal(roImportRes.body.batch.flaggedRows, 0);

  // --- Scenario E: Manual operations & cross-GM direct-ID isolation ---
  const manualBlockedA = mockRes();
  await createManualCallListEntry({
    user: gmAUser,
    body: { ccmId: 'ccm-a', roNumber: 'RO-A-SCRAP', vin: vinScrap, customerName: 'X', mobileNumber: '9000000099' },
  }, manualBlockedA);
  assert.equal(manualBlockedA.statusCode, 409);

  const manualAllowedB = mockRes();
  await createManualCallListEntry({
    user: gmBUser,
    body: { ccmId: 'ccm-b', roNumber: 'RO-B-SCRAP', vin: vinScrap, customerName: 'Owner B', mobileNumber: '9000000002' },
  }, manualAllowedB);
  assert.equal(manualAllowedB.statusCode, 201);

  const custCreateB = mockRes();
  await createCustomer({
    user: gmBUser,
    body: {
      fullName: 'New Cust B',
      mobileNumber: '9222222222',
      ccmId: 'ccm-b',
      vehicles: [{ vin: '1HGCM82633A004353', registrationNumber: 'KA02BB2222' }],
    },
  }, custCreateB);
  assert.equal(custCreateB.statusCode, 201);
  assert.equal(custCreateB.body.customer.vehicles[0].status, 'ACTIVE');

  // Direct-ID and mobile search isolation
  const crossCustomer = mockRes();
  await getCustomerById({ user: gmAUser, params: { id: custB.id } }, crossCustomer);
  assert.equal(crossCustomer.statusCode, 404);

  const crossTicket = mockRes();
  await getDeactivationTicket({ user: gmBUser, params: { id: createScrapRes.body.ticket.id } }, crossTicket);
  assert.equal(crossTicket.statusCode, 404);

  const crossMobile = mockRes();
  await lookupCustomersByMobileHandler({ user: gmAUser, query: { mobile: '9000000002' } }, crossMobile);
  assert.equal(crossMobile.statusCode, 200);
  assert.deepEqual(crossMobile.body.customers, []);

  // --- Scenario F: Cross-GM RO_IMPORT pending ownership candidate isolation & same-GM dedupe ---
  const vinRo = '1HGCM82633A004354';
  const pvRo = await prisma.physicalVehicle.create({ data: { vin: vinRo } });
  const vehARo = await prisma.vehicle.create({
    data: { vin: vinRo, physicalVehicleId: pvRo.id, customerId: custA.id, ccmId: 'ccm-a', status: 'ACTIVE' },
  });
  const vehBRo = await prisma.vehicle.create({
    data: { vin: vinRo, physicalVehicleId: pvRo.id, customerId: custB.id, ccmId: 'ccm-b', status: 'ACTIVE' },
  });

  // GM A imports RO with new candidate mobile 9888888888 -> creates 1 pending RO_IMPORT ticket for ccm-a
  const roA1 = mockRes();
  await importRepairOrders({
    user: gmAUser,
    body: {
      fileName: 'gm-a-ro-1.csv',
      ccmId: 'ccm-a',
      content: `RO Number,VIN,Customer Name,Mobile Number\nRO-A-201,${vinRo},Candidate X,9888888888\n`,
    },
    get: () => null,
  }, roA1);
  assert.equal(roA1.statusCode, 201);

  // GM A imports second RO with same candidate mobile 9888888888 -> same-GM dedupe prevents duplicate ticket
  const roA2 = mockRes();
  await importRepairOrders({
    user: gmAUser,
    body: {
      fileName: 'gm-a-ro-2.csv',
      ccmId: 'ccm-a',
      content: `RO Number,VIN,Customer Name,Mobile Number\nRO-A-202,${vinRo},Candidate X,9888888888\n`,
    },
    get: () => null,
  }, roA2);
  assert.equal(roA2.statusCode, 201);

  const gmARoTickets = await prisma.vehicleDeactivationTicket.findMany({
    where: { physicalVehicleId: pvRo.id, submittedCcmId: 'ccm-a', source: 'RO_IMPORT', transferStatus: 'PENDING' },
  });
  assert.equal(gmARoTickets.length, 1);
  assert.equal(gmARoTickets[0].vehicleId, vehARo.id);

  // GM B imports RO for same physical VIN & exact same candidate mobile 9888888888 -> creates independent ccm-b ticket
  const roB1 = mockRes();
  await importRepairOrders({
    user: gmBUser,
    body: {
      fileName: 'gm-b-ro-1.csv',
      ccmId: 'ccm-b',
      content: `RO Number,VIN,Customer Name,Mobile Number\nRO-B-201,${vinRo},Candidate X,9888888888\n`,
    },
    get: () => null,
  }, roB1);
  assert.equal(roB1.statusCode, 201);

  const gmBRoTickets = await prisma.vehicleDeactivationTicket.findMany({
    where: { physicalVehicleId: pvRo.id, submittedCcmId: 'ccm-b', source: 'RO_IMPORT', transferStatus: 'PENDING' },
  });
  assert.equal(gmBRoTickets.length, 1);
  assert.equal(gmBRoTickets[0].vehicleId, vehBRo.id);
  assert.notEqual(gmBRoTickets[0].id, gmARoTickets[0].id);

  // --- Scenario G: Deterministic migration.sql backfill verification ---
  const migrationSql = readFileSync(
    path.join(serverDirectory, 'prisma/migrations/20261216000000_per_gm_vehicle_lifecycle/migration.sql'),
    'utf8',
  );
  // Reset vehAScrap's new lifecycle columns and add an older CONFIRMED ticket to prove deterministic latest-ticket selection
  await prisma.vehicle.update({
    where: { id: vehAScrap.id },
    data: { deactivatedAt: null, deactivatedReason: null, transferStatus: 'NOT_APPLICABLE' },
  });
  await prisma.vehicleDeactivationTicket.create({
    data: {
      vehicleId: vehAScrap.id,
      physicalVehicleId: pvScrap.id,
      customerId: custA.id,
      customerNameSnapshot: 'Owner A',
      customerMobileSnapshot: '9000000001',
      vinSnapshot: vinScrap,
      createdById: 'cre-a',
      createdByNameSnapshot: 'CRE A',
      submittedCcmId: 'ccm-a',
      reason: 'CAR_SOLD',
      source: 'CRE_SUBMITTED',
      status: 'ACCEPTED',
      transferStatus: 'CONFIRMED',
      decisionAt: new Date('2025-01-01T00:00:00Z'),
      confirmedAt: new Date('2025-01-02T00:00:00Z'),
    },
  });
  // Execute the migration SQL statements directly against PostgreSQL
  const statements = migrationSql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await prisma.$executeRawUnsafe(stmt);
  }
  const vehAScrapBackfilled = await prisma.vehicle.findUniqueOrThrow({ where: { id: vehAScrap.id } });
  const vehBScrapBackfilled = await prisma.vehicle.findUniqueOrThrow({ where: { id: vehBScrap.id } });
  assert.ok(vehAScrapBackfilled.deactivatedAt instanceof Date);
  assert.equal(vehAScrapBackfilled.deactivatedReason, 'CAR_SCRAPPED');
  assert.equal(vehAScrapBackfilled.transferStatus, 'NOT_APPLICABLE');
  assert.equal(vehBScrapBackfilled.deactivatedAt, null);
  assert.equal(vehBScrapBackfilled.status, 'ACTIVE');
});
