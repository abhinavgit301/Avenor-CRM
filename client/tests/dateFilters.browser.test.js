import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('date filters operate across the four list UIs', { skip: !browserPath, timeout: 60000 }, async (t) => {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [react()],
    define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://date-filter-test.invalid/api/v1') },
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const context = await browser.newContext({ timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (error) => console.error('Browser error:', error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('Browser console:', message.text());
  });
  const requests = [];
  let releaseSlow;
  let finishSlow;
  const slowRequest = new Promise((resolve) => { releaseSlow = resolve; });
  const slowFinished = new Promise((resolve) => { finishSlow = resolve; });
  const user = { id: 'cre', role: 'CRE', ccmId: 'team', freeServiceEnabled: true, warrantyEnabled: true };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/v1/')) {
      if (url.origin === origin) return route.continue();
      return route.abort();
    }
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-expose-headers': 'X-Workshop-Timezone',
      'x-workshop-timezone': 'Asia/Kolkata',
      'content-type': 'application/json',
    };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const path = url.pathname.replace('/api/v1', '');
    requests.push({ path, params: Object.fromEntries(url.searchParams) });
    let body;
    if (path === '/auth/me') body = { user };
    else if (path === '/dashboard/summary') body = {};
    else if (path === '/call-list') {
      const month = url.searchParams.get('dateMonth');
      if (month === '1') await slowRequest;
      const impossible = month === '4' && url.searchParams.get('dateDay') === '31';
      body = {
        records: impossible ? [] : [
          {
            id: 'master', customerId: 'customer', vehicleId: 'vehicle', name: month ? `Month ${month}` : 'Master',
            vin: 'VIN', ccmId: 'team', dueDate: '2024-11-14T18:30:00Z',
          },
          {
            id: 'free-projection', customerId: 'customer', vehicleId: 'vehicle-free', name: 'Free Projection',
            vin: 'VIN-FREE', ccmId: 'team', dueDate: null, dueCategory: null,
            freeServiceNextDueDate: '2027-01-31T18:30:00Z',
          },
          {
            id: 'no-projection', customerId: 'customer', vehicleId: 'vehicle-empty', name: 'No Projection',
            vin: 'VIN-EMPTY', ccmId: 'team', dueDate: null, dueCategory: null,
            freeServiceNextDueDate: null,
          },
        ],
        total: impossible ? 0 : 3, offset: Number(url.searchParams.get('offset') || 0), hasMore: !month,
      };
    } else if (path === '/follow-ups') {
      const source = url.searchParams.get('source');
      const offset = Number(url.searchParams.get('offset') || 0);
      body = {
        followUps: [{
          id: `follow-${source}-${offset}`, customer: { id: 'customer', fullName: 'Follow customer', mobileNumber: '0' },
          vehicle: { id: 'vehicle', vin: 'VIN' }, vehicleId: 'vehicle',
          source, followUpAt: '2024-11-14T18:30:00Z',
        }],
        total: 2, offset, hasMore: offset === 0,
      };
    } else body = { records: [], cres: [], ccms: [] };
    try { await route.fulfill({ status: 200, headers, body: JSON.stringify(body) }); } catch { /* canceled request */ }
    if (path === '/call-list' && url.searchParams.get('dateMonth') === '1') finishSlow();
  });
  try {
    await t.test('Master selectors reset pagination, debounce and ignore stale responses', async () => {
      await page.goto(`${origin}/master-call-list`);
      const filters = page.locator('[aria-label="Master Call List filters"]');
      await filters.getByLabel('View', { exact: true }).waitFor();
      await page.getByText('15 Nov 2024', { exact: true }).first().waitFor();
      const currentYear = new Date().getFullYear();
      const years = await filters.getByLabel('Year', { exact: true }).locator('option').allTextContents();
      assert.ok(years.includes(String(currentYear)));
      assert.ok(years.includes('2015'));
      const rowForName = (name) => page.getByRole('row').filter({
        has: page.getByRole('button', { name, exact: true }),
      });
      const freeProjectionRow = rowForName('Free Projection');
      const freeProjectionDueCell = freeProjectionRow.locator('td').nth(1);
      assert.equal((await freeProjectionDueCell.textContent()).trim(), 'Feb 2027');
      assert.equal(await freeProjectionDueCell.getAttribute('class'), null);
      const normalDueCell = rowForName('Master').locator('td').nth(1);
      assert.match((await normalDueCell.textContent()).trim(), /15 Nov 2024/);
      assert.match(await normalDueCell.getAttribute('class'), /due-overdue/);
      const noProjectionDueCell = rowForName('No Projection').locator('td').nth(1);
      assert.equal((await noProjectionDueCell.textContent()).trim(), '—');
      const dayResponse = page.waitForResponse((response) => response.url().includes('dateDay=15') && response.url().includes('/call-list'));
      await filters.getByLabel('View', { exact: true }).selectOption('day');
      await filters.getByLabel('Date', { exact: true }).selectOption('15');
      await dayResponse;
      assert.ok(requests.some((entry) => entry.path === '/call-list' && entry.params.dateDay === '15' && entry.params.offset === '0'));
      const firstRequest = page.waitForRequest((request) => request.url().includes('/call-list') && request.url().includes('dateMonth=1'));
      await filters.getByLabel('Month', { exact: true }).selectOption('1');
      await firstRequest;
      await filters.getByLabel('Month', { exact: true }).selectOption('2');
      await page.getByText('Month 2', { exact: true }).waitFor();
      releaseSlow();
      await slowFinished;
      assert.equal(await page.getByText('Month 1', { exact: true }).count(), 0);
      const yearResponse = page.waitForResponse((response) => response.url().includes('dateYear=2020') && response.url().includes('/call-list'));
      await filters.getByLabel('Year', { exact: true }).selectOption('2020');
      await yearResponse;
      await filters.getByLabel('Month', { exact: true }).selectOption('4');
      await filters.getByLabel('Date', { exact: true }).selectOption('31');
      await filters.getByText('The selected calendar date does not exist.').waitFor();
      await filters.getByRole('button', { name: 'Clear filters' }).click();
      assert.equal(await filters.getByLabel('View', { exact: true }).inputValue(), 'all');
      assert.equal(await filters.getByLabel('Month', { exact: true }).inputValue(), '');
      assert.equal(await filters.getByLabel('Date', { exact: true }).count(), 0);
    });
    for (const [path, source] of [
      ['/follow-ups/service', 'SERVICE'],
      ['/follow-ups/free-service', 'FREE_SERVICE'],
      ['/follow-ups/warranty', 'WARRANTY'],
    ]) {
      await t.test(`${source} Call On uses workshop time and independent selectors`, async () => {
        const today = await page.evaluate(() => {
          const date = new Date();
          return {
            year: String(date.getFullYear()),
            month: String(date.getMonth() + 1),
            day: String(date.getDate()),
          };
        });
        const todayRequest = page.waitForRequest((request) => {
          const url = new URL(request.url());
          return url.pathname === '/api/v1/follow-ups'
            && url.searchParams.get('source') === source
            && url.searchParams.get('dateYear') === today.year
            && url.searchParams.get('dateMonth') === today.month
            && url.searchParams.get('dateDay') === today.day;
        });
        await page.goto(`${origin}${path}`);
        const filters = page.locator('[aria-label="Follow-up filters"]');
        await filters.getByLabel('Date', { exact: true }).waitFor();
        assert.equal(await filters.getByLabel('Year', { exact: true }).inputValue(), today.year);
        assert.equal(await filters.getByLabel('Month', { exact: true }).inputValue(), today.month);
        assert.equal(await filters.getByLabel('Date', { exact: true }).inputValue(), today.day);
        await todayRequest;
        await page.getByRole('columnheader', { name: 'Call On', exact: true }).waitFor();
        await page.getByText(/15 Nov 2024/).first().waitFor();
        const manualDay = today.day === '15' ? '14' : '15';
        const response = page.waitForResponse((result) => result.url().includes(`/follow-ups?`) && result.url().includes(`source=${source}`) && result.url().includes(`dateDay=${manualDay}`));
        await filters.getByLabel('Date', { exact: true }).selectOption(manualDay);
        await response;
        assert.ok(requests.some((entry) => entry.path === '/follow-ups' && entry.params.source === source && entry.params.dateDay === manualDay && entry.params.offset === '0'));
        const nextPage = page.waitForResponse((result) => result.url().includes('/follow-ups?') && result.url().includes('offset=50') && result.url().includes(`dateDay=${manualDay}`));
        await page.getByRole('button', { name: 'Load 50 More' }).click();
        await nextPage;
        assert.ok(requests.some((entry) => entry.path === '/follow-ups' && entry.params.source === source && entry.params.dateDay === manualDay && entry.params.offset === '50'));
        assert.equal(await filters.getByLabel('Date', { exact: true }).inputValue(), manualDay);
        await filters.getByRole('button', { name: 'Clear filters' }).click();
        assert.equal(await filters.getByLabel('View', { exact: true }).inputValue(), 'all');
      });
    }
  } finally {
    releaseSlow();
    await context.close();
    await browser.close();
    await vite.close();
  }
});
