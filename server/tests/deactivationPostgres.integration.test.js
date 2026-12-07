import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import jwt from 'jsonwebtoken';

const port = process.env.DEACTIVATION_LAB_PORT;
const cluster = process.env.DEACTIVATION_LAB_CLUSTER;
const directory = process.env.DEACTIVATION_LAB_DATA;
const adminPassword = process.env.DEACTIVATION_LAB_ADMIN_PASSWORD;
const enabled = Boolean(port && cluster && directory && adminPassword);

test('deactivation APIs preserve state under PostgreSQL concurrency', { skip: !enabled, timeout: 120000 }, async (t) => {
  assert.match(cluster, /^avenor_deactivation_[0-9a-f]{32}$/);
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, port);
  assert.equal(url.username, 'avenor_deactivation_runner');
  assert.equal(url.pathname, '/avenor_deactivation_clean_test');
  assert.equal(url.search, '');
  const admin = new pg.Client({ host: '127.0.0.1', port: Number(port), database: 'avenor_deactivation_clean_test',
    user: 'avenor_lab_admin', password: adminPassword, ssl: false });
  await admin.connect();
  const { rows: [identity] } = await admin.query(`SELECT current_database() AS database,
    current_setting('cluster_name') AS cluster, current_setting('data_directory') AS directory,
    host(inet_server_addr()) AS address, inet_server_port() AS port, current_setting('server_version_num')::int AS version`);
  assert.equal(identity.database, 'avenor_deactivation_clean_test');
  assert.equal(identity.cluster, cluster);
  assert.equal(path.resolve(identity.directory).toLowerCase(), path.resolve(directory).toLowerCase());
  assert.equal(identity.address, '127.0.0.1');
  assert.equal(identity.port, Number(port));
  assert.ok(identity.version >= 180000 && identity.version < 190000);
  process.env.JWT_SECRET = 'synthetic-only-deactivation-test-secret-at-least-32-characters';
  process.env.DEACTIVATION_APPROVAL_ENABLED = 'true';
  process.env.AUTH_CACHE_TTL_SECONDS = '0';
  process.env.PERFORMANCE_AGGREGATES_ENABLED = 'false';
  process.env.PERFORMANCE_AGGREGATES_MAINTAIN = 'false';
  let vite;
  let frontend;
  const http = createHttpServer();
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${http.address().port}/api/v1`;
  if (process.env.DATE_FILTER_BROWSER_EXECUTABLE) {
    const clientRoot = fileURLToPath(new URL('../../client/', import.meta.url));
    const viteModule = pathToFileURL(path.join(clientRoot, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href;
    const { createServer } = await import(viteModule);
    vite = await createServer({
      root: clientRoot,
      define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('/api/v1') },
      server: { host: '127.0.0.1', port: 0, proxy: { '/api/v1': origin.replace('/api/v1', '') } },
    });
    await vite.listen();
    frontend = `http://127.0.0.1:${vite.httpServer.address().port}`;
    process.env.CORS_ALLOWED_ORIGINS = frontend;
  }
  const [{ default: app }, { prisma }, { createToken }, { createAuthSession }] = await Promise.all([
    import('../src/app.js'), import('../src/config/prisma.js'), import('../src/controllers/authController.js'),
    import('../src/utils/authSessions.js'),
  ]);
  http.on('request', app);
  const users = [
    { id: 'cre-a', role: 'CRE', ccmId: 'team-a' }, { id: 'cre-other', role: 'CRE', ccmId: 'team-a' },
    { id: 'ccm-a', role: 'CCM', ccmId: 'team-a' }, { id: 'ccm-a2', role: 'CCM', ccmId: 'team-a' },
    { id: 'ccm-b', role: 'CCM', ccmId: 'team-b' }, { id: 'gm', role: 'GM', ccmId: null },
    { id: 'admin', role: 'ADMIN', ccmId: null },
  ];
  const tokens = {};
  const request = async (user, method, route, body) => {
    const response = await fetch(`${origin}${route}`, {
      method, headers: { authorization: `Bearer ${tokens[user]}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  let serial = 0;
  async function vehicle() {
    const n = ++serial;
    const customer = await prisma.customer.create({ data: {
      id: `customer-${n}`, customerCode: `code-${n}`, fullName: `Synthetic Customer ${n}`, ccmId: 'team-a',
    } });
    const physical = await prisma.physicalVehicle.create({ data: { id: `physical-${n}`, vin: `VAN${String(n).padStart(10, '0')}` } });
    const item = await prisma.vehicle.create({ data: {
      id: `vehicle-${n}`, vin: physical.vin, physicalVehicleId: physical.id, customerId: customer.id,
      ccmId: 'team-a', registrationNumber: `REG-${n}`, saleDate: new Date('2024-01-01T00:00:00Z'),
    } });
    await prisma.masterCallList.create({ data: {
      id: `master-${n}`, customerName: customer.fullName, mobileNumber: '0000000000',
      vin: physical.vin, registrationNumber: item.registrationNumber, ccmId: 'team-a',
      ownerUserId: 'cre-a', vehicleId: item.id,
    } });
    return { item, physical, customer };
  }
  async function submit(item) {
    const result = await request('cre-a', 'POST', '/deactivation-tickets', { vehicleId: item.id, reason: 'CAR_SOLD' });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.ticket;
  }
  const decide = (user, id, decision, rejectionRemarks = 'Not verified') =>
    request(user, 'POST', `/deactivation-tickets/${id}/decision`, { decision, rejectionRemarks });

  try {
    for (const user of users) {
      await prisma.user.create({ data: { ...user, name: user.id, username: user.id, password: 'synthetic' } });
      const token = createToken(user, randomUUID());
      await createAuthSession(jwt.decode(token));
      tokens[user.id] = token;
    }

    await t.test('submission, unread, role isolation, rejection and linked resubmission', async () => {
      const { item } = await vehicle();
      const ticket = await submit(item);
      assert.equal((await request('cre-a', 'POST', '/deactivation-tickets', { vehicleId: item.id, reason: 'CAR_SOLD' })).status, 409);
      await assert.rejects(admin.query(`INSERT INTO vehicle_deactivation_tickets
        (id, "vehicleId", "physicalVehicleId", "customerId", "vinSnapshot", "customerNameSnapshot",
         "createdById", "createdByNameSnapshot", "submittedCcmId", reason, "updatedAt")
        SELECT 'duplicate-pending', "vehicleId", "physicalVehicleId", "customerId", "vinSnapshot", "customerNameSnapshot",
          "createdById", "createdByNameSnapshot", "submittedCcmId", reason, now()
        FROM vehicle_deactivation_tickets WHERE id = $1`, [ticket.id]), (error) => error.code === '23505');
      assert.equal((await prisma.vehicle.findUnique({ where: { id: item.id } })).status, 'ACTIVE');
      assert.equal((await request('ccm-a', 'GET', '/deactivation-tickets/unread')).body.unread, true);
      assert.equal((await request('ccm-b', 'GET', '/deactivation-tickets/unread')).body.unread, false);
      await request('ccm-a', 'POST', '/deactivation-tickets/read');
      assert.equal((await request('ccm-a', 'GET', '/deactivation-tickets/unread')).body.unread, false);
      assert.equal((await request('admin', 'GET', '/deactivation-tickets')).status, 403);
      assert.equal((await request('cre-other', 'GET', `/deactivation-tickets/${ticket.id}`)).status, 404);
      assert.equal((await decide('ccm-b', ticket.id, 'REJECTED')).status, 404);
      assert.equal((await decide('gm', ticket.id, 'REJECTED')).status, 403);
      assert.equal((await decide('ccm-a', ticket.id, 'REJECTED', '')).status, 400);
      assert.equal((await decide('ccm-a', ticket.id, 'REJECTED', 'Incorrect sale')).status, 200);
      const resubmitted = await request('cre-a', 'POST', `/deactivation-tickets/${ticket.id}/resubmit`, {
        vehicleId: item.id, reason: 'OTHER', remarks: 'Corrected request',
      });
      assert.equal(resubmitted.status, 201);
      assert.notEqual(resubmitted.body.ticket.id, ticket.id);
      assert.equal(resubmitted.body.ticket.previousTicketId, ticket.id);
      assert.equal((await request('ccm-a', 'GET', '/deactivation-tickets/unread')).body.unread, true);
      assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: ticket.id } })).rejectionRemarks, 'Incorrect sale');
    });

    await t.test('concurrent CRE requests create only one pending ticket', async () => {
      const { item, physical } = await vehicle();
      await prisma.allocation.create({ data: {
        id: `other-creator-${serial}`, vehicleId: item.id, ccmId: 'team-a', creId: 'cre-other', serviceType: 'Paid',
      } });
      const body = { vehicleId: item.id, reason: 'CAR_SOLD' };
      const results = await Promise.all([
        request('cre-a', 'POST', '/deactivation-tickets', body),
        request('cre-other', 'POST', '/deactivation-tickets', body),
      ]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
      const tickets = await prisma.vehicleDeactivationTicket.findMany({ where: { physicalVehicleId: physical.id } });
      assert.equal(tickets.length, 1);
      assert.equal(tickets[0].status, 'PENDING');
      assert.equal(await prisma.auditLog.count({ where: { entityId: tickets[0].id, action: 'DEACTIVATION_SUBMITTED' } }), 1);
      assert.equal((await prisma.vehicle.findUnique({ where: { id: item.id } })).status, 'ACTIVE');
    });

    await t.test('each concurrent decision race commits exactly one audited decision', async () => {
      for (const decisions of [['ACCEPTED', 'ACCEPTED'], ['REJECTED', 'REJECTED'], ['ACCEPTED', 'REJECTED']]) {
        const { item, physical } = await vehicle();
        const ticket = await submit(item);
        const results = await Promise.all([decide('ccm-a', ticket.id, decisions[0]), decide('ccm-a2', ticket.id, decisions[1])]);
        assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
        const committed = await prisma.vehicleDeactivationTicket.findUnique({ where: { id: ticket.id } });
        const winner = results.find(({ status }) => status === 200).body.ticket.status;
        assert.equal(committed.status, winner);
        const events = await prisma.auditLog.findMany({ where: { entityId: ticket.id, action: { in: ['DEACTIVATION_ACCEPTED', 'DEACTIVATION_REJECTED'] } } });
        assert.equal(events.length, 1);
        const vehicleAfter = await prisma.vehicle.findUnique({ where: { id: item.id } });
        const physicalAfter = await prisma.physicalVehicle.findUnique({ where: { id: physical.id } });
        assert.equal(vehicleAfter.status, winner === 'ACCEPTED' ? 'INACTIVE' : 'ACTIVE');
        assert.equal(Boolean(physicalAfter.deactivatedAt), winner === 'ACCEPTED');
        assert.equal((await decide('ccm-a', ticket.id, winner)).status, 409);
      }
    });

    await t.test('approval remains disabled unless explicitly enabled', async () => {
      const { item } = await vehicle();
      const ticket = await submit(item);
      delete process.env.DEACTIVATION_APPROVAL_ENABLED;
      try {
        assert.equal((await decide('ccm-a', ticket.id, 'ACCEPTED')).status, 503);
        assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: ticket.id } })).status, 'PENDING');
      } finally {
        process.env.DEACTIVATION_APPROVAL_ENABLED = 'true';
      }
      assert.equal((await decide('ccm-a', ticket.id, 'ACCEPTED')).status, 200);
    });

    await t.test('a failure during audit rolls back the ticket and vehicle atomically', async () => {
      const { item, physical } = await vehicle();
      const ticket = await submit(item);
      await admin.query(`CREATE FUNCTION deactivation_test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action IN ('DEACTIVATION_ACCEPTED', 'DEACTIVATION_REJECTED') THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`);
      await admin.query('CREATE TRIGGER deactivation_test_fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION deactivation_test_fail_audit()');
      try {
        for (const decision of ['ACCEPTED', 'REJECTED']) {
          assert.equal((await decide('ccm-a', ticket.id, decision)).status, 500);
          assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: ticket.id } })).status, 'PENDING');
          assert.equal((await prisma.vehicle.findUnique({ where: { id: item.id } })).status, 'ACTIVE');
          assert.equal((await prisma.physicalVehicle.findUnique({ where: { id: physical.id } })).deactivatedAt, null);
        }
      } finally {
        await admin.query('DROP TRIGGER deactivation_test_fail_audit ON audit_logs');
        await admin.query('DROP FUNCTION deactivation_test_fail_audit()');
      }
    });

    await t.test('approval excludes the physical VIN while retaining records and history', async () => {
      const { item, physical, customer } = await vehicle();
      const peer = await prisma.vehicle.create({ data: {
        id: `peer-${serial}`, vin: physical.vin, physicalVehicleId: physical.id, customerId: customer.id,
        ccmId: 'team-b', registrationNumber: `OTHER-${serial}`,
      } });
      await prisma.masterCallList.create({ data: {
        id: `unlinked-${serial}`, customerName: customer.fullName, mobileNumber: '0000000000',
        vin: physical.vin, ccmId: 'team-a', ownerUserId: 'cre-a',
      } });
      const visit = await prisma.workshopVisit.create({ data: {
        id: `visit-${serial}`, repairOrderNo: `RO-${serial}`, normalizedRepairOrderNo: `RO-${serial}`,
        customerId: customer.id, vehicleId: item.id, physicalVehicleId: physical.id, ccmId: 'team-a',
        visitDate: new Date('2024-12-01T00:00:00Z'), importedDetails: { workType: 'Paid Service' },
      } });
      const call = await prisma.callLog.create({ data: {
        id: `call-${serial}`, customerId: customer.id, vehicleId: item.id, ccmId: 'team-a',
        createdById: 'cre-a', outcome: 'CONTACTED',
      } });
      const appointment = await prisma.appointment.create({ data: {
        id: `appointment-${serial}`, customerId: customer.id, vehicleId: item.id, ccmId: 'team-a',
        customerName: customer.fullName, vehicleName: physical.vin, scheduledAt: new Date('2030-01-01T00:00:00Z'),
      } });
      const before = await request('ccm-a', 'GET', `/call-list?search=${item.registrationNumber}`);
      assert.equal(before.status, 200);
      assert.ok(before.body.records.some((row) => row.vehicleId === item.id));
      const ticket = await submit(item);
      assert.equal((await decide('ccm-a', ticket.id, 'ACCEPTED')).status, 200);
      assert.equal((await prisma.vehicle.findUnique({ where: { id: peer.id } })).status, 'INACTIVE');
      assert.ok((await prisma.physicalVehicle.findUnique({ where: { id: physical.id } })).deactivatedAt);
      const imported = await request('ccm-a', 'POST', '/imports/repair-orders', {
        fileName: 'deactivated-vehicle.csv',
        content: [
          'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
          `RO-LATER-${serial},${physical.vin},Synthetic Customer,9000000001,Hyundai,Test,100,50,2026-01-15`,
        ].join('\n'),
      });
      assert.equal(imported.status, 201, JSON.stringify(imported.body));
      assert.equal(imported.body.batch.status, 'completed', JSON.stringify(imported.body));
      assert.ok(await prisma.workshopVisit.findFirst({ where: { physicalVehicleId: physical.id, repairOrderNo: `RO-LATER-${serial}` } }));
      assert.equal((await prisma.vehicle.findUnique({ where: { id: item.id } })).status, 'INACTIVE');
      assert.ok((await prisma.physicalVehicle.findUnique({ where: { id: physical.id } })).deactivatedAt);
      const staleCall = await request('ccm-a', 'POST', '/call-logs', {
        customerId: customer.id, vehicleId: item.id, outcome: 'CONTACTED', callSource: 'SERVICE',
      });
      assert.equal(staleCall.status, 409, JSON.stringify(staleCall.body));
      assert.equal(await prisma.callLog.count({ where: { vehicleId: item.id } }), 1);
      for (const route of ['/call-list', '/call-list/due?window=6m', '/call-list/due?window=1y', '/free-service', '/warranty']) {
        const result = await request('ccm-a', 'GET', route);
        assert.equal(result.status, 200, route);
        assert.ok(result.body.records.every((row) => row.vehicleId !== item.id && row.vin !== physical.vin), route);
      }
      assert.ok(await prisma.customer.findUnique({ where: { id: customer.id } }));
      assert.ok(await prisma.workshopVisit.findUnique({ where: { id: visit.id } }));
      assert.ok(await prisma.callLog.findUnique({ where: { id: call.id } }));
      assert.ok(await prisma.appointment.findUnique({ where: { id: appointment.id } }));
      assert.ok(await prisma.masterCallList.findUnique({ where: { id: `unlinked-${serial}` } }));
    });

    await t.test('eligible cohort entries remain visible while pending and disappear after approval', async () => {
      const { workshopToday } = await import('../src/utils/workshopTime.js');
      const today = workshopToday(new Date());
      const dateMonthsAgo = (months) => new Date(today.getFullYear(), today.getMonth() - months, Math.min(today.getDate(), 25), 12);
      for (const [route, monthsAgo, hasVisit] of [
        ['/call-list/due?window=6m', 6, true],
        ['/call-list/due?window=1y', 12, true],
        ['/free-service', 2, false],
        ['/warranty', 35, false],
      ]) {
        const { item, physical, customer } = await vehicle();
        await prisma.vehicle.update({ where: { id: item.id }, data: { saleDate: dateMonthsAgo(hasVisit ? 60 : monthsAgo) } });
        if (hasVisit) {
          await prisma.workshopVisit.create({ data: {
            id: `cohort-visit-${serial}`, repairOrderNo: `COHORT-${serial}`, normalizedRepairOrderNo: `COHORT-${serial}`,
            customerId: customer.id, vehicleId: item.id, physicalVehicleId: physical.id, ccmId: 'team-a',
            visitDate: dateMonthsAgo(monthsAgo), importedDetails: { workType: 'Paid Service' },
          } });
        }
        const before = await request('ccm-a', 'GET', route);
        assert.equal(before.status, 200, route);
        assert.ok(before.body.records.some((row) => row.vehicleId === item.id), `not eligible before approval: ${route}`);
        const ticket = await submit(item);
        const pending = await request('ccm-a', 'GET', route);
        assert.ok(pending.body.records.some((row) => row.vehicleId === item.id), `missing while pending: ${route}`);
        assert.equal((await decide('ccm-a', ticket.id, 'ACCEPTED')).status, 200, route);
        const after = await request('ccm-a', 'GET', route);
        assert.equal(after.status, 200, route);
        assert.ok(after.body.records.every((row) => row.vehicleId !== item.id), `still eligible after approval: ${route}`);
      }
    });

    await t.test('resubmission during a decision cannot create conflicting pending requests', async () => {
      const { item } = await vehicle();
      const ticket = await submit(item);
      await admin.query('BEGIN');
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('customer-allocation:team-a',0))");
      const rejection = decide('ccm-a', ticket.id, 'REJECTED');
      const resubmit = request('cre-a', 'POST', `/deactivation-tickets/${ticket.id}/resubmit`, { vehicleId: item.id, reason: 'CAR_SOLD' });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await admin.query('COMMIT');
      const [decision, attempted] = await Promise.all([rejection, resubmit]);
      assert.equal(decision.status, 200);
      assert.ok([201, 404].includes(attempted.status));
      if (attempted.status === 404) {
        assert.equal((await request('cre-a', 'POST', `/deactivation-tickets/${ticket.id}/resubmit`, { vehicleId: item.id, reason: 'CAR_SOLD' })).status, 201);
      }
      assert.equal(await prisma.vehicleDeactivationTicket.count({ where: { physicalVehicleId: item.physicalVehicleId, status: 'PENDING' } }), 1);
    });

    await t.test('reassignment re-arms unread on every new assignment including a concurrent old read', async () => {
      await request('ccm-a', 'POST', '/deactivation-tickets/read');
      await request('ccm-b', 'POST', '/deactivation-tickets/read');
      const { item } = await vehicle();
      const ticket = await submit(item);
      await request('ccm-a', 'POST', '/deactivation-tickets/read');
      await prisma.vehicle.update({ where: { id: item.id }, data: { ccmId: 'team-b' } });
      assert.equal((await request('ccm-a', 'GET', '/deactivation-tickets/unread')).body.unread, false);
      assert.equal((await request('ccm-b', 'GET', '/deactivation-tickets/unread')).body.unread, true);
      await request('ccm-b', 'POST', '/deactivation-tickets/read');
      assert.equal((await request('ccm-b', 'GET', '/deactivation-tickets/unread')).body.unread, false);
      await prisma.vehicle.update({ where: { id: item.id }, data: { ccmId: 'team-a' } });
      assert.equal((await request('ccm-a', 'GET', '/deactivation-tickets/unread')).body.unread, true);
      await request('ccm-a', 'POST', '/deactivation-tickets/read');
      await prisma.vehicle.update({ where: { id: item.id }, data: { ccmId: 'team-a' } });
      assert.equal((await request('ccm-a', 'GET', '/deactivation-tickets/unread')).body.unread, false);
      await admin.query('BEGIN');
      await admin.query('UPDATE vehicles SET \"ccmId\" = $1 WHERE id = $2', ['team-b', item.id]);
      await request('ccm-a', 'POST', '/deactivation-tickets/read');
      await admin.query('COMMIT');
      assert.equal((await request('ccm-b', 'GET', '/deactivation-tickets/unread')).body.unread, true);
      assert.equal((await request('ccm-a', 'GET', `/deactivation-tickets/${ticket.id}`)).status, 404);
      assert.equal((await request('ccm-b', 'GET', `/deactivation-tickets/${ticket.id}`)).status, 200);
    });

    await t.test('a decision cannot succeed after a concurrent reassignment commits', async () => {
      const { item } = await vehicle();
      const ticket = await submit(item);
      await admin.query('BEGIN');
      await admin.query('UPDATE vehicles SET "ccmId" = $1 WHERE id = $2', ['team-b', item.id]);
      const oldDecision = decide('ccm-a', ticket.id, 'ACCEPTED');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await admin.query('COMMIT');
      assert.equal((await oldDecision).status, 404);
      assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: ticket.id } })).status, 'PENDING');
      assert.equal((await decide('ccm-b', ticket.id, 'REJECTED')).status, 200);
    });

    await t.test('status tabs, filtered totals and server pagination use persisted tickets', async () => {
      const pending = await request('gm', 'GET', '/deactivation-tickets?status=PENDING&limit=2&offset=0');
      assert.equal(pending.status, 200);
      assert.equal(pending.body.tickets.length, 2);
      assert.ok(pending.body.total > 2);
      assert.equal(pending.body.hasMore, true);
      const next = await request('gm', 'GET', '/deactivation-tickets?status=PENDING&limit=2&offset=2');
      assert.equal(next.body.total, pending.body.total);
      assert.notEqual(next.body.tickets[0].id, pending.body.tickets[0].id);
      for (const status of ['PENDING', 'REJECTED', 'ACCEPTED']) {
        const result = await request('gm', 'GET', `/deactivation-tickets?status=${status}&search=REG-`);
        assert.ok(result.body.total > 0, status);
        assert.ok(result.body.tickets.every((ticket) => ticket.status === status));
      }
    });

    await t.test('browser decisions and resubmission update persisted tickets and tabs', { skip: !process.env.DATE_FILTER_BROWSER_EXECUTABLE }, async () => {
      const { item } = await vehicle();
      const ticket = await submit(item);
      const { item: rejectedVehicle } = await vehicle();
      const rejectedTicket = await submit(rejectedVehicle);
      const { chromium } = createRequire(import.meta.url)('playwright-core');
      const browser = await chromium.launch({ executablePath: process.env.DATE_FILTER_BROWSER_EXECUTABLE, headless: true });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(10000);
        await page.context().addCookies([{ name: 'token', value: tokens['ccm-a'], url: frontend }]);
        await page.goto(frontend);
        await page.getByRole('button', { name: /Deactivation/ }).click();
        await page.getByLabel('Search ticket ID, registration or customer').fill(ticket.ticketCode);
        await page.getByText(ticket.ticketCode, { exact: true }).waitFor();
        await page.getByRole('row').filter({ hasText: ticket.ticketCode }).getByRole('button', { name: 'View' }).click();
        const [decisionResponse] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith(`/deactivation-tickets/${ticket.id}/decision`)),
          page.getByRole('button', { name: 'Approve' }).click(),
        ]);
        assert.equal(decisionResponse.status(), 200, await decisionResponse.text());
        await page.getByRole('tab', { name: 'Accepted' }).click();
        await page.getByLabel('Search ticket ID, registration or customer').fill(ticket.ticketCode);
        await page.getByText(ticket.ticketCode, { exact: true }).waitFor();
        assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: ticket.id } })).status, 'ACCEPTED');
        assert.equal((await prisma.vehicle.findUnique({ where: { id: item.id } })).status, 'INACTIVE');

        await page.getByRole('tab', { name: 'Pending' }).click();
        await page.getByLabel('Search ticket ID, registration or customer').fill(rejectedTicket.ticketCode);
        await page.getByRole('row').filter({ hasText: rejectedTicket.ticketCode }).getByRole('button', { name: 'View' }).click();
        await page.getByLabel('Rejection remarks (required to reject)').fill('Please correct the sale details');
        const [rejectResponse] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith(`/deactivation-tickets/${rejectedTicket.id}/decision`)),
          page.getByRole('button', { name: 'Reject' }).click(),
        ]);
        assert.equal(rejectResponse.status(), 200, await rejectResponse.text());
        await page.getByRole('tab', { name: 'Rejected' }).click();
        await page.getByLabel('Search ticket ID, registration or customer').fill(rejectedTicket.ticketCode);
        await page.getByRole('row').filter({ hasText: rejectedTicket.ticketCode }).waitFor();
        assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: rejectedTicket.id } })).status, 'REJECTED');

        await page.context().clearCookies();
        await page.context().addCookies([{ name: 'token', value: tokens['cre-a'], url: frontend }]);
        await page.goto(`${frontend}/deactivation`);
        await page.getByRole('tab', { name: 'Rejected' }).click();
        await page.getByLabel('Search ticket ID, registration or customer').fill(rejectedTicket.ticketCode);
        await page.getByRole('row').filter({ hasText: rejectedTicket.ticketCode }).getByRole('button', { name: 'View' }).click();
        await page.getByText('Please correct the sale details').waitFor();
        await page.getByRole('button', { name: 'Resubmit request' }).click();
        const [resubmitResponse] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith(`/deactivation-tickets/${rejectedTicket.id}/resubmit`)),
          page.getByRole('button', { name: 'Submit ticket' }).click(),
        ]);
        assert.equal(resubmitResponse.status(), 201, await resubmitResponse.text());
        const resubmitted = await resubmitResponse.json();
        assert.equal(resubmitted.ticket.previousTicketId, rejectedTicket.id);
        await page.getByRole('tab', { name: 'Pending' }).click();
        await page.getByLabel('Search ticket ID, registration or customer').fill(resubmitted.ticket.ticketCode);
        await page.getByRole('row').filter({ hasText: resubmitted.ticket.ticketCode }).waitFor();
        assert.equal((await prisma.vehicleDeactivationTicket.findUnique({ where: { id: resubmitted.ticket.id } })).status, 'PENDING');
      } finally {
        await browser.close();
      }
    });
  } finally {
    if (vite) await vite.close();
    await new Promise((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
    await prisma.$disconnect();
    await admin.end();
  }
});
