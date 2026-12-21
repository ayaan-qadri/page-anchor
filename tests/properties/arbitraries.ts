import * as fc from 'fast-check';
import { computeBoundingBox } from '../../src/core/geometry';
import type { AnchorElement, DOMAnchor, Point, ShapeElement } from '../../src/types/engine.types';

export const coord = fc.double({ min: -5000, max: 5000, noNaN: true, noDefaultInfinity: true });

export const point: fc.Arbitrary<Point> = fc.record({ x: coord, y: coord });

const text = fc.string({ maxLength: 12 });

export const domAnchor: fc.Arbitrary<DOMAnchor> = fc.record(
  {
    selector: text,
    fallbackSelectors: fc.array(text, { maxLength: 3 }),
    textQuote: fc.record({ exact: text, prefix: text, suffix: text }, { requiredKeys: ['exact'] }),
    initialRect: fc.record({ left: coord, top: coord, width: coord, height: coord }),
    tag: fc.constantFrom('div', 'p', 'li', 'a', 'img'),
    attrs: fc.dictionary(fc.constantFrom('href', 'src', 'aria-label', 'alt'), text, { minKeys: 1 }),
    keywords: fc.array(text, { maxLength: 3 }),
    range: fc.record({ exact: text, prefix: text, suffix: text, left: coord, top: coord }, { requiredKeys: ['exact', 'left', 'top'] }),
    scrollClip: fc.constant(true as const),
  },
  { requiredKeys: ['selector', 'initialRect'] }
);

const style = {
  strokeColor: fc.constantFrom('#ef4444', '#000000', '#ffea00'),
  strokeWidth: fc.integer({ min: 1, max: 40 }),
  opacity: fc.double({ min: 0.1, max: 1, noNaN: true }),
  createdAt: fc.nat(),
};

function withBox<T extends AnchorElement>(el: T): T {
  return { ...el, bbox: computeBoundingBox(el) };
}

const zeroBox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };

export const strokeElement = (id: fc.Arbitrary<string>) =>
  fc
    .record({ id, type: fc.constantFrom('pen' as const, 'highlighter' as const), points: fc.array(point, { minLength: 1, maxLength: 8 }), ...style, anchor: fc.option(domAnchor, { nil: undefined }) })
    .map((el) => withBox({ ...el, bbox: zeroBox } as AnchorElement));

export const shapeElement = (id: fc.Arbitrary<string>) =>
  fc
    .record({
      id,
      type: fc.constantFrom<ShapeElement['type']>('rect', 'circle', 'line', 'arrow', 'double-arrow'),
      startX: coord,
      startY: coord,
      endX: coord,
      endY: coord,
      ...style,
      anchor: fc.option(domAnchor, { nil: undefined }),
    })
    .map((el) => withBox({ ...el, bbox: zeroBox } as AnchorElement));

export const textElement = (id: fc.Arbitrary<string>) =>
  fc
    .record({ id, type: fc.constant('text' as const), x: coord, y: coord, text: fc.string({ minLength: 1, maxLength: 20 }), fontSize: fc.integer({ min: 8, max: 72 }), fontColor: fc.constant('#ffffff'), ...style, anchor: fc.option(domAnchor, { nil: undefined }) })
    .map((el) => withBox({ ...el, bbox: zeroBox } as AnchorElement));

export const anchorElement = (id: fc.Arbitrary<string> = fc.uuid()): fc.Arbitrary<AnchorElement> =>
  fc.oneof(strokeElement(id), shapeElement(id), textElement(id));

/** Elements with unique ids, as every page holds. */
export const elementList = (opts: { minLength?: number; maxLength?: number } = {}) =>
  fc.uniqueArray(anchorElement(), { selector: (el) => el.id, maxLength: 12, ...opts });

/** A changed copy, the way the engine replaces an element instead of mutating it. */
export function edited(el: AnchorElement): AnchorElement {
  return { ...el, createdAt: el.createdAt + 1 };
}

export function ids(list: readonly AnchorElement[]): string[] {
  return list.map((el) => el.id);
}

export function installFakeStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = structuredClone(initial);
  const failNext = { set: 0 };
  (globalThis as any).chrome = {
    runtime: { lastError: null, sendMessage: () => Promise.resolve() },
    storage: {
      local: {
        get: async (key: string | string[] | null) => structuredClone(typeof key === 'string' ? { [key]: store[key] } : Array.isArray(key) ? Object.fromEntries(key.filter((k) => k in store).map((k) => [k, store[k]])) : { ...store }),
        set: async (items: Record<string, unknown>) => {
          if (failNext.set > 0) {
            failNext.set--;
            throw new Error('QUOTA_BYTES quota exceeded');
          }
          Object.assign(store, structuredClone(items));
        },
        remove: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
        },
      },
    },
  };
  return { store, failNext };
}
