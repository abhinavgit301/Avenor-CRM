import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('deactivation navigation, unread state, tabs and role controls', { skip: !browserPath, timeout: 60000 }, async () => {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [react()],
    define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://deactivation-test.invalid/api/v1') },
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  let role = 'CCM';
  let unread = true;
  const requests = [];
  const ticket = {
    id: 'ticket', ticketCode: 'DT-001', customerNameSnapshot: 'Test Customer',
    registrationSnapshot: 'REG-1', vinSnapshot: 'VIN', createdAt: '2026-01-01T00:00:00Z',
    status: 'PENDING', reason: 'CAR_SCRAPPED', vehicleId: 'v',
  };
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/v1/')) return url.origin === origin ? route.continue() : route.abort();
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'content-type': 'application/json' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type' } });
    const path = url.pathname.replace('/api/v1', '');
    let body;
    if (path === '/auth/me') body = { user: { id: role.toLowerCase(), name: 'Tester', role, ccmId: 'team' } };
    else if (path === '/notifications/quota') body = { callsMadeMissed: [], callsPickedUpMissed: [], totalCres: 0 };
    else if (path === '/deactivation-tickets/unread') body = { unread };
    else if (path === '/deactivation-tickets/read') { unread = false; body = { success: true }; }
    else if (path === '/deactivation-tickets') {
      requests.push(Object.fromEntries(url.searchParams));
      const offset = Number(url.searchParams.get('offset'));
      body = url.searchParams.get('search') === 'EMPTY'
        ? { tickets: [], total: 0, hasMore: false }
        : { tickets: [{ ...ticket, ticketCode: offset ? 'DT-002' : 'DT-001' }], total: 21, hasMore: !offset };
    } else if (path === '/deactivation-tickets/ticket') body = { ticket };
    else if (path === '/dashboard/summary') body = {};
    else body = { records: [], cres: [], ccms: [] };
    try { await route.fulfill({ status: 200, headers, body: JSON.stringify(body) }); } catch { /* canceled request */ }
  });
  try {
    await page.goto(origin);
    await page.getByLabel('Unread deactivation tickets').waitFor();
    await page.getByRole('button', { name: /Deactivation/ }).click();
    await page.getByRole('heading', { name: 'Deactivation', exact: true }).waitFor();
    await page.getByText('DT-001').waitFor();
    await page.getByRole('tab', { name: 'Pending' }).click();
    assert.equal(await page.getByText('DT-001').count(), 1);
    assert.equal(await page.getByText('21 requests').count(), 1);
    assert.equal(await page.getByLabel('Unread deactivation tickets').count(), 0);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByText('DT-002').waitFor();
    await page.getByRole('tab', { name: 'Accepted' }).click();
    await page.getByLabel('Search ticket ID, registration or customer').fill('REG');
    await page.waitForTimeout(500);
    assert.ok(requests.some((query) => query.status === 'ACCEPTED' && query.search === 'REG' && query.offset === '0'));
    await page.getByLabel('Search ticket ID, registration or customer').fill('EMPTY');
    await page.getByRole('heading', { name: 'No matching requests' }).waitFor();
    assert.equal(await page.getByText('No pages').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Next', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    await page.getByText('DT-001').waitFor();
    assert.equal(await page.getByLabel('Search ticket ID, registration or customer').inputValue(), '');
    await page.getByRole('tab', { name: 'Pending' }).click();
    await page.getByText('DT-002').waitFor();
    assert.equal(await page.getByLabel('Search ticket ID, registration or customer').inputValue(), '');
    await page.setViewportSize({ width: 390, height: 844 });
    const searchBox = await page.getByLabel('Search ticket ID, registration or customer').boundingBox();
    assert.ok(searchBox && searchBox.x >= 0 && searchBox.x + searchBox.width <= 390);
    assert.equal(await page.getByRole('button', { name: 'Previous', exact: true }).isVisible(), true);
    await page.getByRole('button', { name: 'View' }).click();
    await page.getByText('Car Scrapped', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Approve' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Reject' }).isDisabled(), true);
    await page.getByLabel('Rejection remarks (required to reject)').fill('Incorrect');
    assert.equal(await page.getByRole('button', { name: 'Reject' }).isEnabled(), true);

    role = 'GM';
    await page.goto(`${origin}/deactivation`);
    await page.getByRole('button', { name: 'View' }).click();
    assert.equal(await page.getByRole('button', { name: 'Approve' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Reject' }).count(), 0);

    role = 'ADMIN';
    await page.goto(origin);
    await page.getByRole('button', { name: 'User Management' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Deactivation' }).count(), 0);
  } finally {
    await browser.close();
    await vite.close();
  }
});
