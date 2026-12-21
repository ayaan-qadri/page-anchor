import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { initOptions } from '../entrypoints/options/options';
import { settingsFromStored } from '../src/core/storage';

type Store = Record<string, unknown>;

function makeArea(store: Store) {
  return {
    get: vi.fn((key: string | null) => {
      if (typeof key === 'string') return Promise.resolve({ [key]: store[key] });
      return Promise.resolve({ ...store });
    }),
    set: vi.fn((data: Store) => {
      Object.assign(store, data);
      return Promise.resolve();
    }),
    remove: vi.fn((keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
      return Promise.resolve();
    }),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 30));

function savedSettings(store: Store): Record<string, unknown> {
  return (store['page_anchor_settings'] ?? {}) as Record<string, unknown>;
}

function badgeFor(id: string): HTMLButtonElement {
  return document.querySelector(`.pa-key-badge[data-shortcut-id="${id}"]`) as HTMLButtonElement;
}

function pressKey(init: KeyboardEventInit) {
  window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
}

describe('Options Page: Configuration, Shortcuts Recorder, Persistence, & Backups', () => {
  let mockSyncStore: Store;
  let mockLocalStore: Store;
  let mockChrome: { runtime: { openOptionsPage: ReturnType<typeof vi.fn> }; storage: { sync: ReturnType<typeof makeArea>; local: ReturnType<typeof makeArea> } };

  beforeEach(() => {
    mockSyncStore = {};
    mockLocalStore = {};

    let html = fs.readFileSync(path.resolve(__dirname, '../entrypoints/options/index.html'), 'utf-8');
    html = html.replace(/<link[^>]*>/gi, '').replace(/<script[^>]*>.*?<\/script>/gi, '');
    document.body.innerHTML = html;

    mockChrome = {
      runtime: { openOptionsPage: vi.fn() },
      storage: { sync: makeArea(mockSyncStore), local: makeArea(mockLocalStore) },
    };

    vi.stubGlobal('chrome', mockChrome);
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    URL.createObjectURL = vi.fn().mockReturnValue('blob:mock-url');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('navigates tabs using click and ARIA keyboard patterns (ArrowRight, ArrowLeft, Home, End)', async () => {
    await initOptions();

    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.pa-tab-btn'));
    expect(tabs.length).toBeGreaterThanOrEqual(3);

    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(tabs[tabs.length - 1].getAttribute('aria-selected')).toBe('true');

    tabs[tabs.length - 1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('records a new keystroke shortcut and binds it to configuration', async () => {
    await initOptions();

    const badge = document.querySelector('.pa-key-badge') as HTMLButtonElement;
    expect(badge).not.toBeNull();

    badge.click();
    expect(badge.classList.contains('recording')).toBe(true);
    expect(badge.textContent).toBe('Press keys...');

    pressKey({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true });

    expect(badge.classList.contains('recording')).toBe(false);
    expect(badge.textContent?.toLowerCase()).toContain('k');
  });

  it('cancels shortcut recording when Escape key is pressed', async () => {
    await initOptions();

    const badge = document.querySelector('.pa-key-badge') as HTMLButtonElement;
    const initialText = badge.textContent;

    badge.click();
    expect(badge.classList.contains('recording')).toBe(true);

    pressKey({ key: 'Escape' });
    expect(badge.classList.contains('recording')).toBe(false);
    expect(badge.textContent).toBe(initialText);
  });

  it('detects browser shortcut conflict and flags warning styling', async () => {
    await initOptions();

    const badge = document.querySelector('.pa-key-badge') as HTMLButtonElement;
    badge.click();
    pressKey({ key: 't', code: 'KeyT', ctrlKey: true });

    expect(badge.dataset.conflict).toBe('true');
    expect(badge.title).toContain('conflicts with');
  });

  it('refuses a key already bound to another action and explains why inline', async () => {
    await initOptions();

    const pen = badgeFor('tool-pen');
    const before = pen.textContent;
    pen.click();
    pressKey({ key: 'h', code: 'KeyH' });

    expect(pen.textContent).toBe(before);
    expect(pen.classList.contains('recording')).toBe(false);
    const error = document.getElementById('shortcut-error-tool-pen') as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe('Already used by Highlighter.');
    expect(pen.getAttribute('aria-describedby')).toBe(error.id);

    pen.click();
    expect(error.hidden).toBe(true);
    pressKey({ key: 'q', code: 'KeyQ' });
    expect(pen.textContent).toBe('Q');
    expect(error.hidden).toBe(true);
  });

  it('refuses to save shortcuts while two actions share one, but still saves other settings', async () => {
    mockLocalStore['page_anchor_settings'] = { shortcuts: { 'tool-pen': 'h' } };
    await initOptions();

    const error = document.getElementById('shortcut-error-tool-pen') as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe('Also used by Highlighter.');

    badgeFor('tool-eraser').click();
    pressKey({ key: 'q', code: 'KeyQ' });
    await flush();
    expect((savedSettings(mockLocalStore).shortcuts as Record<string, string>)['tool-eraser']).toBeUndefined();

    const strokeSimplification = document.getElementById('pref-stroke-simplification') as HTMLInputElement;
    strokeSimplification.checked = false;
    strokeSimplification.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(savedSettings(mockLocalStore).strokeSimplification).toBe(false);
    expect(document.getElementById('save-status')?.dataset.state).toBe('saved');
  });

  it('groups shortcuts into cards and shows each key as its own keycap', async () => {
    await initOptions();

    const groups = Array.from(document.querySelectorAll('#shortcuts-container .pa-group-label')).map((el) => el.textContent);
    expect(groups).toEqual(['Toolbar', 'Tools', 'Editing']);
    expect(document.querySelectorAll('.pa-key-badge')).toHaveLength(17);

    const toggle = badgeFor('toggle-active');
    expect(Array.from(toggle.querySelectorAll('kbd.pa-keycap')).map((k) => k.textContent)).toEqual(['Alt', 'Shift', 'D']);
    expect(toggle.textContent).toBe('Alt + Shift + D');
  });

  it('saves a recorded shortcut without a separate save step', async () => {
    await initOptions();
    expect(document.getElementById('btn-save')).toBeNull();

    badgeFor('tool-pen').click();
    pressKey({ key: 'q', code: 'KeyQ' });
    await flush();

    expect((savedSettings(mockLocalStore).shortcuts as Record<string, string>)['tool-pen']).toBe('q');
    expect(document.getElementById('save-status')?.textContent).toBe('Saved');
  });

  it('cancels the first recording when a second one starts', async () => {
    await initOptions();

    const first = badgeFor('toggle-active');
    const second = badgeFor('tool-pen');
    const firstText = first.textContent;

    first.click();
    second.click();

    expect(first.textContent).toBe(firstText);
    expect(first.classList.contains('recording')).toBe(false);
    expect(second.classList.contains('recording')).toBe(true);

    pressKey({ key: 'q', code: 'KeyQ' });
    expect(second.textContent).toBe('Q');
    expect(first.textContent).toBe(firstText);
  });

  it('stops recording when switching tabs', async () => {
    await initOptions();

    const pen = badgeFor('tool-pen');
    const before = pen.textContent;
    pen.click();
    (document.getElementById('tab-btn-persistence') as HTMLButtonElement).click();

    expect(pen.classList.contains('recording')).toBe(false);
    expect(pen.textContent).toBe(before);
    pressKey({ key: 'q', code: 'KeyQ' });
    expect(pen.textContent).toBe(before);
  });

  it('stops recording when shortcuts are reset', async () => {
    await initOptions();

    badgeFor('tool-pen').click();
    (document.getElementById('btn-reset-shortcuts') as HTMLButtonElement).click();

    const pen = badgeFor('tool-pen');
    expect(pen.classList.contains('recording')).toBe(false);
    pressKey({ key: 'q', code: 'KeyQ' });
    expect(pen.textContent).toBe('P');
    expect(document.querySelector('.pa-key-badge.recording')).toBeNull();
  });

  it('updates persistence form settings and saves them', async () => {
    await initOptions();

    const urlMatchMode = document.getElementById('pref-url-match-mode') as HTMLSelectElement;
    urlMatchMode.value = 'domain';
    urlMatchMode.dispatchEvent(new Event('change'));

    const orphanMode = document.getElementById('pref-orphan-mode') as HTMLSelectElement;
    orphanMode.value = 'dimmed';
    orphanMode.dispatchEvent(new Event('change'));

    const strokeSimplification = document.getElementById('pref-stroke-simplification') as HTMLInputElement;
    strokeSimplification.checked = false;
    strokeSimplification.dispatchEvent(new Event('change'));
    await flush();

    expect(mockChrome.storage.local.set).toHaveBeenCalled();
    const saved = savedSettings(mockLocalStore);
    expect(saved.urlMatchMode).toBe('domain');
    expect(saved.orphanedAnchorMode).toBe('dimmed');
    expect(saved.strokeSimplification).toBe(false);
    expect('isToolbarOpen' in saved).toBe(false);
  });

  it('no longer offers a setting to open the toolbar on page load', async () => {
    await initOptions();
    expect(document.getElementById('pref-toolbar-open')).toBeNull();
  });

  it('saves only the edited keys, keeping changes made in other tabs meanwhile', async () => {
    mockLocalStore['page_anchor_settings'] = { defaultStrokeColor: '#111111', toolbarPosition: { x: 1, y: 2 } };
    await initOptions();

    mockLocalStore['page_anchor_settings'] = {
      defaultStrokeColor: '#222222',
      toolbarPosition: { x: 50, y: 60 },
      areAnnotationsVisible: false,
    };

    const strokeSimplification = document.getElementById('pref-stroke-simplification') as HTMLInputElement;
    strokeSimplification.checked = false;
    strokeSimplification.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    const saved = savedSettings(mockLocalStore);
    expect(saved.strokeSimplification).toBe(false);
    expect(saved.defaultStrokeColor).toBe('#222222');
    expect(saved.toolbarPosition).toEqual({ x: 50, y: 60 });
    expect(saved.areAnnotationsVisible).toBe(false);
  });

  it('resets shortcuts at once without a confirm dialog, and Undo brings the old ones back', async () => {
    mockLocalStore['page_anchor_settings'] = { shortcuts: { 'tool-pen': 'k' } };
    await initOptions();

    (document.getElementById('btn-reset-shortcuts') as HTMLButtonElement).click();
    await flush();
    expect(globalThis.confirm).not.toHaveBeenCalled();
    expect(settingsFromStored(savedSettings(mockLocalStore)).shortcuts['tool-pen']).toBe('p');
    expect(badgeFor('tool-pen').textContent).toBe('P');

    (document.querySelector('.pa-toast-btn') as HTMLButtonElement).click();
    await flush();
    expect(settingsFromStored(savedSettings(mockLocalStore)).shortcuts['tool-pen']).toBe('k');
    expect(badgeFor('tool-pen').textContent).toBe('K');
  });

  it('removes a saved page without a confirm dialog and keeps it if Undo is pressed', async () => {
    const page = { url: 'https://example.com/a', normalizedUrl: 'example.com/a', pageTitle: 'A', updatedAt: 1, elements: [{ id: 'x' }] };
    mockLocalStore['page_anchor_data:example.com/a'] = page;
    await initOptions();
    vi.useFakeTimers();

    (document.querySelector('.pa-btn-danger') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(50);
    expect(globalThis.confirm).not.toHaveBeenCalled();
    expect(document.querySelector('.pa-btn-danger')).toBeNull();
    expect(mockLocalStore['page_anchor_data:example.com/a']).toBeDefined();

    (document.querySelector('.pa-toast-btn') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(7000);
    expect(mockLocalStore['page_anchor_data:example.com/a']).toBeDefined();
    expect(document.querySelector('.pa-btn-danger')).not.toBeNull();

    (document.querySelector('.pa-btn-danger') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(7000);
    expect(mockLocalStore['page_anchor_data:example.com/a']).toBeUndefined();
  });

  it('handles JSON backup export and import file reader flow', async () => {
    await initOptions();

    (document.getElementById('btn-export-backup') as HTMLButtonElement).click();
    await flush();

    expect(URL.createObjectURL).toHaveBeenCalled();

    const fileInput = document.getElementById('backup-file-input') as HTMLInputElement;
    const mockFile = new File(
      [JSON.stringify({ page_anchor_settings: { defaultStrokeColor: '#abcdef' } })],
      'page-anchor-backup.json',
      { type: 'application/json' }
    );

    Object.defineProperty(fileInput, 'files', { value: [mockFile], writable: true });

    fileInput.dispatchEvent(new Event('change'));
    await flush();

    const status = document.getElementById('import-status') as HTMLElement;
    expect(status.textContent).toBe('Backup restored successfully!');
  });

  it('clears the file picker after an import so the same file can be picked again', async () => {
    await initOptions();

    const fileInput = document.getElementById('backup-file-input') as HTMLInputElement;
    const file = new File([JSON.stringify({ page_anchor_settings: {} })], 'b.json', { type: 'application/json' });
    Object.defineProperty(fileInput, 'files', { value: [file], writable: true });
    const valueSetter = vi.fn();
    Object.defineProperty(fileInput, 'value', { get: () => '', set: valueSetter, configurable: true });

    fileInput.dispatchEvent(new Event('change'));
    await flush();

    expect(valueSetter).toHaveBeenCalledWith('');
  });

  it('keeps the download link attached and its URL alive until the download has started', async () => {
    await initOptions();
    vi.useFakeTimers();

    let attachedOnClick = false;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      attachedOnClick = this.isConnected;
    });

    (document.getElementById('btn-export-backup') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);

    expect(clickSpy).toHaveBeenCalled();
    expect(attachedOnClick).toBe(true);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1500);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
    expect(document.querySelector('a[download]')).toBeNull();
    clickSpy.mockRestore();
  });

  it('renders saved-page titles and URLs as text, not injected markup', async () => {
    const url = 'https://example.com/a';
    mockLocalStore[`page_anchor_data:${url}`] = { url, normalizedUrl: url, pageTitle: 'x', updatedAt: Date.now(), elements: [] };
    mockLocalStore['page_anchor_index'] = {
      [url]: {
        normalizedUrl: url,
        url,
        pageTitle: '<img src=x onerror="globalThis.pwned=true">',
        updatedAt: Date.now(),
        elementCount: 2,
      },
    };

    await initOptions();

    const list = document.getElementById('saved-pages-list') as HTMLElement;
    expect(list.querySelector('img')).toBeNull();
    expect(Reflect.get(globalThis, 'pwned')).toBeUndefined();

    const titleEl = list.querySelector('.pa-saved-title') as HTMLElement;
    expect(titleEl.textContent).toBe('<img src=x onerror="globalThis.pwned=true">');
  });

  it('does not render a stored non-http(s) URL as a clickable link', async () => {
    const key = 'https://evil.test/';
    mockLocalStore[`page_anchor_data:${key}`] = { url: key, normalizedUrl: key, pageTitle: 'x', updatedAt: Date.now(), elements: [] };
    mockLocalStore['page_anchor_index'] = {
      [key]: {
        normalizedUrl: key,
        url: 'javascript:alert(document.domain)',
        pageTitle: 'Hostile backup entry',
        updatedAt: Date.now(),
        elementCount: 1,
      },
    };

    await initOptions();

    const list = document.getElementById('saved-pages-list') as HTMLElement;
    expect(list.querySelector('a.pa-saved-url')).toBeNull();

    const urlEl = list.querySelector('.pa-saved-url') as HTMLElement;
    expect(urlEl.tagName).toBe('SPAN');
    expect(urlEl.getAttribute('href')).toBeNull();
    expect(urlEl.textContent).toBe('javascript:alert(document.domain)');
  });
});

describe('Options Page: access to websites', () => {
  let store: Store;
  let granted: Set<string>;
  let storageListener: ((changes: Record<string, { newValue?: unknown }>) => void) | undefined;
  let permissionListeners: Array<() => void>;
  let answerRequest: boolean;
  let mockChrome: Record<string, unknown> & { permissions: Record<string, unknown> & { request: ReturnType<typeof vi.fn> } };

  const notice = () => document.getElementById('site-access-notice') as HTMLElement;
  const byId = (id: string) => document.getElementById(id) as HTMLElement;
  const toastText = () => document.querySelector('.pa-toast span')?.textContent ?? '';
  const permissionsChanged = async () => {
    permissionListeners.forEach((fn) => fn());
    await flush();
  };
  /** What the background does when the toolbar's Set up button is pressed. */
  const toolbarAsksFor = async (url: string) => {
    store.site_access_request = { url };
    storageListener?.({ site_access_request: { newValue: { url } } });
    await flush();
  };

  beforeEach(() => {
    store = {};
    granted = new Set();
    permissionListeners = [];
    answerRequest = true;
    let html = fs.readFileSync(path.resolve(__dirname, '../entrypoints/options/index.html'), 'utf-8');
    html = html.replace(/<link[^>]*>/gi, '').replace(/<script[^>]*>.*?<\/script>/gi, '');
    document.body.innerHTML = html;

    mockChrome = {
      runtime: { openOptionsPage: vi.fn() },
      storage: {
        sync: makeArea({}),
        local: makeArea(store),
        onChanged: { addListener: vi.fn((fn) => (storageListener = fn)) },
      },
      permissions: {
        contains: vi.fn(async ({ origins }: { origins: string[] }) => granted.has('<all_urls>') || origins.every((o) => granted.has(o))),
        request: vi.fn(async ({ origins }: { origins: string[] }) => {
          if (answerRequest) origins.forEach((o) => granted.add(o));
          return answerRequest;
        }),
        onAdded: { addListener: vi.fn((fn) => permissionListeners.push(fn)) },
        onRemoved: { addListener: vi.fn((fn) => permissionListeners.push(fn)) },
      },
    };
    vi.stubGlobal('chrome', mockChrome);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('shows nothing extra and says "All websites" when access is granted', async () => {
    granted.add('<all_urls>');
    await initOptions();
    await flush();
    expect(notice().hidden).toBe(true);
    expect(byId('site-access-status').textContent).toBe('All websites');
    expect(byId('btn-allow-all-sites-row').hidden).toBe(true);
  });

  it('asks for every website, explains why, and allowing it says so and moves focus out of the closed notice', async () => {
    await initOptions();
    await flush();
    expect(notice().hidden).toBe(false);
    expect(byId('site-access-title').textContent).toBe('Let Page Anchor work on every website');
    expect(byId('site-access-desc').textContent).toContain('nothing is sent anywhere');
    expect(byId('btn-keep-limited').hidden).toBe(false);
    expect(byId('btn-allow-one-site').hidden).toBe(true);
    expect(byId('btn-not-now').hidden).toBe(true);
    expect(byId('site-access-status').textContent).toBe('Limited');
    expect(byId('btn-allow-all-sites-row').hidden).toBe(false);

    byId('btn-allow-all-sites').focus();
    byId('btn-allow-all-sites').click();
    await flush();
    expect(mockChrome.permissions.request).toHaveBeenCalledWith({ origins: ['<all_urls>'] });
    expect(notice().hidden).toBe(true);
    expect(document.activeElement?.id).toBe('main-settings-content');
    expect(toastText()).toBe('Access allowed. Your drawings will reappear on their own.');
    expect(byId('site-access-status').textContent).toBe('All websites');
  });

  it('keeps the notice and says so when the browser prompt is refused', async () => {
    answerRequest = false;
    await initOptions();
    await flush();
    byId('btn-allow-all-sites').click();
    await flush();
    expect(notice().hidden).toBe(false);
    expect(toastText()).toBe("Access wasn't allowed");
  });

  it('remembers "Keep it limited", and Undo asks again', async () => {
    await initOptions();
    await flush();
    byId('btn-keep-limited').click();
    await flush();
    expect(store.site_access_choice).toBe('limited');
    expect(notice().hidden).toBe(true);
    expect(toastText()).toBe('Kept limited. You can change this in Drawings & pages.');
    expect(byId('site-access-status').textContent).toBe('Limited');

    (document.querySelector('.pa-toast-btn') as HTMLButtonElement).click();
    await flush();
    expect(store.site_access_choice).toBeUndefined();
    expect(notice().hidden).toBe(false);
  });

  it('a later visit after keeping it limited shows no notice, but the row still offers every website', async () => {
    store.site_access_choice = 'limited';
    await initOptions();
    await flush();
    expect(notice().hidden).toBe(true);
    byId('btn-allow-all-sites-row').click();
    await flush();
    expect(mockChrome.permissions.request).toHaveBeenCalledWith({ origins: ['<all_urls>'] });
    expect(byId('site-access-status').textContent).toBe('All websites');
  });

  it('opened from the toolbar, asks about that one site, focuses the question, and "Only" allows just that site', async () => {
    store.site_access_choice = 'limited';
    store.site_access_request = { url: 'https://docs.example.com/guide?x=1' };
    await initOptions();
    await flush();
    expect(store.site_access_request).toBeUndefined();
    expect(notice().hidden).toBe(false);
    expect(document.activeElement).toBe(notice());
    expect(byId('site-access-title').textContent).toBe('Allow Page Anchor on docs.example.com?');
    expect(byId('btn-allow-one-site').textContent).toBe('Only docs.example.com');
    expect(byId('btn-keep-limited').hidden).toBe(true);
    expect(byId('btn-not-now').hidden).toBe(false);

    byId('btn-allow-one-site').click();
    await flush();
    expect(mockChrome.permissions.request).toHaveBeenCalledWith({ origins: ['https://docs.example.com/*'] });
    expect(notice().hidden).toBe(true);
    expect(toastText()).toBe('Access allowed on docs.example.com');
    expect(store.site_access_choice).toBe('limited');
  });

  it('a request arriving while settings are already open switches the notice to that site', async () => {
    await initOptions();
    await flush();
    expect(byId('site-access-title').textContent).toBe('Let Page Anchor work on every website');
    await toolbarAsksFor('https://news.example.org/');
    expect(byId('site-access-title').textContent).toBe('Allow Page Anchor on news.example.org?');
    expect(document.activeElement).toBe(notice());
  });

  it('"Not now" closes the question for this visit only', async () => {
    store.site_access_request = { url: 'https://docs.example.com/' };
    await initOptions();
    await flush();
    byId('btn-not-now').click();
    await flush();
    expect(notice().hidden).toBe(true);
    await toolbarAsksFor('https://docs.example.com/');
    expect(notice().hidden).toBe(false);
  });

  it('ignores a request for a page that is not a website, and one for a site that already has access', async () => {
    store.site_access_choice = 'limited';
    granted.add('https://ok.example/*');
    store.site_access_request = { url: 'file:///C:/notes.html' };
    await initOptions();
    await flush();
    expect(notice().hidden).toBe(true);
    await toolbarAsksFor('https://ok.example/page');
    expect(notice().hidden).toBe(true);
  });

  it('follows access granted or removed elsewhere, such as the browser add-ons page', async () => {
    await initOptions();
    await flush();
    granted.add('<all_urls>');
    await permissionsChanged();
    expect(notice().hidden).toBe(true);
    granted.clear();
    await permissionsChanged();
    expect(notice().hidden).toBe(false);
  });
});
