import * as fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_DELETED_IDS, mergeDeletedIds, mergePageElements } from '../../src/core/merge';
import { clearPageData, importDataFromJson, revisionOf, savePageData, savePageSnapshot, takePageSnapshot, type SyncBase } from '../../src/core/storage';
import type { AnchorElement } from '../../src/types/engine.types';
import { anchorElement, edited, elementList, ids, installFakeStorage } from './arbitraries';

/** A base page, what this tab did to it, and what another tab did to it. */
const threeWay = elementList({ maxLength: 10 }).chain((base) =>
  fc
    .record({
      keptLocal: fc.subarray(base),
      changedLocal: fc.subarray(base),
      addedLocal: elementList({ maxLength: 4 }),
      keptRemote: fc.subarray(base),
      changedRemote: fc.subarray(base),
      addedRemote: elementList({ maxLength: 4 }),
      remoteDeleted: fc.subarray(ids(base)),
    })
    .map((p) => {
      const side = (kept: AnchorElement[], changed: AnchorElement[], added: AnchorElement[]) => {
        const changedIds = new Set(ids(changed));
        return [...kept.map((el) => (changedIds.has(el.id) ? edited(el) : el)), ...added];
      };
      const local = side(p.keptLocal, p.changedLocal, p.addedLocal);
      // Storage hands every tab fresh copies, so nothing remote is identical to this tab's objects.
      const remote = side(p.keptRemote, p.changedRemote, p.addedRemote).map((el) => ({ ...el }));
      return { base, local, remote, remoteDeleted: p.remoteDeleted };
    })
);

describe('merge properties (018fe62, eaf063e)', () => {
  it('never produces duplicate ids', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local, remote, remoteDeleted }) => {
        const merged = ids(mergePageElements(base, local, remote, remoteDeleted));
        expect(new Set(merged).size).toBe(merged.length);
      })
    );
  });

  it('keeps every drawing this tab added or changed', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local, remote, remoteDeleted }) => {
        const merged = mergePageElements(base, local, remote, remoteDeleted);
        const baseById = new Map(base.map((el) => [el.id, el]));
        for (const el of local) if (baseById.get(el.id) !== el) expect(merged).toContain(el);
      })
    );
  });

  it('never brings back a drawing this tab deleted', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local, remote, remoteDeleted }) => {
        const merged = new Set(ids(mergePageElements(base, local, remote, remoteDeleted)));
        const localIds = new Set(ids(local));
        for (const el of base) if (!localIds.has(el.id)) expect(merged.has(el.id)).toBe(false);
      })
    );
  });

  it('keeps every drawing another tab added', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local, remote, remoteDeleted }) => {
        const merged = mergePageElements(base, local, remote, remoteDeleted);
        const baseIds = new Set(ids(base));
        for (const el of remote) if (!baseIds.has(el.id)) expect(merged.map((m) => m.id)).toContain(el.id);
      })
    );
  });

  it('takes the stored version of a drawing this tab did not touch', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local, remote, remoteDeleted }) => {
        const merged = mergePageElements(base, local, remote, remoteDeleted);
        const localById = new Map(local.map((el) => [el.id, el]));
        const baseById = new Map(base.map((el) => [el.id, el]));
        for (const r of remote) {
          const l = localById.get(r.id);
          if (l && baseById.get(r.id) === l) expect(merged).toContain(r);
        }
      })
    );
  });

  it('restores an untouched drawing missing from storage unless its deletion was recorded', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local, remote, remoteDeleted }) => {
        const merged = new Set(ids(mergePageElements(base, local, remote, remoteDeleted)));
        const remoteIds = new Set(ids(remote));
        const deleted = new Set(remoteDeleted);
        const baseById = new Map(base.map((el) => [el.id, el]));
        for (const l of local) {
          if (baseById.get(l.id) !== l || remoteIds.has(l.id)) continue;
          expect(merged.has(l.id)).toBe(!deleted.has(l.id));
        }
      })
    );
  });

  it('returns storage unchanged when this tab has no edits', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, remote }) => {
        const remoteIds = new Set(ids(remote));
        const recorded = ids(base).filter((id) => !remoteIds.has(id));
        expect(mergePageElements(base, base, remote, recorded)).toEqual(remote);
      })
    );
  });

  it('a removed page keeps exactly the work this tab did since', async () => {
    await fc.assert(
      fc.property(threeWay, ({ base, local }) => {
        const baseById = new Map(base.map((el) => [el.id, el]));
        expect(mergePageElements(base, local, null)).toEqual(local.filter((el) => baseById.get(el.id) !== el));
      })
    );
  });

  it('records every id this tab deleted, newest last, capped', async () => {
    await fc.assert(
      fc.property(elementList({ maxLength: 20 }), fc.array(fc.uuid(), { maxLength: 30 }), fc.nat(), (base, remoteDeleted, seed) => {
        const local = base.filter((_, i) => (seed >> i % 30) & 1);
        const out = mergeDeletedIds(base, local, remoteDeleted);
        const localIds = new Set(ids(local));
        expect(out.length).toBeLessThanOrEqual(MAX_DELETED_IDS);
        expect(new Set(out).size).toBe(out.length);
        for (const el of base) if (!localIds.has(el.id)) expect(out).toContain(el.id);
      })
    );
  });

  it('keeps the newest ids when more than the cap were deleted', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: MAX_DELETED_IDS + 1, max: MAX_DELETED_IDS * 2 }), (n) => {
        const remote = Array.from({ length: n }, (_, i) => `r${i}`);
        const out = mergeDeletedIds([], [], remote);
        expect(out).toEqual(remote.slice(-MAX_DELETED_IDS));
      }),
      { numRuns: 20 }
    );
  });
});

/** One open tab, syncing the way page-app does. */
interface Tab {
  local: AnchorElement[];
  base: SyncBase;
  dirty: boolean;
}

const URL = 'https://example.com/page';
const KEY = `page_anchor_data:${URL}`;

async function sync(tab: Tab): Promise<void> {
  const result = await savePageData(URL, tab.local, 'Page', undefined, tab.base, !tab.dirty);
  if (result.mergedRemote) tab.local = result.data?.elements ?? [];
  tab.base = { elements: tab.local, revision: revisionOf(result.data) };
  tab.dirty = false;
}

type Op =
  | { kind: 'add'; tab: number; el: AnchorElement }
  | { kind: 'delete'; tab: number; pick: number }
  | { kind: 'change'; tab: number; pick: number }
  | { kind: 'clear'; tab: number }
  | { kind: 'sync'; tab: number };

const TABS = 3;
const tabIndex = fc.nat({ max: TABS - 1 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('add' as const), tab: tabIndex, el: anchorElement() }),
  fc.record({ kind: fc.constant('delete' as const), tab: tabIndex, pick: fc.nat() }),
  fc.record({ kind: fc.constant('change' as const), tab: tabIndex, pick: fc.nat() }),
  fc.record({ kind: fc.constant('clear' as const), tab: tabIndex }),
  fc.record({ kind: fc.constant('sync' as const), tab: tabIndex })
);

describe('multi-tab sync properties (7080d10, 018fe62, eaf063e)', () => {
  let storage: ReturnType<typeof installFakeStorage>;
  beforeEach(() => {
    storage = installFakeStorage();
  });

  it('tabs converge on every drawing added and none deleted, in any order of edits and saves', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 40, size: 'max' }), async (ops) => {
        for (const key of Object.keys(storage.store)) delete storage.store[key];
        const tabs: Tab[] = Array.from({ length: TABS }, () => ({ local: [], base: { elements: [], revision: null }, dirty: false }));
        const added = new Set<string>();
        const deleted = new Set<string>();
        const changed = new Set<string>();

        for (const o of ops) {
          const tab = tabs[o.tab];
          if (o.kind === 'sync') {
            await sync(tab);
            continue;
          }
          if (o.kind === 'add') {
            if (added.has(o.el.id)) continue;
            added.add(o.el.id);
            tab.local = [...tab.local, o.el];
          } else if (o.kind === 'clear') {
            tab.local.forEach((el) => deleted.add(el.id));
            tab.local = [];
          } else {
            if (tab.local.length === 0) continue;
            const i = o.pick % tab.local.length;
            const target = tab.local[i];
            if (o.kind === 'delete') {
              deleted.add(target.id);
              tab.local = tab.local.filter((_, j) => j !== i);
            } else {
              changed.add(target.id);
              tab.local = tab.local.map((el, j) => (j === i ? edited(el) : el));
            }
          }
          tab.dirty = true;
        }

        for (let round = 0; round < 2; round++) for (const tab of tabs) await sync(tab);

        const stored = new Set(ids((storage.store[KEY] as { elements?: AnchorElement[] } | undefined)?.elements ?? []));
        for (const tab of tabs) expect(new Set(ids(tab.local))).toEqual(stored);
        for (const id of added) if (!deleted.has(id)) expect(stored.has(id)).toBe(true);
        for (const id of deleted) if (!changed.has(id)) expect(stored.has(id)).toBe(false);
      }),
      { numRuns: 150 }
    );
  });

  it('an idle tab never brings back drawings another tab deleted, however many', async () => {
    await fc.assert(
      fc.asyncProperty(fc.noBias(fc.integer({ min: 0, max: 40 })), fc.noBias(fc.integer({ min: 1, max: MAX_DELETED_IDS * 2 })), async (keep, removed) => {
        for (const key of Object.keys(storage.store)) delete storage.store[key];
        const all = Array.from({ length: keep + removed }, (_, i) => ({ id: `e${i}`, type: 'line', startX: i, startY: 0, endX: i, endY: 1, strokeColor: '#000', strokeWidth: 1, opacity: 1, createdAt: 0, bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } }) as AnchorElement);
        const writer: Tab = { local: all, base: { elements: [], revision: null }, dirty: true };
        await sync(writer);
        const idle: Tab = { local: writer.local, base: { ...writer.base }, dirty: false };

        writer.local = writer.local.slice(0, keep);
        writer.dirty = true;
        await sync(writer);
        await sync(idle);

        expect(ids(idle.local)).toEqual(ids(writer.local));
      }),
      { numRuns: 25 }
    );
  });

  it('a cleared page stays cleared when a tab that never saw its drawings saves the page again', async () => {
    await fc.assert(
      fc.asyncProperty(elementList({ minLength: 1 }), elementList({ minLength: 1 }), fc.boolean(), async (cleared, fresh, clearFromList) => {
        for (const key of Object.keys(storage.store)) delete storage.store[key];
        fc.pre(!fresh.some((f) => cleared.some((c) => c.id === f.id)));
        const late: Tab = { local: fresh, base: { elements: [], revision: null }, dirty: true };
        const writer: Tab = { local: cleared, base: { elements: [], revision: null }, dirty: true };
        await sync(writer);
        const idle: Tab = { local: writer.local, base: { ...writer.base }, dirty: false };

        if (clearFromList) {
          writer.local = [];
          writer.dirty = true;
          await sync(writer);
        } else {
          await clearPageData(URL);
        }
        await sync(late);
        await sync(idle);

        expect(ids(idle.local).sort()).toEqual(ids(fresh).sort());
        expect(ids((storage.store[KEY] as { elements: AnchorElement[] }).elements).sort()).toEqual(ids(fresh).sort());
      }),
      { numRuns: 80 }
    );
  });

  it('a restored backup is never undone by an idle tab that has the page open', async () => {
    await fc.assert(
      fc.asyncProperty(elementList({ minLength: 1 }), elementList(), async (before, backupExtra) => {
        for (const key of Object.keys(storage.store)) delete storage.store[key];
        const tab: Tab = { local: before, base: { elements: [], revision: null }, dirty: true };
        await sync(tab);

        const restored = [...before.filter((_, i) => i % 2 === 0), ...backupExtra.filter((el) => !before.some((b) => b.id === el.id))];
        const backup = { ['page_anchor_data:' + URL]: { url: URL, normalizedUrl: URL, pageTitle: 'Page', updatedAt: 1, elements: restored } };
        expect(await importDataFromJson(JSON.stringify(backup))).toBe(true);
        await sync(tab);

        expect(ids(tab.local)).toEqual(ids(restored));
      }),
      { numRuns: 60 }
    );
  });

  it('a snapshot handed to another context saves the same as saving in place', async () => {
    await fc.assert(
      fc.asyncProperty(threeWay, async ({ base, local, remote }) => {
        const seed = { ['page_anchor_data:' + URL]: { url: URL, normalizedUrl: URL, pageTitle: 'Page', updatedAt: 1, revision: 'r1', elements: remote } };
        const syncBase: SyncBase = { elements: base, revision: 'r0' };

        storage = installFakeStorage(seed);
        await savePageData(URL, local, 'Page', undefined, syncBase);
        const direct = storage.store[KEY] as { elements: AnchorElement[] } | undefined;

        storage = installFakeStorage(seed);
        // Messaging serializes the snapshot, so even an object shared by elements and base arrives as two copies.
        await savePageSnapshot(JSON.parse(JSON.stringify(takePageSnapshot(URL, local, 'Page', undefined, syncBase))));
        const handed = storage.store[KEY] as { elements: AnchorElement[] } | undefined;

        const asSent = (list: AnchorElement[] = []) => JSON.parse(JSON.stringify(list));
        expect(asSent(handed?.elements)).toEqual(asSent(direct?.elements));
      }),
      { numRuns: 80 }
    );
  });
});
