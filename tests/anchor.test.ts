import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  createDOMAnchor,
  DOMAnchorManager,
  extractTextQuote,
  findBestAnchorElement,
  generateSelector,
  resolveAnchor,
  safeCssEscape,
} from '../src/core/anchor';
import { CanvasEngine } from '../src/core/engine';
import { StrokeElement, TextElement } from '../src/types/engine.types';

describe('DOM Anchoring Engine & Deterministic Positioning', () => {
  let container: HTMLDivElement;
  let testDomContainer: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    container.id = 'page-anchor-ui-root';
    document.body.appendChild(container);

    testDomContainer = document.createElement('div');
    testDomContainer.id = 'test-webpage-content';
    document.body.appendChild(testDomContainer);
  });

  afterEach(() => {
    container.remove();
    testDomContainer.remove();
    document.body.innerHTML = '';
  });

  describe('CSS Identifier Escaping & Selector Generation', () => {
    it('escapes special characters safely', () => {
      expect(safeCssEscape('issue:123.test')).toBe('issue\\:123\\.test');
      expect(safeCssEscape('normal-id_123')).toBe('normal-id_123');
    });

    it('generates direct ID selector when element has an ID', () => {
      const issueEl = document.createElement('div');
      issueEl.id = 'issue_14723';
      testDomContainer.appendChild(issueEl);

      const res = generateSelector(issueEl);
      expect(res.selector).toBe('#issue_14723');
    });

    it('generates data-id attribute selector when available', () => {
      const rowEl = document.createElement('div');
      rowEl.setAttribute('data-id', 'issue-row-456');
      testDomContainer.appendChild(rowEl);

      const res = generateSelector(rowEl);
      expect(res.selector).toBe('[data-id="issue-row-456"]');
    });

    it('generates hierarchical selector with nth-of-type for child elements', () => {
      const list = document.createElement('ul');
      list.id = 'issues-list';
      for (let i = 0; i < 3; i++) {
        const li = document.createElement('li');
        li.textContent = `Issue number ${i + 1}`;
        list.appendChild(li);
      }
      testDomContainer.appendChild(list);

      const secondLi = list.children[1];
      const res = generateSelector(secondLi);
      expect(res.selector).toContain('#issues-list > li:nth-of-type(2)');
    });

    it('keeps deep paths rooted at body instead of truncating them', () => {
      const root = document.createElement('section');
      document.body.appendChild(root);
      let parent: HTMLElement = root;
      for (let i = 0; i < 7; i++) {
        const child = document.createElement('div');
        parent.appendChild(child);
        parent = child;
      }
      const target = document.createElement('div');
      parent.appendChild(target);

      const { selector } = generateSelector(target);
      expect(selector.startsWith('body > section > ')).toBe(true);
      expect(selector.split(' > ').length).toBeGreaterThan(5);
      expect(document.querySelector(selector)).toBe(target);
    });

    it('anchors hierarchical selectors to body so they cannot match an earlier same-shaped subtree', () => {
      const header = document.createElement('div');
      header.className = 'header';
      [1, 2, 3].forEach(() => header.appendChild(document.createElement('div')));
      const wrap = document.createElement('div');
      wrap.className = 'wrap';
      const wrong = document.createElement('div');
      wrong.className = 'wrong';
      wrap.appendChild(wrong);
      header.appendChild(wrap);

      const main = document.createElement('div');
      main.className = 'main';
      const target = document.createElement('div');
      target.className = 'empty';
      main.appendChild(target);

      const root = document.createElement('section');
      document.body.appendChild(root);
      root.append(header, main);

      const { selector } = generateSelector(target);
      expect(selector.startsWith('body > section > ')).toBe(true);
      expect(document.querySelector(selector)).toBe(target);
    });
  });

  describe('W3C Text Quote Extraction', () => {
    it('extracts exact text quote snippet', () => {
      const el = document.createElement('div');
      el.textContent = '  Improve the image description field with alt text validation  ';
      testDomContainer.appendChild(el);

      const quote = extractTextQuote(el);
      expect(quote).toBeDefined();
      expect(quote?.exact).toBe('Improve the image description field with alt text validation');
    });

    it('returns undefined for elements with negligible text', () => {
      const el = document.createElement('div');
      el.textContent = '  ';
      testDomContainer.appendChild(el);

      const quote = extractTextQuote(el);
      expect(quote).toBeUndefined();
    });
  });

  const mockRect = (left: number, top: number, width: number, height: number): DOMRect =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;

  describe('Page Wrappers and Canvases', () => {
    const originalElementsFromPoint = document.elementsFromPoint;

    afterEach(() => {
      if (originalElementsFromPoint) {
        document.elementsFromPoint = originalElementsFromPoint;
      } else {
        delete (document as any).elementsFromPoint;
      }
    });

    it('does not anchor to a full-viewport wrapper even when it has an id', () => {
      const wrapper = document.createElement('div');
      wrapper.id = 'app';
      wrapper.style.position = 'fixed';
      wrapper.getBoundingClientRect = () => mockRect(0, 0, window.innerWidth, window.innerHeight);
      testDomContainer.appendChild(wrapper);

      document.elementsFromPoint = vi.fn(() => [
        wrapper,
        document.body,
        document.documentElement,
      ]) as any;

      expect(findBestAnchorElement({ x: 50, y: 50 })).toBeNull();
    });

    it('does not anchor to a full-viewport wrapper selected by a data attribute', () => {
      const wrapper = document.createElement('div');
      wrapper.setAttribute('data-testid', 'app-shell');
      wrapper.getBoundingClientRect = () => mockRect(0, 0, window.innerWidth, window.innerHeight);
      testDomContainer.appendChild(wrapper);

      document.elementsFromPoint = vi.fn(() => [wrapper, document.body]) as any;

      expect(findBestAnchorElement({ x: 50, y: 50 })).toBeNull();
    });

    it('falls back to a smaller element inside a full-viewport wrapper', () => {
      const wrapper = document.createElement('div');
      wrapper.id = 'app';
      wrapper.getBoundingClientRect = () => mockRect(0, 0, window.innerWidth, window.innerHeight);

      const card = document.createElement('div');
      card.id = 'content-card';
      card.textContent = 'Card';
      card.getBoundingClientRect = () => mockRect(40, 40, 300, 120);

      wrapper.appendChild(card);
      testDomContainer.appendChild(wrapper);

      document.elementsFromPoint = vi.fn(() => [card, wrapper, document.body]) as any;

      expect(findBestAnchorElement({ x: 100, y: 80 })).toBe(card);
    });

    it('never anchors to a page canvas', () => {
      const canvas = document.createElement('canvas');
      canvas.getBoundingClientRect = () => mockRect(40, 40, 300, 200);
      testDomContainer.appendChild(canvas);

      document.elementsFromPoint = vi.fn(() => [canvas, document.body]) as any;

      expect(findBestAnchorElement({ x: 100, y: 80 })).toBeNull();
    });
  });

  describe('Deterministic Position Tracking (New Issue Arrival Simulation)', () => {
    it('accurately calculates delta shift when a new issue pushes existing rows down', () => {
      const issuesList = document.createElement('div');
      issuesList.id = 'issues-list';
      testDomContainer.appendChild(issuesList);

      const issue1 = document.createElement('div');
      issue1.id = 'issue_14723';
      issue1.className = 'Box-row';
      issue1.textContent = 'Improve the image description field';
      issue1.getBoundingClientRect = () => ({
        left: 200,
        top: 300,
        width: 800,
        height: 60,
        right: 1000,
        bottom: 360,
        x: 200,
        y: 300,
        toJSON: () => {},
      });
      issuesList.appendChild(issue1);

      const anchor = createDOMAnchor(issue1);
      expect(anchor.selector).toBe('#issue_14723');
      expect(anchor.initialRect.top).toBe(300);
      expect(anchor.initialRect.left).toBe(200);

      const initialResolution = resolveAnchor(anchor);
      expect(initialResolution.status).toBe('found');
      expect(initialResolution.deltaX).toBe(0);
      expect(initialResolution.deltaY).toBe(0);

      const newArrivedIssue = document.createElement('div');
      newArrivedIssue.id = 'issue_14730';
      newArrivedIssue.className = 'Box-row';
      newArrivedIssue.textContent = 'New critical bug in Wagtail core';
      issuesList.insertBefore(newArrivedIssue, issue1);

      issue1.getBoundingClientRect = () => ({
        left: 200,
        top: 365, // shifted from 300 to 365
        width: 800,
        height: 60,
        right: 1000,
        bottom: 425,
        x: 200,
        y: 365,
        toJSON: () => {},
      });

      const shiftedResolution = resolveAnchor(anchor);
      expect(shiftedResolution.status).toBe('found');
      expect(shiftedResolution.deltaX).toBe(0);
      expect(shiftedResolution.deltaY).toBe(65);
    });

    it('resolves legacy unbounded selectors to the body-rooted element', () => {
      const header = document.createElement('div');
      [1, 2, 3].forEach(() => header.appendChild(document.createElement('div')));
      const wrap = document.createElement('div');
      const wrong = document.createElement('div');
      wrong.getBoundingClientRect = () => mockRect(0, 50, 1000, 40);
      wrap.appendChild(wrong);
      header.appendChild(wrap);

      const main = document.createElement('div');
      const target = document.createElement('div');
      target.getBoundingClientRect = () => mockRect(0, 400, 1000, 200);
      main.appendChild(target);

      document.body.append(header, main);

      const { selector } = generateSelector(target);
      expect(selector.startsWith('body > ')).toBe(true);

      const legacySelector = selector.replace(/^body > /, '');
      expect(document.querySelector(legacySelector)).toBe(wrong);

      const anchor = { ...createDOMAnchor(target), selector: legacySelector };
      const res = resolveAnchor(anchor);
      expect(res.element).toBe(target);
      expect(res.deltaY).toBe(0);
    });

    it('falls back to W3C Text Quote if selector is altered or moved', () => {
      const containerEl = document.createElement('div');
      containerEl.className = 'custom-row';
      containerEl.textContent = 'Unique issue title with special keywords';
      containerEl.getBoundingClientRect = () => ({
        left: 100,
        top: 250,
        width: 500,
        height: 40,
        right: 600,
        bottom: 290,
        x: 100,
        y: 250,
        toJSON: () => {},
      });
      testDomContainer.appendChild(containerEl);

      const anchor = createDOMAnchor(containerEl);
      containerEl.className = 'rebranded-row';
      containerEl.getBoundingClientRect = () => ({
        left: 100,
        top: 350,
        width: 500,
        height: 40,
        right: 600,
        bottom: 390,
        x: 100,
        y: 350,
        toJSON: () => {},
      });

      const res = resolveAnchor(anchor);
      expect(res.status).toBe('found');
      expect(res.deltaY).toBe(100);
    });

    it('reports orphaned status when element is completely deleted or off-page', () => {
      const el = document.createElement('div');
      el.id = 'temporary-closed-issue';
      el.textContent = 'Closed issue';
      el.getBoundingClientRect = () => ({
        left: 50,
        top: 100,
        width: 400,
        height: 50,
        right: 450,
        bottom: 150,
        x: 50,
        y: 100,
        toJSON: () => {},
      });
      testDomContainer.appendChild(el);

      const anchor = createDOMAnchor(el);
      el.remove();

      const res = resolveAnchor(anchor);
      expect(res.status).toBe('orphaned');
      expect(res.element).toBeNull();
    });

    it('recovers selectors that were wrongly prefixed with body after truncation', () => {
      const host = document.createElement('div');
      host.id = 'deep-host';
      const target = document.createElement('div');
      target.textContent = 'Deep target text';
      host.appendChild(target);
      testDomContainer.appendChild(host);
      target.getBoundingClientRect = () => mockRect(0, 300, 100, 40);

      const anchor = createDOMAnchor(target);
      expect(anchor.selector).toBe('#deep-host > div');

      const truncated = { ...anchor, selector: `body > ${anchor.selector}` };
      const res = resolveAnchor(truncated);
      expect(res.element).toBe(target);
      expect(res.deltaY).toBe(0);
    });

    it('trusts a unique primary selector even when the element text changes', () => {
      const el = document.createElement('div');
      el.id = 'live-status';
      el.textContent = 'tick 1';
      el.getBoundingClientRect = () => mockRect(0, 100, 400, 40);
      testDomContainer.appendChild(el);

      const anchor = createDOMAnchor(el);
      el.textContent = 'completely different words';

      const res = resolveAnchor(anchor);
      expect(res.status).toBe('found');
      expect(res.element).toBe(el);
      expect(res.deltaY).toBe(0);
    });
  });

  describe('DOMAnchorManager Caching & Lifecycle', () => {
    it('caches resolved offsets for zero-lag performance and invalidates on resize', async () => {
      const el = document.createElement('div');
      el.id = 'cached-issue';
      el.textContent = 'Performance Test Issue';
      el.getBoundingClientRect = () => ({
        left: 50,
        top: 100,
        width: 300,
        height: 40,
        right: 350,
        bottom: 140,
        x: 50,
        y: 100,
        toJSON: () => {},
      });
      testDomContainer.appendChild(el);

      let notifyCount = 0;
      const manager = new DOMAnchorManager(() => {
        notifyCount++;
      });

      const anchor = createDOMAnchor(el);
      const res1 = manager.resolve(anchor);
      const res2 = manager.resolve(anchor);

      expect(res1).toBe(res2); // Exactly same cached object

      manager.invalidateCache();
      window.dispatchEvent(new Event('resize'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(notifyCount).toBeGreaterThanOrEqual(1);

      manager.destroy();
    });

    it('declines an anchor whose selector resolves to a different element', () => {
      const wrong = document.createElement('div');
      wrong.setAttribute('data-id', 'duplicate-id');
      testDomContainer.appendChild(wrong);

      const target = document.createElement('div');
      target.setAttribute('data-id', 'duplicate-id');
      target.getBoundingClientRect = () => mockRect(50, 50, 200, 40);
      testDomContainer.appendChild(target);

      const spy = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target);
      const manager = new DOMAnchorManager();
      try {
        const anchor = manager.captureAnchor(
          { minX: 50, minY: 50, maxX: 250, maxY: 90 },
          { x: 100, y: 70 }
        );
        expect(anchor).toBeUndefined();
      } finally {
        manager.destroy();
        spy.mockRestore();
      }
    });

    it('keeps two anchors apart when a reordered list puts a different item in the same spot', async () => {
      const list = document.createElement('ul');
      const item = (text: string) => {
        const li = document.createElement('li');
        li.textContent = text;
        li.getBoundingClientRect = () => mockRect(0, list.firstElementChild === li ? 100 : 140, 300, 40);
        return li;
      };
      const first = item('Buy milk before the shop closes');
      const second = item('Call the plumber about the leak');
      list.append(first, second);
      testDomContainer.appendChild(list);

      const manager = new DOMAnchorManager();
      const anchorFirst = createDOMAnchor(first);
      list.insertBefore(second, first);
      const anchorSecond = createDOMAnchor(second);
      expect(anchorSecond.selector).toBe(anchorFirst.selector);
      await new Promise((r) => setTimeout(r, 150));

      expect(manager.resolve(anchorFirst).element).toBe(first);
      expect(manager.resolve(anchorSecond).element).toBe(second);
      manager.destroy();
    });

    it('forgets the elements of anchors no longer drawn', () => {
      const kept = document.createElement('div');
      kept.id = 'kept-node';
      const dropped = document.createElement('div');
      dropped.id = 'dropped-node';
      testDomContainer.append(kept, dropped);

      const manager = new DOMAnchorManager();
      const keptAnchor = createDOMAnchor(kept);
      manager.resolve(keptAnchor);
      manager.resolve(createDOMAnchor(dropped));
      manager.retain([keptAnchor]);

      const remembered = (manager as unknown as { lastElement: Map<string, Element> }).lastElement;
      expect([...remembered.values()]).toEqual([kept]);
      expect(manager.resolve(keptAnchor).element).toBe(kept);
      manager.destroy();
    });

    it('caches misses until the DOM changes, so reattached nodes still recover', async () => {
      const el = document.createElement('div');
      el.id = 'reattached-node';
      el.getBoundingClientRect = () => mockRect(20, 80, 200, 40);
      testDomContainer.appendChild(el);

      const manager = new DOMAnchorManager();
      const anchor = createDOMAnchor(el);

      el.remove();
      const miss = manager.resolve(anchor);
      expect(miss.status).toBe('orphaned');
      expect(manager.resolve(anchor)).toBe(miss);

      testDomContainer.appendChild(el);
      await new Promise((r) => setTimeout(r, 150));
      expect(manager.resolve(anchor).status).toBe('found');

      manager.destroy();
    });

    it('re-resolves a cached hit whose element was detached', async () => {
      const el = document.createElement('div');
      el.id = 'detached-hit';
      el.getBoundingClientRect = () => mockRect(20, 80, 200, 40);
      testDomContainer.appendChild(el);

      const manager = new DOMAnchorManager();
      const anchor = createDOMAnchor(el);
      expect(manager.resolve(anchor).element).toBe(el);

      el.remove();
      // Mutation observers deliver before the next frame renders.
      await Promise.resolve();
      expect(manager.resolve(anchor).status).toBe('orphaned');
      manager.destroy();
    });

    it('invalidates the cache when a layout attribute such as class changes', async () => {
      const el = document.createElement('div');
      el.id = 'class-toggle';
      let top = 100;
      el.getBoundingClientRect = () => mockRect(0, top, 200, 40);
      testDomContainer.appendChild(el);

      let notified = 0;
      const manager = new DOMAnchorManager(() => notified++);
      const anchor = createDOMAnchor(el);
      expect(manager.resolve(anchor).deltaY).toBe(0);

      top = 160;
      testDomContainer.className = 'expanded';
      await new Promise((r) => setTimeout(r, 150));
      expect(notified).toBeGreaterThanOrEqual(1);
      expect(manager.resolve(anchor).deltaY).toBe(60);
      manager.destroy();
    });

    it('re-measures without re-matching on a resize that follows a DOM change', async () => {
      const el = document.createElement('p');
      el.textContent = 'Quarterly revenue report for the northern region';
      let left = 40;
      el.getBoundingClientRect = () => mockRect(left, 100, 300, 20);
      testDomContainer.appendChild(el);

      const manager = new DOMAnchorManager();
      const anchor = createDOMAnchor(el);
      expect(manager.resolve(anchor).status).toBe('found');

      testDomContainer.appendChild(document.createElement('hr'));
      await new Promise((r) => setTimeout(r, 150));
      expect(manager.resolve(anchor).element).toBe(el);

      left = 90;
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 150));
      const walks = vi.spyOn(document, 'createTreeWalker');
      const res = manager.resolve(anchor);
      expect(res.element).toBe(el);
      expect(res.deltaX).toBe(50);
      expect(walks).not.toHaveBeenCalled();
      walks.mockRestore();
      manager.destroy();
    });

    it('re-resolves scroll-sensitive anchors after the page scrolls', () => {
      const fixedEl = document.createElement('div');
      fixedEl.id = 'fixed-bar';
      fixedEl.textContent = 'Fixed bar';
      fixedEl.style.position = 'fixed';
      fixedEl.getBoundingClientRect = () => mockRect(0, 0, 300, 60);
      testDomContainer.appendChild(fixedEl);

      const manager = new DOMAnchorManager();
      const anchor = createDOMAnchor(fixedEl);

      expect(manager.resolve(anchor).deltaY).toBe(0);

      try {
        window.scrollTo(0, 400);
        manager.syncScroll();
        expect(manager.resolve(anchor).deltaY).toBe(400);
      } finally {
        window.scrollTo(0, 0);
      }

      manager.destroy();
    });
  });

  describe('Regression: selector and text robustness', () => {
    it('resolves a text quote against whitespace-indented markup', () => {
      const card = document.createElement('div');
      card.className = 'card-x';
      card.innerHTML = `
        <span>Quarterly</span>
            <span>revenue    report</span>
        <span>for the northern region</span>`;
      card.getBoundingClientRect = () => mockRect(10, 200, 300, 60);
      testDomContainer.appendChild(card);

      const anchor = createDOMAnchor(card);
      expect(anchor.textQuote?.exact.startsWith('Quarterly revenue report')).toBe(true);

      const moved = { ...anchor, selector: 'body > main > div.gone', fallbackSelectors: undefined };
      const res = resolveAnchor(moved);
      expect(res.status).toBe('found');
      expect(res.element).toBe(card);
    });

    it('verifies legacy paths with whitespace-collapsed text on both sides', () => {
      const row = document.createElement('div');
      row.innerHTML = `
        Line   one
        of text`;
      testDomContainer.appendChild(row);
      const anchor = {
        selector: 'div#test-webpage-content > div',
        textQuote: { exact: 'Line one of text' },
        initialRect: { left: 0, top: 0, width: 10, height: 10 },
      };
      expect(resolveAnchor(anchor, false).element).toBe(row);
    });

    it('skips generated-looking ids and keeps readable ones', () => {
      for (const id of ['ember123', ':r1:', '3f2a9c1e-4b5d-4e6f-8a9b-0c1d2e3f4a5b', 'node-a1b2c3d4e5', '42abc']) {
        const el = document.createElement('div');
        el.id = id;
        testDomContainer.appendChild(el);
        expect(generateSelector(el).selector.startsWith('#' + id.slice(0, 2))).toBe(false);
        el.remove();
      }
      const stable = document.createElement('div');
      stable.id = 'issue_14723';
      testDomContainer.appendChild(stable);
      expect(generateSelector(stable).selector).toBe('#issue_14723');
    });

    it('gives id and data-id anchors a structural fallback', () => {
      const el = document.createElement('div');
      el.id = 'sidebar-card';
      testDomContainer.appendChild(el);
      const { fallbackSelectors } = generateSelector(el);
      expect(fallbackSelectors.length).toBeGreaterThan(0);
      expect(document.querySelector(fallbackSelectors[0])).toBe(el);

      const row = document.createElement('div');
      row.setAttribute('data-id', 'row-7');
      testDomContainer.appendChild(row);
      const rowSelectors = generateSelector(row);
      expect(rowSelectors.fallbackSelectors.length).toBeGreaterThan(0);
      expect(document.querySelector(rowSelectors.fallbackSelectors[0])).toBe(row);
    });

    it('makes the link fallback resolve to the container rather than the link', () => {
      const item = document.createElement('li');
      item.innerHTML = '<span>Title</span> <a href="/issues/991">Issue 991 details</a>';
      const list = document.createElement('ul');
      list.appendChild(item);
      testDomContainer.appendChild(list);

      const { fallbackSelectors } = generateSelector(item);
      const linkSelector = fallbackSelectors.find((s) => s.includes('href'));
      expect(linkSelector).toBeDefined();
      expect(linkSelector!.startsWith('li:has(')).toBe(true);
    });

    it('ignores an ambiguous class fallback when there is no text quote', () => {
      const a = document.createElement('div');
      a.className = 'tile';
      const b = document.createElement('div');
      b.className = 'tile';
      testDomContainer.append(a, b);
      const anchor = {
        selector: '#missing-node',
        fallbackSelectors: ['div.tile'],
        initialRect: { left: 0, top: 0, width: 10, height: 10 },
      };
      expect(resolveAnchor(anchor, false).status).toBe('orphaned');
    });

    it('verifies class fallbacks against the text quote', () => {
      const a = document.createElement('div');
      a.className = 'tile';
      a.textContent = 'Other tile content';
      const b = document.createElement('div');
      b.className = 'tile';
      b.textContent = 'Wanted tile content';
      testDomContainer.append(a, b);
      const anchor = {
        selector: '#missing-node',
        fallbackSelectors: ['div.tile'],
        textQuote: { exact: 'Wanted tile content' },
        initialRect: { left: 0, top: 0, width: 10, height: 10 },
      };
      expect(resolveAnchor(anchor, false).element).toBe(b);
    });
  });

  describe('CanvasEngine Integration with DOM Anchoring', () => {
    it('automatically applies delta transformation to effective bounding box', () => {
      const engine = new CanvasEngine(container);

      const issueEl = document.createElement('div');
      issueEl.id = 'engine-test-issue';
      issueEl.textContent = 'Wagtail Issue #14723';
      issueEl.getBoundingClientRect = () => ({
        left: 200,
        top: 300,
        width: 600,
        height: 50,
        right: 800,
        bottom: 350,
        x: 200,
        y: 300,
        toJSON: () => {},
      });
      testDomContainer.appendChild(issueEl);

      const anchor = createDOMAnchor(issueEl);

      const stroke: StrokeElement = {
        id: 'stroke_1',
        type: 'highlighter',
        points: [
          { x: 210, y: 310 },
          { x: 400, y: 310 },
        ],
        strokeColor: '#facc15',
        strokeWidth: 20,
        opacity: 0.35,
        createdAt: 1000,
        bbox: { minX: 200, minY: 300, maxX: 410, maxY: 320 },
        anchor,
      };

      engine.addElement(stroke);

      let eff = engine.getElementEffectiveBBox(stroke);
      expect(eff.deltaX).toBe(0);
      expect(eff.deltaY).toBe(0);
      expect(eff.bbox.minY).toBe(300);

      issueEl.getBoundingClientRect = () => ({
        left: 200,
        top: 380, // +80px shift
        width: 600,
        height: 50,
        right: 800,
        bottom: 430,
        x: 200,
        y: 380,
        toJSON: () => {},
      });

      // Invalidate cache so new layout is resolved
      (engine as any).anchorManager.invalidateCache();

      eff = engine.getElementEffectiveBBox(stroke);
      expect(eff.deltaY).toBe(80);
      expect(eff.bbox.minY).toBe(380);

      engine.destroy();
    });

    it('respects per-page toggle to disable DOM anchoring', () => {
      const engine = new CanvasEngine(container);

      const issueEl = document.createElement('div');
      issueEl.id = 'toggle-test-issue';
      issueEl.textContent = 'Toggle Test';
      issueEl.getBoundingClientRect = () => ({
        left: 100,
        top: 200,
        width: 400,
        height: 50,
        right: 500,
        bottom: 250,
        x: 100,
        y: 200,
        toJSON: () => {},
      });
      testDomContainer.appendChild(issueEl);

      const anchor = createDOMAnchor(issueEl);
      const stroke: StrokeElement = {
        id: 'stroke_toggle',
        type: 'pen',
        points: [{ x: 110, y: 210 }],
        strokeColor: '#ef4444',
        strokeWidth: 4,
        opacity: 1,
        createdAt: 1000,
        bbox: { minX: 110, minY: 210, maxX: 114, maxY: 214 },
        anchor,
      };

      engine.addElement(stroke);

      issueEl.getBoundingClientRect = () => ({
        left: 100,
        top: 320,
        width: 400,
        height: 50,
        right: 500,
        bottom: 370,
        x: 100,
        y: 320,
        toJSON: () => {},
      });
      (engine as any).anchorManager.invalidateCache();

      expect(engine.getElementEffectiveBBox(stroke).deltaY).toBe(120);

      engine.setDomAnchoringEnabled(false);
      expect(engine.getDomAnchoringEnabled()).toBe(false);

      const disabledEff = engine.getElementEffectiveBBox(stroke);
      expect(disabledEff.deltaY).toBe(0);
      expect(disabledEff.bbox.minY).toBe(210);

      engine.destroy();
    });

    it('drags an anchored element without the anchor cancelling the move', () => {
      const engine = new CanvasEngine(container);
      engine.setDomAnchoringEnabled(true);

      const target = document.createElement('div');
      target.id = 'drag-anchor-target';
      target.getBoundingClientRect = () => ({
        left: 100,
        top: 200,
        width: 400,
        height: 50,
        right: 500,
        bottom: 250,
        x: 100,
        y: 200,
        toJSON: () => {},
      });
      testDomContainer.appendChild(target);

      const element: StrokeElement = {
        id: 'stroke_drag',
        type: 'pen',
        points: [{ x: 110, y: 210 }],
        strokeColor: '#ef4444',
        strokeWidth: 4,
        opacity: 1,
        createdAt: 1000,
        bbox: { minX: 110, minY: 210, maxX: 114, maxY: 214 },
        anchor: createDOMAnchor(target),
      };
      engine.addElement(element);

      engine.moveAll(5, 5);
      const firstMoved = engine.getElements()[0];
      const first = engine.getElementEffectiveBBox(firstMoved).bbox;
      engine.moveAll(30, 40);
      const moved = engine.getElements()[0];
      const second = engine.getElementEffectiveBBox(moved).bbox;

      expect(moved.anchor!.initialRect.left).toBe(100);
      expect(moved.anchor!.initialRect.top).toBe(200);
      expect(second.minX - first.minX).toBe(30);
      expect(second.minY - first.minY).toBe(40);
      expect(engine.getElementEffectiveBBox(moved).deltaX).toBe(0);

      engine.destroy();
    });

    it('handles orphaned mode settings (hide vs dimmed)', () => {
      const engine = new CanvasEngine(container);

      const textEl: TextElement = {
        id: 'text_orphaned',
        type: 'text',
        x: 100,
        y: 200,
        text: 'Issue note',
        fontSize: 16,
        fontColor: '#ffffff',
        strokeColor: '#ffffff',
        strokeWidth: 1,
        opacity: 1,
        createdAt: 1000,
        bbox: { minX: 100, minY: 200, maxX: 200, maxY: 240 },
        anchor: {
          selector: '#non-existent-issue',
          initialRect: { left: 100, top: 200, width: 200, height: 40 },
        },
      };

      engine.addElement(textEl);

      expect(engine.getOrphanedAnchorMode()).toBe('hide');
      let eff = engine.getElementEffectiveBBox(textEl);
      expect(eff.isOrphaned).toBe(true);

      engine.setOrphanedAnchorMode('dimmed');
      expect(engine.getOrphanedAnchorMode()).toBe('dimmed');

      engine.destroy();
    });
  });
});
