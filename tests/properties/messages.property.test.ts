import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import contentDefinition from '../../entrypoints/page-app';
import { isPageSnapshot, takePageSnapshot } from '../../src/core/storage';
import { elementList } from './arbitraries';

const HANDLED = new Set(['PAGE_ANCHOR_TOGGLE', 'PAGE_ANCHOR_GET_STATUS', 'PAGE_ANCHOR_CLEAR', 'PAGE_ANCHOR_URL_CHANGED', 'PAGE_ANCHOR_STORAGE_CHANGED']);

const unknownMessage = fc.oneof(
  fc.anything(),
  fc.record({ type: fc.oneof(fc.string(), fc.anything()), url: fc.anything(), keys: fc.anything() }, { requiredKeys: [] }),
  fc.constantFrom('PAGE_ANCHOR_TOGGLE', 'page_anchor_toggle', ' PAGE_ANCHOR_CLEAR', 'PAGE_ANCHOR_SAVE_PAGE', '__proto__', 'constructor').map((type) => ({ type: type.toLowerCase() === type ? type : `${type}_X` }))
).filter((msg) => !(msg && typeof msg === 'object' && HANDLED.has((msg as { type?: unknown }).type as string)));

describe('content message properties (2987da5)', () => {
  let listener: ((msg: unknown, sender: unknown, sendResponse: (r?: unknown) => void) => boolean) | null;
  let writes: number;

  beforeEach(() => {
    listener = null;
    writes = 0;
    (globalThis as any).chrome = {
      runtime: { onMessage: { addListener: vi.fn((fn) => (listener = fn)) }, sendMessage: vi.fn(() => Promise.resolve()) },
      storage: {
        local: {
          get: vi.fn(async (key: string | null) => (typeof key === 'string' ? { [key]: undefined } : {})),
          set: vi.fn(async () => void writes++),
          remove: vi.fn(async () => void writes++),
        },
      },
    };
  });

  afterEach(() => {
    const host = document.getElementById('page-anchor-host');
    if (host) {
      host.id = 'page-anchor-host-removed';
      host.remove();
    }
    document.body.innerHTML = '';
    delete (globalThis as any).chrome;
  });

  it('a message the page does not handle is ignored: no reply, no open channel, no write, no UI', async () => {
    contentDefinition.main();
    await new Promise((r) => setTimeout(r, 20));
    expect(listener).not.toBeNull();

    await fc.assert(
      fc.asyncProperty(unknownMessage, async (msg) => {
        const reply = vi.fn();
        expect(listener!(msg, {}, reply)).toBe(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(reply).not.toHaveBeenCalled();
        expect(writes).toBe(0);
        expect(document.getElementById('page-anchor-host')).toBeNull();
      }),
      { numRuns: 200 }
    );
  }, 60_000);

  it('once the app is open, an unhandled message still gets no reply, no open channel and no write', async () => {
    contentDefinition.main();
    await new Promise((r) => setTimeout(r, 20));
    listener!({ type: 'PAGE_ANCHOR_TOGGLE' }, {}, vi.fn());
    await new Promise((r) => setTimeout(r, 20));
    expect(document.getElementById('page-anchor-host')).not.toBeNull();
    const writesBefore = writes;

    await fc.assert(
      fc.asyncProperty(unknownMessage, async (msg) => {
        const reply = vi.fn();
        expect(listener!(msg, {}, reply)).toBe(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(reply).not.toHaveBeenCalled();
        expect(writes).toBe(writesBefore);
      }),
      { numRuns: 100 }
    );
  }, 60_000);
});

describe('closing page handover properties (eaf063e)', () => {
  const snapshot = fc
    .record({ url: fc.webUrl(), title: fc.string(), base: elementList({ maxLength: 4 }), extra: elementList({ maxLength: 3 }), anchoring: fc.option(fc.boolean(), { nil: undefined }), revision: fc.option(fc.string(), { nil: null }) })
    .map(({ url, title, base, extra, anchoring, revision }) => takePageSnapshot(url, [...base, ...extra], title, anchoring, { elements: base, revision }));

  it('accepts every snapshot a page sends, after messaging serializes it', async () => {
    await fc.assert(
      fc.property(snapshot, (snap) => {
        expect(isPageSnapshot(JSON.parse(JSON.stringify(snap)))).toBe(true);
      })
    );
  });

  it('rejects a snapshot missing any required part, and never throws on anything', async () => {
    const required = ['url', 'pageTitle', 'elements', 'unchangedIds', 'base', 'base.elements', 'base.revision'] as const;
    await fc.assert(
      fc.property(snapshot, fc.constantFrom(...required), fc.constantFrom(undefined, 42, true), (snap, field, junk) => {
        const broken = JSON.parse(JSON.stringify(snap));
        const [head, tail] = field.split('.');
        const holder = tail ? broken[head] : broken;
        const key = tail ?? head;
        if (junk === undefined) delete holder[key];
        else holder[key] = junk;
        expect(isPageSnapshot(broken)).toBe(false);
      })
    );
    await fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(() => isPageSnapshot(value)).not.toThrow();
      })
    );
  });
});
