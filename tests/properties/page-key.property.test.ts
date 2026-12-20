import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeUrl } from '../../src/core/page-key';
import type { UrlMatchMode } from '../../src/types/storage.types';

const modes: UrlMatchMode[] = ['clean', 'exact', 'domain'];
const mode = fc.constantFrom(...modes);

const segment = fc.stringMatching(/^[a-z0-9-]{1,8}$/);
const tracking = fc.constantFrom('utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_custom', 'UTM_Source', 'fbclid', 'gclid', 'msclkid', 'mc_eid');
const meaningful = fc.constantFrom('id', 'ref', 'source', 'q', 'page', 'tab', 'v');
const value = fc.stringMatching(/^[a-z0-9]{0,6}$/);

const pageUrl = fc
  .record({
    scheme: fc.constantFrom('http', 'https'),
    host: fc.constantFrom('example.com', 'sub.example.org', 'localhost:3000'),
    path: fc.array(segment, { maxLength: 4 }),
    trailingSlash: fc.boolean(),
    params: fc.array(fc.tuple(meaningful, value), { maxLength: 4 }),
    trackers: fc.array(fc.tuple(tracking, value), { maxLength: 3 }),
    hash: fc.oneof(fc.constant(''), segment.map((s) => `#${s}`), segment.map((s) => `#/${s}`), segment.map((s) => `#!${s}`)),
  })
  .chain((u) => fc.shuffledSubarray([...u.params, ...u.trackers], { minLength: u.params.length + u.trackers.length }).map((mixed) => ({ ...u, mixed })));

function build(u: { scheme: string; host: string; path: string[]; trailingSlash: boolean; mixed: [string, string][]; hash: string }): string {
  const path = '/' + u.path.join('/') + (u.trailingSlash && u.path.length ? '/' : '');
  const query = u.mixed.length ? '?' + u.mixed.map(([k, v]) => `${k}=${v}`).join('&') : '';
  return `${u.scheme}://${u.host}${path}${query}${u.hash}`;
}

describe('page key properties (7080d10, 31ff75a)', () => {
  it('never throws and is idempotent in every mode, for any input', async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl({ withQueryParameters: true, withFragments: true }), pageUrl.map(build)), mode, (raw, m) => {
        const once = normalizeUrl(raw, m);
        expect(normalizeUrl(once, m)).toBe(once);
      })
    );
  });

  it('clean mode drops every tracking parameter and keeps every other one', async () => {
    await fc.assert(
      fc.property(pageUrl, (u) => {
        const params = new URL(normalizeUrl(build(u), 'clean')).searchParams;
        for (const [k] of u.trackers) expect(params.has(k)).toBe(false);
        for (const [k, v] of u.params) expect(params.getAll(k)).toContain(v);
        expect([...params.keys()]).toHaveLength(u.params.length);
      })
    );
  });

  it('clean mode ignores trackers, a trailing slash and the order of different parameters', async () => {
    await fc.assert(
      fc.property(pageUrl, (u) => {
        const canonical = build({ ...u, trailingSlash: false, mixed: u.mixed.filter((p) => !(u.trackers as [string, string][]).includes(p)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) });
        expect(normalizeUrl(build(u), 'clean')).toBe(normalizeUrl(canonical, 'clean'));
      })
    );
  });

  it('clean mode keeps hash-router routes apart and drops plain section anchors', async () => {
    await fc.assert(
      fc.property(pageUrl, (u) => {
        const normalized = new URL(normalizeUrl(build(u), 'clean'));
        const isRoute = u.hash.startsWith('#/') || u.hash.startsWith('#!');
        expect(normalized.hash).toBe(isRoute ? u.hash : '');
      })
    );
  });

  it('clean mode keeps the root path', async () => {
    await fc.assert(
      fc.property(pageUrl, (u) => {
        expect(new URL(normalizeUrl(build({ ...u, path: [] }), 'clean')).pathname).toBe('/');
      })
    );
  });

  it('domain mode keys every page of a site together, exact mode keeps them all apart', async () => {
    await fc.assert(
      fc.property(pageUrl, pageUrl, (a, b) => {
        const sameOrigin = { ...b, scheme: a.scheme, host: a.host };
        expect(normalizeUrl(build(a), 'domain')).toBe(normalizeUrl(build(sameOrigin), 'domain'));
        if (build(a) !== build(sameOrigin)) expect(normalizeUrl(build(a), 'exact')).not.toBe(normalizeUrl(build(sameOrigin), 'exact'));
      })
    );
  });
});
