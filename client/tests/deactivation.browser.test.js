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
  let ticketDeleted = false;
  const submissions = [];
  const requests = [];
  const ticket = {
    id: 'ticket', ticketCode: 'DT-001', customerId: 'customer', vehicleId: 'v', customerNameSnapshot: 'Test Customer',
    registrationSnapshot: 'REG-1', vinSnapshot: 'VIN', createdAt: '2026-01-01T00:00:00Z',
    customerMobileSnapshot: '9876543210', createdByNameSnapshot: 'CRE Tester',
    status: 'PENDING', reason: 'CAR_SCRAPPED', remarks: 'Damaged beyond repair',
    reportedSaleDate: '2026-01-01T00:00:00Z',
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
    else if (path === '/deactivation-tickets' && route.request().method() === 'GET') {
      requests.push(Object.fromEntries(url.searchParams));
      const offset = Number(url.searchParams.get('offset'));
      const rejected = url.searchParams.get('status') === 'REJECTED';
      const accepted = url.searchParams.get('status') === 'ACCEPTED';
      body = ticketDeleted || url.searchParams.get('search') === 'EMPTY'
        ? { tickets: [], total: 0, hasMore: false }
        : { tickets: [{ ...ticket, ticketCode: offset ? 'DT-002' : 'DT-001',
          ...(accepted ? { status: 'ACCEPTED', reason: 'CAR_SOLD' } : {}),
          ...(rejected ? { status: 'REJECTED', reason: 'OTHER', remarks: null, rejectionRemarks: 'Needs review' } : {}) }],
        total: 21, hasMore: !offset };
    } else if ((path === '/deactivation-tickets' || path === '/deactivation-tickets/ticket/resubmit') && route.request().method() === 'POST') {
      submissions.push(route.request().postDataJSON());
      body = { ticket };
    } else if (path === '/deactivation-tickets/ticket' && route.request().method() === 'DELETE') {
      ticketDeleted = true;
      body = { id: ticket.id };
    } else if (path === '/deactivation-tickets/ticket') body = { ticket };
    else if (path === '/customers/customer') body = { customer: {
      id: 'customer', fullName: 'Test Customer', mobileNumber: '9876543210',
      vehicles: [{ id: 'v', vin: 'VIN', registrationNumber: 'REG-1', status: 'ACTIVE', allocations: [] }],
      visits: [],
    } };
    else if (path === '/dashboard/summary') body = {};
    else body = { records: [], cres: [], ccms: [] };
    try { await route.fulfill({ status: 200, headers, body: JSON.stringify(body) }); } catch { /* canceled request */ }
  });
  try {
    await page.goto(origin);
    await page.getByLabel('Unread deactivation tickets').waitFor();
    const unreadBadge = page.getByLabel('Unread deactivation tickets');
    const deactivationNav = page.getByRole('button', { name: /Deactivation/ });
    assert.equal(await unreadBadge.textContent(), 'Unread');
    for (const width of [1280, 700, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await deactivationNav.scrollIntoViewIfNeeded();
      assert.equal(await unreadBadge.isVisible(), true, `unread indicator at ${width}px`);
      const navBox = await deactivationNav.boundingBox();
      const badgeBox = await unreadBadge.boundingBox();
      assert.ok(navBox && badgeBox && badgeBox.x >= navBox.x && badgeBox.y >= navBox.y &&
        badgeBox.x + badgeBox.width <= navBox.x + navBox.width &&
        badgeBox.y + badgeBox.height <= navBox.y + navBox.height, `unread indicator fits at ${width}px`);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: /Deactivation/ }).click();
    await page.getByRole('heading', { name: 'Deactivation', exact: true }).waitFor();
    await page.getByText('DT-001').waitFor();
    assert.equal((await page.getByRole('row').filter({ hasText: 'DT-001' }).locator('td').first().textContent()).trim(), '1');
    await page.getByRole('tab', { name: 'Pending' }).click();
    assert.equal(await page.getByText('DT-001').count(), 1);
    const ticketButton = page.getByRole('button', { name: 'Open ticket DT-001' });
    await ticketButton.click();
    const details = page.getByRole('dialog', { name: 'Deactivation request · DT-001' });
    await details.waitFor();
    const requestDetails = await details.getByRole('region', { name: 'Request Details' }).boundingBox();
    const customerDetails = await details.getByRole('region', { name: 'Customer Details' }).boundingBox();
    const vehicleDetails = await details.getByRole('region', { name: 'Vehicle Details' }).boundingBox();
    assert.ok(requestDetails && customerDetails && vehicleDetails &&
      Math.abs(requestDetails.width - (vehicleDetails.x + vehicleDetails.width - customerDetails.x)) < 1,
    'Request Details spans both desktop columns');
    for (const text of ['Test Customer', '9876543210', 'REG-1', 'VIN', 'Car Scrapped', 'Damaged beyond repair', 'CRE Tester', 'PENDING']) {
      assert.equal(await details.getByText(text, { exact: true }).count(), 1);
    }
    assert.equal(await details.getByText(/sale date/i).count(), 0);
    const detailsBox = await details.boundingBox();
    assert.ok(detailsBox && detailsBox.x > 10);
    await page.mouse.click(detailsBox.x + 5, detailsBox.y + 5);
    assert.equal(await details.isVisible(), true);
    await page.mouse.move(detailsBox.x + 5, detailsBox.y + 5);
    await page.mouse.down();
    await page.mouse.move(detailsBox.x - 10, detailsBox.y + 5);
    await page.mouse.up();
    assert.equal(await details.isVisible(), true);
    await page.mouse.click(detailsBox.x - 10, detailsBox.y + 5);
    await details.waitFor({ state: 'hidden' });
    assert.equal(await ticketButton.evaluate((element) => document.activeElement === element), true);
    await ticketButton.click();
    await details.waitFor();
    await page.keyboard.press('Escape');
    await details.waitFor({ state: 'hidden' });
    assert.equal(await ticketButton.evaluate((element) => document.activeElement === element), true);
    await page.getByRole('button', { name: 'Open customer profile for Test Customer' }).click();
    await page.getByRole('heading', { name: 'Test Customer', exact: true }).waitFor();
    await page.goto(`${origin}/deactivation`);
    await page.getByRole('tab', { name: 'Pending' }).click();
    await page.getByRole('button', { name: 'Open ticket DT-001' }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^View/ }).count(), 0);
    assert.equal(await page.getByRole('region', { name: 'Ticket details' }).count(), 0);
    await page.getByRole('cell', { name: 'VIN', exact: true }).waitFor();
    assert.equal(await page.getByText('21 requests').count(), 1);
    assert.equal(await page.getByLabel('Unread deactivation tickets').count(), 0);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByText('DT-002').waitFor();
    assert.equal((await page.getByRole('row').filter({ hasText: 'DT-002' }).locator('td').first().textContent()).trim(), '21');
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
    await page.getByRole('button', { name: 'Open ticket DT-001' }).click();
    const acceptedDetails = page.getByRole('dialog', { name: 'Deactivation request · DT-001' });
    assert.equal(await acceptedDetails.getByText('Car Sold', { exact: true }).count(), 1);
    await acceptedDetails.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('tab', { name: 'Rejected' }).click();
    await page.getByRole('button', { name: 'Open ticket DT-001' }).click();
    const rejectedDetails = page.getByRole('dialog', { name: 'Deactivation request · DT-001' });
    assert.equal(await rejectedDetails.getByText('Other', { exact: true }).count(), 1);
    assert.equal(await rejectedDetails.getByText('Needs review', { exact: true }).count(), 1);
    assert.equal(await rejectedDetails.getByText('—', { exact: true }).count(), 1);
    await rejectedDetails.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('tab', { name: 'Pending' }).click();
    await page.getByText('DT-002').waitFor();
    assert.equal(await page.getByLabel('Search ticket ID, registration or customer').inputValue(), '');
    await page.setViewportSize({ width: 390, height: 844 });
    const searchBox = await page.getByLabel('Search ticket ID, registration or customer').boundingBox();
    assert.ok(searchBox && searchBox.x >= 0 && searchBox.x + searchBox.width <= 390);
    assert.equal(await page.getByRole('button', { name: 'Previous', exact: true }).isVisible(), true);
    const pendingRow = page.getByRole('row').filter({ hasText: 'DT-002' });
    await pendingRow.getByRole('button', { name: 'Open ticket DT-002' }).click();
    const mobileDetails = page.getByRole('dialog', { name: 'Deactivation request · DT-002' });
    const modalBox = await mobileDetails.boundingBox();
    assert.ok(modalBox && modalBox.x >= 0 && modalBox.x + modalBox.width <= 390);
    const mobileRequest = await mobileDetails.getByRole('region', { name: 'Request Details' }).boundingBox();
    assert.ok(mobileRequest && mobileRequest.x >= modalBox.x &&
      mobileRequest.x + mobileRequest.width <= modalBox.x + modalBox.width);
    await page.mouse.click(modalBox.x - 5, modalBox.y + modalBox.height / 2);
    await mobileDetails.waitFor({ state: 'hidden' });
    await pendingRow.getByRole('button', { name: 'Open ticket DT-002' }).click();
    await mobileDetails.getByRole('button', { name: 'Close' }).click();
    await pendingRow.getByRole('button', { name: 'Approve DT-002' }).waitFor();
    await pendingRow.getByRole('button', { name: 'Reject DT-002' }).click();
    const rejectDialog = page.getByRole('dialog', { name: 'Reject deactivation request?' });
    const rejectionRemarks = rejectDialog.getByLabel('Rejection remarks (required to reject)');
    assert.equal(await rejectDialog.getByRole('button', { name: 'Reject', exact: true }).isDisabled(), true);
    await rejectionRemarks.fill('Incorrect');
    assert.equal(await rejectDialog.getByRole('button', { name: 'Reject', exact: true }).isEnabled(), true);
    await rejectDialog.getByRole('button', { name: 'Cancel' }).click();

    role = 'ADMIN';
    await page.goto(origin);
    await page.getByRole('button', { name: 'User Management' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Deactivation' }).count(), 0);

    role = 'CRE';
    await page.goto(origin);
    await page.getByRole('button', { name: /Deactivation/ }).click();
    await page.getByRole('button', { name: 'Delete request DT-001' }).waitFor();
    await page.getByRole('button', { name: 'Open ticket DT-001' }).click();
    await page.getByRole('dialog', { name: 'Deactivation request · DT-001' }).getByText('Car Scrapped').waitFor();
    await page.getByRole('dialog', { name: 'Deactivation request · DT-001' }).getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Open customer profile for Test Customer' }).click();
    await page.locator('.customer-profile-deactivation-btn').click();
    const requestDialog = page.getByRole('dialog', { name: 'Request vehicle deactivation' });
    await requestDialog.waitFor();
    assert.equal(await requestDialog.getByText(/sale date/i).count(), 0);
    await requestDialog.getByLabel('Reason for Deactivation').selectOption('CAR_SOLD');
    await requestDialog.getByLabel('New owner is unknown.').check();
    await requestDialog.getByLabel('Reason / Additional Details (optional)').fill('Customer sold the car');
    await requestDialog.getByRole('button', { name: 'Save' }).click();
    await requestDialog.waitFor({ state: 'hidden' });
    assert.equal(submissions.at(-1).reason, 'CAR_SOLD');
    assert.equal(submissions.at(-1).ownerKnown, false);
    assert.equal(submissions.at(-1).remarks, 'Customer sold the car');
    assert.equal(Object.hasOwn(submissions.at(-1), 'reportedSaleDate'), false);
    await page.goto(`${origin}/deactivation`);
    await page.getByRole('tab', { name: 'Rejected' }).click();
    await page.getByRole('button', { name: 'Resubmit request' }).click();
    const resubmitDialog = page.getByRole('dialog', { name: 'Resubmit deactivation' });
    assert.equal(await resubmitDialog.getByText(/sale date/i).count(), 0);
    await resubmitDialog.getByLabel('Reason for Deactivation').selectOption('OTHER');
    await resubmitDialog.getByLabel('Reason / Additional Details (required)').fill('Updated reason');
    await resubmitDialog.getByRole('button', { name: 'Save' }).click();
    await resubmitDialog.waitFor({ state: 'hidden' });
    assert.equal(submissions.at(-1).reason, 'OTHER');
    assert.equal(Object.hasOwn(submissions.at(-1), 'reportedSaleDate'), false);
    await page.getByRole('tab', { name: 'Pending' }).click();
    await page.getByRole('button', { name: 'Delete request DT-001' }).waitFor();
    await page.getByRole('button', { name: 'Delete request DT-001' }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete deactivation request?' });
    await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await page.getByRole('button', { name: 'Delete request DT-001' }).count(), 1);
    await page.getByRole('button', { name: 'Delete request DT-001' }).click();
    const [deleteResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/deactivation-tickets/ticket') && response.request().method() === 'DELETE'),
      deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click(),
    ]);
    assert.equal(deleteResponse.status(), 200);
    await page.getByRole('heading', { name: 'No pending requests yet' }).waitFor();
  } finally {
    await browser.close();
    await vite.close();
  }
});
