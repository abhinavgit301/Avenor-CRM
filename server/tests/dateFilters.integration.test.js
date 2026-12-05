import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const databaseUrl = process.env.DATE_FILTER_TEST_DATABASE_URL;

test('date filters preserve authorized PostgreSQL list semantics', { skip: !databaseUrl, timeout: 60000 }, async (t) => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/snapshot_test_datefilter_[a-z0-9]+_test$/);
  assert.match(process.env.DATE_FILTER_TEST_CLUSTER || '', /^date_filter_[a-z0-9]+$/);
  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = 'local-disposable-date-filter-test-secret';
  process.env.WORKSHOP_TIMEZONE = 'Asia/Kolkata';
  const { prisma } = await import('../src/config/prisma.js');
  const { default: jwt } = await import('jsonwebtoken');
  const { default: app } = await import('../src/app.js');
  const { invalidateCallListCache } = await import('../src/utils/callListCache.js');
  const identity = await prisma.$queryRaw`SELECT current_setting('cluster_name') AS cluster, host(inet_server_addr()) AS address`;
  assert.equal(identity[0].cluster, process.env.DATE_FILTER_TEST_CLUSTER);
  assert.equal(identity[0].address, '127.0.0.1');
  const prefix = randomUUID();
  const id = (name) => `${prefix}-${name}`;
  const team = id('team');
  const otherTeam = id('other-team');
  const cre = id('cre');
  const otherCre = id('other-cre');
  const gm = id('gm');
  const customer = id('customer');
  const foreignCustomer = id('foreign-customer');
  const paid = id('paid');
  const free = id('free');
  const foreign = id('foreign');
  const postFree = id('post-free');
  const queue = id('queue');
  const saleDate = new Date(Date.now() - 60 * 86400000);
  await prisma.user.createMany({ data: [
    { id: cre, name: 'CRE', password: 'test', role: 'CRE', ccmId: team, freeServiceEnabled: true, warrantyEnabled: true },
    { id: otherCre, name: 'Other CRE', password: 'test', role: 'CRE', ccmId: team },
    { id: id('ccm'), name: 'CCM', password: 'test', role: 'CCM', ccmId: team, gmId: gm },
    { id: gm, name: 'GM', password: 'test', role: 'GM' },
    { id: id('admin'), name: 'Admin', password: 'test', role: 'ADMIN' },
    { id: id('free-role'), name: 'Restricted', password: 'test', role: 'FREE_SERVICE_CRE', ccmId: team },
  ] });
  await prisma.customer.createMany({ data: [
    { id: customer, customerCode: customer, fullName: 'Customer', ccmId: team },
    { id: foreignCustomer, customerCode: foreignCustomer, fullName: 'Foreign', ccmId: otherTeam },
  ] });
  await prisma.physicalVehicle.createMany({ data: [paid, free, foreign, postFree, queue].map((vehicle) => ({ id: vehicle, vin: vehicle })) });
  await prisma.vehicle.createMany({ data: [
    { id: paid, vin: paid, physicalVehicleId: paid, customerId: customer, ccmId: team },
    { id: free, vin: free, physicalVehicleId: free, customerId: customer, ccmId: team, saleDate },
    { id: foreign, vin: foreign, physicalVehicleId: foreign, customerId: foreignCustomer, ccmId: otherTeam },
    { id: postFree, vin: postFree, physicalVehicleId: postFree, customerId: customer, ccmId: team, saleDate: new Date('2016-01-15T06:00:00Z') },
    { id: queue, vin: queue, physicalVehicleId: queue, customerId: customer, ccmId: team },
  ] });
  await prisma.masterCallList.createMany({ data: [
    { id: id('master-paid'), vin: paid, vehicleId: paid, ccmId: team, ownerUserId: cre, customerName: 'Customer', mobileNumber: '0' },
    { id: id('master-free'), vin: free, vehicleId: free, ccmId: team, ownerUserId: cre, customerName: 'Customer', mobileNumber: '0' },
    { id: id('master-foreign'), vin: foreign, vehicleId: foreign, ccmId: otherTeam, customerName: 'Foreign', mobileNumber: '0' },
    { id: id('master-post-free'), vin: postFree, vehicleId: postFree, ccmId: team, ownerUserId: cre, customerName: 'Customer', mobileNumber: '0' },
    { id: id('master-duplicate'), vin: paid, vehicleId: paid, ccmId: team, customerName: 'Duplicate', mobileNumber: '0' },
  ] });
  await prisma.allocation.create({ data: { id: id('queue-allocation'), vehicleId: queue, ccmId: team, serviceType: 'SERVICE' } });
  await prisma.workshopVisit.create({ data: {
    id: id('visit'), repairOrderNo: id('ro'), normalizedRepairOrderNo: id('ro'),
    customerId: customer, vehicleId: paid, physicalVehicleId: paid, ccmId: team,
    visitDate: new Date('2019-11-15T06:00:00Z'), importedDetails: { workType: 'Paid Service' },
  } });
  await prisma.workshopVisit.create({ data: {
    id: id('foreign-visit'), repairOrderNo: id('foreign-ro'), normalizedRepairOrderNo: id('foreign-ro'),
    customerId: foreignCustomer, vehicleId: foreign, physicalVehicleId: foreign, ccmId: otherTeam,
    visitDate: new Date('2019-11-15T06:00:00Z'), importedDetails: { workType: 'Paid Service' },
  } });
  await prisma.workshopVisit.createMany({ data: ['2016-03-15', '2017-01-15', '2018-01-15'].map((day, index) => ({
    id: id(`free-visit-${index}`), repairOrderNo: id(`free-ro-${index}`), normalizedRepairOrderNo: id(`free-ro-${index}`),
    customerId: customer, vehicleId: postFree, physicalVehicleId: postFree, ccmId: team,
    visitDate: new Date(`${day}T06:00:00Z`), importedDetails: { workType: 'Free Service' },
  })) });
  const serviceRows = Array.from({ length: 115 }, (_, index) => ({
    id: id(`service-${String(index).padStart(3, '0')}`), customerId: customer, vehicleId: paid, ccmId: team,
    creId: cre, source: 'SERVICE', followUpAt: new Date('2024-11-14T18:30:00Z'), category: 'follow-up',
  }));
  await prisma.followUp.createMany({ data: [
    ...serviceRows,
    { id: id('before-boundary'), customerId: customer, vehicleId: paid, ccmId: team, source: 'SERVICE', followUpAt: new Date('2024-11-14T18:29:59Z'), category: 'follow-up' },
    { id: id('service-2025'), customerId: customer, vehicleId: paid, ccmId: team, source: 'SERVICE', followUpAt: new Date('2025-11-15T06:00:00Z'), category: 'follow-up' },
    { id: id('free-good'), customerId: customer, vehicleId: free, ccmId: team, source: 'FREE_SERVICE', followUpAt: new Date('2024-11-15T06:00:00Z'), category: 'follow-up' },
    { id: id('free-paid'), customerId: customer, vehicleId: paid, ccmId: team, source: 'FREE_SERVICE', followUpAt: new Date('2024-11-15T06:00:00Z'), category: 'follow-up' },
    { id: id('free-unlinked'), customerId: customer, ccmId: team, source: 'FREE_SERVICE', followUpAt: new Date('2024-11-15T06:00:00Z'), category: 'follow-up' },
    { id: id('warranty'), customerId: customer, vehicleId: free, ccmId: team, source: 'WARRANTY', followUpAt: new Date('2024-11-15T06:00:00Z'), category: 'follow-up' },
    { id: id('foreign-follow'), customerId: foreignCustomer, vehicleId: foreign, ccmId: otherTeam, source: 'SERVICE', followUpAt: new Date('2024-11-15T06:00:00Z'), category: 'follow-up' },
  ] });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const get = async (path, user = cre) => {
    const token = jwt.sign({ sub: user }, process.env.JWT_SECRET, { expiresIn: '10m', jwtid: randomUUID() });
    const { jti, exp } = jwt.decode(token);
    await prisma.$executeRaw`INSERT INTO "auth_sessions" ("id", "userId", "expiresAt")
      VALUES (${jti}::uuid, ${user}, to_timestamp(${exp}::double precision))`;
    const response = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  try {
    await t.test('timestamp storage and scoped recurring filters across more than one batch and page', async () => {
      const columns = await prisma.$queryRaw`SELECT data_type FROM information_schema.columns WHERE table_name = 'follow_ups' AND column_name = 'followUpAt'`;
      assert.equal(columns[0].data_type, 'timestamp without time zone');
      for (const [filters, total] of [
        ['dateYear=2024', 116], ['dateMonth=11', 117], ['dateDay=15', 116],
        ['dateYear=2024&dateMonth=11', 116], ['dateYear=2024&dateDay=15', 115],
        ['dateMonth=11&dateDay=15', 116], ['dateYear=2024&dateMonth=11&dateDay=15', 115],
      ]) {
        const first = await get(`/follow-ups?source=SERVICE&limit=50&offset=0&${filters}`);
        const last = await get(`/follow-ups?source=SERVICE&limit=50&offset=100&${filters}`);
        assert.equal(first.status, 200);
        assert.equal(first.body.total, total, filters);
        assert.equal(last.body.total, total, filters);
        assert.equal(first.headers.get('x-workshop-timezone'), 'Asia/Kolkata');
        assert.equal(first.body.followUps.some((row) => row.id === id('foreign-follow')), false);
      }
      const other = await get('/follow-ups?source=SERVICE&limit=50&dateDay=15', otherCre);
      assert.equal(other.body.total, 0);
    });
    await t.test('free eligibility, warranty contact status and source permissions remain enforced', async () => {
      const freeResult = await get('/follow-ups?source=FREE_SERVICE&limit=50&dateDay=15');
      assert.deepEqual(freeResult.body.followUps.map((row) => row.id), [id('free-good')]);
      assert.equal(freeResult.body.total, 1);
      const warranty = await get('/follow-ups?source=WARRANTY&limit=50&dateDay=15&contactStatus=Not%20contacted');
      assert.deepEqual(warranty.body.followUps.map((row) => row.id), [id('warranty')]);
      assert.equal(warranty.body.total, 1);
      assert.equal((await get('/follow-ups?source=WARRANTY&limit=50&dateDay=15', otherCre)).status, 403);
      assert.equal((await get('/follow-ups?source=SERVICE&limit=50&dateDay=15', id('free-role'))).status, 403);
    });
    await t.test('master matches lifecycle due date and retains null dates only without restrictions', async () => {
      for (const flag of ['false', 'true']) {
        process.env.MASTER_CALL_LIST_SQL_ENABLED = flag;
        invalidateCallListCache();
        const result = await get('/call-list?limit=50&dateYear=2020&dateMonth=11&dateDay=15');
        assert.equal(result.status, 200);
        assert.deepEqual(result.body.records.map((row) => row.id), [id('master-paid')]);
        assert.equal(result.body.total, 1);
      }
      const none = await get('/call-list?limit=50&dateMonth=4&dateDay=31');
      assert.equal(none.body.total, 0);
      const all = await get('/call-list?limit=50');
      assert.equal(all.body.total, 3);
      const postFreeResult = await get('/call-list?limit=50&dateYear=2019&dateDay=15');
      assert.deepEqual(postFreeResult.body.records.map((row) => row.id), [id('master-post-free')]);
      const ccmAll = await get('/call-list?limit=50', id('ccm'));
      assert.equal(ccmAll.body.total, 4);
      assert.ok(ccmAll.body.records.some((row) => row.id === `allocation:${id('queue-allocation')}`));
      const ccmFiltered = await get('/call-list?limit=50&dateYear=2020&dateDay=15', id('ccm'));
      assert.deepEqual(ccmFiltered.body.records.map((row) => row.id), [id('master-paid')]);
      const gmFiltered = await get('/call-list?limit=50&dateYear=2020&dateDay=15', gm);
      assert.deepEqual(gmFiltered.body.records.map((row) => row.id), [id('master-paid')]);
      const adminFiltered = await get('/call-list?limit=50&dateYear=2020&dateDay=15', id('admin'));
      assert.equal(adminFiltered.body.total, 2);
      assert.equal((await get('/call-list?limit=50&dateDay=15', id('free-role'))).status, 403);
      assert.equal((await get(`/call-list?limit=50&ccmId=${encodeURIComponent(otherTeam)}&dateDay=15`, gm)).status, 403);
    });
    await t.test('invalid and impossible component combinations are handled explicitly', async () => {
      for (const query of ['dateDay=2&dateDay=3', 'dateMonth=13', 'dateYear=99', 'dateDay=1.5']) {
        assert.equal((await get(`/follow-ups?source=SERVICE&limit=50&${query}`)).status, 400, query);
        assert.equal((await get(`/call-list?limit=50&${query}`)).status, 400, query);
      }
      for (const query of ['dateMonth=4&dateDay=31', 'dateYear=2025&dateMonth=2&dateDay=29']) {
        const result = await get(`/follow-ups?source=SERVICE&limit=50&${query}`);
        assert.equal(result.status, 200);
        assert.equal(result.body.total, 0);
      }
    });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await prisma.$disconnect();
  }
});
