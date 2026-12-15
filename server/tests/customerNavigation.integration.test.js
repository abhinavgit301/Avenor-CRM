import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const port = process.env.NAVIGATION_REPLAY_LAB_PORT;
const cluster = process.env.NAVIGATION_REPLAY_LAB_CLUSTER;
const directory = process.env.NAVIGATION_REPLAY_LAB_DATA;
const enabled = Boolean(port && cluster && directory && process.env.NAVIGATION_REPLAY_LAB_PASSWORD);

test('customer navigation uses real CRM lists and PostgreSQL sequences', {
  skip: !enabled, timeout: process.env.NAVIGATION_FULL_SCALE_TEST === '1' ? 900000
    : process.env.NAVIGATION_SCALE_TEST === '1' ? 360000 : 180000,
}, async (t) => {
  assert.match(cluster, /^navigation_test_[0-9a-f]{32}$/);
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/customer_navigation_test');
  assert.equal(url.port, port);
  const admin = new pg.Client({ connectionString: url.toString() });
  let prisma;
  let server;
  let vite;
  let browser;
  try {
    await admin.connect();
    const identity = await admin.query(`SELECT current_database() AS database, current_setting('cluster_name') AS cluster,
      current_setting('data_directory') AS directory, host(inet_server_addr()) AS address`);
    assert.equal(identity.rows[0].database, 'customer_navigation_test');
    assert.equal(identity.rows[0].cluster, cluster);
    assert.equal(path.resolve(identity.rows[0].directory), path.resolve(directory));
    assert.equal(identity.rows[0].address, '127.0.0.1');
    const objects = await admin.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'");
    assert.equal(objects.rows[0].count, 0);

    execFileSync(process.execPath, [path.join('scripts', 'guard-prisma-schema-mutation.js'), 'push'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: process.env, stdio: 'pipe', windowsHide: true,
    });
    await admin.query(await readFile(new URL('../prisma/migrations/20261112000000_physical_vehicle_last_service_date/migration.sql', import.meta.url), 'utf8'));
    const sequenceMigration = await readFile(new URL('../prisma/migrations/20261205000000_customer_navigation_sequences/migration.sql', import.meta.url), 'utf8');
    await t.test('sequence migration rejects a missing user-table prerequisite', async () => {
      await admin.query('BEGIN');
      try {
        await admin.query('CREATE SCHEMA navigation_missing_prerequisite');
        await admin.query('SET LOCAL search_path TO navigation_missing_prerequisite');
        await assert.rejects(admin.query(sequenceMigration), (error) => error.code === '42P01');
      } finally {
        await admin.query('ROLLBACK');
      }
    });
    await admin.query('DROP TABLE public.customer_navigation_sequences');
    await admin.query(sequenceMigration);
    const followUpListMigration = await readFile(new URL('../prisma/migrations/20261207000000_customer_navigation_followup_lists/migration.sql', import.meta.url), 'utf8');
    await admin.query(followUpListMigration);

    process.env.JWT_SECRET = 'synthetic-navigation-secret-with-more-than-32-characters';
    process.env.CUSTOMER_NAVIGATION_ENABLED = 'true';
    process.env.MASTER_CALL_LIST_SQL_ENABLED = 'false';
    process.env.AUTH_CACHE_TTL_SECONDS = '0';
    process.env.CALL_LIST_CACHE_TTL_SECONDS = '0';
    process.env.WORKSHOP_TIMEZONE = 'Asia/Kolkata';
    process.env.TZ = 'Asia/Kolkata';
    ({ prisma } = await import('../src/config/prisma.js'));
    const { default: app } = await import('../src/app.js');
    process.env.VITE_CUSTOMER_NAVIGATION_ENABLED = 'true';
    process.env.VITE_API_BASE_URL = '/api/v1';
    const { createServer } = await import('../../client/node_modules/vite/dist/node/index.js');
    vite = await createServer({
      root: fileURLToPath(new URL('../../client/', import.meta.url)),
      server: { middlewareMode: true }, appType: 'spa', logLevel: 'error',
    });
    app.use(vite.middlewares);
    const ccm = await prisma.user.create({ data: { id: 'ccm', name: 'CCM', password: 'unused', role: 'CCM', ccmId: 'team' } });
    const cre = await prisma.user.create({ data: { id: 'cre', name: 'CRE', password: 'unused', role: 'CRE', ccmId: 'team', freeServiceEnabled: true, warrantyEnabled: true } });
    const other = await prisma.user.create({ data: { id: 'other', name: 'Other', password: 'unused', role: 'CCM', ccmId: 'other-team' } });
    const now = new Date();
    const calendarDate = (offset) => new Date(now.getFullYear(), now.getMonth() + offset, Math.min(now.getDate(), 25), 12);
    for (const kind of ['due6', 'due12', 'warranty', 'free']) {
      for (const suffix of ['a', 'b']) {
        const id = `${kind}-${suffix}`;
        const customer = await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: 'team' } });
        const physical = await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        const vehicle = await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: physical.vin, physicalVehicleId: physical.id, customerId: customer.id,
          ccmId: 'team', saleDate: kind === 'free' ? calendarDate(-2) : kind === 'warranty' ? calendarDate(-35) : calendarDate(-48),
        } });
        await prisma.masterCallList.create({ data: {
          id: `row-${id}`, customerName: id, mobileNumber: '1234567890', vin: vehicle.vin,
          ccmId: 'team', ownerUserId: cre.id, vehicleId: vehicle.id,
        } });
        if (kind.startsWith('due')) {
          await prisma.workshopVisit.create({ data: {
            id: `visit-${id}`, repairOrderNo: `RO-${id}`, normalizedRepairOrderNo: `RO-${id}`,
            customerId: customer.id, vehicleId: vehicle.id, physicalVehicleId: physical.id, ccmId: 'team',
            visitDate: calendarDate(kind === 'due6' ? -6 : -12), importedDetails: { workType: 'Paid Service' },
          } });
        }
      }
    }

    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const authTokens = new Map();
    const bearer = async (user) => {
      if (!authTokens.has(user.id)) {
        const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: '10m', jwtid: randomUUID() });
        const { jti, exp } = jwt.decode(token);
        const registered = prisma.$executeRaw`INSERT INTO "auth_sessions" ("id", "userId", "expiresAt")
          VALUES (${jti}::uuid, ${user.id}, to_timestamp(${exp}::double precision))`.then(() => token);
        authTokens.set(user.id, registered);
      }
      return authTokens.get(user.id);
    };
    async function request(user, method, route, body) {
      const result = await fetch(`${base}${route}`, {
        method, headers: { authorization: `Bearer ${await bearer(user)}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: result.status, body: result.status === 204 ? null : await result.json() };
    }
    await t.test('due list optimization parity and performance', {
      skip: process.env.DUE_LIST_OPTIMIZATION_BENCHMARK !== '1', timeout: 300000,
    }, async () => {
      const { getDueCallList, getVisibilityWhere, creDueWhere, loadDueCohorts } = await import('../src/controllers/recordsController.js');
      const { compareByServiceStatusThenDueDate, decodeDueCursor, encodeDueCursor, filterServiceListRecords,
        paginateByCursor, paginateRecords } = await import('../src/utils/pagination.js');
      const previousStatus = process.env.SERVICE_CONTACT_STATUS_ENABLED;
      const previousConsistency = process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED;
      process.env.SERVICE_CONTACT_STATUS_ENABLED = 'true';
      const team = 'due-benchmark-team';
      const owner = await prisma.user.create({ data: {
        id: 'due-benchmark-cre', name: 'Benchmark CRE', password: 'unused', role: 'CRE', ccmId: team,
      } });
      const manager = await prisma.user.create({ data: {
        id: 'due-benchmark-ccm', name: 'Benchmark CCM', password: 'unused', role: 'CCM', ccmId: team,
      } });
      const ids = Array.from({ length: 1000 }, (_, index) => `due-benchmark-${String(index).padStart(4, '0')}`);
      const now = new Date();
      const response = () => ({
        statusCode: 200, status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      });
      try {
        await prisma.customer.createMany({ data: ids.map((id) => ({ id, customerCode: id, fullName: id, ccmId: team })) });
        await prisma.physicalVehicle.createMany({ data: ids.map((id) => ({ id, vin: id })) });
        await prisma.vehicle.createMany({ data: ids.map((id, index) => ({
          id, vin: id, physicalVehicleId: id, customerId: id, ccmId: team, saleDate: calendarDate(-48),
          serviceContactStatus: index % 3 === 0 ? 'contacted' : 'pending',
          serviceStatusCohort: `${index % 2 ? '6m' : '1y'}:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
        })) });
        await prisma.masterCallList.createMany({ data: ids.map((id) => ({
          id, vin: id, customerName: id, mobileNumber: '1234567890', vehicleId: id, ccmId: team, ownerUserId: owner.id,
        })) });
        await prisma.workshopVisit.createMany({ data: ids.map((id, index) => ({
          id, repairOrderNo: id, normalizedRepairOrderNo: id.toUpperCase(), customerId: id, vehicleId: id,
          physicalVehicleId: id, ccmId: team, visitDate: calendarDate(index % 2 ? -6 : -12),
          importedDetails: { workType: 'Paid Service' },
        })) });
        await prisma.appointment.createMany({ data: ids.map((id) => ({
          id, customerId: id, vehicleId: id, customerName: id, vehicleName: id,
          ccmId: team, assigneeId: owner.id, scheduledAt: new Date(now.getTime() + 86400000),
        })) });
        await prisma.appointment.createMany({ data: [
          { id: 'due-benchmark-customer-appointment', customerId: ids[0], customerName: ids[0], vehicleName: '',
            ccmId: team, assigneeId: owner.id, scheduledAt: new Date(now.getTime() + 43200000) },
          { id: 'due-benchmark-ccm-only-appointment', customerId: ids[0], vehicleId: ids[0],
            customerName: ids[0], vehicleName: ids[0], ccmId: team, scheduledAt: new Date(now.getTime() + 21600000) },
        ] });
        const baseline = async (user, query) => {
          const scope = user.role === 'CRE' ? creDueWhere(user.id, team) : getVisibilityWhere(user);
          const cohorts = await loadDueCohorts(scope, new Date(), user);
          const records = filterServiceListRecords(query.window === '1y' ? cohorts.oneYear : cohorts.sixMonth, query).records;
          records.sort(compareByServiceStatusThenDueDate);
          if (query.cursor) return paginateByCursor(records, { limit: 50, cursor: decodeDueCursor(query.cursor), statusOrdering: true });
          const page = paginateRecords(records, { limit: 50, offset: 0 });
          return { ...page, nextCursor: page.hasMore ? encodeDueCursor(page.records.at(-1), { statusOrdering: true }) : null };
        };
        const results = [];
        for (const user of [owner, manager]) {
          for (const window of ['1y', '6m']) {
            const first = response();
            await getDueCallList({ user, query: { window, limit: '50' } }, first);
            assert.equal(first.statusCode, 200);
            assert.equal(first.body.total, 500);
            assert.ok(first.body.records.every((record) => record.scheduledAppointment));
            const http = await request(user, 'GET', `/call-list/due?window=${window}&limit=50`);
            assert.equal(http.status, 200);
            assert.deepEqual(http.body, JSON.parse(JSON.stringify(first.body)));
            if (window === '1y') {
              const filtered = response();
              const query = { window, limit: '50', search: ids[0] };
              await getDueCallList({ user, query }, filtered);
              assert.deepEqual(filtered.body, await baseline(user, query));
              assert.equal(filtered.body.records[0].scheduledAppointment.id, user.role === 'CRE'
                ? 'due-benchmark-customer-appointment' : 'due-benchmark-ccm-only-appointment');
            }
            for (const cursor of ['', first.body.nextCursor]) {
              const query = { window, limit: '50', ...(cursor ? { cursor } : {}) };
              const before = [];
              const after = [];
              for (let round = -1; round < 20; round += 1) {
                for (const optimized of round % 2 ? [true, false] : [false, true]) {
                  const start = performance.now();
                  let body;
                  if (optimized) {
                    const res = response();
                    await getDueCallList({ user, query }, res);
                    assert.equal(res.statusCode, 200);
                    body = res.body;
                  } else {
                    body = await baseline(user, query);
                  }
                  const elapsed = performance.now() - start;
                  if (round >= 0) (optimized ? after : before).push(elapsed);
                  if (optimized) assert.deepEqual(body, await baseline(user, query));
                }
              }
              const percentile = (samples, fraction) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1];
              results.push({ role: user.role, window, page: cursor ? 'next' : 'first',
                beforeP50Ms: percentile(before, 0.5), afterP50Ms: percentile(after, 0.5),
                beforeP95Ms: percentile(before, 0.95), afterP95Ms: percentile(after, 0.95) });
            }
          }
        }
        process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = 'true';
        const concurrent = response();
        await Promise.all([
          getDueCallList({ user: owner, query: { window: '1y', limit: '50', search: ids[0] } }, concurrent),
          prisma.masterCallList.update({ where: { id: ids[0] }, data: { ownerUserId: manager.id } }),
        ]);
        assert.ok([200, 409].includes(concurrent.statusCode));
        if (concurrent.statusCode === 200) assert.ok([0, 1].includes(concurrent.body.total));
        const afterReassignment = response();
        await getDueCallList({ user: owner, query: { window: '1y', limit: '50', search: ids[0] } }, afterReassignment);
        assert.equal(afterReassignment.statusCode, 200);
        assert.equal(afterReassignment.body.total, 0);
        console.log(JSON.stringify({ kind: 'due-list-optimization-performance', rows: ids.length,
          visits: ids.length, appointments: ids.length + 2, samplesPerCase: 20, results }));
      } finally {
        if (previousStatus === undefined) delete process.env.SERVICE_CONTACT_STATUS_ENABLED;
        else process.env.SERVICE_CONTACT_STATUS_ENABLED = previousStatus;
        if (previousConsistency === undefined) delete process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED;
        else process.env.DUE_CALL_LIST_CONSISTENT_READS_ENABLED = previousConsistency;
        await prisma.appointment.deleteMany({ where: { ccmId: team } });
        await prisma.masterCallList.deleteMany({ where: { ccmId: team } });
        await prisma.workshopVisit.deleteMany({ where: { ccmId: team } });
        await prisma.vehicle.deleteMany({ where: { ccmId: team } });
        await prisma.physicalVehicle.deleteMany({ where: { id: { in: ids } } });
        await prisma.customer.deleteMany({ where: { ccmId: team } });
        await prisma.authSession.deleteMany({ where: { userId: { in: [owner.id, manager.id] } } });
        await prisma.user.deleteMany({ where: { id: { in: [owner.id, manager.id] } } });
      }
    });
    await t.test('navigation timing correlates safe list and role metadata with Master sub-phases', async (t) => {
      const previousTiming = process.env.CUSTOMER_NAVIGATION_TIMING_LOG;
      const previousSql = process.env.MASTER_CALL_LIST_SQL_ENABLED;
      process.env.CUSTOMER_NAVIGATION_TIMING_LOG = 'true';
      process.env.MASTER_CALL_LIST_SQL_ENABLED = 'true';
      t.after(() => {
        if (previousTiming === undefined) delete process.env.CUSTOMER_NAVIGATION_TIMING_LOG;
        else process.env.CUSTOMER_NAVIGATION_TIMING_LOG = previousTiming;
        if (previousSql === undefined) delete process.env.MASTER_CALL_LIST_SQL_ENABLED;
        else process.env.MASTER_CALL_LIST_SQL_ENABLED = previousSql;
      });
      const logs = [];
      t.mock.method(console, 'info', (line) => logs.push(JSON.parse(line)));
      const result = await request(cre, 'POST', '/customer-navigation', {
        origin: {
          list: 'master', rowId: 'row-due6-a',
          filters: { search: 'due6-a', serviceListFilters: { pastDueOnly: 'false' } },
        },
        customerId: 'due6-a',
      });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const timing = logs.filter(({ component }) => component === 'customer_navigation_create');
      assert.ok(timing.length);
      assert.equal(new Set(timing.map(({ requestId }) => requestId)).size, 1);
      assert.ok(timing.every(({ list, role }) => list === 'master' && role === 'CRE'));
      assert.ok(timing.every(({ filterKeys }) => JSON.stringify(filterKeys) === '["search"]'));
      assert.ok(['list_snapshot', 'master_sql_selection', 'master_identity_loading', 'customer_preflight', 'sequence_insert']
        .every((phase) => timing.some((entry) => entry.event === 'phase_end' && entry.phase === phase)));
      assert.doesNotMatch(JSON.stringify(timing), /due6-a|row-due6-a/);
      await request(cre, 'DELETE', '/customer-navigation', { token: result.body.token });
      logs.length = 0;
      const invalid = await request(cre, 'POST', '/customer-navigation', {
        origin: { list: 'private-unrecognized-list', rowId: 'private-row', filters: {} },
        customerId: 'private-customer',
      });
      assert.equal(invalid.status, 400);
      assert.ok(logs.some((entry) => entry.list === 'invalid' && entry.role === 'CRE'));
      assert.doesNotMatch(JSON.stringify(logs), /private-unrecognized-list|private-row|private-customer/);
    });
    await t.test('navigation customer preflight matches profile access and vehicle visibility', async () => {
      const { hasAccessibleNavigationCustomer } = await import('../src/controllers/recordsController.js');
      const unassigned = await prisma.user.create({ data: {
        id: 'preflight-unassigned-cre', name: 'Unassigned CRE', password: 'unused', role: 'CRE', ccmId: 'team',
      } });
      const adminUser = await prisma.user.create({ data: {
        id: 'preflight-admin', name: 'Admin', password: 'unused', role: 'ADMIN',
      } });
      const gmUser = await prisma.user.create({ data: {
        id: 'preflight-gm', name: 'GM', password: 'unused', role: 'GM',
      } });
      const freeCre = await prisma.user.create({ data: {
        id: 'preflight-free-cre', name: 'Free CRE', password: 'unused', role: 'FREE_SERVICE_CRE', ccmId: 'team',
      } });
      try {
        for (const user of [ccm, cre, other, unassigned, adminUser, gmUser, freeCre]) {
          for (const [customerId, vehicleId] of [
            ['due6-a', 'vehicle-due6-a'],
            ['due6-a', 'vehicle-due6-b'],
            ['due6-a', null],
            ['missing', 'vehicle-due6-a'],
          ]) {
            const profile = await request(user, 'GET', `/customers/${customerId}`);
            const expected = profile.status === 200 && (!vehicleId
              || profile.body.customer.vehicles.some((vehicle) => vehicle.id === vehicleId));
            assert.equal(await hasAccessibleNavigationCustomer(user, { customerId, vehicleId }), expected,
              `${user.id}: ${customerId}, ${vehicleId}`);
          }
        }
      } finally {
        await prisma.user.deleteMany({ where: { id: { in: [unassigned.id, adminUser.id, gmUser.id, freeCre.id] } } });
      }
    });
    const cases = [
      { list: 'due_6_month', path: '/call-list/due?window=6m&search=due6', search: 'due6' },
      { list: 'due_1_year', path: '/call-list/due?window=1y&search=due12', search: 'due12' },
      { list: 'warranty', path: '/warranty?search=warranty', search: 'warranty' },
      { list: 'free_service', path: '/free-service?search=free', search: 'free' },
      { list: 'master', path: '/call-list?search=due6&limit=50', search: 'due6' },
    ];
    for (const item of cases) {
      await t.test(`${item.list}: create, next, previous and boundaries`, async () => {
        const list = await request(ccm, 'GET', item.path);
        assert.equal(list.status, 200);
        assert.equal(list.body.records.length, 2);
        const [first, second] = list.body.records;
        const origin = { list: item.list, rowId: first.id, filters: { search: item.search, serviceListFilters: {} } };
        const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        assert.deepEqual({ previous: created.body.hasPrevious, next: created.body.hasNext }, { previous: false, next: true });
        assert.equal(Object.keys(created.body).sort().join(','), 'hasNext,hasPrevious,position,token,version');
        assert.equal(created.body.position, 0);
        assert.equal(created.body.version, '0');
        const token = created.body.token;
        assert.equal((await request(other, 'POST', '/customer-navigation/next', { token })).status, 404);
        assert.equal((await request(cre, 'POST', '/customer-navigation/next', { token })).status, 404);
        assert.equal((await request(ccm, 'POST', '/customer-navigation/previous', { token })).status, 409);
        const next = await request(ccm, 'POST', '/customer-navigation/next', { token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId);
        assert.deepEqual({ previous: next.body.hasPrevious, next: next.body.hasNext }, { previous: true, next: false });
        assert.equal((await request(ccm, 'POST', '/customer-navigation/next', { token })).status, 409);
        const previous = await request(ccm, 'POST', '/customer-navigation/previous', { token });
        assert.equal(previous.status, 200);
        assert.equal(previous.body.customer.id, first.customerId);
        assert.equal((await request(ccm, 'POST', '/customer-navigation/validate', { token })).body.customer.id, first.customerId);
        assert.equal((await request(ccm, 'DELETE', '/customer-navigation', { token })).status, 204);
        assert.equal((await request(ccm, 'POST', '/customer-navigation/validate', { token })).status, 404);
      });
    }
    await t.test('CRE can repeatedly update an assigned customer with a phone number', async () => {
      const original = await prisma.customer.findUniqueOrThrow({ where: { id: 'due6-a' } });
      const body = {
        fullName: 'Updated due6-a', mobileNumber: '9876543210', email: '', address: '', city: '', pin: '',
      };
      try {
        const first = await request(cre, 'PATCH', '/customers/due6-a/profile', body);
        assert.equal(first.status, 200, JSON.stringify(first.body));
        const second = await request(cre, 'PATCH', '/customers/due6-a/profile', { ...body, mobileNumber: '9123456789' });
        assert.equal(second.status, 200, JSON.stringify(second.body));
        assert.equal(second.body.customer.mobileNumber, '9123456789');
      } finally {
        await prisma.customer.update({ where: { id: original.id }, data: {
          fullName: original.fullName, mobileNumber: original.mobileNumber, email: original.email,
          address: original.address, city: original.city, pin: original.pin,
        } });
      }
    });
    await t.test('position-addressed navigation rejects stale actions and validates history entries', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const [first, second] = list.body.records;
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const step = {
        token: created.body.token,
        fromPosition: 0,
        fromCustomerId: first.customerId,
        expectedVersion: '0',
      };
      const next = await request(ccm, 'POST', '/customer-navigation/next', step);
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.equal(next.body.customer.id, second.customerId);
      assert.equal(next.body.position, 1);
      assert.equal(next.body.version, '1');
      const stale = await request(ccm, 'POST', '/customer-navigation/next', step);
      assert.equal(stale.status, 409);
      assert.equal(stale.body.customer, undefined);
      assert.equal(await sequencePosition(created.body.token), 1);
      const back = await request(ccm, 'POST', '/customer-navigation/validate', {
        token: created.body.token,
        customerId: first.customerId,
        position: 0,
      });
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assert.equal(back.body.customer.id, first.customerId);
      assert.equal(back.body.position, 0);
      assert.equal(back.body.version, '2');
      const mismatch = await request(ccm, 'POST', '/customer-navigation/validate', {
        token: created.body.token,
        customerId: second.customerId,
        position: 0,
      });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.body.customer, undefined);
      assert.equal(await sequencePosition(created.body.token), 0);
      await request(ccm, 'DELETE', '/customer-navigation', { token: created.body.token });
    });
    const followUpCases = [
      { list: 'follow_up_free_service', source: 'FREE_SERVICE', search: 'nav-followup-free' },
      { list: 'follow_up_warranty', source: 'WARRANTY', search: 'nav-followup-warranty' },
    ];
    for (const item of followUpCases) {
      for (const index of [0, 1]) {
        const id = `${item.search}-${index + 1}`;
        const customer = await prisma.customer.create({ data: {
          id, customerCode: id, fullName: id, ccmId: 'team',
        } });
        const physical = await prisma.physicalVehicle.create({ data: {
          id: `physical-${id}`, vin: `VIN-${id}`,
        } });
        const vehicle = await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`,
          vin: physical.vin,
          physicalVehicleId: physical.id,
          customerId: customer.id,
          ccmId: 'team',
          saleDate: calendarDate(item.source === 'FREE_SERVICE' ? -2 : -35),
        } });
        let milestoneId = null;
        if (item.source === 'FREE_SERVICE') {
          milestoneId = `milestone-${id}`;
          await prisma.freeServiceMilestone.create({ data: {
            id: milestoneId,
            vehicleId: vehicle.id,
            physicalVehicleId: physical.id,
            milestone: 1,
            dueDate: calendarDate(0),
            status: 'pending',
          } });
        }
        const created = await request(ccm, 'POST', '/follow-ups', {
          customerId: customer.id,
          vehicleId: vehicle.id,
          ...(milestoneId ? { milestoneId } : {}),
          source: item.source,
          category: 'navigation test',
          followUpAt: new Date(Date.now() + (index + 1) * 86400000).toISOString(),
        });
        assert.equal(created.status, 201, JSON.stringify(created.body));
      }
      const list = await request(ccm, 'GET', `/follow-ups?source=${item.source}&search=${item.search}`);
      assert.equal(list.status, 200);
      assert.equal(list.body.followUps.length, 2);
      const [first, second] = list.body.followUps;
      const origin = {
        list: item.list,
        rowId: first.id,
        filters: { search: item.search, serviceListFilters: {}, followUpDateFilters: {} },
      };
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin,
        customerId: first.customer.id,
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.equal(next.body.customer.id, second.customer.id);
      const previous = await request(ccm, 'POST', '/customer-navigation/previous', { token: created.body.token });
      assert.equal(previous.status, 200, JSON.stringify(previous.body));
      assert.equal(previous.body.customer.id, first.customer.id);
      await request(ccm, 'DELETE', '/customer-navigation', { token: created.body.token });
    }
    await t.test('follow-up navigation preserves multi-page ordering and filters for CCM and CRE', async () => {
      for (const source of ['FREE_SERVICE', 'WARRANTY']) {
        const free = source === 'FREE_SERVICE';
        const customerId = `nav-followup-${free ? 'free' : 'warranty'}-1`;
        const vehicleId = `vehicle-${customerId}`;
        const prefix = `batch-navigation-${source.toLowerCase()}`;
        const rowId = `${prefix}-master`;
        const serviceFilter = free ? { milestone: '1' } : { contactStatus: 'Not contacted' };
        await prisma.masterCallList.create({ data: {
          id: rowId, customerName: customerId, mobileNumber: '123', vin: `VIN-${customerId}`,
          ccmId: 'team', ownerUserId: cre.id, vehicleId,
        } });
        await prisma.followUp.createMany({ data: Array.from({ length: 51 }, (_, index) => ({
          id: `${prefix}-${String(index).padStart(3, '0')}`,
          customerId, vehicleId, ccmId: 'team', creId: cre.id, source,
          ...(free ? { milestoneId: `milestone-${customerId}` } : {}),
          category: 'synthetic', followUpAt: new Date('2026-03-05T05:30:00Z'),
        })) });
        try {
          for (const user of [ccm, cre]) {
            for (const [serviceListFilters, followUpDateFilters] of [
              [{}, {}],
              [serviceFilter, {}],
              [{}, { dateYear: '2026' }],
              [serviceFilter, { dateYear: '2026' }],
            ]) {
              const query = new URLSearchParams({
                source, search: prefix, limit: '50', offset: '0',
                ...serviceListFilters, ...followUpDateFilters,
              });
              const first = await request(user, 'GET', `/follow-ups?${query}`);
              assert.equal(first.status, 200, JSON.stringify(first.body));
              assert.equal(first.body.followUps.length, 50);
              query.set('offset', '50');
              const second = await request(user, 'GET', `/follow-ups?${query}`);
              assert.equal(second.status, 200, JSON.stringify(second.body));
              assert.equal(second.body.followUps.length, 1);
              const expected = [...first.body.followUps, ...second.body.followUps].map(({ id }) => id);
              const created = await request(user, 'POST', '/customer-navigation', {
                origin: {
                  list: free ? 'follow_up_free_service' : 'follow_up_warranty', rowId: expected[0],
                  filters: { search: prefix, serviceListFilters, followUpDateFilters },
                },
                customerId,
              });
              assert.equal(created.status, 200, JSON.stringify(created.body));
              const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
              const stored = await admin.query('SELECT entries FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
              assert.deepEqual(stored.rows[0].entries.map(({ rowId: id }) => id), expected);
              await request(user, 'DELETE', '/customer-navigation', { token: created.body.token });
            }
          }
        } finally {
          await prisma.followUp.deleteMany({ where: { id: { startsWith: prefix } } });
          await prisma.masterCallList.delete({ where: { id: rowId } });
        }
      }
    });
    await t.test('Free Service navigation reads missing milestones without persisting them', async () => {
      const customer = await prisma.customer.create({ data: {
        id: 'navigation-readonly-free-service',
        customerCode: 'navigation-readonly-free-service',
        fullName: 'navigation-readonly-free-service',
        ccmId: 'team',
      } });
      const physical = await prisma.physicalVehicle.create({
        data: { id: 'navigation-readonly-physical', vin: 'NAVIGATION-READONLY-VIN' },
      });
      const vehicle = await prisma.vehicle.create({ data: {
        id: 'navigation-readonly-vehicle',
        vin: physical.vin,
        physicalVehicleId: physical.id,
        customerId: customer.id,
        ccmId: 'team',
        saleDate: calendarDate(-24),
      } });
      await prisma.masterCallList.create({ data: {
        id: 'navigation-readonly-row',
        customerName: customer.fullName,
        mobileNumber: '1234567890',
        vin: vehicle.vin,
        ccmId: 'team',
        ownerUserId: cre.id,
        vehicleId: vehicle.id,
      } });
      assert.equal(await prisma.freeServiceMilestone.count({ where: { vehicleId: vehicle.id } }), 0);
      const syntheticId = `navigation:${vehicle.id}:3`;
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: {
          list: 'free_service',
          rowId: syntheticId,
          vehicleId: vehicle.id,
          milestoneId: syntheticId,
          filters: { search: 'navigation-readonly-free-service' },
        },
        customerId: customer.id,
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      assert.equal(await prisma.freeServiceMilestone.count({ where: { vehicleId: vehicle.id } }), 0);
      await request(ccm, 'DELETE', '/customer-navigation', { token: created.body.token });
    });
    await t.test('unsupported Master date components are rejected instead of ignored', async () => {
      for (const [key, value] of [['dateYear', '2026'], ['dateMonth', '11'], ['dateDay', '15'], ['dateDay', '']]) {
        const result = await request(ccm, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: 'row-due6-a', filters: { search: 'due6', [key]: value } },
          customerId: 'due6-a',
        });
        assert.equal(result.status, 400, JSON.stringify(result.body));
        assert.equal(result.body.token, undefined);
      }
      const nested = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: 'row-due6-a', filters: { serviceListFilters: { dateDay: '15' } } },
        customerId: 'due6-a',
      });
      assert.equal(nested.status, 400);
    });
    await t.test('empty and single-record sequences fail closed at their boundaries', async () => {
      const empty = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: 'missing', filters: { search: 'no-such-customer' } },
        customerId: 'missing',
      });
      assert.equal(empty.status, 404);
      const single = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: 'row-due6-a', filters: { search: 'due6-a' } },
        customerId: 'due6-a',
      });
      assert.equal(single.status, 200, JSON.stringify(single.body));
      assert.equal(single.body.hasPrevious, false);
      assert.equal(single.body.hasNext, false);
      for (const direction of ['previous', 'next']) {
        assert.equal((await request(ccm, 'POST', `/customer-navigation/${direction}`, { token: single.body.token })).status, 409);
      }
      assert.equal((await request(ccm, 'DELETE', '/customer-navigation', { token: single.body.token })).status, 204);
    });
    await t.test('warranty sequence construction reads workflow filters from one snapshot', async () => {
      const filters = { search: 'warranty', serviceListFilters: {
        contactStatus: 'Not contacted', followUpStatus: 'notScheduled',
      } };
      const list = await request(ccm, 'GET', '/warranty?search=warranty&contactStatus=Not%20contacted&followUpStatus=notScheduled');
      assert.equal(list.status, 200);
      assert.equal(list.body.records.length, 2);
      const [first, second] = list.body.records;
      const origin = { list: 'warranty', rowId: first.id, filters };
      await admin.query('BEGIN');
      await admin.query('LOCK TABLE call_logs IN ACCESS EXCLUSIVE MODE');
      let pending;
      try {
        pending = request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        const deadline = Date.now() + 10000;
        let waiting = false;
        while (Date.now() < deadline) {
          await admin.query('SELECT pg_stat_clear_snapshot()');
          const result = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND query LIKE '%call_logs%' AND backend_xmin IS NOT NULL`);
          if (result.rowCount) { waiting = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(waiting, 'Warranty read did not block with an established snapshot.');
        await admin.query(`INSERT INTO follow_ups
          (id, "customerId", "vehicleId", "ccmId", source, "followUpAt", category, "updatedAt")
          VALUES ($1, $2, $3, $4, 'WARRANTY', clock_timestamp(), 'callback', clock_timestamp())`,
        ['snapshot-warranty-followup', second.customerId, second.vehicleId, 'team']);
        await admin.query('COMMIT');
        const created = await pending;
        assert.equal(created.status, 200, JSON.stringify(created.body));
        assert.equal(created.body.hasNext, true);
        const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId);
        const afterWriter = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        assert.equal(afterWriter.status, 200, JSON.stringify(afterWriter.body));
        assert.equal(afterWriter.body.hasNext, false);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        await admin.query('DELETE FROM follow_ups WHERE id = $1', ['snapshot-warranty-followup']);
      }
    });
    await t.test('navigation does not reconstruct warranty workflow membership', async () => {
      const filters = { search: 'warranty', serviceListFilters: { contactStatus: 'Not contacted' } };
      const list = await request(ccm, 'GET', '/warranty?search=warranty&contactStatus=Not%20contacted');
      const [first, second] = list.body.records;
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'warranty', rowId: first.id, filters }, customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const originalQuery = pg.Client.prototype.query;
      let workflowReads = 0;
      pg.Client.prototype.query = function (...args) {
        const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
        const result = originalQuery.apply(this, args);
        if (!/\bFROM\s+(?:"public"\.)?"call_logs"/i.test(sql)
          || !result || typeof result.then !== 'function') return result;
        workflowReads += 1;
        return result;
      };
      try {
        const result = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.customer.id, second.customerId);
        assert.equal(workflowReads, 0);
      } finally {
        pg.Client.prototype.query = originalQuery;
      }
    });
    for (const [kind, item] of [
      ['due6', cases[0]], ['due12', cases[1]], ['warranty', cases[2]], ['free', cases[3]],
    ]) {
      await t.test(`${item.list} retains an authorized customer after eligibility changes`, async () => {
        const list = await request(ccm, 'GET', item.path);
        const [first, second] = list.body.records;
        const created = await request(ccm, 'POST', '/customer-navigation', {
          origin: { list: item.list, rowId: first.id, filters: { search: item.search, serviceListFilters: {} } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const visit = kind.startsWith('due')
          ? await prisma.workshopVisit.findUniqueOrThrow({ where: { id: `visit-${second.customerId}` } })
          : null;
        const vehicle = await prisma.vehicle.findUniqueOrThrow({ where: { id: second.vehicleId } });
        try {
          if (visit) await prisma.workshopVisit.update({ where: { id: visit.id }, data: { visitDate: calendarDate(-2) } });
          else await prisma.vehicle.update({ where: { id: vehicle.id }, data: { saleDate: calendarDate(-48) } });
          const changedList = await request(ccm, 'GET', item.path);
          assert.equal(changedList.body.records.some((row) => row.id === second.id), false);
          const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
          assert.equal(next.status, 200, JSON.stringify(next.body));
          assert.equal(next.body.customer.id, second.customerId);
          const previous = await request(ccm, 'POST', '/customer-navigation/previous', { token: created.body.token });
          assert.equal(previous.status, 200, JSON.stringify(previous.body));
          assert.equal(previous.body.customer.id, first.customerId);
        } finally {
          if (visit) await prisma.workshopVisit.update({ where: { id: visit.id }, data: { visitDate: visit.visitDate } });
          else await prisma.vehicle.update({ where: { id: vehicle.id }, data: { saleDate: vehicle.saleDate } });
        }
      });
    }
    await t.test('new and reordered Master members do not change an existing sequence', async () => {
      const marker = 'stale-sequence-marker';
      for (const suffix of ['a', 'b']) {
        await prisma.masterCallList.update({ where: { id: `row-due6-${suffix}` }, data: { customerName: marker } });
      }
      const list = await request(ccm, 'GET', `/call-list?search=${marker}&limit=50`);
      const [first, second] = list.body.records;
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: marker } }, customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      try {
        await prisma.masterCallList.update({ where: { id: second.id }, data: { customerName: 'no longer matches' } });
        await prisma.customer.create({ data: { id: 'late-sequence', customerCode: 'late-sequence', fullName: marker, ccmId: 'team' } });
        await prisma.physicalVehicle.create({ data: { id: 'late-sequence-physical', vin: 'LATE-SEQUENCE' } });
        await prisma.vehicle.create({ data: {
          id: 'late-sequence-vehicle', vin: 'LATE-SEQUENCE', physicalVehicleId: 'late-sequence-physical',
          customerId: 'late-sequence', ccmId: 'team',
        } });
        await prisma.masterCallList.create({ data: {
          id: 'late-sequence-master', vin: 'LATE-SEQUENCE', customerName: marker, mobileNumber: '1234567890',
          ccmId: 'team', vehicleId: 'late-sequence-vehicle',
        } });
        const changed = await request(ccm, 'GET', `/call-list?search=${marker}&limit=50`);
        assert.equal(changed.body.records.some((row) => row.customerId === 'late-sequence'), true);
        assert.equal(changed.body.records.some((row) => row.id === second.id), false);
        const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId);
        assert.equal(next.body.hasNext, false);
        const previous = await request(ccm, 'POST', '/customer-navigation/previous', { token: created.body.token });
        assert.equal(previous.body.customer.id, first.customerId);
      } finally {
        await prisma.masterCallList.deleteMany({ where: { id: 'late-sequence-master' } });
        await prisma.vehicle.deleteMany({ where: { id: 'late-sequence-vehicle' } });
        await prisma.physicalVehicle.deleteMany({ where: { id: 'late-sequence-physical' } });
        await prisma.customer.deleteMany({ where: { id: 'late-sequence' } });
        for (const suffix of ['a', 'b']) {
          await prisma.masterCallList.update({ where: { id: `row-due6-${suffix}` }, data: { customerName: `due6-${suffix}` } });
        }
      }
    });
    await t.test('warranty contact and follow-up changes do not rebuild the sequence', async () => {
      const filters = { search: 'warranty', serviceListFilters: {
        contactStatus: 'Not contacted', followUpStatus: 'notScheduled',
      } };
      const list = await request(ccm, 'GET', '/warranty?search=warranty&contactStatus=Not%20contacted&followUpStatus=notScheduled');
      const [first, second] = list.body.records;
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'warranty', rowId: first.id, filters }, customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      try {
        await prisma.followUp.create({ data: {
          id: 'stale-warranty-followup', customerId: second.customerId, vehicleId: second.vehicleId,
          ccmId: 'team', source: 'WARRANTY', followUpAt: calendarDate(1), category: 'callback',
        } });
        await prisma.callLog.create({ data: {
          id: 'stale-warranty-call', customerId: second.customerId, vehicleId: second.vehicleId,
          ccmId: 'team', callSource: 'WARRANTY', outcome: 'CONTACTED',
        } });
        await prisma.followUp.update({ where: { id: 'stale-warranty-followup' }, data: { followUpAt: calendarDate(2) } });
        const changed = await request(ccm, 'GET', '/warranty?search=warranty&contactStatus=Not%20contacted&followUpStatus=notScheduled');
        assert.equal(changed.body.records.some((row) => row.id === second.id), false);
        const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId);
      } finally {
        await prisma.followUp.deleteMany({ where: { id: 'stale-warranty-followup' } });
        await prisma.callLog.deleteMany({ where: { id: 'stale-warranty-call' } });
      }
    });
    await t.test('stored targets cannot bypass current team, identity, or role checks', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const [first, second] = list.body.records;
      const create = () => request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } }, customerId: first.customerId,
      });
      await prisma.customer.create({ data: {
        id: 'foreign-navigation-customer', customerCode: 'foreign-navigation-customer', fullName: 'foreign', ccmId: 'other-team',
      } });
      await prisma.physicalVehicle.create({ data: { id: 'foreign-navigation-physical', vin: 'FOREIGN-NAVIGATION' } });
      await prisma.vehicle.create({ data: {
        id: 'foreign-navigation-vehicle', vin: 'FOREIGN-NAVIGATION', physicalVehicleId: 'foreign-navigation-physical',
        customerId: 'foreign-navigation-customer', ccmId: 'other-team',
      } });
      try {
        for (const target of [
          { ...second, rowId: second.id, customerId: 'foreign-navigation-customer', vehicleId: 'foreign-navigation-vehicle', milestoneId: null },
          { rowId: second.id, customerId: second.customerId, vehicleId: null, milestoneId: null },
        ]) {
          const created = await create();
          assert.equal(created.status, 200);
          const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
          await admin.query(`UPDATE customer_navigation_sequences
            SET entries = jsonb_set(entries, '{1}', $2::jsonb) WHERE "tokenHash" = $1`, [hash, JSON.stringify(target)]);
          const denied = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
          assert.equal(denied.status, 410, JSON.stringify(denied.body));
          assert.equal(denied.body.customer, undefined);
        }
        const changedIdentity = await create();
        await prisma.vehicle.update({ where: { id: second.vehicleId }, data: { customerId: 'foreign-navigation-customer' } });
        const deniedIdentity = await request(ccm, 'POST', '/customer-navigation/next', { token: changedIdentity.body.token });
        assert.equal(deniedIdentity.status, 410, JSON.stringify(deniedIdentity.body));
        assert.equal(deniedIdentity.body.customer, undefined);
        await prisma.vehicle.update({ where: { id: second.vehicleId }, data: { customerId: second.customerId } });
        const changedRole = await create();
        await prisma.user.update({ where: { id: ccm.id }, data: { role: 'GM' } });
        const deniedRole = await request(ccm, 'POST', '/customer-navigation/next', { token: changedRole.body.token });
        assert.equal(deniedRole.status, 403, JSON.stringify(deniedRole.body));
        assert.equal(deniedRole.body.customer, undefined);
      } finally {
        await prisma.user.update({ where: { id: ccm.id }, data: { role: 'CCM' } });
        await prisma.vehicle.update({ where: { id: second.vehicleId }, data: { customerId: second.customerId } });
        await prisma.vehicle.deleteMany({ where: { id: 'foreign-navigation-vehicle' } });
        await prisma.physicalVehicle.deleteMany({ where: { id: 'foreign-navigation-physical' } });
        await prisma.customer.deleteMany({ where: { id: 'foreign-navigation-customer' } });
      }
    });
    await t.test('Admin, GM and Free-Service CRE retain their navigation access rules', async () => {
      const administrator = await prisma.user.create({ data: {
        id: 'navigation-role-admin', name: 'Admin', password: 'unused', role: 'ADMIN',
      } });
      const gm = await prisma.user.create({ data: {
        id: 'navigation-role-gm', name: 'GM', password: 'unused', role: 'GM',
      } });
      const freeCre = await prisma.user.create({ data: {
        id: 'navigation-role-free-cre', name: 'Free CRE', password: 'unused', role: 'FREE_SERVICE_CRE', ccmId: 'team',
      } });
      try {
        await prisma.user.update({ where: { id: ccm.id }, data: { gmId: gm.id } });
        for (const actor of [administrator, gm]) {
          const list = await request(actor, 'GET', '/call-list?search=due6&limit=50');
          const [first, second] = list.body.records;
          const created = await request(actor, 'POST', '/customer-navigation', {
            origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } }, customerId: first.customerId,
          });
          assert.equal(created.status, 200, JSON.stringify(created.body));
          const next = await request(actor, 'POST', '/customer-navigation/next', { token: created.body.token });
          assert.equal(next.status, 200, JSON.stringify(next.body));
          assert.equal(next.body.customer.id, second.customerId);
        }
        for (const list of ['master', 'free_service']) {
          const denied = await request(freeCre, 'POST', '/customer-navigation', {
            origin: { list, rowId: 'row-due6-a', filters: { search: 'due6', serviceListFilters: {} } },
            customerId: 'due6-a',
          });
          assert.equal(denied.status, 403, JSON.stringify(denied.body));
        }
      } finally {
        await prisma.user.update({ where: { id: ccm.id }, data: { gmId: null } });
        await prisma.user.deleteMany({ where: { id: { in: [administrator.id, gm.id, freeCre.id] } } });
      }
    });
    await t.test('all five sequences preserve ordering across a real list page boundary', async () => {
      const owner = await prisma.user.create({ data: {
        id: 'page-navigation-ccm', name: 'Page CCM', password: 'unused', role: 'CCM', ccmId: 'page-navigation',
      } });
      for (const [kind, item] of [
        ['due6', cases[0]], ['due12', cases[1]], ['warranty', cases[2]], ['free', cases[3]], ['master', cases[4]],
      ]) {
        const prefix = `page-${{ due6: 'six', due12: 'year', warranty: 'w', free: 'f', master: 'm' }[kind]}`;
        const customers = [];
        const physicalVehicles = [];
        const vehicles = [];
        const masters = [];
        const visits = [];
        for (let index = 0; index < 51; index += 1) {
          const id = `${prefix}-${String(index).padStart(3, '0')}`;
          const physicalId = `physical-${id}`;
          const vehicleId = `vehicle-${id}`;
          customers.push({ id, customerCode: id, fullName: id, ccmId: owner.ccmId });
          physicalVehicles.push({ id: physicalId, vin: `VIN-${id}` });
          vehicles.push({
            id: vehicleId, vin: `VIN-${id}`, physicalVehicleId: physicalId, customerId: id, ccmId: owner.ccmId,
            saleDate: kind === 'free' ? calendarDate(-2) : kind === 'warranty' ? calendarDate(-35) : calendarDate(-48),
          });
          masters.push({
            id: `row-${id}`, customerName: id, mobileNumber: '1234567890', vin: `VIN-${id}`,
            ccmId: owner.ccmId, vehicleId,
          });
          if (kind === 'due6' || kind === 'due12') visits.push({
            id: `visit-${id}`, repairOrderNo: `RO-${id}`, normalizedRepairOrderNo: `RO-${id}`,
            customerId: id, vehicleId, physicalVehicleId: physicalId, ccmId: owner.ccmId,
            visitDate: calendarDate(kind === 'due6' ? -6 : -12), importedDetails: { workType: 'Paid Service' },
          });
        }
        await prisma.customer.createMany({ data: customers });
        await prisma.physicalVehicle.createMany({ data: physicalVehicles });
        await prisma.vehicle.createMany({ data: vehicles });
        await prisma.masterCallList.createMany({ data: masters });
        if (visits.length) await prisma.workshopVisit.createMany({ data: visits });
        const endpoint = item.list === 'master' ? '/call-list'
          : item.list === 'warranty' ? '/warranty'
            : item.list === 'free_service' ? '/free-service' : '/call-list/due';
        const query = new URLSearchParams({ search: prefix, limit: '50', offset: '0' });
        if (kind === 'due6' || kind === 'due12') query.set('window', kind === 'due6' ? '6m' : '1y');
        const firstPage = await request(owner, 'GET', `${endpoint}?${query}`);
        assert.equal(firstPage.status, 200, JSON.stringify(firstPage.body));
        assert.equal(firstPage.body.records.length, 50, kind);
        assert.equal(firstPage.body.hasMore, true, kind);
        query.set('offset', '50');
        if (firstPage.body.nextCursor) query.set('cursor', firstPage.body.nextCursor);
        const secondPage = await request(owner, 'GET', `${endpoint}?${query}`);
        assert.equal(secondPage.status, 200, JSON.stringify(secondPage.body));
        assert.equal(secondPage.body.records.length, 1, kind);
        const first = firstPage.body.records.at(-1);
        const second = secondPage.body.records[0];
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: item.list, rowId: first.id, filters: { search: prefix, serviceListFilters: {} } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const next = await request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId, kind);
        assert.equal(next.body.vehicleId, second.vehicleId, kind);
        assert.equal((await request(owner, 'POST', '/customer-navigation/previous', { token: created.body.token })).body.customer.id, first.customerId);
        assert.equal((await request(owner, 'DELETE', '/customer-navigation', { token: created.body.token })).status, 204);
      }
    });
    await t.test('CRE navigation uses the same assigned list scope', async () => {
      for (const item of cases) {
        const list = await request(cre, 'GET', item.path);
        assert.equal(list.status, 200);
        const [first, second] = list.body.records;
        assert.ok(first && second, item.list);
        const origin = { list: item.list, rowId: first.id, filters: { search: item.search, serviceListFilters: {} } };
        const created = await request(cre, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const next = await request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId);
      }
    });
    const browserPath = process.env.CUSTOMER_NAVIGATION_BROWSER
      || (process.platform === 'win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : '/usr/bin/google-chrome');
    await t.test('browser starts navigation before the profile finishes and reveals both together', { skip: !existsSync(browserPath) }, async () => {
      const { chromium } = await import('playwright-core');
      const localBrowser = await chromium.launch({ executablePath: browserPath, headless: true });
      let releaseProfile;
      let releaseNavigation;
      let navigationStarted;
      const profileGate = new Promise((resolve) => { releaseProfile = resolve; });
      const navigationGate = new Promise((resolve) => { releaseNavigation = resolve; });
      const navigationRequest = new Promise((resolve) => { navigationStarted = resolve; });
      try {
        const page = await localBrowser.newPage();
        const list = await request(ccm, 'GET', '/call-list/due?window=6m&search=due6');
        const [first, second] = list.body.records;
        const authorization = `Bearer ${await bearer(ccm)}`;
        await page.route('**/api/v1/**', (route) => route.continue({
          headers: { ...route.request().headers(), authorization },
        }));
        await page.route(`**/api/v1/customers/${first.customerId}`, async (route) => {
          await profileGate;
          await route.continue({ headers: { ...route.request().headers(), authorization } });
        });
        await page.route('**/api/v1/customer-navigation', async (route) => {
          navigationStarted();
          await navigationGate;
          await route.continue({ headers: { ...route.request().headers(), authorization } });
        });
        await page.goto(`${base.replace('/api/v1', '')}/customers/due-6-month`);
        await Promise.all([
          page.waitForResponse((response) => response.url().includes('search=due6') && response.url().includes('/call-list/due')),
          page.getByRole('searchbox').first().fill('due6'),
        ]);
        await page.getByRole('button', { name: first.name, exact: true }).click();
        let timer;
        try {
          await Promise.race([
            navigationRequest,
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Navigation waited for the profile request.')), 10000); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        const profileResponse = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/v1/customers/${first.customerId}`);
        releaseProfile();
        await profileResponse;
        assert.equal(await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).count(), 0);
        releaseNavigation();
        const navigation = page.getByRole('navigation', { name: 'Customer list navigation' });
        await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        const previousButton = navigation.getByRole('button', { name: 'Previous' });
        const nextButton = navigation.getByRole('button', { name: 'Next' });
        const header = page.locator('.customer-profile-topbar');
        const back = header.getByRole('button', { name: 'Back' });
        const [headerBox, navigationBox, backBox, previousBox, nextBox] = await Promise.all([
          header.boundingBox(), navigation.boundingBox(), back.boundingBox(), previousButton.boundingBox(), nextButton.boundingBox(),
        ]);
        assert.ok(Math.abs((navigationBox.x + navigationBox.width / 2) - (headerBox.x + headerBox.width / 2)) < 1);
        assert.ok(Math.abs((navigationBox.y + navigationBox.height / 2) - (backBox.y + backBox.height / 2)) < 1);
        assert.ok(Math.abs(previousBox.width - nextBox.width) < 1);
        assert.equal(await previousButton.locator('svg').count(), 1);
        assert.equal(await nextButton.locator('svg').count(), 1);
        await page.setViewportSize({ width: 375, height: 800 });
        const [mobileHeader, mobileNavigation, mobileBack, mobilePrevious, mobileNext] = await Promise.all([
          header.boundingBox(), navigation.boundingBox(), back.boundingBox(), previousButton.boundingBox(), nextButton.boundingBox(),
        ]);
        assert.ok(mobileNavigation.x >= mobileHeader.x && mobileNavigation.x + mobileNavigation.width <= mobileHeader.x + mobileHeader.width);
        assert.ok(Math.abs((mobileNavigation.y + mobileNavigation.height / 2) - (mobileBack.y + mobileBack.height / 2)) < 1);
        assert.ok(Math.abs(mobilePrevious.width - mobileNext.width) < 1);
        await page.setViewportSize({ width: 1280, height: 720 });
        await navigation.getByRole('button', { name: 'Next' }).click();
        await page.getByRole('heading', { name: second.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.goBack();
        await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.goForward();
        await page.getByRole('heading', { name: second.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.reload();
        await page.getByRole('heading', { name: second.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });

        await page.route('**/api/v1/customer-navigation/validate', (route) =>
          route.fulfill({ status: 403, json: { message: 'Navigation access revoked' } }));
        await page.goBack();
        await page.getByText('Navigation access revoked', { exact: true }).waitFor({ timeout: 20000 });
        assert.equal(await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).count(), 0);

        await page.goto(`${base.replace('/api/v1', '')}/customers/due-6-month`);
        await Promise.all([
          page.waitForResponse((response) => response.url().includes('search=due6') && response.url().includes('/call-list/due')),
          page.getByRole('searchbox').first().fill('due6'),
        ]);
        await page.route('**/api/v1/customer-navigation', (route) => route.abort('failed'));
        await page.getByRole('button', { name: first.name, exact: true }).click();
        await page.getByText('Customer navigation is unavailable.', { exact: true }).waitFor({ timeout: 20000 });
        await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        assert.equal(await page.getByRole('navigation', { name: 'Customer list navigation' }).count(), 0);
      } finally {
        releaseProfile();
        releaseNavigation();
        await localBrowser.close();
      }
    });
    await t.test('browser opens all five lists and moves between profiles', { skip: !existsSync(browserPath) }, async () => {
      const { chromium } = await import('playwright-core');
      browser = await chromium.launch({
        executablePath: browserPath,
        headless: true,
      });
      const page = await browser.newPage();
      await page.route('**/api/v1/**', async (route) => route.continue({
        headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(ccm)}` },
      }));
      const paths = {
        due_6_month: '/customers/due-6-month',
        due_1_year: '/customers/due-1-year',
        warranty: '/customers/warranty',
        free_service: '/customers/free-service',
        master: '/master-call-list',
      };
      for (const item of cases) {
        const list = await request(ccm, 'GET', item.path);
        assert.equal(list.status, 200);
        const [first, second] = list.body.records;
        assert.ok(first && second, item.list);
        await page.goto(`${base.replace('/api/v1', '')}${paths[item.list]}`);
        const apiPath = new URL(`${base}${item.path}`).pathname;
        await Promise.all([
          page.waitForResponse((response) => {
            const requested = new URL(response.url());
            return requested.pathname === apiPath && requested.searchParams.get('search') === item.search && response.status() === 200;
          }, { timeout: 20000 }),
          page.getByRole('searchbox').first().fill(item.search),
        ]);
        const customer = page.getByRole('button', { name: first.name, exact: true });
        await customer.waitFor({ state: 'visible', timeout: 20000 });
        await customer.click();
        await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        const navigation = page.getByRole('navigation', { name: 'Customer list navigation' });
        await navigation.waitFor({ timeout: 20000 });
        assert.equal(await navigation.getByRole('button', { name: 'Previous' }).isDisabled(), true);
        await navigation.getByRole('button', { name: 'Next' }).click();
        await page.getByRole('heading', { name: second.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.locator('nav[aria-label="Customer list navigation"] button:has-text("Previous"):not([disabled])').waitFor({ timeout: 20000 });
        await page.goBack();
        await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await navigation.getByRole('button', { name: 'Next' }).waitFor({ state: 'visible', timeout: 20000 });
        await page.goForward();
        await page.getByRole('heading', { name: second.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.reload();
        await page.getByRole('heading', { name: second.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.locator('nav[aria-label="Customer list navigation"] button:has-text("Previous"):not([disabled])').waitFor({ timeout: 20000 });
        if (list.body.records.length === 2) {
          assert.equal(await navigation.getByRole('button', { name: 'Next' }).isDisabled(), true);
        }
        await navigation.getByRole('button', { name: 'Previous' }).click();
        await page.getByRole('heading', { name: first.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
      }
      for (const item of followUpCases) {
        const list = await request(ccm, 'GET', `/follow-ups?source=${item.source}&search=${item.search}`);
        const [first, second] = list.body.followUps;
        const path = item.source === 'FREE_SERVICE' ? '/follow-ups/free-service' : '/follow-ups/warranty';
        await page.goto(`${base.replace('/api/v1', '')}${path}`);
        await Promise.all([
          page.waitForResponse((response) => {
            const requested = new URL(response.url());
            return requested.pathname === '/api/v1/follow-ups'
              && requested.searchParams.get('source') === item.source
              && requested.searchParams.get('search') === item.search
              && response.status() === 200;
          }, { timeout: 20000 }),
          page.getByRole('searchbox').first().fill(item.search),
        ]);
        await page.getByRole('button', { name: first.customer.fullName, exact: true }).waitFor({ timeout: 20000 });
        await page.getByRole('button', { name: first.customer.fullName, exact: true }).click();
        await page.getByRole('heading', { name: first.customer.fullName, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        const navigation = page.getByRole('navigation', { name: 'Customer list navigation' });
        await navigation.waitFor({ timeout: 20000 });
        await navigation.getByRole('button', { name: 'Next' }).click();
        await page.getByRole('heading', { name: second.customer.fullName, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.goBack();
        await page.getByRole('heading', { name: first.customer.fullName, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.goForward();
        await page.getByRole('heading', { name: second.customer.fullName, exact: true, level: 3 }).waitFor({ timeout: 20000 });
      }
      const dueListForWitness = await request(ccm, 'GET', '/call-list/due?window=6m&search=due6');
      const [witnessFirst, witnessSecond] = dueListForWitness.body.records;
      await page.goto(`${base.replace('/api/v1', '')}/customers/due-6-month`);
      await Promise.all([
        page.waitForResponse((response) => response.url().includes('search=due6') && response.url().includes('/call-list/due')),
        page.getByRole('searchbox').first().fill('due6'),
      ]);
      await page.getByRole('button', { name: witnessFirst.name, exact: true }).click();
      await page.getByRole('navigation', { name: 'Customer list navigation' }).waitFor({ timeout: 20000 });
      const priorCustomer = await prisma.customer.findUniqueOrThrow({ where: { id: witnessSecond.customerId } });
      const directRequests = [];
      const observeRequest = (req) => {
        if (req.method() === 'GET' && new URL(req.url()).pathname === `/api/v1/customers/${witnessSecond.customerId}`) {
          directRequests.push(req.url());
        }
      };
      page.on('request', observeRequest);
      const witnessRoute = async (route) => {
        const result = await route.fetch({
          headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(ccm)}` },
        });
        assert.equal(result.status(), 200);
        await prisma.customer.update({
          where: { id: witnessSecond.customerId }, data: { fullName: 'Changed after navigation commit' },
        });
        await route.fulfill({ response: result });
      };
      await page.route('**/api/v1/customer-navigation/next', witnessRoute);
      try {
        await page.getByRole('navigation', { name: 'Customer list navigation' }).getByRole('button', { name: 'Next' }).click();
        await page.getByRole('heading', { name: priorCustomer.fullName, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.getByRole('navigation', { name: 'Customer list navigation' }).waitFor({ timeout: 20000 });
        assert.deepEqual(directRequests, []);
        assert.equal(await page.getByText('Changed after navigation commit', { exact: true }).count(), 0);
      } finally {
        await page.unroute('**/api/v1/customer-navigation/next', witnessRoute);
        page.off('request', observeRequest);
        await prisma.customer.update({ where: { id: priorCustomer.id }, data: { fullName: priorCustomer.fullName } });
      }
      const openDueForNavigation = async () => {
        await page.goto(`${base.replace('/api/v1', '')}/customers/due-6-month`);
        await Promise.all([
          page.waitForResponse((response) => response.url().includes('search=due6') && response.url().includes('/call-list/due')),
          page.getByRole('searchbox').first().fill('due6'),
        ]);
        await page.getByRole('button', { name: witnessFirst.name, exact: true }).click();
      };
      for (const phase of ['create', 'validate']) {
        for (const status of [401, 403, 404]) {
          const pattern = phase === 'create'
            ? '**/api/v1/customer-navigation' : '**/api/v1/customer-navigation/validate';
          const message = `Navigation ${phase} denied ${status}`;
          const deny = (route) => route.fulfill({ status, json: { message } });
          await page.route(pattern, deny);
          try {
            await openDueForNavigation();
            await page.getByText(message, { exact: true }).waitFor({ timeout: 20000 });
            assert.equal(await page.getByRole('heading', { name: witnessFirst.name, exact: true, level: 3 }).count(), 0);
          } finally {
            await page.unroute(pattern, deny);
          }
        }
      }
      for (const phase of ['create', 'validate']) {
        const pattern = phase === 'create'
          ? '**/api/v1/customer-navigation' : '**/api/v1/customer-navigation/validate';
        const failNetwork = (route) => route.abort('failed');
        await page.route(pattern, failNetwork);
        try {
          await openDueForNavigation();
          await page.getByText('Customer navigation is unavailable.', { exact: true }).waitFor({ timeout: 20000 });
          assert.equal(await page.getByRole('navigation', { name: 'Customer list navigation' }).count(), 0);
          await page.getByRole('heading', { name: witnessFirst.name, exact: true, level: 3 })
            .waitFor({ state: phase === 'create' ? 'visible' : 'hidden', timeout: 20000 });
          assert.equal(await page.getByRole('heading', { name: witnessFirst.name, exact: true, level: 3 }).count(),
            phase === 'create' ? 1 : 0, `Unexpected profile state after ${phase} network failure`);
        } finally {
          await page.unroute(pattern, failNetwork);
        }
      }
      let releaseValidation;
      let validationStarted;
      const validationHeld = new Promise((resolve) => { validationStarted = resolve; });
      const allowDenial = new Promise((resolve) => { releaseValidation = resolve; });
      const denyAfterHistory = async (route) => {
        validationStarted();
        await allowDenial;
        await route.fulfill({ status: 403, json: { message: 'Navigation access revoked' } });
      };
      let historyLoaded;
      const historyResponse = new Promise((resolve) => { historyLoaded = resolve; });
      const callHistory = async (route) => {
        await route.fulfill({ json: { callLogs: [{
          id: 'sensitive-call', customerId: witnessFirst.customerId, createdAt: new Date().toISOString(),
          outcome: 'CONNECTED', notes: 'Sensitive call history marker',
        }] } });
        historyLoaded();
      };
      await page.route('**/api/v1/call-logs?*', callHistory);
      await page.route('**/api/v1/customer-navigation/validate', denyAfterHistory);
      try {
        await openDueForNavigation();
        await validationHeld;
        await historyResponse;
        assert.equal(await page.getByText('Sensitive call history marker', { exact: true }).count(), 0);
        releaseValidation();
        await page.getByText('Navigation access revoked', { exact: true }).waitFor({ timeout: 20000 });
        assert.equal(await page.getByText('Sensitive call history marker', { exact: true }).count(), 0);
        assert.equal(await page.getByRole('heading', { name: witnessFirst.name, exact: true, level: 3 }).count(), 0);
      } finally {
        releaseValidation();
        await page.unroute('**/api/v1/customer-navigation/validate', denyAfterHistory);
        await page.unroute('**/api/v1/call-logs?*', callHistory);
      }
      const validateWitness = async (route) => {
        const result = await route.fetch({
          headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(ccm)}` },
        });
        assert.equal(result.status(), 200);
        const data = await result.json();
        data.customer.name = 'Validated profile witness';
        data.customer.customerName = 'Validated profile witness';
        await route.fulfill({ response: result, json: data });
      };
      await page.route('**/api/v1/customer-navigation/validate', validateWitness);
      try {
        await openDueForNavigation();
        await page.getByRole('heading', { name: 'Validated profile witness', exact: true, level: 3 }).waitFor({ timeout: 20000 });
        assert.equal(await page.getByRole('heading', { name: witnessFirst.name, exact: true, level: 3 }).count(), 0);
      } finally {
        await page.unroute('**/api/v1/customer-navigation/validate', validateWitness);
      }
      const masterList = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const masterFirst = masterList.body.records[0];
      const dateDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric' })
        .format(new Date(masterFirst.dueDate));
      await page.goto(`${base.replace('/api/v1', '')}/master-call-list`);
      const masterFilters = page.locator('[aria-label="Master Call List filters"]');
      await masterFilters.getByRole('searchbox').fill('due6');
      await Promise.all([
        page.waitForResponse((response) => response.url().includes('/call-list?')
          && new URL(response.url()).searchParams.get('dateDay') === dateDay),
        masterFilters.getByLabel('Date', { exact: true }).selectOption(dateDay),
      ]);
      await page.getByRole('button', { name: masterFirst.name, exact: true }).click();
      await page.getByRole('heading', { name: masterFirst.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
      assert.equal(await page.getByRole('navigation', { name: 'Customer list navigation' }).count(), 0);
      const dueList = await request(ccm, 'GET', '/call-list/due?window=6m');
      const firstDue = dueList.body.records[0];
      await page.goto(`${base.replace('/api/v1', '')}/customers/due-6-month`);
      await page.getByRole('button', { name: firstDue.name, exact: true }).click({ timeout: 20000 });
      await page.getByRole('navigation', { name: 'Customer list navigation' }).waitFor({ timeout: 20000 });
      await admin.query('UPDATE customer_navigation_sequences SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE "ownerId" = $1', [ccm.id]);
      await page.getByRole('navigation', { name: 'Customer list navigation' }).getByRole('button', { name: 'Next' }).click();
      await page.getByText('Navigation context is invalid or expired.', { exact: true }).waitFor({ timeout: 20000 });
      assert.equal(await page.getByRole('navigation', { name: 'Customer list navigation' }).count(), 0);
      assert.equal(await page.getByRole('heading', { name: firstDue.name, exact: true, level: 3 }).count(), 0);
      const directPage = await browser.newPage();
      await directPage.route('**/api/v1/**', async (route) => route.continue({
        headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(ccm)}` },
      }));
      const navigationRequests = [];
      directPage.on('request', (req) => {
        if (new URL(req.url()).pathname.startsWith('/api/v1/customer-navigation')) navigationRequests.push(req.url());
      });
      await directPage.goto(`${base.replace('/api/v1', '')}/customers/due6-a`);
      await directPage.getByRole('heading', { name: 'due6-a', exact: true, level: 3 }).waitFor({ timeout: 20000 });
      assert.equal(await directPage.getByRole('navigation', { name: 'Customer list navigation' }).count(), 0);
      assert.deepEqual(navigationRequests, []);
      await directPage.close();
      const racePage = await browser.newPage();
      await racePage.route('**/api/v1/**', async (route) => route.continue({
        headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(ccm)}` },
      }));
      const raceList = await request(ccm, 'GET', '/call-list/due?window=6m&search=due6');
      const [oldTarget, newTarget] = raceList.body.records;
      const raceOrigin = {
        list: 'due_6_month', rowId: newTarget.id,
        filters: { search: 'due6', serviceListFilters: {} },
      };
      const raceSequence = await request(ccm, 'POST', '/customer-navigation', {
        origin: raceOrigin, customerId: newTarget.customerId,
      });
      assert.equal(raceSequence.status, 200, JSON.stringify(raceSequence.body));
      let releaseOld;
      let oldStarted;
      const oldResponseHeld = new Promise((resolve) => { oldStarted = resolve; });
      const releaseOldResponse = new Promise((resolve) => { releaseOld = resolve; });
      const oldProfileRoute = async (route) => {
        const result = await route.fetch({
          headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(ccm)}` },
        });
        oldStarted();
        await releaseOldResponse;
        await route.fulfill({ response: result });
      };
      await racePage.route(`**/api/v1/customers/${oldTarget.customerId}`, oldProfileRoute);
      try {
        await racePage.goto(`${base.replace('/api/v1', '')}/customers/${oldTarget.customerId}`);
        await oldResponseHeld;
        await racePage.evaluate(({ customerId, origin, token }) => {
          window.history.pushState({ usr: { listOrigin: origin, navigationToken: token }, key: 'race-target', idx: 1 },
            '', `/customers/${encodeURIComponent(customerId)}`);
          window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
        }, { customerId: newTarget.customerId, origin: raceOrigin, token: raceSequence.body.token });
        await racePage.getByRole('heading', { name: newTarget.name, exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await racePage.getByRole('navigation', { name: 'Customer list navigation' }).waitFor({ timeout: 20000 });
        await Promise.all([
          racePage.waitForResponse((response) =>
            new URL(response.url()).pathname === `/api/v1/customers/${oldTarget.customerId}`, { timeout: 20000 }),
          Promise.resolve().then(releaseOld),
        ]);
        assert.equal(await racePage.getByRole('heading', { name: oldTarget.name, exact: true, level: 3 }).count(), 0);
        assert.equal(await racePage.getByRole('heading', { name: newTarget.name, exact: true, level: 3 }).count(), 1);
      } finally {
        releaseOld();
        await racePage.unroute(`**/api/v1/customers/${oldTarget.customerId}`, oldProfileRoute);
        await racePage.close();
      }
      await page.close();
    });
    await t.test('concurrent requests cannot advance the same position twice', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const [first, second] = list.body.records;
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      const results = await Promise.all([
        request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token }),
        request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token }),
      ]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
      assert.equal(results.find(({ status }) => status === 200).body.customer.id, second.customerId);
      assert.equal((await request(ccm, 'POST', '/customer-navigation/validate', { token: created.body.token })).body.customer.id, second.customerId);
    });
    for (const sqlstate of ['40P01', '40001']) {
      await t.test(`navigation succeeds once after a transient PostgreSQL ${sqlstate}`, async () => {
        const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
        const [first, second] = list.body.records;
        const created = await request(ccm, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
        const originalQuery = pg.Client.prototype.query;
        let attempts = 0;
        pg.Client.prototype.query = function (...args) {
          const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
          const result = originalQuery.apply(this, args);
          if (!/UPDATE "customer_navigation_sequences" SET "position"/i.test(sql)
            || !result || typeof result.then !== 'function') return result;
          return result.then(async (value) => {
            attempts += 1;
            if (attempts === 1) {
              await originalQuery.call(this, `DO $$ BEGIN RAISE EXCEPTION 'injected test failure' USING ERRCODE = '${sqlstate}'; END $$`);
            }
            return value;
          });
        };
        try {
          const result = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
          assert.equal(result.status, 200, JSON.stringify(result.body));
          assert.equal(result.body.customer.id, second.customerId);
          assert.equal(attempts, 2);
          const sequence = await admin.query('SELECT position, version::text FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
          assert.deepEqual(sequence.rows, [{ position: 1, version: '1' }]);
        } finally {
          pg.Client.prototype.query = originalQuery;
        }
      });
    }
    async function waitForSequenceUpdate() {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await admin.query('SELECT pg_stat_clear_snapshot()');
        const waiting = await admin.query(`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FROM "customer_navigation_sequences"%FOR UPDATE%'
        `);
        if (waiting.rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('Navigation did not reach the blocked sequence update.');
    }
    async function lockSequence(token) {
      const hash = createHash('sha256').update(token, 'ascii').digest('hex');
      await admin.query('BEGIN');
      const result = await admin.query('SELECT 1 FROM customer_navigation_sequences WHERE "tokenHash" = $1 FOR UPDATE', [hash]);
      assert.equal(result.rowCount, 1);
      return hash;
    }
    async function waitForLock(predicate, parameters = []) {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await admin.query('SELECT pg_stat_clear_snapshot()');
        const result = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND ${predicate}`, parameters);
        if (result.rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('Expected PostgreSQL lock wait was not observed.');
    }
    async function sequencePosition(token) {
      const hash = createHash('sha256').update(token, 'ascii').digest('hex');
      const result = await admin.query('SELECT position FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
      return result.rows[0]?.position ?? null;
    }
    async function createWriterRaceFixture(prefix, includeAllocation = false) {
      const team = `${prefix}-team`;
      const owner = await prisma.user.create({
        data: { id: `${prefix}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team },
      });
      const administrator = await prisma.user.create({
        data: { id: `${prefix}-admin`, name: 'Admin', password: 'unused', role: 'ADMIN' },
      });
      const cre = await prisma.user.create({
        data: { id: `${prefix}-cre`, name: 'CRE', password: 'unused', role: 'CRE', ccmId: team },
      });
      const replacement = await prisma.user.create({
        data: { id: `${prefix}-replacement`, name: 'Replacement', password: 'unused', role: 'CRE', ccmId: team },
      });
      const targetCcm = await prisma.user.create({
        data: { id: `${prefix}-target-ccm`, name: 'Target CCM', password: 'unused', role: 'CCM', ccmId: `${team}-new` },
      });
      for (const suffix of ['a', 'b']) {
        const id = `${prefix}-${suffix}`;
        const customer = await prisma.customer.create({
          data: { id, customerCode: id, fullName: id, ccmId: team },
        });
        const physical = await prisma.physicalVehicle.create({
          data: { id: `physical-${id}`, vin: `VIN-${id}` },
        });
        const vehicle = await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`,
          vin: physical.vin,
          physicalVehicleId: physical.id,
          customerId: customer.id,
          ccmId: team,
        } });
        const record = await prisma.masterCallList.create({ data: {
          id: `row-${id}`,
          customerName: id,
          mobileNumber: '1234567890',
          vin: vehicle.vin,
          ccmId: team,
          ownerUserId: cre.id,
          vehicleId: vehicle.id,
        } });
        if (includeAllocation) {
          await prisma.allocation.create({ data: {
            id: `allocation-${id}`,
            vehicleId: vehicle.id,
            creId: cre.id,
            ccmId: team,
            serviceType: 'service',
          } });
        }
      }
      const list = await request(owner, 'GET', `/call-list?search=${prefix}&limit=50`);
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.equal(list.body.records.length, 2);
      const created = await request(owner, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: list.body.records[0].id, filters: { search: prefix } },
        customerId: list.body.records[0].customerId,
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const target = list.body.records[1];
      return {
        owner,
        administrator,
        cre,
        replacement,
        targetCcm,
        records: list.body.records,
        target,
        token: created.body.token,
        physicalVehicleId: (await prisma.vehicle.findUniqueOrThrow({
          where: { id: target.vehicleId }, select: { physicalVehicleId: true },
        })).physicalVehicleId,
      };
    }

    await t.test('creating a navigation context removes expired sequences', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const expired = await request(ccm, 'POST', '/customer-navigation', {
        origin, customerId: first.customerId,
      });
      assert.equal(expired.status, 200);
      const expiredHash = createHash('sha256').update(expired.body.token, 'ascii').digest('hex');
      await admin.query(`UPDATE customer_navigation_sequences
        SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE "tokenHash" = $1`, [expiredHash]);
      const replacement = await request(ccm, 'POST', '/customer-navigation', {
        origin, customerId: first.customerId,
      });
      assert.equal(replacement.status, 200, JSON.stringify(replacement.body));
      assert.equal(await sequencePosition(expired.body.token), null);
      await request(ccm, 'DELETE', '/customer-navigation', { token: replacement.body.token });
    });

    for (const operation of ['deactivation', 'transfer', 'deletion', 'allocation-reassignment']) {
      for (const order of ['writer-first', 'navigation-first']) {
        await t.test(`application ${operation} and navigation serialize in ${order} order`, async () => {
          const fixture = await createWriterRaceFixture(
            `navigation-${operation}-${order}`,
            operation === 'allocation-reassignment',
          );
          const writerRequest = () => {
            if (operation === 'deactivation') {
              return request(fixture.administrator, 'PATCH', `/users/${fixture.cre.id}/status`, {
                status: 'inactive', reason: 'navigation concurrency test',
              });
            }
            if (operation === 'transfer') {
              return request(fixture.administrator, 'PATCH', `/users/${fixture.cre.id}/ccm`, {
                ccmId: fixture.targetCcm.ccmId,
              });
            }
            if (operation === 'deletion') {
              return request(fixture.administrator, 'DELETE', `/users/${fixture.cre.id}`);
            }
            return request(fixture.owner, 'PATCH',
              `/allocations/master-call-list/${fixture.target.id}/assignee`, {
                assigneeId: fixture.replacement.id,
                reason: 'navigation concurrency test',
              });
          };
          let navigation;
          let writer;
          try {
            await admin.query('BEGIN');
            if (order === 'writer-first') {
              if (operation === 'allocation-reassignment') {
                await admin.query('SELECT id FROM master_call_lists WHERE id = $1 FOR UPDATE', [fixture.target.id]);
                writer = writerRequest();
                await waitForLock(`query ILIKE '%master_call_lists%'`);
              } else {
                await admin.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [fixture.cre.id]);
                writer = writerRequest();
                await waitForLock(`query LIKE '%FROM "users"%FOR UPDATE%'`);
              }
              navigation = request(fixture.owner, 'POST', '/customer-navigation/next', {
                token: fixture.token,
              });
              const returnedBeforeWriter = await Promise.race([
                navigation.then(() => true),
                new Promise((resolve) => setTimeout(() => resolve(false), 100)),
              ]);
              assert.equal(returnedBeforeWriter, false);
              assert.equal(await sequencePosition(fixture.token), 0);
              await admin.query('COMMIT');
            } else {
              await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [fixture.physicalVehicleId]);
              navigation = request(fixture.owner, 'POST', '/customer-navigation/next', {
                token: fixture.token,
              });
              await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
              writer = writerRequest();
              await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
              await admin.query('COMMIT');
            }
            const [navigationResult, writerResult] = await Promise.all([navigation, writer]);
            const reassignmentCompletedFirst = operation === 'allocation-reassignment' && order === 'writer-first';
            assert.equal(navigationResult.status, reassignmentCompletedFirst ? 403 : 200, JSON.stringify(navigationResult.body));
            if (reassignmentCompletedFirst) {
              assert.equal(navigationResult.body.customer, undefined);
            } else {
              assert.equal(navigationResult.body.customer.id, fixture.target.customerId);
            }
            assert.equal(writerResult.status, 200, JSON.stringify(writerResult.body));
            assert.equal(await sequencePosition(fixture.token), reassignmentCompletedFirst ? null : 1);
            if (operation === 'deactivation') {
              assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: fixture.cre.id } })).status, 'inactive');
              assert.equal((await prisma.masterCallList.findUnique({ where: { id: fixture.target.id } })).ownerUserId, null);
            } else if (operation === 'transfer') {
              assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: fixture.cre.id } })).ccmId, fixture.targetCcm.ccmId);
              assert.equal((await prisma.masterCallList.findUnique({ where: { id: fixture.target.id } })).ownerUserId, null);
            } else if (operation === 'deletion') {
              assert.equal(await prisma.user.findUnique({ where: { id: fixture.cre.id } }), null);
              assert.ok(await prisma.deletedUserIdentity.findUnique({ where: { id: fixture.cre.id } }));
              assert.equal((await prisma.masterCallList.findUnique({ where: { id: fixture.target.id } })).ownerUserId, null);
            } else {
              assert.equal((await prisma.masterCallList.findUnique({ where: { id: fixture.target.id } })).ownerUserId, fixture.replacement.id);
              assert.equal((await prisma.allocation.findUnique({ where: { id: `allocation-${fixture.target.customerId}` } })).creId, fixture.replacement.id);
            }
          } finally {
            await admin.query('ROLLBACK');
            if (writer) await writer;
            if (navigation) await navigation;
          }
        });
      }
    }
    await t.test('stale versions and malformed tokens do not publish or advance', async () => {
      assert.equal((await request(ccm, 'POST', '/customer-navigation/next', { token: 'invalid' })).status, 400);
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } }, customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const hash = await lockSequence(created.body.token);
      let pending;
      try {
        pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForSequenceUpdate();
        await admin.query('UPDATE customer_navigation_sequences SET version = version + 1 WHERE "tokenHash" = $1', [hash]);
        await admin.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 409);
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), 0);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
      }
    });
    await t.test('invalidation while navigation is in flight prevents publication', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      const hash = await lockSequence(created.body.token);
      let pending;
      try {
        pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForSequenceUpdate();
        await admin.query('DELETE FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
        await admin.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 404);
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), null);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
      }
    });
    await t.test('assignment removal during navigation prevents publication', async () => {
      const list = await request(cre, 'GET', '/call-list?search=due6&limit=50');
      const [first, second] = list.body.records;
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const created = await request(cre, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      await lockSequence(created.body.token);
      let pending;
      try {
        pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForSequenceUpdate();
        await prisma.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: null } });
        assert.equal((await request(cre, 'GET', `/customers/${second.customerId}`)).status, 404);
        await admin.query('COMMIT');
        const result = await pending;
        assert.ok([403, 404, 409, 410].includes(result.status), `Unexpected status ${result.status}`);
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), null);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        await prisma.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: cre.id } });
      }
    });
    await t.test('account deactivation during navigation prevents publication', async () => {
      const list = await request(cre, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const created = await request(cre, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      let pending;
      try {
        await admin.query('BEGIN');
        await admin.query(`UPDATE users SET status = 'inactive' WHERE id = $1`, [cre.id]);
        pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForLock(`query LIKE '%FROM "users"%FOR SHARE%'`);
        await admin.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 403, JSON.stringify(result.body));
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), 0);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        await prisma.user.update({ where: { id: cre.id }, data: { status: 'active' } });
      }
    });
    for (const revocation of ['assignment', 'account']) {
      await t.test(`navigation locks ${revocation} before a concurrent revocation`, async () => {
        const list = await request(cre, 'GET', '/call-list?search=due6&limit=50');
        const [first, second] = list.body.records;
        const created = await request(cre, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        const writer = new pg.Client({ connectionString: url.toString() });
        let pending;
        let write;
        await writer.connect();
        try {
          await admin.query('BEGIN');
          await admin.query(
            revocation === 'assignment'
              ? 'SELECT id FROM vehicles WHERE id = $1 FOR UPDATE'
              : 'SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE',
            [revocation === 'assignment' ? target.id : target.physicalVehicleId],
          );
          pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
          await waitForLock(
            revocation === 'assignment'
              ? `query LIKE '%FROM "vehicles"%FOR SHARE%'`
              : `query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`,
          );
          await writer.query('BEGIN');
          write = revocation === 'assignment'
            ? writer.query('UPDATE master_call_lists SET "ownerUserId" = NULL WHERE id = $1', [second.id])
            : writer.query(`UPDATE users SET status = 'inactive' WHERE id = $1`, [cre.id]);
          await waitForLock('pid = $1 AND cardinality(pg_blocking_pids(pid)) > 0', [writer.processID]);
          assert.equal(await sequencePosition(created.body.token), 0);
          await admin.query('COMMIT');
          const result = await pending;
          assert.equal(result.status, 200, JSON.stringify(result.body));
          assert.equal(result.body.customer.id, second.customerId);
          await write;
          await writer.query('COMMIT');
          assert.equal(await sequencePosition(created.body.token), 1);
        } finally {
          await admin.query('ROLLBACK');
          if (write) await write.catch(() => {});
          await writer.query('ROLLBACK');
          await writer.end();
          if (pending) await pending;
          await prisma.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: cre.id } });
          await prisma.user.update({ where: { id: cre.id }, data: { status: 'active' } });
        }
      });
    }
    await t.test('records inserted after graph discovery are excluded from the navigation response', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const [first, second] = list.body.records;
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
      await prisma.customer.create({ data: {
        id: 'late-graph-customer', customerCode: 'late-graph-customer', fullName: 'late', ccmId: 'team',
      } });
      for (const suffix of ['vehicle', 'history']) {
        await prisma.physicalVehicle.create({ data: { id: `late-physical-${suffix}`, vin: `LATE-${suffix}` } });
      }
      await prisma.vehicle.create({ data: {
        id: 'late-history-vehicle', vin: 'LATE-history', physicalVehicleId: 'late-physical-history',
        customerId: 'late-graph-customer', ccmId: 'team',
      } });
      let pending;
      try {
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        await prisma.vehicle.create({ data: {
          id: 'late-response-vehicle', vin: 'LATE-vehicle', physicalVehicleId: 'late-physical-vehicle',
          customerId: second.customerId, ccmId: 'team',
        } });
        await prisma.allocation.create({ data: {
          id: 'late-response-allocation', vehicleId: second.vehicleId, creId: cre.id,
          ccmId: 'team', serviceType: 'service',
        } });
        await prisma.workshopVisit.create({ data: {
          id: 'late-response-visit', repairOrderNo: 'LATE-RO', normalizedRepairOrderNo: 'LATE-RO',
          customerId: second.customerId, vehicleId: 'late-history-vehicle',
          physicalVehicleId: 'late-physical-history', ccmId: 'team',
        } });
        assert.equal(await sequencePosition(created.body.token), 0);
        await admin.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.customer.vehicles.some(({ id }) => id === 'late-response-vehicle'), false);
        assert.equal(result.body.customer.vehicles.flatMap(({ allocations }) => allocations).some(({ id }) => id === 'late-response-allocation'), false);
        assert.equal(result.body.customer.visits.some(({ id }) => id === 'late-response-visit'), false);
        assert.equal(await sequencePosition(created.body.token), 1);
        const direct = await request(ccm, 'GET', `/customers/${second.customerId}`);
        assert.equal(direct.status, 200);
        assert.equal(direct.body.customer.vehicles.some(({ id }) => id === 'late-response-vehicle'), true);
        assert.equal(direct.body.customer.vehicles.flatMap(({ allocations }) => allocations).some(({ id }) => id === 'late-response-allocation'), true);
        assert.equal(direct.body.customer.visits.some(({ id }) => id === 'late-response-visit'), true);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        await prisma.workshopVisit.deleteMany({ where: { id: 'late-response-visit' } });
        await prisma.allocation.deleteMany({ where: { id: 'late-response-allocation' } });
        await prisma.vehicle.deleteMany({ where: { id: { in: ['late-response-vehicle', 'late-history-vehicle'] } } });
        await prisma.physicalVehicle.deleteMany({ where: { id: { in: ['late-physical-vehicle', 'late-physical-history'] } } });
        await prisma.customer.deleteMany({ where: { id: 'late-graph-customer' } });
      }
    });
    await t.test('failure after sequence update rolls back and publishes no profile', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      await admin.query(`
        CREATE FUNCTION navigation_test_reject_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected navigation update failure'; END $$;
        CREATE TRIGGER navigation_test_reject_update AFTER UPDATE ON customer_navigation_sequences
        FOR EACH ROW EXECUTE FUNCTION navigation_test_reject_update();
      `);
      try {
        const failed = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(failed.status, 500);
        assert.equal(failed.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), 0);
      } finally {
        await admin.query('DROP TRIGGER navigation_test_reject_update ON customer_navigation_sequences');
        await admin.query('DROP FUNCTION navigation_test_reject_update()');
      }
      const retry = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(await sequencePosition(created.body.token), 1);
    });
    await t.test('authorization lock timeout publishes no profile and preserves position', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const originalTransaction = prisma.$transaction;
      try {
        prisma.$transaction = (work, options) => originalTransaction.call(prisma, async (tx) => {
          if (options?.isolationLevel === 'ReadCommitted') await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
          return work(tx);
        }, options);
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [ccm.id]);
        const failed = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(failed.status, 500);
        assert.equal(failed.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), 0);
      } finally {
        await admin.query('ROLLBACK');
        prisma.$transaction = originalTransaction;
      }
      const retry = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(await sequencePosition(created.body.token), 1);
    });
    await t.test('session revocation is ordered against navigation in both directions', async () => {
      const writer = new pg.Client({ connectionString: url.toString() });
      await writer.connect();
      let pending;
      let write;
      try {
        const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
        const [first, second] = list.body.records;
        const create = () => request(ccm, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        const firstContext = await create();
        const secondContext = await create();
        assert.equal(firstContext.status, 200);
        assert.equal(secondContext.status, 200);
        const sessionId = randomUUID();
        const token = jwt.sign({ sub: ccm.id, jti: sessionId }, process.env.JWT_SECRET, { expiresIn: '10m' });
        const { exp } = jwt.decode(token);
        await admin.query('INSERT INTO auth_sessions (id, "userId", "expiresAt") VALUES ($1, $2, to_timestamp($3))',
          [sessionId, ccm.id, exp]);
        const navigate = async (navigationToken) => {
          const response = await fetch(`${base}/customer-navigation/next`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ token: navigationToken }),
          });
          return { status: response.status, body: await response.json() };
        };
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
        pending = navigate(firstContext.body.token);
        await waitForLock(`query LIKE '%FROM public.auth_sessions%FOR SHARE%'`);
        await admin.query('UPDATE auth_sessions SET "revokedAt" = clock_timestamp() WHERE id = $1', [sessionId]);
        await admin.query('COMMIT');
        const revoked = await pending;
        assert.equal(revoked.status, 401);
        assert.equal(revoked.body.customer, undefined);
        assert.equal(await sequencePosition(firstContext.body.token), 0);

        await admin.query('UPDATE auth_sessions SET "revokedAt" = NULL WHERE id = $1', [sessionId]);
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = navigate(secondContext.body.token);
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        await writer.query('BEGIN');
        write = writer.query('UPDATE auth_sessions SET "revokedAt" = clock_timestamp() WHERE id = $1', [sessionId]);
        await waitForLock('pid = $1 AND cardinality(pg_blocking_pids(pid)) > 0', [writer.processID]);
        assert.equal(await sequencePosition(secondContext.body.token), 0);
        await admin.query('COMMIT');
        const allowed = await pending;
        assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
        assert.equal(allowed.body.customer.id, second.customerId);
        await write;
        await writer.query('COMMIT');
        assert.equal(await sequencePosition(secondContext.body.token), 1);
      } finally {
        await admin.query('ROLLBACK');
        if (write) await write.catch(() => {});
        await writer.query('ROLLBACK');
        await writer.end();
        if (pending) await pending;
      }
    });
    await t.test('a surviving allocation witness preserves CRE due-list authorization', async () => {
      const list = await request(cre, 'GET', '/call-list/due?window=6m&search=due6');
      const [first, second] = list.body.records;
      const created = await request(cre, 'POST', '/customer-navigation', {
        origin: { list: 'due_6_month', rowId: first.id, filters: { search: 'due6', serviceListFilters: {} } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      await prisma.allocation.create({ data: {
        id: 'alternate-witness', vehicleId: second.vehicleId, creId: cre.id, ccmId: 'team', serviceType: 'service',
      } });
      let pending;
      try {
        await lockSequence(created.body.token);
        pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForSequenceUpdate();
        await prisma.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: null } });
        await admin.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.customer.id, second.customerId);
        assert.equal(await sequencePosition(created.body.token), 1);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        await prisma.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: cre.id } });
        await prisma.allocation.deleteMany({ where: { id: 'alternate-witness' } });
      }
    });
    await t.test('revoked linked-vehicle history witness prevents profile publication', async () => {
      const list = await request(cre, 'GET', '/call-list?search=due6&limit=50');
      const [first, second] = list.body.records;
      await prisma.customer.create({ data: {
        id: 'history-witness-customer', customerCode: 'history-witness-customer', fullName: 'linked', ccmId: 'team',
      } });
      await prisma.physicalVehicle.create({ data: { id: 'history-witness-physical', vin: 'HISTORY-WITNESS' } });
      await prisma.vehicle.create({ data: {
        id: 'history-witness-vehicle', vin: 'HISTORY-WITNESS', physicalVehicleId: 'history-witness-physical',
        customerId: 'history-witness-customer', ccmId: 'team',
      } });
      await prisma.masterCallList.create({ data: {
        id: 'history-witness-master', customerName: 'linked', mobileNumber: '1234567890',
        vin: 'HISTORY-WITNESS', ccmId: 'team', ownerUserId: cre.id, vehicleId: 'history-witness-vehicle',
      } });
      await prisma.workshopVisit.create({ data: {
        id: 'history-witness-visit', repairOrderNo: 'HISTORY-WITNESS', normalizedRepairOrderNo: 'HISTORY-WITNESS',
        customerId: second.customerId, vehicleId: 'history-witness-vehicle',
        physicalVehicleId: 'history-witness-physical', ccmId: 'other-team',
      } });
      let pending;
      try {
        const direct = await request(cre, 'GET', `/customers/${second.customerId}`);
        assert.equal(direct.status, 200);
        assert.equal(direct.body.customer.visits.some(({ id }) => id === 'history-witness-visit'), true);
        const created = await request(cre, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        await prisma.masterCallList.update({ where: { id: 'history-witness-master' }, data: { ownerUserId: null } });
        await admin.query('COMMIT');
        const result = await pending;
        assert.ok([403, 410].includes(result.status), JSON.stringify(result.body));
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), null);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        await prisma.workshopVisit.deleteMany({ where: { id: 'history-witness-visit' } });
        await prisma.masterCallList.deleteMany({ where: { id: 'history-witness-master' } });
        await prisma.vehicle.deleteMany({ where: { id: 'history-witness-vehicle' } });
        await prisma.physicalVehicle.deleteMany({ where: { id: 'history-witness-physical' } });
        await prisma.customer.deleteMany({ where: { id: 'history-witness-customer' } });
      }
    });
    await t.test('GM team-scope reassignment is ordered against navigation', async () => {
      const gm = await prisma.user.create({ data: { id: 'lock-test-gm', name: 'GM', password: 'unused', role: 'GM' } });
      const otherGm = await prisma.user.create({ data: { id: 'lock-test-other-gm', name: 'Other GM', password: 'unused', role: 'GM' } });
      const writer = new pg.Client({ connectionString: url.toString() });
      await writer.connect();
      let pending;
      let write;
      try {
        await prisma.user.update({ where: { id: ccm.id }, data: { gmId: gm.id } });
        const list = await request(gm, 'GET', '/call-list?search=due6&limit=50');
        const [first, second] = list.body.records;
        const create = () => request(gm, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        const revokedContext = await create();
        const lockedContext = await create();
        assert.equal(revokedContext.status, 200);
        assert.equal(lockedContext.status, 200);
        await admin.query('BEGIN');
        await admin.query('UPDATE users SET "gmId" = $1 WHERE id = $2', [otherGm.id, ccm.id]);
        pending = request(gm, 'POST', '/customer-navigation/next', { token: revokedContext.body.token });
        await waitForLock(`query LIKE '%FROM "users"%FOR SHARE%'`);
        await admin.query('COMMIT');
        const denied = await pending;
        assert.ok([403, 410].includes(denied.status), JSON.stringify(denied.body));
        assert.equal(denied.body.customer, undefined);
        assert.equal(await sequencePosition(revokedContext.body.token), null);
        await prisma.user.update({ where: { id: ccm.id }, data: { gmId: gm.id } });

        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = request(gm, 'POST', '/customer-navigation/next', { token: lockedContext.body.token });
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        await writer.query('BEGIN');
        write = writer.query('UPDATE users SET "gmId" = $1 WHERE id = $2', [otherGm.id, ccm.id]);
        await waitForLock('pid = $1 AND cardinality(pg_blocking_pids(pid)) > 0', [writer.processID]);
        assert.equal(await sequencePosition(lockedContext.body.token), 0);
        await admin.query('COMMIT');
        const allowed = await pending;
        assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
        assert.equal(allowed.body.customer.id, second.customerId);
        await write;
        await writer.query('COMMIT');
        assert.equal(await sequencePosition(lockedContext.body.token), 1);
      } finally {
        await admin.query('ROLLBACK');
        if (write) await write.catch(() => {});
        await writer.query('ROLLBACK');
        await writer.end();
        if (pending) await pending;
        await prisma.user.update({ where: { id: ccm.id }, data: { gmId: null } });
        await prisma.user.deleteMany({ where: { id: { in: [gm.id, otherGm.id] } } });
      }
    });
    await t.test('allocation queue changes do not revoke CCM access to the vehicle', async () => {
      for (const suffix of ['a', 'b']) {
        await prisma.customer.create({ data: {
          id: `queue-lock-${suffix}`, customerCode: `queue-lock-${suffix}`, fullName: `Queue ${suffix}`, ccmId: 'team',
        } });
        await prisma.physicalVehicle.create({ data: { id: `queue-physical-${suffix}`, vin: `QUEUE-LOCK-${suffix}` } });
        await prisma.vehicle.create({ data: {
          id: `queue-vehicle-${suffix}`, vin: `QUEUE-LOCK-${suffix}`, physicalVehicleId: `queue-physical-${suffix}`,
          customerId: `queue-lock-${suffix}`, ccmId: 'team',
        } });
        await prisma.allocation.create({ data: {
          id: `queue-allocation-${suffix}`, vehicleId: `queue-vehicle-${suffix}`, ccmId: 'team', serviceType: 'service',
        } });
      }
      const writer = new pg.Client({ connectionString: url.toString() });
      await writer.connect();
      let pending;
      let write;
      try {
        const list = await request(ccm, 'GET', '/call-list?search=QUEUE-LOCK&limit=50');
        assert.equal(list.status, 200);
        assert.equal(list.body.records.length, 2);
        const [first, second] = list.body.records;
        assert.ok(first.id.startsWith('allocation:') && second.id.startsWith('allocation:'));
        const create = () => request(ccm, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'QUEUE-LOCK' } },
          customerId: first.customerId,
        });
        const revokedContext = await create();
        const lockedContext = await create();
        assert.equal(revokedContext.status, 200);
        assert.equal(lockedContext.status, 200);
        const allocationId = second.id.slice('allocation:'.length);
        await prisma.allocation.update({ where: { id: allocationId }, data: { creId: cre.id } });
        pending = request(ccm, 'POST', '/customer-navigation/next', { token: revokedContext.body.token });
        const allowedAfterAssignment = await pending;
        assert.equal(allowedAfterAssignment.status, 200, JSON.stringify(allowedAfterAssignment.body));
        assert.equal(allowedAfterAssignment.body.customer.id, second.customerId);
        assert.equal(await sequencePosition(revokedContext.body.token), 1);
        await prisma.allocation.update({ where: { id: allocationId }, data: { creId: null } });

        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = request(ccm, 'POST', '/customer-navigation/next', { token: lockedContext.body.token });
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        await writer.query('BEGIN');
        write = writer.query('UPDATE allocations SET "creId" = $1 WHERE id = $2', [cre.id, allocationId]);
        await write;
        await writer.query('COMMIT');
        assert.equal(await sequencePosition(lockedContext.body.token), 0);
        await admin.query('COMMIT');
        const allowed = await pending;
        assert.ok([403, 410].includes(allowed.status), JSON.stringify(allowed.body));
        assert.equal(allowed.body.customer, undefined);
        assert.equal(await sequencePosition(lockedContext.body.token), null);
      } finally {
        await admin.query('ROLLBACK');
        if (write) await write.catch(() => {});
        await writer.query('ROLLBACK');
        await writer.end();
        if (pending) await pending;
        await prisma.allocation.deleteMany({ where: { id: { in: ['queue-allocation-a', 'queue-allocation-b'] } } });
        await prisma.vehicle.deleteMany({ where: { id: { in: ['queue-vehicle-a', 'queue-vehicle-b'] } } });
        await prisma.physicalVehicle.deleteMany({ where: { id: { in: ['queue-physical-a', 'queue-physical-b'] } } });
        await prisma.customer.deleteMany({ where: { id: { in: ['queue-lock-a', 'queue-lock-b'] } } });
      }
    });
    await t.test('user deletion waits for navigation before cascading its sequence', async () => {
      const owner = await prisma.user.create({ data: {
        id: 'navigation-delete-owner', name: 'Owner', password: 'unused', role: 'CCM', ccmId: 'team',
      } });
      const writer = new pg.Client({ connectionString: url.toString() });
      await writer.connect();
      let pending;
      let write;
      try {
        const list = await request(owner, 'GET', '/call-list?search=due6&limit=50');
        const [first, second] = list.body.records;
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        await writer.query('BEGIN');
        write = writer.query('DELETE FROM users WHERE id = $1', [owner.id]);
        await waitForLock('pid = $1 AND cardinality(pg_blocking_pids(pid)) > 0', [writer.processID]);
        assert.equal(await sequencePosition(created.body.token), 0);
        await admin.query('COMMIT');
        const allowed = await pending;
        assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
        assert.equal(allowed.body.customer.id, second.customerId);
        await write;
        await writer.query('COMMIT');
        assert.equal(await sequencePosition(created.body.token), null);
      } finally {
        await admin.query('ROLLBACK');
        if (write) await write.catch(() => {});
        await writer.query('ROLLBACK');
        await writer.end();
        if (pending) await pending;
        await prisma.user.deleteMany({ where: { id: owner.id } });
      }
    });
    await t.test('user deletion before authorization locks prevents publication', async () => {
      const owner = await prisma.user.create({ data: {
        id: 'navigation-deleted-first', name: 'Owner', password: 'unused', role: 'CCM', ccmId: 'team',
      } });
      const writer = new pg.Client({ connectionString: url.toString() });
      await writer.connect();
      let pending;
      try {
        const list = await request(owner, 'GET', '/call-list?search=due6&limit=50');
        const first = list.body.records[0];
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        await writer.query('BEGIN');
        await writer.query('DELETE FROM users WHERE id = $1', [owner.id]);
        pending = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForLock('cardinality(pg_blocking_pids(pid)) > 0 AND $1 = ANY(pg_blocking_pids(pid))', [writer.processID]);
        await writer.query('COMMIT');
        const denied = await pending;
        assert.ok([401, 403, 404, 409, 410].includes(denied.status), JSON.stringify(denied.body));
        assert.equal(denied.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), null);
      } finally {
        await writer.query('ROLLBACK');
        await writer.end();
        if (pending) await pending;
        await prisma.user.deleteMany({ where: { id: owner.id } });
      }
    });
    for (const victim of ['writer', 'navigation']) {
      await t.test(`deadlock aborts the ${victim} without partial navigation`, async () => {
        const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
        const [first, second] = list.body.records;
        const created = await request(ccm, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: 'due6' } },
          customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        const originalTransaction = prisma.$transaction;
        let pending;
        let write;
        try {
          prisma.$transaction = (work, options) => originalTransaction.call(prisma, async (tx) => {
            if (options?.isolationLevel === 'ReadCommitted') {
              if (victim === 'navigation') await tx.$executeRaw`SET LOCAL deadlock_timeout = '100ms'`;
              else await tx.$executeRaw`SET LOCAL deadlock_timeout = '5s'`;
            }
            return work(tx);
          }, options);
          await admin.query('BEGIN');
          await admin.query(victim === 'writer' ? "SET LOCAL deadlock_timeout = '100ms'" : "SET LOCAL deadlock_timeout = '5s'");
          await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
          pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
          await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
          write = admin.query(`UPDATE users SET status = 'inactive' WHERE id = $1`, [ccm.id])
            .then(() => null, (error) => error);
          const writerError = await write;
          if (victim === 'writer') {
            assert.equal(writerError?.code, '40P01');
            await admin.query('ROLLBACK');
            const result = await pending;
            assert.equal(result.status, 200, JSON.stringify(result.body));
            assert.equal(result.body.customer.id, second.customerId);
            assert.equal(await sequencePosition(created.body.token), 1);
          } else {
            assert.equal(writerError, null);
            await admin.query('COMMIT');
            const result = await pending;
            assert.ok([401, 403].includes(result.status), JSON.stringify(result.body));
            assert.equal(result.body.customer, undefined);
            assert.equal(await sequencePosition(created.body.token), result.status === 401 ? 0 : null);
          }
        } finally {
          await admin.query('ROLLBACK');
          if (write) await write;
          if (pending) await pending;
          prisma.$transaction = originalTransaction;
          await prisma.user.update({ where: { id: ccm.id }, data: { status: 'active' } });
        }
      });
    }
    await t.test('a failed sequence insert rolls back cleanup', async () => {
      const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
      const first = list.body.records[0];
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
      await admin.query('UPDATE customer_navigation_sequences SET "expiresAt" = clock_timestamp() - interval \'1 second\' WHERE "tokenHash" = $1', [hash]);
      await admin.query(`
        CREATE FUNCTION navigation_test_reject_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected navigation insert failure'; END $$;
        CREATE TRIGGER navigation_test_reject_insert BEFORE INSERT ON customer_navigation_sequences
        FOR EACH ROW EXECUTE FUNCTION navigation_test_reject_insert();
      `);
      try {
        const failed = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        assert.equal(failed.status, 500);
        assert.equal(failed.body.customer, undefined);
        const remaining = await admin.query('SELECT 1 FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
        assert.equal(remaining.rowCount, 1);
      } finally {
        await admin.query('DROP TRIGGER navigation_test_reject_insert ON customer_navigation_sequences');
        await admin.query('DROP FUNCTION navigation_test_reject_insert()');
      }
    });
    await t.test('sequence creation never mixes different master-list snapshots', async () => {
      for (const suffix of ['a', 'b']) {
        const id = `snapshot-race-${suffix}`;
        await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: 'team' } });
        const physical = await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: physical.vin, physicalVehicleId: physical.id, customerId: id, ccmId: 'team',
        } });
      }
      await prisma.allocation.create({ data: {
        id: 'snapshot-race-allocation', vehicleId: 'vehicle-snapshot-race-a', ccmId: 'team', serviceType: 'SERVICE',
      } });
      const origin = { list: 'master', rowId: 'allocation:snapshot-race-allocation', filters: { search: 'snapshot-race' } };
      await admin.query('BEGIN');
      await admin.query('LOCK TABLE master_call_lists IN ACCESS EXCLUSIVE MODE');
      let pending;
      try {
        pending = request(ccm, 'POST', '/customer-navigation', { origin, customerId: 'snapshot-race-a' });
        const deadline = Date.now() + 10000;
        let blocked = false;
        while (Date.now() < deadline) {
          await admin.query('SELECT pg_stat_clear_snapshot()');
          const waiting = await admin.query(`
            SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND wait_event_type = 'Lock' AND query LIKE '%master_call_lists%' AND backend_xmin IS NOT NULL
          `);
          if (waiting.rowCount) { blocked = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(blocked, 'Navigation did not reach the blocked master-list read with an established snapshot.');
        await admin.query('DELETE FROM allocations WHERE id = $1', ['snapshot-race-allocation']);
        await admin.query(`
          INSERT INTO master_call_lists
            (id, "customerName", "mobileNumber", vin, "ccmId", "ownerUserId", "vehicleId", "updatedAt")
          VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
        `, ['row-snapshot-race-b', 'snapshot-race-b', '1234567890', 'VIN-snapshot-race-b', 'team', cre.id, 'vehicle-snapshot-race-b']);
        await admin.query('COMMIT');
        const created = await pending;
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
        const stored = await admin.query('SELECT entries FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
        assert.equal(stored.rowCount, 1);
        assert.deepEqual(stored.rows[0].entries, [{
          rowId: 'allocation:snapshot-race-allocation',
          customerId: 'snapshot-race-a',
          vehicleId: 'vehicle-snapshot-race-a',
          milestoneId: null,
        }]);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
      }
    });
    for (const [label, sql, dueCategory] of [
      ['SQL', true, ''],
      ['due candidates', false, '6m'],
    ]) {
      await t.test(`${label} sequence creation uses one snapshot during a concurrent change`, async () => {
        const originalCandidateFlag = process.env.MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED;
        process.env.MASTER_CALL_LIST_SQL_ENABLED = String(sql);
        if (dueCategory) process.env.MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED = 'true';
        const search = 'snapshot-marker';
        const filters = { search, ...(dueCategory ? { dueCategory } : {}) };
        const origin = { list: 'master', rowId: 'row-due6-a', filters };
        let pending;
        let savedRow;
        try {
          await prisma.masterCallList.update({ where: { id: 'row-due6-a' }, data: { customerName: `${search}-a` } });
          await prisma.masterCallList.update({ where: { id: 'row-due6-b' }, data: { customerName: `${search}-b` } });
          savedRow = await prisma.masterCallList.findUniqueOrThrow({ where: { id: 'row-due6-b' } });
          await admin.query('BEGIN');
          await admin.query('LOCK TABLE master_call_lists IN ACCESS EXCLUSIVE MODE');
          pending = request(ccm, 'POST', '/customer-navigation', { origin, customerId: 'due6-a' });
          const deadline = Date.now() + 10000;
          let blockedQuery;
          while (Date.now() < deadline) {
            await admin.query('SELECT pg_stat_clear_snapshot()');
            const waiting = await admin.query(`
              SELECT query FROM pg_stat_activity WHERE datname = current_database()
                AND wait_event_type = 'Lock' AND query LIKE '%master_call_lists%' AND backend_xmin IS NOT NULL
                AND (NOT $1::boolean OR query LIKE '%workshop_visits%')
            `, [Boolean(dueCategory)]);
            if (waiting.rowCount) { blockedQuery = waiting.rows[0].query; break; }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          assert.ok(blockedQuery, `${label} read did not block with an established snapshot${dueCategory ? ' in the candidate query' : ''}.`);
          if (dueCategory) {
            assert.match(blockedQuery, /^SELECT\s+(?:"[^"]+"\.)*"id",\s*(?:"[^"]+"\.)*"vin"\s+FROM\b/i);
          }
          await admin.query('DELETE FROM master_call_lists WHERE id = $1', ['row-due6-b']);
          await admin.query('COMMIT');
          const created = await pending;
          assert.equal(created.status, 200, JSON.stringify(created.body));
          const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
          const stored = await admin.query('SELECT entries FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
          assert.equal(stored.rowCount, 1);
          assert.deepEqual(
            stored.rows[0].entries.sort((left, right) => left.rowId.localeCompare(right.rowId)),
            ['a', 'b'].map((suffix) => ({
              rowId: `row-due6-${suffix}`,
              customerId: `due6-${suffix}`,
              vehicleId: `vehicle-due6-${suffix}`,
              milestoneId: null,
            })),
          );
        } finally {
          await admin.query('ROLLBACK');
          if (pending) await pending;
          await prisma.masterCallList.update({ where: { id: 'row-due6-a' }, data: { customerName: 'due6-a' } });
          if (savedRow) await prisma.masterCallList.upsert({
            where: { id: savedRow.id },
            create: { ...savedRow, customerName: 'due6-b' },
            update: { customerName: 'due6-b' },
          });
          process.env.MASTER_CALL_LIST_SQL_ENABLED = 'false';
          if (originalCandidateFlag === undefined) delete process.env.MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED;
          else process.env.MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED = originalCandidateFlag;
        }
      });
    }
    await t.test('failed and timed-out Master reads never create a context', async () => {
      const originalTransaction = prisma.$transaction;
      const origin = { list: 'master', rowId: 'row-due6-a', filters: { search: 'due6' } };
      const count = async () => (await admin.query('SELECT count(*)::int AS count FROM customer_navigation_sequences')).rows[0].count;
      const before = await count();
      try {
        prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
          await work(tx);
          throw Object.assign(new Error('Injected serialization failure'), { code: 'P2034' });
        }, ...options);
        const failed = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: 'due6-a' });
        assert.equal(failed.status, 503, JSON.stringify(failed.body));
        assert.equal(await count(), before);

        prisma.$transaction = (work, ...options) => originalTransaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
          return work(tx);
        }, ...options);
        await admin.query('BEGIN');
        await admin.query('LOCK TABLE master_call_lists IN ACCESS EXCLUSIVE MODE');
        const timedOut = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: 'due6-a' });
        assert.equal(timedOut.status, 503, JSON.stringify(timedOut.body));
        assert.equal(await count(), before);
      } finally {
        await admin.query('ROLLBACK');
        prisma.$transaction = originalTransaction;
      }
    });
    await t.test('Master snapshot preserves CCM, CRE and GM visibility, filters and ordering', async () => {
      const gm = await prisma.user.create({ data: { id: 'snapshot-gm', name: 'GM', password: 'unused', role: 'GM' } });
      const otherGm = await prisma.user.create({ data: { id: 'snapshot-other-gm', name: 'Other GM', password: 'unused', role: 'GM' } });
      const otherCre = await prisma.user.create({ data: { id: 'snapshot-other-cre', name: 'Other CRE', password: 'unused', role: 'CRE', ccmId: 'team' } });
      await prisma.user.update({ where: { id: ccm.id }, data: { gmId: gm.id } });
      await prisma.user.update({ where: { id: other.id }, data: { gmId: otherGm.id } });
      for (const [suffix, team, owner] of [
        ['own', 'team', cre.id], ['colleague', 'team', otherCre.id], ['outside', 'other-team', null],
      ]) {
        const id = `snapshot-scope-${suffix}`;
        await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: team } });
        await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`,
          customerId: id, ccmId: team, saleDate: calendarDate(-48),
        } });
        await prisma.masterCallList.create({ data: {
          id: `row-${id}`, customerName: id, mobileNumber: '1234567890', vin: `VIN-${id}`,
          ccmId: team, ownerUserId: owner, vehicleId: `vehicle-${id}`,
        } });
        await prisma.workshopVisit.create({ data: {
          id: `visit-${id}`, repairOrderNo: `RO-${id}`, normalizedRepairOrderNo: `RO-${id}`,
          customerId: id, vehicleId: `vehicle-${id}`, physicalVehicleId: `physical-${id}`,
          ccmId: team, visitDate: calendarDate(-6), importedDetails: { workType: 'Paid Service' },
        } });
      }
      try {
        for (const [sql, dueCategory] of [[false, ''], [true, ''], [false, '6m']]) {
          process.env.MASTER_CALL_LIST_SQL_ENABLED = String(sql);
          const filters = { search: 'snapshot-scope', ...(dueCategory ? { dueCategory } : {}) };
          const query = new URLSearchParams({ ...filters, limit: '50' });
          for (const user of [ccm, cre, gm]) {
            const list = await request(user, 'GET', `/call-list?${query}`);
            assert.equal(list.status, 200, JSON.stringify(list.body));
            const expected = user.id === cre.id ? ['row-snapshot-scope-own']
              : ['row-snapshot-scope-own', 'row-snapshot-scope-colleague'];
            assert.deepEqual(new Set(list.body.records.map((row) => row.id)), new Set(expected));
            const first = list.body.records[0];
            const origin = { list: 'master', rowId: first.id, filters };
            const created = await request(user, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
            assert.equal(created.status, 200, JSON.stringify(created.body));
            const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
            const stored = await admin.query('SELECT entries FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
            assert.deepEqual(stored.rows[0].entries.map((entry) => entry.rowId), list.body.records.map((row) => row.id));
          }
          const forbidden = await request(gm, 'POST', '/customer-navigation', {
            origin: { list: 'master', rowId: 'row-snapshot-scope-outside', filters: { ...filters, ccmId: 'other-team' } },
            customerId: 'snapshot-scope-outside',
          });
          assert.equal(forbidden.status, 403);
          const filtered = await request(ccm, 'POST', '/customer-navigation', {
            origin: { list: 'master', rowId: 'row-snapshot-scope-own', filters: { ...filters, creId: cre.id } },
            customerId: 'snapshot-scope-own',
          });
          assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
          assert.equal(filtered.body.hasNext, false);
          assert.equal(filtered.body.hasPrevious, false);
        }
      } finally {
        process.env.MASTER_CALL_LIST_SQL_ENABLED = 'false';
        await prisma.user.update({ where: { id: ccm.id }, data: { gmId: null } });
        await prisma.user.update({ where: { id: other.id }, data: { gmId: null } });
      }
    });
    await t.test('the SQL master-list path retains the list ordering', async () => {
      process.env.MASTER_CALL_LIST_SQL_ENABLED = 'true';
      try {
        const list = await request(ccm, 'GET', '/call-list?search=due6&limit=50');
        assert.equal(list.status, 200);
        const [first, second] = list.body.records;
        const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
        const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(next.status, 200, JSON.stringify(next.body));
        assert.equal(next.body.customer.id, second.customerId);
      } finally {
        process.env.MASTER_CALL_LIST_SQL_ENABLED = 'false';
      }
    });
    await t.test('SQL navigation identities match the full Master record builder for every role', async () => {
      const { loadCallListPageTwoPhase } = await import('../src/controllers/recordsController.js');
      const { runMasterCallListPagePrisma } = await import('../src/utils/masterCallListSql.js');
      const now = new Date();
      const pagination = { limit: 100001, offset: 0, hasPagination: true };
      await prisma.masterCallList.createMany({ data: [
        { id: 'identity-duplicate', customerName: 'due6 duplicate', mobileNumber: '123', vin: 'VIN-due6-a',
          ccmId: 'team', ownerUserId: cre.id, vehicleId: 'vehicle-due6-a' },
        { id: 'identity-unlinked', customerName: 'due6 unlinked', mobileNumber: '123', vin: 'VIN-identity-unlinked',
          ccmId: 'team', ownerUserId: cre.id },
        { id: 'identity-inactive', customerName: 'due6 inactive', mobileNumber: '123', vin: 'VINIDENTITYINACTIVE',
          ccmId: 'team', ownerUserId: cre.id },
      ] });
      await prisma.physicalVehicle.create({ data: {
        id: 'identity-inactive-physical', vin: 'VINIDENTITYINACTIVE', deactivatedAt: now,
      } });
      await prisma.customer.create({ data: {
        id: 'identity-queue-customer', customerCode: 'identity-queue-customer', fullName: 'Queue customer', ccmId: 'team',
      } });
      await prisma.physicalVehicle.create({ data: { id: 'identity-queue-physical', vin: 'VINIDENTITYQUEUE' } });
      await prisma.vehicle.create({ data: {
        id: 'identity-queue-vehicle', vin: 'VINIDENTITYQUEUE', physicalVehicleId: 'identity-queue-physical',
        customerId: 'identity-queue-customer', ccmId: 'team',
      } });
      await prisma.allocation.createMany({ data: ['a', 'b'].map((suffix) => ({
        id: `identity-queue-${suffix}`, vehicleId: 'identity-queue-vehicle', ccmId: 'team', serviceType: 'SERVICE',
      })) });
      const users = [
        cre, ccm,
        { id: 'identity-admin', role: 'ADMIN' },
        { id: 'identity-gm', role: 'GM' },
      ];
      try {
        for (const user of users) {
          for (const filters of [
            { creId: '', dueCategory: '', repairType: '', search: '' },
            { creId: '', dueCategory: '', repairType: '', search: 'due6' },
            { creId: '', dueCategory: '', repairType: '', search: 'ro-due6' },
            { creId: '', dueCategory: '', repairType: 'Paid', search: '' },
          ]) {
            await prisma.$transaction(async (db) => {
              const common = { user, filters, pagination, now, today: now, db,
                runPage: (params) => runMasterCallListPagePrisma(db, params) };
              const full = await loadCallListPageTwoPhase(common);
              const lean = await loadCallListPageTwoPhase({ ...common, navigationOnly: true });
              assert.deepEqual(lean.records, full.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId })), user.role);
              assert.equal(lean.total, full.total);
              assert.equal(lean.hasMore, full.hasMore);
              if (user.role === 'CCM' && !filters.search && !filters.repairType) {
                assert.ok(lean.records.some(({ id }) => id === 'allocation:identity-queue-a'));
              }
            }, { isolationLevel: 'RepeatableRead', timeout: 60000 });
          }
        }
      } finally {
        await prisma.masterCallList.deleteMany({ where: { id: { in: ['identity-duplicate', 'identity-unlinked', 'identity-inactive'] } } });
        await prisma.physicalVehicle.delete({ where: { id: 'identity-inactive-physical' } });
        await prisma.allocation.deleteMany({ where: { vehicleId: 'identity-queue-vehicle' } });
        await prisma.vehicle.delete({ where: { id: 'identity-queue-vehicle' } });
        await prisma.physicalVehicle.delete({ where: { id: 'identity-queue-physical' } });
        await prisma.customer.delete({ where: { id: 'identity-queue-customer' } });
      }
    });
    await t.test('CRE Master navigation scale benchmark', { skip: process.env.NAVIGATION_SCALE_TEST !== '1' }, async () => {
      const { loadCallListPageTwoPhase } = await import('../src/controllers/recordsController.js');
      const { runMasterCallListPagePrisma } = await import('../src/utils/masterCallListSql.js');
      const team = 'navigation-scale-team';
      const owner = await prisma.user.create({ data: {
        id: 'navigation-scale-cre', name: 'Scale CRE', password: 'unused', role: 'CRE', ccmId: team,
      } });
      const ids = Array.from({ length: 5000 }, (_, i) => `navigation-scale-${i}`);
      const fullScale = process.env.NAVIGATION_FULL_SCALE_TEST === '1';
      process.env.MASTER_CALL_LIST_SQL_ENABLED = 'true';
      try {
        await prisma.customer.createMany({ data: ids.map((id) => ({ id, customerCode: id, fullName: id, ccmId: team })) });
        await prisma.physicalVehicle.createMany({ data: ids.map((id) => ({ id: `physical-${id}`, vin: `VIN-${id}` })) });
        await prisma.vehicle.createMany({ data: ids.map((id) => ({
          id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: team,
        })) });
        await prisma.masterCallList.createMany({ data: ids.map((id) => ({
          id: `row-${id}`, customerName: id, mobileNumber: '1234567890', vin: `VIN-${id}`,
          vehicleId: `vehicle-${id}`, ownerUserId: owner.id, ccmId: team,
        })) });
        const historyCustomerId = ids[0];
        await prisma.workshopVisit.createMany({ data: Array.from({ length: 100 }, (_, index) => ({
          id: `scale-history-${index}`, repairOrderNo: `SCALE-HISTORY-${index}`,
          normalizedRepairOrderNo: `SCALE-HISTORY-${index}`, customerId: historyCustomerId,
          vehicleId: `vehicle-${historyCustomerId}`, physicalVehicleId: `physical-${historyCustomerId}`,
          ccmId: team, visitDate: new Date('2025-01-15T00:00:00Z'),
        })) });
        await prisma.workshopVisit.createMany({ data: ids.flatMap((id) => [0, 1].map((index) => ({
          id: `scale-visit-${id}-${index}`, repairOrderNo: `SCALE-${id}-${index}`,
          normalizedRepairOrderNo: `SCALE-${id}-${index}`.toUpperCase(), customerId: id,
          vehicleId: `vehicle-${id}`, physicalVehicleId: `physical-${id}`, ccmId: team,
          visitDate: new Date('2025-01-15T00:00:00Z'),
        }))) });
        if (fullScale) {
          await admin.query(`INSERT INTO customers (id, "customerCode", "fullName", "ccmId", "updatedAt")
            SELECT 'scale-background-c-' || n, 'scale-background-c-' || n, 'Synthetic ' || n,
              'navigation-background', now() FROM generate_series(1, 58057) n`);
          await admin.query(`INSERT INTO physical_vehicles (id, vin, "updatedAt")
            SELECT 'scale-background-p-' || n, 'VN' || lpad(n::text, 12, '0'), now()
            FROM generate_series(1, 58057) n`);
          await admin.query(`INSERT INTO vehicles (id, vin, "physicalVehicleId", "customerId", "ccmId", "updatedAt")
            SELECT 'scale-background-v-' || n, 'VN' || lpad(n::text, 12, '0'),
              'scale-background-p-' || n, 'scale-background-c-' || n, 'navigation-background', now()
            FROM generate_series(1, 58057) n`);
          await admin.query(`INSERT INTO master_call_lists (id, "customerName", "mobileNumber", vin, "ccmId", "ownerUserId", "vehicleId", "updatedAt")
            SELECT 'scale-background-m-' || n, 'Synthetic ' || n, '123', 'VN' || lpad(n::text, 12, '0'),
              'navigation-background', 'background-owner',
              CASE WHEN n <= 58057 THEN 'scale-background-v-' || n END, now()
            FROM generate_series(1, 78919) n`);
          await admin.query(`INSERT INTO workshop_visits (id, "repairOrderNo", "normalizedRepairOrderNo",
            "customerId", "vehicleId", "physicalVehicleId", "ccmId", "visitDate", "updatedAt")
            SELECT 'scale-background-w-' || n, 'BACKGROUND-RO-' || n, 'BACKGROUND-RO-' || n,
              'scale-background-c-' || ((n - 1) % 58057 + 1), 'scale-background-v-' || ((n - 1) % 58057 + 1),
              'scale-background-p-' || ((n - 1) % 58057 + 1), 'navigation-background', '2025-01-15', now()
            FROM generate_series(1, 379884) n`);
          await admin.query('ANALYZE master_call_lists');
          await admin.query('ANALYZE workshop_visits');
          console.log(JSON.stringify({
            kind: 'navigation-background-scale', syntheticMasterRows: 83919,
            syntheticWorkshopVisits: 389984, teamMasterRows: 5000,
          }));
        }
        const now = new Date();
        const pagination = { limit: 100001, offset: 0, hasPagination: true };
        const filters = { creId: '', dueCategory: '', repairType: '', search: '' };
        let legacyMs;
        let leanMs;
        let ccmFullMs;
        let ccmLeanMs;
        let lean;
        await prisma.$transaction(async (db) => {
          const common = { user: owner, filters, pagination, now, today: now, db,
            runPage: (params) => runMasterCallListPagePrisma(db, params) };
          let start = performance.now();
          const full = await loadCallListPageTwoPhase(common);
          legacyMs = performance.now() - start;
          start = performance.now();
          lean = await loadCallListPageTwoPhase({ ...common, navigationOnly: true });
          leanMs = performance.now() - start;
          assert.deepEqual(lean.records, full.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId })));
          assert.equal(lean.records.length, 5000);
          const ccmCommon = { ...common, user: { id: 'navigation-scale-ccm', role: 'CCM', ccmId: team } };
          start = performance.now();
          const ccmFull = await loadCallListPageTwoPhase(ccmCommon);
          ccmFullMs = performance.now() - start;
          start = performance.now();
          const ccmLean = await loadCallListPageTwoPhase({ ...ccmCommon, navigationOnly: true });
          ccmLeanMs = performance.now() - start;
          assert.deepEqual(ccmLean.records, ccmFull.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId })));
        }, { isolationLevel: 'RepeatableRead', timeout: 120000 });
        const batchBefore = [];
        const batchAfter = [];
        const profileBefore = [];
        const profileAfter = [];
        const searchSamples = [];
        const { getCustomerById, hasAccessibleNavigationCustomer } = await import('../src/controllers/recordsController.js');
        await prisma.$transaction(async (db) => {
          const common = { user: owner, filters, pagination, now, today: now };
          const selected = await runMasterCallListPagePrisma(db, common);
          for (let round = 0; round < 5; round += 1) {
            const start = performance.now();
            const searchPage = await runMasterCallListPagePrisma(db, {
              ...common, filters: { ...filters, search: 'navigation-scale' },
            });
            searchSamples.push(performance.now() - start);
            assert.deepEqual(searchPage.ids, selected.ids);
          }
          const legacyDb = {
            physicalVehicle: db.physicalVehicle,
            masterCallList: { findMany: async (args) => {
              const rows = [];
              const allIds = args.where.AND[1].id.in;
              for (let offset = 0; offset < allIds.length; offset += 500) {
                rows.push(...await db.masterCallList.findMany({
                  ...args, where: { ...args.where, AND: [args.where.AND[0], { id: { in: allIds.slice(offset, offset + 500) } }] },
                }));
              }
              return rows;
            } },
          };
          for (let round = 0; round < 5; round += 1) {
            for (const [samples, database] of round % 2
              ? [[batchAfter, db], [batchBefore, legacyDb]]
              : [[batchBefore, legacyDb], [batchAfter, db]]) {
              const start = performance.now();
              const result = await loadCallListPageTwoPhase({
                ...common, db: database, navigationOnly: true, runPage: async () => selected,
              });
              samples.push(performance.now() - start);
              assert.deepEqual(result.records, lean.records);
            }
          }
        }, { isolationLevel: 'RepeatableRead', timeout: 120000 });
        const entry = { customerId: historyCustomerId, vehicleId: `vehicle-${historyCustomerId}` };
        for (let round = 0; round < 5; round += 1) {
          const checks = [
            [profileBefore, async () => {
              let customer;
              await getCustomerById({ user: owner, params: { id: entry.customerId } }, {
                status() { return this; },
                json(body) { customer = body.customer; return this; },
              });
              assert.equal(customer?.vehicles.some(({ id }) => id === entry.vehicleId), true);
            }],
            [profileAfter, async () => assert.equal(await hasAccessibleNavigationCustomer(owner, entry), true)],
          ];
          if (round % 2) checks.reverse();
          for (const [samples, check] of checks) {
            const start = performance.now();
            await check();
            samples.push(performance.now() - start);
          }
        }
        const median = (samples) => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
        console.log(JSON.stringify({
          kind: 'customer-navigation-paired-performance', rows: ids.length, historyVisits: 100,
          batchBeforeMs: median(batchBefore), batchAfterMs: median(batchAfter),
          profileBeforeMs: median(profileBefore), profileAfterMs: median(profileAfter),
          searchMs: median(searchSamples),
        }));
        const { loadCallListRecords, creDueWhere, getVisibilityWhere } = await import('../src/controllers/recordsController.js');
        const dueAppointmentResults = [];
        await prisma.$transaction(async (db) => {
          for (const user of [owner, { id: 'navigation-scale-ccm', role: 'CCM', ccmId: team }]) {
            const scope = user.role === 'CRE' ? creDueWhere(user.id, team) : getVisibilityWhere(user);
            const where = { AND: [scope, { vin: { in: ids.slice(0, 500).map((id) => `VIN-${id}`) } }] };
            const samples = { before: [], after: [] };
            let expected;
            for (let round = -1; round < 7; round += 1) {
              const settings = round % 2 ? [true, false] : [false, true];
              for (const navigationOnly of settings) {
                const start = performance.now();
                const records = await loadCallListRecords(where, now, user, {
                  db, includeUpcomingAppointments: !navigationOnly,
                });
                const elapsed = performance.now() - start;
                if (round >= 0) samples[navigationOnly ? 'after' : 'before'].push(elapsed);
                if (!expected) expected = records;
                else assert.deepEqual(records, expected);
              }
            }
            assert.equal(expected.length, 500);
            const concurrentStart = performance.now();
            const concurrent = await Promise.all(Array.from({ length: 2 }, () => prisma.$transaction(
              (connection) => loadCallListRecords(where, now, user, { db: connection, includeUpcomingAppointments: false }),
              { isolationLevel: 'RepeatableRead', timeout: 120000 },
            )));
            const concurrentMs = performance.now() - concurrentStart;
            for (const records of concurrent) assert.deepEqual(records, expected);
            dueAppointmentResults.push({ role: user.role, beforeMs: median(samples.before), afterMs: median(samples.after), concurrentMs });
          }
        }, { isolationLevel: 'RepeatableRead', timeout: 120000 });
        console.log(JSON.stringify({ kind: 'due-navigation-appointment-performance', rows: 500, results: dueAppointmentResults }));
        const masterConcurrentResults = [];
        for (const user of [owner, { id: 'navigation-scale-ccm', role: 'CCM', ccmId: team }]) {
          const concurrentStart = performance.now();
          const pages = await Promise.all(Array.from({ length: 2 }, () => prisma.$transaction(
            (db) => loadCallListPageTwoPhase({
              user, filters, pagination, now, today: now, db, navigationOnly: true,
              runPage: (params) => runMasterCallListPagePrisma(db, params),
            }),
            { isolationLevel: 'RepeatableRead', timeout: 120000 },
          )));
          const concurrentMs = performance.now() - concurrentStart;
          for (const page of pages) assert.deepEqual(page.records, lean.records);
          masterConcurrentResults.push({ role: user.role, concurrentMs });
        }
        console.log(JSON.stringify({ kind: 'master-navigation-concurrent-performance', rows: 5000, results: masterConcurrentResults }));
        const first = lean.records[0];
        const start = performance.now();
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters }, customerId: first.customerId,
        });
        const createMs = performance.now() - start;
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const hash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
        const stored = await admin.query('SELECT entries FROM customer_navigation_sequences WHERE "tokenHash" = $1', [hash]);
        assert.deepEqual(stored.rows[0].entries, lean.records.map(({ id, customerId, vehicleId }) => ({
          rowId: id, customerId, vehicleId, milestoneId: null,
        })));
        console.log(JSON.stringify({ kind: 'cre-master-navigation-scale', rows: ids.length, legacyMs, leanMs, createMs, ccmFullMs, ccmLeanMs }));
        await prisma.vehicle.updateMany({ where: { ccmId: team }, data: { saleDate: calendarDate(-120) } });
        const freeIds = ids.slice(0, 500);
        const warrantyIds = ids.slice(500, 1000);
        for (const [subset, saleDate] of [[freeIds, calendarDate(-2)], [warrantyIds, calendarDate(-35)]]) {
          await prisma.vehicle.updateMany({
            where: { id: { in: subset.map((id) => `vehicle-${id}`) } }, data: { saleDate },
          });
        }
        await prisma.freeServiceMilestone.createMany({ data: freeIds.map((id) => ({
          id: `scale-milestone-${id}`, vehicleId: `vehicle-${id}`, physicalVehicleId: `physical-${id}`,
          milestone: 1, dueDate: calendarDate(0), status: 'pending',
        })) });
        await prisma.followUp.createMany({ data: [
          ...freeIds.map((id) => ({
            id: `scale-followup-free-${id}`, customerId: id, vehicleId: `vehicle-${id}`,
            milestoneId: `scale-milestone-${id}`, source: 'FREE_SERVICE', ccmId: team, creId: owner.id,
            category: 'synthetic', followUpAt: now,
          })),
          ...warrantyIds.map((id) => ({
            id: `scale-followup-warranty-${id}`, customerId: id, vehicleId: `vehicle-${id}`,
            source: 'WARRANTY', ccmId: team, creId: owner.id, category: 'synthetic', followUpAt: now,
          })),
        ] });
        const { loadFreeServiceList, loadWarrantyList } = await import('../src/controllers/serviceListsController.js');
        const { getNavigationFollowUps, listFollowUps } = await import('../src/controllers/callWorkflowController.js');
        const users = [
          { ...owner, freeServiceEnabled: true, warrantyEnabled: true },
          { id: 'navigation-scale-ccm', role: 'CCM', ccmId: team },
        ];
        const serviceSamples = [];
        for (const user of users) {
          for (const source of ['FREE_SERVICE', 'WARRANTY']) {
            const samples = { before: [], after: [] };
            let expected;
            for (let round = -1; round < 3; round += 1) {
              for (const navigationOnly of round % 2 ? [true, false] : [false, true]) {
                const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
                const start = performance.now();
                await prisma.$transaction((db) => source === 'FREE_SERVICE'
                  ? loadFreeServiceList({ user, query: {} }, response, { db, readOnly: true, navigationOnly })
                  : loadWarrantyList({ user, query: {} }, response, db, { navigationOnly }),
                { isolationLevel: 'RepeatableRead', timeout: 120000 });
                const elapsed = performance.now() - start;
                if (round >= 0) samples[navigationOnly ? 'after' : 'before'].push(elapsed);
                assert.equal(response.statusCode, 200);
                const identities = response.body.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId }));
                if (!expected) expected = identities;
                else assert.deepEqual(identities, expected);
              }
            }
            assert.ok(expected.length >= 500);
            const concurrentStart = performance.now();
            const concurrent = await Promise.all(Array.from({ length: 2 }, async () => {
              const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
              await prisma.$transaction((db) => source === 'FREE_SERVICE'
                ? loadFreeServiceList({ user, query: {} }, response, { db, readOnly: true, navigationOnly: true })
                : loadWarrantyList({ user, query: {} }, response, db, { navigationOnly: true }),
              { isolationLevel: 'RepeatableRead', timeout: 120000 });
              assert.equal(response.statusCode, 200);
              return response.body.records.map(({ id, customerId, vehicleId }) => ({ id, customerId, vehicleId }));
            }));
            const concurrentMs = performance.now() - concurrentStart;
            for (const identities of concurrent) assert.deepEqual(identities, expected);
            serviceSamples.push({ role: user.role, source, beforeMs: median(samples.before), afterMs: median(samples.after), concurrentMs });
          }
        }
        console.log(JSON.stringify({ kind: 'service-navigation-performance', vehiclesPerList: 500, results: serviceSamples }));
        const followUpSamples = [];
        for (const user of users) {
          for (const source of ['FREE_SERVICE', 'WARRANTY']) {
            const samples = { before: [], after: [] };
            let expected;
            for (let round = -1; round < 3; round += 1) {
              for (const navigationOnly of round % 2 ? [true, false] : [false, true]) {
                const start = performance.now();
                let rows;
                if (navigationOnly) {
                  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
                  await getNavigationFollowUps({ user, query: { source } }, response);
                  assert.equal(response.statusCode, 200);
                  rows = response.body.records;
                } else {
                  rows = [];
                  let offset = 0;
                  for (;;) {
                    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
                    await listFollowUps({ user, query: { source, limit: '50', offset: String(offset) } }, response);
                    assert.equal(response.statusCode, 200);
                    rows.push(...response.body.followUps);
                    if (!response.body.hasMore) break;
                    offset += response.body.followUps.length;
                  }
                }
                const elapsed = performance.now() - start;
                if (round >= 0) samples[navigationOnly ? 'after' : 'before'].push(elapsed);
                const identities = rows.map(({ id, vehicleId, milestoneId, customer }) => ({ id, vehicleId, milestoneId, customerId: customer.id }));
                if (!expected) expected = identities;
                else assert.deepEqual(identities, expected);
              }
            }
            assert.equal(expected.length, 500);
            const concurrentStart = performance.now();
            const concurrent = await Promise.all(Array.from({ length: 2 }, async () => {
              const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
              await getNavigationFollowUps({ user, query: { source } }, response);
              assert.equal(response.statusCode, 200);
              return response.body.records.map(({ id, vehicleId, milestoneId, customer }) => ({ id, vehicleId, milestoneId, customerId: customer.id }));
            }));
            const concurrentMs = performance.now() - concurrentStart;
            for (const identities of concurrent) assert.deepEqual(identities, expected);
            followUpSamples.push({ role: user.role, source, beforeMs: median(samples.before), afterMs: median(samples.after), concurrentMs });
          }
        }
        console.log(JSON.stringify({ kind: 'followup-navigation-performance', rowsPerList: 500, results: followUpSamples }));
      } finally {
        process.env.MASTER_CALL_LIST_SQL_ENABLED = 'false';
        await prisma.customerNavigationSequence.deleteMany({ where: { ownerId: owner.id } });
        await prisma.followUp.deleteMany({ where: { ccmId: team } });
        await prisma.freeServiceMilestone.deleteMany({ where: { vehicle: { ccmId: team } } });
        await prisma.masterCallList.deleteMany({ where: { ccmId: team } });
        await prisma.workshopVisit.deleteMany({ where: { ccmId: team } });
        await prisma.vehicle.deleteMany({ where: { ccmId: team } });
        await prisma.physicalVehicle.deleteMany({ where: { id: { in: ids.map((id) => `physical-${id}`) } } });
        await prisma.customer.deleteMany({ where: { ccmId: team } });
        await prisma.user.delete({ where: { id: owner.id } });
      }
    });
    if (process.env.NAVIGATION_FULL_SCALE_TEST === '1' && process.env.NAVIGATION_SCALE_TEST === '1') return;
    await t.test('removing a list row does not revoke CCM customer access', async () => {
      const list = await request(ccm, 'GET', '/warranty?search=warranty');
      const [first, second] = list.body.records;
      const origin = { list: 'warranty', rowId: first.id, filters: { search: 'warranty', serviceListFilters: {} } };
      const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      await prisma.masterCallList.delete({ where: { id: second.recordId } });
      const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.equal(next.body.customer.id, second.customerId);
    });
    await t.test('expiry and authorization changes invalidate access', async () => {
      const list = await request(cre, 'GET', '/call-list?search=due6&limit=50');
      assert.equal(list.status, 200);
      const [first] = list.body.records;
      const origin = { list: 'master', rowId: first.id, filters: { search: 'due6' } };
      const created = await request(cre, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      await admin.query('UPDATE customer_navigation_sequences SET "expiresAt" = clock_timestamp() - interval \'1 second\'');
      assert.equal((await request(cre, 'POST', '/customer-navigation/next', { token: created.body.token })).status, 404);
      const second = await request(cre, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(second.status, 200);
      await prisma.user.update({ where: { id: cre.id }, data: { status: 'inactive' } });
      assert.equal((await request(cre, 'POST', '/customer-navigation/next', { token: second.body.token })).status, 401);
      await prisma.user.update({ where: { id: cre.id }, data: { status: 'active' } });
      await prisma.masterCallList.update({ where: { id: first.id }, data: { ownerUserId: null } });
      assert.equal((await request(cre, 'POST', '/customer-navigation/next', { token: second.body.token })).status, 410);
    });
    await t.test('service permission changes are revalidated', async () => {
      const list = await request(cre, 'GET', '/free-service?search=free');
      const first = list.body.records[0];
      const origin = { list: 'free_service', rowId: first.id, filters: { search: 'free', serviceListFilters: {} } };
      const created = await request(cre, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      await prisma.user.update({ where: { id: cre.id }, data: { freeServiceEnabled: false } });
      assert.equal((await request(cre, 'POST', '/customer-navigation/next', { token: created.body.token })).status, 403);
      await prisma.user.update({ where: { id: cre.id }, data: { freeServiceEnabled: true } });
    });
    await t.test('different vehicle rows for one customer stay distinct', async () => {
      await prisma.customer.create({ data: { id: 'shared-customer', customerCode: 'shared', fullName: 'shared', ccmId: 'team' } });
      for (const suffix of ['a', 'b']) {
        const vin = `SHARED-${suffix}`;
        const physical = await prisma.physicalVehicle.create({ data: { id: `shared-physical-${suffix}`, vin } });
        const vehicle = await prisma.vehicle.create({ data: {
          id: `shared-vehicle-${suffix}`, vin, physicalVehicleId: physical.id, customerId: 'shared-customer', ccmId: 'team',
        } });
        await prisma.masterCallList.create({ data: {
          id: `shared-row-${suffix}`, customerName: 'shared', mobileNumber: '1234567890',
          vin, ccmId: 'team', ownerUserId: cre.id, vehicleId: vehicle.id,
        } });
      }
      const list = await request(ccm, 'GET', '/call-list?search=shared&limit=50');
      assert.equal(list.body.records.length, 2);
      const [first, second] = list.body.records;
      const origin = { list: 'master', rowId: first.id, filters: { search: 'shared' } };
      const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      const next = await request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
      assert.equal(next.status, 200);
      assert.equal(next.body.customer.id, 'shared-customer');
      assert.equal(next.body.vehicleId, second.vehicleId);
      assert.notEqual(first.vehicleId, second.vehicleId);
    });
    await t.test('the backend remains unavailable when the feature flag is off', async () => {
      process.env.CUSTOMER_NAVIGATION_ENABLED = 'false';
      try {
        assert.equal((await request(ccm, 'POST', '/customer-navigation', {})).status, 404);
      } finally {
        process.env.CUSTOMER_NAVIGATION_ENABLED = 'true';
      }
    });
    await t.test('direct profiles remain independent of navigation', async () => {
      assert.equal((await request(ccm, 'GET', '/customers/due6-a')).status, 200);
      assert.equal((await request(other, 'GET', '/customers/due6-a')).status, 404);
    });
    await t.test('customer deletion during navigation prevents publication', async () => {
      for (const suffix of ['a', 'b']) {
        const id = `delete-race-${suffix}`;
        const customer = await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: 'team' } });
        const physical = await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        const vehicle = await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: physical.vin, physicalVehicleId: physical.id, customerId: customer.id, ccmId: 'team',
        } });
        await prisma.masterCallList.create({ data: {
          id: `row-${id}`, customerName: id, mobileNumber: '1234567890', vin: vehicle.vin,
          ccmId: 'team', ownerUserId: cre.id, vehicleId: vehicle.id,
        } });
      }
      const list = await request(ccm, 'GET', '/call-list?search=delete-race&limit=50');
      const [first, second] = list.body.records;
      const origin = { list: 'master', rowId: first.id, filters: { search: 'delete-race' } };
      const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
      assert.equal(created.status, 200);
      await lockSequence(created.body.token);
      let pending;
      try {
        pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForSequenceUpdate();
        await prisma.masterCallList.delete({ where: { id: second.id } });
        await prisma.vehicle.delete({ where: { id: second.vehicleId } });
        await prisma.customer.delete({ where: { id: second.customerId } });
        assert.equal((await request(ccm, 'GET', `/customers/${second.customerId}`)).status, 404);
        await admin.query('COMMIT');
        const result = await pending;
        assert.ok([403, 404, 409, 410].includes(result.status), `Unexpected status ${result.status}`);
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), null);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
      }
    });
    for (const scenario of [
      'deletion-first',
      'navigation-first',
      'deletion-holds-physical-navigation-waits',
      'navigation-holds-physical-deletion-waits',
    ]) {
      await t.test(`actual permanent customer deletion versus navigation: ${scenario}`, async () => {
        if (scenario === 'deletion-first') {
          const triggers = await admin.query(`SELECT c.relname AS table_name, t.tgname AS trigger_name
            FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND NOT t.tgisinternal
              AND c.relname IN ('customers', 'vehicles', 'physical_vehicles', 'workshop_visits',
                'master_call_lists', 'allocations')
            ORDER BY c.relname, t.tgname`);
          console.log(JSON.stringify({ kind: 'customer-deletion-lab-triggers', triggers: triggers.rows }));
        }
        const team = `actual-deletion-${scenario}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        const administrator = await prisma.user.create({ data: {
          id: `${team}-admin`, name: 'Admin', password: 'unused', role: 'ADMIN',
        } });
        const batches = new Map();
        for (const suffix of ['A', 'B']) {
          const variant = [
            'deletion-first',
            'navigation-first',
            'deletion-holds-physical-navigation-waits',
            'navigation-holds-physical-deletion-waits',
          ].indexOf(scenario);
          const vin = `DEL${['A', 'B', 'C', 'D'][variant]}VEH0000000${suffix}`;
          const content = [
            'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
            `RO-${team}-${suffix},${vin},${team}-${suffix},9000000001,Hyundai,Test,100,50,2026-01-15`,
          ].join('\n');
          const result = await request(owner, 'POST', '/imports/repair-orders', {
            fileName: `${team}-${suffix}.csv`, content,
          });
          assert.equal(result.status, 201, JSON.stringify(result.body));
          assert.equal(result.body.batch.status, 'completed', JSON.stringify(result.body));
          batches.set(vin, result.body.batch.id);
        }
        const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        assert.equal(list.body.records.length, 2);
        const [first, target] = list.body.records;
        const vehicle = await prisma.vehicle.findUnique({ where: { id: target.vehicleId } });
        const batchId = batches.get(vehicle.vin);
        assert.ok(batchId);
        const preview = await request(administrator, 'GET', `/imports/${batchId}/permanent-deletion/preview`);
        assert.equal(preview.status, 200, JSON.stringify(preview.body));
        assert.deepEqual(preview.body.blockers, []);
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const visitIds = preview.body.willDelete.filter(({ entityType }) => entityType === 'WorkshopVisit')
          .map(({ entityId }) => entityId);
        assert.equal(visitIds.length, 1);
        const expected = new Map(preview.body.willDelete.map(({ entityType, entityId }) => [entityType, entityId]));
        assert.equal(expected.get('Customer'), target.customerId);
        assert.equal(expected.get('Vehicle'), target.vehicleId);
        assert.equal(expected.get('MasterCallList'), target.id);
        const delegates = [
          ['Customer', prisma.customer], ['Vehicle', prisma.vehicle],
          ['MasterCallList', prisma.masterCallList], ['WorkshopVisit', prisma.workshopVisit],
        ];
        const beforeRecords = new Map(await Promise.all(delegates.map(async ([type, delegate]) =>
          [type, await delegate.findUnique({ where: { id: expected.get(type) } })])));
        const sequenceHash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
        const readSequence = async () => {
          const result = await admin.query(`SELECT position, version::text FROM customer_navigation_sequences
            WHERE "tokenHash" = $1`, [sequenceHash]);
          return result.rows[0] || null;
        };
        const beforeSequence = await readSequence();
        assert.deepEqual(beforeSequence, { position: 0, version: '0' });

        const events = [];
        const gates = [];
        const gate = (name, pattern) => {
          let arrive;
          let release;
          const reached = new Promise((resolve) => { arrive = resolve; });
          const resumed = new Promise((resolve) => { release = resolve; });
          const result = { name, pattern, reached, resumed, arrive, release, used: false };
          gates.push(result);
          return result;
        };
        const navigationGate = scenario === 'navigation-first' || scenario === 'navigation-holds-physical-deletion-waits'
          ? gate('navigation', /FROM "physical_vehicles".*FOR SHARE/is)
          : null;
        const deletionGate = scenario === 'deletion-first'
          ? gate('deletion', /FROM "workshop_visits".*FOR UPDATE/is)
          : scenario === 'deletion-holds-physical-navigation-waits'
            ? gate('deletion', /FROM "physical_vehicles".*FOR UPDATE/is)
            : null;
        const originalQuery = pg.Client.prototype.query;
        const originalWarn = console.warn;
        const warnings = [];
        console.warn = (...args) => {
          if (typeof args[0] === 'string' && args[0].startsWith('{"event":"transaction_conflict"')) {
            warnings.push(JSON.parse(args[0]));
          }
          originalWarn(...args);
        };
        pg.Client.prototype.query = function (...args) {
          const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
          const result = originalQuery.apply(this, args);
          if (!result || typeof result.then !== 'function') return result;
          const pid = this.processID;
          return result.then(async (value) => {
            if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) {
              events.push({ pid, sql: sql.trim(), at: performance.now() });
            }
            if (/FROM "import_batches".*FOR UPDATE/is.test(sql)) {
              events.push({ pid, sql, at: performance.now(), batchLock: true });
            }
            const selected = gates.find((item) => !item.used && item.pattern.test(sql));
            if (selected) {
              selected.used = true;
              selected.arrive({ pid, sql, at: performance.now() });
              await selected.resumed;
            }
            return value;
          }, (error) => {
            events.push({ pid, sql, code: error.code, message: error.message, at: performance.now() });
            throw error;
          });
        };
        const wait = async (promise, label) => {
          let timer;
          try {
            return await Promise.race([
              promise,
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 10000);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        const waitForBlockedBy = async (blockerPid, expression) => {
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            const state = await admin.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers
              FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
            const blocked = state.rows.find((row) => row.blockers.includes(blockerPid) && expression.test(row.query));
            if (blocked) return blocked;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error(`No transaction was observed waiting on backend ${blockerPid}`);
        };
        const navigate = () => request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        const remove = () => request(administrator, 'DELETE', `/imports/${batchId}/permanent-deletion`, {
          confirmationToken: preview.body.confirmationToken,
        });
        let navRequest;
        let deleteRequest;
        let navPid;
        let deletePid;
        let navStart;
        let deleteStart;
        let navPublished = false;
        const edges = [];
        try {
          if (scenario === 'deletion-first') {
            deleteRequest = remove();
            ({ pid: deletePid, at: deleteStart } = await wait(deletionGate.reached, 'deletion locks'));
            navRequest = navigate();
            const blocked = await waitForBlockedBy(deletePid, /pg_advisory_xact_lock/i);
            navPid = blocked.pid;
            navStart = performance.now();
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [deletePid])).rows[0].blockers, []);
            edges.push({ waiter: 'navigation', blocker: 'deletion', table: 'ccm-advisory-lock' });
            deletionGate.release();
          } else if (scenario === 'deletion-holds-physical-navigation-waits') {
            deleteRequest = remove();
            ({ pid: deletePid, at: deleteStart } = await wait(deletionGate.reached, 'deletion physical lock'));
            navRequest = navigate();
            const blocked = await waitForBlockedBy(deletePid, /pg_advisory_xact_lock/i);
            navPid = blocked.pid;
            navStart = performance.now();
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [deletePid])).rows[0].blockers, []);
            edges.push({ waiter: 'navigation', blocker: 'deletion', table: 'ccm-advisory-lock' });
            deletionGate.release();
          } else {
            navRequest = navigate();
            navRequest.then(() => { navPublished = true; });
            ({ pid: navPid, at: navStart } = await wait(navigationGate.reached, 'navigation physical lock'));
            deleteRequest = remove();
            const blocked = await waitForBlockedBy(navPid, /pg_advisory_xact_lock/i);
            deletePid = blocked.pid;
            deleteStart = performance.now();
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [navPid])).rows[0].blockers, []);
            edges.push({ waiter: 'deletion', blocker: 'navigation', table: 'ccm-advisory-lock' });
            assert.equal(navPublished, false);
            assert.deepEqual(await readSequence(), beforeSequence);
            navigationGate.release();
          }
          const [navResult, deleteResult] = await wait(Promise.all([navRequest, deleteRequest]), 'both requests');
          const errors = events.filter(({ code }) => code);
          assert.equal(errors.some(({ code }) => ['40P01', '40001', '55P03', '57014'].includes(code)), false, JSON.stringify(errors));
          const deadlocks = errors.filter(({ code }) => code === '40P01');
          assert.equal(deadlocks.length, 0, JSON.stringify(events));
          const commit = (pid, start) => events.find((event) =>
            event.pid === pid && event.at > start && /^COMMIT\b/i.test(event.sql));
          const navCommit = commit(navPid, navStart);
          const batchLocks = events.filter(({ batchLock, at }) => batchLock && at > deleteStart);
          const lastDeletionPid = batchLocks.at(-1)?.pid || deletePid;
          const deleteCommit = commit(lastDeletionPid, batchLocks.at(-1)?.at || deleteStart);
          assert.equal(deleteResult.status, 200);
          assert.ok(deleteCommit, JSON.stringify(events));
          assert.equal((await prisma.importBatch.findUnique({ where: { id: batchId } })).status, 'permanently_deleted');
          for (const [type, delegate] of delegates) {
            assert.equal(await delegate.findUnique({ where: { id: expected.get(type) } }), null, type);
          }
          if (scenario === 'navigation-first' || scenario === 'navigation-holds-physical-deletion-waits') {
            assert.equal(navResult.status, 200);
            assert.equal(navResult.body.customer.id, target.customerId);
            assert.ok(navCommit && navCommit.at < deleteCommit.at, JSON.stringify(events));
            assert.deepEqual(await readSequence(), { position: 1, version: '1' });
          } else {
            assert.equal(navResult.body.customer, undefined);
            assert.ok([403, 404, 409, 410].includes(navResult.status), JSON.stringify(navResult.body));
            assert.ok([null, 0].includes(await sequencePosition(created.body.token)));
          }
          assert.equal(await prisma.auditLog.count({ where: {
            entityId: batchId, action: 'REPAIR_ORDER_IMPORT_PERMANENT_DELETION_FAILED',
          } }), 0);
          assert.equal(await prisma.auditLog.count({ where: {
            entityId: batchId, action: 'REPAIR_ORDER_IMPORT_PERMANENTLY_DELETED',
          } }), 1);
          assert.ok(await prisma.physicalVehicle.findUnique({ where: { id: vehicle.physicalVehicleId } }));
          console.log(JSON.stringify({
            kind: 'actual-customer-deletion-concurrency', scenario,
            navigationStatus: navResult.status, deletionStatus: deleteResult.status,
            sqlstates: errors.map(({ pid, code }) => ({ transaction: pid === navPid ? 'navigation' : pid === deletePid ? 'deletion' : 'other', code })),
            navigationCommitted: Boolean(navCommit), deletionCommitted: Boolean(deleteCommit), edges,
          }));
        } finally {
          for (const item of gates) item.release();
          await Promise.allSettled([navRequest, deleteRequest].filter(Boolean));
          pg.Client.prototype.query = originalQuery;
          console.warn = originalWarn;
        }
      });
    }
    for (const [operation, sqlstate] of [
      ['navigation', '40P01'], ['navigation', '40001'], ['navigation', '22012'],
      ['deletion', '40P01'], ['deletion', '40001'], ['deletion', '22012'],
    ]) {
      await t.test(`PostgreSQL ${sqlstate} during ${operation} ${sqlstate === '22012' ? 'is not retried' : 'exhausts retries atomically'}`, async () => {
        const team = `retry-${operation}-${sqlstate}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        const administrator = await prisma.user.create({ data: {
          id: `${team}-admin`, name: 'Admin', password: 'unused', role: 'ADMIN',
        } });
        const batches = new Map();
        for (const suffix of ['A', 'B']) {
          const vin = `RT${operation === 'navigation' ? 'N' : 'D'}${sqlstate}CAR0000${suffix}`;
          const content = [
            'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
            `RO-${team}-${suffix},${vin},${team}-${suffix},9000000001,Hyundai,Test,100,50,2026-01-15`,
          ].join('\n');
          const imported = await request(owner, 'POST', '/imports/repair-orders', {
            fileName: `${team}-${suffix}.csv`, content,
          });
          assert.equal(imported.status, 201, JSON.stringify(imported.body));
          assert.equal(imported.body.batch.status, 'completed', JSON.stringify(imported.body));
          batches.set(vin, imported.body.batch.id);
        }
        const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        assert.equal(list.body.records.length, 2);
        const [first, target] = list.body.records;
        const vehicle = await prisma.vehicle.findUnique({ where: { id: target.vehicleId } });
        const batchId = batches.get(vehicle.vin);
        assert.ok(batchId);
        const preview = await request(administrator, 'GET', `/imports/${batchId}/permanent-deletion/preview`);
        assert.equal(preview.status, 200);
        assert.deepEqual(preview.body.blockers, []);
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const visitId = preview.body.willDelete.find(({ entityType }) => entityType === 'WorkshopVisit')?.entityId;
        const visit = await prisma.workshopVisit.findUnique({ where: { id: visitId } });
        const customer = await prisma.customer.findUnique({ where: { id: target.customerId } });
        const master = await prisma.masterCallList.findUnique({ where: { id: target.id } });
        const sequenceHash = createHash('sha256').update(created.body.token, 'ascii').digest('hex');
        const beforeSequence = (await admin.query(`SELECT position, version::text FROM customer_navigation_sequences
          WHERE "tokenHash" = $1`, [sequenceHash])).rows[0];
        let attempts = 0;
        let rollbacks = 0;
        const warnings = [];
        const originalQuery = pg.Client.prototype.query;
        const originalWarn = console.warn;
        console.warn = (...args) => {
          if (typeof args[0] === 'string' && args[0].startsWith('{"event":"transaction_conflict"')) {
            warnings.push(JSON.parse(args[0]));
          }
          originalWarn(...args);
        };
        pg.Client.prototype.query = function (...args) {
          const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
          const result = originalQuery.apply(this, args);
          if (!result || typeof result.then !== 'function') return result;
          if (/^\s*ROLLBACK\b/i.test(sql)) {
            return result.then((value) => { rollbacks += 1; return value; });
          }
          const matches = operation === 'navigation'
            ? /UPDATE "customer_navigation_sequences" SET "position"/i.test(sql)
            : /DELETE FROM (?:\"public\"\.)?\"workshop_visits\"/i.test(sql);
          if (!matches) return result;
          return result.then(async (value) => {
            attempts += 1;
            await originalQuery.call(this, `DO $$ BEGIN RAISE EXCEPTION 'injected test failure' USING ERRCODE = '${sqlstate}'; END $$`);
            return value;
          });
        };
        try {
          const result = operation === 'navigation'
            ? await request(owner, 'POST', '/customer-navigation/next', { token: created.body.token })
            : await request(administrator, 'DELETE', `/imports/${batchId}/permanent-deletion`, {
              confirmationToken: preview.body.confirmationToken,
            });
          const retryable = sqlstate !== '22012';
          assert.equal(result.status, retryable ? 409 : 500, JSON.stringify(result.body));
          assert.equal(result.body.customer, undefined);
          assert.equal(attempts, retryable ? 3 : 1);
          assert.equal(rollbacks, attempts);
          assert.equal(warnings.length, retryable ? 3 : 0);
          if (retryable) assert.deepEqual(warnings.map(({ outcome }) => outcome), ['retry', 'retry', 'exhausted']);
          assert.deepEqual((await admin.query(`SELECT position, version::text FROM customer_navigation_sequences
            WHERE "tokenHash" = $1`, [sequenceHash])).rows[0], beforeSequence);
          assert.equal((await prisma.importBatch.findUnique({ where: { id: batchId } })).status, 'completed');
          assert.deepEqual(await prisma.customer.findUnique({ where: { id: target.customerId } }), customer);
          assert.deepEqual(await prisma.vehicle.findUnique({ where: { id: vehicle.id } }), vehicle);
          assert.deepEqual(await prisma.masterCallList.findUnique({ where: { id: target.id } }), master);
          assert.deepEqual(await prisma.workshopVisit.findUnique({ where: { id: visitId } }), visit);
          if (operation === 'deletion') {
            assert.equal(await prisma.auditLog.count({ where: {
              entityId: batchId, action: 'REPAIR_ORDER_IMPORT_PERMANENT_DELETION_FAILED',
            } }), 1);
            assert.equal(await prisma.auditLog.count({ where: {
              entityId: batchId, action: 'REPAIR_ORDER_IMPORT_PERMANENTLY_DELETED',
            } }), 0);
          }
        } finally {
          pg.Client.prototype.query = originalQuery;
          console.warn = originalWarn;
        }
      });
    }
    await t.test('a navigation retry does not advance a concurrently changed sequence', async () => {
      const owner = await prisma.user.create({ data: {
        id: 'retry-sequence-ccm', name: 'CCM', password: 'unused', role: 'CCM', ccmId: 'retry-sequence-team',
      } });
      for (const suffix of ['a', 'b', 'c']) {
        const id = `retry-sequence-${suffix}`;
        await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: owner.ccmId } });
        await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: owner.ccmId,
        } });
        await prisma.masterCallList.create({ data: {
          id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
          vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: owner.ccmId,
        } });
      }
      const list = await request(owner, 'GET', '/call-list?search=retry-sequence&limit=50');
      assert.equal(list.status, 200);
      assert.equal(list.body.records.length, 3);
      const [first, second] = list.body.records;
      const created = await request(owner, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'retry-sequence' } }, customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      let markRollback;
      let releaseRollback;
      const rolledBack = new Promise((resolve) => { markRollback = resolve; });
      const resume = new Promise((resolve) => { releaseRollback = resolve; });
      const originalQuery = pg.Client.prototype.query;
      let injected = false;
      let victimPid;
      pg.Client.prototype.query = function (...args) {
        const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
        const result = originalQuery.apply(this, args);
        if (!result || typeof result.then !== 'function') return result;
        if (!injected && /UPDATE "customer_navigation_sequences" SET "position"/i.test(sql)) {
          injected = true;
          victimPid = this.processID;
          return result.then(async (value) => {
            await originalQuery.call(this, "DO $$ BEGIN RAISE EXCEPTION 'injected test failure' USING ERRCODE = '40P01'; END $$");
            return value;
          });
        }
        if (this.processID === victimPid && /^\s*ROLLBACK\b/i.test(sql)) {
          return result.then(async (value) => { markRollback(); await resume; return value; });
        }
        return result;
      };
      let pending;
      let timer;
      try {
        pending = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        await Promise.race([
          rolledBack,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Navigation rollback was not observed.')), 10000); }),
        ]);
        assert.equal(await sequencePosition(created.body.token), 0);
        const concurrent = await request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(concurrent.status, 200, JSON.stringify(concurrent.body));
        assert.equal(concurrent.body.customer.id, second.customerId);
        releaseRollback();
        const result = await pending;
        assert.equal(result.status, 409, JSON.stringify(result.body));
        assert.equal(result.body.customer, undefined);
        assert.equal(await sequencePosition(created.body.token), 1);
      } finally {
        clearTimeout(timer);
        releaseRollback();
        if (pending) await pending;
        pg.Client.prototype.query = originalQuery;
      }
    });
    for (const ordering of ['writer-first', 'navigation-first']) {
    await t.test(`permanent import deletion: ${ordering}`, async () => {
      const administrator = await prisma.user.create({ data: {
        id: `gap-deletion-admin-${ordering}`, name: 'Admin', password: 'unused', role: 'ADMIN',
      } });
      const batches = new Map();
      const search = `Gap-Delete-${ordering}`;
      for (const suffix of ['A', 'B']) {
        const vin = `GAP${ordering === 'writer-first' ? 'W' : 'N'}DELETEVN0000${suffix}`;
        const content = [
          'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
          `GAP-DELETE-RO-${ordering}-${suffix},${vin},${search}-${suffix},9000000001,Hyundai,Test,100,50,2026-01-15`,
        ].join('\n');
        const imported = await request(ccm, 'POST', '/imports/repair-orders', {
          fileName: `gap-delete-${ordering}-${suffix}.csv`, content,
        });
        assert.equal(imported.status, 201, JSON.stringify(imported.body));
        assert.equal(imported.body.batch.status, 'completed', JSON.stringify(imported.body));
        batches.set(vin, imported.body.batch.id);
      }
      const list = await request(ccm, 'GET', `/call-list?search=${search}&limit=50`);
      assert.equal(list.status, 200);
      assert.equal(list.body.records.length, 2);
      const [first, second] = list.body.records;
      const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
      const batchId = batches.get(target.vin);
      assert.ok(batchId, JSON.stringify({ vin: target.vin, batchVins: [...batches.keys()], row: second }));
      const preview = await request(administrator, 'GET', `/imports/${batchId}/permanent-deletion/preview`);
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      assert.deepEqual(preview.body.blockers, []);
      assert.ok(preview.body.confirmationToken);
      const created = await request(ccm, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      let pending;
      let deletion;
      try {
        if (ordering === 'writer-first') {
          const removed = await request(administrator, 'DELETE', `/imports/${batchId}/permanent-deletion`, {
            confirmationToken: preview.body.confirmationToken,
          });
          assert.equal(removed.status, 200, JSON.stringify(removed.body));
          pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
          const denied = await pending;
          assert.ok([403, 410].includes(denied.status), JSON.stringify(denied.body));
          assert.equal(denied.body.customer, undefined);
          assert.equal(await sequencePosition(created.body.token), null);
        } else {
          await admin.query('BEGIN');
          await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
          pending = request(ccm, 'POST', '/customer-navigation/next', { token: created.body.token });
          await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
          deletion = request(administrator, 'DELETE', `/imports/${batchId}/permanent-deletion`, {
            confirmationToken: preview.body.confirmationToken,
          });
          await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
          assert.equal(await sequencePosition(created.body.token), 0);
          await admin.query('COMMIT');
          const navigated = await pending;
          const removed = await deletion;
          assert.equal(navigated.status, 200, JSON.stringify(navigated.body));
          assert.equal(navigated.body.customer.id, second.customerId);
          assert.equal(removed.status, 200, JSON.stringify(removed.body));
          assert.equal(await sequencePosition(created.body.token), 1);
        }
        assert.equal(await prisma.customer.findUnique({ where: { id: second.customerId } }), null);
        assert.equal(await prisma.vehicle.findUnique({ where: { id: second.vehicleId } }), null);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        if (deletion) await deletion;
      }
    });
    }
    for (const ordering of ['writer-first', 'navigation-first']) {
      await t.test(`import rollback restores vehicle customer ownership: ${ordering}`, async () => {
        const { recordImportChange } = await import('../src/utils/importChangeLog.js');
        const { rollbackImportBatch } = await import('../src/services/importRollbackService.js');
        const prefix = `rollback-owner-${ordering}`;
        for (const suffix of ['a', 'b']) {
          const id = `${prefix}-${suffix}`;
          await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: 'team' } });
          await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
          await prisma.vehicle.create({ data: {
            id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: 'team',
          } });
          await prisma.masterCallList.create({ data: {
            id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
            vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: 'team', ownerUserId: cre.id,
          } });
        }
        const list = await request(cre, 'GET', `/call-list?search=${prefix}&limit=50`);
        assert.equal(list.status, 200);
        assert.equal(list.body.records.length, 2);
        const [first, second] = list.body.records;
        const oldCustomerId = `${prefix}-old-customer`;
        await prisma.customer.create({ data: {
          id: oldCustomerId, customerCode: oldCustomerId, fullName: oldCustomerId, ccmId: 'other-team',
        } });
        const batchId = `${prefix}-batch`;
        const progressId = `${prefix}-progress`;
        await prisma.importBatch.create({ data: {
          id: batchId, fileName: 'ownership-evidence.csv', ccmId: 'team',
          status: 'completed', totalRows: 1, processedRows: 1, appendedRows: 1,
          rollbackSupported: true, statsComplete: true, affectedCountsComplete: true,
          rowProgress: { create: {
            id: progressId, rowNumber: 2, status: 'completed', outcome: 'appended',
            mutationState: 'complete', loggedChangeCount: 2,
          } },
        } });
        await prisma.$transaction(async (transaction) => {
          const before = await transaction.vehicle.update({
            where: { id: second.vehicleId }, data: { customerId: oldCustomerId },
          });
          const after = await transaction.vehicle.update({
            where: { id: second.vehicleId }, data: { customerId: second.customerId },
          });
          await recordImportChange(transaction, {
            importBatchId: batchId, rowProgressId: progressId, sequence: 1, entityType: 'Vehicle',
            entityId: second.vehicleId, ccmId: 'team', operation: 'UPDATE',
            before: { customerId: before.customerId, updatedAt: before.updatedAt },
            after: { customerId: after.customerId, updatedAt: after.updatedAt },
          });
          const visit = await transaction.workshopVisit.create({ data: {
            id: `${prefix}-visit`, repairOrderNo: `${prefix}-ro`,
            normalizedRepairOrderNo: `${prefix}-ro`.toUpperCase(), customerId: second.customerId,
            vehicleId: second.vehicleId, physicalVehicleId: after.physicalVehicleId, ccmId: 'team',
          } });
          await recordImportChange(transaction, {
            importBatchId: batchId, rowProgressId: progressId, sequence: 2, entityType: 'WorkshopVisit',
            entityId: visit.id, ccmId: 'team', operation: 'CREATE', before: {}, after: visit,
          });
        });
        const created = await request(cre, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: prefix } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        let pending;
        let rollback;
        try {
          if (ordering === 'writer-first') {
            await rollbackImportBatch(batchId, ccm.id);
            pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
            const denied = await pending;
            assert.ok([403, 410].includes(denied.status), JSON.stringify(denied.body));
            assert.equal(denied.body.customer, undefined);
            assert.equal(await sequencePosition(created.body.token), null);
          } else {
            await admin.query('BEGIN');
            await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
            pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
            await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
            rollback = rollbackImportBatch(batchId, ccm.id).then(
              () => ({ error: null }), (error) => ({ error }),
            );
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            assert.equal(await sequencePosition(created.body.token), 0);
            await admin.query('COMMIT');
            const allowed = await pending;
            assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
            assert.equal(allowed.body.customer.id, second.customerId);
            const completed = await rollback;
            if (completed.error) throw completed.error;
            assert.equal(await sequencePosition(created.body.token), 1);
          }
          assert.equal((await prisma.vehicle.findUnique({ where: { id: second.vehicleId } })).customerId, oldCustomerId);
          assert.equal((await prisma.importBatch.findUnique({ where: { id: batchId } })).status, 'rolled_back');
        } finally {
          await admin.query('ROLLBACK');
          if (pending) await pending;
          if (rollback) await rollback;
        }
      });
    }
    await t.test('real repair-order import after graph discovery remains outside the response', async () => {
      const owner = await prisma.user.create({ data: {
        id: 'late-import-ccm', name: 'CCM', password: 'unused', role: 'CCM', ccmId: 'late-import-team',
      } });
      const assignee = await prisma.user.create({ data: {
        id: 'late-import-cre', name: 'CRE', password: 'unused', role: 'CRE', ccmId: 'late-import-team',
      } });
      for (const suffix of ['a', 'b']) {
        const id = `late-import-${suffix}`;
        await prisma.customer.create({ data: {
          id, customerCode: id, fullName: id, mobileNumber: '9000000000', ccmId: owner.ccmId,
        } });
        await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: owner.ccmId,
        } });
        await prisma.masterCallList.create({ data: {
          id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
          vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: owner.ccmId, ownerUserId: assignee.id,
        } });
      }
      const list = await request(owner, 'GET', '/call-list?search=late-import&limit=50');
      const [first, second] = list.body.records;
      assert.ok(first && second);
      await prisma.physicalVehicle.create({ data: { id: 'zz-late-import-physical', vin: 'LATEEXTRAPHYS1234' } });
      await prisma.vehicle.create({ data: {
        id: 'zz-late-import-vehicle', vin: 'LATEEXTRAPHYS1234', physicalVehicleId: 'zz-late-import-physical',
        customerId: second.customerId, ccmId: owner.ccmId,
      } });
      const created = await request(owner, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: 'late-import' } },
        customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
      const content = [
        'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
        'LATE-IMPORT-RO,LATEEXTRAPHYS1234,Other Name,9000000000,Hyundai,Test,100,50,2026-01-15',
      ].join('\n');
      let pending;
      let imported;
      try {
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [target.physicalVehicleId]);
        pending = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
        imported = request(owner, 'POST', '/imports/repair-orders', {
          fileName: 'late-import.csv', content,
        });
        await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
        assert.equal(await sequencePosition(created.body.token), 0);
        await admin.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 200, JSON.stringify(result.body));
        const importResult = await imported;
        assert.equal(importResult.status, 201, JSON.stringify(importResult.body));
        assert.equal(importResult.body.batch.status, 'completed', JSON.stringify(importResult.body));
        const visit = await prisma.workshopVisit.findFirst({
          where: { normalizedRepairOrderNo: 'LATE-IMPORT-RO', ccmId: owner.ccmId },
        });
        assert.ok(visit);
        assert.equal(result.body.customer.visits.some(({ id }) => id === visit.id), false);
        assert.equal(await sequencePosition(created.body.token), 1);
        const direct = await request(owner, 'GET', `/customers/${second.customerId}`);
        assert.equal(direct.status, 200);
        assert.equal(direct.body.customer.visits.some(({ id }) => id === visit.id), true);
      } finally {
        await admin.query('ROLLBACK');
        if (pending) await pending;
        if (imported) await imported;
      }
    });
    for (const ordering of ['writer-first', 'navigation-first']) {
      await t.test(`repair-order import relinks a Master authorization witness: ${ordering}`, async () => {
        const team = `import-relink-${ordering}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        const assignee = await prisma.user.create({ data: {
          id: `${team}-cre`, name: 'CRE', password: 'unused', role: 'CRE', ccmId: team,
        } });
        for (const suffix of ['a', 'b', 'real']) {
          const id = `${team}-${suffix}`;
          const vin = suffix === 'real'
            ? ordering === 'writer-first' ? 'RELAREVAAA1234567' : 'RELAPRVAAA1234567'
            : `VIN-${id}`;
          await prisma.customer.create({ data: {
            id, customerCode: id, fullName: id, mobileNumber: '9000000000', ccmId: team,
          } });
          await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin } });
          await prisma.vehicle.create({ data: {
            id: `vehicle-${id}`, vin, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: team,
          } });
        }
        const realVehicle = await prisma.vehicle.findUnique({ where: { id: `vehicle-${team}-real` } });
        for (const suffix of ['a', 'b']) {
          const id = `${team}-${suffix}`;
          await prisma.masterCallList.create({ data: {
            id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
            vin: suffix === 'b' ? realVehicle.vin : `VIN-${id}`, vehicleId: `vehicle-${id}`,
            ccmId: team, ownerUserId: assignee.id,
          } });
        }
        const list = await request(assignee, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        assert.equal(list.body.records.length, 2);
        const target = list.body.records.find(({ id }) => id === `master-${team}-b`);
        const first = list.body.records.find(({ id }) => id !== target.id);
        const direction = list.body.records.indexOf(target) > list.body.records.indexOf(first) ? 'next' : 'previous';
        const created = await request(assignee, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const targetVehicle = await prisma.vehicle.findUnique({ where: { id: target.vehicleId } });
        const content = [
          'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
          `RELINK-RO-${ordering},${realVehicle.vin},Import After,9000000000,Hyundai,Test,100,50,2026-01-15`,
        ].join('\n');
        let pending;
        let imported;
        try {
          if (ordering === 'writer-first') {
            const result = await request(owner, 'POST', '/imports/repair-orders', {
              fileName: 'relink.csv', content,
            });
            assert.equal(result.status, 201, JSON.stringify(result.body));
            assert.equal(result.body.batch.status, 'completed', JSON.stringify(result.body));
            pending = request(assignee, 'POST', `/customer-navigation/${direction}`, { token: created.body.token });
            const denied = await pending;
            assert.ok([403, 410].includes(denied.status), JSON.stringify(denied.body));
            assert.equal(denied.body.customer, undefined);
            assert.equal(await sequencePosition(created.body.token), null);
          } else {
            await admin.query('BEGIN');
            await admin.query('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', [targetVehicle.id]);
            pending = request(assignee, 'POST', `/customer-navigation/${direction}`, { token: created.body.token });
            await waitForLock(`query LIKE '%FROM "vehicles"%FOR SHARE%'`);
            imported = request(owner, 'POST', '/imports/repair-orders', { fileName: 'relink.csv', content });
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            assert.equal(await sequencePosition(created.body.token), list.body.records.indexOf(first));
            await admin.query('COMMIT');
            const allowed = await pending;
            assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
            assert.equal(allowed.body.customer.id, target.customerId);
            const result = await imported;
            assert.equal(result.status, 201, JSON.stringify(result.body));
            assert.equal(result.body.batch.status, 'completed', JSON.stringify(result.body));
            assert.equal(await sequencePosition(created.body.token), list.body.records.indexOf(target));
          }
          assert.equal((await prisma.masterCallList.findUnique({ where: { id: target.id } })).vehicleId, realVehicle.id);
        } finally {
          await admin.query('ROLLBACK');
          if (pending) await pending;
          if (imported) await imported;
        }
      });
    }
    for (const ordering of ['writer-first', 'navigation-first']) {
      await t.test(`import rollback removes a Master assignment witness: ${ordering}`, async () => {
        const { recordImportChange } = await import('../src/utils/importChangeLog.js');
        const { rollbackImportBatch } = await import('../src/services/importRollbackService.js');
        const prefix = `rollback-assignment-${ordering}`;
        for (const suffix of ['a', 'b']) {
          const id = `${prefix}-${suffix}`;
          await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: 'team' } });
          await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
          await prisma.vehicle.create({ data: {
            id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: 'team',
          } });
          await prisma.masterCallList.create({ data: {
            id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
            vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: 'team', ownerUserId: cre.id,
          } });
        }
        const list = await request(cre, 'GET', `/call-list?search=${prefix}&limit=50`);
        assert.equal(list.status, 200);
        const [first, second] = list.body.records;
        assert.ok(first && second);
        const batchId = `${prefix}-batch`;
        await prisma.importBatch.create({ data: {
          id: batchId, fileName: 'assignment-evidence.csv', ccmId: 'team', status: 'completed',
          totalRows: 1, processedRows: 1, skippedRows: 1, rollbackSupported: true,
          statsComplete: true, affectedCountsComplete: true,
          allocationEvidenceState: 'complete', allocationChangeCount: 1,
          rowProgress: { create: {
            rowNumber: 2, status: 'completed', outcome: 'skipped', mutationState: 'complete', loggedChangeCount: 0,
          } },
        } });
        await prisma.$transaction(async (transaction) => {
          const before = await transaction.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: null } });
          const after = await transaction.masterCallList.update({ where: { id: second.id }, data: { ownerUserId: cre.id } });
          await recordImportChange(transaction, {
            importBatchId: batchId, evidenceScope: 'batch', sequence: 1, entityType: 'MasterCallList',
            entityId: second.id, ccmId: 'team', operation: 'UPDATE',
            before: { ownerUserId: before.ownerUserId, updatedAt: before.updatedAt },
            after: { ownerUserId: after.ownerUserId, updatedAt: after.updatedAt },
          });
        });
        const created = await request(cre, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: prefix } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const target = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        let pending;
        let rollback;
        try {
          if (ordering === 'writer-first') {
            await rollbackImportBatch(batchId, ccm.id);
            pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
            const denied = await pending;
            assert.ok([403, 410].includes(denied.status), JSON.stringify(denied.body));
            assert.equal(denied.body.customer, undefined);
            assert.equal(await sequencePosition(created.body.token), null);
          } else {
            await admin.query('BEGIN');
            await admin.query('SELECT id FROM vehicles WHERE id = $1 FOR UPDATE', [target.id]);
            pending = request(cre, 'POST', '/customer-navigation/next', { token: created.body.token });
            await waitForLock(`query LIKE '%FROM "vehicles"%FOR SHARE%'`);
            rollback = rollbackImportBatch(batchId, ccm.id).then(
              () => ({ error: null }), (error) => ({ error }),
            );
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            assert.equal(await sequencePosition(created.body.token), 0);
            await admin.query('COMMIT');
            const allowed = await pending;
            assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
            assert.equal(allowed.body.customer.id, second.customerId);
            const completed = await rollback;
            if (completed.error) throw completed.error;
            assert.equal(await sequencePosition(created.body.token), 1);
          }
          assert.equal((await prisma.masterCallList.findUnique({ where: { id: second.id } })).ownerUserId, null);
          assert.equal((await prisma.importBatch.findUnique({ where: { id: batchId } })).status, 'rolled_back');
        } finally {
          await admin.query('ROLLBACK');
          if (pending) await pending;
          if (rollback) await rollback;
        }
      });
    }
    for (const ordering of ['writer-first', 'navigation-first']) {
      await t.test(`legacy import cleanup removes a bounded visit: ${ordering}`, async () => {
        const { importSnapshot, recordImportChange } = await import('../src/utils/importChangeLog.js');
        const { cleanupLegacyImport, previewLegacyImportCleanup } = await import('../src/services/legacyImportReconciliationService.js');
        const team = `cleanup-${ordering}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        for (const suffix of ['a', 'b']) {
          const id = `${team}-${suffix}`;
          await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: team } });
          await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
          await prisma.vehicle.create({ data: {
            id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: team,
          } });
          await prisma.masterCallList.create({ data: {
            id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
            vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: team,
          } });
        }
        const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        const [first, second] = list.body.records;
        const vehicle = await prisma.vehicle.findUnique({ where: { id: second.vehicleId } });
        const visit = await prisma.workshopVisit.create({ data: {
          id: `aa-${team}`, repairOrderNo: `RO-${team}`, normalizedRepairOrderNo: `RO-${team}`.toUpperCase(),
          customerId: second.customerId, vehicleId: vehicle.id, physicalVehicleId: vehicle.physicalVehicleId,
          ccmId: team, visitDate: new Date('2025-05-01T00:00:00.000Z'),
        } });
        const blockingVisit = await prisma.workshopVisit.create({ data: {
          id: `zz-${team}`, repairOrderNo: `BLOCK-${team}`, normalizedRepairOrderNo: `BLOCK-${team}`.toUpperCase(),
          customerId: second.customerId, vehicleId: vehicle.id, physicalVehicleId: vehicle.physicalVehicleId,
          ccmId: team, visitDate: new Date('2024-05-01T00:00:00.000Z'),
        } });
        const batchId = `${team}-batch`;
        await prisma.importBatch.create({ data: {
          id: batchId, fileName: 'legacy.csv', ccmId: team, status: 'completed',
          totalRows: 1, processedRows: 1, createdRows: 1, rollbackSupported: false,
          rowProgress: { create: {
            id: `${team}-row`, rowNumber: 2, status: 'completed', outcome: 'created',
            mutationState: 'complete', loggedChangeCount: 1,
          } },
        } });
        await prisma.$transaction((transaction) => recordImportChange(transaction, {
          importBatchId: batchId, rowProgressId: `${team}-row`, evidenceScope: 'row', sequence: 1,
          entityType: 'WorkshopVisit', entityId: visit.id, ccmId: team,
          operation: 'CREATE', after: importSnapshot(visit),
        }));
        const preview = await previewLegacyImportCleanup(batchId);
        assert.deepEqual(preview.blockers, []);
        assert.deepEqual(preview.recordsToDelete.map(({ entityId }) => entityId), [visit.id]);
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        let pending;
        let cleanup;
        try {
          if (ordering === 'writer-first') {
            await cleanupLegacyImport(batchId, owner.id, preview.confirmationToken);
            pending = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            const result = await pending;
            assert.equal(result.status, 200, JSON.stringify(result.body));
            assert.equal(result.body.customer.visits.some(({ id }) => id === visit.id), false);
          } else {
            await admin.query('BEGIN');
            await admin.query('SELECT id FROM physical_vehicles WHERE id = $1 FOR UPDATE', [vehicle.physicalVehicleId]);
            pending = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
            cleanup = cleanupLegacyImport(batchId, owner.id, preview.confirmationToken).then(
              () => ({ error: null }), (error) => ({ error }),
            );
            await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR UPDATE%'`);
            assert.equal(await sequencePosition(created.body.token), 0);
            await admin.query('COMMIT');
            const result = await pending;
            assert.equal(result.status, 200, JSON.stringify(result.body));
            assert.equal(result.body.customer.visits.some(({ id }) => id === visit.id), true);
            const completed = await cleanup;
            if (completed.error) throw completed.error;
          }
          assert.equal(await sequencePosition(created.body.token), 1);
          assert.equal(await prisma.workshopVisit.findUnique({ where: { id: visit.id } }), null);
          assert.ok(await prisma.workshopVisit.findUnique({ where: { id: blockingVisit.id } }));
          const pvDate = await admin.query(`SELECT p."lastServiceDate",
            (SELECT MAX(w."visitDate") FROM workshop_visits w WHERE w."physicalVehicleId" = p.id) AS expected
            FROM physical_vehicles p WHERE p.id = $1`, [vehicle.physicalVehicleId]);
          assert.deepEqual(pvDate.rows[0].lastServiceDate, pvDate.rows[0].expected);
        } finally {
          await admin.query('ROLLBACK');
          if (pending) await pending;
          if (cleanup) await cleanup;
        }
      });
    }
    for (const ordering of ['cleanup-holds-physical-navigation-waits', 'navigation-holds-physical-cleanup-waits']) {
      await t.test(`legacy cleanup against navigation completes without deadlock: ${ordering}`, async () => {
        const { importSnapshot, recordImportChange } = await import('../src/utils/importChangeLog.js');
        const { cleanupLegacyImport, previewLegacyImportCleanup } = await import('../src/services/legacyImportReconciliationService.js');
        const team = `cleanup-conc-${ordering}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        for (const suffix of ['a', 'b']) {
          const id = `${team}-${suffix}`;
          await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: team } });
          await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
          await prisma.vehicle.create({ data: {
            id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: team,
          } });
          await prisma.masterCallList.create({ data: {
            id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
            vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: team,
          } });
        }
        const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        const [first, second] = list.body.records;
        const vehicle = await prisma.vehicle.findUniqueOrThrow({ where: { id: second.vehicleId } });
        const visit = await prisma.workshopVisit.create({ data: {
          id: `aa-${team}`, repairOrderNo: `RO-${team}`, normalizedRepairOrderNo: `RO-${team}`.toUpperCase(),
          customerId: second.customerId, vehicleId: vehicle.id, physicalVehicleId: vehicle.physicalVehicleId,
          ccmId: team, visitDate: new Date('2025-05-01T00:00:00.000Z'),
        } });
        const retainedVisit = await prisma.workshopVisit.create({ data: {
          id: `zz-${team}`, repairOrderNo: `RET-${team}`, normalizedRepairOrderNo: `RET-${team}`.toUpperCase(),
          customerId: second.customerId, vehicleId: vehicle.id, physicalVehicleId: vehicle.physicalVehicleId,
          ccmId: team, visitDate: new Date('2024-05-01T00:00:00.000Z'),
        } });
        const batchId = `${team}-batch`;
        await prisma.importBatch.create({ data: {
          id: batchId, fileName: 'legacy.csv', ccmId: team, status: 'completed',
          totalRows: 1, processedRows: 1, createdRows: 1, rollbackSupported: false,
          rowProgress: { create: {
            id: `${team}-row`, rowNumber: 2, status: 'completed', outcome: 'created',
            mutationState: 'complete', loggedChangeCount: 1,
          } },
        } });
        await prisma.$transaction((transaction) => recordImportChange(transaction, {
          importBatchId: batchId, rowProgressId: `${team}-row`, evidenceScope: 'row', sequence: 1,
          entityType: 'WorkshopVisit', entityId: visit.id, ccmId: team,
          operation: 'CREATE', after: importSnapshot(visit),
        }));
        const preview = await previewLegacyImportCleanup(batchId);
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        let arrive;
        let release;
        const reached = new Promise((resolve) => { arrive = resolve; });
        const resumed = new Promise((resolve) => { release = resolve; });
        const pattern = ordering === 'cleanup-holds-physical-navigation-waits'
          ? /FROM "physical_vehicles".*FOR UPDATE/is
          : /FROM "physical_vehicles".*FOR SHARE/is;
        const events = [];
        const originalQuery = pg.Client.prototype.query;
        let used = false;
        pg.Client.prototype.query = function (...args) {
          const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
          const result = originalQuery.apply(this, args);
          if (!result || typeof result.then !== 'function') return result;
          const pid = this.processID;
          return result.then(async (value) => {
            if (!used && pattern.test(sql)) {
              used = true;
              arrive({ pid });
              await resumed;
            }
            return value;
          }, (error) => {
            if (error.code) events.push({ pid, code: error.code });
            throw error;
          });
        };
        let navRequest;
        let cleanupRequest;
        try {
          if (ordering === 'cleanup-holds-physical-navigation-waits') {
            cleanupRequest = cleanupLegacyImport(batchId, owner.id, preview.confirmationToken);
            const { pid: cleanupPid } = await reached;
            navRequest = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR SHARE%'`);
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [cleanupPid])).rows[0].blockers, []);
            release();
          } else {
            navRequest = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            const { pid: navPid } = await reached;
            cleanupRequest = cleanupLegacyImport(batchId, owner.id, preview.confirmationToken);
            await waitForLock(`query LIKE '%FROM "physical_vehicles"%FOR UPDATE%'`);
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [navPid])).rows[0].blockers, []);
            release();
          }
          const [navResult, cleanupResult] = await Promise.all([navRequest, cleanupRequest]);
          assert.deepEqual(events.filter(({ code }) => code === '40P01'), []);
          assert.equal(
            navResult.status,
            ordering === 'cleanup-holds-physical-navigation-waits' ? 403 : 200,
            JSON.stringify(navResult.body),
          );
          assert.equal(cleanupResult.status, 'legacy_cleanup_completed');
          assert.equal(await prisma.workshopVisit.findUnique({ where: { id: visit.id } }), null);
          assert.ok(await prisma.workshopVisit.findUnique({ where: { id: retainedVisit.id } }));
          const pvDate = await admin.query(`SELECT p."lastServiceDate",
            (SELECT MAX(w."visitDate") FROM workshop_visits w WHERE w."physicalVehicleId" = p.id) AS expected
            FROM physical_vehicles p WHERE p.id = $1`, [vehicle.physicalVehicleId]);
          assert.deepEqual(pvDate.rows[0].lastServiceDate, pvDate.rows[0].expected);
          console.log(JSON.stringify({ kind: 'legacy-cleanup-concurrency', ordering, sqlstates: events }));
        } finally {
          release();
          await Promise.allSettled([navRequest, cleanupRequest].filter(Boolean));
          pg.Client.prototype.query = originalQuery;
        }
      });
    }
    await t.test('historical visit trigger maintains both physical dates across mutations and rollback', async () => {
      const team = 'trigger-invariant';
      for (const suffix of ['a', 'b']) {
        const id = `${team}-${suffix}`;
        await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: team } });
        await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: team,
        } });
      }
      const ids = [`physical-${team}-a`, `physical-${team}-b`];
      const check = async (expected) => {
        const result = await admin.query(`SELECT p.id, to_char(p."lastServiceDate", 'YYYY-MM-DD') AS actual,
          to_char(MAX(w."visitDate"), 'YYYY-MM-DD') AS expected
          FROM physical_vehicles p LEFT JOIN workshop_visits w ON w."physicalVehicleId" = p.id
          WHERE p.id = ANY($1::text[]) GROUP BY p.id ORDER BY p.id`, [ids]);
        assert.deepEqual(result.rows.map(({ actual }) => actual), expected);
        for (const row of result.rows) assert.equal(row.actual, row.expected);
      };
      const insert = (id, suffix, date) => prisma.workshopVisit.create({ data: {
        id, repairOrderNo: id, normalizedRepairOrderNo: id.toUpperCase(),
        customerId: `${team}-${suffix}`, vehicleId: `vehicle-${team}-${suffix}`,
        physicalVehicleId: `physical-${team}-${suffix}`, ccmId: team, visitDate: new Date(`${date}T00:00:00.000Z`),
      } });
      await insert(`${team}-a-old`, 'a', '2023-01-01');
      await insert(`${team}-a-moved`, 'a', '2024-01-01');
      await insert(`${team}-b-old`, 'b', '2022-01-01');
      await check(['2024-01-01', '2022-01-01']);
      await prisma.workshopVisit.update({
        where: { id: `${team}-a-moved` }, data: { visitDate: new Date('2021-01-01T00:00:00.000Z') },
      });
      await check(['2023-01-01', '2022-01-01']);
      await prisma.workshopVisit.update({
        where: { id: `${team}-a-moved` },
        data: { customerId: `${team}-b`, vehicleId: `vehicle-${team}-b`, physicalVehicleId: ids[1] },
      });
      await check(['2023-01-01', '2022-01-01']);
      await prisma.workshopVisit.update({
        where: { id: `${team}-a-moved` }, data: { visitDate: new Date('2025-01-01T00:00:00.000Z') },
      });
      await check(['2023-01-01', '2025-01-01']);
      await assert.rejects(prisma.$transaction(async (transaction) => {
        await transaction.workshopVisit.update({
          where: { id: `${team}-a-moved` },
          data: { customerId: `${team}-a`, vehicleId: `vehicle-${team}-a`, physicalVehicleId: ids[0] },
        });
        throw new Error('injected rollback');
      }), /injected rollback/);
      await check(['2023-01-01', '2025-01-01']);
      await prisma.workshopVisit.delete({ where: { id: `${team}-a-moved` } });
      await check(['2023-01-01', '2022-01-01']);
      await prisma.workshopVisit.deleteMany({ where: { id: { in: [`${team}-a-old`, `${team}-b-old`] } } });
      await check([null, null]);
    });
    for (const ordering of ['navigation-first', 'rollback-first']) {
      await t.test(`visit-date rollback against navigation completes without deadlock: ${ordering}`, async () => {
        const { recordImportChange } = await import('../src/utils/importChangeLog.js');
        const { importRollbackCompleteness } = await import('../src/utils/importBatchStats.js');
        const { rollbackImportBatch } = await import('../src/services/importRollbackService.js');
        const team = `rollback-visit-date-${ordering}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        for (const suffix of ['a', 'b']) {
          const id = `${team}-${suffix}`;
          await prisma.customer.create({ data: { id, customerCode: id, fullName: id, ccmId: team } });
          await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
          await prisma.vehicle.create({ data: {
            id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`, customerId: id, ccmId: team,
          } });
          await prisma.masterCallList.create({ data: {
            id: `master-${id}`, customerName: id, mobileNumber: '9000000000',
            vin: `VIN-${id}`, vehicleId: `vehicle-${id}`, ccmId: team,
          } });
        }
        const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        const [first, target] = list.body.records;
        const targetVehicle = await prisma.vehicle.findUniqueOrThrow({ where: { id: target.vehicleId } });
        const firstVehicle = await prisma.vehicle.findUniqueOrThrow({ where: { id: first.vehicleId } });
        const earlier = new Date('2023-01-01T00:00:00.000Z');
        const later = new Date('2024-01-01T00:00:00.000Z');
        const oldVisit = await prisma.workshopVisit.create({ data: {
          id: `aa-${team}`, repairOrderNo: `RO-${team}`, normalizedRepairOrderNo: `RO-${team}`.toUpperCase(),
          customerId: target.customerId, vehicleId: targetVehicle.id, physicalVehicleId: targetVehicle.physicalVehicleId,
          ccmId: team, visitDate: earlier,
        } });
        const changedVisit = await prisma.workshopVisit.update({ where: { id: oldVisit.id }, data: { visitDate: later } });
        const createdVisit = await prisma.workshopVisit.create({ data: {
          id: `zz-${team}`, repairOrderNo: `CREATE-${team}`, normalizedRepairOrderNo: `CREATE-${team}`.toUpperCase(),
          customerId: first.customerId, vehicleId: firstVehicle.id, physicalVehicleId: firstVehicle.physicalVehicleId,
          ccmId: team, visitDate: earlier,
        } });
        const batchId = `${team}-batch`;
        const rowId = `${team}-row`;
        await prisma.importBatch.create({ data: {
          id: batchId, fileName: 'rollback-date.csv', ccmId: team, status: 'completed',
          totalRows: 1, processedRows: 1, rollbackSupported: true,
          rowProgress: { create: {
            id: rowId, rowNumber: 2, status: 'completed', outcome: 'appended',
            mutationState: 'complete', loggedChangeCount: 2,
          } },
        } });
        await prisma.$transaction(async (transaction) => {
          await recordImportChange(transaction, {
            importBatchId: batchId, rowProgressId: rowId, sequence: 1, entityType: 'WorkshopVisit',
            entityId: createdVisit.id, ccmId: team, operation: 'CREATE', after: createdVisit,
          });
          await recordImportChange(transaction, {
            importBatchId: batchId, rowProgressId: rowId, sequence: 2, entityType: 'WorkshopVisit',
            entityId: changedVisit.id, ccmId: team, operation: 'UPDATE',
            before: { repairOrderNo: oldVisit.repairOrderNo, visitDate: oldVisit.visitDate, updatedAt: oldVisit.updatedAt },
            after: { repairOrderNo: changedVisit.repairOrderNo, visitDate: changedVisit.visitDate, updatedAt: changedVisit.updatedAt },
          });
        });
        assert.equal(await importRollbackCompleteness(prisma, batchId, 1), true);
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);

        const gates = [];
        const gate = (pattern) => {
          let arrive;
          let release;
          const reached = new Promise((resolve) => { arrive = resolve; });
          const resumed = new Promise((resolve) => { release = resolve; });
          const item = { pattern, reached, resumed, arrive, release, used: false };
          gates.push(item);
          return item;
        };
        const navGate = ordering === 'navigation-first' ? gate(/FROM "physical_vehicles".*FOR SHARE/is) : null;
        const rollbackGate = ordering === 'rollback-first' ? gate(/FROM "physical_vehicles".*FOR UPDATE/is) : null;
        const events = [];
        const originalQuery = pg.Client.prototype.query;
        pg.Client.prototype.query = function (...args) {
          const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
          const result = originalQuery.apply(this, args);
          if (!result || typeof result.then !== 'function') return result;
          const pid = this.processID;
          return result.then(async (value) => {
            const selected = gates.find((item) => !item.used && item.pattern.test(sql));
            if (selected) {
              selected.used = true;
              selected.arrive({ pid });
              await selected.resumed;
            }
            return value;
          }, (error) => {
            if (error.code) events.push({ pid, code: error.code });
            throw error;
          });
        };
        const wait = async (promise, label) => {
          let timer;
          try {
            return await Promise.race([
              promise,
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 10000); }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        const waitForBlocked = async (waiter, blocker) => {
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            const result = await admin.query(
              'SELECT query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE pid = $1', [waiter],
            );
            if (result.rows[0]?.blockers.includes(blocker)) return result.rows[0].query;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          throw new Error(`Backend ${waiter} did not block on ${blocker}`);
        };
        let navRequest;
        let rollbackRequest;
        let navPid;
        let rollbackPid;
        try {
          if (ordering === 'navigation-first') {
            navRequest = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            ({ pid: navPid } = await wait(navGate.reached, 'navigation physical lock'));
            rollbackRequest = rollbackImportBatch(batchId, owner.id).then(
              (value) => ({ value }), (error) => ({ error }),
            );
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            const blocked = (await admin.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%pg_advisory_xact_lock%'`)).rows[0];
            assert.ok(blocked && blocked.blockers.includes(navPid));
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [navPid])).rows[0].blockers, []);
            navGate.release();
          } else {
            rollbackRequest = rollbackImportBatch(batchId, owner.id).then(
              (value) => ({ value }), (error) => ({ error }),
            );
            ({ pid: rollbackPid } = await wait(rollbackGate.reached, 'rollback physical lock'));
            navRequest = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            const blocked = (await admin.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%pg_advisory_xact_lock%'`)).rows[0];
            assert.ok(blocked && blocked.blockers.includes(rollbackPid));
            assert.match(blocked.query, /pg_advisory_xact_lock/i);
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [rollbackPid])).rows[0].blockers, []);
            rollbackGate.release();
          }
          const [navigation, rollback] = await wait(Promise.all([navRequest, rollbackRequest]), 'rollback outcomes');
          assert.deepEqual(events.filter(({ code }) => code === '40P01'), []);
          assert.equal(navigation.status, 200, JSON.stringify(navigation.body));
          assert.equal(rollback.error, undefined, rollback.error?.message);
          const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });
          assert.equal(batch.status, 'rolled_back');
          const currentVisit = await prisma.workshopVisit.findUniqueOrThrow({ where: { id: changedVisit.id } });
          assert.equal(currentVisit.visitDate.toISOString(), earlier.toISOString());
          assert.equal(await prisma.workshopVisit.findUnique({ where: { id: createdVisit.id } }), null);
          assert.equal(await prisma.auditLog.count({ where: {
            entityId: batchId, action: 'REPAIR_ORDER_IMPORT_ROLLED_BACK',
          } }), 1);
          const dates = await admin.query(`SELECT p."lastServiceDate",
            (SELECT MAX(w."visitDate") FROM workshop_visits w WHERE w."physicalVehicleId" = p.id) AS expected
            FROM physical_vehicles p WHERE p.id = ANY($1::text[])`, [[targetVehicle.physicalVehicleId, firstVehicle.physicalVehicleId]]);
          assert.equal(dates.rowCount, 2);
          for (const date of dates.rows) assert.deepEqual(date.lastServiceDate, date.expected);
          console.log(JSON.stringify({ kind: 'visit-date-rollback-concurrency', ordering,
            sqlstates: events, rollbackSucceeded: !rollback.error }));
        } finally {
          gates.forEach(({ release }) => release());
          await Promise.allSettled([navRequest, rollbackRequest].filter(Boolean));
          pg.Client.prototype.query = originalQuery;
        }
      });
    }
    for (const ordering of ['navigation-first', 'duplicate-ro-first']) {
      await t.test(`duplicate repair-order skip against navigation completes without deadlock: ${ordering}`, async () => {
        const team = `dup-ro-${ordering}`;
        const owner = await prisma.user.create({ data: {
          id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
        } });
        for (const suffix of ['a', 'b']) {
          const vin = `DUP${ordering === 'navigation-first' ? 'N' : 'D'}0000000000${suffix.toUpperCase()}`;
          const content = [
            'RO Number,VIN,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
            `RO-${team}-${suffix},${vin},${team}-${suffix},9000000001,Hyundai,Test,100,50,2026-01-15`,
          ].join('\n');
          const imported = await request(owner, 'POST', '/imports/repair-orders', {
            fileName: `${team}-${suffix}.csv`, content,
          });
          assert.equal(imported.status, 201, JSON.stringify(imported.body));
        }
        const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
        assert.equal(list.status, 200);
        const [first, target] = list.body.records;
        assert.ok(first && target);
        const targetVehicle = await prisma.vehicle.findUniqueOrThrow({ where: { id: target.vehicleId } });
        const targetSuffix = targetVehicle.vin.endsWith('A') ? 'a' : 'b';
        const created = await request(owner, 'POST', '/customer-navigation', {
          origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
        });
        assert.equal(created.status, 200);
        const dupCsv = [
          'RO Number,VIN,Registration Number,Customer Name,Mobile,Make,Model,Total Labor Cost,Total Parts Cost,Visit Date',
          `RO-${team}-${targetSuffix},${targetVehicle.vin},KA01AB9999,${team}-${targetSuffix},9000000001,Hyundai,Test,100,50,2026-01-15`,
        ].join('\n');
        let arrive;
        let release;
        const reached = new Promise((resolve) => { arrive = resolve; });
        const resumed = new Promise((resolve) => { release = resolve; });
        const pattern = ordering === 'navigation-first'
          ? /FROM "physical_vehicles".*FOR SHARE/is
          : /FROM "physical_vehicles".*FOR UPDATE/is;
        const events = [];
        const originalQuery = pg.Client.prototype.query;
        let used = false;
        pg.Client.prototype.query = function (...args) {
          const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
          const result = originalQuery.apply(this, args);
          if (!result || typeof result.then !== 'function') return result;
          const pid = this.processID;
          return result.then(async (value) => {
            if (!used && pattern.test(sql)) {
              used = true;
              arrive({ pid });
              await resumed;
            }
            return value;
          }, (error) => {
            if (error.code) events.push({ pid, code: error.code });
            throw error;
          });
        };
        let navRequest;
        let importRequest;
        try {
          if (ordering === 'navigation-first') {
            navRequest = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            const { pid: navPid } = await reached;
            importRequest = request(owner, 'POST', '/imports/repair-orders', { fileName: 'dup.csv', content: dupCsv });
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            const blocked = (await admin.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%pg_advisory_xact_lock%'`)).rows[0];
            assert.ok(blocked && blocked.blockers.includes(navPid));
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [navPid])).rows[0].blockers, []);
            release();
          } else {
            importRequest = request(owner, 'POST', '/imports/repair-orders', { fileName: 'dup.csv', content: dupCsv });
            let timer;
            const { pid: importPid } = await Promise.race([
              reached,
              importRequest.then((res) => { throw new Error(`Import finished before physical lock: ${res.status} ${JSON.stringify(res.body)}`); }),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for duplicate RO physical lock')), 10000); }),
            ]).finally(() => clearTimeout(timer));
            navRequest = request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
            await waitForLock(`query LIKE '%pg_advisory_xact_lock%'`);
            const blocked = (await admin.query(`SELECT pid, query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%pg_advisory_xact_lock%'`)).rows[0];
            assert.ok(blocked && blocked.blockers.includes(importPid));
            assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [importPid])).rows[0].blockers, []);
            release();
          }
          const [navResult, importResult] = await Promise.all([navRequest, importRequest]);
          assert.deepEqual(events.filter(({ code }) => code === '40P01'), []);
          assert.equal(navResult.status, 200, JSON.stringify(navResult.body));
          assert.equal(importResult.status, 201, JSON.stringify(importResult.body));
          assert.equal((await prisma.vehicle.findUniqueOrThrow({ where: { id: targetVehicle.id } })).registrationNumber, 'KA01AB9999');
          assert.equal((await prisma.masterCallList.findUniqueOrThrow({ where: { id: target.id } })).registrationNumber, 'KA01AB9999');
          console.log(JSON.stringify({ kind: 'duplicate-ro-skip-concurrency', ordering, sqlstates: events }));
        } finally {
          release();
          await Promise.allSettled([navRequest, importRequest].filter(Boolean));
          pg.Client.prototype.query = originalQuery;
        }
      });
    }
    await t.test('reconcileFreeServiceMilestones maintenance-window concurrency does not deadlock', async () => {
      const { reconcileFreeServiceMilestones } = await import('../src/utils/reconcileFreeServiceMilestones.js');
      const team = 'maint-reconcile';
      const owner = await prisma.user.create({ data: {
        id: `${team}-ccm`, name: 'CCM', password: 'unused', role: 'CCM', ccmId: team,
      } });
      const administrator = await prisma.user.create({ data: {
        id: `${team}-admin`, name: 'Admin', password: 'unused', role: 'ADMIN',
      } });
      const batches = [];
      for (const suffix of ['a', 'b']) {
        const content = [
          'RO Number,VIN,Customer Name,Mobile,Make,Model,Sale Date,Total Labor Cost,Total Parts Cost,Visit Date',
          `RO-${team}-${suffix},MAINT0000000000${suffix.toUpperCase()},${team}-${suffix},9000000001,Hyundai,Test,2025-11-01,100,50,2026-01-15`,
        ].join('\n');
        const imported = await request(owner, 'POST', '/imports/repair-orders', {
          fileName: `${team}-${suffix}.csv`, content,
        });
        assert.equal(imported.status, 201);
        batches.push(imported.body.batch.id);
      }
      const list = await request(owner, 'GET', `/call-list?search=${team}&limit=50`);
      const [first, target] = list.body.records;
      assert.ok(first && target);
      const created = await request(owner, 'POST', '/customer-navigation', {
        origin: { list: 'master', rowId: first.id, filters: { search: team } }, customerId: first.customerId,
      });
      assert.equal(created.status, 200);
      const firstVisit = await prisma.workshopVisit.findFirstOrThrow({ where: { vehicleId: first.vehicleId } });
      const targetBatchId = batches[target.vin.endsWith('A') ? 0 : 1];

      let arrive;
      let release;
      let reached = new Promise((resolve) => { arrive = resolve; });
      let resumed = new Promise((resolve) => { release = resolve; });
      const events = [];
      const originalQuery = pg.Client.prototype.query;
      let gatePattern = null;
      pg.Client.prototype.query = function (...args) {
        const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
        const result = originalQuery.apply(this, args);
        if (!result || typeof result.then !== 'function') return result;
        const pid = this.processID;
        return result.then(async (value) => {
          if (gatePattern && gatePattern.test(sql)) {
            gatePattern = null;
            arrive({ pid });
            await resumed;
          }
          return value;
        }, (error) => {
          if (error.code) events.push({ pid, code: error.code });
          throw error;
        });
      };
      try {
        // 1. Maintenance lock held while navigation runs concurrently (ROW SHARE vs SHARE ROW EXCLUSIVE does not block or deadlock).
        gatePattern = /LOCK TABLE "vehicles", "workshop_visits", "free_service_milestones" IN SHARE ROW EXCLUSIVE MODE/i;
        const maintNav = reconcileFreeServiceMilestones(prisma, { apply: true });
        const { pid: maintPid } = await reached;
        const navRes = await request(owner, 'POST', '/customer-navigation/next', { token: created.body.token });
        assert.equal(navRes.status, 200, JSON.stringify(navRes.body));
        assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [maintPid])).rows[0].blockers, []);
        release();
        await maintNav;

        // 2. Maintenance lock held while visit insertion, visit update, and permanent deletion wait cleanly on table lock.
        const preview = await request(administrator, 'GET', `/imports/${targetBatchId}/permanent-deletion/preview`);
        assert.equal(preview.status, 200);
        reached = new Promise((resolve) => { arrive = resolve; });
        resumed = new Promise((resolve) => { release = resolve; });
        gatePattern = /LOCK TABLE "vehicles", "workshop_visits", "free_service_milestones" IN SHARE ROW EXCLUSIVE MODE/i;
        const maintWriters = reconcileFreeServiceMilestones(prisma, { apply: true });
        const { pid: maintWriterPid } = await reached;

        const insertPromise = request(owner, 'POST', '/imports/repair-orders', {
          fileName: 'maint-insert.csv',
          content: `RO Number,VIN,Customer Name,Mobile,Make,Model,Visit Date\nRO-MAINT-INS,${first.vin},maint-a,9000000001,Hyundai,Test,2026-02-01`,
        });
        const updatePromise = prisma.workshopVisit.update({
          where: { id: firstVisit.id }, data: { visitDate: new Date('2026-01-20T00:00:00.000Z') },
        });
        const deletePromise = request(administrator, 'DELETE', `/imports/${targetBatchId}/permanent-deletion`, {
          confirmationToken: preview.body.confirmationToken,
        });
        await waitForLock('cardinality(pg_blocking_pids(pid)) > 0');
        const blocking = await admin.query(`SELECT pid, pg_blocking_pids(pid) AS blockers, query
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        assert.ok(blocking.rows.some((row) => row.blockers.includes(maintWriterPid)));
        assert.deepEqual((await admin.query('SELECT pg_blocking_pids($1) AS blockers', [maintWriterPid])).rows[0].blockers, []);
        release();
        const [insRes, , delRes] = await Promise.all([insertPromise, updatePromise, deletePromise, maintWriters]);
        assert.equal(insRes.status, 201);
        assert.ok([200, 409].includes(delRes.status), JSON.stringify(delRes.body));
        assert.deepEqual(events.filter(({ code }) => code === '40P01'), []);
        console.log(JSON.stringify({ kind: 'maintenance-window-concurrency', sqlstates: events }));
      } finally {
        release();
        pg.Client.prototype.query = originalQuery;
      }
    });
    if (process.env.CUSTOMER_NAVIGATION_STRESS_TEST === 'true') {
      await t.test('synthetic concurrent bounded-graph performance', async () => {
        const customers = [];
        const physicalVehicles = [];
        const vehicles = [];
        const visits = [];
        const masters = [];
        for (let customerIndex = 0; customerIndex < 100; customerIndex += 1) {
          const customerId = `perf-customer-${String(customerIndex).padStart(3, '0')}`;
          customers.push({ id: customerId, customerCode: customerId, fullName: `Perf Graph ${customerIndex}`, ccmId: 'team' });
          for (let vehicleIndex = 0; vehicleIndex < 5; vehicleIndex += 1) {
            const id = `${customerId}-${vehicleIndex}`;
            const vin = `PERF-${id}`;
            physicalVehicles.push({ id: `physical-${id}`, vin });
            vehicles.push({ id: `vehicle-${id}`, vin, physicalVehicleId: `physical-${id}`, customerId, ccmId: 'team' });
            if (vehicleIndex === 0) masters.push({
              id: `row-${id}`, customerName: `Perf Graph ${customerIndex}`,
              mobileNumber: '9000000000', vin, vehicleId: `vehicle-${id}`, ccmId: 'team',
            });
            for (let visitIndex = 0; visitIndex < 20; visitIndex += 1) {
              const visitId = `visit-${id}-${visitIndex}`;
              visits.push({
                id: visitId, repairOrderNo: visitId, normalizedRepairOrderNo: visitId.toUpperCase(),
                customerId, vehicleId: `vehicle-${id}`, physicalVehicleId: `physical-${id}`, ccmId: 'team',
                visitDate: new Date('2025-01-15T00:00:00Z'),
              });
            }
          }
        }
        await prisma.customer.createMany({ data: customers });
        await prisma.physicalVehicle.createMany({ data: physicalVehicles });
        await prisma.vehicle.createMany({ data: vehicles });
        await prisma.masterCallList.createMany({ data: masters });
        await prisma.workshopVisit.createMany({ data: visits });
        const list = await request(ccm, 'GET', '/call-list?search=Perf%20Graph&limit=50');
        assert.equal(list.status, 200);
        const first = list.body.records[0];
        const tokens = [];
        const creationLatency = [];
        const createContext = async () => {
          const start = performance.now();
          const created = await request(ccm, 'POST', '/customer-navigation', {
            origin: { list: 'master', rowId: first.id, filters: { search: 'Perf Graph' } },
            customerId: first.customerId,
          });
          creationLatency.push(performance.now() - start);
          assert.equal(created.status, 200, JSON.stringify(created.body));
          return created.body.token;
        };
        for (let round = 0; round < 10; round += 1) {
          const createdTokens = await Promise.all(Array.from({ length: 4 }, createContext));
          const deleted = await Promise.all(createdTokens.map((token) => request(ccm, 'DELETE', '/customer-navigation', { token })));
          assert.ok(deleted.every(({ status }) => status === 204));
        }
        for (let index = 0; index < 4; index += 1) {
          tokens.push(await createContext());
        }
        const transactionContext = new AsyncLocalStorage();
        const transactionMetrics = [];
        const originalTransaction = prisma.$transaction;
        const originalQuery = pg.Client.prototype.query;
        const latency = [];
        let maxRss = process.memoryUsage().rss;
        try {
          pg.Client.prototype.query = function (...args) {
            const metrics = transactionContext.getStore();
            const query = typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
            const start = performance.now();
            if (metrics) metrics.queries += 1;
            const result = originalQuery.apply(this, args);
            if (metrics && /\bFOR\s+(?:SHARE|UPDATE)\b/i.test(query) && result && typeof result.finally === 'function') {
              return result.finally(() => { metrics.lockStatementsMs += performance.now() - start; });
            }
            return result;
          };
          prisma.$transaction = async (work, options) => {
            if (options?.isolationLevel !== 'ReadCommitted') return originalTransaction.call(prisma, work, options);
            const metrics = { queries: 0, lockStatementsMs: 0 };
            const start = performance.now();
            try {
              return await originalTransaction.call(prisma, (transaction) => transactionContext.run(
                metrics, () => work(transaction),
              ), options);
            } finally {
              metrics.durationMs = performance.now() - start;
              transactionMetrics.push(metrics);
            }
          };
          for (let round = 0; round < 25; round += 1) {
            const results = await Promise.all(tokens.map(async (token) => {
              const start = performance.now();
              const result = await request(ccm, 'POST', `/customer-navigation/${round % 2 ? 'previous' : 'next'}`, { token });
              latency.push(performance.now() - start);
              return result;
            }));
            for (const result of results) {
              assert.equal(result.status, 200, JSON.stringify(result.body));
              assert.equal(result.body.customer.vehicles.length, 5);
              assert.equal(result.body.customer.visits.length, 100);
            }
            maxRss = Math.max(maxRss, process.memoryUsage().rss);
          }
        } finally {
          prisma.$transaction = originalTransaction;
          pg.Client.prototype.query = originalQuery;
        }
        const percentile = (values, percent) => {
          const sorted = [...values].sort((a, b) => a - b);
          return sorted[Math.ceil(sorted.length * percent) - 1];
        };
        assert.equal(transactionMetrics.length, 100);
        const summary = {
          kind: 'customer-navigation-synthetic-graph-performance',
          samples: latency.length, concurrency: 4, listRows: masters.length,
          customers: customers.length, vehicles: vehicles.length, visits: visits.length,
          responseVehicles: 5, responseVisits: 100,
          creationSamples: creationLatency.length,
          creationP50Ms: percentile(creationLatency, 0.5), creationP95Ms: percentile(creationLatency, 0.95),
          creationP99Ms: percentile(creationLatency, 0.99),
          latencyP50Ms: percentile(latency, 0.5),
          latencyP95Ms: percentile(latency, 0.95), latencyP99Ms: percentile(latency, 0.99),
          transactionP95Ms: percentile(transactionMetrics.map(({ durationMs }) => durationMs), 0.95),
          queryCountP95: percentile(transactionMetrics.map(({ queries }) => queries), 0.95),
          lockStatementsP95Ms: percentile(transactionMetrics.map(({ lockStatementsMs }) => lockStatementsMs), 0.95),
          maxRssMiB: maxRss / 1024 / 1024,
        };
        console.log(JSON.stringify(summary));
        assert.ok(summary.latencyP95Ms < 3000);
        assert.ok(summary.latencyP99Ms < 5000);
      });
    }
    if (process.env.CUSTOMER_NAVIGATION_PERF_TEST === 'true') {
      await t.test('small-fixture navigation meets the latency measurement gate', async () => {
        const list = await request(ccm, 'GET', '/call-list/due?window=6m&search=due6');
        const first = list.body.records[0];
        const origin = { list: 'due_6_month', rowId: first.id, filters: { search: 'due6', serviceListFilters: {} } };
        const created = await request(ccm, 'POST', '/customer-navigation', { origin, customerId: first.customerId });
        assert.equal(created.status, 200);
        const durations = [];
        for (let index = 0; index < 1000; index += 1) {
          const start = performance.now();
          const result = await request(ccm, 'POST', `/customer-navigation/${index % 2 ? 'previous' : 'next'}`, { token: created.body.token });
          durations.push(performance.now() - start);
          assert.equal(result.status, 200, JSON.stringify(result.body));
        }
        durations.sort((a, b) => a - b);
        const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
        const p99 = durations[Math.ceil(durations.length * 0.99) - 1];
        console.log(JSON.stringify({ kind: 'customer-navigation-small-fixture-performance', count: durations.length, p95Ms: p95, p99Ms: p99 }));
        assert.ok(p95 < 3000);
        assert.ok(p99 < 5000);
      });
    }
    await t.test('Free Service status shows appointment and follow-up outcomes', { skip: !existsSync(browserPath) }, async () => {
      const { chromium } = await import('playwright-core');
      const team = 'profile-free-team';
      await prisma.user.create({ data: { id: team, name: 'Profile CCM', password: 'unused', role: 'CCM', ccmId: team } });
      const owner = await prisma.user.create({ data: {
        id: 'profile-free-cre', name: 'Profile CRE', password: 'unused', role: 'CRE', ccmId: team, freeServiceEnabled: true,
      } });
      for (const suffix of ['a', 'b', 'c']) {
        const id = `profile-free-${suffix}`;
        await prisma.customer.create({ data: { id, customerCode: id, fullName: id, mobileNumber: '9000000000', ccmId: team } });
        await prisma.physicalVehicle.create({ data: { id: `physical-${id}`, vin: `VIN-${id}` } });
        await prisma.vehicle.create({ data: {
          id: `vehicle-${id}`, vin: `VIN-${id}`, physicalVehicleId: `physical-${id}`,
          customerId: id, ccmId: team, saleDate: calendarDate(-2),
        } });
        await prisma.masterCallList.create({ data: {
          id: `row-${id}`, customerName: id, mobileNumber: '9000000000', vin: `VIN-${id}`,
          ccmId: team, ownerUserId: owner.id, vehicleId: `vehicle-${id}`,
        } });
      }
      const localBrowser = await chromium.launch({ executablePath: browserPath, headless: true });
      try {
        const page = await localBrowser.newPage();
        await page.route('**/api/v1/**', async (route) => route.continue({
          headers: { ...route.request().headers(), authorization: `Bearer ${await bearer(owner)}` },
        }));
        await page.goto(`${base.replace('/api/v1', '')}/customers/profile-free-a`);
        await page.getByRole('heading', { name: 'profile-free-a', exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.getByRole('button', { name: 'Call customer', exact: true }).click();
        await page.getByLabel('Feedback').fill('Appointment requested');
        await page.getByLabel('Arrange appointment').check();
        const scheduled = new Date(Date.now() + 86400000 * 2);
        const localDateTime = `${scheduled.getFullYear()}-${String(scheduled.getMonth() + 1).padStart(2, '0')}-${String(scheduled.getDate()).padStart(2, '0')}T12:00`;
        await page.getByLabel('Appointment date and time').fill(localDateTime);
        const callResponse = page.waitForResponse((response) => response.url().endsWith('/call-logs') && response.request().method() === 'POST');
        const appointmentResponse = page.waitForResponse((response) => response.url().endsWith('/appointments') && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Save call' }).click();
        assert.equal((await callResponse).status(), 201);
        assert.equal((await appointmentResponse).status(), 201);
        const call = await prisma.callLog.findFirstOrThrow({ where: { customerId: 'profile-free-a' } });
        assert.equal(call.callSource, 'SERVICE');
        assert.equal(call.outcome, 'APPOINTMENT_SET');
        assert.ok(call.milestoneId);
        const appointment = await prisma.appointment.findFirstOrThrow({ where: { customerId: 'profile-free-a' } });
        assert.equal(appointment.serviceRequestId, call.id);

        const unanswered = await request(owner, 'POST', '/call-logs', {
          customerId: 'profile-free-b', vehicleId: 'vehicle-profile-free-b', outcome: 'NO_RESPONSE', callOrigin: 'PROFILE',
        });
        assert.equal(unanswered.status, 201, JSON.stringify(unanswered.body));
        const list = await request(owner, 'GET', '/free-service?search=profile-free');
        assert.equal(list.status, 200);
        assert.equal(list.body.records.find((row) => row.customerId === 'profile-free-a').callStatus, 'Appointment');
        assert.equal(list.body.records.find((row) => row.customerId === 'profile-free-b').callStatus, 'Not contacted');

        await page.goto(`${base.replace('/api/v1', '')}/customers/free-service`);
        await page.getByRole('button', { name: 'profile-free-b', exact: true }).waitFor({ timeout: 20000 });
        const secondRow = () => page.getByRole('row').filter({ has: page.getByRole('button', { name: 'profile-free-b', exact: true }) });
        await secondRow().getByText('Not contacted', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'profile-free-b', exact: true }).click();
        await page.getByRole('heading', { name: 'profile-free-b', exact: true, level: 3 }).waitFor({ timeout: 20000 });
        await page.getByRole('button', { name: 'Call customer', exact: true }).click();
        await page.getByLabel('Feedback').fill('Contacted customer');
        await page.getByLabel('Arrange follow-up').check();
        await page.getByLabel('Follow-up date and time').fill(localDateTime);
        const secondCallResponse = page.waitForResponse((response) => response.url().endsWith('/call-logs') && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Save call' }).click();
        assert.equal((await secondCallResponse).status(), 201);
        await page.getByRole('button', { name: 'Save call' }).waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await secondRow().getByText('Follow-up', { exact: true }).waitFor({ timeout: 20000 });

        const thirdRow = () => page.getByRole('row').filter({ has: page.getByRole('button', { name: 'profile-free-c', exact: true }) });
        await thirdRow().getByRole('button', { name: 'Call profile-free-c' }).click();
        await page.getByLabel('Feedback').fill('Arrange a follow-up');
        await page.getByLabel('Arrange follow-up').check();
        await page.getByLabel('Follow-up date and time').fill(localDateTime);
        const freeFollowUp = page.waitForResponse((response) => response.url().endsWith('/call-logs') && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Save call' }).click();
        assert.equal((await freeFollowUp).status(), 201);
        await thirdRow().getByText('Follow-up', { exact: true }).waitFor({ timeout: 20000 });

        await thirdRow().getByRole('button', { name: 'Call profile-free-c' }).click();
        await page.getByLabel('Feedback').fill('Arrange an appointment');
        await page.getByLabel('Arrange appointment').check();
        await page.getByLabel('Appointment date and time').fill(localDateTime);
        const freeAppointment = page.waitForResponse((response) => response.url().endsWith('/appointments') && response.request().method() === 'POST');
        await page.getByRole('button', { name: 'Save call' }).click();
        assert.equal((await freeAppointment).status(), 201);
        await thirdRow().getByText('Appointment', { exact: true }).waitFor({ timeout: 20000 });

        const serviced = await request(owner, 'POST', '/call-logs', {
          customerId: 'profile-free-b', vehicleId: 'vehicle-profile-free-b', outcome: 'ALREADY_SERVICED', callOrigin: 'PROFILE',
        });
        assert.equal(serviced.status, 201, JSON.stringify(serviced.body));
        const afterServiced = await request(owner, 'GET', '/free-service?search=profile-free');
        assert.equal(afterServiced.body.records.find((row) => row.customerId === 'profile-free-b').callStatus, 'Contacted');

        await page.getByRole('button', { name: 'profile-free-a', exact: true }).waitFor({ timeout: 20000 });
        const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: 'profile-free-a', exact: true }) });
        await row.getByText('Appointment', { exact: true }).waitFor();
        await row.getByText('appointment set', { exact: false }).waitFor();
        await page.reload();
        await page.getByRole('row').filter({ has: page.getByRole('button', { name: 'profile-free-a', exact: true }) })
          .getByText('Appointment', { exact: true }).waitFor({ timeout: 20000 });
      } finally {
        await localBrowser.close();
      }
    });
    await t.test('profile Already Serviced records an assigned vehicle without a list row', async () => {
      const team = 'profile-service-team';
      await prisma.user.create({ data: { id: team, name: 'Profile CCM', password: 'unused', role: 'CCM', ccmId: team } });
      const owner = await prisma.user.create({ data: {
        id: 'profile-service-cre', name: 'Profile CRE', password: 'unused', role: 'CRE', ccmId: team,
      } });
      await prisma.customer.create({ data: { id: 'profile-service-customer', customerCode: 'profile-service-customer', fullName: 'Profile customer', ccmId: team } });
      await prisma.physicalVehicle.create({ data: { id: 'profile-service-physical', vin: 'PROFILESERVICEVIN' } });
      await prisma.vehicle.create({ data: {
        id: 'profile-service-vehicle', vin: 'PROFILESERVICEVIN', physicalVehicleId: 'profile-service-physical',
        customerId: 'profile-service-customer', ccmId: team,
      } });
      await prisma.allocation.create({ data: {
        id: 'profile-service-allocation', vehicleId: 'profile-service-vehicle', ccmId: team, creId: owner.id, serviceType: 'SERVICE', status: 'assigned',
      } });
      const body = {
        customerId: 'profile-service-customer', vehicleId: 'profile-service-vehicle',
        outcome: 'ALREADY_SERVICED', callOrigin: 'PROFILE', notes: 'Profile service',
      };
      const denied = await request(cre, 'POST', '/call-logs', body);
      assert.equal(denied.status, 404);
      const saved = await request(owner, 'POST', '/call-logs', body);
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      const vehicle = await prisma.vehicle.findUniqueOrThrow({ where: { id: body.vehicleId } });
      assert.equal(vehicle.serviceContactStatus, 'serviced');
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'CallLog', entityId: saved.body.callLog.id } });
      const details = JSON.parse(audit.details);
      assert.equal(details.callOrigin, 'PROFILE');
      assert.equal(details.originRecordId, null);
      assert.equal(details.milestoneId, null);
    });
  } finally {
    if (browser) await browser.close();
    if (vite) await vite.close();
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (prisma) await prisma.$disconnect();
    await admin.end();
  }
});
