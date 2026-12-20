import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import contentDefinition from '../../entrypoints/page-app';
import { getPageStorageKey } from '../../src/core/storage';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const routes = ['#/inbox', '#/inbox/42', '#/settings'] as const;
type Route = (typeof routes)[number];

const stroke = (id: string) => ({ id, type: 'pen', points: [{ x: 10, y: 10 }, { x: 40, y: 40 }], strokeColor: '#ef4444', strokeWidth: 4, opacity: 1, createdAt: 1, bbox: { minX: 6, minY: 6, maxX: 44, maxY: 44 } });

/** `late`: the site changes the URL itself and the app hears about it only after a pending save has fired. */
type Step = { kind: 'go'; to: Route; late: boolean } | { kind: 'draw' };
const step: fc.Arbitrary<Step> = fc.oneof(fc.record({ kind: fc.constant('go' as const), to: fc.constantFrom(...routes), late: fc.boolean() }), fc.constant({ kind: 'draw' as const }));

describe('in-page navigation properties (738664e, 7080d10, ec4a45d)', () => {
  let store: Record<string, any>;
  let listener: ((msg: unknown, sender: unknown, reply: (r?: unknown) => void) => boolean) | null;
  const base = window.location.href.split('#')[0];
  const keyFor = (r: Route) => getPageStorageKey(base + r, 'clean');

  beforeEach(() => {
    store = {};
    listener = null;
    (globalThis as any).chrome = {
      runtime: { onMessage: { addListener: vi.fn((fn) => (listener = fn)) }, sendMessage: vi.fn(() => Promise.resolve()) },
      storage: {
        local: {
          get: vi.fn(async (key: string | null) => structuredClone(typeof key === 'string' ? { [key]: store[key] } : store)),
          set: vi.fn(async (data: Record<string, unknown>) => void Object.assign(store, structuredClone(data))),
          remove: vi.fn(async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
          }),
        },
      },
    };
    (globalThis as any).confirm = vi.fn().mockReturnValue(true);
  });

  afterEach(() => {
    document.dispatchEvent(new CustomEvent('page-anchor:takeover'));
    document.getElementById('page-anchor-host')?.remove();
    document.body.innerHTML = '';
    history.replaceState(null, '', base);
    delete (globalThis as any).chrome;
  });

  it('every drawing is saved to the route it was drawn on, and each route shows only its own drawings', async () => {
    await fc.assert(
      fc.asyncProperty(fc.tuple(fc.nat({ max: 2 }), fc.nat({ max: 2 }), fc.nat({ max: 2 })), fc.array(step, { minLength: 1, maxLength: 8 }), async (initial, steps) => {
        for (const k of Object.keys(store)) delete store[k];
        const expected = new Map<Route, number>();
        routes.forEach((r, i) => {
          expected.set(r, initial[i]);
          if (initial[i]) store[keyFor(r)] = { url: base + r, normalizedUrl: base + r, pageTitle: '', updatedAt: 1, elements: Array.from({ length: initial[i] }, (_, j) => stroke(`${r}-${j}`)) };
        });
        history.replaceState(null, '', base + routes[0]);
        let at: Route = routes[0];

        contentDefinition.main();
        await wait(20);
        listener!({ type: 'PAGE_ANCHOR_TOGGLE' }, {}, () => {});
        await wait(20);
        const shadow = document.getElementById('page-anchor-host')!.shadowRoot!;
        (shadow.querySelector('[data-tool="pen"]') as HTMLButtonElement).click();
        const canvas = shadow.querySelector('.page-anchor-active-canvas') as HTMLCanvasElement;

        try {
          for (const s of steps) {
            if (s.kind === 'go') {
              if (s.late) {
                history.pushState(null, '', base + s.to);
                await wait(400);
                window.dispatchEvent(new Event('popstate'));
              } else {
                window.location.hash = s.to;
                window.dispatchEvent(new Event('hashchange'));
              }
              at = s.to;
              await wait(40);
              let count = -1;
              listener!({ type: 'PAGE_ANCHOR_GET_STATUS' }, {}, (r) => (count = (r as { count: number }).count));
              expect(count).toBe(expected.get(at));
            } else {
              canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, clientY: 100, button: 0, pointerId: 1 }));
              window.dispatchEvent(new PointerEvent('pointermove', { clientX: 160, clientY: 130, pointerId: 1 }));
              window.dispatchEvent(new PointerEvent('pointerup', { clientX: 160, clientY: 130, pointerId: 1 }));
              expected.set(at, expected.get(at)! + 1);
            }
          }
          await wait(400);
          for (const r of routes) expect(store[keyFor(r)]?.elements?.length ?? 0).toBe(expected.get(r));
        } finally {
          document.dispatchEvent(new CustomEvent('page-anchor:takeover'));
          document.getElementById('page-anchor-host')?.remove();
        }
      }),
      { numRuns: 15 }
    );
  }, 120_000);
});
