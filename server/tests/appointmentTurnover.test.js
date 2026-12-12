import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { computeAppointmentTurnover, selectAppointmentTurnover } from '../src/utils/appointmentTurnover.js';

const NOW = new Date('2026-10-09T18:31:00Z');
const options = { year: 2026, month: 10, range: 'month', date: '2026-10-09', now: NOW };
const snapshot = {
  status: 'ok',
  computedAt: NOW,
  asOf: NOW,
  details: { appointmentTurnover: {
    completedBefore: '2026-10-10',
    days: [{ date: '2026-10-05', scheduled: 2, matched: 1 }, { date: '2026-10-06', scheduled: 1, matched: 1 }],
  } },
};

test('turnover selects daily or monthly stored counts and excludes unfinished days', () => {
  assert.deepEqual(selectAppointmentTurnover(snapshot, options), {
    status: 'ok', isStale: false, computedAt: NOW, completedBefore: '2026-10-10',
    scheduled: 3, matched: 2, percent: 67,
  });
  assert.equal(selectAppointmentTurnover(snapshot, { ...options, range: 'day', date: '2026-10-05' }).percent, 50);
  assert.deepEqual(
    selectAppointmentTurnover(snapshot, { ...options, range: 'day', date: '2026-10-07' }),
    { status: 'ok', isStale: false, computedAt: NOW, completedBefore: '2026-10-10', scheduled: 0, matched: 0, percent: null },
  );
  assert.equal(selectAppointmentTurnover(snapshot, { ...options, range: 'day', date: '2026-10-10' }).status, 'not-complete');
});

test('turnover reports missing, failed, and previous-day snapshots honestly', () => {
  assert.equal(selectAppointmentTurnover(null, options).status, 'pending');
  assert.equal(selectAppointmentTurnover({ status: 'failed', computedAt: null }, options).status, 'failed');
  const previous = { ...snapshot, details: { appointmentTurnover: { ...snapshot.details.appointmentTurnover, completedBefore: '2026-10-09' } } };
  assert.equal(selectAppointmentTurnover(previous, options).isStale, true);
  assert.equal(selectAppointmentTurnover(previous, { ...options, range: 'day', date: '2026-10-09' }).status, 'pending');
  assert.equal(selectAppointmentTurnover({ ...snapshot, status: 'failed' }, options).status, 'failed');
});

test('the first workshop day never queries incomplete appointments', async () => {
  const result = await computeAppointmentTurnover({
    db: { $queryRaw: () => { throw new Error('unexpected query'); } },
    creId: 'cre', ccmId: 'ccm', year: 2026, month: 10, now: new Date('2026-10-01T04:30:00Z'),
  });
  assert.deepEqual(result, { completedBefore: '2026-10-01', days: [] });
});

const url = process.env.TURNOVER_TEST_DATABASE_URL;
test('PostgreSQL matches same-day visits once, isolates teams, and reflects visit insertion and removal', { skip: !url }, async (t) => {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.port, '55447');
  assert.equal(parsed.username, 'turnover');
  assert.equal(parsed.pathname, '/postgres');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  t.after(() => client.end());
  await client.query(`
    SET TIME ZONE 'Pacific/Honolulu';
    CREATE TEMP TABLE vehicles (id text, "ccmId" text, "physicalVehicleId" text);
    CREATE TEMP TABLE appointments (id text, "ccmId" text, "createdById" text, "vehicleId" text,
      "scheduledAt" timestamp, "createdAt" timestamp, status text);
    CREATE TEMP TABLE workshop_visits (id text, "ccmId" text, "vehicleId" text, "physicalVehicleId" text, "visitDate" timestamp);
    CREATE INDEX ON workshop_visits ("physicalVehicleId");
    INSERT INTO vehicles SELECT 'v' || i, 'team', 'p' || i FROM generate_series(1, 8) i;
    INSERT INTO appointments VALUES
      ('a1','team','a','v1','2026-10-05 03:30','2026-10-01','CONFIRMED'),
      ('b1','team','b','v1','2026-10-05 04:30','2026-10-01','CANCELLED'),
      ('a2','team','a','v2','2026-10-05 03:30','2026-10-01','PENDING'),
      ('a3','team','a','v3','2026-10-06 03:30','2026-10-01','NO_SHOW'),
      ('a4','team','a','v4','2026-10-07 03:30','2026-10-01','CANCELLED'),
      ('a5','team','a','v5','2026-10-07 03:30','2026-10-01','RESCHEDULED'),
      ('a6','team','a',null,'2026-10-07 03:30','2026-10-01','PENDING'),
      ('a7','team','a','v1','2026-10-10 03:30','2026-10-01','PENDING'),
      ('a8','team','a','v1','2026-10-11 03:30','2026-10-01','PENDING'),
      ('a9','team','a','v6','2026-10-08 04:30','2026-10-01','PENDING'),
      ('b2','team','b','v6','2026-10-08 03:30','2026-10-01','PENDING'),
      ('a10','team','a','v7','2026-10-08 03:30','2026-10-01','PENDING'),
      ('a11','team','a','v7','2026-10-08 03:30','2026-10-02','CONFIRMED'),
      ('c1','team','a','v8','2026-10-08 03:30','2026-10-01','PENDING'),
      ('d1','team','b','v8','2026-10-08 03:30','2026-10-01','PENDING'),
      ('other','other-team','a','v1','2026-10-05 02:30','2026-10-01','PENDING');
    INSERT INTO workshop_visits VALUES
      ('visit1','team','v1','p1','2026-10-04 18:30'),
      ('visit2','team','v1','p1','2026-10-05 12:00'),
      ('visit3','team','v3','p3','2026-10-06 12:00'),
      ('visit4','team','v4','p4',null),
      ('visit5','team','v5','p5','2026-10-07 12:00'),
      ('visit6','team','v6','p6','2026-10-08 12:00'),
      ('visit7','team','v7','p7','2026-10-08 12:00'),
      ('visit8','team','v8','p8','2026-10-08 12:00'),
      ('wrong-team','other-team','v2','p2','2026-10-05 12:00'),
      ('wrong-day','team','v2','p2','2026-10-06 12:00');
  `);
  const db = {
    $queryRaw: async (strings, ...values) => {
      const sql = strings.reduce((text, part, index) => text + part + (index < values.length ? `$${index + 1}` : ''), '');
      return (await client.query(sql, values)).rows;
    },
  };
  const calculate = (creId) => computeAppointmentTurnover({ db, creId, ccmId: 'team', year: 2026, month: 10, now: NOW });
  const expected = {
    completedBefore: '2026-10-10',
    days: [
      { date: '2026-10-05', scheduled: 2, matched: 1 },
      { date: '2026-10-06', scheduled: 1, matched: 1 },
      { date: '2026-10-07', scheduled: 1, matched: 0 },
      { date: '2026-10-08', scheduled: 4, matched: 2 },
    ],
  };
  assert.deepEqual(await calculate('a'), expected);
  assert.deepEqual((await calculate('b')).days, [
    { date: '2026-10-05', scheduled: 1, matched: 0 },
    { date: '2026-10-08', scheduled: 2, matched: 1 },
  ]);
  await client.query("INSERT INTO workshop_visits VALUES ('late','team','v2','p2','2026-10-05 12:00')");
  assert.equal((await calculate('a')).days[0].matched, 2);
  await client.query("DELETE FROM workshop_visits WHERE id = 'late'");
  assert.deepEqual(await calculate('a'), expected);
});

test('turnover query uses the Prisma PostgreSQL adapter correctly', { skip: !url }, async () => {
  const parsed = new URL(url);
  assert.equal(`${parsed.username}@${parsed.hostname}:${parsed.port}${parsed.pathname}`, 'turnover@127.0.0.1:55447/postgres');
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../src/config/prisma.js');
  try {
    await prisma.$transaction(async (db) => {
      await db.$executeRawUnsafe(`CREATE TYPE pg_temp.turnover_status AS ENUM ('PENDING','CONFIRMED','NO_SHOW','CANCELLED','RESCHEDULED')`);
      await db.$executeRawUnsafe('CREATE TEMP TABLE vehicles (id text, "ccmId" text, "physicalVehicleId" text) ON COMMIT DROP');
      await db.$executeRawUnsafe('CREATE TEMP TABLE appointments (id text, "ccmId" text, "createdById" text, "vehicleId" text, "scheduledAt" timestamp, "createdAt" timestamp, status pg_temp.turnover_status) ON COMMIT DROP');
      await db.$executeRawUnsafe('CREATE TEMP TABLE workshop_visits (id text, "ccmId" text, "vehicleId" text, "physicalVehicleId" text, "visitDate" timestamp) ON COMMIT DROP');
      await db.$executeRawUnsafe(`INSERT INTO vehicles (id, "ccmId", "physicalVehicleId") VALUES ('v', 'team', 'p')`);
      await db.$executeRawUnsafe(`INSERT INTO appointments VALUES ('a','team','cre','v','2026-10-05 03:30','2026-10-01','CONFIRMED')`);
      await db.$executeRawUnsafe(`INSERT INTO workshop_visits VALUES ('w','team','v','p','2026-10-04 18:30')`);
      assert.deepEqual(
        await computeAppointmentTurnover({ db, creId: 'cre', ccmId: 'team', year: 2026, month: 10, now: NOW }),
        { completedBefore: '2026-10-10', days: [{ date: '2026-10-05', scheduled: 1, matched: 1 }] },
      );
    });
  } finally {
    await prisma.$disconnect();
  }
});
