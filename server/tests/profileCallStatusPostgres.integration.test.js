import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';

const port = process.env.DEACTIVATION_LAB_PORT;
const cluster = process.env.DEACTIVATION_LAB_CLUSTER;
const directory = process.env.DEACTIVATION_LAB_DATA;
const adminPassword = process.env.DEACTIVATION_LAB_ADMIN_PASSWORD;
const enabled = Boolean(port && cluster && directory && adminPassword);

test('profile calls synchronize authorized lists on isolated PostgreSQL', { skip: !enabled, timeout: 120000 }, async () => {
  assert.match(cluster, /^avenor_deactivation_[0-9a-f]{32}$/);
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, port);
  assert.equal(url.username, 'avenor_deactivation_runner');
  assert.equal(url.pathname, '/avenor_deactivation_clean_test');
  const admin = new pg.Client({ host: '127.0.0.1', port: Number(port), database: 'avenor_deactivation_clean_test',
    user: 'avenor_lab_admin', password: adminPassword, ssl: false });
  await admin.connect();
  const { rows: [identity] } = await admin.query(`SELECT current_database() AS database,
    current_setting('cluster_name') AS cluster, current_setting('data_directory') AS directory,
    host(inet_server_addr()) AS address, inet_server_port() AS port`);
  assert.equal(identity.database, 'avenor_deactivation_clean_test');
  assert.equal(identity.cluster, cluster);
  assert.equal(path.resolve(identity.directory).toLowerCase(), path.resolve(directory).toLowerCase());
  assert.equal(identity.address, '127.0.0.1');
  assert.equal(identity.port, Number(port));
  process.env.SERVICE_CONTACT_STATUS_ENABLED = 'true';
  process.env.PERFORMANCE_AGGREGATES_ENABLED = 'false';
  process.env.PERFORMANCE_AGGREGATES_MAINTAIN = 'false';
  const [{ prisma }, { createCallLog, listFollowUps }, { getFreeServiceList, getWarrantyList }, { getCallList, getDueCallList, loadCallListRecords, creDueWhere }, { workshopToday }, { createAppointment }] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/controllers/callWorkflowController.js'),
    import('../src/controllers/serviceListsController.js'), import('../src/controllers/recordsController.js'),
    import('../src/utils/workshopTime.js'), import('../src/controllers/appointmentController.js'),
  ]);
  const response = () => ({
    locals: {}, statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  const invoke = async (handler, user, query = {}, body = {}) => {
    const res = response();
    await handler({ user, query, body }, res);
    return res;
  };
  const cre = { id: 'profile-cre', role: 'CRE', ccmId: 'profile-team', freeServiceEnabled: true, warrantyEnabled: true };
  const ccm = { id: 'profile-ccm', role: 'CCM', ccmId: cre.ccmId };
  const other = { id: 'profile-other', role: 'CRE', ccmId: 'other-team', freeServiceEnabled: true, warrantyEnabled: true };
  const today = workshopToday();
  const dateMonthsAgo = (months) => new Date(today.getFullYear(), today.getMonth() - months, 1, 12);
  try {
    for (const user of [cre, ccm, other]) {
      await prisma.user.create({ data: { ...user, name: user.id, username: user.id, password: 'synthetic' } });
    }
    const customer = await prisma.customer.create({ data: {
      id: 'profile-customer', customerCode: 'profile-customer', fullName: 'Profile Synthetic', ccmId: cre.ccmId,
    } });
    async function vehicle(id, months, paidVisitMonths = null) {
      const vin = `PROFILE-${id}`;
      const physical = await prisma.physicalVehicle.create({ data: { vin } });
      const item = await prisma.vehicle.create({ data: {
        id: `profile-${id}`, vin, physicalVehicleId: physical.id, customerId: customer.id,
        ccmId: cre.ccmId, saleDate: dateMonthsAgo(months),
      } });
      await prisma.masterCallList.create({ data: {
        id: `profile-master-${id}`, customerName: customer.fullName, mobileNumber: '0000000000',
        vin, ccmId: cre.ccmId, ownerUserId: cre.id, vehicleId: item.id,
      } });
      if (paidVisitMonths !== null) await prisma.workshopVisit.create({ data: {
        repairOrderNo: `profile-ro-${id}`, normalizedRepairOrderNo: `PROFILE-RO-${id}`,
        customerId: customer.id, vehicleId: item.id, physicalVehicleId: physical.id, ccmId: cre.ccmId,
        visitDate: dateMonthsAgo(paidVisitMonths), importedDetails: { workType: 'Paid Service' },
      } });
      return item;
    }
    const free = await vehicle('free', 2);
    const warranty = await vehicle('warranty', 35);
    const sixMonth = await vehicle('six', 48, 6);
    const oneYear = await vehicle('year', 48, 12);
    const call = (item, outcome = 'CONTACTED', extra = {}) => invoke(createCallLog, cre, {}, {
      customerId: customer.id, vehicleId: item.id, callSource: 'SERVICE', callOrigin: 'PROFILE', outcome, ...extra,
    });

    const freeCall = await call(free);
    assert.equal(freeCall.statusCode, 201);
    assert.equal(freeCall.body.callLog.callOrigin, 'PROFILE');
    assert.equal(freeCall.body.callLog.callSource, 'SERVICE');
    const milestoneId = freeCall.body.callLog.milestoneId;
    assert.ok(milestoneId);
    const unauthorized = await invoke(createCallLog, other, {}, {
      customerId: customer.id, vehicleId: free.id, outcome: 'CONTACTED', callOrigin: 'PROFILE',
    });
    assert.equal(unauthorized.statusCode, 404);
    for (const item of [warranty, sixMonth, oneYear]) assert.equal((await call(item)).statusCode, 201);
    assert.equal(await prisma.callLog.count({ where: { customerId: customer.id } }), 4);

    for (const [item, window] of [[sixMonth, '6m'], [oneYear, '1y']]) {
      const master = await invoke(getCallList, cre, { search: item.vin, limit: '50', offset: '0' });
      assert.equal(master.body.records[0].status, 'contacted');
      const due = await invoke(getDueCallList, cre, { search: item.vin, window, limit: '50', offset: '0' });
      assert.equal(due.body.records[0].status, 'contacted');
    }
    const freeList = await invoke(getFreeServiceList, cre, { search: free.vin, limit: '50', offset: '0' });
    assert.equal(freeList.body.records.find((row) => row.milestoneId === milestoneId)?.callStatus, 'Called');
    const warrantyList = await invoke(getWarrantyList, cre, { search: warranty.vin, limit: '50', offset: '0' });
    assert.equal(warrantyList.body.records[0].contactStatus, 'Contacted');
    assert.equal(warrantyList.body.records[0].lastCall.outcome, 'CONTACTED');

    const followUpAt = new Date(Date.now() + 86400000);
    for (const [id, item, source, milestone] of [
      ['service', sixMonth, 'SERVICE', null], ['free', free, 'FREE_SERVICE', milestoneId],
      ['warranty', warranty, 'WARRANTY', null],
    ]) await prisma.followUp.create({ data: {
      id: `profile-follow-${id}`, customerId: customer.id, vehicleId: item.id, ccmId: cre.ccmId,
      creId: cre.id, source, milestoneId: milestone, followUpAt, category: 'synthetic',
    } });
    for (const [source, id] of [['SERVICE', 'service'], ['FREE_SERVICE', 'free'], ['WARRANTY', 'warranty']]) {
      const result = await invoke(listFollowUps, cre, { source, search: `profile-follow-${id}`, limit: '50', offset: '0' });
      const row = result.body.followUps[0];
      assert.ok(row, source);
      if (source === 'SERVICE') assert.equal(row.serviceRecord.status, 'contacted');
      if (source === 'FREE_SERVICE') assert.equal(row.callStatus, 'Called');
      if (source === 'WARRANTY') assert.equal(row.contactStatus, 'Contacted');
    }
    const freeAgain = await call(free, 'NO_RESPONSE');
    assert.equal(freeAgain.statusCode, 201);
    const followUp = await prisma.followUp.findUniqueOrThrow({ where: { id: 'profile-follow-free' } });
    assert.equal(followUp.status, 'pending');
    const freeAfter = await invoke(listFollowUps, cre, { source: 'FREE_SERVICE', search: 'profile-follow-free', limit: '50', offset: '0' });
    assert.equal(freeAfter.body.followUps[0].callStatus, 'Called');
    assert.equal(freeAfter.body.followUps[0].lastCall.outcome, 'NO_RESPONSE');
    const otherTeam = await invoke(listFollowUps, other, { source: 'FREE_SERVICE', limit: '50', offset: '0' });
    assert.equal(otherTeam.body.followUps.length, 0);
    const ccmList = await invoke(listFollowUps, ccm, { source: 'WARRANTY', search: 'profile-follow-warranty', limit: '50', offset: '0' });
    assert.equal(ccmList.body.followUps[0].contactStatus, 'Contacted');

    for (const [outcome, status] of [
      ['CONTACTED', 'Called'], ['NOT_INTERESTED', 'Called'], ['OTHER', 'Called'],
      ['ALREADY_SERVICED', 'Contacted'], ['APPOINTMENT_SET', 'Appointment'],
      ['CALLBACK', 'Follow-up'], ['FOLLOW_UP_LATER', 'Follow-up'],
      ['NO_RESPONSE', 'Follow-up'], ['WRONG_NUMBER', 'Follow-up'],
    ]) {
      const extra = ['CALLBACK', 'FOLLOW_UP_LATER'].includes(outcome) ? { followUpAt: followUpAt.toISOString() } : {};
      assert.equal((await call(free, outcome, extra)).statusCode, 201, outcome);
      const result = await invoke(listFollowUps, cre, { source: 'FREE_SERVICE', search: 'profile-follow-free', limit: '50', offset: '0' });
      assert.equal(result.body.followUps[0].callStatus, status, outcome);
      const source = await invoke(getFreeServiceList, cre, { search: free.vin, limit: '50', offset: '0' });
      assert.equal(source.body.records.find((row) => row.milestoneId === milestoneId)?.callStatus, status, `Free Service ${outcome}`);
    }

    for (const [outcome, status] of [
      ['CONTACTED', 'contacted'], ['NOT_INTERESTED', 'contacted'], ['OTHER', 'contacted'],
      ['ALREADY_SERVICED', 'serviced'], ['APPOINTMENT_SET', 'serviced'],
      ['CALLBACK', 'follow-up'], ['FOLLOW_UP_LATER', 'follow-up'],
      ['NO_RESPONSE', 'follow-up'], ['WRONG_NUMBER', 'follow-up'],
    ]) {
      const extra = ['CALLBACK', 'FOLLOW_UP_LATER'].includes(outcome) ? { followUpAt: followUpAt.toISOString() } : {};
      for (const [item, window] of [[sixMonth, '6m'], [oneYear, '1y']]) {
        assert.equal((await call(item, outcome, extra)).statusCode, 201, `${window} ${outcome}`);
        const master = await invoke(getCallList, cre, { search: item.vin, limit: '50', offset: '0' });
        const due = await invoke(getDueCallList, cre, { search: item.vin, window, limit: '50', offset: '0' });
        assert.equal(master.body.records[0].status, status, `Master ${window} ${outcome}`);
        assert.equal(due.body.records[0].status, status, `${window} ${outcome}`);
        const id = `profile-loop-${window}-${outcome}`;
        await prisma.followUp.create({ data: {
          id, customerId: customer.id, vehicleId: item.id, ccmId: cre.ccmId, creId: cre.id,
          source: 'SERVICE', followUpAt, category: 'synthetic',
        } });
        const service = await invoke(listFollowUps, cre, { source: 'SERVICE', search: id, limit: '50', offset: '0' });
        assert.equal(service.body.followUps[0].serviceRecord.status, status, `Service follow-up ${window} ${outcome}`);
      }
      assert.equal((await call(warranty, outcome, extra)).statusCode, 201, `Warranty ${outcome}`);
      const warrantyRow = await invoke(getWarrantyList, cre, { search: warranty.vin, limit: '50', offset: '0' });
      const warrantyFollow = await invoke(listFollowUps, cre, { source: 'WARRANTY', search: 'profile-follow-warranty', limit: '50', offset: '0' });
      assert.equal(warrantyRow.body.records[0].contactStatus, 'Contacted', `Warranty ${outcome}`);
      assert.equal(warrantyFollow.body.followUps[0].contactStatus, 'Contacted', `Warranty follow-up ${outcome}`);
      assert.equal(warrantyFollow.body.followUps[0].lastCall.outcome, outcome);
    }

    await prisma.followUp.createMany({ data: Array.from({ length: 51 }, (_, index) => ({
      id: `profile-page-${String(index).padStart(2, '0')}`,
      customerId: customer.id, vehicleId: free.id, ccmId: cre.ccmId, creId: cre.id,
      source: 'FREE_SERVICE', milestoneId, followUpAt, category: 'synthetic',
    })) });
    const secondPage = await invoke(listFollowUps, cre, { source: 'FREE_SERVICE', search: 'profile-page-', limit: '50', offset: '50' });
    assert.equal(secondPage.body.total, 51);
    assert.equal(secondPage.body.followUps.length, 1);
    assert.equal(secondPage.body.followUps[0].callStatus, 'Follow-up');
    assert.equal(secondPage.body.followUps[0].lastCall.outcome, 'WRONG_NUMBER');

    const historicalVehicle = await vehicle('historical', 35);
    const historical = await invoke(createCallLog, cre, {}, {
      customerId: customer.id, vehicleId: historicalVehicle.id, outcome: 'CONTACTED', callSource: 'SERVICE',
    });
    assert.equal(historical.statusCode, 201);
    assert.equal(historical.body.callLog.callOrigin, null);
    const historicalList = await invoke(getWarrantyList, cre, { search: historicalVehicle.vin, limit: '50', offset: '0' });
    assert.equal(historicalList.body.records[0].contactStatus, 'Not contacted');
    assert.equal(historicalList.body.records[0].lastCall, null);

    const importedSaleVehicle = await vehicle('imported-sale', 35);
    await prisma.vehicle.update({ where: { id: importedSaleVehicle.id }, data: { saleDate: null } });
    await prisma.workshopVisit.create({ data: {
      repairOrderNo: 'profile-imported-sale', normalizedRepairOrderNo: 'PROFILE-IMPORTED-SALE',
      customerId: customer.id, vehicleId: importedSaleVehicle.id, physicalVehicleId: importedSaleVehicle.physicalVehicleId,
      ccmId: cre.ccmId, visitDate: dateMonthsAgo(30), importedDetails: { saleDate: importedSaleVehicle.saleDate.toISOString() },
    } });
    assert.equal((await call(importedSaleVehicle)).statusCode, 201);
    await prisma.followUp.create({ data: {
      id: 'profile-imported-sale-follow', customerId: customer.id, vehicleId: importedSaleVehicle.id,
      ccmId: cre.ccmId, creId: cre.id, source: 'WARRANTY', followUpAt, category: 'synthetic',
    } });
    const importedFollowUp = await invoke(listFollowUps, cre, { source: 'WARRANTY', search: 'profile-imported-sale-follow', limit: '50', offset: '0' });
    assert.ok(importedFollowUp.body.followUps[0].vehicle.saleDate);
    assert.equal(importedFollowUp.body.followUps[0].contactStatus, 'Contacted');

    const firstMilestone = await prisma.freeServiceMilestone.findUniqueOrThrow({ where: { id: milestoneId } });
    const secondMilestone = await prisma.freeServiceMilestone.update({
      where: { vehicleId_milestone: { vehicleId: free.id, milestone: 2 } },
      data: { dueDate: firstMilestone.dueDate },
    });
    await prisma.followUp.create({ data: {
      id: 'profile-follow-second', customerId: customer.id, vehicleId: free.id, ccmId: cre.ccmId,
      creId: cre.id, source: 'FREE_SERVICE', milestoneId: secondMilestone.id, followUpAt, category: 'synthetic',
    } });
    const second = await invoke(listFollowUps, cre, { source: 'FREE_SERVICE', search: 'profile-follow-second', limit: '50', offset: '0' });
    assert.equal(second.body.followUps[0].callStatus, 'Not contacted');
    const countBeforeAmbiguous = await prisma.callLog.count({ where: { vehicleId: free.id } });
    const ambiguous = await call(free);
    assert.equal(ambiguous.statusCode, 409);
    assert.equal(await prisma.callLog.count({ where: { vehicleId: free.id } }), countBeforeAmbiguous);

    const reassigned = { id: 'profile-reassigned', role: 'CRE', ccmId: cre.ccmId, freeServiceEnabled: true, warrantyEnabled: true };
    await prisma.user.create({ data: { ...reassigned, name: reassigned.id, username: reassigned.id, password: 'synthetic' } });
    const notAssigned = await invoke(listFollowUps, reassigned, { source: 'WARRANTY', search: 'profile-follow-warranty', limit: '50', offset: '0' });
    assert.equal(notAssigned.body.followUps.length, 0);
    await prisma.masterCallList.update({ where: { id: 'profile-master-warranty' }, data: { ownerUserId: reassigned.id } });
    const previousCre = await invoke(listFollowUps, cre, { source: 'WARRANTY', search: 'profile-follow-warranty', limit: '50', offset: '0' });
    assert.equal(previousCre.body.followUps.length, 0);
    const newCre = await invoke(listFollowUps, reassigned, { source: 'WARRANTY', search: 'profile-follow-warranty', limit: '50', offset: '0' });
    assert.equal(newCre.body.followUps[0].contactStatus, 'Contacted');
    assert.equal(newCre.body.followUps[0].lastCall.outcome, 'WRONG_NUMBER');
    const ccmCall = await invoke(createCallLog, ccm, {}, {
      customerId: customer.id, vehicleId: warranty.id, callSource: 'SERVICE', callOrigin: 'PROFILE', outcome: 'OTHER',
    });
    assert.equal(ccmCall.statusCode, 201);
    const afterCcm = await invoke(listFollowUps, reassigned, { source: 'WARRANTY', search: 'profile-follow-warranty', limit: '50', offset: '0' });
    assert.equal(afterCcm.body.followUps[0].lastCall.outcome, 'OTHER');

    process.env.SERVICE_CONTACT_STATUS_ENABLED = 'false';
    const flagOffVehicle = await vehicle('flag-off', 48, 6);
    assert.equal((await call(flagOffVehicle)).statusCode, 201);
    const flagOffMaster = await invoke(getCallList, cre, { search: flagOffVehicle.vin, limit: '50', offset: '0' });
    assert.equal(flagOffMaster.body.records[0].status, 'contacted');
    const flagOffDue = await invoke(getDueCallList, cre, { search: flagOffVehicle.vin, window: '6m', limit: '50', offset: '0' });
    assert.equal(flagOffDue.body.records[0].status, 'contacted');
    const flagOffStored = await prisma.vehicle.findUniqueOrThrow({ where: { id: flagOffVehicle.id } });
    assert.equal(flagOffStored.serviceContactStatus, null);
    assert.equal(flagOffStored.profileServiceContactStatus, 'contacted');
    const reportingRecords = await loadCallListRecords({
      AND: [creDueWhere(cre.id, cre.ccmId), { vehicleId: flagOffVehicle.id }],
    }, new Date(), cre, { includeUpcomingAppointments: false });
    assert.equal(reportingRecords[0].status, 'pending');
    await prisma.vehicle.update({ where: { id: flagOffVehicle.id }, data: { profileServiceStatusCohort: '6m:2000-01' } });
    const oldCohort = await invoke(getDueCallList, cre, { search: flagOffVehicle.vin, window: '6m', limit: '50', offset: '0' });
    assert.equal(oldCohort.body.records[0].status, 'pending');
    await prisma.vehicle.update({ where: { id: flagOffVehicle.id }, data: { profileServiceStatusCohort: flagOffStored.profileServiceStatusCohort } });
    const flagOffYearVehicle = await vehicle('year-flag', 48, 12);
    assert.equal((await call(flagOffYearVehicle)).statusCode, 201);
    const flagOffYear = await invoke(getDueCallList, cre, { search: flagOffYearVehicle.vin, window: '1y', limit: '50', offset: '0' });
    assert.equal(flagOffYear.body.records[0].status, 'contacted');
    await prisma.followUp.create({ data: {
      id: 'profile-flag-follow', customerId: customer.id, vehicleId: flagOffVehicle.id, ccmId: cre.ccmId,
      creId: cre.id, source: 'SERVICE', followUpAt, category: 'synthetic',
    } });
    const rescheduledAt = new Date(Date.now() + 2 * 86400000);
    assert.equal((await call(flagOffVehicle, 'FOLLOW_UP_LATER', { followUpAt: rescheduledAt.toISOString() })).statusCode, 201);
    const rescheduled = await prisma.followUp.findUniqueOrThrow({ where: { id: 'profile-flag-follow' } });
    assert.equal(rescheduled.status, 'pending');
    assert.equal(rescheduled.followUpAt.getTime(), rescheduledAt.getTime());
    const serviceFollowUp = await invoke(listFollowUps, cre, { source: 'SERVICE', search: 'profile-flag-follow', limit: '50', offset: '0' });
    assert.equal(serviceFollowUp.body.followUps[0].serviceRecord.status, 'follow-up');
    for (const outcome of ['NO_RESPONSE', 'WRONG_NUMBER']) {
      assert.equal((await call(flagOffVehicle, outcome)).statusCode, 201);
      const current = await invoke(getCallList, cre, { search: flagOffVehicle.vin, limit: '50', offset: '0' });
      assert.equal(current.body.records[0].status, 'follow-up', outcome);
    }
    assert.equal((await prisma.followUp.findUniqueOrThrow({ where: { id: 'profile-flag-follow' } })).status, 'completed');
    const appointmentCall = await call(flagOffVehicle, 'APPOINTMENT_SET');
    assert.equal(appointmentCall.statusCode, 201);
    const invalidBooking = await invoke(createAppointment, cre, {}, {
      customerId: customer.id, vehicleId: flagOffVehicle.id, serviceCallId: appointmentCall.body.callLog.id,
      scheduledAt: new Date(Date.now() - 86400000).toISOString(),
    });
    assert.equal(invalidBooking.statusCode, 400);
    const afterFailure = await invoke(getDueCallList, cre, { search: flagOffVehicle.vin, window: '6m', limit: '50', offset: '0' });
    assert.equal(afterFailure.body.records[0].status, 'follow-up');
    const booking = await invoke(createAppointment, cre, {}, {
      customerId: customer.id, vehicleId: flagOffVehicle.id, serviceCallId: appointmentCall.body.callLog.id,
      scheduledAt: rescheduledAt.toISOString(),
    });
    assert.equal(booking.statusCode, 201);
    const afterBooking = await invoke(getDueCallList, cre, { search: flagOffVehicle.vin, window: '6m', limit: '50', offset: '0' });
    assert.equal(afterBooking.body.records[0].status, 'appointment');
  } finally {
    await prisma.$disconnect();
    await admin.end();
  }
});
