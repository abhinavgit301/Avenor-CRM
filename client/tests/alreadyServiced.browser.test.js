import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('Already Serviced is scoped to list calls and sends original context', { skip: !browserPath, timeout: 60000 }, async () => {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [react()],
    define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://call-test.invalid/api/v1') },
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const payloads = [];
  const savedOrigins = new Set();
  let failRefresh = false;
  let failSave = false;
  let omitCohort = false;
  let freeLaterCall = false;
  const customer = { id: 'customer', fullName: 'Test Customer', mobileNumber: '123', vehicles: [
    { id: 'vehicle', vin: 'VIN' }, { id: 'other', vin: 'OTHER' },
  ] };
  const record = { id: 'master', customerId: 'customer', vehicleId: 'vehicle', name: 'Test Customer', vin: 'VIN', assigneeId: 'cre', ccmId: 'team' };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/v1/')) return url.origin === origin ? route.continue() : route.abort();
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'content-type': 'application/json' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type' } });
    const path = url.pathname.replace('/api/v1', '');
    let body;
    let status = 200;
    if (path === '/auth/me') body = { user: { id: 'cre', role: 'CRE', ccmId: 'team', freeServiceEnabled: true, warrantyEnabled: true } };
    else if (path === '/dashboard/summary') body = {};
    else if (path === '/customers/customer') body = { customer };
    else if (path === '/call-logs' && route.request().method() === 'POST') {
      payloads.push(route.request().postDataJSON());
      if (failSave) {
        status = 400;
        body = { message: 'Outcome is invalid.' };
        failSave = false;
      } else {
        if (payloads.at(-1).outcome === 'ALREADY_SERVICED') savedOrigins.add(payloads.at(-1).callOrigin);
        body = { callLog: { id: 'call', customerId: 'customer' } };
      }
    } else if (path === '/call-list' || path === '/call-list/due' || path === '/free-service') {
      if (failRefresh && path === '/call-list/due') {
        status = 503;
        body = { message: 'List unavailable' };
        failRefresh = false;
      } else {
        const window = url.searchParams.get('window');
        const row = path === '/free-service'
          ? { ...record, id: 'milestone', recordId: 'master', milestoneId: 'milestone', milestoneName: 'First free service', callStatus: freeLaterCall ? 'Contacted' : 'Called', lastCall: { createdAt: '2026-12-01T00:00:00Z', outcome: freeLaterCall ? 'NO_RESPONSE' : 'ALREADY_SERVICED' } }
          : { ...record, status: savedOrigins.has(window === '6m' ? 'SIX_MONTH' : window === '1y' ? 'ONE_YEAR' : 'MASTER') ? 'serviced' : 'pending', ...(window && !omitCohort ? { serviceCohortKey: `${window}:2026-12` } : {}) };
        body = { records: [row], total: 1, offset: 0, hasMore: false };
      }
    } else if (path === '/follow-ups') {
      body = { followUps: [{ id: 'follow', customer, vehicleId: 'vehicle', source: url.searchParams.get('source'), milestoneId: 'milestone', followUpAt: '2026-12-01T00:00:00Z' }], total: 1, hasMore: false };
    } else body = { records: [], cres: [], ccms: [] };
    try { await route.fulfill({ status, headers, body: JSON.stringify(body) }); } catch { /* canceled request */ }
  });
  try {
    for (const [path, callOrigin, cohort] of [
      ['/master-call-list', 'MASTER', null],
      ['/customers/due-6-month', 'SIX_MONTH', '6m:2026-12'],
      ['/customers/due-1-year', 'ONE_YEAR', '1y:2026-12'],
      ['/customers/free-service', 'FREE_SERVICE', null],
    ]) {
      await page.goto(`${origin}${path}`);
      if (callOrigin === 'FREE_SERVICE') {
        const row = page.getByRole('row').filter({ hasText: 'Test Customer' });
        await row.waitFor();
        assert.match(await row.textContent(), /Contacted.*already serviced/i);
      }
      await page.getByRole('button', { name: 'Call Test Customer' }).click();
      const dialog = page.getByRole('dialog', { name: 'Log a call' });
      await dialog.getByLabel('Vehicle').selectOption('other');
      await dialog.getByLabel('Arrange follow-up').check();
      await dialog.getByLabel('Call outcome').selectOption('ALREADY_SERVICED');
      assert.equal(await dialog.getByLabel('Vehicle').inputValue(), 'vehicle');
      assert.equal(await dialog.getByLabel('Vehicle').isDisabled(), true);
      assert.equal(await dialog.getByLabel('Arrange follow-up').isDisabled(), true);
      assert.equal(await dialog.getByLabel('Arrange appointment').isDisabled(), true);
      assert.equal(await dialog.getByLabel('No further action').isChecked(), true);
      await dialog.getByLabel('Feedback').fill('Already serviced');
      if (callOrigin === 'SIX_MONTH') failRefresh = true;
      await dialog.getByRole('button', { name: 'Save call' }).click();
      await page.getByText('Call saved.', { exact: true }).waitFor();
      const payload = payloads.at(-1);
      assert.deepEqual(payload, {
        customerId: 'customer', vehicleId: 'vehicle', outcome: 'ALREADY_SERVICED',
        callSource: callOrigin === 'FREE_SERVICE' ? 'FREE_SERVICE' : 'SERVICE',
        ...(callOrigin === 'FREE_SERVICE' ? { milestoneId: 'milestone' } : {}),
        notes: 'Already serviced', callOrigin, originRecordId: 'master',
        ...(cohort ? { expectedCohortKey: cohort } : {}),
      });
      if (callOrigin === 'SIX_MONTH') await page.getByText(/Call saved, but the list could not refresh/).waitFor();
      else if (callOrigin !== 'FREE_SERVICE') {
        await page.getByRole('row').filter({ hasText: 'Test Customer' }).getByText('Serviced', { exact: true }).waitFor();
      }
    }

    await page.goto(`${origin}/master-call-list`);
    await page.getByRole('button', { name: 'Call Test Customer' }).click();
    let dialog = page.getByRole('dialog', { name: 'Log a call' });
    await dialog.getByLabel('Feedback').fill('Normal');
    await dialog.getByRole('button', { name: 'Save call' }).click();
    await page.getByText('Call saved.', { exact: true }).waitFor();
    assert.deepEqual(payloads.at(-1), { customerId: 'customer', vehicleId: 'vehicle', outcome: 'CONTACTED', callSource: 'SERVICE', notes: 'Normal' });

    omitCohort = true;
    await page.goto(`${origin}/customers/due-6-month`);
    await page.getByRole('button', { name: 'Call Test Customer' }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    await dialog.getByLabel('Call outcome').selectOption('ALREADY_SERVICED');
    await dialog.getByLabel('Feedback').fill('No cohort');
    const count = payloads.length;
    await dialog.getByRole('button', { name: 'Save call' }).click();
    await dialog.getByText(/Reload the list and try again/).waitFor();
    assert.equal(payloads.length, count);

    await page.goto(`${origin}/master-call-list`);
    await page.getByRole('button', { name: 'Call Test Customer' }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    await dialog.getByLabel('Call outcome').selectOption('ALREADY_SERVICED');
    await dialog.getByLabel('Feedback').fill('Rejected');
    failSave = true;
    await dialog.getByRole('button', { name: 'Save call' }).click();
    await dialog.getByText('Could not save the call. Outcome is invalid.').waitFor();

    await page.goto(`${origin}/follow-ups/service`);
    await page.getByRole('button', { name: 'Call Test Customer' }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    assert.equal(await dialog.getByLabel('Call outcome').locator('option[value="ALREADY_SERVICED"]').count(), 0);

    freeLaterCall = true;
    await page.goto(`${origin}/customers/free-service`);
    const freeRow = page.getByRole('row').filter({ hasText: 'Test Customer' });
    await freeRow.waitFor();
    assert.match(await freeRow.textContent(), /Contacted.*no response/i);
    await page.goto(`${origin}/follow-ups/free-service`);
    await page.getByRole('button', { name: 'Call Test Customer' }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    assert.equal(await dialog.getByLabel('Call outcome').locator('option[value="ALREADY_SERVICED"]').count(), 0);

    await page.goto(`${origin}/customers/customer`);
    await page.getByRole('button', { name: 'Call customer', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    assert.equal(await dialog.getByLabel('Call outcome').locator('option[value="ALREADY_SERVICED"]').count(), 0);
  } finally {
    await browser.close();
    await vite.close();
  }
});
