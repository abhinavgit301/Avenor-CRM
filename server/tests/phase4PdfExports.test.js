import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { prisma } from '../src/config/prisma.js';
import { exportReportsPdf, exportWorkshopPerformancePdf } from '../src/controllers/pdfExportController.js';

function mockPdfRes() {
  const headers = {};
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  res.statusCode = 200;
  res.headers = headers;
  res.setHeader = (key, val) => { headers[key.toLowerCase()] = val; return res; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.jsonData = data; return res; };
  res.on('finish', () => { res.body = Buffer.concat(chunks); });
  return res;
}

function replace(t, obj, key, fn) {
  const original = obj[key];
  obj[key] = fn;
  t.after(() => { obj[key] = original; });
}

test('Phase 4: exportWorkshopPerformancePdf uses CCM Workshop partitions and enforces Franchise/Workshop isolation', async (t) => {
  const ccmMulti = { id: 'ccm-1', role: 'CCM', ccmId: 'ccm-m1', workshopId: 'ws-multi', allowedCcmIds: ['ws-ws-multi', 'ccm-m1', 'ccm-m2'] };
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ws-ws-a'] };

  replace(t, prisma.franchise, 'findUnique', async ({ where }) => (
    where.id === 'f-1' ? { id: 'f-1', name: 'Franchise 1', status: 'active' } : null
  ));
  replace(t, prisma.workshop, 'findUnique', async ({ where }) => (
    where.id === 'ws-b' ? { id: 'ws-b', name: 'WS B', franchiseId: 'f-1', gmUserId: 'gm-b', operationalCcmId: 'ws-ws-b', status: 'active' } : null
  ));

  const gmDenied = mockPdfRes();
  await exportWorkshopPerformancePdf({ user: gmA, query: { franchiseId: 'f-1' } }, gmDenied);
  assert.equal(gmDenied.statusCode, 403);

  const gmWsDenied = mockPdfRes();
  await exportWorkshopPerformancePdf({ user: gmA, query: { workshopId: 'ws-b' } }, gmWsDenied);
  assert.equal(gmWsDenied.statusCode, 403);

  const capturedFilters = [];
  replace(t, prisma, '$queryRaw', async (_strings, _start, _end, filter) => {
    capturedFilters.push(filter);
    return [];
  });
  replace(t, prisma.workshopVisit, 'count', async () => 0);

  const ccmRes = mockPdfRes();
  const done = new Promise((resolve, reject) => {
    ccmRes.on('finish', resolve);
    ccmRes.on('error', reject);
  });
  await exportWorkshopPerformancePdf({ user: ccmMulti, query: {} }, ccmRes);
  await done;
  assert.equal(ccmRes.statusCode, 200);
  assert.ok(capturedFilters.some((f) => Array.isArray(f) && f.includes('ws-ws-multi') && f.includes('ccm-m2')));
});

test('Phase 4: exportReportsPdf allows CCM own Workshop, denies cross-Workshop/Franchise, and generates valid PDF', async (t) => {
  const ccm = { id: 'ccm-1', role: 'CCM', ccmId: 'ccm-a1', workshopId: 'ws-a', allowedCcmIds: ['ws-ws-a', 'ccm-a1'] };
  const gmA = { id: 'gm-a', role: 'GM', allowedCcmIds: ['ws-ws-a'] };

  replace(t, prisma.franchise, 'findUnique', async ({ where }) => (
    where.id === 'f-1' ? { id: 'f-1', name: 'Franchise 1', status: 'active' } : null
  ));
  replace(t, prisma.workshop, 'findUnique', async ({ where }) => (
    where.id === 'ws-b' ? { id: 'ws-b', name: 'WS B', franchiseId: 'f-1', gmUserId: 'gm-b', operationalCcmId: 'ws-ws-b', status: 'active' } : null
  ));
  replace(t, prisma.workshop, 'findMany', async () => []);
  replace(t, prisma.user, 'findMany', async () => []);
  replace(t, prisma.deletedUserIdentity, 'findMany', async () => []);
  replace(t, prisma.callLog, 'findMany', async () => []);
  replace(t, prisma.appointment, 'findMany', async () => []);
  replace(t, prisma.masterCallList, 'findMany', async () => []);
  replace(t, prisma.masterCallList, 'groupBy', async () => []);

  const gmDenied = mockPdfRes();
  await exportReportsPdf({ user: gmA, query: { year: '2026', month: '6', franchiseId: 'f-1' } }, gmDenied);
  assert.equal(gmDenied.statusCode, 403);

  const ccmCross = mockPdfRes();
  await exportReportsPdf({ user: ccm, query: { year: '2026', month: '6', workshopId: 'ws-b' } }, ccmCross);
  assert.equal(ccmCross.statusCode, 403);

  const ccmOk = mockPdfRes();
  const done = new Promise((resolve, reject) => {
    ccmOk.on('finish', resolve);
    ccmOk.on('error', reject);
  });
  await exportReportsPdf({ user: ccm, query: { year: '2026', month: '6' } }, ccmOk);
  await done;
  assert.equal(ccmOk.statusCode, 200);
  assert.equal(ccmOk.headers['content-type'], 'application/pdf');
  assert.ok(ccmOk.body.subarray(0, 4).toString('utf8') === '%PDF');
});
