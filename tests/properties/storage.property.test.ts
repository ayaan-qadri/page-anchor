import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeBoundingBox, isPointNearElement } from '../../src/core/geometry';
import {
  DEFAULT_SETTINGS,
  clearPageData,
  exportAllDataAsJson,
  getAllSavedPagesSummary,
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
