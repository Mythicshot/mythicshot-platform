// Replace text: reads the old text in a box (background, text colour, ink box, size, weight) so
// new text can land in the same colour, size, weight and position. Needs no font, only pixels.
// Pure and portable like erase.ts: integers only (rational thresholds compared by
// cross-multiplying), spec in src/touch/SPEC.md, constants in src/touch/constants.ts. It answers
// only for one line of text on a plain background; anything else is refused with a reason.
import {
  AREA_DEN,
  AREA_NUM,
  BASE_SHARE,
  BG_SHARE_DEN,
  BG_SHARE_NUM,
  BOLD_OFFSET,
  BOLD_SLOPE,
  CAP_RATIO,
  CONTRAST_MIN,
  CONTRAST_SHARE,
  COVER_ONE,
  LINE_SHARE_DEN,
  LINE_SHARE_NUM,
  PERP_DEN,
  PERP_NUM,
  RING_NEAR,
  RING_SHARE_DEN,
  RING_SHARE_NUM,
  ROW_EDGE_DEN,
  ROW_EDGE_NUM,
  RUN_MAX_PX,
  SHAPE_DEN,
  SHAPE_NUM,
  SOLID_DEN,
  SOLID_NUM,
  STROKE_PERCENTILE,
  TEXT_MAX_BOX_PIXELS,
  TEXT_MIN_RING,
  TEXT_MIN_SIDE,
  TEXT_RING,
  TOP_MIN_PIXELS,
  TOP_SHARE,
  UNDERLINE_THIN,
} from "./constants.ts";
import { readable, span, type Box, type Picture } from "./erase.ts";

/** The typeface the new text is set in; it decides the cap-height ratio and the bold threshold. */
export type Typeface = "interface" | "serif" | "mono";

/**
 * Why the answer is what it is: "ok", or why nothing was found: "invalid" (no usable picture or
 * box), "small" (the box rounds to under TEXT_MIN_SIDE pixels on a side, or lies outside the
 * picture), "large" (over TEXT_MAX_BOX_PIXELS), "no-surroundings" (no ring to read the background
 * from), "busy" (the ring is not a plain background: a gradient, a photo, other things), "flat"
 * (nothing differs from the background), "low-contrast" (too little differs, or too faintly),
 * "not-text" (most of the box is not background), "lines" (more than one line of text), "shape"
 * (strokes too thick for their height: an icon or a block, not letters).
 */
export type TextReason = "ok" | "invalid" | "small" | "large" | "no-surroundings" | "busy" | "flat" | "low-contrast" | "not-text" | "lines" | "shape";

export interface TextAnalysis {
  /** False when there is no usable text; the other fields are then zero (background is kept when it was read). */
  found: boolean;
  reason: TextReason;
  /** Median colour of the ring around the box, RGB 0-255. */
  background: [number, number, number];
  /** Per channel, the median of that channel's most solid ink, RGB 0-255. */
  textColour: [number, number, number];
  /** The ink, in picture pixels: left and top inclusive; right, baseline and bottom exclusive (one past the last ink column or row). An underline is not ink. */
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

/** Numbers about the reading, for tests and measurement; not part of the contract (SPEC.md). */
export interface TextStats {
  /** Ring pixels, and those within RING_NEAR of the background. */
  ringPixels: number;
  ringNear: number;
  /** Box pixels, and those under CONTRAST_MIN from the background. */
  boxPixels: number;
  boxNear: number;
  /** Rows of the last block left out as an underline (0: none). */
  underlineRows: number;
  /** Blocks of ink rows after that (1 for one line with nothing detached above it). */
  blocks: number;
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

function nothing(reason: TextReason, background: [number, number, number] = [0, 0, 0]): TextAnalysis {
  return { found: false, reason, background, textColour: [0, 0, 0], ink: { left: 0, right: 0, top: 0, baseline: 0, bottom: 0 }, capHeight: 0, strokeQ: 0, stroke: 0, size: 0, bold: false };
}

/** The histogram median: the first level (from 0 up) whose running count times 2 reaches the total. */
function histMedian(hist: Uint32Array, total: number): number {
  let acc = 0;
  for (let l = 0; l < 256; l++) { acc += hist[l]; if (acc * 2 >= total) return l; }
  return 255;
}

/** Reads the old text in `box`. Never throws; `found` is false when there is no usable text. Alpha is ignored. */
export function analyseText(picture: Picture, box: Box, typeface: Typeface): TextAnalysis {
  return analyseTextWithStats(picture, box, typeface).analysis;
}

/** As analyseText, with numbers about the reading (statistics, not contract). */
export function analyseTextWithStats(picture: Picture, box: Box, typeface: Typeface): { analysis: TextAnalysis; stats: TextStats } {
  const stats: TextStats = { ringPixels: 0, ringNear: 0, boxPixels: 0, boxNear: 0, underlineRows: 0, blocks: 0 };
  const done = (analysis: TextAnalysis) => ({ analysis, stats });
  const face: Typeface = typeface === "serif" || typeface === "mono" ? typeface : "interface";
  if (!readable(picture) || box === null || typeof box !== "object") return done(nothing("invalid"));
  const SW = picture.width, SH = picture.height, src = picture.data;
  const sx = span(box.x, box.w), sy = span(box.y, box.h);
  if (sx === null || sy === null) return done(nothing("invalid"));

  // 8.2 The box: each edge rounded half up as floor(edge + 0.5) in doubles, clipped.
  const x0 = clampInt(Math.floor(sx[0] + 0.5), 0, SW), y0 = clampInt(Math.floor(sy[0] + 0.5), 0, SH);
  const x1 = clampInt(Math.floor(sx[1] + 0.5), 0, SW), y1 = clampInt(Math.floor(sy[1] + 0.5), 0, SH);
  const w = x1 - x0, h = y1 - y0;
  if (w < TEXT_MIN_SIDE || h < TEXT_MIN_SIDE) return done(nothing("small"));
  if (w * h > TEXT_MAX_BOX_PIXELS) return done(nothing("large"));
  const n = w * h, at = (i: number) => ((y0 + Math.floor(i / w)) * SW + x0 + (i % w)) * 4;

  // 8.3 Background: median of the ring TEXT_RING pixels wide around the box (counted first, then gathered).
  const rx0 = Math.max(0, x0 - TEXT_RING), rx1 = Math.min(SW, x1 + TEXT_RING), ry0 = Math.max(0, y0 - TEXT_RING), ry1 = Math.min(SH, y1 + TEXT_RING);
  const rn = (rx1 - rx0) * (ry1 - ry0) - n;
  if (rn < TEXT_MIN_RING) return done(nothing("no-surroundings"));
  const ring = new Int32Array(rn);
  let ri = 0;
  for (let y = ry0; y < ry1; y++) for (let x = rx0; x < rx1; x++) if (!(x >= x0 && x < x1 && y >= y0 && y < y1)) ring[ri++] = (y * SW + x) * 4;
  const bg: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < rn; i++) hist[src[ring[i] + c]]++;
    bg[c] = histMedian(hist, rn);
  }
  const far = (s: number) => Math.max(Math.abs(src[s] - bg[0]), Math.abs(src[s + 1] - bg[1]), Math.abs(src[s + 2] - bg[2]));

  // 8.4 A plain background: most of the ring is near its median (a gradient or a photo is not).
  let ringNear = 0;
  for (let i = 0; i < rn; i++) if (far(ring[i]) <= RING_NEAR) ringNear++;
  stats.ringPixels = rn; stats.ringNear = ringNear;
  if (ringNear * RING_SHARE_DEN < rn * RING_SHARE_NUM) return done(nothing("busy", bg));

  // 8.5 Each box pixel's distance from the background (largest channel difference).
  const dist = new Uint8Array(n);
  let zero = 0;
  for (let i = 0; i < n; i++) { dist[i] = far(at(i)); if (!dist[i]) zero++; }
  if (zero === n) return done(nothing("flat", bg));

  // 8.6 Contrast: pixels at least CONTRAST_MIN from the background must cover 2 % of their own
  //    bounding box (so sparse ink in a loose box still counts).
  let cn = 0, cl = w, cr = -1, ct = h, cb = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (dist[y * w + x] >= CONTRAST_MIN) { cn++; if (x < cl) cl = x; if (x > cr) cr = x; if (y < ct) ct = y; if (y > cb) cb = y; }
  if (!cn || cn * CONTRAST_SHARE < (cr - cl + 1) * (cb - ct + 1)) return done(nothing("low-contrast", bg));

  // 8.7 Text leaves most of its box background.
  stats.boxPixels = n; stats.boxNear = n - cn;
  if ((n - cn) * BG_SHARE_DEN < n * BG_SHARE_NUM) return done(nothing("not-text", bg));

  // 8.8 Text colour, channel by channel: the median of the pixels at least 92 % of that channel's
  //    top distance (the distance reached by the farthest 0.2 % of the box, at least 3 pixels).
  //    Per channel, so colour-fringed edges (where one channel is inked and the others are not)
  //    do not tint the answer.
  const col: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const dh = new Uint32Array(256);
    for (let i = 0; i < n; i++) dh[Math.abs(src[at(i) + c] - bg[c])]++;
    let acc = 0, top = 0;
    for (let l = 255; l >= 0; l--) { acc += dh[l]; if (acc * TOP_SHARE >= n && acc >= TOP_MIN_PIXELS) { top = l; break; } }
    const vh = new Uint32Array(256);
    let sn = 0;
    for (let i = 0; i < n; i++) {
      const v = src[at(i) + c];
      if (Math.abs(v - bg[c]) * SOLID_DEN >= top * SOLID_NUM) { vh[v]++; sn++; }
    }
    col[c] = histMedian(vh, sn);
  }

  // 8.9 Coverage (Q12) of every pixel on the background-to-text line, and the mask (the pixels at
  //    least half way along it).
  const t0 = col[0] - bg[0], t1 = col[1] - bg[1], t2 = col[2] - bg[2];
  const L2 = t0 * t0 + t1 * t1 + t2 * t2 || 1;
  // Coverage is measured on squared levels (a light model close to how renderers blend), so light
  // text on dark and dark text on light read alike.
  const lb0 = bg[0] * bg[0], lb1 = bg[1] * bg[1], lb2 = bg[2] * bg[2];
  const u0 = col[0] * col[0] - lb0, u1 = col[1] * col[1] - lb1, u2 = col[2] * col[2] - lb2;
  const M2 = u0 * u0 + u1 * u1 + u2 * u2 || 1;
  const cover = new Int32Array(n), mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const s = at(i), p0 = src[s] - bg[0], p1 = src[s + 1] - bg[1], p2 = src[s + 2] - bg[2];
    const dot = p0 * t0 + p1 * t1 + p2 * t2, pp = p0 * p0 + p1 * p1 + p2 * p2;
    // Off the line by more than 0.35 of its length (squared: 49/400): not ink, coverage 0.
    if (PERP_DEN * (pp * L2 - dot * dot) > PERP_NUM * L2 * L2) continue;
    if (2 * dot >= L2) mask[i] = 1;
    const lin = (src[s] * src[s] - lb0) * u0 + (src[s + 1] * src[s + 1] - lb1) * u1 + (src[s + 2] * src[s + 2] - lb2) * u2;
    cover[i] = clampInt(floorDiv(lin * COVER_ONE, M2), 0, COVER_ONE);
  }
  // 8.10 Per row and column: mask pixels (rows, cols); per row: inked pixels (coverage from 15 %, inkRows).
  // A row with no inked pixel is blank; a block is a maximal run of rows that are not blank.
  const rows = new Uint32Array(h), cols = new Uint32Array(w), inkRows = new Uint32Array(h);
  const inkedAt = (i: number) => cover[i] * AREA_DEN >= AREA_NUM * COVER_ONE;
  const count = () => {
    rows.fill(0); cols.fill(0); inkRows.fill(0);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (mask[i]) { rows[y]++; cols[x]++; }
      if (inkedAt(i)) inkRows[y]++;
    }
    let m = 0;
    for (let y = 0; y < h; y++) m = Math.max(m, rows[y]);
    return m;
  };
  /** The blocks, top to bottom, as [first row, last row]. */
  const blocks = () => {
    const b: [number, number][] = [];
    for (let y = 0; y < h; y++) if (inkRows[y] && (y === 0 || !inkRows[y - 1])) { let e = y; while (e + 1 < h && inkRows[e + 1]) e++; b.push([y, e]); }
    return b;
  };
  let maxRow = count();
  if (!maxRow) return done(nothing("low-contrast", bg));

  // 8.11 The last block, when there are several and it is at most a quarter of the ink's height, is
  //    not part of the line (an underline, or the top of a line below cut by the box): its rows,
  //    the blank rows above it and everything under it are left out of the mask and the coverage.
  {
    const b = blocks();
    const last = b[b.length - 1];
    if (b.length >= 2 && (last[1] - last[0] + 1) * UNDERLINE_THIN <= last[1] - b[0][0] + 1) {
      const from = b[b.length - 2][1] + 1;
      mask.fill(0, from * w); cover.fill(0, from * w);
      stats.underlineRows = last[1] - last[0] + 1;
      maxRow = count();
      if (!maxRow) return done(nothing("low-contrast", bg));
    }
  }

  // 8.12 One line: at most one block at least half as tall as the tallest (an i's dot or an accent
  //     is a block, but a short one).
  {
    const b = blocks();
    let tallest = 0;
    for (const [s, e] of b) tallest = Math.max(tallest, e - s + 1);
    let lines = 0;
    for (const [s, e] of b) if ((e - s + 1) * LINE_SHARE_DEN >= tallest * LINE_SHARE_NUM) lines++;
    stats.blocks = b.length;
    if (lines > 1) return done(nothing("lines", bg));
  }

  // 8.13 The ink box: top, baseline (below the last row with a quarter of the fullest row), left, right, bottom.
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

  // 8.14 Weight: the stroke's thickness across itself, measured at every inked pixel (coverage from
  //     15 %): h = the coverage summed along the pixel's horizontal run of inked pixels, v = the same
  //     along its vertical run (each held at RUN_MAX_PX pixels), thickness = h x v / sqrt(h^2 + v^2),
  //     which is exact for a straight stroke at any angle (an upright stem: h; a diagonal: neither h
  //     nor v alone). The stroke is the STROKE_PERCENTILE-th percentile of these, so the thick spots
  //     where strokes join or crowd do not count.
  const inked = new Uint8Array(n);
  let inkedCount = 0;
  for (let i = 0; i < n; i++) if (inkedAt(i)) { inked[i] = 1; inkedCount++; }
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

  // 8.15 Letters are thinner than they are tall: a stroke over 2/5 of the cap height is a shape.
  if (strokeQ * SHAPE_DEN > capHeight * COVER_ONE * SHAPE_NUM) return done(nothing("shape", bg));

  // 8.16-8.17 Size in half pixels (cap height / the typeface's ratio, rounded half up) and bold.
  const cap = CAP_RATIO[face], size2 = floorDiv(capHeight * 4000 + cap, 2 * cap);
  // Bold: stroke > slope x size + offset (the line separating the weights, calibrated on rendered text).
  const bold = 2000 * strokeQ > BOLD_SLOPE[face] * COVER_ONE * size2 + 2000 * BOLD_OFFSET[face];
  return done({
    found: true, reason: "ok", background: bg, textColour: col,
    ink: { left: x0 + left, right: x0 + right + 1, top: y0 + top, baseline: y0 + base + 1, bottom: y0 + bottom + 1 },
    capHeight, strokeQ, stroke: strokeQ / COVER_ONE, size: size2 / 2, bold,
  });
}
