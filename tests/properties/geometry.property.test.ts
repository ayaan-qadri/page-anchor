import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DrawingIndex } from '../../src/core/drawing-index';
import { computeBoundingBox, getFreehandOutline, intersectsBoundingBox, isPointNearElement, isShapeType, translateFreehandOutline } from '../../src/core/geometry';
import type { AnchorElement, BoundingBox, ShapeElement, ToolType } from '../../src/types/engine.types';
import { anchorElement, coord, point, shapeElement, strokeElement } from './arbitraries';

const unit = fc.double({ min: 0, max: 1, noNaN: true });

/** Degenerate shapes too: a click without a drag gives a zero-size circle, a straight drag a flat one. */
const circle = fc
  .record({ x: coord, y: coord, w: fc.oneof(fc.constant(0), coord), h: fc.oneof(fc.constant(0), coord), strokeWidth: fc.integer({ min: 1, max: 40 }) })
  .map(({ x, y, w, h, strokeWidth }) => {
    const el = { id: 'c', type: 'circle', startX: x, startY: y, endX: x + w, endY: y + h, strokeColor: '#000', strokeWidth, opacity: 1, createdAt: 0, bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 } } as ShapeElement;
    return { ...el, bbox: computeBoundingBox(el) };
  });

describe('hit testing properties (7a44e7e)', () => {
  it('a circle of any size, including zero or flat, is hit at its centre', async () => {
    await fc.assert(
      fc.property(circle, (el) => {
        expect(isPointNearElement({ x: (el.startX + el.endX) / 2, y: (el.startY + el.endY) / 2 }, el)).toBe(true);
      })
    );
  });

  it('a flat circle is hit anywhere along the line it draws', async () => {
    await fc.assert(
      fc.property(circle, unit, fc.boolean(), (el, t, flatX) => {
        const flat = flatX ? { ...el, endX: el.startX } : { ...el, endY: el.startY };
        const bbox = computeBoundingBox(flat);
        const pt = { x: flat.startX + t * (flat.endX - flat.startX), y: flat.startY + t * (flat.endY - flat.startY) };
        expect(isPointNearElement(pt, { ...flat, bbox })).toBe(true);
      })
    );
  });

  it('every line-like shape is hit anywhere along its segment, and a rectangle anywhere inside', async () => {
    await fc.assert(
      fc.property(shapeElement(fc.constant('s')), unit, unit, (el, t, u) => {
        const s = el as ShapeElement;
        if (s.type === 'rect') {
          const pt = { x: s.startX + t * (s.endX - s.startX), y: s.startY + u * (s.endY - s.startY) };
          expect(isPointNearElement(pt, s)).toBe(true);
        } else if (s.type !== 'circle') {
          expect(isPointNearElement({ x: s.startX + t * (s.endX - s.startX), y: s.startY + t * (s.endY - s.startY) }, s)).toBe(true);
        }
      })
    );
  });

  it('a stroke is hit at every point it passes through', async () => {
    await fc.assert(
      fc.property(strokeElement(fc.constant('p')), (el) => {
        for (const p of (el as { points: { x: number; y: number }[] }).points) expect(isPointNearElement(p, el)).toBe(true);
      })
    );
  });

  it('nothing is hit outside its own box plus the hit margin', async () => {
    await fc.assert(
      fc.property(anchorElement(fc.constant('e')), point, (el, pt) => {
        const margin = Math.max(8, el.strokeWidth / 2 + 4);
        const far = pt.x < el.bbox.minX - margin || pt.x > el.bbox.maxX + margin || pt.y < el.bbox.minY - margin || pt.y > el.bbox.maxY + margin;
        if (far) expect(isPointNearElement(pt, el)).toBe(false);
      })
    );
  });

  it('recognises exactly the five shape types', async () => {
    await fc.assert(
      fc.property(fc.constantFrom<ToolType>('select', 'pen', 'highlighter', 'rect', 'circle', 'line', 'arrow', 'double-arrow', 'text', 'eraser'), (type) => {
        expect(isShapeType(type)).toBe(['rect', 'circle', 'line', 'arrow', 'double-arrow'].includes(type));
      })
    );
  });
});

describe('freehand outline properties (7a44e7e)', () => {
  // Pointer events land on whole or half CSS pixels.
  const px = fc.integer({ min: -10000, max: 10000 }).map((n) => n / 2);
  const stroke = fc.array(fc.record({ x: px, y: px, pressure: fc.double({ min: 0, max: 1, noNaN: true }) }), { minLength: 2, maxLength: 30 });

  it('the same points always give the same outline', async () => {
    await fc.assert(
      fc.property(stroke, (points) => {
        expect(getFreehandOutline(points)).toEqual(getFreehandOutline(points.map((p) => ({ ...p }))));
      })
    );
  });

  it('moving a cached outline matches the outline of the moved stroke', async () => {
    await fc.assert(
      fc.property(stroke, px, px, (points, dx, dy) => {
        const moved = translateFreehandOutline(getFreehandOutline(points), dx, dy);
        const fresh = getFreehandOutline(points.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })));
        expect(moved).toHaveLength(fresh.length);
        moved.forEach(([x, y], i) => {
          expect(x).toBeCloseTo(fresh[i][0], 6);
          expect(y).toBeCloseTo(fresh[i][1], 6);
        });
      })
    );
  });
});

describe('drawing index properties (41de6e5)', () => {
  const box = fc.oneof(
    { weight: 8, arbitrary: fc.record({ minX: coord, minY: fc.double({ min: -3000, max: 6000, noNaN: true }), w: fc.double({ min: 0, max: 500, noNaN: true }), h: fc.double({ min: 0, max: 900, noNaN: true }) }).map(({ minX, minY, w, h }) => ({ minX, minY, maxX: minX + w, maxY: minY + h })) },
    // Exceptionally tall drawings and moving targets have no fixed band.
    { weight: 1, arbitrary: fc.record({ minX: coord, minY: coord }).map(({ minX, minY }) => ({ minX, minY, maxX: minX + 10, maxY: minY + 20_000 })) },
    { weight: 1, arbitrary: fc.constant(null) }
  );

  it('a query returns every drawing in range, once each, in paint order, however the index was built', async () => {
    await fc.assert(
      fc.property(fc.array(box, { maxLength: 60 }), fc.array(fc.nat({ max: 10 }), { maxLength: 8 }), fc.double({ min: -4000, max: 7000, noNaN: true }), fc.double({ min: 0, max: 5000, noNaN: true }), (boxes, chunks, from, height) => {
        const elements = boxes.map((_, i) => ({ id: `e${i}` }) as AnchorElement);
        const boxOf = new Map(elements.map((el, i) => [el, boxes[i]]));
        const growing: AnchorElement[] = [];
        const index = new DrawingIndex(growing);
        let at = 0;
        for (const n of [...chunks, elements.length]) {
          growing.push(...elements.slice(at, at + n));
          at = Math.min(elements.length, at + n);
          index.extend((el) => boxOf.get(el) ?? null);
        }

        const range: BoundingBox = { minX: -Infinity, maxX: Infinity, minY: from, maxY: from + height };
        const got = index.query(range.minY, range.maxY);
        const positions = got.map((el) => elements.indexOf(el));
        expect(new Set(positions).size).toBe(positions.length);
        expect([...positions].sort((a, b) => a - b)).toEqual(positions);
        elements.forEach((el, i) => {
          const b = boxes[i];
          if (b === null || intersectsBoundingBox(b, range)) expect(got).toContain(el);
        });
      })
    );
  });

  it('extending in batches indexes exactly like extending once', async () => {
    await fc.assert(
      fc.property(fc.array(box, { maxLength: 40 }), fc.array(fc.integer({ min: 1, max: 8 }), { minLength: 1, maxLength: 10 }), fc.double({ min: -4000, max: 7000, noNaN: true }), fc.double({ min: 0, max: 3000, noNaN: true }), (boxes, steps, from, height) => {
        const all = boxes.map((_, i) => ({ id: `e${i}` }) as AnchorElement);
        const boxOf = new Map(all.map((el, i) => [el, boxes[i]]));
        const growing: AnchorElement[] = [];
        const batched = new DrawingIndex(growing);
        let at = 0;
        for (const step of [...steps, all.length]) {
          growing.push(...all.slice(at, at + step));
          at = Math.min(all.length, at + step);
          batched.extend((el) => boxOf.get(el) ?? null);
        }
        const once = new DrawingIndex(all);
        once.extend((el) => boxOf.get(el) ?? null);
        expect(batched.query(from, from + height).map((el) => el.id)).toEqual(once.query(from, from + height).map((el) => el.id));
        expect(batched.allBounds).toEqual(once.allBounds);
      })
    );
  });
});
