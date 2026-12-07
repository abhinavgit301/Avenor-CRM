import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('profile Back returns to the originating list after customer navigation', { skip: !browserPath, timeout: 60000 }, async () => {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [react()],
    define: {
      'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://navigation-test.invalid/api/v1'),
      'import.meta.env.VITE_CUSTOMER_NAVIGATION_ENABLED': JSON.stringify('true'),
    },
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const customers = ['First Customer', 'Second Customer', 'Third Customer'].map((fullName, index) => ({
    id: `customer-${index}`, fullName, mobileNumber: '9876543210', vehicles: [{ id: `vehicle-${index}`, vin: `VIN-${index}` }],
  }));
  const records = customers.map((customer, index) => ({
    id: `row-${index}`, customerId: customer.id, vehicleId: `vehicle-${index}`,
    name: customer.fullName, vin: `VIN-${index}`, ccmId: 'team', assigneeId: 'cre',
  }));
  let position = 0;
  const navigationResult = () => ({
    customer: customers[position], vehicleId: `vehicle-${position}`, position,
    version: String(position), hasPrevious: position > 0, hasNext: position < customers.length - 1,
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/v1/')) return url.origin === origin ? route.continue() : route.abort();
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'content-type': 'application/json' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type' } });
    const path = url.pathname.replace('/api/v1', '');
    let body;
    if (path === '/auth/me') body = { user: { id: 'cre', role: 'CRE', ccmId: 'team' } };
    else if (path === '/dashboard/summary') body = {};
    else if (path === '/call-list' || path === '/call-list/due') body = { records, total: records.length, offset: 0, hasMore: false };
    else if (path === '/call-logs') body = { callLogs: [] };
    else if (path === '/customer-navigation') {
      position = 0;
      body = { ...navigationResult(), token: 'test-token' };
    } else if (path === '/customer-navigation/validate') {
      position = route.request().postDataJSON().position;
      body = navigationResult();
    } else if (path === '/customer-navigation/next' || path === '/customer-navigation/previous') {
      position += path.endsWith('/next') ? 1 : -1;
      body = navigationResult();
    } else if (path.startsWith('/customers/customer-')) {
      body = { customer: customers.find((customer) => path.endsWith(customer.id)) };
    } else body = { records: [], cres: [], ccms: [] };
    await route.fulfill({ status: 200, headers, body: JSON.stringify(body) });
  });
  try {
    for (const listPath of ['/master-call-list', '/customers/due-1-year']) {
      await page.goto(`${origin}${listPath}`);
      const search = page.getByRole('searchbox').first();
      await search.fill('Customer');
      await page.getByRole('button', { name: 'First Customer', exact: true }).click();
      const navigation = page.getByRole('navigation', { name: 'Customer list navigation' });
      await navigation.getByRole('button', { name: 'Next' }).click();
      await page.getByRole('heading', { name: 'Second Customer', exact: true, level: 3 }).waitFor();
      await navigation.getByRole('button', { name: 'Next' }).click();
      await page.getByRole('heading', { name: 'Third Customer', exact: true, level: 3 }).waitFor();
      await page.goBack();
      await page.getByRole('heading', { name: 'Second Customer', exact: true, level: 3 }).waitFor();
      await page.goForward();
      await page.getByRole('heading', { name: 'Third Customer', exact: true, level: 3 }).waitFor();
      await page.reload();
      await page.getByRole('heading', { name: 'Third Customer', exact: true, level: 3 }).waitFor();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.waitForURL(`${origin}${listPath}`);
      await page.getByRole('button', { name: 'First Customer', exact: true }).waitFor();
    }

    await page.goto(`${origin}/master-call-list`);
    const search = page.getByRole('searchbox').first();
    await search.fill('Customer');
    await page.getByRole('button', { name: 'First Customer', exact: true }).click();
    const navigation = page.getByRole('navigation', { name: 'Customer list navigation' });
    await navigation.getByRole('button', { name: 'Next' }).click();
    await page.getByRole('heading', { name: 'Second Customer', exact: true, level: 3 }).waitFor();
    await navigation.getByRole('button', { name: 'Previous' }).click();
    await page.getByRole('heading', { name: 'First Customer', exact: true, level: 3 }).waitFor();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.waitForURL(`${origin}/master-call-list`);
    assert.equal(await search.inputValue(), 'Customer');
  } finally {
    await browser.close();
    await vite.close();
  }
});
