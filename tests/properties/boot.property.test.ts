import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import backgroundDefinition from '../../entrypoints/background';
import bootDefinition from '../../entrypoints/content';
import { takeBootHandoff } from '../../src/core/boot-handoff';
import { getPageStorageKey } from '../../src/core/page-key';

type Listener = (msg: unknown, sender: unknown, sendResponse: (r?: unknown) => void) => boolean;

const ctx = {} as import('wxt/utils/content-script-context').ContentScriptContext;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stroke = (id: string) => ({ id, type: 'pen', points: [{ x: 1, y: 1 }], strokeColor: '#000', strokeWidth: 2, opacity: 1, createdAt: 0, bbox: { minX: 0, minY: 0, maxX: 2, maxY: 2 } });

describe('boot script properties (31ff75a, ab6fd65)', () => {
  let store: Record<string, unknown>;
  let listeners: Set<Listener>;
  let sendMessage: ReturnType<typeof vi.fn>;
  let reads: number;
  const home = window.location.href;

  const appLoads = () => sendMessage.mock.calls.filter(([m]) => (m as { type?: string }).type === 'PAGE_ANCHOR_LOAD_APP').length;

  async function boot() {
    bootDefinition.main(ctx);
    await wait(10);
  }

  function shutdown() {
    document.dispatchEvent(new CustomEvent('page-anchor:takeover'));
    takeBootHandoff();
    delete (globalThis as { __pageAnchorBooted?: boolean }).__pageAnchorBooted;
  }

  beforeEach(() => {
    store = {};
    listeners = new Set();
    reads = 0;
    sendMessage = vi.fn(async (msg: { type?: string }) => (msg.type === 'PAGE_ANCHOR_LOAD_APP' ? { ok: true } : undefined));
    (globalThis as any).chrome = {
      runtime: { id: 'test', sendMessage, onMessage: { addListener: (fn: Listener) => listeners.add(fn), removeListener: (fn: Listener) => listeners.delete(fn) } },
      storage: { local: { get: vi.fn(async (key: string) => (reads++, { [key]: store[key] })) } },
    };
  });

  afterEach(() => {
    shutdown();
    history.replaceState(null, '', home);
    delete (globalThis as any).chrome;
    vi.useRealTimers();
  });

  const keystroke = fc.record({
    key: fc.constantFrom('d', 't', 'p', 'x', 'k', 'Enter'),
    altKey: fc.boolean(),
    shiftKey: fc.boolean(),
    ctrlKey: fc.boolean(),
  });

  it('on a page without drawings, the app loads only for a toggle shortcut and every other key is left to the page', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(keystroke, { maxLength: 12 }), async (keys) => {
        sendMessage.mockClear();
        await boot();
        try {
          let toggled = false;
          for (const k of keys) {
            const code = k.key.length === 1 ? `Key${k.key.toUpperCase()}` : k.key;
            const e = new KeyboardEvent('keydown', { ...k, code, bubbles: true, cancelable: true });
            window.dispatchEvent(e);
            const isToggle = k.altKey && k.shiftKey && !k.ctrlKey && (k.key === 'd' || k.key === 't');
            expect(e.defaultPrevented).toBe(isToggle && !toggled);
            toggled ||= isToggle;
            await wait(0);
          }
          expect(appLoads()).toBe(toggled ? 1 : 0);
        } finally {
          shutdown();
        }
      }),
      { numRuns: 60 }
    );
  }, 60_000);

  it('an idle page does no work at all, however long it stays open', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3600 * 1000 }), async (idle) => {
        vi.useFakeTimers();
        bootDefinition.main(ctx);
        await vi.advanceTimersByTimeAsync(10);
        try {
          const readsBefore = reads;
          await vi.advanceTimersByTimeAsync(idle);
          expect(reads).toBe(readsBefore);
          expect(appLoads()).toBe(0);
        } finally {
          vi.useRealTimers();
          shutdown();
        }
      }),
      { numRuns: 40 }
    );
  }, 60_000);

  it('after any in-page navigation, the app loads exactly when the page the tab ends on has drawings', async () => {
    const routes = ['#/a', '#/b', '#/c', '#plain'];
    await fc.assert(
      fc.asyncProperty(fc.subarray(routes), fc.array(fc.constantFrom(...routes), { minLength: 1, maxLength: 5 }), fc.constantFrom('hash', 'pop', 'notice'), async (withDrawings, path, how) => {
        for (const k of Object.keys(store)) delete store[k];
        sendMessage.mockClear();
        for (const r of withDrawings) store[getPageStorageKey(home.split('#')[0] + r, 'clean')] = { url: home + r, elements: [stroke(r)] };
        history.replaceState(null, '', home.split('#')[0] + '#/start');
        await boot();
        try {
          for (const r of path) {
            history.pushState(null, '', home.split('#')[0] + r);
            if (how === 'hash') window.dispatchEvent(new Event('hashchange'));
            else if (how === 'pop') window.dispatchEvent(new Event('popstate'));
            else for (const fn of [...listeners]) fn({ type: 'PAGE_ANCHOR_URL_CHANGED' }, {}, () => {});
            await wait(5);
            if (appLoads() > 0) break;
          }
          await wait(10);
          // The first route with drawings reached loads the app; the app then follows the tab itself.
          const firstWithDrawings = path.findIndex((r) => getPageStorageKey(home.split('#')[0] + r, 'clean') in store);
          expect(appLoads()).toBe(firstWithDrawings >= 0 ? 1 : 0);
        } finally {
          shutdown();
        }
      }),
      { numRuns: 40 }
    );
  }, 60_000);

  it('a storage notice loads the app only when it names this page and the page now has drawings', async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray(['this', 'other', 'settings'] as const), fc.boolean(), async (named, hasDrawings) => {
        for (const k of Object.keys(store)) delete store[k];
        sendMessage.mockClear();
        await boot();
        try {
          const thisKey = getPageStorageKey(window.location.href, 'clean');
          if (hasDrawings) store[thisKey] = { url: window.location.href, elements: [stroke('n')] };
          const keys = named.map((n) => (n === 'this' ? thisKey : n === 'other' ? 'page_anchor_data:https://elsewhere.test/' : 'page_anchor_settings'));
          for (const fn of [...listeners]) fn({ type: 'PAGE_ANCHOR_STORAGE_CHANGED', keys }, {}, () => {});
          await wait(10);
          expect(appLoads()).toBe(hasDrawings && (named.includes('this') || named.includes('settings')) ? 1 : 0);
        } finally {
          shutdown();
        }
      }),
      { numRuns: 40 }
    );
  }, 60_000);
});

describe('icon click properties (d84e298)', () => {
  let toggles: number[];
  let injections: number[];
  let actionClick: ((tab?: { id?: number }) => Promise<void>) | undefined;

  function install(hasScript: boolean, injectWorks: boolean, appearsAfterInject: boolean) {
    toggles = [];
    injections = [];
    let scriptReady = hasScript;
    (globalThis as any).chrome = {
      action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}), setTitle: vi.fn(async () => {}), onClicked: { addListener: (fn: typeof actionClick) => (actionClick = fn) } },
      storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) }, onChanged: { addListener: vi.fn() } },
      permissions: { contains: vi.fn(async () => true), onAdded: { addListener: vi.fn() }, onRemoved: { addListener: vi.fn() } },
      scripting: {
        executeScript: vi.fn(async ({ target }: { target: { tabId: number } }) => {
          injections.push(target.tabId);
          if (!injectWorks) throw new Error('Cannot access contents of the page');
          scriptReady = appearsAfterInject;
          return [{ result: true }];
        }),
      },
      tabs: {
        query: vi.fn(async () => [{ id: 7, active: true }]),
        sendMessage: vi.fn(async (tabId: number) => {
          if (!scriptReady) throw new Error('Could not establish connection. Receiving end does not exist.');
          toggles.push(tabId);
          return { active: true };
        }),
      },
      commands: { onCommand: { addListener: vi.fn() } },
      runtime: { getManifest: vi.fn(() => ({ action: {} })), openOptionsPage: vi.fn(), onMessage: { addListener: vi.fn() }, onInstalled: { addListener: vi.fn() } },
    };
  }

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('a click opens the toolbar in that tab, injecting first only when the page was opened before the extension', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.option(fc.integer({ min: 1, max: 99 }), { nil: undefined }), async (hasScript, injectWorks, appears, tabId) => {
        install(hasScript, injectWorks, appears);
        backgroundDefinition.main();
        await actionClick!(tabId === undefined ? undefined : { id: tabId });
        await wait(150);
        const tab = tabId ?? 7;
        if (hasScript) {
          expect(toggles).toEqual([tab]);
          expect(injections).toEqual([]);
        } else {
          expect(injections).toEqual([tab]);
          expect(toggles).toEqual(injectWorks && appears ? [tab] : []);
        }
      }),
      { numRuns: 30 }
    );
  }, 60_000);
});
