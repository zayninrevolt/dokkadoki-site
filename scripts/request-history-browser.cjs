'use strict';
// Run explicitly with node --test; Playwright is an optional QA tool, not a site dependency.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/opt/data/projects/thisisme/node_modules/playwright');
const template = fs.readFileSync(path.join(__dirname, '../layouts/_default/request.html'), 'utf8').replace(/{{[^}]+}}/g, '');
const css = fs.readFileSync(path.join(__dirname, '../assets/css/main.css'), 'utf8');
const months = Array.from({ length: 6 }, (_, index) => ({ month: `2026-${String(11 - index).padStart(2, '0')}`, published: index < 2, requests: index ? [] : [{ title: '<img src=x onerror=alert(1)> Fixture Manga', count: 3 }] }));
async function setup(t, fail = false) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/opt/data/playwright-browsers/chromium-1234/chrome-linux64/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://fixture.invalid/api/**', (route) => route.fulfill({ status: fail ? 503 : 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(fail ? { ok: false } : { ok: true, months }) }));
  await page.setContent(`<style>${css}</style><script>window.DokkadokiAPI='https://fixture.invalid'; window.DokkadokiFetch=window.fetch.bind(window);</script>${template}`);
  return page;
}
test('six accessible monthly dropdowns render approved leaders, empty and unpublished states safely at mobile and desktop widths', async (t) => {
  const page = await setup(t);
  await page.waitForFunction(() => document.querySelectorAll('#request-history details').length === 6);
  assert.deepEqual(await page.locator('#request-history summary').allTextContents(), ['November 2026', 'October 2026', 'September 2026', 'August 2026', 'July 2026', 'June 2026']);
  assert.equal(await page.locator('#request-history details[open]').count(), 0);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const summary of await page.locator('#request-history summary').all()) {
      await summary.click();
      assert.ok(await summary.evaluate((node) => node.parentElement.open));
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const summary of await page.locator('#request-history summary').all()) await summary.click();
  }
  await page.locator('#request-history summary').first().focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#request-history details[open]').count(), 1);
  assert.match(await page.locator('#request-history details').first().innerText(), /3 requests/);
  assert.equal(await page.locator('#request-history img').count(), 0);
  assert.match(await page.locator('#request-history details').nth(1).textContent(), /No requests were recorded for this month/);
  assert.match(await page.locator('#request-history details').nth(2).textContent(), /No published results for this month/);
  await page.getByRole('button', { name: 'Request it' }).click();
  assert.match(await page.locator('#request-error').innerText(), /at least two characters/);
});
test('history outage is explained without disabling the request form', async (t) => {
  const page = await setup(t, true);
  await page.waitForFunction(() => document.querySelector('#request-history-status')?.textContent.includes('try again'));
  assert.equal(await page.getByRole('button', { name: 'Request it' }).isEnabled(), true);
  assert.equal(await page.locator('#request-history details').count(), 0);
});
