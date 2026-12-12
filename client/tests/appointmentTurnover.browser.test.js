import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('turnover card shows CRE and CCM results, honest states, and excludes Free-Service CREs', { skip: !browserPath, timeout: 60000 }, async () => {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    plugins: [react({ fastRefresh: false }), {
      name: 'turnover-test-page',
      configureServer(server) {
        server.middlewares.use('/turnover-test', (_req, res) => {
          res.setHeader('content-type', 'text/html');
          res.end(`<div id="root"></div>
            <script type="module">
              import RefreshRuntime from '/@react-refresh';
              RefreshRuntime.injectIntoGlobalHook(window);
              window.$RefreshReg$ = () => {};
              window.$RefreshSig$ = () => (type) => type;
              window.__vite_plugin_react_preamble_installed__ = true;
            </script>
            <script type="module" src="/tests/appointmentTurnover.fixture.jsx"></script>`);
        });
      },
    }],
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/turnover-test`);
    const card = page.locator('.performance-kpi').filter({ hasText: 'Appointment turnover' });
    await card.waitFor();
    assert.match(await card.innerText(), /67%/);
    assert.match(await card.innerText(), /2 of 3 appointments/);
    const conversion = page.locator('.performance-kpi').filter({ hasText: 'Appointment Conversion Rate' });
    assert.match(await conversion.innerText(), /18%/);
    assert.match(await conversion.innerText(), /18 appointments from 100 calls ever logged/);
    await page.getByRole('button', { name: 'Day view', exact: true }).click();
    assert.equal(await conversion.count(), 0);
    assert.equal(await card.count(), 1);
    await page.getByRole('button', { name: 'Month view', exact: true }).click();
    await page.getByRole('button', { name: 'CCM', exact: true }).click();
    assert.match(await card.innerText(), /67%/);
    assert.match(await conversion.innerText(), /18%/);
    await page.getByRole('button', { name: 'Day view', exact: true }).click();
    assert.equal(await conversion.count(), 0);
    await page.getByRole('button', { name: 'Month view', exact: true }).click();
    await page.getByRole('button', { name: 'No CRE', exact: true }).click();
    assert.equal(await conversion.count(), 0);
    await page.getByRole('button', { name: 'Original CRE', exact: true }).click();
    await page.getByRole('button', { name: 'Other CRE', exact: true }).click();
    assert.match(await conversion.innerText(), /—/);
    assert.doesNotMatch(await conversion.innerText(), /18%|100 calls/);
    await page.getByRole('button', { name: 'Original CRE', exact: true }).click();
    await page.getByRole('button', { name: 'Previous month response', exact: true }).click();
    assert.match(await conversion.innerText(), /—/);
    assert.doesNotMatch(await conversion.innerText(), /18%|100 calls/);
    await page.getByRole('button', { name: 'Current month response', exact: true }).click();
    assert.match(await conversion.innerText(), /18%/);
    await page.getByRole('button', { name: 'Conversion pending', exact: true }).click();
    assert.match(await conversion.innerText(), /Lifetime totals/);
    assert.doesNotMatch(await conversion.innerText(), /undefined|18%/);
    await page.getByRole('button', { name: 'No calls', exact: true }).click();
    assert.match(await conversion.innerText(), /0%/);
    assert.match(await conversion.innerText(), /0 appointments from 0 calls ever logged/);
    for (const [button, message] of [
      ['Pending', /Preparing in background; reopen Performance to update/],
      ['Failed', /refresh failed/],
      ['Disabled', /not enabled/],
      ['Today', /after the workshop day ends/],
      ['Stale failure', /last calculation; refresh failed/],
    ]) {
      await page.getByRole('button', { name: button, exact: true }).click();
      assert.match(await card.innerText(), message);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();
    assert.ok(box && box.width <= 390 && box.x >= 0);
    await conversion.scrollIntoViewIfNeeded();
    const conversionBox = await conversion.boundingBox();
    assert.ok(conversionBox && conversionBox.width <= 390 && conversionBox.x >= 0
      && conversionBox.x + conversionBox.width <= 390);
    await page.getByRole('button', { name: 'Loading', exact: true }).click();
    assert.match(await card.innerText(), /Loading appointment turnover/);
    assert.doesNotMatch(await card.innerText(), /50%/);
    assert.match(await conversion.innerText(), /—/);
    await page.getByRole('button', { name: 'Free Service', exact: true }).click();
    assert.equal(await card.count(), 0);
    assert.equal(await conversion.count(), 0);
  } finally {
    await browser.close();
    await vite.close();
  }
});
