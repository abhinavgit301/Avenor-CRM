import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';

const databaseUrl = process.env.DUE_JOURNAL_REAL_TEST_DATABASE_URL;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('experimental journal detects real writes and shared-history import races', {
  skip: !databaseUrl, timeout: 60000,
}, async (t) => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/snapshot_test_due_writer_test');
  assert.equal([...url.searchParams].length, 0);
  assert.equal(process.env.DUE_JOURNAL_TEST_IS_DISPOSABLE, 'yes');
  process.env.DATABASE_URL = databaseUrl;
  const observer = new pg.Client({ connectionString: databaseUrl });
  const { prisma } = await import('../src/config/prisma.js');
  const { createManualCallListEntry, creDueWhere, getDueCallList, loadCallListRecords, loadDueCohorts, updateCallListAssignee } = await import('../src/controllers/recordsController.js');
  const { invalidateCallListCache } = await import('../src/utils/callListCache.js');
  const { importRepairOrders } = await import('../src/controllers/importController.js');
  const { updateUserStatus } = await import('../src/controllers/userController.js');
  const { rollbackImportBatch } = await import('../src/services/importRollbackService.js');
  const { getServiceLifecycle } = await import('../src/utils/serviceCalendar.js');
  const { buildDueShadowSnapshot } = await import('../scripts/performance/due-shadow-snapshot.mjs');
  const { checkDueShadowJournal, checkScopedDueShadowJournal, inspectDueShadowJournal } = await import('../scripts/performance/due-shadow-journal-check.mjs');
  const { requireDueShadowCurrentScope } = await import('../scripts/performance/due-shadow-scope.mjs');
  const prefix = randomUUID();
  const vin = prefix.replaceAll('-', '').slice(0, 17).toUpperCase();
  const schema = `due_writer_${prefix.replaceAll('-', '')}`;
  const trigger = `due_journal_${prefix.replaceAll('-', '')}`;
  const team = `${prefix}-team`;
  const actor = `${prefix}-actor`;
  const oldCre = `${prefix}-old`;
  const newCre = `${prefix}-new`;
  const customer = `${prefix}-customer`;
  const physical = `${prefix}-physical`;
  const vehicle = `${prefix}-vehicle`;
  const entry = `${prefix}-master`;
  const asOf = new Date(2026, 10, 15, 10);
  let createdSchema = false;
  let masterTrigger = false;
  let allocationTrigger = false;
  let visitTrigger = false;
  let userTrigger = false;
  let journalView = false;
  const originalTransaction = prisma.$transaction;
  const paused = deferred();
  const release = deferred();
  const importPaused = deferred();
  const releaseImport = deferred();
  const rollbackPaused = deferred();
  const releaseRollback = deferred();
  const statusPaused = deferred();
  const releaseStatus = deferred();
  const userCapturePaused = deferred();
  const releaseUserCapture = deferred();
  let pendingWriter;
  let pendingImport;
  let pendingRollback;
  let pendingStatus;
  let pendingUserCapture;
  try {
    await observer.connect();
    const identity = await observer.query(`
      SELECT current_database() AS database, current_user AS usr, inet_server_addr()::text AS address,
        inet_server_port() AS port, current_setting('server_version') AS version,
        current_setting('TimeZone') AS timezone, current_setting('transaction_read_only') AS read_only
    `);
    assert.equal(identity.rows[0].database, 'snapshot_test_due_writer_test');
    assert.equal(identity.rows[0].read_only, 'off');
    console.log(JSON.stringify({ kind: 'due-journal-real-writer-identity', ...identity.rows[0] }));
    const counts = await observer.query(`
      SELECT (SELECT count(*) FROM users)::int AS users,
        (SELECT count(*) FROM master_call_lists)::int AS masters,
        (SELECT count(*) FROM allocations)::int AS allocations
    `);
    assert.deepEqual(counts.rows[0], { users: 0, masters: 0, allocations: 0 });

    await prisma.user.createMany({ data: [
      { id: actor, name: 'CCM', password: 'test', role: 'CCM', ccmId: team },
      { id: oldCre, name: 'Old CRE', password: 'test', role: 'CRE', ccmId: team },
      { id: newCre, name: 'New CRE', password: 'test', role: 'CRE', ccmId: team },
    ] });
    await prisma.customer.create({ data: { id: customer, customerCode: customer, fullName: 'Test', ccmId: team } });
    await prisma.physicalVehicle.create({ data: { id: physical, vin } });
    await prisma.vehicle.create({ data: { id: vehicle, vin, physicalVehicleId: physical, customerId: customer, ccmId: team } });
    await prisma.masterCallList.create({ data: {
      id: entry, customerName: 'Test', mobileNumber: '000', vin,
      vehicleId: vehicle, ccmId: team, ownerUserId: oldCre,
    } });
    await prisma.allocation.create({ data: { vehicleId: vehicle, creId: oldCre, ccmId: team, serviceType: 'SERVICE' } });
    await prisma.workshopVisit.create({ data: {
      id: `${prefix}-visit`, repairOrderNo: prefix, normalizedRepairOrderNo: prefix,
      customerId: customer, vehicleId: vehicle, physicalVehicleId: physical, ccmId: team,
      visitDate: new Date(2025, 10, 10), importedDetails: { workType: 'Paid Service' },
    } });

    await observer.query(`CREATE SCHEMA "${schema}"`);
    createdSchema = true;
    await observer.query(`
      CREATE TABLE "${schema}".journal (xid xid8 NOT NULL, table_name text NOT NULL);
      CREATE FUNCTION "${schema}".record_change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO "${schema}".journal VALUES (pg_current_xact_id(), TG_TABLE_NAME);
        RETURN NULL;
      END $$;
    `);
    await observer.query(`CREATE VIEW public.due_shadow_change_journal AS SELECT xid AS "transactionId" FROM "${schema}".journal`);
    journalView = true;
    await observer.query(`CREATE TRIGGER "${trigger}" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.master_call_lists
      FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".record_change()`);
    masterTrigger = true;
    await observer.query(`CREATE TRIGGER "${trigger}" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.allocations
      FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".record_change()`);
    allocationTrigger = true;
    await observer.query(`CREATE TRIGGER "${trigger}" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.workshop_visits
      FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".record_change()`);
    visitTrigger = true;

    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      const result = await work(tx);
      paused.resolve();
      await release.promise;
      return result;
    }, ...options);
    const response = {
      locals: {},
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    pendingWriter = updateCallListAssignee({
      params: { id: entry }, body: { assigneeId: newCre },
      user: { id: actor, role: 'CCM', ccmId: team },
    }, response);
    await Promise.race([
      paused.promise,
      pendingWriter.then(() => { throw new Error('Writer completed before the pause.'); }),
    ]);

    const shadow = await buildDueShadowSnapshot({ db: { $transaction: originalTransaction }, userId: oldCre, asOf, loadCohorts: loadDueCohorts });
    assert.equal(shadow.oneYearCount, 1);
    const [before] = await prisma.$queryRaw`
      SELECT "databaseSnapshot" AS snapshot FROM "due_shadow_snapshots" WHERE id = ${shadow.id}
    `;
    assert.deepEqual(await checkDueShadowJournal({ db: { $transaction: originalTransaction }, snapshotId: shadow.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });
    const beforeCommit = await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`);
    assert.equal(beforeCommit.rows[0].count, 0);
    release.resolve();
    await pendingWriter;
    pendingWriter = null;
    prisma.$transaction = originalTransaction;
    assert.equal(response.statusCode, 200);
    assert.deepEqual(await checkDueShadowJournal({ db: prisma, snapshotId: shadow.id, asOf }), {
      changesObserved: true, exactEvaluationTime: true,
    });
    const journal = await observer.query(`
      SELECT DISTINCT table_name FROM "${schema}".journal WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot)
      ORDER BY table_name
    `, [before.snapshot]);
    assert.deepEqual(journal.rows.map(({ table_name }) => table_name), ['allocations', 'master_call_lists']);
    const oldList = await loadDueCohorts(creDueWhere(oldCre, team), asOf, { id: oldCre, role: 'CRE', ccmId: team });
    const newList = await loadDueCohorts(creDueWhere(newCre, team), asOf, { id: newCre, role: 'CRE', ccmId: team });
    assert.deepEqual(oldList.oneYear, []);
    assert.deepEqual(newList.oneYear.map(({ id }) => id), [entry]);

    const beforeRollback = await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`);
    const abort = new Error('intentional transaction rollback');
    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      await work(tx);
      throw abort;
    }, ...options);
    await assert.rejects(updateCallListAssignee({
      params: { id: entry }, body: { assigneeId: oldCre },
      user: { id: actor, role: 'CCM', ccmId: team },
    }, response), (error) => error === abort);
    prisma.$transaction = originalTransaction;
    const afterRollback = await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`);
    assert.equal(afterRollback.rows[0].count, beforeRollback.rows[0].count);
    const owner = await prisma.masterCallList.findUniqueOrThrow({ where: { id: entry }, select: { ownerUserId: true } });
    const allocations = await prisma.allocation.findMany({ where: { vehicleId: vehicle }, select: { creId: true } });
    assert.equal(owner.ownerUserId, newCre);
    assert.deepEqual(allocations, [{ creId: newCre }]);

    const [{ snapshot: beforeVisit }] = await prisma.$queryRaw`SELECT pg_current_snapshot()::text AS snapshot`;
    const visitResponse = {
      locals: {},
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await createManualCallListEntry({
      body: {
        roNumber: `${prefix}-manual`, vin, customerName: 'Test', mobileNumber: '000',
        visitDate: '2026-09-10T00:00:00.000Z', workType: 'Paid Service',
      },
      user: { id: actor, role: 'CCM', ccmId: team },
    }, visitResponse);
    assert.equal(visitResponse.statusCode, 201);
    const visitJournal = await observer.query(`
      SELECT DISTINCT table_name FROM "${schema}".journal WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot)
      ORDER BY table_name
    `, [beforeVisit]);
    assert.ok(visitJournal.rows.some(({ table_name }) => table_name === 'workshop_visits'));
    const afterVisit = await loadDueCohorts(creDueWhere(newCre, team), asOf, { id: newCre, role: 'CRE', ccmId: team });
    assert.deepEqual(afterVisit.oneYear, []);
    assert.deepEqual(afterVisit.sixMonth, []);

    const [{ snapshot: beforeImport }] = await prisma.$queryRaw`SELECT pg_current_snapshot()::text AS snapshot`;
    const importResponse = {
      locals: {},
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    const importRo = `${prefix}-import`;
    await importRepairOrders({
      user: { id: actor, role: 'CCM', ccmId: team },
      get: () => '',
      body: {
        fileName: 'journal-fixture.csv',
        content: [
          'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,RO Date,Work Type',
          `${importRo},${vin},Test,9000000000,Hyundai,Test,100,50,2026-10-10,Paid Service`,
        ].join('\n'),
      },
    }, importResponse);
    assert.equal(importResponse.statusCode, 201);
    assert.equal(importResponse.body.batch.appendedRows, 1);
    assert.equal(importResponse.body.batch.rollbackSupported, true);
    const imported = await prisma.workshopVisit.findFirstOrThrow({ where: { ccmId: team, repairOrderNo: importRo } });
    const importJournal = await observer.query(`
      SELECT DISTINCT table_name FROM "${schema}".journal WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot)
      ORDER BY table_name
    `, [beforeImport]);
    assert.ok(importJournal.rows.some(({ table_name }) => table_name === 'workshop_visits'));
    const scope = creDueWhere(newCre, team);
    const creUser = { id: newCre, role: 'CRE', ccmId: team };
    const beforeRollbackRecords = await loadCallListRecords(scope, asOf, creUser);
    assert.equal(getServiceLifecycle(beforeRollbackRecords[0], asOf).referenceDate.getTime(), imported.visitDate.getTime());

    const [{ snapshot: beforeImportRollback }] = await prisma.$queryRaw`SELECT pg_current_snapshot()::text AS snapshot`;
    await rollbackImportBatch(importResponse.body.batch.id, actor);
    assert.equal(await prisma.workshopVisit.count({ where: { id: imported.id } }), 0);
    const rollbackJournal = await observer.query(`
      SELECT DISTINCT table_name FROM "${schema}".journal WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot)
      ORDER BY table_name
    `, [beforeImportRollback]);
    assert.ok(rollbackJournal.rows.some(({ table_name }) => table_name === 'workshop_visits'));
    const afterRollbackRecords = await loadCallListRecords(scope, asOf, creUser);
    assert.equal(getServiceLifecycle(afterRollbackRecords[0], asOf).referenceDate.toISOString(), '2026-09-10T00:00:00.000Z');

    const otherTeam = `${prefix}-other-team`;
    const otherCcm = `${prefix}-other-ccm`;
    const otherCre = `${prefix}-other-cre`;
    const otherCustomer = `${prefix}-other-customer`;
    const otherVehicle = `${prefix}-other-vehicle`;
    const otherMaster = `${prefix}-other-master`;
    await prisma.user.createMany({ data: [
      { id: otherCcm, name: 'Other CCM', password: 'test', role: 'CCM', ccmId: otherTeam },
      { id: otherCre, name: 'Other CRE', password: 'test', role: 'CRE', ccmId: otherTeam },
    ] });
    await prisma.customer.create({ data: { id: otherCustomer, customerCode: otherCustomer, fullName: 'Test', ccmId: otherTeam } });
    await prisma.vehicle.create({ data: {
      id: otherVehicle, vin, physicalVehicleId: physical, customerId: otherCustomer, ccmId: otherTeam,
    } });
    await prisma.masterCallList.create({ data: {
      id: otherMaster, customerName: 'Test', mobileNumber: '000', vin,
      vehicleId: otherVehicle, ccmId: otherTeam, ownerUserId: otherCre,
    } });

    const sharedRo = `${prefix}-shared-import`;
    const sharedAsOf = new Date(2027, 3, 15, 10);
    let gateArmed = true;
    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      const result = await work(tx);
      if (gateArmed && await tx.workshopVisit.count({ where: { ccmId: otherTeam, repairOrderNo: sharedRo } })) {
        gateArmed = false;
        importPaused.resolve();
        await releaseImport.promise;
      }
      return result;
    }, ...options);
    const sharedResponse = {
      locals: {},
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    pendingImport = importRepairOrders({
      user: { id: otherCcm, role: 'CCM', ccmId: otherTeam },
      get: () => '',
      body: {
        fileName: 'journal-shared-fixture.csv',
        content: [
          'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,RO Date,Work Type',
          `${sharedRo},${vin},Test,000,Hyundai,Test,100,50,2026-10-10,Paid Service`,
        ].join('\n'),
      },
    }, sharedResponse);
    await Promise.race([
      importPaused.promise,
      pendingImport.then(() => { throw new Error('Import completed before the row transaction pause.'); }),
    ]);
    const snapshotDb = { $transaction: originalTransaction };
    const [firstShadow, secondShadow] = await Promise.all([
      buildDueShadowSnapshot({ db: snapshotDb, userId: newCre, asOf: sharedAsOf, loadCohorts: loadDueCohorts }),
      buildDueShadowSnapshot({ db: snapshotDb, userId: otherCre, asOf: sharedAsOf, loadCohorts: loadDueCohorts }),
    ]);
    assert.equal(firstShadow.sixMonthCount, 0);
    assert.equal(secondShadow.sixMonthCount, 0);
    for (const shadowEntry of [firstShadow, secondShadow]) {
      assert.deepEqual(await checkDueShadowJournal({ db: snapshotDb, snapshotId: shadowEntry.id, asOf: sharedAsOf }), {
        changesObserved: false, exactEvaluationTime: true,
      });
    }
    releaseImport.resolve();
    await pendingImport;
    pendingImport = null;
    prisma.$transaction = originalTransaction;
    assert.equal(sharedResponse.statusCode, 201);
    assert.equal(sharedResponse.body.batch.appendedRows, 1);
    for (const shadowEntry of [firstShadow, secondShadow]) {
      assert.deepEqual(await checkDueShadowJournal({ db: snapshotDb, snapshotId: shadowEntry.id, asOf: sharedAsOf }), {
        changesObserved: true, exactEvaluationTime: true,
      });
    }
    const [firstDue, secondDue] = await Promise.all([
      loadDueCohorts(creDueWhere(newCre, team), sharedAsOf, { id: newCre, role: 'CRE', ccmId: team }),
      loadDueCohorts(creDueWhere(otherCre, otherTeam), sharedAsOf, { id: otherCre, role: 'CRE', ccmId: otherTeam }),
    ]);
    assert.deepEqual(firstDue.sixMonth.map(({ id }) => id), [entry]);
    assert.deepEqual(secondDue.sixMonth.map(({ id }) => id), [otherMaster]);

    const rollbackDb = {
      $transaction: (work, ...options) => originalTransaction(async (tx) => {
        const result = await work(tx);
        rollbackPaused.resolve();
        await releaseRollback.promise;
        return result;
      }, ...options),
    };
    pendingRollback = rollbackImportBatch(sharedResponse.body.batch.id, otherCcm, rollbackDb);
    await Promise.race([
      rollbackPaused.promise,
      pendingRollback.then(() => { throw new Error('Rollback completed before the transaction pause.'); }),
    ]);
    const [beforeRollbackFirst, beforeRollbackSecond] = await Promise.all([
      buildDueShadowSnapshot({ db: snapshotDb, userId: newCre, asOf: sharedAsOf, loadCohorts: loadDueCohorts }),
      buildDueShadowSnapshot({ db: snapshotDb, userId: otherCre, asOf: sharedAsOf, loadCohorts: loadDueCohorts }),
    ]);
    assert.equal(beforeRollbackFirst.sixMonthCount, 1);
    assert.equal(beforeRollbackSecond.sixMonthCount, 1);
    for (const shadowEntry of [beforeRollbackFirst, beforeRollbackSecond]) {
      assert.equal((await checkDueShadowJournal({ db: snapshotDb, snapshotId: shadowEntry.id, asOf: sharedAsOf })).changesObserved, false);
    }
    releaseRollback.resolve();
    await pendingRollback;
    pendingRollback = null;
    for (const shadowEntry of [beforeRollbackFirst, beforeRollbackSecond]) {
      assert.equal((await checkDueShadowJournal({ db: snapshotDb, snapshotId: shadowEntry.id, asOf: sharedAsOf })).changesObserved, true);
    }
    const [afterRollbackFirst, afterRollbackSecond] = await Promise.all([
      loadDueCohorts(creDueWhere(newCre, team), sharedAsOf, { id: newCre, role: 'CRE', ccmId: team }),
      loadDueCohorts(creDueWhere(otherCre, otherTeam), sharedAsOf, { id: otherCre, role: 'CRE', ccmId: otherTeam }),
    ]);
    assert.deepEqual(afterRollbackFirst.sixMonth, []);
    assert.deepEqual(afterRollbackSecond.sixMonth, []);

    const statusRequest = {
      user: { id: actor, role: 'CCM', ccmId: team },
      params: { id: newCre },
      body: { status: 'inactive', reason: 'Deactivation concurrency test' },
    };
    const statusResponse = () => ({
      locals: {},
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    });
    const beforeStatus = await buildDueShadowSnapshot({
      db: { $transaction: originalTransaction }, userId: newCre, asOf, loadCohorts: loadDueCohorts,
    });
    const beforeStatusJournal = await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`);
    const forcedRollback = new Error('forced deactivation rollback');
    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      await work(tx);
      throw forcedRollback;
    }, ...options);
    await assert.rejects(updateUserStatus(statusRequest, statusResponse()), (error) => error === forcedRollback);
    prisma.$transaction = originalTransaction;
    assert.equal((await prisma.user.findUnique({ where: { id: newCre } })).status, 'active');
    assert.equal((await prisma.masterCallList.findUnique({ where: { id: entry } })).ownerUserId, newCre);
    assert.equal((await prisma.allocation.findFirst({ where: { vehicleId: vehicle, ccmId: team } })).creId, newCre);
    assert.equal((await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`)).rows[0].count,
      beforeStatusJournal.rows[0].count);
    assert.deepEqual(await checkScopedDueShadowJournal({ db: prisma, snapshotId: beforeStatus.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });

    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      const result = await work(tx);
      statusPaused.resolve();
      await releaseStatus.promise;
      return result;
    }, ...options);
    const deactivationResponse = statusResponse();
    pendingStatus = updateUserStatus(statusRequest, deactivationResponse);
    await Promise.race([
      statusPaused.promise,
      pendingStatus.then(() => { throw new Error('Deactivation completed before the transaction pause.'); }),
    ]);
    const [creStatusShadow, ccmStatusShadow] = await Promise.all([
      buildDueShadowSnapshot({ db: snapshotDb, userId: newCre, asOf, loadCohorts: loadDueCohorts }),
      buildDueShadowSnapshot({ db: snapshotDb, userId: actor, asOf, loadCohorts: loadDueCohorts }),
    ]);
    assert.deepEqual(await checkScopedDueShadowJournal({ db: snapshotDb, snapshotId: creStatusShadow.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });
    assert.deepEqual(await checkScopedDueShadowJournal({ db: snapshotDb, snapshotId: ccmStatusShadow.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });
    releaseStatus.resolve();
    await pendingStatus;
    pendingStatus = null;
    prisma.$transaction = originalTransaction;
    assert.equal(deactivationResponse.statusCode, 200);
    assert.equal((await prisma.user.findUnique({ where: { id: newCre } })).status, 'inactive');
    assert.equal((await prisma.masterCallList.findUnique({ where: { id: entry } })).ownerUserId, null);
    assert.equal((await prisma.allocation.findFirst({ where: { vehicleId: vehicle, ccmId: team } })).creId, null);
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: creStatusShadow.id, asOf }), /inactive/);
    assert.deepEqual(await checkScopedDueShadowJournal({ db: prisma, snapshotId: ccmStatusShadow.id, asOf }), {
      changesObserved: true, exactEvaluationTime: true,
    });
    const [statusSnapshot] = await prisma.$queryRaw`
      SELECT "databaseSnapshot" FROM "due_shadow_snapshots" WHERE id = ${ccmStatusShadow.id}
    `;
    const statusJournal = await observer.query(`
      SELECT DISTINCT table_name FROM "${schema}".journal
      WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot) ORDER BY table_name
    `, [statusSnapshot.databaseSnapshot]);
    assert.deepEqual(statusJournal.rows.map(({ table_name }) => table_name), ['allocations', 'master_call_lists']);

    const emptyCre = `${prefix}-empty-cre`;
    await prisma.user.create({ data: {
      id: emptyCre, name: 'Unassigned CRE', password: 'test', role: 'CRE', ccmId: team,
    } });
    const emptyShadow = await buildDueShadowSnapshot({
      db: prisma, userId: emptyCre, asOf, loadCohorts: loadDueCohorts,
    });
    assert.equal(emptyShadow.oneYearCount + emptyShadow.sixMonthCount, 0);
    const emptyResponse = statusResponse();
    await updateUserStatus({
      ...statusRequest, params: { id: emptyCre },
    }, emptyResponse);
    assert.equal(emptyResponse.statusCode, 200);
    assert.equal((await prisma.user.findUnique({ where: { id: emptyCre } })).status, 'inactive');
    assert.deepEqual(await checkDueShadowJournal({ db: prisma, snapshotId: emptyShadow.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: emptyShadow.id, asOf }), /inactive/);

    const capturedCre = `${prefix}-captured-cre`;
    await prisma.user.create({ data: {
      id: capturedCre, name: 'Captured CRE', password: 'test', role: 'CRE', ccmId: team,
    } });
    await observer.query(`CREATE TRIGGER "${trigger}" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.users
      FOR EACH STATEMENT EXECUTE FUNCTION "${schema}".record_change()`);
    userTrigger = true;
    const capturedShadow = await buildDueShadowSnapshot({
      db: prisma, userId: capturedCre, asOf, loadCohorts: loadDueCohorts,
    });
    const unrelatedShadow = await buildDueShadowSnapshot({
      db: prisma, userId: otherCre, asOf, loadCohorts: loadDueCohorts,
    });
    const capturedRequest = { ...statusRequest, params: { id: capturedCre } };
    const beforeCaptureJournal = await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`);
    const forcedUserRollback = new Error('forced user-capture rollback');
    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      await work(tx);
      throw forcedUserRollback;
    }, ...options);
    await assert.rejects(updateUserStatus(capturedRequest, statusResponse()), (error) => error === forcedUserRollback);
    prisma.$transaction = originalTransaction;
    assert.equal((await prisma.user.findUnique({ where: { id: capturedCre } })).status, 'active');
    assert.equal((await observer.query(`SELECT count(*)::int AS count FROM "${schema}".journal`)).rows[0].count,
      beforeCaptureJournal.rows[0].count);
    assert.equal((await checkDueShadowJournal({ db: prisma, snapshotId: capturedShadow.id, asOf })).changesObserved, false);

    prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
      const result = await work(tx);
      userCapturePaused.resolve();
      await releaseUserCapture.promise;
      return result;
    }, ...options);
    const capturedResponse = statusResponse();
    pendingUserCapture = updateUserStatus(capturedRequest, capturedResponse);
    await Promise.race([
      userCapturePaused.promise,
      pendingUserCapture.then(() => { throw new Error('User capture writer completed before the transaction pause.'); }),
    ]);
    assert.equal((await checkDueShadowJournal({ db: snapshotDb, snapshotId: capturedShadow.id, asOf })).changesObserved, false);
    assert.equal((await checkScopedDueShadowJournal({ db: snapshotDb, snapshotId: capturedShadow.id, asOf })).changesObserved, false);
    releaseUserCapture.resolve();
    await pendingUserCapture;
    pendingUserCapture = null;
    prisma.$transaction = originalTransaction;
    assert.equal(capturedResponse.statusCode, 200);
    assert.equal((await prisma.user.findUnique({ where: { id: capturedCre } })).status, 'inactive');
    assert.equal((await checkDueShadowJournal({ db: prisma, snapshotId: capturedShadow.id, asOf })).changesObserved, true);
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: capturedShadow.id, asOf }), /inactive/);
    assert.equal((await checkScopedDueShadowJournal({ db: prisma, snapshotId: unrelatedShadow.id, asOf })).changesObserved, true);
    const [capturedDatabaseSnapshot] = await prisma.$queryRaw`
      SELECT "databaseSnapshot" FROM "due_shadow_snapshots" WHERE id = ${capturedShadow.id}
    `;
    const capturedTables = await observer.query(`
      SELECT DISTINCT table_name FROM "${schema}".journal
      WHERE NOT pg_visible_in_snapshot(xid, $1::pg_snapshot) ORDER BY table_name
    `, [capturedDatabaseSnapshot.databaseSnapshot]);
    assert.deepEqual(capturedTables.rows.map(({ table_name }) => table_name), ['users']);
    await observer.query(`DROP TRIGGER "${trigger}" ON public.users`);
    userTrigger = false;

    const budgetCre = `${prefix}-budget-cre`;
    await prisma.user.create({ data: {
      id: budgetCre, name: 'Budget CRE', password: 'test', role: 'CRE', ccmId: team,
    } });
    for (const suffix of ['a', 'b']) {
      const budgetVin = `Z${vin.slice(1, 16)}${suffix.toUpperCase()}`;
      const budgetPhysical = `${prefix}-budget-physical-${suffix}`;
      const budgetVehicle = `${prefix}-budget-vehicle-${suffix}`;
      await prisma.physicalVehicle.create({ data: { id: budgetPhysical, vin: budgetVin } });
      await prisma.vehicle.create({ data: {
        id: budgetVehicle, vin: budgetVin, physicalVehicleId: budgetPhysical, customerId: customer, ccmId: team,
      } });
      await prisma.masterCallList.create({ data: {
        id: `${prefix}-budget-master-${suffix}`, customerName: 'Test', mobileNumber: '000',
        vin: budgetVin, vehicleId: budgetVehicle, ccmId: team, ownerUserId: budgetCre,
      } });
      await prisma.workshopVisit.create({ data: {
        id: `${prefix}-budget-visit-${suffix}`, repairOrderNo: `${prefix}-budget-${suffix}`,
        normalizedRepairOrderNo: `${prefix}-budget-${suffix}`, customerId: customer, vehicleId: budgetVehicle,
        physicalVehicleId: budgetPhysical, ccmId: team, visitDate: new Date(2025, 10, 10),
        importedDetails: { workType: 'Paid Service' },
      } });
    }
    const countBudgetSnapshots = async () => {
      const [row] = await prisma.$queryRaw`SELECT count(*)::int AS count FROM "due_shadow_snapshots" WHERE "userId" = ${budgetCre}`;
      return row.count;
    };
    const budgetOptions = { db: prisma, userId: budgetCre, asOf, loadCohorts: loadDueCohorts };
    await assert.rejects(buildDueShadowSnapshot({ ...budgetOptions, maxCandidateVins: 1 }), /exceeds maxCandidateVins/);
    await assert.rejects(buildDueShadowSnapshot({ ...budgetOptions, maxCandidateRows: 1 }), /exceeds maxCandidateRows/);
    await assert.rejects(buildDueShadowSnapshot({ ...budgetOptions, maxRecords: 1 }), /exceeds maxDueRecords/);
    assert.equal(await countBudgetSnapshots(), 0);
    const budgetSnapshot = await buildDueShadowSnapshot({
      ...budgetOptions, maxCandidateVins: 2, maxCandidateRows: 2, maxDetailRowsPerChunk: 2, maxRecords: 2,
    });
    assert.equal(budgetSnapshot.oneYearCount, 2);
    assert.equal(budgetSnapshot.sixMonthCount, 0);
    assert.equal(await countBudgetSnapshots(), 1);
    await prisma.workshopVisit.create({ data: {
      id: `${prefix}-budget-visit-older`, repairOrderNo: `${prefix}-budget-older`,
      normalizedRepairOrderNo: `${prefix}-budget-older`, customerId: customer,
      vehicleId: `${prefix}-budget-vehicle-a`, physicalVehicleId: `${prefix}-budget-physical-a`,
      ccmId: team, visitDate: new Date(2024, 10, 10), importedDetails: { workType: 'Paid Service' },
    } });
    await assert.rejects(buildDueShadowSnapshot({
      ...budgetOptions, maxVisitsPerVehicle: 1,
    }), /exceeds maxVisitsPerVehicle/);
    await assert.rejects(buildDueShadowSnapshot({
      ...budgetOptions, maxVisitsPerVehicle: 2, maxVisitsPerChunk: 2,
    }), /exceeds maxVisitsPerLoad/);
    assert.equal(await countBudgetSnapshots(), 1);
    const historySnapshot = await buildDueShadowSnapshot({
      ...budgetOptions, maxVisitsPerVehicle: 2, maxVisitsPerChunk: 3,
    });
    assert.equal(historySnapshot.oneYearCount, 2);
    assert.equal(await countBudgetSnapshots(), 2);
    const { reconcileDueShadowBatch, reconcileDueShadowInTransaction, reconcileDueShadowSnapshot } = await import('../scripts/performance/reconcile-due-shadow.mjs');
    assert.equal((await reconcileDueShadowSnapshot({ db: prisma, snapshotId: historySnapshot.id, asOf })).matches, true);
    let dueClock = new Date(2026, 10, 30, 23, 59, 59, 990).getTime();
    const clockMock = t.mock.method(Date, 'now', () => dueClock);
    invalidateCallListCache();
    try {
      const request = () => ({
        user: { id: budgetCre, role: 'CRE', ccmId: team },
        query: { window: '1y' },
      });
      const beforeMonth = statusResponse();
      await getDueCallList(request(), beforeMonth);
      assert.equal(beforeMonth.body.records.length, 2);
      dueClock += 20;
      const afterMonth = statusResponse();
      await getDueCallList(request(), afterMonth);
      assert.deepEqual(afterMonth.body.records, []);
    } finally {
      clockMock.mock.restore();
      invalidateCallListCache();
    }
    const reconciliation = { db: prisma, snapshotId: historySnapshot.id, asOf };
    for (const [budget, error] of [
      [{ maxSourceRows: 1 }, /maxSourceRows/],
      [{ maxVisitsPerVehicle: 1 }, /maxVisitsPerVehicle/],
      [{ maxVisitsPerLoad: 2 }, /maxVisitsPerLoad/],
      [{ maxEntries: 1 }, /maxEntries for stored entries/],
    ]) {
      await assert.rejects(reconcileDueShadowSnapshot({ ...reconciliation, budget }), error);
    }
    assert.equal((await reconcileDueShadowSnapshot({
      ...reconciliation, budget: { maxSourceRows: 2, maxVisitsPerVehicle: 2, maxVisitsPerLoad: 3, maxEntries: 2 },
    })).matches, true);
    await assert.rejects(reconcileDueShadowBatch({
      db: prisma, snapshotIds: [historySnapshot.id], asOf, budget: { maxSourceRows: 1 },
    }), /maxSourceRows/);
    const undoFixture = new Error('roll back temporary reconciliation fixture');
    await assert.rejects(prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        DELETE FROM "due_shadow_snapshot_entries"
        WHERE "snapshotId" = ${historySnapshot.id} AND "masterId" = ${`${prefix}-budget-master-a`}
      `;
      await assert.rejects(reconcileDueShadowInTransaction(tx, {
        snapshotId: historySnapshot.id, asOf, budget: { maxEntries: 1 },
      }), /maxEntries for expected entries/);
      throw undoFixture;
    }), (error) => error === undoFixture);
    await prisma.masterCallList.create({ data: {
      id: `${prefix}-budget-master-duplicate`, customerName: 'Test', mobileNumber: '000',
      vin: `Z${vin.slice(1, 16)}A`, ccmId: team, ownerUserId: budgetCre,
      createdAt: new Date('2099-01-01T00:00:00Z'),
    } });
    await assert.rejects(buildDueShadowSnapshot({
      ...budgetOptions, maxCandidateRows: 2, maxDetailRowsPerChunk: 2,
    }), /exceeds maxSourceRows/);
    assert.equal(await countBudgetSnapshots(), 2);
    const duplicateSnapshot = await buildDueShadowSnapshot({
      ...budgetOptions, maxCandidateRows: 2, maxDetailRowsPerChunk: 3,
    });
    assert.equal(duplicateSnapshot.oneYearCount, 2);
    assert.equal(duplicateSnapshot.sixMonthCount, 0);
    assert.equal(await countBudgetSnapshots(), 3);
    assert.equal((await reconcileDueShadowSnapshot({ db: prisma, snapshotId: duplicateSnapshot.id, asOf })).matches, true);
    await prisma.$executeRaw`
      UPDATE "due_shadow_snapshots" SET "oneYearCount" = "oneYearCount" + 1 WHERE id = ${budgetSnapshot.id}
    `;
    const batch = await reconcileDueShadowBatch({
      db: prisma, snapshotIds: [budgetSnapshot.id, duplicateSnapshot.id], asOf,
    });
    assert.equal(batch.checked, 2);
    assert.equal(batch.matches, false);
    assert.deepEqual(batch.results.map(({ matches }) => matches), [false, true]);
    assert.equal(batch.results[0].headerCountsMatch, false);
    await assert.rejects(reconcileDueShadowBatch({
      db: prisma, snapshotIds: [duplicateSnapshot.id, `${prefix}-missing`], asOf,
    }), /not found/);
    assert.deepEqual(await checkScopedDueShadowJournal({ db: prisma, snapshotId: duplicateSnapshot.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });
    const readerStarted = deferred();
    const releaseReader = deferred();
    const pendingReader = originalTransaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$queryRaw`SELECT pg_current_snapshot()::text`;
      readerStarted.resolve();
      await releaseReader.promise;
      await requireDueShadowCurrentScope(tx, duplicateSnapshot.id);
      return inspectDueShadowJournal(tx, { snapshotId: duplicateSnapshot.id, asOf });
    }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 });
    try {
      await Promise.race([
        readerStarted.promise,
        pendingReader.then(() => { throw new Error('Reader completed before the transaction pause.'); }),
      ]);
      await prisma.user.update({ where: { id: budgetCre }, data: { status: 'inactive' } });
    } finally {
      releaseReader.resolve();
    }
    assert.deepEqual(await pendingReader, { changesObserved: false, exactEvaluationTime: true });
    assert.deepEqual(await checkDueShadowJournal({ db: prisma, snapshotId: duplicateSnapshot.id, asOf }), {
      changesObserved: false, exactEvaluationTime: true,
    });
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: duplicateSnapshot.id, asOf }), /inactive/);
    await assert.rejects(reconcileDueShadowBatch({
      db: prisma, snapshotIds: [duplicateSnapshot.id], asOf,
    }), /inactive/);
    await prisma.user.update({ where: { id: budgetCre }, data: { status: 'active', ccmId: otherTeam } });
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: duplicateSnapshot.id, asOf }), /role or CCM has changed/);
    await prisma.user.update({ where: { id: budgetCre }, data: { ccmId: team, role: 'CCM' } });
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: duplicateSnapshot.id, asOf }), /role or CCM has changed/);
    await prisma.user.delete({ where: { id: budgetCre } });
    await assert.rejects(checkScopedDueShadowJournal({ db: prisma, snapshotId: duplicateSnapshot.id, asOf }), /inactive/);
  } finally {
    release.resolve();
    releaseImport.resolve();
    releaseRollback.resolve();
    releaseStatus.resolve();
    releaseUserCapture.resolve();
    if (pendingWriter) await Promise.allSettled([pendingWriter]);
    if (pendingImport) await Promise.allSettled([pendingImport]);
    if (pendingRollback) await Promise.allSettled([pendingRollback]);
    if (pendingStatus) await Promise.allSettled([pendingStatus]);
    if (pendingUserCapture) await Promise.allSettled([pendingUserCapture]);
    prisma.$transaction = originalTransaction;
    if (userTrigger) await observer.query(`DROP TRIGGER "${trigger}" ON public.users`);
    if (visitTrigger) await observer.query(`DROP TRIGGER "${trigger}" ON public.workshop_visits`);
    if (allocationTrigger) await observer.query(`DROP TRIGGER "${trigger}" ON public.allocations`);
    if (masterTrigger) await observer.query(`DROP TRIGGER "${trigger}" ON public.master_call_lists`);
    if (journalView) await observer.query('DROP VIEW public.due_shadow_change_journal');
    if (createdSchema) await observer.query(`DROP SCHEMA "${schema}" CASCADE`);
    await prisma.$disconnect();
    await observer.end();
  }
});
