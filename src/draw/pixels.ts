// The picture editor's pixel work that needs no canvas (Plan 18c), so it is tested on its own
// (test/draw-model.test.ts): the area an obfuscate item hides in whole pixels, the hiding itself, and
// the blur of an item's shadow.
//
// Hiding is the tour editor's own method, imported from src/editor/picture.ts and not copied: blocks
// a fortieth of the picture's shorter side (at least 8 pixels), every pixel of the area replaced by a
// value made from the averages of whole blocks of the area alone, so nothing of what was there can be
// read back from the saved file. The desktop's fixed 12-pixel blocks and its box blur are not used
// (Plan 18c, recommendation 2).
import { blockSize, blur, pixelate } from "../editor/picture.ts";
import { clamp, norm, type Box, type HideAs } from "./model.ts";

/** The area a box hides on a W x H picture: clamped to it and rounded outward to whole pixels; null when nothing of it is on the picture. */
export function pixelArea(b: Box, W: number, H: number): Box | null {
  const n = norm(b);
  const x0 = Math.floor(clamp(n.x, 0, W));
  const y0 = Math.floor(clamp(n.y, 0, H));
  const x1 = Math.ceil(clamp(n.x + n.w, 0, W));
  const y1 = Math.ceil(clamp(n.y + n.h, 0, H));
  return x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/**
 * Hides a w x h RGBA area in place (the pixels of the area alone, as a canvas reads them), with the
 * blocks of a W x H picture. Pixelate: each block becomes its average. Blur: the block averages,
 * spread smoothly between the blocks' middles. Either way only block averages reach the result.
 */
export function hideArea(d: Uint8ClampedArray, w: number, h: number, mode: HideAs, W: number, H: number): void {
  const block = blockSize(W, H);
  const r = { x: 0, y: 0, w, h };
  if (mode === "blur") blur(d, w, r, block);
  else pixelate(d, w, r, block);
}

/** The desktop's item shadow: offset 3 pixels down and right, blurred with radius 3 three times, drawn at 0.45. */
export const SHADOW = { offset: 3, radius: 3, passes: 3, alpha: 0.45 } as const;

/** How far a shadow's layer reaches past an item's bounds, as the desktop's: its width, the blur's reach, the offset and 4. */
export const shadowPad = (width: number) => width + SHADOW.radius * 3 + SHADOW.offset + 4;

/**
 * The desktop's box blur (render.rs box_blur), on the alpha of a w x h RGBA buffer only (a shadow is
 * black, so its colour channels stay 0): `passes` times across and down, a window of 2r + 1, the
 * edge pixel repeated past the ends, sums divided down (truncated) as the desktop does.
 */
export function boxBlurAlpha(buf: Uint8ClampedArray, w: number, h: number, r: number, passes: number): void {
  if (r === 0 || w === 0 || h === 0) return;
  const a = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) a[i] = buf[i * 4 + 3];
  const tmp = new Uint8Array(w * h);
  const win = 2 * r + 1;
  const pass = (src: Uint8Array, dst: Uint8Array, across: boolean) => {
    const outer = across ? h : w;
    const inner = across ? w : h;
    const at = (o: number, i: number) => (across ? o * w + i : i * w + o);
    for (let o = 0; o < outer; o++) {
      let sum = src[at(o, 0)] * (r + 1);
      for (let k = 1; k <= r; k++) sum += src[at(o, Math.min(k, inner - 1))];
      for (let i = 0; i < inner; i++) {
        dst[at(o, i)] = Math.floor(sum / win);
        sum += src[at(o, Math.min(i + r + 1, inner - 1))] - src[at(o, Math.max(i - r, 0))];
      }
    }
  };
  for (let p = 0; p < passes; p++) {
    pass(a, tmp, true);
    pass(tmp, a, false);
  }
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = 0;
    buf[i * 4 + 1] = 0;
    buf[i * 4 + 2] = 0;
    buf[i * 4 + 3] = a[i];
  }
}

/**
 * A cache of drawn layers (an item's shadow) held to a total of pixels: a layer larger than the whole
 * budget is never kept (the caller still draws it), and adding one past the budget drops the least
 * recently used first. Its caller keys it by what the layer looks like, never where it is drawn, so
 * moving an item reuses its layer.
 */
export class PixelCache<T> {
  private map = new Map<string, { value: T; pixels: number }>();
  private total = 0;

  constructor(readonly maxPixels: number) {}

  get(key: string): T | undefined {
    const hit = this.map.get(key);
    if (hit === undefined) return undefined;
    // Most recently used last.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: T, pixels: number): void {
    const old = this.map.get(key);
    if (old !== undefined) {
      this.total -= old.pixels;
      this.map.delete(key);
    }
    if (pixels > this.maxPixels) return;
    for (const [k, v] of this.map) {
      if (this.total + pixels <= this.maxPixels) break;
      this.map.delete(k);
      this.total -= v.pixels;
    }
    this.map.set(key, { value, pixels });
    this.total += pixels;
  }

  get pixels(): number {
    return this.total;
  }

  get size(): number {
    return this.map.size;
  }
}

/**
 * The most pixels a picture may have to be edited in the browser: its canvas and the canvas Save draws
 * into hold this many, four bytes each, and a shadow layer at most this and a border of its reach
 * (shadowRect). A larger picture is refused at load with a plain line, never edited with parts missing.
 */
export const PICTURE_BUDGET = 36_000_000;
/** The shadow layers kept at once, in pixels: the largest layer of a picture within PICTURE_BUDGET always fits (test/draw-model.test.ts). */
export const SHADOW_CACHE_PIXELS = 40_000_000;

/**
 * The part of an item's shadow layer worth drawing, in whole picture pixels: its bounds and the
 * shadow's reach, cut to the picture and that reach around it (a shadow further out is never seen,
 * and the reach keeps the blur exact up to the picture's edge). Null when none of it can show. So a
 * layer is never larger than the picture and a border of shadowPad: within SHADOW_CACHE_PIXELS for
 * any picture within PICTURE_BUDGET (test/draw-model.test.ts).
 */
export function shadowRect(b: Box, width: number, W: number, H: number): Box | null {
  const pad = shadowPad(width);
  const x0 = Math.max(Math.floor(b.x - pad), Math.floor(-pad));
  const y0 = Math.max(Math.floor(b.y - pad), Math.floor(-pad));
  const x1 = Math.min(Math.ceil(b.x + b.w + pad), Math.ceil(W + pad));
  const y1 = Math.min(Math.ceil(b.y + b.h + pad), Math.ceil(H + pad));
  return x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
