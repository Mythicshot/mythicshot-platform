// Erase: fills a box of a picture from its surroundings, for the image editor's touch-up tools.
// Pure and portable: integer arithmetic on typed arrays only, no canvas, no DOM, no Math.random,
// no fractions whose rounding could differ between engines. The Rust port follows
// src/touch/SPEC.md (the contract), and the fixtures in test/fixtures/touch/ hold both to the same
// bytes. Every constant is in src/touch/constants.ts.
import {
  BAND,
  BAND_MIN_PIXELS,
  COARSE_MAX_PIXELS,
  COARSE_SWEEPS,
  COARSEN_MIN_SIDE,
  ERASE_MAX_WORK_PIXELS,
  EVEN_TOLERANCE,
  FIXED_HALF,
  FIXED_ONE,
  FIXED_SHIFT,
  GRAIN_DEN,
  GRAIN_MIN_BIN,
  GRAIN_NUM,
  GRAIN_OWN,
  GRAIN_SHARED,
  LINE_WINS_TOLERANCE,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  LUMA_SHIFT,
  MATCH_TOLERANCE,
  NOISE_BIN_SHIFT,
  NOISE_BINS,
  NOISE_MIN_SAMPLES,
  NOISY_MIN_BIN,
  OMEGA_COARSE,
  OMEGA_REFINE,
  OMEGA_SHIFT,
  PAD,
  REFINE_SWEEPS,
  STOP_DELTA,
  VALUE_MAX,
  VALUE_MIN,
} from "./constants.ts";
import { nextDraw, seeded } from "./random.ts";

/** A picture: RGBA, 8 bits per channel, rows top to bottom, not premultiplied. */
export interface Picture {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}
/** A box in picture pixels; a negative width or height spans back from x or y. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** "lines" carries rows and columns across where both sides agree; "smooth" only blends. */
export type EraseMode = "lines" | "smooth";
/**
 * Why a patch is what it is: "ok"; "no-surroundings" (nothing known around the box: the patch is
 * fully transparent); or, with an empty patch, "invalid" (no usable picture or box), "outside" (the
 * box, before growing, does not touch the picture) or "large" (the work area is over
 * ERASE_MAX_WORK_PIXELS).
 */
export type EraseReason = "ok" | "no-surroundings" | "invalid" | "outside" | "large";
/** The filled patch: the grown box clipped to the picture, RGBA, straight alpha. Empty (w = h = 0) when there is nothing to fill. */
export interface Patch {
  x: number;
  y: number;
  w: number;
  h: number;
  data: Uint8ClampedArray;
  reason: EraseReason;
}

/** In the map of how each patch pixel was made: carried along its row. */
export const HOW_ACROSS = 1;
/** Carried down its column. */
export const HOW_DOWN = 2;
/** Blended by the membrane fill. */
export const HOW_BLENDED = 3;

export interface EraseStats {
  /** The work area: the patch plus up to BAND pixels around it, inside the picture. */
  workWidth: number;
  workHeight: number;
  /** Pixels to fill (the patch's). */
  unknown: number;
  across: number;
  down: number;
  blended: number;
  /** Median noise of the ring around the box, in levels (histogram bin). */
  noiseBin: number;
  noisy: boolean;
  grain: boolean;
  /** Levels in the last membrane solve's pyramid. */
  levels: number;
  /** Sweeps and single-pixel updates over all solves (a trial fill for a line conflict included). */
  sweeps: number;
  updates: number;
  /** Times a solver value was held at VALUE_MIN or VALUE_MAX (a safety net; see SPEC.md 5.4). */
  clamped: number;
  /** Known cells on the coarsest level of the last solve. */
  coarseKnown: number;
}

const EMPTY_STATS = (): EraseStats => ({ workWidth: 0, workHeight: 0, unknown: 0, across: 0, down: 0, blended: 0, noiseBin: 0, noisy: false, grain: false, levels: 0, sweeps: 0, updates: 0, clamped: 0, coarseKnown: 0 });

/** Floor division by a positive integer; exact for |a| < 2^53 (Rust: i64::div_euclid). */
const floorDiv = (a: number, b: number): number => Math.floor(a / b);
const clampInt = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Fills the box from its surroundings and answers the patch; the picture is left untouched. */
export function erase(picture: Picture, box: Box, mode: EraseMode): Patch {
  return eraseWithStats(picture, box, mode).patch;
}

/**
 * A box's span on one axis from its position and (possibly negative) size: [lo, hi), or null if
 * not finite or empty. Empty includes a size lost to rounding (x + w == x in doubles, as for
 * w = 1e-320 or x = 1e17, w = 1): such a box has no width at all.
 */
export function span(pos: unknown, size: unknown): [number, number] | null {
  if (typeof pos !== "number" || typeof size !== "number" || !Number.isFinite(pos) || !Number.isFinite(size) || size === 0) return null;
  const lo = size < 0 ? pos + size : pos, hi = size < 0 ? pos : pos + size;
  return Number.isFinite(lo) && Number.isFinite(hi) && lo < hi ? [lo, hi] : null;
}

/**
 * The intrinsic %TypedArray%.prototype[Symbol.toStringTag] getter: it reads the array's internal
 * kind (any realm) and answers undefined for anything that is not a typed array, so an object
 * with a Symbol.toStringTag of its own cannot pass for one.
 */
const TYPED_ARRAY_KIND = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)!.get!;
/** The intrinsic length getter, so an own "length" property on the array cannot overstate it. */
const TYPED_ARRAY_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "length")!.get!;

/** Whether `d` is a byte array (a Uint8Array or a Uint8ClampedArray, from any realm). */
function isBytes(d: unknown): d is Uint8Array | Uint8ClampedArray {
  const kind = TYPED_ARRAY_KIND.call(d);
  return kind === "Uint8Array" || kind === "Uint8ClampedArray";
}

/**
 * The picture's width, height and data, each read once (so a getter answering differently on a
 * second read cannot lead past the data), or null if it is not usable: positive integer width and
 * height, and data a byte array of at least width x height x 4 bytes (rows width x 4 bytes apart;
 * bytes past the last row are ignored). Used by text.ts too.
 */
export function readPicture(p: unknown): { W: number; H: number; data: Uint8Array | Uint8ClampedArray } | null {
  if (p === null || typeof p !== "object") return null;
  const W = (p as Picture).width, H = (p as Picture).height, data = (p as Picture).data;
  if (!(Number.isInteger(W) && Number.isInteger(H) && W >= 1 && H >= 1 && isBytes(data))) return null;
  const length = TYPED_ARRAY_LENGTH.call(data) as number;
  return length >= W * H * 4 ? { W, H, data } : null;
}

/** Whether `p` is a picture whose size and data can be read (see readPicture). */
export function readable(p: unknown): p is Picture {
  return readPicture(p) !== null;
}

/** As erase(), with the map of how each patch pixel was made (HOW_x, row by row) and numbers about the work. */
export function eraseWithStats(picture: Picture, box: Box, mode: EraseMode): { patch: Patch; how: Uint8Array; stats: EraseStats } {
  const stats = EMPTY_STATS();
  const empty = (reason: EraseReason) => ({ patch: { x: 0, y: 0, w: 0, h: 0, data: new Uint8ClampedArray(0), reason }, how: new Uint8Array(0), stats });
  const pic = readPicture(picture);
  if (pic === null || box === null || typeof box !== "object") return empty("invalid");
  const SW = pic.W, SH = pic.H, src = pic.data;
  const sx = span(box.x, box.w), sy = span(box.y, box.h);
  if (sx === null || sy === null) return empty("invalid");

  // 1. The box must touch the picture before it is grown; then the grown box (the patch) and the work area.
  const fx0 = Math.floor(sx[0]), fx1 = Math.ceil(sx[1]), fy0 = Math.floor(sy[0]), fy1 = Math.ceil(sy[1]);
  if (fx0 >= SW || fx1 <= 0 || fy0 >= SH || fy1 <= 0) return empty("outside");
  const x0 = clampInt(fx0 - PAD, 0, SW), y0 = clampInt(fy0 - PAD, 0, SH);
  const x1 = clampInt(fx1 + PAD, 0, SW), y1 = clampInt(fy1 + PAD, 0, SH);
  const w = x1 - x0, h = y1 - y0;
  const ox = Math.max(0, x0 - BAND), oy = Math.max(0, y0 - BAND);
  const Wd = Math.min(SW, x1 + BAND) - ox, Hd = Math.min(SH, y1 + BAND) - oy, n = Wd * Hd;
  if (n > ERASE_MAX_WORK_PIXELS) return empty("large");
  const px0 = x0 - ox, py0 = y0 - oy; // the patch's corner in the work area
  stats.workWidth = Wd; stats.workHeight = Hd; stats.unknown = w * h;

  // 2. Load the surroundings, premultiplied, in Q12. Patch pixels are never read: they stay 0, unknown.
  const v = new Int32Array(n * 4), fixed = new Uint8Array(n);
  let known = 0;
  for (let y = 0; y < Hd; y++) for (let x = 0; x < Wd; x++) {
    if (x >= px0 && x < px0 + w && y >= py0 && y < py0 + h) continue;
    const i = y * Wd + x, s = ((oy + y) * SW + ox + x) * 4, j = i * 4, a = src[s + 3];
    for (let k = 0; k < 3; k++) v[j + k] = floorDiv(src[s + k] * a * 2 * FIXED_ONE + 255, 510);
    v[j + 3] = a * FIXED_ONE;
    fixed[i] = 1;
    known++;
  }
  // Nothing known (the box covers the whole picture): a fully transparent patch, no solve.
  if (!known) {
    stats.blended = w * h;
    return { patch: { x: x0, y: y0, w, h, data: new Uint8ClampedArray(w * h * 4), reason: "no-surroundings" }, how: new Uint8Array(w * h).fill(HOW_BLENDED), stats };
  }

  // 3. How busy the ring around the box is.
  const noiseBin = ringNoise(v, Wd, Hd, px0, py0, w, h);
  stats.noiseBin = noiseBin;
  stats.noisy = noiseBin >= NOISY_MIN_BIN;
  const how = new Uint8Array(w * h);

  // 4. Lines: rows, then columns, carried across where both sides agree.
  if (mode !== "smooth" && !stats.noisy) carryLines(v, fixed, how, Wd, Hd, px0, py0, w, h, stats);

  // 5. The membrane fill for everything still unknown.
  for (let i = 0; i < w * h; i++) if (!how[i]) { how[i] = HOW_BLENDED; stats.blended++; }
  if (stats.blended) solve(v, fixed, Wd, Hd, stats);

  // 6. Out: un-premultiply, add grain to blended pixels if the ring is busy, round to bytes.
  stats.grain = stats.blended > 0 && noiseBin >= GRAIN_MIN_BIN;
  const rng = seeded(x0, y0, w, h), data = new Uint8ClampedArray(w * h * 4), grain = [0, 0, 0];
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const j = ((py0 + yy) * Wd + px0 + xx) * 4, o = (yy * w + xx) * 4;
    const blended = how[yy * w + xx] === HOW_BLENDED;
    if (stats.grain && blended) {
      const shared = nextDraw(rng);
      for (let k = 0; k < 3; k++) grain[k] = floorDiv(noiseBin * GRAIN_NUM * (GRAIN_SHARED * shared + GRAIN_OWN * nextDraw(rng)), GRAIN_DEN);
    }
    const A = v[j + 3], a = clampInt((A + FIXED_HALF) >> FIXED_SHIFT, 0, 255);
    if (a === 0) continue; // fully transparent: (0, 0, 0, 0)
    for (let k = 0; k < 3; k++) {
      let c = floorDiv(v[j + k] * 255 * FIXED_ONE, A);
      if (stats.grain && blended) c += grain[k];
      data[o + k] = clampInt((c + FIXED_HALF) >> FIXED_SHIFT, 0, 255);
    }
    data[o + 3] = a;
  }
  return { patch: { x: x0, y: y0, w, h, data, reason: "ok" }, how, stats };
}

/**
 * The ring's noise: for every work pixel at least one pixel away from the work area's edge and
 * outside the patch grown by one, |4 x luma - its 4 neighbours' luma| rounded to whole levels;
 * answers the median (0 with fewer than NOISE_MIN_SAMPLES samples).
 */
function ringNoise(v: Int32Array, Wd: number, Hd: number, px0: number, py0: number, w: number, h: number): number {
  const luma = new Int32Array(Wd * Hd);
  for (let i = 0; i < Wd * Hd; i++) luma[i] = (LUMA_R * v[i * 4] + LUMA_G * v[i * 4 + 1] + LUMA_B * v[i * 4 + 2]) >> LUMA_SHIFT;
  const hist = new Uint32Array(NOISE_BINS);
  let count = 0;
  for (let y = 1; y < Hd - 1; y++) for (let x = 1; x < Wd - 1; x++) {
    if (x >= px0 - 1 && x < px0 + w + 1 && y >= py0 - 1 && y < py0 + h + 1) continue;
    const i = y * Wd + x;
    const d = Math.abs(4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - Wd] - luma[i + Wd]);
    hist[Math.min(NOISE_BINS - 1, (d + (1 << (NOISE_BIN_SHIFT - 1))) >> NOISE_BIN_SHIFT)]++;
    count++;
  }
  if (count < NOISE_MIN_SAMPLES) return 0;
  let acc = 0;
  for (let b = 0; b < NOISE_BINS; b++) { acc += hist[b]; if (acc * 2 >= count) return b; }
  return NOISE_BINS - 1;
}

/** A band's reading: pixel count k (0 = outside the picture, -1 = not even) and the per-channel mean in `mean[o..o+3]`. */
function band(v: Int32Array, Wd: number, Hd: number, sx: number, sy: number, dx: number, dy: number, mean: Int32Array, o: number): number {
  let k = 0, x = sx, y = sy;
  const sum = [0, 0, 0, 0];
  while (k < BAND && x >= 0 && y >= 0 && x < Wd && y < Hd) {
    const j = (y * Wd + x) * 4;
    for (let c = 0; c < 4; c++) sum[c] += v[j + c];
    k++; x += dx; y += dy;
  }
  if (k < BAND_MIN_PIXELS) return 0;
  for (let c = 0; c < 4; c++) mean[o + c] = floorDiv(sum[c], k);
  const tol = EVEN_TOLERANCE * FIXED_ONE * k;
  x = sx; y = sy;
  for (let i = 0; i < k; i++) {
    const j = (y * Wd + x) * 4;
    for (let c = 0; c < 4; c++) if (Math.abs(v[j + c] * k - sum[c]) > tol) return -1;
    x += dx; y += dy;
  }
  return k;
}

const maxDiff4 = (p: Int32Array | number[], i: number, q: Int32Array | number[], j: number): number =>
  Math.max(Math.abs(p[i] - q[j]), Math.abs(p[i + 1] - q[j + 1]), Math.abs(p[i + 2] - q[j + 2]), Math.abs(p[i + 3] - q[j + 3]));

/** One side's status for a row or column: 0 not carried, 1 both sides match, 2 only the first side, 3 only the second. */
function sideStatus(k1: number, k2: number, means: Int32Array, o: number): number {
  if (k1 > 0 && k2 > 0) return maxDiff4(means, o, means, o + 4) <= MATCH_TOLERANCE * FIXED_ONE ? 1 : 0;
  if (k1 > 0 && k2 === 0) return 2;
  if (k1 === 0 && k2 > 0) return 3;
  return 0;
}

/**
 * Value of a carried row (or column) at position p (0-based along the patch side of length len):
 * a single side's mean, or the straight line through the two bands' centres. out[0..3].
 */
function carried(status: number, means: Int32Array, o: number, k1: number, k2: number, p: number, len: number, out: number[]): void {
  if (status === 2) { for (let c = 0; c < 4; c++) out[c] = means[o + c]; return; }
  if (status === 3) { for (let c = 0; c < 4; c++) out[c] = means[o + 4 + c]; return; }
  // Band centres at -1 - (k1 - 1)/2 and len + (k2 - 1)/2; in half pixels the distances are exact integers.
  const num = 2 * p + 1 + k1, den = 2 * len + k1 + k2;
  for (let c = 0; c < 4; c++) out[c] = means[o + c] + floorDiv((means[o + 4 + c] - means[o + c]) * num, den);
}

function carryLines(v: Int32Array, fixed: Uint8Array, how: Uint8Array, Wd: number, Hd: number, px0: number, py0: number, w: number, h: number, stats: EraseStats): void {
  // Rows: a band left of the patch (read leftward) and one right of it (read rightward).
  const rowMeans = new Int32Array(h * 8), rowK = new Int32Array(h * 2), rowOK = new Uint8Array(h);
  for (let yy = 0; yy < h; yy++) {
    const kl = band(v, Wd, Hd, px0 - 1, py0 + yy, -1, 0, rowMeans, yy * 8), kr = band(v, Wd, Hd, px0 + w, py0 + yy, 1, 0, rowMeans, yy * 8 + 4);
    rowK[yy * 2] = kl; rowK[yy * 2 + 1] = kr;
    rowOK[yy] = sideStatus(kl, kr, rowMeans, yy * 8);
  }
  // Columns: a band above (read upward) and one below (read downward).
  const colMeans = new Int32Array(w * 8), colK = new Int32Array(w * 2), colOK = new Uint8Array(w);
  for (let xx = 0; xx < w; xx++) {
    const kt = band(v, Wd, Hd, px0 + xx, py0 - 1, 0, -1, colMeans, xx * 8), kb = band(v, Wd, Hd, px0 + xx, py0 + h, 0, 1, colMeans, xx * 8 + 4);
    colK[xx * 2] = kt; colK[xx * 2 + 1] = kb;
    colOK[xx] = sideStatus(kt, kb, colMeans, xx * 8);
  }
  const hv = [0, 0, 0, 0], vv = [0, 0, 0, 0];
  const rowVal = (xx: number, yy: number) => carried(rowOK[yy], rowMeans, yy * 8, rowK[yy * 2], rowK[yy * 2 + 1], xx, w, hv);
  const colVal = (xx: number, yy: number) => carried(colOK[xx], colMeans, xx * 8, colK[xx * 2], colK[xx * 2 + 1], yy, h, vv);
  const wins = LINE_WINS_TOLERANCE * FIXED_ONE;

  // A conflict anywhere (a carried row and a carried column disagreeing) needs a trial fill to judge by.
  let trial: Int32Array | null = null;
  search: for (let yy = 0; yy < h; yy++) {
    if (!rowOK[yy]) continue;
    for (let xx = 0; xx < w; xx++) {
      if (!colOK[xx]) continue;
      rowVal(xx, yy); colVal(xx, yy);
      if (maxDiff4(hv, 0, vv, 0) > wins) {
        trial = v.slice();
        solve(trial, fixed, Wd, Hd, stats); // solve() reads `fixed` and never writes it
        break search;
      }
    }
  }
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const r = rowOK[yy], c = colOK[xx];
    if (!r && !c) continue;
    const i = (py0 + yy) * Wd + px0 + xx, j = i * 4;
    let pick: 0 | 1 | 2;
    if (r && c) {
      rowVal(xx, yy); colVal(xx, yy);
      if (maxDiff4(hv, 0, vv, 0) <= wins) pick = 0;
      else {
        let dh = 0, dv = 0;
        for (let k = 0; k < 4; k++) { dh += Math.abs(hv[k] - trial![j + k]); dv += Math.abs(vv[k] - trial![j + k]); }
        pick = dh >= dv ? 1 : 2;
      }
    } else if (r) { rowVal(xx, yy); pick = 1; } else { colVal(xx, yy); pick = 2; }
    for (let k = 0; k < 4; k++) v[j + k] = pick === 0 ? (hv[k] + vv[k]) >> 1 : pick === 1 ? hv[k] : vv[k];
    fixed[i] = 1;
    if (pick === 2) { how[yy * w + xx] = HOW_DOWN; stats.down++; } else { how[yy * w + xx] = HOW_ACROSS; stats.across++; }
  }
}

interface Level {
  v: Int32Array;
  fixed: Uint8Array;
  W: number;
  H: number;
  /** Whether this level's x (y) axis was halved to make the next coarser level. */
  hx: number;
  hy: number;
}

/**
 * The membrane (Laplace) fill: every unknown value becomes the average of its 4 neighbours.
 * Coarse to fine: a pyramid of halved copies, the coarsest relaxed from the known values' mean,
 * each finer level started from the coarser one (bilinear) and relaxed. Bounded: see SPEC.md.
 */
function solve(v: Int32Array, fixed: Uint8Array, W: number, H: number, stats: EraseStats): void {
  const levels: Level[] = [{ v, fixed, W, H, hx: 0, hy: 0 }];
  for (;;) {
    const f = levels[levels.length - 1];
    if (f.W * f.H <= COARSE_MAX_PIXELS) break;
    const hx = f.W >= COARSEN_MIN_SIDE ? 1 : 0, hy = f.H >= COARSEN_MIN_SIDE ? 1 : 0;
    if (!hx && !hy) break;
    f.hx = hx; f.hy = hy;
    const cW = hx ? (f.W + 1) >> 1 : f.W, cH = hy ? (f.H + 1) >> 1 : f.H;
    const cv = new Int32Array(cW * cH * 4), cf = new Uint8Array(cW * cH), cnt = new Uint8Array(cW * cH);
    for (let y = 0; y < f.H; y++) for (let x = 0; x < f.W; x++) {
      const i = y * f.W + x;
      if (!f.fixed[i]) continue;
      const c = (y >> hy) * cW + (x >> hx);
      for (let k = 0; k < 4; k++) cv[c * 4 + k] += f.v[i * 4 + k];
      cnt[c]++;
    }
    for (let c = 0; c < cW * cH; c++) if (cnt[c]) { cf[c] = 1; for (let k = 0; k < 4; k++) cv[c * 4 + k] = floorDiv(cv[c * 4 + k], cnt[c]); }
    levels.push({ v: cv, fixed: cf, W: cW, H: cH, hx: 0, hy: 0 });
  }
  stats.levels = levels.length;

  // The coarsest level: unknown values start at the mean of the known ones (0 if none), then relax.
  const top = levels[levels.length - 1];
  const sum = [0, 0, 0, 0];
  let known = 0;
  for (let i = 0; i < top.W * top.H; i++) if (top.fixed[i]) { known++; for (let k = 0; k < 4; k++) sum[k] += top.v[i * 4 + k]; }
  stats.coarseKnown = known;
  for (let i = 0; i < top.W * top.H; i++) if (!top.fixed[i]) for (let k = 0; k < 4; k++) top.v[i * 4 + k] = known ? floorDiv(sum[k], known) : 0;
  relax(top, COARSE_SWEEPS, OMEGA_COARSE, stats);

  // Each finer level: unknown values from the coarser level, bilinear, then relax.
  for (let l = levels.length - 2; l >= 0; l--) {
    const f = levels[l], c = levels[l + 1];
    for (let y = 0; y < f.H; y++) {
      const [ya, yb, ty] = axis(y, f.hy, c.H);
      for (let x = 0; x < f.W; x++) {
        const i = y * f.W + x;
        if (f.fixed[i]) continue;
        const [xa, xb, tx] = axis(x, f.hx, c.W);
        const a = (ya * c.W + xa) * 4, b = (ya * c.W + xb) * 4, d = (yb * c.W + xa) * 4, e = (yb * c.W + xb) * 4;
        for (let k = 0; k < 4; k++) f.v[i * 4 + k] = ((c.v[a + k] * (4 - tx) + c.v[b + k] * tx) * (4 - ty) + (c.v[d + k] * (4 - tx) + c.v[e + k] * tx) * ty) >> 4;
      }
    }
    relax(f, REFINE_SWEEPS, OMEGA_REFINE, stats);
  }
}

/** Where fine coordinate p falls on the coarser level's axis (length n): the two coarse cells and the weight of the second, in quarters. */
function axis(p: number, halved: number, n: number): [number, number, number] {
  if (!halved) return [p, p, 0];
  const q = 2 * p - 1; // (p - 1/2) / 2 in quarter units
  if (q < 0) return [0, 0, 0];
  let a = q >> 2, t = q & 3;
  if (a >= n - 1) { a = n - 1; t = 0; }
  return [a, Math.min(n - 1, a + 1), t];
}

/**
 * Red-black successive over-relaxation of the unknown values: red (x + y even) then black, each
 * value moved by omega x (mean of its neighbours inside the level - value); at most `maxSweeps`
 * sweeps, stopping after a sweep in which no value moved by more than STOP_DELTA.
 */
function relax(L: Level, maxSweeps: number, omega: number, stats: EraseStats): void {
  const { v, fixed, W, H } = L;
  let nu = 0;
  for (let i = 0; i < W * H; i++) if (!fixed[i]) nu++;
  if (!nu) return;
  const list = new Int32Array(nu);
  let r = 0;
  for (let pass = 0; pass < 2; pass++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!fixed[y * W + x] && ((x + y) & 1) === pass) list[r++] = y * W + x;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let moved = 0;
    for (let q = 0; q < nu; q++) {
      const i = list[q], x = i % W, j = i * 4;
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0, c = 0, m: number;
      if (x > 0) { m = j - 4; s0 += v[m]; s1 += v[m + 1]; s2 += v[m + 2]; s3 += v[m + 3]; c++; }
      if (x < W - 1) { m = j + 4; s0 += v[m]; s1 += v[m + 1]; s2 += v[m + 2]; s3 += v[m + 3]; c++; }
      if (i >= W) { m = j - W * 4; s0 += v[m]; s1 += v[m + 1]; s2 += v[m + 2]; s3 += v[m + 3]; c++; }
      if (i < W * (H - 1)) { m = j + W * 4; s0 += v[m]; s1 += v[m + 1]; s2 += v[m + 2]; s3 += v[m + 3]; c++; }
      if (!c) continue;
      const d0 = ((floorDiv(s0, c) - v[j]) * omega) >> OMEGA_SHIFT, d1 = ((floorDiv(s1, c) - v[j + 1]) * omega) >> OMEGA_SHIFT;
      const d2 = ((floorDiv(s2, c) - v[j + 2]) * omega) >> OMEGA_SHIFT, d3 = ((floorDiv(s3, c) - v[j + 3]) * omega) >> OMEGA_SHIFT;
      const n0 = v[j] + d0, n1 = v[j + 1] + d1, n2 = v[j + 2] + d2, n3 = v[j + 3] + d3;
      if (Math.min(n0, n1, n2, n3) < VALUE_MIN || Math.max(n0, n1, n2, n3) > VALUE_MAX) stats.clamped++;
      v[j] = clampInt(n0, VALUE_MIN, VALUE_MAX); v[j + 1] = clampInt(n1, VALUE_MIN, VALUE_MAX);
      v[j + 2] = clampInt(n2, VALUE_MIN, VALUE_MAX); v[j + 3] = clampInt(n3, VALUE_MIN, VALUE_MAX);
      moved = Math.max(moved, Math.abs(d0), Math.abs(d1), Math.abs(d2), Math.abs(d3));
    }
    stats.sweeps++;
    stats.updates += nu;
    if (moved <= STOP_DELTA) break;
  }
}
