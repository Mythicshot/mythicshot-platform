// Small test pictures for the touch-up engine (src/touch/), drawn with integer code only (no
// font, no canvas), so the same bytes come out everywhere. Each erase case is drawn twice, with
// and without the thing to erase, so a fill can be held to the truth; each text case records the
// glyphs' true cap height, stroke, ink box and colours. buildFixtures() turns them into the files
// under test/fixtures/touch/ (written by scripts/touch-fixtures.ts, checked by
// test/node-touch-fixtures.test.ts); the engine's own tests use the same cases in memory.
import { erase, type EraseMode } from "../src/touch/erase.ts";
import { analyseText, type TextAnalysis, type Typeface } from "../src/touch/text.ts";
import {
  BASE_SHARE,
  CAP_RATIO,
  FRAME_FILL_DEN,
  FRAME_FILL_NUM,
  SHAPE_DEN,
  SHAPE_NUM,
  LINE_SHARE_DEN,
  LINE_SHARE_NUM,
  PERP_DEN,
  PERP_NUM,
  RING_NEAR,
  RING_SHARE_DEN,
  RING_SHARE_NUM,
  ROW_EDGE_DEN,
  ROW_EDGE_NUM,
  TOP_SHARE,
  UNDERLINE_THIN,
} from "../src/touch/constants.ts";
import { nextDraw, nextU32 } from "../src/touch/random.ts";

export type RGBA = readonly [number, number, number, number];
export interface Pic {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

// ---------------------------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------------------------

export function blank(width: number, height: number, c: RGBA): Pic {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(c, i * 4);
  return { data, width, height };
}

export function copyPic(p: Pic): Pic {
  return { data: p.data.slice(), width: p.width, height: p.height };
}

/** Sets every pixel from f(x, y). */
export function paint(p: Pic, f: (x: number, y: number) => RGBA): void {
  for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) p.data.set(f(x, y), (y * p.width + x) * 4);
}

/** A hard-edged rectangle, clipped to the picture. */
export function rect(p: Pic, x: number, y: number, w: number, h: number, c: RGBA): void {
  for (let yy = Math.max(0, y); yy < Math.min(p.height, y + h); yy++) for (let xx = Math.max(0, x); xx < Math.min(p.width, x + w); xx++) p.data.set(c, (yy * p.width + xx) * 4);
}

/** A shape on a 4 x 4 sub-pixel grid; painted with coverage (0-16 sub-pixels) blended into the picture. */
export class Mask4 {
  readonly bits: Uint8Array;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.bits = new Uint8Array(width * 4 * height * 4);
  }
  /** A rectangle in quarter pixels. */
  rect(x4: number, y4: number, w4: number, h4: number): this {
    const W4 = this.width * 4, H4 = this.height * 4;
    for (let y = Math.max(0, y4); y < Math.min(H4, y4 + h4); y++) for (let x = Math.max(0, x4); x < Math.min(W4, x4 + w4); x++) this.bits[y * W4 + x] = 1;
    return this;
  }
  /** A disc, centre and radius in quarter pixels, tested at sub-pixel centres. */
  disc(cx4: number, cy4: number, r4: number): this {
    const W4 = this.width * 4, H4 = this.height * 4;
    for (let y = 0; y < H4; y++) for (let x = 0; x < W4; x++) {
      const dx = 2 * x + 1 - 2 * cx4, dy = 2 * y + 1 - 2 * cy4;
      if (dx * dx + dy * dy <= 4 * r4 * r4) this.bits[y * W4 + x] = 1;
    }
    return this;
  }
  /** An elliptical ring: inside the ellipse with radii (rx4, ry4) and outside the one s4 smaller, centre and sizes in quarter pixels. */
  ellipseRing(cx4: number, cy4: number, rx4: number, ry4: number, s4: number): this {
    const W4 = this.width * 4, H4 = this.height * 4;
    const inside = (dx: number, dy: number, rx: number, ry: number) => rx > 0 && ry > 0 && dx * dx * ry * ry + dy * dy * rx * rx <= rx * rx * ry * ry;
    for (let y = 0; y < H4; y++) for (let x = 0; x < W4; x++) {
      // Sub-pixel centres in half quarter-pixels, so the tests stay in integers.
      const dx = 2 * x + 1 - 2 * cx4, dy = 2 * y + 1 - 2 * cy4;
      if (inside(dx, dy, 2 * rx4, 2 * ry4) && !inside(dx, dy, 2 * (rx4 - s4), 2 * (ry4 - s4))) this.bits[y * W4 + x] = 1;
    }
    return this;
  }
  /** A convex polygon, corners in quarter pixels, listed clockwise on screen (y down); tested at sub-pixel centres. */
  polygon(pts: readonly (readonly [number, number])[]): this {
    const W4 = this.width * 4, H4 = this.height * 4;
    for (let y = 0; y < H4; y++) for (let x = 0; x < W4; x++) {
      const px = 2 * x + 1, py = 2 * y + 1;
      let inside = true;
      for (let i = 0; i < pts.length && inside; i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
        if ((2 * bx - 2 * ax) * (py - 2 * ay) - (2 * by - 2 * ay) * (px - 2 * ax) < 0) inside = false;
      }
      if (inside) this.bits[y * W4 + x] = 1;
    }
    return this;
  }
  /** A border t4 thick around a rectangle with corners rounded to radius r4 (all in quarter pixels), tested at sub-pixel centres. */
  roundBorder(x4: number, y4: number, w4: number, h4: number, r4: number, t4: number): this {
    const W4 = this.width * 4, H4 = this.height * 4;
    // Inside a rounded rectangle, in half quarter-pixels (sub-pixel centres are odd).
    const inside = (px: number, py: number, x: number, y: number, w: number, h: number, r: number) => {
      if (px < 2 * x || px >= 2 * (x + w) || py < 2 * y || py >= 2 * (y + h)) return false;
      const cx = Math.min(Math.max(px, 2 * (x + r)), 2 * (x + w - r)), cy = Math.min(Math.max(py, 2 * (y + r)), 2 * (y + h - r));
      return (px - cx) ** 2 + (py - cy) ** 2 <= 4 * r * r;
    };
    for (let y = 0; y < H4; y++) for (let x = 0; x < W4; x++) {
      const px = 2 * x + 1, py = 2 * y + 1;
      if (inside(px, py, x4, y4, w4, h4, r4) && !inside(px, py, x4 + t4, y4 + t4, w4 - 2 * t4, h4 - 2 * t4, Math.max(0, r4 - t4))) this.bits[y * W4 + x] = 1;
    }
    return this;
  }
  /** A straight stroke from (x1, y1) to (x2, y2) (quarter pixels, y1 < y2) of horizontal width hw4. */
  slant(x1: number, y1: number, x2: number, y2: number, hw4: number): this {
    return this.polygon([[x1, y1], [x1 + hw4, y1], [x2 + hw4, y2], [x2, y2]]);
  }
  /** Blends colour c over the picture by each pixel's coverage, rounded half up. */
  paintOn(p: Pic, c: RGBA): void {
    this.paintOnFringe(p, c, 0);
  }
  /**
   * As paintOn, but red, green and blue each take their coverage from the sub-pixel grid shifted
   * by -shift, 0 and +shift quarter pixels (alpha unshifted): a simulation of subpixel (colour
   * fringed) anti-aliasing, where a stroke's left and right edges come out tinted.
   */
  paintOnFringe(p: Pic, c: RGBA, shift: number): void {
    const W4 = this.width * 4;
    const cover = (x: number, y: number, off: number) => {
      let cov = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const X = x * 4 + sx + off;
        if (X >= 0 && X < W4) cov += this.bits[(y * 4 + sy) * W4 + X];
      }
      return cov;
    };
    for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
      const o = (y * p.width + x) * 4;
      const covs = [cover(x, y, -shift), cover(x, y, 0), cover(x, y, shift), cover(x, y, 0)];
      for (let k = 0; k < 4; k++) if (covs[k]) p.data[o + k] = p.data[o + k] + Math.floor(((c[k] - p.data[o + k]) * covs[k] + 8) / 16);
    }
  }
}

/** Noise around a base colour, from the engine's own seeded generator: base + draw x amp / 147, per channel. */
export function noise(p: Pic, seed: number, base: RGBA, amp: number): void {
  const r = { state: seed >>> 0 };
  paint(p, () => [base[0] + Math.trunc((nextDraw(r) * amp) / 147), base[1] + Math.trunc((nextDraw(r) * amp) / 147), base[2] + Math.trunc((nextDraw(r) * amp) / 147), 255]);
}

// ---------------------------------------------------------------------------------------------
// Glyphs: capital letters from strokes, in quarter pixels
// ---------------------------------------------------------------------------------------------

/**
 * Draws `word` into a mask; left, baseline, cap height and stroke in quarter pixels. Answers the
 * right edge. Letters "EHILOT" are made of upright rectangles; "0" is an elliptical ring and "V",
 * "A", "X" are slanted strokes, all of perpendicular thickness `stroke4` (curves and diagonals).
 */
export function glyphs(m: Mask4, word: string, left4: number, base4: number, cap4: number, stroke4: number): number {
  const top = base4 - cap4, gw = Math.round((cap4 * 3) / 5), gap = stroke4 + Math.round(cap4 / 5);
  let x = left4, right = left4;
  for (const ch of word) {
    const s = stroke4, mid = top + ((cap4 - s) >> 1);
    let w = gw;
    // A slanted stroke of perpendicular thickness s over a horizontal run dx and a rise cap4 has horizontal width s x length / cap4.
    const hw = (dx: number) => Math.round((s * Math.sqrt(dx * dx + cap4 * cap4)) / cap4);
    switch (ch) {
      case "0": w = gw + s; m.ellipseRing(x + (w >> 1), top + (cap4 >> 1), w >> 1, cap4 >> 1, s); break;
      case "V": { w = gw + s; const h = hw((w - s) >> 1); m.slant(x, top, x + ((w - h) >> 1), base4, h).slant(x + w - h, top, x + ((w - h) >> 1), base4, h); break; }
      case "A": { w = gw + s; const h = hw((w - s) >> 1); m.slant(x + ((w - h) >> 1), top, x, base4, h).slant(x + ((w - h) >> 1), top, x + w - h, base4, h).rect(x + (w >> 2), top + ((cap4 * 5) >> 3), w >> 1, s); break; }
      case "X": { w = gw + s; const h = hw(w - s); m.slant(x, top, x + w - h, base4, h).slant(x + w - h, top, x, base4, h); break; }
      case "H": m.rect(x, top, s, cap4).rect(x + gw - s, top, s, cap4).rect(x, mid, gw, s); break;
      case "E": m.rect(x, top, s, cap4).rect(x, top, gw, s).rect(x, mid, gw - s, s).rect(x, base4 - s, gw, s); break;
      case "L": m.rect(x, top, s, cap4).rect(x, base4 - s, gw, s); break;
      case "I": w = s; m.rect(x, top, s, cap4); break;
      case "O": m.rect(x, top, gw, s).rect(x, base4 - s, gw, s).rect(x, top, s, cap4).rect(x + gw - s, top, s, cap4); break;
      case "T": m.rect(x, top, gw, s).rect(x + ((gw - s) >> 1), top, s, cap4); break;
      default: throw new Error(`no glyph ${ch}`);
    }
    right = x + w;
    x += w + gap;
  }
  return right;
}

// ---------------------------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------------------------

export interface EraseCase {
  name: string;
  /** What the case shows, one line. */
  what: string;
  picture: Pic;
  /** The same picture without the thing to erase. */
  truth: Pic;
  box: Box;
  modes: EraseMode[];
  /** Set when the picture is generated (no input file; see Generated). */
  generated?: Generated;
}

const WHITE: RGBA = [255, 255, 255, 255];
const PAGE: RGBA = [245, 247, 250, 255];
const INK: RGBA = [26, 32, 44, 255];
const LINE: RGBA = [226, 232, 240, 255];
const RED: RGBA = [229, 72, 77, 255];
const grey = (v: number): RGBA => [v, v, v, 255];

/** A blob to erase: a filled disc with a soft edge plus a dark bar, inside box b (picture coordinates, whole pixels). */
function blob(p: Pic, b: Box, c: RGBA = RED): void {
  const x = Math.floor(Math.min(b.x, b.x + b.w)), y = Math.floor(Math.min(b.y, b.y + b.h)), w = Math.floor(Math.abs(b.w)), h = Math.floor(Math.abs(b.h));
  if (w < 1 || h < 1) return;
  const m = new Mask4(p.width, p.height);
  m.disc(x * 4 + w * 2, y * 4 + h * 2, Math.max(1, Math.min(w, h) * 2 - 2));
  m.paintOn(p, c);
  new Mask4(p.width, p.height).rect(x * 4 + 2, y * 4 + h * 2 - 2, w * 4 - 4, 5).paintOn(p, INK);
}

function withObject(truth: Pic, draw: (p: Pic) => void): Pic {
  const p = copyPic(truth);
  draw(p);
  return p;
}

/** A checkerboard of two colours. */
function checker(width: number, height: number, a: RGBA, b: RGBA): Pic {
  const p = blank(width, height, a);
  paint(p, (x, y) => ((x + y) & 1 ? b : a));
  return p;
}

export function eraseCases(): EraseCase[] {
  const out: EraseCase[] = [];
  const add = (name: string, what: string, truth: Pic, box: Box, modes: EraseMode[], draw: (p: Pic) => void = (p) => blob(p, box)) => out.push({ name, what, truth, picture: withObject(truth, draw), box, modes });
  const nothing = () => {};

  // --- Plain cases -------------------------------------------------------------------------
  add("flat", "a blob on a flat page colour", blank(40, 30, PAGE), { x: 14, y: 10, w: 12, h: 9 }, ["lines", "smooth"]);

  const lin = blank(48, 36, WHITE);
  paint(lin, (x, y) => [40 + 2 * x + 3 * y, 200 - x - y, 90 + y, 255]);
  add("gradient-exact", "a blob on a gradient that is exactly linear in integers", lin, { x: 17, y: 12, w: 14, h: 11 }, ["lines", "smooth"]);

  const diag = blank(64, 40, WHITE);
  paint(diag, (x, y) => [237 + Math.floor((-16 * x) / 63), 234 + Math.floor((6 * x + 13 * y) / 50), 253 - Math.floor((10 * y) / 39), 255]);
  add("gradient-soft", "a large gap on a soft two-way gradient (rounded, so not exactly linear)", diag, { x: 18, y: 8, w: 28, h: 22 }, ["lines", "smooth"]);

  const table = blank(56, 48, WHITE);
  for (const y of [6, 19, 32, 45]) rect(table, 0, y, 56, 1, LINE);
  add("table-rows", "a tall box over three rows of a table; two 1-px row lines cross it", table, { x: 10, y: 9, w: 22, h: 31 }, ["lines", "smooth"], (p) => {
    const m = new Mask4(p.width, p.height);
    for (const base of [16, 29, 42]) glyphs(m, "HELL", 44, base * 4, 24, 5);
    m.paintOn(p, INK);
  });

  const card = blank(56, 40, WHITE);
  paint(card, (x, y) => [237 - (x >> 2), 234 + (y >> 2), 253 - (x >> 3), 255]);
  rect(card, 6, 14, 44, 26, WHITE);
  rect(card, 6, 14, 44, 1, [228, 230, 240, 255]);
  add("card-edge", "a badge on the top edge of a white card over a gradient", card, { x: 22, y: 7, w: 12, h: 12 }, ["lines"]);

  const bh = blank(48, 40, WHITE);
  paint(bh, (_x, y) => (y < 20 ? [31, 36, 51, 255] : [237, 234, 253, 255]));
  add("boundary-h", "a blob across a horizontal two-colour boundary", bh, { x: 16, y: 13, w: 14, h: 13 }, ["lines"]);

  const bv = blank(48, 40, WHITE);
  paint(bv, (x) => (x < 22 ? [31, 36, 51, 255] : [237, 234, 253, 255]));
  add("boundary-v", "a pointer across a vertical two-colour boundary (a sidebar's edge)", bv, { x: 16, y: 12, w: 12, h: 15 }, ["lines"]);

  const cross = blank(48, 40, PAGE);
  rect(cross, 0, 19, 48, 1, [160, 170, 186, 255]);
  rect(cross, 23, 0, 1, 40, [160, 170, 186, 255]);
  add("line-crossing", "a blob over the crossing of a horizontal and a vertical 1-px line", cross, { x: 16, y: 12, w: 14, h: 14 }, ["lines", "smooth"]);

  const corner = blank(48, 40, PAGE);
  {
    const m = new Mask4(48, 40);
    m.rect(10 * 4 + 40, 8 * 4, 30 * 4 - 40, 24 * 4).rect(10 * 4, 8 * 4 + 40, 30 * 4, 24 * 4 - 40).disc(10 * 4 + 40, 8 * 4 + 40, 40);
    m.paintOn(corner, [109, 74, 232, 255]);
  }
  add("rounded-corner", "a blob over the rounded top-left corner of a filled shape", corner, { x: 6, y: 4, w: 14, h: 13 }, ["lines", "smooth"]);

  const busy = blank(48, 40, WHITE);
  noise(busy, 1234, [120, 140, 170, 255], 18);
  add("noise", "a blob on a busy, photo-like noise", busy, { x: 16, y: 12, w: 14, h: 12 }, ["lines", "smooth"]);

  // --- Edges and odd boxes -----------------------------------------------------------------
  const edge = blank(40, 30, WHITE);
  paint(edge, (x, y) => [60 + 3 * x, 80 + 2 * y, 200, 255]);
  add("edge-right", "a box crossing the right and bottom edges", edge, { x: 30, y: 21, w: 14, h: 12 }, ["lines", "smooth"]);
  add("edge-left", "a box with a negative left and top, crossing both edges", edge, { x: -5, y: -4, w: 12, h: 10 }, ["lines", "smooth"]);
  add("clip-left", "a box crossing the left edge only", edge, { x: -3, y: 10, w: 10, h: 8 }, ["lines", "smooth"]);
  add("clip-right", "a box crossing the right edge only", edge, { x: 33, y: 10, w: 10, h: 8 }, ["lines", "smooth"]);
  add("clip-top", "a box crossing the top edge only", edge, { x: 14, y: -3, w: 10, h: 8 }, ["lines", "smooth"]);
  add("clip-bottom", "a box crossing the bottom edge only", edge, { x: 14, y: 25, w: 10, h: 8 }, ["lines", "smooth"]);
  add("fractional-negative", "a box with fractional edges and a negative width and height (dragged up and left)", edge, { x: 24.6, y: 19.3, w: -9.2, h: -7.7 }, ["lines", "smooth"], (p) => blob(p, { x: 16, y: 12, w: 8, h: 7 }));
  add("outside-near", "a box entirely outside the picture but within PAD of its right edge: nothing to fill", blank(40, 30, PAGE), { x: 40, y: 5, w: 1, h: 3 }, ["lines"], nothing);

  const tiny = blank(20, 16, PAGE);
  rect(tiny, 0, 8, 20, 1, LINE);
  add("one-pixel", "a 1-pixel box on a 1-px line", tiny, { x: 9, y: 8, w: 1, h: 1 }, ["lines", "smooth"], (p) => rect(p, 9, 8, 1, 1, RED));

  const row1 = blank(30, 1, WHITE);
  paint(row1, (x) => [10 + 3 * x, 20, 30, 255]);
  add("picture-1px-tall", "a picture one pixel tall", row1, { x: 10, y: 0, w: 5, h: 1 }, ["lines", "smooth"], (p) => rect(p, 10, 0, 5, 1, RED));
  const col1 = blank(1, 30, WHITE);
  paint(col1, (_x, y) => [10, 20 + 2 * y, 30, 255]);
  add("picture-1px-wide", "a picture one pixel wide", col1, { x: 0, y: 10, w: 1, h: 5 }, ["lines", "smooth"], (p) => rect(p, 0, 10, 1, 5, RED));

  add("whole", "a box covering the whole picture: nothing known around it", blank(12, 10, PAGE), { x: -1, y: -1, w: 14, h: 12 }, ["lines", "smooth"]);

  // --- Alpha ---------------------------------------------------------------------------------
  add("transparent", "an opaque blob on a fully transparent picture", blank(32, 24, [0, 0, 0, 0]), { x: 10, y: 7, w: 11, h: 9 }, ["lines", "smooth"]);
  add("half-alpha", "a blob on a flat colour at half opacity", blank(32, 24, [40, 120, 200, 128]), { x: 10, y: 7, w: 11, h: 9 }, ["lines", "smooth"]);
  const ab = blank(40, 24, [0, 0, 0, 0]);
  rect(ab, 0, 0, 20, 24, [40, 120, 200, 255]);
  add("alpha-boundary", "a blob across the edge between opaque colour and transparency", ab, { x: 13, y: 7, w: 13, h: 10 }, ["lines", "smooth"]);
  // Transparent on three sides (outside the noise ring), busy and opaque below: the patch is
  // grained, fades from opaque at the bottom to fully transparent (a = 0) at the top.
  const ga = blank(12, 36, [0, 0, 0, 0]);
  {
    const n = blank(12, 4, WHITE);
    noise(n, 99, [120, 140, 170, 255], 40);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 12; x++) ga.data.set(n.data.subarray((y * 12 + x) * 4, (y * 12 + x) * 4 + 4), ((32 + y) * 12 + x) * 4);
  }
  add("grain-alpha", "grain in a patch whose alpha runs from opaque to fully transparent", ga, { x: 4, y: 4, w: 4, h: 26 }, ["smooth"]);

  // --- Exact thresholds (each pair differs by one level at the threshold) ---------------------
  // Rows only: the box covers the full height, so no column is carried.
  const rowsOnly = (left: (x: number) => RGBA, right: RGBA) => { const p = blank(24, 6, right); paint(p, (x) => (x < 12 ? left(x) : right)); return p; };
  add("match-10", "rows whose sides differ by MATCH_TOLERANCE (10): carried", rowsOnly(() => grey(100), [110, 100, 100, 255]), { x: 8, y: -1, w: 8, h: 8 }, ["lines"]);
  add("match-11", "rows whose sides differ by 11: not carried, blended", rowsOnly(() => grey(100), [111, 100, 100, 255]), { x: 8, y: -1, w: 8, h: 8 }, ["lines"]);
  add("even-12", "a band one pixel of which is exactly EVEN_TOLERANCE (12) from its mean: even, carried", rowsOnly((x) => (x === 2 ? grey(116) : grey(100)), grey(104)), { x: 8, y: -1, w: 8, h: 8 }, ["lines"]);
  add("even-13", "the same pixel one level further: the band is uneven, the rows are blended", rowsOnly((x) => (x === 2 ? grey(117) : grey(100)), grey(104)), { x: 8, y: -1, w: 8, h: 8 }, ["lines"]);
  const winsPic = (v: number) => { const p = blank(24, 24, grey(100)); rect(p, 0, 12, 24, 1, grey(v)); return p; };
  add("wins-16", "a line LINE_WINS_TOLERANCE (16) from the plain columns: row and column are averaged", winsPic(116), { x: 8, y: 8, w: 8, h: 8 }, ["lines"]);
  add("wins-17", "a line 17 from the plain columns: a conflict, the line wins", winsPic(117), { x: 8, y: 8, w: 8, h: 8 }, ["lines"]);
  // Symmetric under swapping x with y and red with green, so the trial fill at the crossing has
  // equal red and green, and the row's and the column's distances from it tie: the row wins.
  const tie = blank(25, 25, grey(100));
  rect(tie, 0, 12, 25, 1, [200, 0, 100, 255]);
  rect(tie, 12, 0, 1, 25, [0, 200, 100, 255]);
  add("tie", "a red line crossing a green line, distances from the trial fill equal (dh = dv): the row wins", tie, { x: 8, y: 8, w: 9, h: 9 }, ["lines"]);
  const k1 = blank(30, 6, WHITE);
  paint(k1, (x) => [100 + x, 120, 140, 255]);
  add("band-k1", "a box one pixel from the right edge: a 1-pixel band counts as outside, the left band is carried flat", k1, { x: 20, y: -1, w: 7, h: 8 }, ["lines"]);
  // Luma checkerboards: every ring sample's |4 x luma - neighbours| is exactly 1536 (the first
  // value of bin 2: busy) or 1520 (bin 1: calm).
  add("noise-bin2", "a checkerboard whose noise lands exactly on the first value of bin 2: busy", checker(32, 28, grey(128), [125, 133, 123, 255]), { x: 10, y: 9, w: 12, h: 10 }, ["lines"]);
  add("noise-bin1", "a checkerboard just below it (bin 1): calm, lines carried", checker(32, 28, grey(128), [124, 132, 131, 255]), { x: 10, y: 9, w: 12, h: 10 }, ["lines"]);
  add("samples-15", "a strong checkerboard with only 15 ring samples: too few, counted as calm", checker(8, 8, grey(40), grey(220)), { x: 5, y: 7, w: 3, h: 2 }, ["lines"]);
  add("samples-16", "the same with 16 ring samples: measured, busy", checker(8, 8, grey(40), grey(220)), { x: 5, y: 0, w: 3, h: 2 }, ["lines"]);

  // --- The pyramid (work areas over COARSE_MAX_PIXELS) ----------------------------------------
  const steep = (w: number, h: number) => { const p = blank(w, h, WHITE); paint(p, (x, y) => [20 + ((x * 200) / w | 0), 40 + ((y * 180) / h | 0), 200 - ((x * 60) / w | 0) - ((y * 60) / h | 0), 255]); return p; };
  add("pyramid-70", "a 70 x 70 box on a steep gradient: one coarser level", steep(82, 82), { x: 6, y: 6, w: 70, h: 70 }, ["lines", "smooth"]);
  add("pyramid-150", "a 150 x 100 box: three levels", steep(162, 112), { x: 6, y: 6, w: 150, h: 100 }, ["smooth"]);
  add("pyramid-odd", "a work area of 129 x 65, odd at every level (65 x 33 next)", steep(129, 65), { x: 6, y: 6, w: 117, h: 53 }, ["lines"]);
  const stripX = blank(2000, 12, WHITE);
  paint(stripX, (x, y) => [100 + (x % 50), 150 + y, 200, 255]);
  add("strip-x", "a 1990 x 3 box in a 2000 x 12 picture: after the first level only x is halved", stripX, { x: 5, y: 4, w: 1990, h: 3 }, ["smooth"]);
  const white = blank(2336, 13, WHITE);
  paint(white, (x, y) => [250 + ((x + y) % 6), 251 + (x % 5), 252 + (y % 4), 255]);
  add("strip-white", "a near-white strip whose coarsest level has over 2056 known cells: the mean's sum passes 2^31", white, { x: 6, y: 6, w: 2324, h: 1 }, ["smooth"]);

  // --- Refusals ------------------------------------------------------------------------------------
  const gen = (name: string, what: string, g: Generated, width: number, height: number, box: Box) => {
    const p = generatedPicture(g, width, height);
    out.push({ name, what, truth: p, picture: copyPic(p), box, modes: ["lines"], generated: g });
  };
  gen("large", "a work area of 1001 x 1000, one column over ERASE_MAX_WORK_PIXELS: refused, large (generated flat picture)", { rgba: PAGE }, 1001, 1000, { x: 6, y: 6, w: 989, h: 988 });
  gen("invalid-short-data", "picture data one byte shorter than width x height x 4: invalid (generated)", { rgba: PAGE, bytes: 40 * 30 * 4 - 1 }, 40, 30, { x: 14, y: 10, w: 12, h: 9 });
  add("invalid-zero-width", "a box of width 0: invalid", blank(40, 30, PAGE), { x: 14, y: 10, w: 0, h: 9 }, ["lines"], nothing);
  add("invalid-absorbed-width", "a width so small that x + w == x in doubles (1e-320): invalid, not a box 0 wide grown to 4", blank(40, 30, PAGE), { x: 14, y: 10, w: 1e-320, h: 9 }, ["lines"], nothing);

  return out;
}

export interface TextTruth {
  /** True cap height in pixels (may be fractional: quarter pixels). */
  capHeight: number;
  /** cap height / the typeface's ratio. */
  size: number;
  /** Drawn as bold (true) or regular (false). */
  bold: boolean;
  stroke: number;
  left: number;
  right: number;
  top: number;
  baseline: number;
  background: [number, number, number];
  textColour: [number, number, number];
}

/** A picture the manifest describes instead of storing: `bytes` bytes (width x height x 4 when absent) repeating the four bytes `rgba`. */
export interface Generated {
  rgba: RGBA;
  bytes?: number;
}

/** The picture a Generated description stands for. */
export function generatedPicture(g: Generated, width: number, height: number): Pic {
  const n = g.bytes ?? width * height * 4, data = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) data[i] = g.rgba[i & 3];
  return { data, width, height };
}

export interface TextCase {
  name: string;
  what: string;
  picture: Pic;
  box: Box;
  typeface: Typeface;
  /** What was drawn, for cases that are one line of text with a known truth; null otherwise. */
  truth: TextTruth | null;
  /** Set when the picture is generated (no input file; see Generated). */
  generated?: Generated;
  /** Exact answers the case is there to pin (dotted paths into the analysis, e.g. "ink.top"). */
  expect?: Record<string, unknown>;
}

/** Crisp letters "E" (no anti-aliasing) for the threshold cases: 12 px tall, stem 2 px, bars 8 x 2 px at rows 0, 5 and 10, 3 px apart. Answers the right edge (exclusive). */
export function crispE(p: Pic, x: number, y: number, n: number, c: RGBA): number {
  for (let i = 0; i < n; i++) {
    const lx = x + i * 11;
    rect(p, lx, y, 2, 12, c);
    for (const by of [0, 5, 10]) rect(p, lx, y + by, 8, 2, c);
  }
  return x + n * 11 - 3;
}

/** Crisp upright bars ("I"), 2 x 12 px, 9 px apart. */
export function crispBars(p: Pic, x: number, y: number, n: number, c: RGBA): void {
  for (let i = 0; i < n; i++) rect(p, x + i * 9, y, 2, 12, c);
}

export function textCases(): TextCase[] {
  const out: TextCase[] = [];
  const word = (name: string, what: string, typeface: Typeface, bg: RGBA, fg: RGBA, text: string, cap4: number, stroke4: number, bold: boolean, minW = 0, pad = 4, extra?: (m: Mask4, left4: number, right4: number, base4: number) => void, fringe = 0) => {
    // The picture fits the word: 12 px left of it, 10 right, 8 above and 10 below (at least minW wide).
    const left4 = 12 * 4 + 1, h = Math.ceil(cap4 / 4) + 18, base4 = (h - 10) * 4;
    const w = Math.max(minW, Math.ceil(glyphs(new Mask4(1, 1), text, left4, base4, cap4, stroke4) / 4) + 10);
    const p = blank(w, h, bg), m = new Mask4(w, h);
    const right4 = glyphs(m, text, left4, base4, cap4, stroke4);
    extra?.(m, left4, right4, base4);
    m.paintOnFringe(p, fg, fringe);
    const truth: TextTruth = {
      capHeight: cap4 / 4, size: cap4 / 4 / (CAP_RATIO[typeface] / 1000), stroke: stroke4 / 4, bold,
      left: left4 / 4, right: right4 / 4, top: (base4 - cap4) / 4, baseline: base4 / 4,
      background: [bg[0], bg[1], bg[2]], textColour: [fg[0], fg[1], fg[2]],
    };
    const x = 12 - pad, y = Math.floor(truth.top) - pad;
    out.push({ name, what, picture: p, box: { x, y, w: Math.ceil(truth.right) + pad - x, h: Math.ceil(truth.baseline) + pad - y }, typeface, truth });
  };
  const W: RGBA = [255, 255, 255, 255], D: RGBA = [26, 32, 44, 255], DB: RGBA = [31, 36, 51, 255], L: RGBA = [245, 239, 224, 255];
  word("dark-regular", "dark regular text on white, 16 px interface", "interface", W, D, "HELLO", 48, 5, false);
  word("dark-bold", "dark bold text on white, 16 px interface", "interface", W, D, "HELLO", 48, 10, true);
  word("light-regular", "light regular text on a dark bar, 18 px interface", "interface", DB, L, "TOILE", 54, 6, false);
  word("light-bold", "light bold text on a dark bar, 18 px interface", "interface", DB, L, "TOILE", 54, 11, true);
  word("button-bold", "white bold label on a purple button, 17 px interface", "interface", [109, 74, 232, 255], W, "HOTEL", 51, 10, true);
  word("small", "small grey text, 12 px interface", "interface", W, [138, 148, 166, 255], "TITLE", 36, 4, false);
  word("serif-heading", "a dark serif heading on cream, 30 px", "serif", [251, 250, 247, 255], [27, 31, 42, 255], "HOLE", 88, 8, false);
  word("mono-regular", "monospace regular on pale grey, 20 px", "mono", [243, 244, 247, 255], [45, 55, 72, 255], "TILE", 56, 6, false);
  // Curves and diagonals, regular and bold (stroke 0.07 and 0.14 of the size).
  word("curves-regular", "elliptical rings, regular, 20 px interface", "interface", W, D, "000", 60, 6, false);
  word("curves-bold", "elliptical rings, bold, 20 px interface", "interface", W, D, "000", 60, 11, true);
  word("diagonals-regular", "diagonal strokes (V, A, X), regular, 20 px interface", "interface", W, D, "VAX", 60, 6, false);
  word("diagonals-bold", "diagonal strokes (V, A, X), bold, 20 px interface", "interface", W, D, "VAX", 60, 11, true);
  word("diagonals-bold-light", "diagonal strokes, bold, light on dark, 20 px interface", "interface", DB, L, "VAX0", 60, 11, true);
  word("serif-diagonals-bold", "diagonal strokes, bold, 24 px serif", "serif", W, D, "VAX0", 74, 14, true);
  word("mono-curves-regular", "rings and diagonals, regular, 20 px mono", "mono", W, D, "0V0", 57, 6, false);
  // Near the bold line (at 20 px interface: 0.087 x 20 + 0.59 = 2.33 px): 2.0 px regular, 2.75 px bold.
  word("near-regular", "strokes 2.0 px at 20 px interface, 14 % under the bold line: regular", "interface", W, D, "HELLO", 60, 8, false);
  word("near-bold", "strokes 2.75 px at 20 px interface, 18 % over the bold line: bold", "interface", W, D, "HELLO", 60, 11, true);
  // Sparse ink in a loose box: one solid 9 px V in a 110 x 17 box.
  word("sparse-loose", "a single solid 9 px V in a 110 x 17 box: sparse, still found", "interface", W, D, "V", 36, 8, true, 130, 0);
  {
    const c = out[out.length - 1];
    c.box = { x: 8, y: Math.floor(c.truth!.top) - 4, w: 110, h: 17 };
  }
  // An underline (1 px, 2 px under the baseline, the word's width) is left out of the measures.
  word("underline-regular", "underlined dark regular text on white, 16 px interface: the underline is not counted", "interface", W, D, "HELLO", 48, 5, false, 0, 4, (m, l4, r4, b4) => { m.rect(l4, b4 + 8, r4 - l4, 4); });
  // Subpixel (colour-fringed) anti-aliasing, simulated: each colour channel's coverage shifted half a pixel.
  word("fringe-dark", "dark regular text on white with colour-fringed edges, 16 px interface: the colour reads neutral", "interface", W, D, "HELLO", 48, 5, false, 0, 4, undefined, 2);
  word("fringe-light", "light regular text on a dark bar with colour-fringed edges, 18 px interface", "interface", DB, L, "TOILE", 54, 6, false, 0, 4, undefined, 2);
  word("fringe-bold", "dark bold text on white with colour-fringed edges, 20 px interface", "interface", W, D, "VAX0", 60, 11, true, 0, 4, undefined, 2);

  // Text inside a border (a button, an input) in the box: the border is not text.
  const LIGHT_BORDER: RGBA = [203, 213, 225, 255];
  const framed = (name: string, what: string, bold: boolean, draw: (m: Mask4, fx0: number, fy0: number, fx1: number, fy1: number) => void, border: RGBA = D, extra?: (m: Mask4, right4: number) => void) => {
    const left4 = 20 * 4 + 1, base4 = 26 * 4, cap4 = 48, s4 = bold ? 10 : 5;
    const right4 = glyphs(new Mask4(1, 1), "HELLO", left4, base4, cap4, s4);
    const fx0 = 15, fy0 = 9, fx1 = Math.ceil(right4 / 4) + 5, fy1 = 30;
    const width = fx1 + 12, p = blank(width, 40, W), text = new Mask4(width, 40), frame = new Mask4(width, 40);
    glyphs(text, "HELLO", left4, base4, cap4, s4);
    extra?.(text, right4);
    draw(frame, fx0, fy0, fx1, fy1);
    frame.paintOn(p, border);
    text.paintOn(p, D);
    const truth: TextTruth = {
      capHeight: cap4 / 4, size: cap4 / 4 / (CAP_RATIO.interface / 1000), stroke: s4 / 4, bold, left: left4 / 4, right: right4 / 4, top: (base4 - cap4) / 4, baseline: base4 / 4,
      background: [255, 255, 255], textColour: [D[0], D[1], D[2]],
    };
    out.push({ name, what, picture: p, box: { x: 11, y: 5, w: fx1 + 4 - 11, h: 30 }, typeface: "interface", truth });
  };
  const sides = (top: boolean, bottom: boolean, left: boolean, right: boolean) => (m: Mask4, x0: number, y0: number, x1: number, y1: number) => {
    if (top) m.rect(x0 * 4, y0 * 4, (x1 - x0 + 1) * 4, 4);
    if (bottom) m.rect(x0 * 4, y1 * 4, (x1 - x0 + 1) * 4, 4);
    if (left) m.rect(x0 * 4, y0 * 4, 4, (y1 - y0 + 1) * 4);
    if (right) m.rect(x1 * 4, y0 * 4, 4, (y1 - y0 + 1) * 4);
  };
  const rounded = (m: Mask4, x0: number, y0: number, x1: number, y1: number) => m.roundBorder(x0 * 4, y0 * 4, (x1 - x0 + 1) * 4, (y1 - y0 + 1) * 4, 16, 4);
  for (const bold of [false, true]) {
    const wt = bold ? "bold" : "regular";
    framed(`frame-dark-${wt}`, `${wt} 16 px text in a button with a dark 1 px border inside the box`, bold, sides(true, true, true, true));
    framed(`frame-light-${wt}`, `${wt} 16 px text in an input with a light grey 1 px border`, bold, sides(true, true, true, true), LIGHT_BORDER);
    framed(`frame-left-${wt}`, `${wt} 16 px text with a dark border on its left side only`, bold, sides(false, false, true, false));
    framed(`frame-top-bottom-${wt}`, `${wt} 16 px text between dark top and bottom borders`, bold, sides(true, true, false, false));
    framed(`frame-rounded-${wt}`, `${wt} 16 px text in a button with a rounded dark border (corners inside the box)`, bold, rounded);
  }
  // A text caret after the word, and a dark vertical rule near the box's left edge.
  framed("caret-after", "a text caret (1 px, from above the letters to below the baseline) after the word", false, () => {}, D, (m, r4) => { m.rect(Math.ceil(r4 / 4) * 4 + 8, 12 * 4, 4, 17 * 4); });
  framed("rule-left", "a dark vertical rule one pixel inside the box's left edge, the box's full height (a table column's side)", false, (m) => { m.rect(12 * 4, 5 * 4, 4, 30 * 4); });
  // A strikethrough across the middle of the word.
  framed("strike-regular", "regular 16 px text with a 1 px strikethrough", false, () => {}, D, (m, r4) => { m.rect(20 * 4 + 1, 20 * 4, r4 - (20 * 4 + 1), 4); });
  framed("strike-bold", "bold 16 px text with a 2 px strikethrough", true, () => {}, D, (m, r4) => { m.rect(20 * 4 + 1, 19 * 4, r4 - (20 * 4 + 1), 8); });

  const flat = blank(60, 30, [245, 247, 250, 255]);
  out.push({ name: "none-flat", what: "a flat area: no text", picture: flat, box: { x: 10, y: 8, w: 30, h: 14 }, typeface: "interface", truth: null });
  const faint = blank(80, 34, [200, 200, 200, 255]), fm = new Mask4(80, 34);
  glyphs(fm, "HELLO", 49, 96, 48, 6);
  fm.paintOn(faint, [210, 210, 210, 255]);
  out.push({ name: "none-faint", what: "text 10 levels from its background: contrast too low", picture: faint, box: { x: 8, y: 8, w: 60, h: 20 }, typeface: "interface", truth: null });
  out.push({ name: "none-tiny", what: "a 3 x 3 box", picture: copyPic(out[0].picture), box: { x: 20, y: 20, w: 3, h: 3 }, typeface: "interface", truth: null });
  out.push({ name: "none-whole", what: "a box covering the whole picture: no ring around it", picture: copyPic(out[0].picture), box: { x: 0, y: 0, w: out[0].picture.width, h: out[0].picture.height }, typeface: "interface", truth: null });
  const refuse = (name: string, what: string, picture: Pic, box: Box, reason: string) => out.push({ name, what, picture, box, typeface: "interface", truth: null, expect: { reason } });

  // --- Things that are not one line of text on a plain background ------------------------------
  const hg = blank(100, 36, WHITE);
  paint(hg, (x) => grey(Math.floor((x * 255) / 99)));
  refuse("none-gradient-h", "a plain horizontal gradient, no text: the ring is not plain", hg, { x: 20, y: 10, w: 60, h: 16 }, "busy");
  const vg = blank(100, 36, WHITE);
  paint(vg, (_x, y) => [Math.floor((y * 255) / 35), Math.floor((y * 255) / 35), 200, 255]);
  refuse("none-gradient-v", "a plain vertical gradient, no text", vg, { x: 20, y: 10, w: 60, h: 16 }, "busy");
  const nz = blank(80, 36, WHITE);
  noise(nz, 77, [120, 140, 170, 255], 40);
  refuse("none-noise", "photo-like noise, no text", nz, { x: 10, y: 8, w: 60, h: 20 }, "busy");
  const tg = blank(110, 40, WHITE);
  paint(tg, (x) => [40 + x, 60 + x, 160, 255]);
  { const m = new Mask4(110, 40); glyphs(m, "HELLO", 49, 24 * 4, 48, 5); m.paintOn(tg, WHITE); }
  refuse("none-text-on-gradient", "white regular 16 px text on a gradient: refused, not guessed", tg, { x: 8, y: 8, w: 70, h: 20 }, "busy");
  const sq = blank(40, 40, WHITE);
  rect(sq, 12, 12, 16, 16, INK);
  refuse("none-square-tight", "a solid 16 px square icon in a tight box: mostly ink, not text", sq, { x: 11, y: 11, w: 18, h: 18 }, "not-text");
  refuse("none-square-loose", "the same square in a loose box: its stroke is too thick for its height, a shape", copyPic(sq), { x: 6, y: 6, w: 28, h: 28 }, "shape");
  const two = blank(110, 60, WHITE);
  { const m = new Mask4(110, 60); glyphs(m, "HELLO", 49, 24 * 4, 48, 5); glyphs(m, "TOILE", 49, 44 * 4, 48, 5); m.paintOn(two, INK); }
  refuse("none-two-lines", "two lines of 16 px text", two, { x: 8, y: 8, w: 70, h: 40 }, "lines");
  {
    // A border the letters touch: it cannot be told apart from them.
    const p = blank(92, 40, WHITE), m = new Mask4(92, 40), f = new Mask4(92, 40);
    const r4 = glyphs(m, "HELLO", 20 * 4 + 1, 26 * 4, 48, 5);
    f.rect(15 * 4, 14 * 4, (Math.ceil(r4 / 4) + 6 - 15) * 4, 4).rect(15 * 4, 14 * 4, 4, 17 * 4).rect(15 * 4, 30 * 4, (Math.ceil(r4 / 4) + 6 - 15) * 4, 4).rect((Math.ceil(r4 / 4) + 5) * 4, 14 * 4, 4, 17 * 4);
    f.paintOn(p, INK);
    m.paintOn(p, INK);
    refuse("none-frame-touching", "a dark border whose top side touches the letters' tops: refused, frame", p, { x: 11, y: 10, w: Math.ceil(r4 / 4) + 10 - 11, h: 25 }, "frame");
  }

  // --- Box reading: rounding half up as floor(edge + 0.5) in doubles, clipping ---------------------
  const dr = out[0];
  const boxCase = (name: string, what: string, picture: Pic, box: Box, expect: Record<string, unknown>) => out.push({ name, what, picture: copyPic(picture), box, typeface: "interface", truth: null, expect });
  // The word's first stem covers column 12 three quarters: x0 = 13 (half up) cuts it, 12 (half to even) would not.
  boxCase("box-half-up", "a box edge at 12.5 rounds up to 13 (not to even, 12): the ink starts at 13", dr.picture, { x: 12.5, y: 2.5, w: 51, h: 22 }, { "ink.left": 13 });
  boxCase("box-negative-size", "a box dragged up and left (negative width and height) with fractional edges", dr.picture, { x: 60.5, y: 25.5, w: -52.5, h: -21.5 }, { found: true });
  boxCase("box-clipped-left", "a box from x = -2.5: clipped to the picture's left edge", dr.picture, { x: -2.5, y: 4, w: 50, h: 20 }, { found: true });
  boxCase("box-clipped-right-bottom", "a box running past the right and bottom edges: clipped, the ring is read on the left and top only", dr.picture, { x: 8, y: 4, w: 1000, h: 1000 }, { found: true });
  boxCase("box-outside", "a box entirely outside the picture", dr.picture, { x: 500, y: 4, w: 30, h: 20 }, { reason: "small" });
  boxCase("box-absorbed-size", "a width so small that x + w == x in doubles: unusable", dr.picture, { x: 8, y: 4, w: 1e-320, h: 20 }, { reason: "invalid" });
  boxCase("box-zero-size", "a width of 0: unusable", dr.picture, { x: 8, y: 4, w: 0, h: 20 }, { reason: "invalid" });
  {
    // Ink from column 0. 0.49999999999999994 + 0.5 is 1 in doubles, so x0 = 1 (a correctly rounded
    // round() would give 0): the rule is the double addition as written.
    const p = blank(96, 30, WHITE);
    crispE(p, 0, 9, 5, INK);
    boxCase("box-edge-addition", "a left edge of 0.49999999999999994: floor(x + 0.5) in doubles is 1, so the ink starts at 1", p, { x: 0.49999999999999994, y: 5, w: 60, h: 20 }, { "ink.left": 1 });
  }
  // Blocks of rows that are not a second line.
  {
    // "ii": a dot over each stem, a blank row between: the dots are a short block, one line, the dots' top is the top.
    const p = blank(40, 30, WHITE);
    for (const x of [12, 17]) { rect(p, x, 8, 2, 2, INK); rect(p, x, 11, 2, 9, INK); }
    boxCase("dots-above", "two dotted stems (like \"ii\"): the dots are a short block above a blank row, still one line", p, { x: 8, y: 4, w: 16, h: 20 }, { reason: "ok", "ink.top": 8, "ink.baseline": 20 });
    // The top rows of a second line cut by the box: a thin last block, left out like an underline.
    const q = blank(96, 40, WHITE);
    crispE(q, 12, 10, 7, INK);
    crispE(q, 12, 26, 7, INK);
    boxCase("cut-line-below", "a line of letters and the top 3 rows of the next line, cut by the box: the cut rows are left out", q, { x: 8, y: 6, w: 82, h: 23 }, { reason: "ok", "ink.baseline": 22, capHeight: 12 });
    // Above the line: the previous line's descenders cut by the box (3 rows, 9 rows above), a rule
    // (a table cell's top border, 5 rows above), and an accent 1 px above its letter (kept).
    const above = (draw: (p: Pic) => void) => { const p = blank(96, 40, WHITE); crispE(p, 12, 16, 7, INK); draw(p); return p; };
    const BOX_LOW: Box = { x: 8, y: 4, w: 82, h: 28 };
    boxCase("cut-line-above", "the bottom 3 rows of the previous line's descenders above the letters, cut by the box: left out", above((p) => { for (const x of [14, 36, 58]) rect(p, x, 4, 2, 3, INK); }), BOX_LOW, { reason: "ok", "ink.top": 16, capHeight: 12 });
    boxCase("rule-above", "a dark 1 px rule across the box 5 rows above the letters (a table cell's border): left out", above((p) => rect(p, 8, 10, 82, 1, INK)), BOX_LOW, { reason: "ok", "ink.top": 16, capHeight: 12, "ink.left": 12 });
    boxCase("accent-above", "an accent 2 x 2 px one blank row above the first letter: kept, it is the top", above((p) => rect(p, 14, 13, 2, 2, INK)), BOX_LOW, { reason: "ok", "ink.top": 13 });
    // A status dot beside grey text: the colour is the text's, not channels mixed from both.
    for (const [nm, dot] of [["red", [239, 68, 68, 255]], ["green", [34, 197, 94, 255]]] as const) {
      const p = blank(96, 40, WHITE);
      crispE(p, 12, 10, 6, grey(100));
      rect(p, 78, 14, 4, 4, dot);
      boxCase(`dot-${nm}`, `grey text with a ${nm} 4 x 4 px status dot beside it: the text colour is the grey`, p, { x: 8, y: 6, w: 82, h: 24 }, { reason: "ok", textColour: [100, 100, 100] });
    }
  }
  // Refused or altered by design (SPEC section 9), crisp marks at 16 px.
  {
    const mark = (name: string, what: string, draw: (p: Pic) => void, expect: Record<string, unknown>) => { const p = blank(60, 40, WHITE); draw(p); boxCase(name, what, p, { x: 6, y: 6, w: 48, h: 28 }, expect); };
    mark("design-colon", "a lone colon: its lower dot is a thin last block under a gap, left out; the upper dot alone is a shape", (p) => { rect(p, 20, 14, 2, 2, INK); rect(p, 20, 22, 2, 2, INK); }, { reason: "shape" });
    mark("design-semicolon", "a lone semicolon: two blocks of like height, two lines", (p) => { rect(p, 20, 14, 2, 2, INK); rect(p, 20, 22, 2, 4, INK); }, { reason: "lines" });
    mark("design-equals", "a lone equals sign: two bars, two lines", (p) => { rect(p, 16, 16, 10, 2, INK); rect(p, 16, 21, 10, 2, INK); }, { reason: "lines" });
    mark("design-dash", "a lone dash: a shape", (p) => rect(p, 16, 20, 8, 2, INK), { reason: "shape" });
    mark("design-blank", "a lone fill-in line (\"___\"): a shape", (p) => rect(p, 12, 26, 30, 1, INK), { reason: "shape" });
    mark("design-label-blank", "a label and a fill-in line on its baseline: the line is a wide row, read as part of the text", (p) => { crispE(p, 10, 14, 2, INK); rect(p, 33, 25, 16, 1, INK); }, { reason: "ok", "ink.baseline": 26 });
    mark("design-ring", "an outline ring icon: found, as if it were a letter O", (p) => { const m = new Mask4(60, 40); m.ellipseRing(26 * 4, 20 * 4, 7 * 4, 7 * 4, 6); m.paintOn(p, INK); }, { reason: "ok" });
    mark("design-square-outline", "a square outline icon (a checkbox): a hollow frame with nothing inside, refused as a frame", (p) => { rect(p, 20, 13, 14, 1, INK); rect(p, 20, 26, 14, 1, INK); rect(p, 20, 13, 1, 14, INK); rect(p, 33, 13, 1, 14, INK); }, { reason: "frame" });
  }
  // The size cap, generated pictures (no input file).
  const flatBig: Generated = { rgba: [240, 240, 240, 255] };
  out.push({ name: "large-at-cap", what: "a box of exactly TEXT_MAX_BOX_PIXELS (500 x 500) on a flat picture: read (flat)", picture: generatedPicture(flatBig, 520, 520), generated: flatBig, box: { x: 10, y: 10, w: 500, h: 500 }, typeface: "interface", truth: null, expect: { reason: "flat" } });
  out.push({ name: "large-over-cap", what: "a box of one row more (500 x 501): refused, large", picture: generatedPicture(flatBig, 520, 520), generated: flatBig, box: { x: 10, y: 10, w: 500, h: 501 }, typeface: "interface", truth: null, expect: { reason: "large" } });

  out.push(...textEdgeCases());
  return out;
}

/**
 * Pairs of cases on both sides of each threshold of the text reading: "-in" exactly at (or just
 * inside) the threshold, "-out" one step beyond, each pinning the answer that changes. Crisp
 * letters (crispE) on white unless said otherwise, so every count is exact: 7 letters "E" at
 * (12, 10), ink columns 12-85, rows 10-21, the fullest row 56 pixels, in an 82 x 24 box at (8, 6).
 */
export function textEdgeCases(): TextCase[] {
  const out: TextCase[] = [];
  const BOX: Box = { x: 8, y: 6, w: 82, h: 24 };
  const n = BOX.w * BOX.h, maxRow = 56, inkWidth = 74;
  const word = (c: RGBA = INK) => { const p = blank(96, 40, WHITE); crispE(p, 12, 10, 7, c); return p; };
  const pair = (name: string, what: string, make: (inside: boolean) => Pic, expIn: Record<string, unknown>, expOut: Record<string, unknown>, box: Box = BOX) => {
    out.push({ name: `${name}-in`, what: `${what} (at the threshold)`, picture: make(true), box, typeface: "interface", truth: null, expect: expIn });
    out.push({ name: `${name}-out`, what: `${what} (one step beyond)`, picture: make(false), box, typeface: "interface", truth: null, expect: expOut });
  };
  /** The ring's pixels (3 wide around BOX) in raster order. */
  const ringPixels = (): [number, number][] => {
    const r: [number, number][] = [];
    for (let y = BOX.y - 3; y < BOX.y + BOX.h + 3; y++) for (let x = BOX.x - 3; x < BOX.x + BOX.w + 3; x++) if (!(x >= BOX.x && x < BOX.x + BOX.w && y >= BOX.y && y < BOX.y + BOX.h)) r.push([x, y]);
    return r;
  };
  const rn = ringPixels().length;
  const setPx = (p: Pic, x: number, y: number, c: RGBA) => p.data.set(c, (y * p.width + x) * 4);

  // RING_NEAR: 300 ring pixels (under half, so the median stays white) 16 levels off are near; 17 are not.
  pair("ring-near", "300 of the ring's pixels RING_NEAR (16) levels from the background", (inside) => {
    const p = word();
    for (const [x, y] of ringPixels().slice(0, 300)) setPx(p, x, y, grey(255 - RING_NEAR - (inside ? 0 : 1)));
    return p;
  }, { reason: "ok" }, { reason: "busy" });
  // RING_SHARE: the most far pixels the ring can hold and still be plain, then one more.
  const farMax = Math.floor((rn * (RING_SHARE_DEN - RING_SHARE_NUM)) / RING_SHARE_DEN);
  pair("ring-share", `${farMax} of the ${rn} ring pixels far from the background (RING_SHARE 3/5 near)`, (inside) => {
    const p = word();
    for (const [x, y] of ringPixels().slice(0, farMax + (inside ? 0 : 1))) setPx(p, x, y, grey(100));
    return p;
  }, { reason: "ok" }, { reason: "busy" });
  // BG_SHARE: a 12 x 10 block in a 20 x 10 box leaves exactly 2/5 of the box background; one pixel more leaves less.
  pair("bg-share", "a block leaving exactly 2/5 of the box background (BG_SHARE 2/5)", (inside) => {
    const p = blank(30, 20, WHITE);
    rect(p, 5, 5, 12, 10, INK);
    if (!inside) setPx(p, 17, 5, INK);
    return p;
  }, { reason: "shape" }, { reason: "not-text" }, { x: 5, y: 5, w: 20, h: 10 });
  // SHAPE: a black bar with a grey column beside it whose stroke is exactly 11/20 of its height (found), then one grey level darker (a shape).
  const sh = shapeEdge();
  pair("shape", `a black bar ${sh.s} px wide and ${sh.h} px tall between columns of grey ${sh.a} and ${sh.b}: stroke exactly SHAPE 11/20 of the height; then grey ${sh.b - 1} on the right`, (inside) => {
    const p = blank(40, sh.h + 16, WHITE);
    rect(p, 12, 8, sh.s, sh.h, grey(0));
    rect(p, 11, 8, 1, sh.h, grey(sh.a));
    rect(p, 12 + sh.s, 8, 1, sh.h, grey(inside ? sh.b : sh.b - 1));
    return p;
  }, { reason: "ok", capHeight: sh.h }, { reason: "shape" }, { x: 2, y: 4, w: 34, h: sh.h + 8 });
  // CONTRAST_SHARE: 3 dark pixels spanning a 10 x 15 bounding box (3 x 50 = 150) count; spanning 11 x 15 they do not.
  pair("contrast-share", "three dark pixels whose bounding box is 150 pixels (CONTRAST_SHARE 50), then 165", (inside) => {
    const p = blank(20, 24, WHITE);
    setPx(p, 4, 4, INK);
    setPx(p, 5, 4, INK);
    setPx(p, inside ? 13 : 14, 18, INK);
    return p;
  }, { reason: "shape" }, { reason: "low-contrast" }, { x: 4, y: 4, w: 12, h: 16 });
  // TOP_SHARE: black pixels in grey letters set the top distance once they are 1/500 of the box.
  const topIn = Math.ceil(n / TOP_SHARE);
  pair("top-share", `${topIn} black pixels in grey 100 letters (box of ${n}: TOP_SHARE 500), then ${topIn - 1}`, (inside) => {
    const p = word(grey(100));
    for (let j = 0; j < topIn - (inside ? 0 : 1); j++) setPx(p, 12 + 11 * j, 13, grey(0));
    return p;
  }, { textColour: [0, 0, 0] }, { textColour: [100, 100, 100] });
  // SOLID: with the top distance at 250 (six pixels of grey 5), letters 230 away (grey 25) are solid (23/25); 229 away are not.
  pair("solid", "letters exactly SOLID 23/25 of the top distance from the background (grey 25 against grey 5), then one level less", (inside) => {
    const p = word(grey(inside ? 25 : 26));
    for (let j = 0; j < 6; j++) setPx(p, 12 + 11 * j, 13, grey(5));
    return p;
  }, { textColour: [25, 25, 25] }, { textColour: [5, 5, 5] });
  // PERP: a pixel beside the word just inside the off-line limit (49/400 of the line's length squared) is ink; one level further it is not.
  const [perpIn, perpOut] = perpPair();
  pair("perp", `a pixel right of the word, ${perpIn.join(",")} (on the background-to-text line within PERP 49/400), then ${perpOut.join(",")}`, (inside) => {
    const p = word();
    setPx(p, 88, 15, inside ? perpIn : perpOut);
    return p;
  }, { "ink.right": 89 }, { "ink.right": 86 });
  // AREA: a column of grey 235 beside each of 7 black bars is inked (coverage 15.1 %) and thickens every bar; grey 236 (14.3 %) is not.
  pair("area", "a column of grey 235 beside each of seven black bars (AREA 3/20 coverage), then grey 236", (inside) => {
    const p = blank(96, 40, WHITE);
    crispBars(p, 12, 10, 7, grey(0));
    for (let j = 0; j < 7; j++) rect(p, 11 + 9 * j, 10, 1, 12, grey(inside ? 235 : 236));
    return p;
  }, {}, {});
  // ROW_EDGE: the fullest row has 56 pixels, so a row needs round(3 % of 56) = 2 to start the ink.
  const thr = Math.max(1, Math.floor((maxRow * ROW_EDGE_NUM * 2 + ROW_EDGE_DEN) / (ROW_EDGE_DEN * 2)));
  pair("row-edge", `a mark of ${thr} pixels on the row above the letters (ROW_EDGE 3 % of 56, rounded), then ${thr - 1}`, (inside) => {
    const p = word();
    rect(p, 12, 9, thr - (inside ? 0 : 1), 1, INK);
    return p;
  }, { "ink.top": 9, capHeight: 13 }, { "ink.top": 10, capHeight: 12 });
  // BASE_SHARE: a bar right under the letters with a quarter of the fullest row (14) holds the baseline down; 13 does not.
  const baseIn = Math.ceil(maxRow / BASE_SHARE);
  pair("base-share", `a bar of ${baseIn} pixels right under the letters (BASE_SHARE 1/4 of 56), then ${baseIn - 1}`, (inside) => {
    const p = word();
    rect(p, 12, 22, baseIn - (inside ? 0 : 1), 1, INK);
    return p;
  }, { "ink.baseline": 23 }, { "ink.baseline": 22 });
  // LINE_SHARE: a block under a blank row half as tall as the letters (6 of 12 rows) is a second line; 5 rows is not.
  const lineIn = Math.ceil((12 * LINE_SHARE_NUM) / LINE_SHARE_DEN);
  pair("line-share", `a 20 px bar ${lineIn} rows tall under a blank row (LINE_SHARE 1/2 of the letters' 12 rows): a second line; then ${lineIn - 1} rows: not`, (inside) => {
    const p = word();
    rect(p, 12, 23, 20, lineIn - (inside ? 0 : 1), INK);
    return p;
  }, { reason: "lines" }, { reason: "ok", "ink.baseline": 23 + lineIn - 1 });
  // UNDERLINE_THIN: under a 3-row gap, a 5-row underline is exactly a quarter of the ink's height (rows 10 to 29: 20): left out; 6 rows is a second line.
  const thick = (12 + 3) / (UNDERLINE_THIN - 1);
  pair("underline-thin", `a full-width underline ${thick} rows thick under 3 blank rows: exactly UNDERLINE_THIN (a quarter of the ink's height), left out; then ${thick + 1}`, (inside) => {
    const p = word();
    rect(p, 12, 25, inkWidth, thick + (inside ? 0 : 1), INK);
    return p;
  }, { reason: "ok", "ink.baseline": 22, "ink.bottom": 22, capHeight: 12 }, { reason: "lines" }, { x: 8, y: 6, w: 82, h: 26 });
  // The blank row above an underline: one touching the letters is not told apart from them.
  pair("underline-gap", "a full-width underline under a blank row, then touching the letters (no blank row: counted as ink)", (inside) => {
    const p = word();
    rect(p, 12, inside ? 23 : 22, inkWidth, 1, INK);
    return p;
  }, { reason: "ok", "ink.baseline": 22, capHeight: 12 }, { reason: "ok", "ink.baseline": 23, capHeight: 13 });

  // FRAME_SPAN: a 1 px rule left of the letters reaching below them is left out once it spans 90 % of the ink's height (22 of 24 rows, a rule on the right setting it); 21 rows does not span.
  pair("frame-span", "a 1 px rule left of the letters, 22 of the ink's 24 rows tall (FRAME_SPAN 9/10), then 21", (inside) => {
    const p = word();
    rect(p, 88, 6, 1, 24, INK);
    rect(p, 10, inside ? 8 : 9, 1, inside ? 22 : 21, INK);
    return p;
  }, { "ink.left": 12, "ink.right": 86 }, { "ink.left": 10 });
  // FRAME_REACH: a rule above 4 letters (41 px wide) is a frame side when 4/3 as long (55 px) and past both ends; 54 px is not.
  pair("frame-reach", "a 1 px rule 3 rows above four letters 41 px wide, 55 px long (FRAME_REACH 4/3), then 54", (inside) => {
    const p = blank(80, 32, WHITE);
    crispE(p, 20, 12, 4, INK);
    rect(p, 13, 8, inside ? 55 : 54, 1, INK);
    return p;
  }, { "ink.top": 12 }, { "ink.top": 8 }, { x: 10, y: 5, w: 61, h: 23 });
  // RULE_THIN: a bar at the right end, 24 rows tall, reaching below the letters, is a rule while at most a quarter as wide (6 px); 7 px is not.
  pair("rule-thin", "a bar after the letters 24 px tall and 6 px wide (RULE_THIN: a quarter of its height), then 7 px", (inside) => {
    const p = blank(108, 40, WHITE);
    crispE(p, 12, 10, 7, INK);
    rect(p, 92, 6, inside ? 6 : 7, 24, INK);
    return p;
  }, { "ink.right": 86 }, { "ink.right": 99 }, { x: 8, y: 6, w: 94, h: 24 });
  // FRAME_FILL: a border the letters touch is refused while at most half its bounding box is ink; one pixel more is not hollow.
  const [fillIn, fillOut] = fillPair();
  pair("frame-fill", "a border touching five letters, with a bar from its right side: ink exactly half its bounding box (FRAME_FILL 1/2), refused; then one pixel more", (inside) => (inside ? fillIn : fillOut), { reason: "frame" }, { reason: "ok" }, { x: 8, y: 6, w: 82, h: 20 });
  // WIDE: a strikethrough across 1 px bars is a wide row (excluded from the fullest row) from 90 % of the ink's width: 50 of 55 pixels on its row (49 px of strike and the seventh bar); at 49 it sets the baseline.
  pair("wide", "a strikethrough row of 50 of the ink's 55 columns over seven 1 px bars (WIDE 9/10), then 49", (inside) => {
    const p = blank(96, 40, WHITE);
    for (let j = 0; j < 7; j++) rect(p, 12 + 9 * j, 10, 1, 12, INK);
    rect(p, 12, 16, inside ? 49 : 48, 1, INK);
    return p;
  }, { "ink.baseline": 22 }, { "ink.baseline": 17 });
  // FIRST_THIN and FIRST_GAP: a bar above the letters (12 rows, from row 16) is left out when at most 3 rows tall and more than 3 rows above them.
  const lowWord = (draw: (p: Pic) => void) => { const p = blank(96, 40, WHITE); crispE(p, 12, 16, 7, INK); draw(p); return p; };
  const LOW_BOX: Box = { x: 8, y: 4, w: 82, h: 28 };
  pair("first-thin", "a 20 px bar 3 rows tall, 4 blank rows above the 12-row letters (FIRST_THIN: a quarter), left out; then 4 rows tall", (inside) => lowWord((p) => rect(p, 12, inside ? 9 : 8, 20, inside ? 3 : 4, INK)), { "ink.top": 16 }, { "ink.top": 8 }, LOW_BOX);
  pair("first-gap", "a 20 px bar 1 row tall with exactly 3 blank rows under it (FIRST_GAP: more than a quarter of 12 needed), kept; then 4 blank rows, left out", (inside) => lowWord((p) => rect(p, 12, inside ? 12 : 11, 20, 1, INK)), { "ink.top": 12 }, { "ink.top": 16 }, LOW_BOX);
  // TALL: short bars starting 3 rows under the top of an 18-row bar are not well below it ((3 x 5 = 15) = 15 rows under them); 4 rows under, they are.
  const bars = (tallN: number, shortN: number, shortTop: number) => {
    const p = blank(60, 40, WHITE);
    for (let j = 0; j < tallN; j++) rect(p, 14 + 6 * j, 10, 2, 18, INK);
    for (let j = 0; j < shortN; j++) rect(p, 14 + 6 * (tallN + j), shortTop, 2, 28 - shortTop, INK);
    return p;
  };
  pair("tall-rise", "three short bars starting 3 rows under a tall bar's top (TALL 1/5 of the 15 rows under them: equal, not well below), then 4 rows", (inside) => bars(1, 3, inside ? 13 : 14), { tall: false }, { tall: true }, { x: 8, y: 6, w: 44, h: 25 });
  pair("tall-columns", "two short bars well below the top beside three tall bars: 4 of 10 columns, exactly TALL_COLUMNS 2/5; then beside four", (inside) => bars(inside ? 3 : 4, 2, 20), { tall: true }, { tall: false }, { x: 8, y: 6, w: 44, h: 25 });
  // COLOUR_NEAR: grey 100 letters and a (239, 84, 84) dot read (100, 84, 84) channel by channel, 16 from the grey in green and blue: kept. With (239, 83, 83), 17: the grey letters' colour.
  pair("colour-near", "grey letters and a dot whose channels give a colour exactly COLOUR_NEAR (16) from the letters' grey, kept; then 17, replaced by the grey", (inside) => {
    const p = blank(96, 40, WHITE);
    crispE(p, 12, 10, 6, grey(100));
    rect(p, 78, 14, 3, 3, inside ? [239, 84, 84, 255] : [239, 83, 83, 255]);
    return p;
  }, { textColour: [100, 84, 84] }, { textColour: [100, 100, 100] });
  return out;
}

/**
 * The SHAPE pair's bar: width s and height h (a multiple of 5), a column of grey a on its left and
 * of grey b on its right (both inked, not in the mask), so that the stroke is exactly 11/20 of h
 * (black on white; SPEC.md 8.9 and 8.17), found by a search in a fixed order. One grey column
 * alone cannot hit the ratio exactly.
 */
export function shapeEdge(): { s: number; h: number; a: number; b: number } {
  const C = 4096, cov = (g: number) => Math.floor((C * (65025 - g * g)) / 65025);
  const isq = (v: number) => { let r = Math.floor(Math.sqrt(v)); while (r * r > v) r--; while ((r + 1) * (r + 1) <= v) r++; return r; };
  for (let h = 10; h <= 40; h += 5) for (let s = 4; s < h; s++) for (let a = 235; a >= 129; a--) for (let b = a; b >= 129; b--) {
    const H = s * C + cov(a) + cov(b), V = h * C, t = Math.floor((H * V) / isq(H * H + V * V));
    if (t * SHAPE_DEN === h * C * SHAPE_NUM) return { s, h, a, b };
  }
  throw new Error("no exact SHAPE case");
}

/** The FRAME_FILL pair: a border (x 10-87, rows 9-22) touching five letters, with a bar along row 18 from its right side grown until the ink is exactly half the bounding box, then one pixel more. */
export function fillPair(): [Pic, Pic] {
  const base = blank(96, 40, WHITE);
  crispE(base, 12, 10, 5, INK);
  rect(base, 10, 9, 78, 1, INK); rect(base, 10, 22, 78, 1, INK); rect(base, 10, 9, 1, 14, INK); rect(base, 87, 9, 1, 14, INK);
  const isInk = (p: Pic, x: number, y: number) => p.data[(y * 96 + x) * 4] === INK[0];
  let ink = 0;
  for (let y = 9; y <= 22; y++) for (let x = 10; x <= 87; x++) if (isInk(base, x, y)) ink++;
  // Bars from the border's right side along rows 18 and 19 (stems only there), one new pixel at a time.
  const half = (78 * 14 * FRAME_FILL_NUM) / FRAME_FILL_DEN, p = copyPic(base);
  let inside: Pic | null = null;
  for (const y of [18, 19]) for (let x = 86; x >= 11; x--) {
    if (isInk(p, x, y)) continue;
    p.data.set(INK, (y * 96 + x) * 4);
    ink++;
    if (ink === half) inside = copyPic(p);
    if (ink === half + 1 && inside) return [inside, p];
  }
  throw new Error("no exact FRAME_FILL case");
}

/**
 * Two colours one level apart in blue, past the middle of the line from white to INK: the
 * first within the off-line limit (PERP_NUM/PERP_DEN of the line's length squared) and in the
 * mask (2 x dot >= L2), the second off the line. Found by a search in a fixed order.
 */
export function perpPair(): [RGBA, RGBA] {
  const bg = [255, 255, 255], t = [INK[0] - bg[0], INK[1] - bg[1], INK[2] - bg[2]];
  const L2 = t[0] * t[0] + t[1] * t[1] + t[2] * t[2];
  const on = (c: number[]) => {
    const p = [c[0] - bg[0], c[1] - bg[1], c[2] - bg[2]];
    const dot = p[0] * t[0] + p[1] * t[1] + p[2] * t[2], pp = p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
    return { inLine: PERP_DEN * (pp * L2 - dot * dot) <= PERP_NUM * L2 * L2, mask: 2 * dot >= L2 };
  };
  for (let g = 0; g < 256; g++) for (let b = 0; b < 255; b++) for (let r = 0; r < 256; r++) {
    const a = on([r, g, b]), c = on([r, g, b + 1]);
    if (a.inLine && a.mask && !c.inLine) return [[r, g, b, 255], [r, g, b + 1, 255]];
  }
  throw new Error("no perp pair");
}

// ---------------------------------------------------------------------------------------------
// Fixture files
// ---------------------------------------------------------------------------------------------

/** Folder of the fixtures, from the repository root. */
export const FIXTURE_DIR = "test/fixtures/touch";
/** Sub-folder of the captured real-text crops (inputs only: scripts/touch-fixtures.ts capture). */
export const REAL_DIR = "real";

/** A captured crop of real text, as listed in real/crops.json; its bytes are real/<name>.rgba. */
export interface RealCrop {
  name: string;
  /** Neutral label of the typeface: sans-a, serif-a, mono-a. */
  label: string;
  typeface: Typeface;
  /** CSS weight it was rendered at: 400 regular, 600 semibold, 700 bold. */
  weight: number;
  /** CSS font size in pixels. */
  size: number;
  text: string;
  width: number;
  height: number;
  box: Box;
  /** The renderer's own measurements, in crop pixels, and the colours used. */
  truth: { left: number; right: number; top: number; baseline: number; bottom: number; textColour: [number, number, number]; background: [number, number, number] };
}

function errorFigures(patch: { x: number; y: number; w: number; h: number; data: Uint8ClampedArray }, truth: Pic) {
  let max = 0, sum = 0, n = 0;
  for (let y = 0; y < patch.h; y++) for (let x = 0; x < patch.w; x++) for (let k = 0; k < 4; k++) {
    const e = Math.abs(patch.data[(y * patch.w + x) * 4 + k] - truth.data[((patch.y + y) * truth.width + patch.x + x) * 4 + k]);
    max = Math.max(max, e); sum += e; n++;
  }
  // Mean error in thousandths of a level, rounded half up, so the manifest holds integers only.
  return { maxError: max, meanErrorMilli: n ? Math.floor((sum * 1000 * 2 + n) / (2 * n)) : 0 };
}

/**
 * Every fixture file, by its path under FIXTURE_DIR: raw RGBA inputs (inputs/<case>.rgba), the
 * expected erase patches (expected/<case>.<mode>.rgba), the captured real-text crops passed in
 * (real/<name>.rgba and real/crops.json, unchanged), and manifest.json describing them all.
 */
export function buildFixtures(real: { crops: RealCrop[]; bytes: Map<string, Uint8Array>; list: Uint8Array }): { files: Map<string, Uint8Array>; manifest: string } {
  const files = new Map<string, Uint8Array>();
  const raw = (d: Uint8ClampedArray) => new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  // A generated picture is described in the manifest ("generate") instead of stored ("input").
  const source = (name: string, g: Generated | undefined, data: Uint8ClampedArray) => {
    if (g) return { generate: { rgba: [...g.rgba], ...(g.bytes === undefined ? {} : { bytes: g.bytes }) } };
    files.set(`inputs/${name}.rgba`, raw(data));
    return { input: `inputs/${name}.rgba` };
  };
  const erases = eraseCases().map((c) => {
    return {
      name: c.name, what: c.what, ...source(c.name, c.generated, c.picture.data), width: c.picture.width, height: c.picture.height, box: c.box,
      results: c.modes.map((mode) => {
        const p = erase(c.picture, c.box, mode), path = `expected/${c.name}.${mode}.rgba`;
        files.set(path, raw(p.data));
        return { mode, expected: path, patch: { x: p.x, y: p.y, w: p.w, h: p.h }, reason: p.reason, ...errorFigures(p, c.truth) };
      }),
    };
  });
  const texts = textCases().map((c) => {
    const a: TextAnalysis = analyseText(c.picture, c.box, c.typeface);
    return { name: c.name, what: c.what, ...source(`text-${c.name}`, c.generated, c.picture.data), width: c.picture.width, height: c.picture.height, box: c.box, typeface: c.typeface, expected: a, truth: c.truth };
  });
  files.set(`${REAL_DIR}/crops.json`, real.list);
  const reals = real.crops.map((c) => {
    const bytes = real.bytes.get(c.name)!;
    files.set(`${REAL_DIR}/${c.name}.rgba`, bytes);
    const a = analyseText({ data: bytes, width: c.width, height: c.height }, c.box, c.typeface);
    // The crop's truth (the renderer's measurements) is in real/crops.json.
    return { name: c.name, input: `${REAL_DIR}/${c.name}.rgba`, width: c.width, height: c.height, box: c.box, typeface: c.typeface, weight: c.weight, size: c.size, expected: a };
  });
  const manifest = JSON.stringify(
    {
      about: "Touch-up engine fixtures (src/touch/SPEC.md). Inputs and expected patches are raw RGBA, 8 bits per channel, straight (not premultiplied) alpha, rows top to bottom, no header; sizes are here. A case with \"generate\" instead of \"input\" has no file: its picture is generate.bytes bytes (width x height x 4 when absent) repeating generate.rgba. The contract is the expected patch bytes, patch rectangles and reasons, and the text analyses; error figures and truths describe quality only. Regenerate with: node scripts/touch-fixtures.ts",
      erase: erases,
      text: texts,
      realText: reals,
    },
    null,
    1,
  ) + "\n";
  return { files, manifest };
}

/** A seeded noise picture of any size, for the work-budget tests. */
export function busyPicture(width: number, height: number, seed: number): Pic {
  const p = blank(width, height, WHITE), r = { state: seed >>> 0 };
  paint(p, () => {
    const u = nextU32(r);
    return [100 + (u & 31), 120 + ((u >>> 8) & 31), 150 + ((u >>> 16) & 31), 255];
  });
  return p;
}
