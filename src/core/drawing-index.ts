import type { AnchorElement, BoundingBox } from '../types/engine.types';

const BAND_HEIGHT = 256;
const MAX_BANDS = 16;

/** Coarse document-space lookup. The engine still checks precise geometry and pane clips. */
export class DrawingIndex {
  private readonly bands = new Map<number, number[]>();
  private readonly always: number[] = [];
  private count = 0;
  private readonly bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };

  // The engine appends in paint order and replaces the array on any other edit.
  constructor(readonly elements: readonly AnchorElement[]) {}

  get allBounds(): BoundingBox | null {
    return this.always.length || !this.count ? null : this.bounds;
  }

  extend(bounds: (el: AnchorElement) => BoundingBox | null): void {
    for (; this.count < this.elements.length; this.count++) {
      const box = bounds(this.elements[this.count]);
      // Moving targets and exceptionally tall drawings stay in every query.
      if (!box) {
        this.always.push(this.count);
        continue;
      }
      const first = Math.floor(box.minY / BAND_HEIGHT);
      const last = Math.floor(box.maxY / BAND_HEIGHT);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first || last - first >= MAX_BANDS) {
        this.always.push(this.count);
        continue;
      }
      this.bounds.minX = Math.min(this.bounds.minX, box.minX);
      this.bounds.minY = Math.min(this.bounds.minY, box.minY);
      this.bounds.maxX = Math.max(this.bounds.maxX, box.maxX);
      this.bounds.maxY = Math.max(this.bounds.maxY, box.maxY);
      for (let row = first; row <= last; row++) {
        const band = this.bands.get(row);
        if (band) band.push(this.count);
        else this.bands.set(row, [this.count]);
      }
    }
  }

  query(minY: number, maxY: number): readonly AnchorElement[] {
    const first = Math.floor(minY / BAND_HEIGHT);
    const last = Math.floor(maxY / BAND_HEIGHT);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last - first >= MAX_BANDS) return this.elements;
    if (first === last && !this.always.length) {
      const band = this.bands.get(first);
      return band?.length === this.count ? this.elements : band?.map((i) => this.elements[i]) ?? [];
    }
    const hits = new Set(this.always);
    for (let row = first; row <= last; row++) {
      const band = this.bands.get(row);
      if (!band) continue;
      // On dense pages a direct scan is cheaper than sorting most of the list.
      if (band.length > this.count / 2) return this.elements;
      for (const i of band) hits.add(i);
    }
    // A drawing spanning two bands must be painted once, in its original stacking order.
    return [...hits].sort((a, b) => a - b).map((i) => this.elements[i]);
  }
}
