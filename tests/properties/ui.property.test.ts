import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasEngine } from '../../src/core/engine';
import { HistoryManager } from '../../src/core/history';
import { DEFAULT_SETTINGS } from '../../src/core/storage';
import { TextEditorOverlay } from '../../src/ui/text-editor';
import { FloatingToolbar } from '../../src/ui/toolbar';
import type { ExtensionSettings } from '../../src/types/storage.types';

function setScroll(x: number, y: number) {
  Object.defineProperty(window, 'scrollX', { value: x, writable: true, configurable: true });
  Object.defineProperty(window, 'scrollY', { value: y, writable: true, configurable: true });
}

afterEach(() => {
  setScroll(0, 0);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('text editor properties (2304756)', () => {
  it('opens the editor where the note will be drawn, at any scroll position', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 20000 }), fc.integer({ min: 0, max: 20000 }), fc.integer({ min: 0, max: 30000 }), fc.integer({ min: 0, max: 30000 }), (sx, sy, x, y) => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const editor = new TextEditorOverlay(container);
        try {
          setScroll(sx, sy);
          editor.open({ x, y }, { fontSize: 18, fontColor: '#fff', bgColor: 'transparent' }, vi.fn());
          const wrapper = container.querySelector('.pa-text-input-wrapper') as HTMLElement;
          const left = parseFloat(wrapper.style.left);
          const viewRight = sx + (document.documentElement.clientWidth || window.innerWidth) - 8;
          expect(wrapper.style.top).toBe(`${y}px`);
          // Only ever nudged left to stay inside the visible width, never shifted by the scroll offset.
          expect(left).toBeLessThanOrEqual(x);
          expect(left).toBeGreaterThanOrEqual(Math.min(x, sx + 8));
          if (x <= viewRight - wrapper.offsetWidth) expect(left).toBe(x);
        } finally {
          editor.close();
          container.remove();
        }
      })
    );
  });
});

describe('toolbar position properties (c080cc9, d3c2345)', () => {
  it('a saved position is kept on screen at any window size, and never rewritten by a resize', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -5000, max: 10000 }), fc.integer({ min: -5000, max: 10000 }), fc.integer({ min: 200, max: 3000 }), fc.integer({ min: 200, max: 2000 }), (x, y, width, height) => {
        vi.stubGlobal('innerWidth', width);
        vi.stubGlobal('innerHeight', height);
        const container = document.createElement('div');
        document.body.appendChild(container);
        const engine = new CanvasEngine(container, {});
        const onSettingsUpdate = vi.fn();
        const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, shortcuts: { ...DEFAULT_SETTINGS.shortcuts }, toolbarPosition: { x, y } };
        const toolbar = new FloatingToolbar(container, engine, new HistoryManager([]), new TextEditorOverlay(container), settings, { onSettingsUpdate });
        try {
          toolbar.setDrawingMode(true);
          window.dispatchEvent(new Event('resize'));
          const wrapper = container.querySelector('.pa-toolbar-wrapper') as HTMLElement;
          const left = parseFloat(wrapper.style.left);
          const top = parseFloat(wrapper.style.top);
          expect(left).toBeGreaterThanOrEqual(0);
          expect(top).toBeGreaterThanOrEqual(0);
          expect(left).toBeLessThan(width);
          expect(top).toBeLessThan(height);
          if (x >= 16 && x <= width - 440 - 16) expect(left).toBe(x);
          expect((toolbar as unknown as { settings: ExtensionSettings }).settings.toolbarPosition).toEqual({ x, y });
          expect(onSettingsUpdate).not.toHaveBeenCalled();
        } finally {
          toolbar.destroy();
          engine.destroy();
          container.remove();
        }
      }),
      { numRuns: 60 }
    );
  }, 60_000);
});
