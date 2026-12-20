import * as fc from 'fast-check';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initOptions } from '../../entrypoints/options/options';
import { CanvasEngine } from '../../src/core/engine';
import { HistoryManager } from '../../src/core/history';
import { DEFAULT_SETTINGS } from '../../src/core/storage';
import { AreaSelector } from '../../src/ui/area-select';
import { SHADOW_STYLES } from '../../src/ui/styles';
import { TextEditorOverlay } from '../../src/ui/text-editor';
import { FloatingToolbar } from '../../src/ui/toolbar';
import type { ExtensionSettings } from '../../src/types/storage.types';

function mountToolbar() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const engine = new CanvasEngine(container, {});
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, shortcuts: { ...DEFAULT_SETTINGS.shortcuts } };
  const toolbar = new FloatingToolbar(container, engine, new HistoryManager([]), new TextEditorOverlay(container), settings, {});
  toolbar.setDrawingMode(true);
  const destroy = () => {
    toolbar.destroy();
    engine.destroy();
    container.remove();
  };
  return { container, toolbar, settings: () => (toolbar as unknown as { settings: ExtensionSettings }).settings, destroy };
}

/** The declarations of the first rule whose selector is exactly `selector`. */
function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

type Move = { kind: 'drag'; dx: number; dy: number } | { kind: 'nudge'; key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' };
const move: fc.Arbitrary<Move> = fc.oneof(
  fc.record({ kind: fc.constant('drag' as const), dx: fc.integer({ min: -400, max: 400 }), dy: fc.integer({ min: -300, max: 300 }) }),
  fc.record({ kind: fc.constant('nudge' as const), key: fc.constantFrom('ArrowUp' as const, 'ArrowDown' as const, 'ArrowLeft' as const, 'ArrowRight' as const) })
);

describe('toolbar repositioning properties (d1b35b9, 004ff52, d3c2345)', () => {
  it('the centring transform never animates against a pixel position, and every move is saved as applied', async () => {
    expect(ruleBody(SHADOW_STYLES, '.pa-toolbar-wrapper')).not.toMatch(/transition[^;]*transform/);
    await fc.assert(
      fc.property(fc.array(move, { minLength: 1, maxLength: 8 }), (moves) => {
        vi.useFakeTimers();
        const { container, settings, destroy } = mountToolbar();
        try {
          const wrapper = container.querySelector('.pa-toolbar-wrapper') as HTMLElement;
          const handle = container.querySelector('.pa-drag-handle') as HTMLElement;
          handle.setPointerCapture = vi.fn();
          wrapper.getBoundingClientRect = () => {
            const left = parseFloat(wrapper.style.left) || 100;
            const top = parseFloat(wrapper.style.top) || 24;
            return { left, top, width: 440, height: 50, right: left + 440, bottom: top + 50, x: left, y: top, toJSON: () => ({}) } as DOMRect;
          };
          for (const m of moves) {
            const before = wrapper.style.left;
            if (m.kind === 'drag') {
              handle.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 300, clientY: 40, pointerId: 1, bubbles: true }));
              handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 300 + m.dx, clientY: 40 + m.dy, pointerId: 1, bubbles: true }));
              handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
            } else {
              handle.dispatchEvent(new KeyboardEvent('keydown', { key: m.key, bubbles: true }));
            }
            if (wrapper.style.left.endsWith('px')) expect(wrapper.style.transform).toBe('none');
            if (wrapper.style.left !== before || m.kind === 'nudge') {
              expect(settings().toolbarPosition).toEqual({ x: parseFloat(wrapper.style.left), y: parseFloat(wrapper.style.top) });
            }
          }
        } finally {
          destroy();
          vi.useRealTimers();
        }
      }),
      { numRuns: 40 }
    );
  }, 60_000);
});

type MenuKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';

describe('toolbar menu properties (c080cc9)', () => {
  it('in any menu, any run of arrow, Home and End keys keeps focus on the item a wrapping list would, and Escape returns to the trigger', async () => {
    await fc.assert(
      fc.property(fc.nat(), fc.array(fc.constantFrom<MenuKey>('ArrowDown', 'ArrowUp', 'Home', 'End'), { maxLength: 20 }), (pick, keys) => {
        const { container, destroy } = mountToolbar();
        try {
          const triggers = [...container.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')];
          expect(triggers.length).toBeGreaterThan(0);
          const trigger = triggers[pick % triggers.length];
          trigger.focus();
          trigger.click();
          const items = [...container.querySelectorAll<HTMLElement>('.pa-menu.open [role^="menuitem"]')];
          expect(items.length).toBeGreaterThan(0);
          for (const item of items) expect(item.tabIndex).toBe(-1);
          let at = 0;
          expect(document.activeElement).toBe(items[at]);
          for (const key of keys) {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
            at = key === 'Home' ? 0 : key === 'End' ? items.length - 1 : (at + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            expect(document.activeElement).toBe(items[at]);
          }
          document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          expect(trigger.getAttribute('aria-expanded')).toBe('false');
          expect(document.activeElement).toBe(trigger);
        } finally {
          destroy();
        }
      }),
      { numRuns: 60 }
    );
  }, 60_000);
});

describe('focus indicator properties (6a421ef)', () => {
  it('no control on the toolbar or the settings page turns off its focus outline inline', async () => {
    const { container, destroy } = mountToolbar();
    let html = fs.readFileSync(path.resolve(__dirname, '../../entrypoints/options/index.html'), 'utf-8');
    html = html.replace(/<link[^>]*>/gi, '').replace(/<script[^>]*>.*?<\/script>/gi, '');
    const page = document.createElement('div');
    page.innerHTML = html;
    document.body.appendChild(page);
    try {
      const focusable = [...container.querySelectorAll<HTMLElement>('button, select, input, [tabindex]'), ...page.querySelectorAll<HTMLElement>('button, select, input, a, [tabindex]')];
      await fc.assert(
        fc.property(fc.constantFrom(...focusable), (el) => {
          expect(el.style.outline).not.toMatch(/^(none|0)/);
          expect(el.style.outlineStyle).not.toBe('none');
        }),
        { numRuns: Math.max(100, focusable.length * 3) }
      );
      expect(SHADOW_STYLES).toMatch(/:focus-visible/);
    } finally {
      destroy();
    }
  });
});

describe('settings switch properties (84f92fb)', () => {
  it('any run of clicks on any part of a switch flips its setting once per click', async () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../entrypoints/options/options.css'), 'utf-8');
    // A decorative track painted over the checkbox must let clicks through to it.
    expect(ruleBody(css, '  .pa-switch-track')).toMatch(/pointer-events-none/);

    let html = fs.readFileSync(path.resolve(__dirname, '../../entrypoints/options/index.html'), 'utf-8');
    html = html.replace(/<link[^>]*>/gi, '').replace(/<script[^>]*>.*?<\/script>/gi, '');
    document.body.innerHTML = html;
    const switches = [...document.querySelectorAll<HTMLLabelElement>('label.pa-switch')];
    expect(switches.length).toBeGreaterThan(0);
    for (const s of switches) {
      const overlays = [...s.children].filter((c) => c.tagName !== 'INPUT');
      for (const o of overlays) expect(o.getAttribute('class') ?? '').toMatch(/pa-switch-track|pointer-events-none/);
    }

    await fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 12 }), (clicks) => {
        const start = switches.map((s) => s.querySelector('input')!.checked);
        const flips = switches.map(() => 0);
        for (const [which, part] of clicks) {
          const s = switches[which % switches.length];
          const parts = [s, ...s.querySelectorAll<HTMLElement>('*')];
          parts[part % parts.length].click();
          flips[which % switches.length]++;
        }
        switches.forEach((s, i) => expect(s.querySelector('input')!.checked).toBe(flips[i] % 2 === 1 ? !start[i] : start[i]));
      })
    );
  });

  it('the settings page wires every switch to its stored setting', async () => {
    const store: Record<string, unknown> = {};
    let html = fs.readFileSync(path.resolve(__dirname, '../../entrypoints/options/index.html'), 'utf-8');
    html = html.replace(/<link[^>]*>/gi, '').replace(/<script[^>]*>.*?<\/script>/gi, '');
    document.body.innerHTML = html;
    const area = {
      get: vi.fn(async (key: string | null) => (typeof key === 'string' ? { [key]: store[key] } : { ...store })),
      set: vi.fn(async (data: Record<string, unknown>) => void Object.assign(store, data)),
      remove: vi.fn(async () => {}),
    };
    vi.stubGlobal('chrome', { runtime: { openOptionsPage: vi.fn() }, storage: { sync: area, local: area } });
    await initOptions();
    const inputs = [...document.querySelectorAll<HTMLInputElement>('label.pa-switch input[type="checkbox"]')];

    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(), { minLength: 1, maxLength: 6 }), async (picks) => {
        for (const p of picks) inputs[p % inputs.length].closest('label')!.querySelector('span')!.click();
        await new Promise((r) => setTimeout(r, 40));
        const saved = (store.page_anchor_settings ?? {}) as Record<string, unknown>;
        const byId: Record<string, string> = { 'pref-dom-anchoring': 'domAnchoringEnabled', 'pref-stroke-simplification': 'strokeSimplification' };
        for (const input of inputs) if (byId[input.id]) expect(saved[byId[input.id]]).toBe(input.checked);
      }),
      { numRuns: 20 }
    );
  }, 60_000);
});

type AreaKey = { key: 'Enter' | 'Escape' | 'a'; on: 'layer' | number };

describe('capture area properties (eaf063e)', () => {
  it('Enter captures the whole screen only from the layer itself, never from a focused button, and Escape closes once', async () => {
    await fc.assert(
      fc.property(fc.array(fc.record({ key: fc.constantFrom<AreaKey['key']>('Enter', 'Escape', 'a'), on: fc.oneof(fc.constant('layer' as const), fc.nat()) }), { maxLength: 10 }), (keys) => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const onClose = vi.fn();
        const selector = new AreaSelector(container, { capture: vi.fn(), onSave: vi.fn(), onError: vi.fn(), onClose });
        try {
          const layer = container.querySelector('.pa-area') as HTMLElement;
          const actions = container.querySelector('.pa-area-actions') as HTMLElement;
          let selected = false;
          let closed = false;
          for (const k of keys) {
            const buttons = [...layer.querySelectorAll<HTMLButtonElement>('button')].filter((b) => !b.closest('[hidden]'));
            const target = k.on === 'layer' || buttons.length === 0 ? layer : buttons[k.on % buttons.length];
            target.dispatchEvent(new KeyboardEvent('keydown', { key: k.key, bubbles: true, composed: true, cancelable: true }));
            if (closed) continue;
            if (k.key === 'Escape') closed = true;
            else if (k.key === 'Enter' && target === layer) selected = true;
            if (!closed) expect(actions.hidden).toBe(!selected);
          }
          expect(onClose).toHaveBeenCalledTimes(closed ? 1 : 0);
        } finally {
          (selector as unknown as { close?: () => void }).close?.();
          container.remove();
        }
      })
    );
  });
});
