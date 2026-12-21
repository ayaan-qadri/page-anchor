import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeBoundingBox, isPointNearElement } from '../../src/core/geometry';
import { canonicalizeShortcut } from '../../src/core/shortcuts';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  clearPageData,
  exportAllDataAsJson,
  getAllSavedPagesSummary,
  rekeySavedPages,
  importDataFromJson,
  isSafeHttpUrl,
  loadPageData,
  loadSettings,
  normalizeUrl,
  savePageData,
  saveSettings,
  settingsFromStored,
  type ExtensionSettings,
} from '../../src/core/storage';
import type { AnchorElement, ShapeElement } from '../../src/types/engine.types';
import type { UrlMatchMode } from '../../src/types/storage.types';
import { anchorElement, coord, elementList, ids, installFakeStorage } from './arbitraries';

const DATA = 'page_anchor_data:';
const INDEX = 'page_anchor_index';

let storage: ReturnType<typeof installFakeStorage>;
function wipe(initial: Record<string, unknown> = {}) {
  for (const key of Object.keys(storage.store)) delete storage.store[key];
  Object.assign(storage.store, structuredClone(initial));
}

beforeEach(() => {
  storage = installFakeStorage();
});

const pageUrl = fc
  .record({
    host: fc.constantFrom('a.example.com', 'b.example.com', 'example.org'),
    path: fc.constantFrom('', '/docs', '/docs/', '/x/y'),
    query: fc.constantFrom('', '?id=1', '?utm_source=t', '?id=2&utm_medium=m'),
    hash: fc.constantFrom('', '#top', '#/route'),
  })
  .map(({ host, path, query, hash }) => `https://${host}${path}${query}${hash}`);

const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n);

describe('URL safety (546961a)', () => {
  const dangerous = fc
    .tuple(fc.constantFrom('javascript', 'data', 'vbscript', 'file', 'blob', 'about'), fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }), fc.constantFrom('', ' ', '\t', '\n', '\u0000', '  \u001f'), fc.string())
    .map(([scheme, upper, lead, rest]) => {
      const mixed = [...scheme].map((c, i) => (upper[i % upper.length] ? c.toUpperCase() : c));
      // The URL parser strips tabs and newlines anywhere in the scheme, so they must not smuggle one past the check.
      mixed.splice(1, 0, upper[0] ? '\t' : '\n');
      return `${lead}${mixed.join('')}:${rest}`;
    });

  it('rejects every non-http(s) scheme however it is cased or padded', async () => {
    await fc.assert(fc.property(dangerous, (raw) => {
      expect(isSafeHttpUrl(raw)).toBe(false);
    }));
  });

  it('accepts every absolute http(s) URL', async () => {
    await fc.assert(fc.property(fc.webUrl({ validSchemes: ['http', 'https'], withQueryParameters: true, withFragments: true }), (raw) => {
      expect(isSafeHttpUrl(raw)).toBe(true);
    }));
  });

  it('never throws and is false for anything that is not a string', async () => {
    await fc.assert(fc.property(fc.anything(), (raw) => {
      if (typeof raw !== 'string') expect(isSafeHttpUrl(raw)).toBe(false);
    }));
  });
});

/** Values that look plausible, plus anything at all. */
function messy<T>(good: fc.Arbitrary<T>) {
  return fc.oneof({ weight: 3, arbitrary: good }, { weight: 1, arbitrary: fc.anything() }, { weight: 1, arbitrary: fc.constantFrom(NaN, Infinity, -Infinity, null, '12', [], {}) });
}

const messyElement = fc.record(
  {
    id: messy(fc.uuid()),
    type: messy(fc.constantFrom('pen', 'highlighter', 'rect', 'circle', 'line', 'arrow', 'double-arrow', 'text', 'lasso')),
    points: messy(fc.array(messy(fc.record({ x: messy(coord), y: messy(coord) })), { maxLength: 4 })),
    x: messy(coord),
    y: messy(coord),
    startX: messy(coord),
    startY: messy(coord),
    endX: messy(coord),
    endY: messy(coord),
    text: messy(fc.string()),
    fontSize: messy(fc.integer({ min: 8, max: 72 })),
    strokeWidth: messy(fc.integer({ min: 1, max: 40 })),
    opacity: messy(fc.double({ min: 0, max: 1, noNaN: true })),
    strokeColor: messy(fc.constant('#000')),
    anchor: messy(fc.record({ selector: messy(fc.string()), initialRect: messy(fc.record({ left: messy(coord), top: messy(coord), width: messy(coord), height: messy(coord) })), fallbackSelectors: messy(fc.array(messy(fc.string()))) }, { requiredKeys: [] })),
  },
  { requiredKeys: [] }
);

const messyBackup = fc.dictionary(
  fc.oneof(
    pageUrl.map((u) => `${DATA}${normalizeUrl(u)}`),
    fc.constantFrom('page_anchor_settings', INDEX, 'foreign_key', 'page_anchor_other'),
    fc.string()
  ),
  messy(fc.record({ url: messy(pageUrl), elements: messy(fc.array(messyElement, { maxLength: 5 })), deletedIds: messy(fc.array(messy(fc.uuid()))), shortcuts: messy(fc.dictionary(fc.string(), messy(fc.string()))) }, { requiredKeys: [] })),
  { maxKeys: 5 }
);

describe('backup import boundary (546961a, ec4a45d)', () => {
  it('never throws and never writes a key outside the extension namespace', async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(messyBackup.map((b) => JSON.stringify(b)), fc.string(), fc.json()), async (json) => {
        wipe({ someone_elses: 1 });
        await expect(importDataFromJson(json)).resolves.toBeTypeOf('boolean');
        for (const key of Object.keys(storage.store)) expect(key === 'someone_elses' || key.startsWith('page_anchor_')).toBe(true);
        expect(storage.store.someone_elses).toBe(1);
      }),
      { numRuns: 300 }
    );
  });

  it('only ever stores elements the renderer can draw and hit-test', async () => {
    await fc.assert(
      fc.asyncProperty(messyBackup, async (backup) => {
        wipe();
        await importDataFromJson(JSON.stringify(backup));
        for (const [key, page] of Object.entries(storage.store)) {
          if (!key.startsWith(DATA)) continue;
          for (const el of (page as { elements: AnchorElement[] }).elements) {
            expect(typeof el.id).toBe('string');
            expect(Object.values(el.bbox).every(finite)).toBe(true);
            expect(finite(el.strokeWidth) && finite(el.opacity)).toBe(true);
            if (el.type === 'pen' || el.type === 'highlighter') expect(el.points.every((p) => finite(p.x) && finite(p.y))).toBe(true);
            else if (el.type === 'text') expect(typeof el.text === 'string' && finite(el.x) && finite(el.y) && finite(el.fontSize)).toBe(true);
            else expect([(el as ShapeElement).startX, (el as ShapeElement).startY, (el as ShapeElement).endX, (el as ShapeElement).endY].every(finite)).toBe(true);
            if (el.anchor) {
              expect(typeof el.anchor.selector).toBe('string');
              expect(Object.values(el.anchor.initialRect).every(finite)).toBe(true);
              expect((el.anchor.fallbackSelectors ?? []).every((s) => typeof s === 'string')).toBe(true);
            }
            expect(() => computeBoundingBox(el)).not.toThrow();
            expect(() => isPointNearElement({ x: 0, y: 0 }, el)).not.toThrow();
          }
        }
      }),
      { numRuns: 300 }
    );
  });
});

describe('backup round trip (62f3d47, eaf063e)', () => {
  it('a backup the extension exported restores every page and every anchoring field', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.tuple(pageUrl, elementList({ minLength: 1, maxLength: 6 })), { selector: ([u]) => normalizeUrl(u), minLength: 1, maxLength: 4 }), async (pages) => {
        wipe();
        for (const [url, elements] of pages) await savePageData(url, elements, 'T');
        const before = JSON.parse(JSON.stringify(storage.store));
        const json = await exportAllDataAsJson();

        wipe();
        expect(await importDataFromJson(json)).toBe(true);

        for (const [url] of pages) {
          const key = `${DATA}${normalizeUrl(url)}`;
          expect(JSON.parse(JSON.stringify(storage.store[key]))).toMatchObject({ ...before[key], revision: expect.any(String), parentRevision: null });
        }
      }),
      { numRuns: 60 }
    );
  });
});

describe('settings writes (6b69135)', () => {
  const partial = fc.record(
    {
      defaultStrokeColor: fc.constantFrom('#111111', '#222222', '#333333'),
      defaultStrokeWidth: fc.integer({ min: 1, max: 20 }),
      defaultFontSize: fc.integer({ min: 8, max: 40 }),
      areAnnotationsVisible: fc.boolean(),
      orphanedAnchorMode: fc.constantFrom('hide' as const, 'dimmed' as const),
    },
    { requiredKeys: [] }
  );

  it('overlapping writes, some failing, end as the successful writes applied in order', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(partial, fc.boolean()), { minLength: 1, maxLength: 8 }), async (writes) => {
        wipe();
        const plan = writes.map(([, fails]) => fails);
        const area = (globalThis as any).chrome.storage.local;
        const realSet = area.set;
        area.set = async (items: Record<string, unknown>) => {
          if (plan.shift()) throw new Error('QUOTA_BYTES quota exceeded');
          return realSet(items);
        };
        try {
          await Promise.allSettled(writes.map(([p]) => saveSettings(p)));
        } finally {
          area.set = realSet;
        }
        const expected = writes.reduce<Partial<ExtensionSettings>>((acc, [p, fails]) => (fails ? acc : { ...acc, ...p }), {});
        expect(await loadSettings()).toMatchObject(expected);
      }),
      { numRuns: 150 }
    );
  });

  it('any stored settings value loads as complete settings with every shortcut a string', async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.record({ shortcuts: fc.anything(), performanceMode: fc.anything(), isToolbarOpen: fc.anything() }, { requiredKeys: [] })), (stored) => {
        const settings = settingsFromStored(stored);
        for (const key of Object.keys(DEFAULT_SETTINGS)) expect(settings).toHaveProperty(key);
        for (const action of Object.keys(DEFAULT_SETTINGS.shortcuts)) expect(typeof settings.shortcuts[action as keyof typeof settings.shortcuts]).toBe('string');
        expect(settings).not.toHaveProperty('isToolbarOpen');
        expect(settings).not.toHaveProperty('performanceMode');
      })
    );
  });
});

describe('changed default shortcuts (4a1042d)', () => {
  const actions = Object.keys(DEFAULT_SHORTCUTS) as (keyof typeof DEFAULT_SHORTCUTS)[];
  const combo = fc.constantFrom('Mod+y', 'Mod+Shift+z', 'Mod+Shift+Z', 'Ctrl+y', 'Cmd+Y', 'Alt+q', 'k', 'Mod+z');
  const rebind = fc.dictionary(fc.constantFrom(...actions), combo, { maxKeys: 4 });
  const settingsOp = fc.oneof(
    fc.record({ areAnnotationsVisible: fc.boolean() }),
    fc.record({ defaultStrokeWidth: fc.integer({ min: 1, max: 20 }) }),
    fc.record({ scrollHintDismissed: fc.boolean() })
  );
  const NEW_REDO = DEFAULT_SHORTCUTS['action-redo'];
  const usesNewRedo = (shortcuts: Record<string, string>) =>
    Object.entries(shortcuts).some(([action, key]) => action !== 'action-redo' && key.toLowerCase() === NEW_REDO.toLowerCase());

  it('settings saved with the old redo default load the new one, through any later saves, unless its key is taken', async () => {
    await fc.assert(
      fc.asyncProperty(rebind, fc.array(settingsOp, { maxLength: 6, size: 'max' }), async (changed, ops) => {
        // What every settings save wrote before: all bindings, the old redo default among them.
        const stored: Record<string, string> = { ...(DEFAULT_SHORTCUTS as Record<string, string>), 'action-redo': 'Mod+y', ...(changed as Record<string, string>) };
        wipe({ page_anchor_settings: { ...DEFAULT_SETTINGS, shortcuts: stored } });
        for (const op of ops) await saveSettings(op);

        const canonical = Object.fromEntries(Object.entries(stored).map(([action, key]) => [action, canonicalizeShortcut(key)]));
        const redo = (await loadSettings()).shortcuts['action-redo'];
        if (canonical['action-redo'].toLowerCase() === 'mod+y' && !usesNewRedo(canonical)) expect(redo).toBe(NEW_REDO);
        else expect(redo).toBe(canonical['action-redo']);
      }),
      { numRuns: 150 }
    );
  });

  it('a binding chosen now, Mod+y for redo included, survives any later saves', async () => {
    await fc.assert(
      fc.asyncProperty(rebind, fc.array(settingsOp, { maxLength: 6, size: 'max' }), async (changed, ops) => {
        wipe();
        const chosen = { ...(await loadSettings()).shortcuts, ...changed };
        await saveSettings({ shortcuts: chosen });
        for (const op of ops) await saveSettings(op);

        const expected = settingsFromStored({ shortcutsSchema: 2, shortcuts: chosen }).shortcuts;
        expect((await loadSettings()).shortcuts).toEqual(expected);
        const kept = (storage.store.page_anchor_settings as { shortcuts: Record<string, string> }).shortcuts;
        for (const [action, key] of Object.entries(kept)) expect(key).not.toBe(DEFAULT_SHORTCUTS[action as keyof typeof DEFAULT_SHORTCUTS]);
      }),
      { numRuns: 150 }
    );
  });
});

type PageOp = { kind: 'save'; url: string; elements: AnchorElement[] } | { kind: 'clear'; url: string };
const pageOp: fc.Arbitrary<PageOp> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('save' as const), url: pageUrl, elements: fc.array(anchorElement(), { maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('clear' as const), url: pageUrl }) }
);

function dataKeys(): string[] {
  return Object.keys(storage.store).filter((k) => k.startsWith(DATA)).sort();
}

function indexKeys(): string[] {
  return Object.keys((storage.store[INDEX] as Record<string, unknown> | undefined) ?? {})
    .map((k) => `${DATA}${k}`)
    .sort();
}

function storedIds(): string[] {
  return dataKeys()
    .flatMap((k) => ids((storage.store[k] as { elements: AnchorElement[] }).elements))
    .sort();
}

describe('records of removed pages (ff129d2)', () => {
  const CLEARED = 'page_anchor_cleared:';
  const DAY = 24 * 60 * 60 * 1000;
  const TTL = 30 * DAY;
  const mode = fc.constantFrom<UrlMatchMode>('clean', 'exact', 'domain');
  type Op =
    | { kind: 'save'; url: string; elements: AnchorElement[] }
    | { kind: 'clear'; url: string }
    | { kind: 'wait'; days: number }
    | { kind: 'mode'; mode: UrlMatchMode }
    | { kind: 'list' }
    | { kind: 'update' };
  const op: fc.Arbitrary<Op> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('save' as const), url: pageUrl, elements: elementList({ minLength: 1, maxLength: 3 }) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('clear' as const), url: pageUrl }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('wait' as const), days: fc.integer({ min: 1, max: 40 }) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('mode' as const), mode }) },
    { weight: 1, arbitrary: fc.constant({ kind: 'list' as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: 'update' as const }) }
  );

  const clearedKeys = () => Object.keys(storage.store).filter((k) => k.startsWith(CLEARED));

  async function run(ops: Op[], start: number): Promise<void> {
    let now = start;
    for (const o of ops) {
      if (o.kind === 'save') await savePageData(o.url, o.elements, 'T');
      else if (o.kind === 'clear') await clearPageData(o.url);
      else if (o.kind === 'mode') await saveSettings({ urlMatchMode: o.mode });
      else if (o.kind === 'list') await getAllSavedPagesSummary();
      else if (o.kind === 'update') await rekeySavedPages();
      else vi.setSystemTime((now += o.days * DAY));
    }
    // Waits out the sweep the summary queues behind other writes.
    await saveSettings({});
  }

  it('after any mix of saves, clears, waits and mode changes, a sweep leaves only recent records, each under its page key, and none in a backup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(op, { maxLength: 14, size: 'max' }), fc.integer({ min: 0, max: 40 }), async (ops, finalWait) => {
          wipe();
          const start = Date.UTC(2026, 0, 1);
          vi.setSystemTime(start);
          await run(ops, start);
          vi.setSystemTime(Date.now() + finalWait * DAY);
          await getAllSavedPagesSummary();
          await saveSettings({});

          const current = (await loadSettings()).urlMatchMode;
          for (const key of clearedKeys()) {
            const record = storage.store[key] as { clearedAt: number; url?: string; deletedIds: string[] };
            expect(Date.now() - record.clearedAt).toBeLessThanOrEqual(TTL);
            expect(record.deletedIds.length).toBeGreaterThan(0);
            if (record.url) expect(key).toBe(`${CLEARED}${normalizeUrl(record.url, current)}`);
          }
          expect(Object.keys(JSON.parse(await exportAllDataAsJson())).filter((k) => k.startsWith(CLEARED))).toEqual([]);
        }),
        { numRuns: 120 }
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a page saved again after a mode change still carries what its removal deleted, until the record expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await fc.assert(
        fc.asyncProperty(pageUrl, elementList({ minLength: 1, maxLength: 3 }), elementList({ minLength: 1, maxLength: 3 }), mode, mode, fc.integer({ min: 0, max: 60 }), async (url, before, fresh, from, to, days) => {
          fc.pre(!fresh.some((f) => before.some((b) => b.id === f.id)));
          wipe({ page_anchor_settings: { ...DEFAULT_SETTINGS, urlMatchMode: from } });
          vi.setSystemTime(Date.UTC(2026, 0, 1));
          await savePageData(url, before, 'T');
          await clearPageData(url);
          await saveSettings({ urlMatchMode: to });
          vi.setSystemTime(Date.UTC(2026, 0, 1) + days * DAY);

          await savePageData(url, fresh, 'T');

          const saved = (await loadPageData(url))!;
          const carried = new Set(saved.deletedIds ?? []);
          for (const el of before) expect(carried.has(el.id)).toBe(days * DAY <= TTL);
          expect(clearedKeys().filter((k) => k === `${CLEARED}${normalizeUrl(url, to)}`)).toEqual([]);
        }),
        { numRuns: 120 }
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('page index and keys (7080d10, ec4a45d)', () => {
  it('the index lists exactly the stored pages after any mix of saves and clears run at once', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(pageOp, { maxLength: 12, size: 'max' }), async (ops) => {
        wipe();
        await Promise.all(ops.map((o) => (o.kind === 'save' ? savePageData(o.url, o.elements, 'T') : clearPageData(o.url))));
        expect(indexKeys()).toEqual(dataKeys());
        for (const key of dataKeys()) expect((storage.store[key] as { elements: unknown[] }).elements.length).toBeGreaterThan(0);
      }),
      { numRuns: 120 }
    );
  });

  const mode = fc.constantFrom<UrlMatchMode>('clean', 'exact', 'domain');

  it('changing the URL match mode re-keys every page without losing a drawing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(pageUrl, elementList({ minLength: 1, maxLength: 3 })), { maxLength: 6 }), mode, mode, async (pages, from, to) => {
        wipe({ page_anchor_settings: { ...DEFAULT_SETTINGS, urlMatchMode: from } });
        const seen = new Set<string>();
        for (const [url, elements] of pages) {
          const fresh = elements.filter((el) => !seen.has(el.id));
          fresh.forEach((el) => seen.add(el.id));
          if (fresh.length) await savePageData(url, fresh, 'T');
        }
        const before = storedIds();

        await saveSettings({ urlMatchMode: to });

        expect(storedIds()).toEqual(before);
        expect(indexKeys()).toEqual(dataKeys());
        for (const key of dataKeys()) {
          const page = storage.store[key] as { url: string };
          expect(key).toBe(`${DATA}${normalizeUrl(page.url, to)}`);
        }
      }),
      { numRuns: 120 }
    );
  });

  it('pages stored under each other\'s keys all survive re-keying, each under its own key', async () => {
    await fc.assert(
      fc.asyncProperty(
        mode,
        fc.uniqueArray(fc.tuple(pageUrl, elementList({ minLength: 1, maxLength: 3 })), { minLength: 2, maxLength: 6, selector: ([url]) => url }),
        fc.nat(),
        async (m, entries, seed) => {
          const pages = entries.filter(([url], i) => entries.findIndex(([other]) => normalizeUrl(other, m) === normalizeUrl(url, m)) === i);
          fc.pre(pages.length >= 2);
          const targets = pages.map(([url]) => normalizeUrl(url, m));
          // Each page sits under another page's key, as after a keying rule changed in an update.
          const shift = 1 + (seed % (pages.length - 1));
          const initial: Record<string, unknown> = { page_anchor_settings: { ...DEFAULT_SETTINGS, urlMatchMode: m } };
          pages.forEach(([url, elements], i) => {
            const key = targets[(i + shift) % pages.length];
            initial[`${DATA}${key}`] = { url, normalizedUrl: key, pageTitle: 'T', updatedAt: i + 1, elements };
          });
          wipe(initial);
          const before = storedIds();

          await rekeySavedPages();

          expect(storedIds()).toEqual(before);
          expect(dataKeys()).toEqual(targets.map((t) => `${DATA}${t}`).sort());
          expect(indexKeys()).toEqual(dataKeys());
          for (const key of dataKeys()) expect(key).toBe(`${DATA}${normalizeUrl((storage.store[key] as { url: string }).url, m)}`);
        }
      ),
      { numRuns: 120 }
    );
  });

  it('a saved page can be deleted by its listed key after the match mode changed', async () => {
    await fc.assert(
      fc.asyncProperty(pageUrl, elementList({ minLength: 1, maxLength: 3 }), mode, mode, async (url, elements, from, to) => {
        wipe({ page_anchor_settings: { ...DEFAULT_SETTINGS, urlMatchMode: from } });
        await savePageData(url, elements, 'T');
        const [listed] = await getAllSavedPagesSummary();
        storage.store.page_anchor_settings = { ...DEFAULT_SETTINGS, urlMatchMode: to };

        await clearPageData(listed.url, listed.normalizedUrl);

        expect(dataKeys()).toEqual([]);
        expect(await loadPageData(url)).toBeNull();
      }),
      { numRuns: 80 }
    );
  });
});
