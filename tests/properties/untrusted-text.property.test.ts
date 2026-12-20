import * as fc from 'fast-check';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initOptions } from '../../entrypoints/options/options';
import { buildTooltip, setIconWithTooltip } from '../../src/ui/dom';

/** Text an attacker controls: page titles, URLs and labels, often shaped like markup. */
const hostile = fc.oneof(
  fc.string(),
  fc.constantFrom('<img src=x onerror="globalThis.pwned=true">', '<script>globalThis.pwned=true</script>', '<b>bold</b>', '&lt;b&gt;', '"><svg onload=alert(1)>', '<a href="javascript:alert(1)">x</a>'),
  fc.tuple(fc.string(), fc.constantFrom('<i>', '</div>', '<!--', '<style>')).map(([a, b]) => a + b + a)
);

const anyUrl = fc.oneof(
  fc.webUrl(),
  fc.constantFrom('javascript:alert(document.domain)', 'data:text/html,<script>alert(1)</script>', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'vbscript:x', 'file:///etc/passwd', '//evil.test/x', '/relative'),
  hostile
);

function opensAsWebPage(url: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

describe('label properties (122a050)', () => {
  it('a tooltip shows any label and shortcut as text and builds no markup from them', async () => {
    await fc.assert(
      fc.property(hostile, fc.oneof(fc.constant(''), hostile), (label, shortcut) => {
        const tip = buildTooltip(label, shortcut);
        expect(tip.textContent).toBe(shortcut ? `${label} ${shortcut}` : label);
        expect([...tip.querySelectorAll('*')].map((el) => el.tagName)).toEqual(shortcut ? ['KBD'] : []);
      })
    );
  });

  it('a button keeps its bundled icon and shows any label as text', async () => {
    await fc.assert(
      fc.property(hostile, hostile, (label, shortcut) => {
        const button = document.createElement('button');
        setIconWithTooltip(button, '<svg viewBox="0 0 1 1"><path d="M0 0"></path></svg>', label, shortcut);
        const tags = [...button.querySelectorAll('*')].map((el) => el.tagName.toUpperCase());
        expect(tags).toEqual(['SVG', 'PATH', 'SPAN', ...(shortcut ? ['KBD'] : [])]);
        expect(button.querySelector('.pa-tooltip')!.textContent).toBe(shortcut ? `${label} ${shortcut}` : label);
      })
    );
  });
});

describe('saved pages list properties (122a050, 546961a)', () => {
  let store: Record<string, unknown>;

  beforeEach(() => {
    store = {};
    let html = fs.readFileSync(path.resolve(__dirname, '../../entrypoints/options/index.html'), 'utf-8');
    html = html.replace(/<link[^>]*>/gi, '').replace(/<script[^>]*>.*?<\/script>/gi, '');
    document.body.innerHTML = html;
    const area = {
      get: vi.fn(async (key: string | null) => (typeof key === 'string' ? { [key]: store[key] } : { ...store })),
      set: vi.fn(async (data: Record<string, unknown>) => void Object.assign(store, data)),
      remove: vi.fn(async () => {}),
    };
    vi.stubGlobal('chrome', { runtime: { openOptionsPage: vi.fn() }, storage: { sync: area, local: area } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('any stored title and URL render as text, and only an http(s) URL becomes a link', async () => {
    await fc.assert(
      fc.asyncProperty(hostile, anyUrl, async (pageTitle, url) => {
        const key = 'https://example.com/saved';
        for (const k of Object.keys(store)) delete store[k];
        store[`page_anchor_data:${key}`] = { url, normalizedUrl: key, pageTitle, updatedAt: 1, elements: [] };
        store.page_anchor_index = { [key]: { normalizedUrl: key, url, pageTitle, updatedAt: 1, elementCount: 1 } };

        await initOptions();

        const list = document.getElementById('saved-pages-list')!;
        expect(list.querySelector('script, img, style, svg:not([data-lucide]) [onload], b, i')).toBeNull();
        expect(Reflect.get(globalThis, 'pwned')).toBeUndefined();
        expect(list.querySelector('.pa-saved-title')!.textContent).toBe(pageTitle || 'Untitled Page');
        const urlEl = list.querySelector('.pa-saved-url')!;
        expect(urlEl.textContent).toBe(url);
        if (opensAsWebPage(url)) {
          expect(urlEl.tagName).toBe('A');
          expect(urlEl.getAttribute('href')).toBe(url);
        } else {
          expect(urlEl.tagName).not.toBe('A');
          expect(urlEl.getAttribute('href')).toBeNull();
        }
      }),
      { numRuns: 60 }
    );
  }, 60_000);
});
