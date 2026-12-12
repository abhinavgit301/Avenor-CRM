import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const browserPath = process.env.DATE_FILTER_BROWSER_EXECUTABLE;

test('serial numbers track displayed order independently, including virtualized rows', { skip: !browserPath, timeout: 60000 }, async () => {
  const require = createRequire(new URL('../../server/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    plugins: [react({ fastRefresh: false }), {
      name: 'serial-number-test-page',
      configureServer(server) {
        server.middlewares.use('/serial-number-test', (_req, res) => {
          res.setHeader('content-type', 'text/html');
          res.end(`<div id="root"></div>
            <script type="module">
              import RefreshRuntime from '/@react-refresh';
              RefreshRuntime.injectIntoGlobalHook(window);
              window.$RefreshReg$ = () => {};
              window.$RefreshSig$ = () => (type) => type;
              window.__vite_plugin_react_preamble_installed__ = true;
            </script>
            <script type="module" src="/tests/serialNumbers.fixture.jsx"></script>`);
        });
      },
    }],
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const rows = (section) => page.getByTestId(section).locator('tbody tr[data-index]');
  const displayed = async (section) => rows(section).evaluateAll((elements) => elements.map((row) => ({
    number: Number(row.cells[0].textContent),
    index: Number(row.dataset.index),
    name: row.textContent.match(/Customer [A-D]/)?.[0],
  })));
  try {
    await page.goto(`${origin}/serial-number-test`);
    await rows('master').first().waitFor();
    assert.deepEqual((await displayed('master')).map((row) => row.number), [1, 2, 3, 4]);
    assert.deepEqual((await displayed('service')).map((row) => row.number), [1, 2]);
    for (const role of ['ccm', 'cre', 'gm']) {
      assert.deepEqual(await page.getByTestId(`${role}-dashboard`).locator('.stack-list-serial').allTextContents(), ['S.No. 1', 'S.No. 2']);
    }
    const performanceNumber = page.getByTestId('performance').locator('tbody tr td:first-child');
    assert.equal(await performanceNumber.first().textContent(), '1');
    await page.getByRole('button', { name: 'Performance page 2', exact: true }).click();
    assert.equal(await performanceNumber.first().textContent(), '51');
    await page.getByRole('button', { name: 'Performance page size 20' }).click();
    assert.equal(await performanceNumber.first().textContent(), '21');
    await page.getByRole('button', { name: 'Call B' }).click();
    assert.deepEqual((await displayed('master')).map(({ name, number }) => [name, number]), [
      ['Customer A', 1], ['Customer C', 2], ['Customer D', 3], ['Customer B', 4],
    ]);
    await page.getByRole('button', { name: 'Filter C' }).click();
    assert.deepEqual((await displayed('master')).map((row) => row.number), [1, 2, 3]);
    await page.getByRole('button', { name: 'Reverse' }).click();
    assert.deepEqual((await displayed('master')).map(({ name, number }) => [name, number]), [
      ['Customer B', 1], ['Customer D', 2], ['Customer A', 3],
    ]);
    await page.getByRole('button', { name: 'Filter service' }).click();
    assert.deepEqual((await displayed('service')).map(({ name, number }) => [name, number]), [['Customer B', 1]]);
    for (const role of ['ccm', 'cre', 'gm']) {
      assert.deepEqual(await page.getByTestId(`${role}-dashboard`).locator('.stack-list-serial').allTextContents(), ['S.No. 1']);
    }
    await page.getByRole('button', { name: 'Refresh' }).click();
    assert.deepEqual((await displayed('master')).map((row) => row.number), [1, 2, 3, 4]);
    await page.getByRole('button', { name: 'Append page' }).click();
    assert.deepEqual((await displayed('master')).map((row) => row.number), Array.from({ length: 54 }, (_, index) => index + 1));
    await page.getByRole('button', { name: 'Empty' }).click();
    assert.equal(await rows('master').count(), 0);
    assert.equal(await page.getByTestId('master').locator('.empty-state').getAttribute('colspan'), '12');
    await page.getByRole('button', { name: 'Load 120', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="master"] tbody tr[data-index]').length > 0);
    await page.evaluate(() => window.scrollTo(0, document.querySelector('[data-testid="service"]').offsetTop));
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="master"] tbody tr[data-index]')]
      .some((row) => Number(row.dataset.index) >= 50));
    const virtualRows = await displayed('master');
    assert.ok(virtualRows.some((row) => row.number > 50));
    assert.ok(virtualRows.every((row) => row.number === row.index + 1));
    await page.getByRole('button', { name: 'Load 120 service' }).click();
    await page.evaluate(() => window.scrollTo(0, document.querySelector('[data-testid="performance"]').offsetTop));
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="service"] tbody tr[data-index]')]
      .some((row) => Number(row.dataset.index) >= 50));
    const virtualServiceRows = await displayed('service');
    assert.ok(virtualServiceRows.some((row) => row.number > 50));
    assert.ok(virtualServiceRows.every((row) => row.number === row.index + 1));
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok((await displayed('service')).every((row) => row.number === row.index + 1));
  } finally {
    await browser.close();
    await vite.close();
  }
});
