const { test } = require('node:test');
const assert = require('node:assert/strict');
const { launchSearchBrowser } = require('../electron/search-browser.cjs');

test('Windows uses Edge when available and falls back when Edge is absent', async () => {
  const calls = [];
  const browser = {};
  let edgeAvailable = true;
  const playwright = { chromium: { launch: async (options) => {
    calls.push(options);
    if (options?.channel && !edgeAvailable) throw Error('Edge not installed');
    return browser;
  } } };
  assert.equal(await launchSearchBrowser(playwright, 'win32'), browser);
  assert.deepEqual(calls.splice(0), [{ channel: 'msedge' }]);
  edgeAvailable = false;
  assert.equal(await launchSearchBrowser(playwright, 'win32'), browser);
  assert.deepEqual(calls, [{ channel: 'msedge' }, undefined]);
});

test('Linux uses Playwright Chromium and missing browsers give installation instructions', async () => {
  const calls = [];
  const playwright = { chromium: { launch: async (options) => { calls.push(options); return {}; } } };
  await launchSearchBrowser(playwright, 'linux');
  assert.deepEqual(calls, [undefined]);
  await assert.rejects(launchSearchBrowser({ chromium: { launch: async () => { throw Error('missing'); } } }, 'linux'), /npm run setup:browser/);
});
