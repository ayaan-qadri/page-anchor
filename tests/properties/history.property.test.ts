import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { HistoryManager } from '../../src/core/history';
import type { AnchorElement } from '../../src/types/engine.types';
import { anchorElement } from './arbitraries';

type Op =
  | { kind: 'push'; add: AnchorElement }
  | { kind: 'undo' }
  | { kind: 'redo' }
  | { kind: 'scribble' }
  | { kind: 'reset' };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('push' as const), add: anchorElement() }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'undo' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'redo' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'scribble' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'reset' as const }) }
);

class Model {
  undo: string[][] = [[]];
  redo: string[][] = [];
  push(state: string[]) {
    this.undo.push(state);
    if (this.undo.length > 51) this.undo.shift();
    this.redo = [];
  }
}

describe('history properties (7a44e7e)', () => {
  it('matches a reference undo/redo model, whatever callers do to the arrays they pass or get back', async () => {
    await fc.assert(
      fc.property(fc.array(op, { maxLength: 120, size: 'max' }), (ops) => {
        const history = new HistoryManager([]);
        const model = new Model();
        let current: AnchorElement[] = [];
        let lastHanded: AnchorElement[] | null = null;

        for (const o of ops) {
          if (o.kind === 'push') {
            current = [...current, o.add];
            history.pushState(current);
            model.push(current.map((el) => el.id));
            lastHanded = current;
          } else if (o.kind === 'undo') {
            const got = history.undo();
            if (model.undo.length > 1) {
              model.redo.push(model.undo.pop()!);
              const want = model.undo[model.undo.length - 1];
              expect(got?.map((el) => el.id)).toEqual(want);
              current = got!;
              lastHanded = got;
            } else {
              expect(got).toBeNull();
            }
          } else if (o.kind === 'redo') {
            const got = history.redo();
            if (model.redo.length > 0) {
              const next = model.redo.pop()!;
              model.undo.push(next);
              expect(got?.map((el) => el.id)).toEqual(next);
              current = got!;
              lastHanded = got;
            } else {
              expect(got).toBeNull();
            }
          } else if (o.kind === 'scribble') {
            // The pushed or returned array is the caller's; changing it must not rewrite history.
            if (lastHanded) {
              lastHanded.length = 0;
              current = [];
            }
          } else {
            history.reset([]);
            model.undo = [[]];
            model.redo = [];
            current = [];
            lastHanded = null;
          }
          expect(history.canUndo()).toBe(model.undo.length > 1);
          expect(history.canRedo()).toBe(model.redo.length > 0);
        }
      })
    );
  });

  it('undo followed by redo returns exactly the state that was undone', async () => {
    await fc.assert(
      fc.property(fc.array(fc.array(anchorElement(), { maxLength: 4 }), { minLength: 1, maxLength: 60 }), (states) => {
        const history = new HistoryManager([]);
        for (const s of states) history.pushState(s);
        const last = states[states.length - 1];
        history.undo();
        const redone = history.redo();
        expect(redone).toHaveLength(last.length);
        redone!.forEach((el, i) => expect(el).toBe(last[i]));
      })
    );
  });
});
