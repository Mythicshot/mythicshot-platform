// Replace text: reads the old text in a box (background, text colour, ink box, size, weight) so
// new text can land in the same colour, size, weight and position. Needs no font, only pixels.
// Pure and portable like erase.ts: integers only (rational thresholds compared by
// cross-multiplying), spec in src/touch/SPEC.md, constants in src/touch/constants.ts.
import {
  AREA_DEN,
  AREA_NUM,
  BASE_SHARE,
  BOLD_OFFSET,
  BOLD_SLOPE,
  CAP_RATIO,
  CONTRAST_MIN,
  CONTRAST_SHARE,
  COVER_ONE,
  PERP_DEN,
  PERP_NUM,
  ROW_EDGE_DEN,
  ROW_EDGE_NUM,
  RUN_MAX_PX,
  SOLID_DEN,
  SOLID_NUM,
  STROKE_PERCENTILE,
  TEXT_MAX_BOX_PIXELS,
  TEXT_MIN_RING,
  TEXT_MIN_SIDE,
  TEXT_RING,
  TOP_MIN_PIXELS,
  TOP_SHARE,
} from "./constants.ts";
import { readable, span, type Box, type Picture } from "./erase.ts";

/** The typeface the new text is set in; it decides the cap-height ratio and the bold threshold. */
export type Typeface = "interface" | "serif" | "mono";

export interface TextAnalysis {
  /** False when there is no usable ink; the other fields are then zero (background is kept when it was read). */
  found: boolean;
  /** "ok", or why nothing was found. */
  reason: "ok" | "small" | "large" | "no-surroundings" | "flat" | "low-contrast";
  /** Median colour of the ring around the box, RGB 0-255. */
  background: [number, number, number];
  /** Median colour of the most solid ink, RGB 0-255. */
  textColour: [number, number, number];
  /** The ink, in picture pixels: left and top inclusive; right, baseline and bottom exclusive (one past the last ink column or row). */
  ink: { left: number; right: number; top: number; baseline: number; bottom: number };
  /** Height of the tallest letters above the baseline, in pixels. */
  capHeight: number;
  /** Average stroke thickness in 1/4096 pixel (an integer): the contract's value. */
  strokeQ: number;
  /** strokeQ / 4096, in pixels, for display. */
  stroke: number;
  /** The font size in pixels for the chosen typeface, a multiple of 0.5. */
  size: number;
  bold: boolean;
}

const floorDiv = (a: number, b: number): number => Math.floor(a / b);
/** floor(sqrt(v)) for an integer 0 <= v < 2^52, exact (Rust: u64::isqrt). */
function isqrt(v: number): number {
  let r = Math.floor(Math.sqrt(v));
  while (r * r > v) r--;
  while ((r + 1) * (r + 1) <= v) r++;
  return r;
}
const clampInt = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function nothing(reason: TextAnalysis["reason"], background: [number, number, number] = [0, 0, 0]): TextAnalysis {
  return { found: false, reason, background, textColour: [0, 0, 0], ink: { left: 0, right: 0, top: 0, baseline: 0, bottom: 0 }, capHeight: 0, strokeQ: 0, stroke: 0, size: 0, bold: false };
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

/** Reads the old text in `box`. Never throws; `found` is false when there is no usable ink. Alpha is ignored. */
export function analyseText(picture: Picture, box: Box, typeface: Typeface): TextAnalysis {
  const face: Typeface = typeface === "serif" || typeface === "mono" ? typeface : "interface";
  if (!readable(picture) || box === null || typeof box !== "object") return nothing("small");
  const SW = picture.width, SH = picture.height, src = picture.data;
  const sx = span(box.x, box.w), sy = span(box.y, box.h);
  if (sx === null || sy === null) return nothing("small");

  // 1. The box: each edge rounded half up (floor(edge + 0.5)), clipped.
  const x0 = clampInt(Math.floor(sx[0] + 0.5), 0, SW), y0 = clampInt(Math.floor(sy[0] + 0.5), 0, SH);
  const x1 = clampInt(Math.floor(sx[1] + 0.5), 0, SW), y1 = clampInt(Math.floor(sy[1] + 0.5), 0, SH);
  const w = x1 - x0, h = y1 - y0;
  if (w < TEXT_MIN_SIDE || h < TEXT_MIN_SIDE) return nothing("small");
  if (w * h > TEXT_MAX_BOX_PIXELS) return nothing("large");

  // 2. Background: median of the ring TEXT_RING pixels wide around the box (counted first, then gathered).
  const rx0 = Math.max(0, x0 - TEXT_RING), rx1 = Math.min(SW, x1 + TEXT_RING), ry0 = Math.max(0, y0 - TEXT_RING), ry1 = Math.min(SH, y1 + TEXT_RING);
  const rn = (rx1 - rx0) * (ry1 - ry0) - w * h;
  if (rn < TEXT_MIN_RING) return nothing("no-surroundings");
  const ring = new Int32Array(rn);
  let ri = 0;
  for (let y = ry0; y < ry1; y++) for (let x = rx0; x < rx1; x++) if (!(x >= x0 && x < x1 && y >= y0 && y < y1)) ring[ri++] = (y * SW + x) * 4;
  const bg = median(src, ring, rn);

  // 3. Each pixel's distance from the background (largest channel difference), and its histogram.
  const n = w * h, dist = new Uint8Array(n), dh = new Uint32Array(256);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((y0 + y) * SW + x0 + x) * 4;
    const d = Math.max(Math.abs(src[s] - bg[0]), Math.abs(src[s + 1] - bg[1]), Math.abs(src[s + 2] - bg[2]));
    dist[y * w + x] = d; dh[d]++;
  }
  if (dh[0] === n) return nothing("flat", bg);

  // 4. Contrast: pixels at least CONTRAST_MIN from the background must cover 2 % of their own
  //    bounding box (so sparse ink in a loose box still counts). Top: the distance reached by the
  //    farthest 0.2 % of the box (at least 3 pixels).
  let cn = 0, cl = w, cr = -1, ct = h, cb = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (dist[y * w + x] >= CONTRAST_MIN) { cn++; if (x < cl) cl = x; if (x > cr) cr = x; if (y < ct) ct = y; if (y > cb) cb = y; }
  if (!cn || cn * CONTRAST_SHARE < (cr - cl + 1) * (cb - ct + 1)) return nothing("low-contrast", bg);
  let acc = 0, topDist = 0;
  for (let l = 255; l >= 0; l--) { acc += dh[l]; if (acc * TOP_SHARE >= n && acc >= TOP_MIN_PIXELS) { topDist = l; break; } }

  // 5. Text colour: median of the solid pixels (at least 92 % of the top distance).
  let sn = 0;
  for (let i = 0; i < n; i++) if (dist[i] * SOLID_DEN >= topDist * SOLID_NUM) sn++;
  const solid = new Int32Array(sn);
  sn = 0;
  for (let i = 0; i < n; i++) if (dist[i] * SOLID_DEN >= topDist * SOLID_NUM) solid[sn++] = ((y0 + Math.floor(i / w)) * SW + x0 + (i % w)) * 4;
  const col = median(src, solid, sn);

  // 6. Ink coverage (Q12) from where each pixel lies on the line from background to text colour.
  const t0 = col[0] - bg[0], t1 = col[1] - bg[1], t2 = col[2] - bg[2];
  const L2 = t0 * t0 + t1 * t1 + t2 * t2 || 1;
  // Coverage is measured on squared levels (a light model close to how renderers blend), so light
  // text on dark and dark text on light read alike.
  const lb0 = bg[0] * bg[0], lb1 = bg[1] * bg[1], lb2 = bg[2] * bg[2];
  const u0 = col[0] * col[0] - lb0, u1 = col[1] * col[1] - lb1, u2 = col[2] * col[2] - lb2;
  const M2 = u0 * u0 + u1 * u1 + u2 * u2 || 1;
  const cover = new Int32Array(n), mask = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((y0 + y) * SW + x0 + x) * 4, p0 = src[s] - bg[0], p1 = src[s + 1] - bg[1], p2 = src[s + 2] - bg[2];
    const dot = p0 * t0 + p1 * t1 + p2 * t2, pp = p0 * p0 + p1 * p1 + p2 * p2;
    // Off the line by more than 0.35 of its length (squared: 49/400): not ink.
    if (PERP_DEN * (pp * L2 - dot * dot) > PERP_NUM * L2 * L2) continue;
    if (2 * dot >= L2) mask[y * w + x] = 1;
    const lin = (src[s] * src[s] - lb0) * u0 + (src[s + 1] * src[s + 1] - lb1) * u1 + (src[s + 2] * src[s + 2] - lb2) * u2;
    cover[y * w + x] = clampInt(floorDiv(lin * COVER_ONE, M2), 0, COVER_ONE);
  }
  const rows = new Uint32Array(h), cols = new Uint32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { rows[y]++; cols[x]++; }
  let maxRow = 0;
  for (let y = 0; y < h; y++) maxRow = Math.max(maxRow, rows[y]);
  if (!maxRow) return nothing("low-contrast", bg);

  // 7. The ink box: top, baseline (below the last dense row), left, right, bottom.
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

  // 8. Weight: the stroke's thickness across itself, measured at every inked pixel (coverage from
  //    15 %): h = the coverage summed along the pixel's horizontal run of inked pixels, v = the same
  //    along its vertical run (each held at RUN_MAX_PX pixels), thickness = h x v / sqrt(h^2 + v^2),
  //    which is exact for a straight stroke at any angle (an upright stem: h; a diagonal: neither h
  //    nor v alone). The stroke is the STROKE_PERCENTILE-th percentile of these, so the thick spots
  //    where strokes join or crowd do not count.
  const inked = new Uint8Array(n);
  let inkedCount = 0;
  for (let i = 0; i < n; i++) if (cover[i] * AREA_DEN >= AREA_NUM * COVER_ONE) { inked[i] = 1; inkedCount++; }
  const runH = new Int32Array(n), runV = new Int32Array(n), runMax = RUN_MAX_PX * COVER_ONE;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; ) {
    if (!inked[y * w + x]) { x++; continue; }
    let e = x, sum = 0;
    while (e < w && inked[y * w + e]) sum += cover[y * w + e++];
    sum = Math.min(sum, runMax);
    for (let k = x; k < e; k++) runH[y * w + k] = sum;
    x = e;
  }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; ) {
    if (!inked[y * w + x]) { y++; continue; }
    let e = y, sum = 0;
    while (e < h && inked[e * w + x]) { sum += cover[e * w + x]; e++; }
    sum = Math.min(sum, runMax);
    for (let k = y; k < e; k++) runV[k * w + x] = sum;
    y = e;
  }
  const across = new Float64Array(inkedCount);
  let ai = 0;
  for (let i = 0; i < n; i++) if (inked[i]) across[ai++] = floorDiv(runH[i] * runV[i], isqrt(runH[i] * runH[i] + runV[i] * runV[i]));
  across.sort();
  const strokeQ = inkedCount ? across[floorDiv(inkedCount * STROKE_PERCENTILE, 100)] : 0;

  // 9. Size in half pixels (cap height / the typeface's ratio, rounded half up) and bold.
  const cap = CAP_RATIO[face], size2 = floorDiv(capHeight * 4000 + cap, 2 * cap);
  // Bold: stroke > slope x size + offset (the line separating the weights, calibrated on rendered text).
  const bold = 2000 * strokeQ > BOLD_SLOPE[face] * COVER_ONE * size2 + 2000 * BOLD_OFFSET[face];
  return {
    found: true, reason: "ok", background: bg, textColour: col,
    ink: { left: x0 + left, right: x0 + right + 1, top: y0 + top, baseline: y0 + base + 1, bottom: y0 + bottom + 1 },
    capHeight, strokeQ, stroke: strokeQ / COVER_ONE, size: size2 / 2, bold,
  };
}
