/** Drawings and settings survive the moments they are most likely to be lost: closing a tab, several open tabs, restoring a backup, moving between routes of a single-page site, and keyboard use. */
import fs from 'fs';
import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { drawStroke, openToolbar, pa, readStorage, startServer, storedElementCount, waitForContentScript, writeStorage, type TestServer } from './helpers';

const DATA_PREFIX = 'page_anchor_data:';
const SETTINGS_KEY = 'page_anchor_settings';

let server: TestServer;

test.beforeAll(async () => {
  server = await startServer();
});

test.afterAll(async () => {
  await server.close();
});

function stroke(id: string, points = [{ x: 150, y: 130 }, { x: 300, y: 165 }]) {
  return { id, type: 'pen', points, strokeColor: '#ef4444', strokeWidth: 6, opacity: 1, createdAt: 1, bbox: { minX: 150, minY: 130, maxX: 300, maxY: 165 } };
}

function pageData(path: string, elements: unknown[], updatedAt = 1) {
  const url = `${server.origin}${path}`;
  return { [`${DATA_PREFIX}${url}`]: { url, normalizedUrl: url, pageTitle: 'Seeded', updatedAt, elements } };
}

async function open(context: BrowserContext, path: string, page?: Page): Promise<Page> {
  const tab = page ?? (await context.newPage());
  await tab.goto(`${server.origin}${path}`);
  await waitForContentScript(tab);
  return tab;
}

async function storedIds(context: BrowserContext, path: string): Promise<string[]> {
  const data = (await readStorage(context))[`${DATA_PREFIX}${server.origin}${path}`] as { elements?: { id: string }[] } | undefined;
  return (data?.elements ?? []).map((el) => el.id);
}

async function openOptions(context: BrowserContext, extensionId: string): Promise<Page> {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.locator('#tab-btn-backup').click();
  return options;
}

/** Makes Chrome report a Mac to the page and to the extension scripts running in it. */
async function pretendMac(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    platform: 'MacIntel',
    userAgentMetadata: { brands: [], fullVersion: '130.0.0.0', platform: 'macOS', platformVersion: '14.0.0', architecture: 'arm', model: '', mobile: false },
  });
}

/** Runs `expression` in the isolated world the extension's scripts share on `page`, to stage conditions a test cannot cause from outside, such as a failing or slow storage call. */
async function inExtensionWorld(context: BrowserContext, page: Page, expression: string): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const worlds: { id: number; origin: string; auxData?: { type?: string } }[] = [];
  cdp.on('Runtime.executionContextCreated', ({ context: world }) => worlds.push(world));
  await cdp.send('Runtime.enable');
  const world = worlds.find((w) => w.auxData?.type === 'isolated' && w.origin.startsWith('chrome-extension://'));
  if (!world) throw new Error('extension world not found');
  const { exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, contextId: world.id });
  if (exceptionDetails) throw new Error(exceptionDetails.text);
  await cdp.detach();
}

test.describe('Data safety', () => {
  test('two tabs saving the same page at the same moment keep both strokes', async ({ context }) => {
    const tabA = await open(context, '/same-moment');
    const tabB = await open(context, '/same-moment');
    for (const tab of [tabA, tabB]) {
      // One clock reading for both tabs, and writes held back so both read the page before either writes.
      await inExtensionWorld(context, tab, `
        Date.now = () => 1700000000000;
        const area = chrome.storage.local;
        const set = area.set.bind(area);
        area.set = (items) => new Promise((r) => setTimeout(r, 5000)).then(() => set(items));
      `);
    }
    for (const [tab, y] of [[tabA, 200], [tabB, 300]] as const) {
      await tab.bringToFront();
      await openToolbar(tab, context);
      await pa(tab, '[data-tool="pen"]').click();
      await drawStroke(tab, [140, y], [300, y + 20]);
      await expect(pa(tab, '.pa-count-badge')).toHaveText('1');
    }

    await expect.poll(async () => (await storedIds(context, '/same-moment')).length, { timeout: 30000 }).toBe(2);
  });

  test('an edit whose save fails as the site changes route is saved once storage works again', async ({ context }) => {
    await writeStorage(context, pageData('/fail/a', [stroke('a')]));
    const page = await open(context, '/fail/a');
    await openToolbar(page, context);
    await inExtensionWorld(context, page, `
      const area = chrome.storage.local;
      const remove = area.remove.bind(area);
      let failed = false;
      area.remove = (keys) => (failed ? remove(keys) : ((failed = true), Promise.reject(new Error('IO error'))));
    `);

    await page.keyboard.press('Alt+Shift+X');
    await page.evaluate(() => history.pushState({}, '', '/fail/b'));
    await expect.poll(() => storedElementCount(context, '/fail/a'), { timeout: 5000 }).toBe(0);
  });

  test('drawings read for one route are not shown when the site changes route while the app loads', async ({ context }) => {
    await writeStorage(context, pageData('/boot/a', [stroke('a')]));
    const worker = context.serviceWorkers()[0];
    await worker.evaluate(() => {
      const scripting = chrome.scripting;
      const run = scripting.executeScript.bind(scripting);
      scripting.executeScript = ((injection: chrome.scripting.ScriptInjection<unknown[], unknown>) =>
        new Promise((r) => setTimeout(r, 1500)).then(() => run(injection))) as typeof scripting.executeScript;
    });

    const page = await context.newPage();
    await page.goto(`${server.origin}/boot/a`);
    await page.waitForTimeout(500);
    await page.evaluate(() => history.pushState({}, '', '/boot/b'));
    await page.waitForTimeout(2500);

    expect(await page.locator('#page-anchor-host').count(), 'the app is only shown for a route with drawings').toBe(0);
  });

  test('keeps a stroke when the tab is closed right after drawing it', async ({ context }) => {
    for (const attempt of [1, 2, 3]) {
      const page = await context.newPage();
      await page.goto(`${server.origin}/close-${attempt}`);
      await openToolbar(page, context);
      await pa(page, '[data-tool="pen"]').click();
      await drawStroke(page, [140, 200], [300, 220]);
      await expect(pa(page, '.pa-count-badge')).toHaveText('1');

      await page.close({ runBeforeUnload: true });
      await expect.poll(() => storedElementCount(context, `/close-${attempt}`), { timeout: 3000 }).toBe(1);
    }
  });

  test('a restored backup is not undone by a tab that has the page open', async ({ context, extensionId }) => {
    await writeStorage(context, pageData('/restore', [stroke('old')]));
    const page = await open(context, '/restore');
    await expect(pa(page, '.pa-count-badge')).toHaveText('1');

    const options = await openOptions(context, extensionId);
    await options.locator('#backup-file-input').setInputFiles({
      name: 'backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(pageData('/restore', [stroke('restored')], 5))),
    });
    await expect(options.locator('#import-status')).toHaveText('Backup restored successfully!');

    await page.waitForTimeout(1000);
    expect(await storedIds(context, '/restore')).toEqual(['restored']);
  });

  test('turning Smart Anchoring off in one tab settles, and the other tab follows', async ({ context }) => {
    await writeStorage(context, pageData('/anchoring', [stroke('a')]));
    const tabA = await open(context, '/anchoring');
    const tabB = await open(context, '/anchoring');
    await expect(pa(tabA, '.pa-count-badge')).toHaveText('1');
    await expect(pa(tabB, '.pa-count-badge')).toHaveText('1');

    await openToolbar(tabB, context);
    await pa(tabB, '[data-action="more"]').click();
    await pa(tabB, '[data-action="dom-anchor"]').click();
    await tabB.waitForTimeout(800);

    const versions = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const data = (await readStorage(context))[`${DATA_PREFIX}${server.origin}/anchoring`] as { updatedAt: number; domAnchoringEnabled?: boolean };
      expect(data.domAnchoringEnabled).toBe(false);
      versions.add(String(data.updatedAt));
      await tabB.waitForTimeout(150);
    }
    expect(versions.size).toBe(1);

    await tabA.bringToFront();
    await openToolbar(tabA, context);
    await pa(tabA, '[data-action="more"]').click();
    await expect(pa(tabA, '[data-action="dom-anchor"]')).toHaveAttribute('aria-checked', 'false');
  });

  test('a large backup made by the extension can be restored', async ({ context, extensionId }) => {
    test.setTimeout(120000);
    const points = Array.from({ length: 1000 }, (_, i) => ({ x: i + 0.123456, y: i * 2 + 0.654321 }));
    await writeStorage(context, pageData('/big', Array.from({ length: 70 }, (_, i) => stroke(`s${i}`, points))));

    const options = await openOptions(context, extensionId);
    const download = options.waitForEvent('download');
    await options.locator('#btn-export-backup').click();
    const file = await (await download).path();
    expect(fs.statSync(file).size).toBeGreaterThan(2_000_000);

    const worker = context.serviceWorkers()[0];
    await worker.evaluate(() => chrome.storage.local.clear());
    await options.locator('#backup-file-input').setInputFiles(file);
    await expect(options.locator('#import-status')).toHaveText('Backup restored successfully!', { timeout: 30000 });
    expect(await storedElementCount(context, '/big')).toBe(70);
  });

  test('undoing a clear after the site changes route does not put the drawings on the new route', async ({ context }) => {
    await writeStorage(context, pageData('/spa/a', [stroke('a')]));
    const page = await open(context, '/spa/a');
    await openToolbar(page, context);
    await page.keyboard.press('Alt+Shift+X');
    await expect(pa(page, '.pa-count-badge')).toBeHidden();
    await page.waitForTimeout(400);

    await page.evaluate(() => history.pushState({}, '', '/spa/b'));
    await page.waitForTimeout(300);
    const undo = pa(page, '.pa-toast-btn');
    if (await undo.isVisible()) await undo.click();
    await page.waitForTimeout(600);

    expect(await storedElementCount(context, '/spa/b')).toBe(0);
  });

  test('a note being typed when the site changes route is saved to the route it was started on', async ({ context }) => {
    const page = await open(context, '/notes/a');
    await openToolbar(page, context);
    await pa(page, '[data-tool="text"]').click();
    await page.mouse.click(200, 300);
    const textarea = pa(page, '.pa-text-textarea');
    await textarea.fill('Started on the first route');

    await page.evaluate(() => history.pushState({}, '', '/notes/b'));
    await page.waitForTimeout(300);
    if (await textarea.isVisible()) await textarea.press('Enter');
    await page.waitForTimeout(600);

    expect(await storedElementCount(context, '/notes/b')).toBe(0);
    expect(await storedElementCount(context, '/notes/a')).toBe(1);
  });

  test('Enter on the focused Cancel button of Capture area cancels instead of capturing the whole screen', async ({ context }) => {
    const page = await open(context, '/area');
    await openToolbar(page, context);
    await pa(page, '[data-action="more"]').click();
    await pa(page, '[data-action="capture-area"]').click();
    await expect(pa(page, '.pa-area-hint')).toBeVisible();

    await pa(page, '[data-action="area-close"]').focus();
    await page.keyboard.press('Enter');
    await expect(pa(page, '.pa-area')).toHaveCount(0);
  });

  test('on a Mac, a shortcut recorded with Control stays on Control after a reload', async ({ context, extensionId }) => {
    const options = await context.newPage();
    await pretendMac(context, options);
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    const pen = options.locator('.pa-key-badge[data-shortcut-id="tool-pen"]');
    await pen.click();
    await options.keyboard.press('Control+m');
    await expect(pen).toHaveText(/Ctrl.*M/);

    await options.waitForTimeout(500);
    await options.reload();
    await expect(pen).toHaveText(/Ctrl.*M/);
    const shortcuts = ((await readStorage(context))[SETTINGS_KEY] as { shortcuts: Record<string, string> }).shortcuts;

    const page = await context.newPage();
    await pretendMac(context, page);
    await open(context, '/mac', page);
    await openToolbar(page, context);
    await pa(page, '[data-tool="highlighter"]').click();
    await page.keyboard.press('Meta+m');
    await expect(pa(page, '[data-tool="pen"]'), `stored as ${shortcuts['tool-pen']}`).not.toHaveClass(/active/);
    await page.keyboard.press('Control+m');
    await expect(pa(page, '[data-tool="pen"]')).toHaveClass(/active/);
  });
});
