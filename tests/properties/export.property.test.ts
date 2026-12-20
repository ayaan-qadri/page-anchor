import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PdfEncoder, rowsPerA4Page } from '../../src/export/pdf';

/** Blank rows invite a page break at a gap; busy rows change every pixel, so no boundary between them is quiet. */
function image(width: number, rows: boolean[]): Uint8ClampedArray<ArrayBuffer> {
  const data = new Uint8ClampedArray(width * rows.length * 4).fill(255);
  rows.forEach((busy, y) => {
    if (!busy) return;
    for (let x = 0; x < width; x++) data.set([(y * 97 + x * 13) & 0xff, (y * 41) & 0xff, (x * 7 + y * 3) & 0xff], (y * width + x) * 4);
  });
  return data;
}

async function pageHeights(width: number, data: Uint8ClampedArray<ArrayBuffer>, height: number, cuts: number[]): Promise<number[]> {
  const pdf = new PdfEncoder(width);
  let from = 0;
  for (const at of [...cuts.map((c) => c % (height + 1)).sort((a, b) => a - b), height]) {
    if (at <= from) continue;
    await pdf.addRows({ width, height: at - from, data: data.subarray(from * width * 4, at * width * 4) });
    from = at;
  }
  const text = Buffer.from(await (await pdf.finish()).arrayBuffer()).toString('latin1');
  return [...text.matchAll(/\/Subtype \/Image \/Width \d+ \/Height (\d+)/g)].map((m) => Number(m[1]));
}

const layout = fc.integer({ min: 4, max: 24 }).chain((width) => {
  const pageRows = rowsPerA4Page(width);
  return fc.record({
    width: fc.constant(width),
    rows: fc.array(fc.boolean(), { minLength: 1, maxLength: pageRows * 3 + 2 }),
    cuts: fc.array(fc.nat(), { maxLength: 4 }),
  });
});

describe('PDF paging properties (eaf063e)', () => {
  it('every row lands on exactly one page and no page overflows A4', async () => {
    await fc.assert(
      fc.asyncProperty(layout, async ({ width, rows, cuts }) => {
        const heights = await pageHeights(width, image(width, rows), rows.length, cuts);
        expect(heights.reduce((a, b) => a + b, 0)).toBe(rows.length);
        for (const h of heights) {
          expect(h).toBeGreaterThan(0);
          expect(h).toBeLessThanOrEqual(rowsPerA4Page(width));
        }
      }),
      { numRuns: 120 }
    );
  });

  it('how rows are split into batches never changes the pages', async () => {
    await fc.assert(
      fc.asyncProperty(layout, async ({ width, rows, cuts }) => {
        const data = image(width, rows);
        expect(await pageHeights(width, data, rows.length, cuts)).toEqual(await pageHeights(width, data, rows.length, []));
      }),
      { numRuns: 120 }
    );
  });

  it('an image that fits on one page stays on one page, whatever it shows', async () => {
    await fc.assert(
      fc.asyncProperty(layout, async ({ width, rows, cuts }) => {
        const fits = rows.slice(0, rowsPerA4Page(width));
        expect(await pageHeights(width, image(width, fits), fits.length, cuts)).toEqual([fits.length]);
      }),
      { numRuns: 120 }
    );
  });

  it('content with no gap between lines fills whole pages, so n pages of it take exactly n pages', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 4, max: 24 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: -3, max: 0 }), fc.array(fc.nat(), { maxLength: 4 }), async (width, pages, short, cuts) => {
        const pageRows = rowsPerA4Page(width);
        const height = Math.max(1, pages * pageRows + short);
        const heights = await pageHeights(width, image(width, Array(height).fill(true)), height, cuts);
        expect(heights).toHaveLength(Math.ceil(height / pageRows));
        heights.slice(0, -1).forEach((h) => expect(h).toBe(pageRows));
      }),
      { numRuns: 80 }
    );
  });
});
