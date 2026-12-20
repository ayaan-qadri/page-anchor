import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDOMAnchor } from '../../src/core/anchor';
import { CanvasEngine } from '../../src/core/engine';
import { computeBoundingBox, isShapeType } from '../../src/core/geometry';
import type { AnchorElement, ShapeElement, ToolType } from '../../src/types/engine.types';
import { anchorElement } from './arbitraries';

const tools: ToolType[] = ['select', 'pen', 'highlighter', 'rect', 'circle', 'line', 'arrow', 'double-arrow', 'text', 'eraser'];
const pid = fc.constantFrom(1, 2, 3);
const xy = fc.integer({ min: 0, max: 600 });
const kind = fc.constantFrom('mouse', 'pen', 'touch');

type Op =
  | { op: 'tool'; tool: ToolType }
  | { op: 'active'; on: boolean }
  | { op: 'down'; pid: number; x: number; y: number }
  | { op: 'move'; pid: number; x: number; y: number }
  | { op: 'up'; pid: number; x: number; y: number }
  | { op: 'cancel'; pid: number }
  | { op: 'selectAll' }
  | { op: 'deleteSelected' }
  | { op: 'moveAll'; dx: number; dy: number }
  | { op: 'load'; elements: AnchorElement[] };

const plainElement = anchorElement().map((el) => {
  const { anchor: _anchor, ...rest } = el;
  return rest as AnchorElement;
});

/** Drawings inside the area the pointers move over, so erasing, hitting and dragging actually happen. */
const nearElement: fc.Arbitrary<AnchorElement> = fc
  .oneof(
    fc.record({ type: fc.constantFrom('rect', 'circle', 'line', 'arrow', 'double-arrow'), startX: xy, startY: xy, endX: xy, endY: xy }),
    fc.record({ type: fc.constantFrom('pen', 'highlighter'), points: fc.array(fc.record({ x: xy, y: xy }), { minLength: 1, maxLength: 6 }) }),
    fc.record({ type: fc.constant('text'), x: xy, y: xy, text: fc.string({ minLength: 1, maxLength: 10 }), fontSize: fc.constant(18), fontColor: fc.constant('#fff') })
  )
  .chain((shape) => fc.uuid().map((id) => {
    const el = { id, strokeColor: '#000', strokeWidth: 6, opacity: 1, createdAt: 0, bbox: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, ...shape } as AnchorElement;
    return { ...el, bbox: computeBoundingBox(el) };
  }));

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ op: fc.constant('tool' as const), tool: fc.constantFrom(...tools) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('active' as const), on: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({ op: fc.constant('down' as const), pid, x: xy, y: xy }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant('move' as const), pid, x: xy, y: xy }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant('up' as const), pid, x: xy, y: xy }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('cancel' as const), pid }) },
  { weight: 1, arbitrary: fc.constant({ op: 'selectAll' as const }) },
  { weight: 1, arbitrary: fc.constant({ op: 'deleteSelected' as const }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('moveAll' as const), dx: fc.integer({ min: -50, max: 50 }), dy: fc.integer({ min: -50, max: 50 }) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('load' as const), elements: fc.uniqueArray(fc.oneof(nearElement, plainElement), { selector: (el) => el.id, maxLength: 6 }) }) }
);

/** What the engine may do with pointers: who owns the gesture, and whether two fingers turned it into a scroll. */
class GestureModel {
  owner: number | null = null;
  panning = false;
  touches = new Set<number>();
  tool: ToolType = 'select';
  active = true;

  reset() {
    this.owner = null;
    this.panning = false;
    this.touches.clear();
  }
}

let container: HTMLElement;
let engine: CanvasEngine;
let changes: AnchorElement[][];

function mountEngine() {
  container = document.createElement('div');
  document.body.appendChild(container);
  changes = [];
  engine = new CanvasEngine(container, { onElementsChange: (els) => changes.push(els) });
  engine.setActiveMode(true);
}

beforeEach(() => {
  vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('engine gesture properties (7a44e7e, 9a493d7, 98d04ec, ec4a45d)', () => {
  it('any sequence of pointers, tool switches and edits keeps every invariant', async () => {
    await fc.assert(
      // A pointer keeps its type for its whole life, so each id is one mouse, pen or finger.
      fc.property(fc.array(op, { maxLength: 60, size: 'max' }), fc.tuple(kind, kind, kind), (ops, kinds) => {
        mountEngine();
        const model = new GestureModel();
        model.tool = engine.getTool();
        const firstSeen = new Map<AnchorElement, string>();
        const see = (list: readonly AnchorElement[]) => list.forEach((el) => firstSeen.has(el) || firstSeen.set(el, JSON.stringify(el)));
        const canvas = container.querySelector('.page-anchor-active-canvas') as HTMLCanvasElement;
        const types = new Map<number, string>();

        try {
          for (const o of ops) {
            const before = engine.getElements().length;
            const changesBefore = changes.length;
            let mayAdd = false;
            let mayReport = true;

            switch (o.op) {
              case 'tool':
                engine.setTool(o.tool);
                model.tool = o.tool;
                model.reset();
                break;
              case 'active':
                engine.setActiveMode(o.on);
                model.active = o.on;
                model.reset();
                break;
              case 'down': {
                const pointerType = kinds[o.pid - 1];
                types.set(o.pid, pointerType);
                canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: o.x, clientY: o.y, button: 0, pointerId: o.pid, pointerType }));
                mayReport = pointerType === 'touch' || model.owner === o.pid;
                if (!model.active) break;
                if (pointerType === 'touch') {
                  if (model.owner === null && !model.panning) model.touches.clear();
                  model.touches.add(o.pid);
                  if (model.panning) break;
                  if (model.touches.size > 1) {
                    const fingers = new Set(model.touches);
                    model.reset();
                    model.touches = fingers;
                    model.panning = true;
                    break;
                  }
                  // A finger on empty space while selecting scrolls; either way the select tool draws nothing.
                  if (model.tool === 'select') {
                    model.owner = null;
                    model.panning = true;
                    break;
                  }
                }
                if (model.owner !== null && model.owner !== o.pid) break;
                // Pressed again after a lost pointerup: the gesture starts afresh.
                if (model.owner === o.pid) model.reset();
                model.owner = o.pid;
                break;
              }
              case 'move':
                window.dispatchEvent(new PointerEvent('pointermove', { clientX: o.x, clientY: o.y, pointerId: o.pid, pointerType: types.get(o.pid) }));
                mayReport = false;
                break;
              case 'up':
              case 'cancel': {
                const type = o.op === 'up' ? 'pointerup' : 'pointercancel';
                window.dispatchEvent(new PointerEvent(type, { clientX: o.op === 'up' ? o.x : 0, clientY: o.op === 'up' ? o.y : 0, pointerId: o.pid, pointerType: types.get(o.pid) }));
                model.touches.delete(o.pid);
                if (model.panning) {
                  if (model.touches.size === 0) model.panning = false;
                  break;
                }
                if (model.owner !== o.pid) break;
                mayAdd = model.tool === 'pen' || model.tool === 'highlighter' || isShapeType(model.tool);
                model.reset();
                break;
              }
              case 'selectAll':
                if (engine.getElements().length > 0) {
                  model.tool = 'select';
                  model.reset();
                }
                engine.selectAll();
                break;
              case 'deleteSelected':
                engine.deleteSelected();
                break;
              case 'moveAll':
                engine.moveAll(o.dx, o.dy);
                break;
              case 'load':
                see(o.elements);
                engine.setElements(o.elements);
                model.reset();
                break;
            }

            const after = engine.getElements();
            see(after);
            changes.slice(changesBefore).forEach(see);

            const ids = after.map((el) => el.id);
            expect(new Set(ids).size).toBe(ids.length);
            if (o.op !== 'load') expect(after.length - before).toBeLessThanOrEqual(mayAdd ? 1 : 0);
            expect(changes.length - changesBefore).toBeLessThanOrEqual(mayReport ? 1 : 0);
            if (changes.length > changesBefore) expect(changes[changes.length - 1].map((el) => el.id)).toEqual(ids);
          }
          // Snapshots share element objects, so an element handed out once must never change afterwards.
          for (const [el, json] of firstSeen) expect(JSON.stringify(el)).toBe(json);
        } finally {
          engine.destroy();
          container.remove();
        }
      }),
      { numRuns: 150 }
    );
  }, 60_000);
});

function rectAt(id: string, x: number, y: number, anchor?: ShapeElement['anchor']): ShapeElement {
  return { id, type: 'rect', startX: x, startY: y, endX: x + 60, endY: y + 40, strokeColor: '#000', strokeWidth: 2, opacity: 1, createdAt: 0, bbox: { minX: x - 5, minY: y - 5, maxX: x + 65, maxY: y + 45 }, ...(anchor ? { anchor } : {}) };
}

describe('drag properties (7a44e7e, ec4a45d, 98d04ec)', () => {
  it('a dragged drawing lands exactly where it was dropped, however far its anchor had moved', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -150, max: 150 }), fc.integer({ min: -100, max: 100 }), fc.integer({ min: -100, max: 100 }), fc.boolean(), (shift, dx, dy, anchoring) => {
        fc.pre(dx !== 0 || dy !== 0);
        mountEngine();
        const target = document.createElement('div');
        target.id = 'drop-anchor-target';
        target.textContent = 'An anchored paragraph';
        let top = 200;
        target.getBoundingClientRect = () => ({ left: 100, top, width: 400, height: 50, right: 500, bottom: top + 50, x: 100, y: top, toJSON: () => ({}) }) as DOMRect;
        document.body.appendChild(target);
        try {
          const rect = rectAt('anchored', 120, 210, createDOMAnchor(target));
          engine.setElements([rect]);
          top = 200 + shift;
          engine.setDomAnchoringEnabled(anchoring);
          const before = engine.getElementEffectiveBBox(engine.getElements()[0]).bbox;

          engine.setTool('select');
          const canvas = container.querySelector('.page-anchor-active-canvas') as HTMLCanvasElement;
          const grab = { x: (before.minX + before.maxX) / 2, y: (before.minY + before.maxY) / 2 };
          canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: grab.x, clientY: grab.y, button: 0, pointerId: 1 }));
          window.dispatchEvent(new PointerEvent('pointermove', { clientX: grab.x + dx, clientY: grab.y + dy, pointerId: 1 }));
          window.dispatchEvent(new PointerEvent('pointerup', { clientX: grab.x + dx, clientY: grab.y + dy, pointerId: 1 }));

          const after = engine.getElementEffectiveBBox(engine.getElements()[0]).bbox;
          expect(after.minX).toBeCloseTo(before.minX + dx, 6);
          expect(after.minY).toBeCloseTo(before.minY + dy, 6);
          expect(changes).toHaveLength(1);
          expect(rect.startX).toBe(120);
        } finally {
          engine.destroy();
          container.remove();
          target.remove();
        }
      }),
      { numRuns: 80 }
    );
  });

  it('moving everything shifts every drawing by exactly the offset and never edits the originals', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(plainElement, { selector: (el) => el.id, minLength: 1, maxLength: 8 }), fc.integer({ min: -300, max: 300 }), fc.integer({ min: -300, max: 300 }), (elements, dx, dy) => {
        fc.pre(dx !== 0 || dy !== 0);
        mountEngine();
        try {
          engine.setDomAnchoringEnabled(false);
          engine.setElements(elements);
          const loaded = engine.getElements();
          const frozen = JSON.stringify(loaded);
          engine.moveAll(dx, dy);
          const moved = engine.getElements();
          expect(JSON.stringify(loaded)).toBe(frozen);
          moved.forEach((el, i) => {
            expect(el).not.toBe(loaded[i]);
            expect(el.bbox.minX).toBeCloseTo(loaded[i].bbox.minX + dx, 6);
            expect(el.bbox.minY).toBeCloseTo(loaded[i].bbox.minY + dy, 6);
          });
        } finally {
          engine.destroy();
          container.remove();
        }
      }),
      { numRuns: 80 }
    );
  });
});
