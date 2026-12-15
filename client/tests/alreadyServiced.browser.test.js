import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('Already Serviced uses list context and CREs can repeatedly edit profiles', { skip: !browserPath, timeout: 60000 }, async () => {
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
  const profileUpdates = [];
  const savedOrigins = new Set();
  let failRefresh = false;
  let failSave = false;
  let omitCohort = false;
  let freeLaterCall = false;
  let masterReads = 0;
  let profileSaved = false;
  let failBooking = false;
  const customer = { id: 'customer', fullName: 'Test Customer', mobileNumber: '9876543210', vehicles: [
    { id: 'vehicle', vin: 'VIN' }, { id: 'other', vin: 'OTHER' },
  ] };
  const record = { id: 'master', customerId: 'customer', vehicleId: 'vehicle', name: 'Test Customer', vin: 'VIN', assigneeId: 'cre', ccmId: 'team' };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/v1/')) return url.origin === origin ? route.continue() : route.abort();
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'content-type': 'application/json' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'access-control-allow-methods': 'GET,POST,PATCH', 'access-control-allow-headers': 'content-type' } });
    const path = url.pathname.replace('/api/v1', '');
    let body;
    let status = 200;
    if (path === '/auth/me') body = { user: { id: 'cre', role: 'CRE', ccmId: 'team', freeServiceEnabled: true, warrantyEnabled: true } };
    else if (path === '/dashboard/summary') body = {};
    else if (path === '/customers/customer') body = { customer };
    else if (path === '/customers/customer/profile' && route.request().method() === 'PATCH') {
      profileUpdates.push(route.request().postDataJSON());
      Object.assign(customer, profileUpdates.at(-1));
      body = { customer };
    }
    else if (path === '/appointments' && route.request().method() === 'POST' && failBooking) {
      status = 400;
      body = { message: 'Booking rejected.' };
    }
    else if (path === '/call-logs' && route.request().method() === 'POST') {
      payloads.push(route.request().postDataJSON());
      if (failSave) {
        status = 400;
        body = { message: 'Outcome is invalid.' };
        failSave = false;
      } else {
        if (payloads.at(-1).outcome === 'ALREADY_SERVICED') savedOrigins.add(payloads.at(-1).callOrigin);
        if (payloads.at(-1).callOrigin === 'PROFILE') profileSaved = true;
        body = { callLog: { id: 'call', customerId: 'customer' } };
      }
    } else if (path === '/call-list' || path === '/call-list/due' || path === '/free-service') {
      if (path === '/call-list') masterReads += 1;
      if (failRefresh && path === '/call-list/due') {
        status = 503;
        body = { message: 'List unavailable' };
        failRefresh = false;
      } else {
        const window = url.searchParams.get('window');
        const row = path === '/free-service'
          ? { ...record, id: 'milestone', recordId: 'master', milestoneId: 'milestone', milestoneName: 'First free service', callStatus: 'Contacted', lastCall: { createdAt: '2026-12-01T00:00:00Z', outcome: freeLaterCall ? 'NO_RESPONSE' : 'ALREADY_SERVICED' } }
          : { ...record, status: profileSaved && path === '/call-list' ? 'contacted' : savedOrigins.has(window === '6m' ? 'SIX_MONTH' : window === '1y' ? 'ONE_YEAR' : 'MASTER') ? 'serviced' : 'pending', ...(window && !omitCohort ? { serviceCohortKey: `${window}:2026-12` } : {}) };
        body = { records: [row], total: 1, offset: 0, hasMore: false };
      }
    } else if (path === '/follow-ups') {
      body = { followUps: [{ id: 'follow', customer, vehicleId: 'vehicle', source: url.searchParams.get('source'), milestoneId: 'milestone', followUpAt: '2026-12-01T00:00:00Z', callStatus: 'Contacted', lastCall: { createdAt: '2026-12-01T00:00:00Z', outcome: freeLaterCall ? 'NO_RESPONSE' : 'ALREADY_SERVICED' } }], total: 1, hasMore: false };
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
        assert.match(await row.textContent(), /already serviced.*Contacted/i);
      }
      await page.getByRole('button', { name: 'Call Test Customer' }).click();
      const dialog = page.getByRole('dialog', { name: 'Log a call' });
      await dialog.getByLabel('Call outcome').waitFor();
      assert.deepEqual(await dialog.getByLabel('Call outcome').locator('option').evaluateAll((options) => options.map((option) => option.value)),
        ['CONTACTED', 'ALREADY_SERVICED', 'NOT_INTERESTED', 'WRONG_NUMBER', 'NO_RESPONSE', 'OTHER']);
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
        await page.getByRole('row').filter({ hasText: 'Test Customer' }).getByText('Already serviced', { exact: true }).waitFor();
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
    await dialog.getByText(/Already Serviced requires a vehicle and, for list calls, the original list record/).waitFor();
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
    assert.match(await freeRow.textContent(), /no response.*Contacted/i);
    await page.goto(`${origin}/follow-ups/free-service`);
    await page.getByRole('button', { name: 'Call Test Customer' }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    assert.equal(await dialog.getByLabel('Call outcome').locator('option[value="ALREADY_SERVICED"]').count(), 0);

    await page.goto(`${origin}/master-call-list`);
    await page.getByRole('button', { name: 'Test Customer', exact: true }).click();
    await page.getByRole('heading', { name: 'Test Customer', exact: true, level: 3 }).waitFor();
    await page.getByRole('button', { name: 'Call customer', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    await dialog.getByLabel('Call outcome').waitFor();
    assert.deepEqual(await dialog.getByLabel('Call outcome').locator('option').evaluateAll((options) => options.map((option) => option.value)),
      ['CONTACTED', 'ALREADY_SERVICED', 'NOT_INTERESTED', 'WRONG_NUMBER', 'NO_RESPONSE', 'OTHER']);
    await dialog.getByLabel('Arrange follow-up').check();
    await dialog.getByLabel('Call outcome').selectOption('ALREADY_SERVICED');
    assert.equal(await dialog.getByLabel('No further action').isChecked(), true);
    assert.equal(await dialog.getByLabel('Arrange appointment').isDisabled(), true);
    assert.equal(await dialog.getByLabel('Vehicle').isDisabled(), false);
    await dialog.getByLabel('Vehicle').selectOption('');
    await dialog.getByLabel('Feedback').fill('Profile service');
    const beforeMissingVehicle = payloads.length;
    await dialog.getByRole('button', { name: 'Save call' }).click();
    assert.equal(await dialog.getByLabel('Vehicle').evaluate((select) => select.validity.valueMissing), true);
    assert.equal(payloads.length, beforeMissingVehicle);
    await dialog.getByLabel('Vehicle').selectOption('other');
    await dialog.getByText(/regular service call for the selected vehicle/).waitFor();
    const savedProfileCall = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/v1/call-logs' && response.request().method() === 'POST');
    await dialog.getByRole('button', { name: 'Save call' }).click();
    await savedProfileCall;
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(payloads.at(-1), {
      customerId: 'customer', vehicleId: 'other', outcome: 'ALREADY_SERVICED',
      callSource: 'SERVICE', notes: 'Profile service', callOrigin: 'PROFILE',
    });
    const readsBeforeReturn = masterReads;
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.waitForURL(`${origin}/master-call-list`);
    await page.getByRole('row').filter({ hasText: 'Test Customer' }).getByText('Contacted', { exact: true }).waitFor();
    assert.ok(masterReads > readsBeforeReturn, 'returning to Master reloads after the profile call');
    await page.getByRole('button', { name: 'Test Customer', exact: true }).click();
    await page.getByRole('heading', { name: 'Test Customer', exact: true, level: 3 }).waitFor();
    failBooking = true;
    await page.getByRole('button', { name: 'Call customer', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Log a call' });
    await dialog.getByLabel('Vehicle').selectOption('vehicle');
    await dialog.getByLabel('Feedback').fill('Appointment requested');
    await dialog.getByLabel('Arrange appointment').check();
    await dialog.getByLabel('Appointment date and time').fill('2099-01-01T10:00');
    await dialog.getByRole('button', { name: 'Save call' }).click();
    await page.getByText('Call saved, but the appointment could not be booked: Booking rejected.').waitFor();
    assert.equal(payloads.at(-1).callOrigin, 'PROFILE');
    assert.equal(payloads.at(-1).outcome, 'APPOINTMENT_SET');
    const readsBeforeFailureReturn = masterReads;
    const refreshedMaster = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/v1/call-list' && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.waitForURL(`${origin}/master-call-list`);
    await refreshedMaster;
    await page.getByRole('row').filter({ hasText: 'Test Customer' }).getByText('Contacted', { exact: true }).waitFor();
    assert.ok(masterReads > readsBeforeFailureReturn, 'returning after booking failure reloads Master');
    await page.getByRole('button', { name: 'Test Customer', exact: true }).click();
    await page.getByRole('heading', { name: 'Test Customer', exact: true, level: 3 }).waitFor();
    const edit = page.getByRole('button', { name: 'Edit customer profile' });
    await edit.click();
    let editor = page.getByRole('dialog', { name: 'Edit customer profile' });
    assert.equal(await editor.getByLabel('Phone number').inputValue(), '9876543210');
    await editor.getByLabel('Name', { exact: true }).fill('Updated Customer');
    await editor.getByRole('button', { name: 'Save profile' }).click();
    await page.getByRole('heading', { name: 'Updated Customer', exact: true, level: 3 }).waitFor();
    assert.equal(profileUpdates.at(-1).mobileNumber, '9876543210');
    await edit.click();
    editor = page.getByRole('dialog', { name: 'Edit customer profile' });
    await editor.getByLabel('Phone number').fill('9123456789');
    await editor.getByRole('button', { name: 'Save profile' }).click();
    await page.getByRole('link', { name: '9123456789' }).waitFor();
    assert.equal(profileUpdates.length, 2);
  } finally {
    await browser.close();
    await vite.close();
  }
});
