import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_RESERVED_CONFLICTS,
  DEFAULT_SHORTCUTS,
  ShortcutManager,
  getBrowserShortcutConflict,
  normalizeKeyEvent,
  type ShortcutAction,
} from '../../src/core/shortcuts';
import { settingsFromStored } from '../../src/core/storage';

const platforms = ['Win32', 'MacIntel', 'Linux x86_64'] as const;
const platform = fc.constantFrom(...platforms);

function onPlatform(name: string) {
  Object.defineProperty(navigator, 'platform', { value: name, configurable: true });
}

const modifiers = fc.record({ ctrlKey: fc.boolean(), metaKey: fc.boolean(), altKey: fc.boolean(), shiftKey: fc.boolean() });
const letter = fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz');
const digit = fc.constantFrom(...'0123456789');

/** What a layout may put in `key` for a physical key: the Latin letter, a non-Latin letter, or an Option-composed symbol. */
const physicalKey = fc.oneof(
  letter.map((l) => ({ code: `Key${l.toUpperCase()}`, physical: l })),
  digit.map((d) => ({ code: `Digit${d}`, physical: d }))
);
const layoutChar = fc.constantFrom('\u0436', '\u0444', '\u03bb', '\u05e9', '\u3093', '\u2202', '\u00df', '\u00a9', '\u00ac', '\u02d9', '\u00f8');

const keystroke = fc.record({ mods: modifiers, key: fc.oneof(physicalKey.map((p) => ({ key: p.physical, code: p.code })), fc.constantFrom({ key: 'Delete', code: 'Delete' }, { key: 'Escape', code: 'Escape' }, { key: ' ', code: 'Space' }, { key: 'F2', code: 'F2' })) });

function event(stroke: { mods: Record<string, boolean>; key: { key: string; code: string } }): KeyboardEvent {
  return { ...stroke.mods, key: stroke.key.key, code: stroke.key.code } as KeyboardEvent;
}

function reload(binding: string): string {
  return settingsFromStored({ shortcuts: { 'tool-pen': binding } }).shortcuts['tool-pen'];
}

const unbound = Object.fromEntries(Object.keys(DEFAULT_SHORTCUTS).map((a) => [a, ''])) as Record<ShortcutAction, string>;

afterEach(() => onPlatform('Win32'));

describe('shortcut recording properties (eaf063e, 104ac33)', () => {
  it('a recorded shortcut is unchanged by a save and reload, on every platform', async () => {
    await fc.assert(
      fc.property(platform, keystroke, (p, stroke) => {
        onPlatform(p);
        const recorded = normalizeKeyEvent(event(stroke));
        expect(reload(recorded)).toBe(recorded);
      })
    );
  });

  it('two keystrokes with different modifiers never reload as the same shortcut', async () => {
    await fc.assert(
      fc.property(platform, keystroke, modifiers, (p, stroke, otherMods) => {
        fc.pre(JSON.stringify(otherMods) !== JSON.stringify(stroke.mods));
        onPlatform(p);
        const a = reload(normalizeKeyEvent(event(stroke)));
        const b = reload(normalizeKeyEvent(event({ ...stroke, mods: otherMods })));
        expect(a).not.toBe(b);
      })
    );
  });

  it('a reloaded shortcut still fires for the keystroke that recorded it', async () => {
    await fc.assert(
      fc.property(platform, keystroke, (p, stroke) => {
        onPlatform(p);
        const manager = new ShortcutManager({}, () => true);
        manager.setShortcuts({ ...unbound, 'tool-pen': reload(normalizeKeyEvent(event(stroke))) });
        const fired = vi.fn();
        manager.addListener(fired);
        manager.attach();
        try {
          document.body.dispatchEvent(new KeyboardEvent('keydown', { ...stroke.mods, key: stroke.key.key, code: stroke.key.code, bubbles: true }));
        } finally {
          manager.detach();
        }
        expect(fired.mock.calls.map(([action]) => action)).toContain('tool-pen');
      })
    );
  });
});

describe('keyboard layout properties (7080d10)', () => {
  it('Option and non-Latin layouts resolve to the physical letter or digit', async () => {
    await fc.assert(
      fc.property(platform, modifiers, physicalKey, layoutChar, fc.boolean(), (p, mods, phys, char, useAlt) => {
        onPlatform(p);
        const altKey = useAlt || mods.altKey;
        const combo = normalizeKeyEvent({ ...mods, altKey, key: char, code: phys.code } as KeyboardEvent);
        expect(combo.split('+').pop()).toBe(phys.physical);
      })
    );
  });

  it('without Option, a Latin layout keeps the letter it types, wherever that key sits', async () => {
    await fc.assert(
      fc.property(platform, modifiers, letter, physicalKey, (p, mods, typed, phys) => {
        onPlatform(p);
        const combo = normalizeKeyEvent({ ...mods, altKey: false, key: typed, code: phys.code } as KeyboardEvent);
        expect(combo.split('+').pop()).toBe(typed);
      })
    );
  });
});

const ancestor = fc.constantFrom(
  { tag: 'div', editable: false },
  { tag: 'span', editable: false },
  { tag: 'section', editable: false },
  { tag: 'button', editable: false },
  { tag: 'div', attrs: { role: 'button' }, editable: false },
  { tag: 'div', attrs: { contenteditable: 'false' }, editable: false },
  { tag: 'div', attrs: { contenteditable: 'true' }, editable: true },
  { tag: 'div', attrs: { contenteditable: '' }, editable: true },
  { tag: 'div', attrs: { role: 'textbox' }, editable: true },
  { tag: 'div', attrs: { role: 'Combobox' }, editable: true },
  { tag: 'div', attrs: { role: 'searchbox' }, editable: true },
  { tag: 'div', attrs: { role: 'spinbutton' }, editable: true }
);
const leaf = fc.oneof(ancestor, fc.constantFrom({ tag: 'input', editable: true }, { tag: 'textarea', editable: true }, { tag: 'select', editable: true }));

describe('typing guard properties (ec4a45d, 7080d10)', () => {
  it('a shortcut fires only when nothing on the event path is a text field, across shadow roots', async () => {
    await fc.assert(
      fc.property(fc.array(ancestor, { maxLength: 4 }), leaf, fc.option(fc.nat({ max: 4 }), { nil: undefined }), (chain, target, shadowAt) => {
        const manager = new ShortcutManager({ ...DEFAULT_SHORTCUTS }, () => true);
        const fired = vi.fn();
        manager.addListener(fired);
        manager.attach();
        const root = document.createElement('div');
        document.body.appendChild(root);
        try {
          let parent: Element | ShadowRoot = root;
          [...chain, target].forEach((spec, depth) => {
            if (depth === shadowAt && parent instanceof Element && !['input', 'textarea', 'select', 'button'].includes(parent.tagName.toLowerCase())) parent = parent.attachShadow({ mode: 'open' });
            const el = document.createElement(spec.tag);
            for (const [k, v] of Object.entries((spec as { attrs?: Record<string, string> }).attrs ?? {})) el.setAttribute(k, v);
            parent.appendChild(el);
            parent = el;
          });
          (parent as Element).dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', bubbles: true, composed: true, cancelable: true }));
        } finally {
          root.remove();
          manager.detach();
        }
        const typing = [...chain, target].some((spec) => spec.editable);
        expect(fired).toHaveBeenCalledTimes(typing ? 0 : 1);
      })
    );
  });
});

describe('drawing-off properties (bb850a0)', () => {
  it('with drawing off, no keystroke reaches anything but the toolbar toggles', async () => {
    await fc.assert(
      fc.property(platform, keystroke, (p, stroke) => {
        onPlatform(p);
        const manager = new ShortcutManager({ ...DEFAULT_SHORTCUTS }, () => false);
        const fired = vi.fn();
        manager.addListener(fired);
        manager.attach();
        try {
          document.body.dispatchEvent(new KeyboardEvent('keydown', { ...stroke.mods, key: stroke.key.key, code: stroke.key.code, bubbles: true, cancelable: true }));
        } finally {
          manager.detach();
        }
        for (const [action] of fired.mock.calls) expect(['toggle-active', 'action-toggle-toolbar']).toContain(action);
      })
    );
  });
});

describe('default binding properties (bb850a0, 2304756)', () => {
  const actions = Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[];

  it('every action has its own default, and none collides with a browser shortcut on any platform', async () => {
    await fc.assert(
      fc.property(platform, fc.constantFrom(...actions), fc.constantFrom(...actions), (p, a, b) => {
        onPlatform(p);
        expect(DEFAULT_SHORTCUTS[a]).toMatch(/\S/);
        if (a !== b) expect(DEFAULT_SHORTCUTS[a].toLowerCase()).not.toBe(DEFAULT_SHORTCUTS[b].toLowerCase());
        expect(getBrowserShortcutConflict(DEFAULT_SHORTCUTS[a])).toBeNull();
      })
    );
  });

  it('a reserved browser shortcut is recognised however it is cased, spaced or spelled', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...Object.keys(BROWSER_RESERVED_CONFLICTS)), fc.array(fc.boolean(), { minLength: 30, maxLength: 30 }), fc.constantFrom('alt', 'opt', 'option'), fc.constantFrom('', ' ', '  '), (combo, upper, altName, pad) => {
        const isApple = combo.startsWith('cmd');
        onPlatform(isApple ? 'MacIntel' : 'Win32');
        const spelled = combo
          .replace(/^(cmd|ctrl)\b/, 'mod')
          .replace(/\balt\b/, altName)
          .split('')
          .map((c, i) => (upper[i % upper.length] ? c.toUpperCase() : c))
          .join('');
        // Only a leading Mod can stand in for the platform key; `cmd+ctrl+f` keeps its literal Control.
        const lookup = combo.startsWith('cmd+ctrl') ? combo : spelled;
        expect(getBrowserShortcutConflict(`${pad}${lookup}${pad}`)).toEqual(BROWSER_RESERVED_CONFLICTS[combo]);
      })
    );
  });
});
