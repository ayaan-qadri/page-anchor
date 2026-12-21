import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMAnchorManager, createDOMAnchor, elementText, findBestAnchorElement, generateSelector, isStableId, resolveAnchor } from '../../src/core/anchor';

interface Spec {
  tag: string;
  id: 'stable' | 'generated' | 'none';
  dataId: boolean;
  text: string[];
  children: Spec[];
}

const word = fc.constantFrom('alpha', 'beta', 'gamma', 'delta', 'story', 'comment', 'reply', 'issue', 'note', 'row');
const tag = fc.constantFrom('div', 'section', 'article', 'ul', 'li', 'p', 'span', 'main');

const tree = fc.letrec<{ node: Spec }>((tie) => ({
  node: fc.record({
    tag,
    id: fc.constantFrom('stable', 'generated', 'none', 'none', 'none'),
    dataId: fc.constantFrom(false, false, false, false, true),
    text: fc.array(word, { maxLength: 4 }),
    children: fc.array(tie('node'), { maxLength: 3, depthIdentifier: 'tree' }),
  }),
})).node;

/** A single deep branch: what a framework-heavy page nests a comment in. */
const chain = fc.array(fc.record({ tag, text: fc.array(word, { maxLength: 2 }) }), { minLength: 1, maxLength: 45 }).map((levels) =>
  levels.reduceRight<Spec | null>((child, l) => ({ tag: l.tag, id: 'none', dataId: false, text: l.text, children: child ? [child] : [] }), null)!
);

function letters(n: number): string {
  let s = '';
  do {
    s = String.fromCharCode(97 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/** Builds the spec under body, keeping every stable id and data-id unique as real pages do. */
function mount(specs: Spec[]): { el: Element; depth: number }[] {
  document.body.replaceChildren();
  const all: { el: Element; depth: number }[] = [];
  let n = 0;
  const build = (spec: Spec, parent: Element, depth: number) => {
    const el = document.createElement(spec.tag);
    n++;
    if (spec.id === 'stable') el.id = `node-${letters(n)}`;
    if (spec.id === 'generated') el.id = n % 2 ? `ember${1000 + n}` : `${n.toString(16).padStart(8, '0')}-4a1b-4c2d-8e3f-a1b2c3d4e5f6`;
    if (spec.dataId) el.setAttribute('data-id', `d${n}`);
    if (spec.text.length) el.append(spec.text.join(' '));
    parent.appendChild(el);
    all.push({ el, depth });
    spec.children.forEach((c) => build(c, el, depth + 1));
  };
  specs.forEach((s) => build(s, document.body, 1));
  return all;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('selector properties (a39c0de, 7080d10)', () => {
  it('every element short of the path cap is found again by its own selector', async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(tree, chain), { minLength: 1, maxLength: 3 }), (specs) => {
        for (const { el, depth } of mount(specs)) {
          const { selector } = generateSelector(el);
          if (depth <= 31) expect(document.querySelector(selector)).toBe(el);
          else expect(selector.startsWith('body > ')).toBe(false);
        }
      }),
      { numRuns: 150 }
    );
  });

  it('a selector path never stops short of body or a stable id', async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(tree, chain), { minLength: 1, maxLength: 3 }), (specs) => {
        for (const { el, depth } of mount(specs)) {
          const { selector } = generateSelector(el);
          if (depth <= 31) expect(selector.startsWith('body > ') || selector.startsWith('#') || selector.startsWith('[data-id=')).toBe(true);
        }
      }),
      { numRuns: 150 }
    );
  });

  it('an anchor on an unchanged page finds its own element and never a look-alike', async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(tree, chain), { minLength: 1, maxLength: 3 }), (specs) => {
        for (const { el, depth } of mount(specs)) {
          const found = resolveAnchor(createDOMAnchor(el), { search: true }).element;
          if (depth <= 31) expect(found).toBe(el);
          else expect(found === el || found === null).toBe(true);
        }
      }),
      { numRuns: 60 }
    );
  });

  it('generated ids are never trusted, readable ones are', async () => {
    const generated = fc.oneof(
      fc.uuid(),
      fc.nat().map((n) => `:r${n}:`),
      fc.integer({ min: 100, max: 99999 }).map((n) => `ember${n}`),
      fc.stringMatching(/^[0-9a-f]{8,12}$/).filter((h) => /\d/.test(h) && /[a-f]/.test(h)).map((h) => `css-${h}`),
      fc.nat().map((n) => `${n}abc`)
    );
    await fc.assert(
      fc.property(generated, fc.stringMatching(/^[a-z]{2,10}(-[a-z]{2,10}){0,3}$/), (bad, good) => {
        expect(isStableId(bad)).toBe(false);
        expect(isStableId(good)).toBe(!good.startsWith('page-anchor'));
      })
    );
  });
});

describe('text quote properties (7080d10)', () => {
  const gap = fc.stringMatching(/^[ \t\n\r]{1,6}$/);

  it('indentation and line breaks in the markup never change an element\'s text', async () => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(word, gap, fc.boolean()), { minLength: 1, maxLength: 30 }), gap, (parts, lead) => {
        const el = document.createElement('div');
        el.append(lead);
        for (const [w, space, wrap] of parts) {
          if (wrap) {
            const span = document.createElement('span');
            span.append(w);
            el.append(span, space);
          } else {
            el.append(w + space);
          }
        }
        const expected = parts.map(([w]) => w).join(' ').slice(0, 120).trimEnd();
        expect(elementText(el)).toBe(expected);
      })
    );
  });
});

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

describe('edited text properties (73b6c00)', () => {
  const phrase = (min: number, max: number) => fc.uniqueArray(word, { minLength: min, maxLength: max }).map((w) => w.join(' '));

  it('an element whose text was extended in place beats an untouched copy of its old text elsewhere', async () => {
    await fc.assert(
      fc.property(
        fc.record({
          heading: fc.uniqueArray(word, { minLength: 2, maxLength: 5 }),
          extra: fc.constantFrom('overview', 'summary', 'basics', 'guide'),
          before: phrase(3, 6),
          after: phrase(3, 6),
          decoyFirst: fc.boolean(),
          shiftPath: fc.boolean(),
        }),
        ({ heading, extra, before, after, decoyFirst, shiftPath }) => {
          const text = heading.join(' ');
          const article = document.createElement('article');
          const target = document.createElement('h2');
          target.textContent = text;
          const lead = document.createElement('p');
          lead.textContent = before;
          const tail = document.createElement('p');
          tail.textContent = after;
          article.append(lead, target, tail);
          // A table of contents repeating the heading, with unrelated neighbours.
          const toc = document.createElement('nav');
          const decoy = document.createElement('h2');
          decoy.textContent = text;
          const tocNote = document.createElement('p');
          tocNote.textContent = 'contents';
          toc.append(tocNote, decoy);
          document.body.replaceChildren(...(decoyFirst ? [toc, article] : [article, toc]));

          const anchor = createDOMAnchor(target);
          target.textContent = `${text} ${extra}`;
          if (shiftPath) document.body.prepend(document.createElement('header'));

          expect(resolveAnchor(anchor, { search: true }).element).toBe(target);
        }
      ),
      { numRuns: 150 }
    );
  });
});

describe('cache identity properties (eaf063e)', () => {
  it('after any reorder of a list, every anchor, old or new, finds its own item', async () => {
    await fc.assert(
      // An item holding another item's whole text plus more words, sitting where that item was, looks exactly like that item edited in place, so such lists are left out.
      fc.asyncProperty(fc.uniqueArray(fc.array(word, { minLength: 3, maxLength: 6 }).map((w) => w.join(' ')), { minLength: 2, maxLength: 6 }).filter((texts) => !texts.some((a, i) => texts.some((b, j) => i !== j && ` ${b} `.includes(` ${a} `)))), fc.nat(), async (texts, seed) => {
        const list = document.createElement('ul');
        document.body.replaceChildren(list);
        const items = texts.map((t) => {
          const li = document.createElement('li');
          li.textContent = t;
          li.getBoundingClientRect = () => rect(0, 100 + 40 * Array.prototype.indexOf.call(list.children, li), 300, 40);
          return li;
        });
        list.append(...items);
        const manager = new DOMAnchorManager();
        try {
          const before = items.map((li) => createDOMAnchor(li));
          before.forEach((a) => manager.resolve(a));

          const order = [...items].sort((a, b) => ((texts.indexOf(a.textContent!) * 7919 + seed) % 101) - ((texts.indexOf(b.textContent!) * 7919 + seed) % 101));
          list.append(...order);
          // Resolved before the DOM change is noticed, so anything cached for the old order is still there to collide with.
          const after = items.map((li) => createDOMAnchor(li));

          items.forEach((li, i) => {
            expect(manager.resolve(after[i]).element).toBe(li);
            // Taken in the old order, so its neighbours changed; the page search must still pick the item with its exact text over a look-alike now sitting by those neighbours.
            expect(resolveAnchor(before[i], { search: true }).element).toBe(li);
          });
        } finally {
          manager.destroy();
        }
      }),
      { numRuns: 60 }
    );
  });
});

describe('anchor target properties (a39c0de)', () => {
  const layer = fc.record({
    kind: fc.constantFrom('div', 'p', 'wrapper', 'hidden', 'host'),
    text: fc.array(word, { maxLength: 3 }),
  });

  it('never anchors to a canvas, a full-page wrapper, body or the extension\'s own UI', async () => {
    await fc.assert(
      // A canvas shows no children, so it can only be the innermost hit.
      fc.property(fc.array(layer, { minLength: 1, maxLength: 8 }), fc.boolean(), (stack, canvasOnTop) => {
        const layers = canvasOnTop ? [...stack, { kind: 'canvas', text: [] }] : stack;
        document.body.replaceChildren();
        let parent: Element = document.body;
        const chainEls: Element[] = [];
        for (const l of layers) {
          const el = document.createElement(l.kind === 'canvas' ? 'canvas' : l.kind === 'p' ? 'p' : 'div');
          if (l.kind === 'host') el.id = 'page-anchor-host';
          if (l.text.length) el.append(l.text.join(' '));
          const r = l.kind === 'wrapper' ? rect(0, 0, innerWidth, innerHeight) : l.kind === 'hidden' ? rect(0, 0, 0, 0) : rect(10, 10, 200, 40);
          el.getBoundingClientRect = () => r;
          parent.appendChild(el);
          parent = el;
          chainEls.push(el);
        }
        document.elementsFromPoint = vi.fn(() => [...chainEls].reverse().concat(document.body, document.documentElement)) as never;

        const chosen = findBestAnchorElement({ x: 50, y: 20 });
        if (!chosen) return;
        expect(chosen.tagName).not.toBe('CANVAS');
        expect(chosen === document.body || chosen === document.documentElement).toBe(false);
        expect(chosen.closest('#page-anchor-host')).toBeNull();
        const r = chosen.getBoundingClientRect();
        expect(r.width > innerWidth * 0.9 && r.height > innerHeight * 0.9).toBe(false);
      })
    );
  });
});
