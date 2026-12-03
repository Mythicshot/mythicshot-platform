// Small test pictures for the touch-up engine (src/touch/), drawn with integer code only (no
// font, no canvas), so the same bytes come out everywhere. Each erase case is drawn twice, with
// and without the thing to erase, so a fill can be held to the truth; each text case records the
// glyphs' true cap height, stroke, ink box and colours. buildFixtures() turns them into the files
// under test/fixtures/touch/ (written by scripts/touch-fixtures.ts, checked by
// test/node-touch-fixtures.test.ts); the engine's own tests use the same cases in memory.
import { erase, type EraseMode } from "../src/touch/erase.ts";
import { analyseText, type TextAnalysis, type Typeface } from "../src/touch/text.ts";
import { CAP_RATIO, BOLD_RATIO } from "../src/touch/constants.ts";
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
  /** Blends colour c over the picture by each pixel's coverage, rounded half up. */
  paintOn(p: Pic, c: RGBA): void {
    const W4 = this.width * 4;
    for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
      let cov = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) cov += this.bits[(y * 4 + sy) * W4 + x * 4 + sx];
      if (!cov) continue;
      const o = (y * p.width + x) * 4;
      for (let k = 0; k < 4; k++) p.data[o + k] = p.data[o + k] + Math.floor(((c[k] - p.data[o + k]) * cov + 8) / 16);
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

/** Draws `word` (letters from "EHILOT") into a mask; left, baseline, cap height and stroke in quarter pixels. Answers the right edge. */
export function glyphs(m: Mask4, word: string, left4: number, base4: number, cap4: number, stroke4: number): number {
  const top = base4 - cap4, gw = Math.round((cap4 * 3) / 5), gap = stroke4 + Math.round(cap4 / 5);
  let x = left4, right = left4;
  for (const ch of word) {
    const s = stroke4, mid = top + ((cap4 - s) >> 1);
    let w = gw;
    switch (ch) {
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
}

const WHITE: RGBA = [255, 255, 255, 255];
const PAGE: RGBA = [245, 247, 250, 255];
const INK: RGBA = [26, 32, 44, 255];
const LINE: RGBA = [226, 232, 240, 255];
const RED: RGBA = [229, 72, 77, 255];

/** A blob to erase: a filled disc with a soft edge plus a dark bar, inside box b (picture coordinates). */
function blob(p: Pic, b: Box, c: RGBA = RED): void {
  const m = new Mask4(p.width, p.height);
  m.disc(b.x * 4 + b.w * 2, b.y * 4 + b.h * 2, Math.min(b.w, b.h) * 2 - 2);
  m.paintOn(p, c);
  new Mask4(p.width, p.height).rect(b.x * 4 + 2, b.y * 4 + b.h * 2 - 2, b.w * 4 - 4, 5).paintOn(p, INK);
}

function withObject(truth: Pic, draw: (p: Pic) => void): Pic {
  const p = copyPic(truth);
  draw(p);
  return p;
}

export function eraseCases(): EraseCase[] {
  const out: EraseCase[] = [];
  const add = (name: string, what: string, truth: Pic, box: Box, modes: EraseMode[], draw: (p: Pic) => void = (p) => blob(p, box)) => out.push({ name, what, truth, picture: withObject(truth, draw), box, modes });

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

  const edge = blank(40, 30, WHITE);
  paint(edge, (x, y) => [60 + 3 * x, 80 + 2 * y, 200, 255]);
  add("edge-right", "a box crossing the right and bottom edges", edge, { x: 30, y: 21, w: 14, h: 12 }, ["lines", "smooth"]);
  add("edge-left", "a box with a negative left and top, crossing both edges", edge, { x: -5, y: -4, w: 12, h: 10 }, ["lines", "smooth"]);

  const tiny = blank(20, 16, PAGE);
  rect(tiny, 0, 8, 20, 1, LINE);
  add("one-pixel", "a 1-pixel box on a 1-px line", tiny, { x: 9, y: 8, w: 1, h: 1 }, ["lines", "smooth"], (p) => rect(p, 9, 8, 1, 1, RED));

  add("whole", "a box covering the whole picture: nothing known around it", blank(12, 10, PAGE), { x: -1, y: -1, w: 14, h: 12 }, ["lines", "smooth"]);

  add("transparent", "an opaque blob on a fully transparent picture", blank(32, 24, [0, 0, 0, 0]), { x: 10, y: 7, w: 11, h: 9 }, ["lines", "smooth"]);

  add("half-alpha", "a blob on a flat colour at half opacity", blank(32, 24, [40, 120, 200, 128]), { x: 10, y: 7, w: 11, h: 9 }, ["lines", "smooth"]);

  const ab = blank(40, 24, [0, 0, 0, 0]);
  rect(ab, 0, 0, 20, 24, [40, 120, 200, 255]);
  add("alpha-boundary", "a blob across the edge between opaque colour and transparency", ab, { x: 13, y: 7, w: 13, h: 10 }, ["lines", "smooth"]);

  return out;
}

export interface TextTruth {
  /** True cap height in pixels (may be fractional: quarter pixels). */
  capHeight: number;
  /** cap height / the typeface's ratio. */
  size: number;
  bold: boolean;
  stroke: number;
  left: number;
  right: number;
  top: number;
  baseline: number;
  background: [number, number, number];
  textColour: [number, number, number];
}

export interface TextCase {
  name: string;
  what: string;
  picture: Pic;
  box: Box;
  typeface: Typeface;
  /** Null where no usable text is expected (found: false). */
  truth: TextTruth | null;
}

export function textCases(): TextCase[] {
  const out: TextCase[] = [];
  const word = (name: string, what: string, typeface: Typeface, bg: RGBA, fg: RGBA, text: string, cap4: number, stroke4: number, w = 96, h = 40) => {
    const p = blank(w, h, bg), m = new Mask4(w, h), left4 = 12 * 4 + 1, base4 = (h - 10) * 4;
    const right4 = glyphs(m, text, left4, base4, cap4, stroke4);
    m.paintOn(p, fg);
    const size = cap4 / 4 / (CAP_RATIO[typeface] / 1000);
    const truth: TextTruth = {
      capHeight: cap4 / 4, size, stroke: stroke4 / 4, bold: stroke4 / 4 / size > BOLD_RATIO[typeface] / 1000,
      left: left4 / 4, right: right4 / 4, top: (base4 - cap4) / 4, baseline: base4 / 4,
      background: [bg[0], bg[1], bg[2]], textColour: [fg[0], fg[1], fg[2]],
    };
    const box = { x: 8, y: Math.floor(truth.top) - 4, w: Math.ceil(truth.right) + 4 - 8, h: Math.ceil(truth.baseline) + 4 - (Math.floor(truth.top) - 4) };
    out.push({ name, what, picture: p, box, typeface, truth });
  };
  word("dark-regular", "dark regular text on white, 16 px interface", "interface", [255, 255, 255, 255], [26, 32, 44, 255], "HELLO", 48, 5);
  word("dark-bold", "dark bold text on white, 16 px interface", "interface", [255, 255, 255, 255], [26, 32, 44, 255], "HELLO", 48, 10);
  word("light-regular", "light regular text on a dark bar, 18 px interface", "interface", [31, 36, 51, 255], [245, 239, 224, 255], "TOILE", 54, 6);
  word("light-bold", "light bold text on a dark bar, 18 px interface", "interface", [31, 36, 51, 255], [245, 239, 224, 255], "TOILE", 54, 11);
  word("button-bold", "white bold label on a purple button, 17 px interface", "interface", [109, 74, 232, 255], [255, 255, 255, 255], "HOTEL", 51, 10);
  word("small", "small grey text, 12 px interface", "interface", [255, 255, 255, 255], [138, 148, 166, 255], "TITLE", 36, 4);
  word("serif-heading", "a dark serif heading on cream, 30 px", "serif", [251, 250, 247, 255], [27, 31, 42, 255], "HOLE", 88, 8, 120, 52);
  word("mono-regular", "monospace regular on pale grey, 20 px", "mono", [243, 244, 247, 255], [45, 55, 72, 255], "TILE", 56, 6);

  const flat = blank(60, 30, [245, 247, 250, 255]);
  out.push({ name: "none-flat", what: "a flat area: no text", picture: flat, box: { x: 10, y: 8, w: 30, h: 14 }, typeface: "interface", truth: null });
  const faint = blank(80, 34, [200, 200, 200, 255]), fm = new Mask4(80, 34);
  glyphs(fm, "HELLO", 49, 96, 48, 6);
  fm.paintOn(faint, [210, 210, 210, 255]);
  out.push({ name: "none-faint", what: "text 10 levels from its background: contrast too low", picture: faint, box: { x: 8, y: 8, w: 60, h: 20 }, typeface: "interface", truth: null });
  out.push({ name: "none-tiny", what: "a 3 x 3 box", picture: copyPic(out[0].picture), box: { x: 20, y: 20, w: 3, h: 3 }, typeface: "interface", truth: null });
  out.push({ name: "none-whole", what: "a box covering the whole picture: no ring around it", picture: copyPic(out[0].picture), box: { x: 0, y: 0, w: 96, h: 40 }, typeface: "interface", truth: null });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Fixture files
// ---------------------------------------------------------------------------------------------

/** Folder of the fixtures, from the repository root. */
export const FIXTURE_DIR = "test/fixtures/touch";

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
 * expected erase patches (expected/<case>.<mode>.rgba) and manifest.json describing them all.
 */
export function buildFixtures(): { files: Map<string, Uint8Array>; manifest: string } {
  const files = new Map<string, Uint8Array>();
  const raw = (d: Uint8ClampedArray) => new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  const erases = eraseCases().map((c) => {
    files.set(`inputs/${c.name}.rgba`, raw(c.picture.data));
    return {
      name: c.name, what: c.what, input: `inputs/${c.name}.rgba`, width: c.picture.width, height: c.picture.height, box: c.box,
      results: c.modes.map((mode) => {
        const p = erase(c.picture, c.box, mode), path = `expected/${c.name}.${mode}.rgba`;
        files.set(path, raw(p.data));
        return { mode, expected: path, patch: { x: p.x, y: p.y, w: p.w, h: p.h }, ...errorFigures(p, c.truth) };
      }),
    };
  });
  const texts = textCases().map((c) => {
    files.set(`inputs/text-${c.name}.rgba`, raw(c.picture.data));
    const a: TextAnalysis = analyseText(c.picture, c.box, c.typeface);
    return { name: c.name, what: c.what, input: `inputs/text-${c.name}.rgba`, width: c.picture.width, height: c.picture.height, box: c.box, typeface: c.typeface, expected: a, truth: c.truth };
  });
  const manifest = JSON.stringify(
    {
      about: "Touch-up engine fixtures (src/touch/SPEC.md). Inputs and expected patches are raw RGBA, 8 bits per channel, rows top to bottom, no header; sizes are here. Regenerate with: node scripts/touch-fixtures.ts",
      erase: erases,
      text: texts,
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
