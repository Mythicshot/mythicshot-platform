// Replace text: reads the old text in a box (background, text colour, ink box, size, weight) so
// new text can land in the same colour, size, weight and position. Needs no font, only pixels.
// Pure and portable like erase.ts: integers only (rational thresholds compared by
// cross-multiplying), spec in src/touch/SPEC.md, constants in src/touch/constants.ts.
import {
  AREA_DEN,
  AREA_NUM,
  BASE_SHARE,
  BOLD_RATIO,
  CAP_RATIO,
  CONTRAST_MIN,
  CONTRAST_SHARE,
  COVER_ONE,
  PERP_DEN,
  PERP_NUM,
  ROW_EDGE_DEN,
  ROW_EDGE_NUM,
  SOLID_DEN,
  SOLID_NUM,
  TEXT_MIN_RING,
  TEXT_MIN_SIDE,
  TEXT_RING,
  TOP_MIN_PIXELS,
  TOP_SHARE,
} from "./constants.ts";
import type { Box, Picture } from "./erase.ts";

/** The typeface the new text is set in; it decides the cap-height ratio and the bold threshold. */
export type Typeface = "interface" | "serif" | "mono";

export interface TextAnalysis {
  /** False when there is no usable ink; the other fields are then zero (background is kept when it was read). */
  found: boolean;
  /** "ok", or why nothing was found. */
  reason: "ok" | "small" | "no-surroundings" | "flat" | "low-contrast";
  /** Median colour of the ring around the box, RGB 0-255. */
  background: [number, number, number];
  /** Median colour of the most solid ink, RGB 0-255. */
  textColour: [number, number, number];
  /** The ink, in picture pixels: left and top inclusive; right, baseline and bottom exclusive (one past the last ink column or row). */
  ink: { left: number; right: number; top: number; baseline: number; bottom: number };
  /** Height of the tallest letters above the baseline, in pixels. */
  capHeight: number;
  /** Average stroke thickness in pixels, a multiple of 1/4096. */
  stroke: number;
  /** The font size in pixels for the chosen typeface, a multiple of 0.5. */
  size: number;
  bold: boolean;
}

const floorDiv = (a: number, b: number): number => Math.floor(a / b);
const clampInt = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function nothing(reason: TextAnalysis["reason"], background: [number, number, number] = [0, 0, 0]): TextAnalysis {
  return { found: false, reason, background, textColour: [0, 0, 0], ink: { left: 0, right: 0, top: 0, baseline: 0, bottom: 0 }, capHeight: 0, stroke: 0, size: 0, bold: false };
}

/** Per-channel median of the pixels at byte offsets `at`, by histogram: the first level whose running count times 2 reaches the total. */
function median(src: Uint8ClampedArray | Uint8Array, at: Int32Array, n: number): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[src[at[i] + c]]++;
    let acc = 0;
    for (let l = 0; l < 256; l++) { acc += hist[l]; if (acc * 2 >= n) { out[c] = l; break; } }
  }
  return out;
}

/** Reads the old text in `box`. Never throws; `found` is false when there is no usable ink. */
export function analyseText(picture: Picture, box: Box, typeface: Typeface): TextAnalysis {
  const face: Typeface = typeface === "serif" || typeface === "mono" ? typeface : "interface";
  const SW = picture.width, SH = picture.height, src = picture.data;
  if (!Number.isInteger(SW) || !Number.isInteger(SH) || SW < 1 || SH < 1 || !src || src.length < SW * SH * 4) return nothing("small");
  let { x: bx, y: by, w: bw, h: bh } = box;
  if (![bx, by, bw, bh].every(Number.isFinite)) return nothing("small");
  if (bw < 0) { bx += bw; bw = -bw; }
  if (bh < 0) { by += bh; bh = -bh; }

  // 1. The box, edges rounded half up, clipped.
  const x0 = clampInt(Math.floor(bx + 0.5), 0, SW), y0 = clampInt(Math.floor(by + 0.5), 0, SH);
  const x1 = clampInt(Math.floor(bx + bw + 0.5), 0, SW), y1 = clampInt(Math.floor(by + bh + 0.5), 0, SH);
  const w = x1 - x0, h = y1 - y0;
  if (w < TEXT_MIN_SIDE || h < TEXT_MIN_SIDE) return nothing("small");

  // 2. Background: median of the ring TEXT_RING pixels wide around the box.
  const ring = new Int32Array((w + 2 * TEXT_RING) * (h + 2 * TEXT_RING));
  let rn = 0;
  for (let y = y0 - TEXT_RING; y < y1 + TEXT_RING; y++) for (let x = x0 - TEXT_RING; x < x1 + TEXT_RING; x++) {
    if ((x >= x0 && x < x1 && y >= y0 && y < y1) || x < 0 || y < 0 || x >= SW || y >= SH) continue;
    ring[rn++] = (y * SW + x) * 4;
  }
  if (rn < TEXT_MIN_RING) return nothing("no-surroundings");
  const bg = median(src, ring, rn);

  // 3. Each pixel's distance from the background (largest channel difference), and its histogram.
  const n = w * h, dist = new Uint8Array(n), dh = new Uint32Array(256);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((y0 + y) * SW + x0 + x) * 4;
    const d = Math.max(Math.abs(src[s] - bg[0]), Math.abs(src[s + 1] - bg[1]), Math.abs(src[s + 2] - bg[2]));
    dist[y * w + x] = d; dh[d]++;
  }
  if (dh[0] === n) return nothing("flat", bg);
  // Contrast: the distance reached by the farthest 2 %; top: by the farthest 0.2 % (at least 3 pixels).
  let acc = 0, contrast = 0, topDist = 0;
  for (let l = 255; l >= 0; l--) { acc += dh[l]; if (acc * CONTRAST_SHARE >= n) { contrast = l; break; } }
  if (contrast < CONTRAST_MIN) return nothing("low-contrast", bg);
  acc = 0;
  for (let l = 255; l >= 0; l--) { acc += dh[l]; if (acc * TOP_SHARE >= n && acc >= TOP_MIN_PIXELS) { topDist = l; break; } }

  // 4. Text colour: median of the solid pixels (at least 92 % of the top distance).
  const solid = new Int32Array(n);
  let sn = 0;
  for (let i = 0; i < n; i++) if (dist[i] * SOLID_DEN >= topDist * SOLID_NUM) solid[sn++] = ((y0 + Math.floor(i / w)) * SW + x0 + (i % w)) * 4;
  const col = median(src, solid, sn);

  // 5. Ink coverage (Q12) from where each pixel lies on the line from background to text colour.
  const t0 = col[0] - bg[0], t1 = col[1] - bg[1], t2 = col[2] - bg[2];
  const L2 = t0 * t0 + t1 * t1 + t2 * t2 || 1;
  const cover = new Int32Array(n), mask = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((y0 + y) * SW + x0 + x) * 4, p0 = src[s] - bg[0], p1 = src[s + 1] - bg[1], p2 = src[s + 2] - bg[2];
    const dot = p0 * t0 + p1 * t1 + p2 * t2, pp = p0 * p0 + p1 * p1 + p2 * p2;
    // Off the line by more than 0.35 of its length (squared: 49/400): not ink.
    if (PERP_DEN * (pp * L2 - dot * dot) > PERP_NUM * L2 * L2) continue;
    const a = clampInt(floorDiv(dot * COVER_ONE, L2), 0, COVER_ONE);
    cover[y * w + x] = a;
    if (2 * dot >= L2) mask[y * w + x] = 1;
  }
  const rows = new Uint32Array(h), cols = new Uint32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { rows[y]++; cols[x]++; }
  let maxRow = 0;
  for (let y = 0; y < h; y++) maxRow = Math.max(maxRow, rows[y]);
  if (!maxRow) return nothing("low-contrast", bg);

  // 6. The ink box: top, baseline (below the last dense row), left, right, bottom.
  const thr = Math.max(1, floorDiv(maxRow * ROW_EDGE_NUM * 2 + ROW_EDGE_DEN, ROW_EDGE_DEN * 2));
  let top = 0;
  while (top < h && rows[top] < thr) top++;
  let base = h - 1;
  while (base > top && rows[base] * BASE_SHARE < maxRow) base--;
  let left = 0;
  while (left < w && cols[left] < 1) left++;
  let right = w - 1;
  while (right > left && cols[right] < 1) right--;
  let bottom = h - 1;
  while (bottom > base && rows[bottom] < thr) bottom--;
  const capHeight = base - top + 1;

  // 7. Weight: stroke = 2 x ink area / ink outline length, in Q12. Area and outline both count
  //    the pixels from 15 % coverage, so a thin stroke split over two half-covered pixels is
  //    measured as one stroke (the mockup took the outline from the 50 % mask: such strokes had
  //    area but no outline and read as bold).
  const inked = new Uint8Array(n);
  let area = 0, edges = 0;
  for (let i = 0; i < n; i++) if (cover[i] * AREA_DEN >= AREA_NUM * COVER_ONE) { inked[i] = 1; area += cover[i]; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!inked[i]) continue;
    if (x === 0 || !inked[i - 1]) edges++;
    if (x === w - 1 || !inked[i + 1]) edges++;
    if (y === 0 || !inked[i - w]) edges++;
    if (y === h - 1 || !inked[i + w]) edges++;
  }
  const strokeQ = edges ? floorDiv(2 * area, edges) : 0;

  // 8. Size in half pixels (cap height / the typeface's ratio, rounded half up) and bold.
  const cap = CAP_RATIO[face], size2 = floorDiv(capHeight * 4000 + cap, 2 * cap);
  const bold = 2000 * strokeQ > BOLD_RATIO[face] * COVER_ONE * size2;
  return {
    found: true, reason: "ok", background: bg, textColour: col,
    ink: { left: x0 + left, right: x0 + right + 1, top: y0 + top, baseline: y0 + base + 1, bottom: y0 + bottom + 1 },
    capHeight, stroke: strokeQ / COVER_ONE, size: size2 / 2, bold,
  };
}
