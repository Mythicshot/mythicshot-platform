// The touch-up engine's text reading (src/touch/text.ts, spec in src/touch/SPEC.md), held to the
// known truth of glyph pictures drawn from rectangles, rings and slanted strokes at a known cap
// height, stroke and colour (test/touch-pictures.ts). Pure logic: runs under both test configs.
// The real-text crops are checked in test/node-touch-fixtures.test.ts (they are files).
import { describe, expect, it } from "vitest";
import { analyseText, analyseTextWithStats, type TextAnalysis } from "../src/touch/text.ts";
import { BOLD_OFFSET, BOLD_SLOPE, SHAPE_DEN, SHAPE_NUM, TEXT_MAX_BOX_PIXELS, UNDERLINE_THIN, X_RATIO } from "../src/touch/constants.ts";
import type { Box } from "../src/touch/erase.ts";
import { blank, copyPic, crispBars, textCases, textEdgeCases, type Pic, type TextCase } from "./touch-pictures.ts";

const CASES = textCases();
const found = CASES.filter((c) => c.truth);
const none = CASES.filter((c) => c.name.startsWith("none-"));
const byName = (name: string): TextCase => CASES.find((c) => c.name === name)!;
/** The value at a dotted path ("ink.top") of an analysis. */
const at = (a: TextAnalysis, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], a);

/** Stated tolerances against the truth. */
const TOL = { colour: 6, edge: 1, capHeight: 1, sizeShare: 0.08 };

describe("analyseText: the glyph fixtures", () => {
  for (const c of found) {
    it(`${c.name}: ${c.what}`, () => {
      const t = c.truth!, a = analyseText(c.picture, c.box, c.typeface);
      expect(a.found).toBe(true);
      expect(a.reason).toBe("ok");
      for (let k = 0; k < 3; k++) {
        expect(Math.abs(a.background[k] - t.background[k]), `background ${k}`).toBeLessThanOrEqual(TOL.colour);
        expect(Math.abs(a.textColour[k] - t.textColour[k]), `text colour ${k}`).toBeLessThanOrEqual(TOL.colour);
      }
      expect(Math.abs(a.ink.left - t.left), "left").toBeLessThanOrEqual(TOL.edge);
      expect(Math.abs(a.ink.right - t.right), "right").toBeLessThanOrEqual(TOL.edge);
      expect(Math.abs(a.ink.top - t.top), "top").toBeLessThanOrEqual(TOL.edge);
      expect(Math.abs(a.ink.baseline - t.baseline), "baseline").toBeLessThanOrEqual(TOL.edge);
      expect(Math.abs(a.capHeight - t.capHeight), "cap height").toBeLessThanOrEqual(TOL.capHeight);
      expect(Math.abs(a.size - t.size) / t.size, `size ${a.size} vs ${t.size}`).toBeLessThanOrEqual(TOL.sizeShare);
      expect(a.bold, `stroke ${a.stroke} size ${a.size}`).toBe(t.bold);
    });
  }
  it("both weights are present, with curves and diagonals in each", () => {
    expect(new Set(found.map((c) => c.truth!.bold))).toEqual(new Set([true, false]));
    for (const name of ["curves-regular", "curves-bold", "diagonals-regular", "diagonals-bold", "diagonals-bold-light", "serif-diagonals-bold", "mono-curves-regular", "near-regular", "near-bold"]) expect(found.some((c) => c.name === name), name).toBe(true);
  });
  it("the stroke of curves and diagonals is measured across the stroke: within 25 % of the drawn thickness", () => {
    for (const c of found.filter((f) => /curves|diagonals/.test(f.name))) {
      const a = analyseText(c.picture, c.box, c.typeface);
      expect(Math.abs(a.stroke - c.truth!.stroke) / c.truth!.stroke, c.name).toBeLessThanOrEqual(0.25);
    }
  });
  it("the typeface choice changes the size by its ratio and nothing else", () => {
    const c = found[0];
    const ui = analyseText(c.picture, c.box, "interface"), mono = analyseText(c.picture, c.box, "mono");
    expect(mono.capHeight).toBe(ui.capHeight);
    expect(mono.ink).toEqual(ui.ink);
    expect(mono.strokeQ).toBe(ui.strokeQ);
    expect(mono.size).toBeGreaterThan(ui.size);
  });
  it("sparse ink in a loose box (one 9 px V in 110 x 17) is still found", () => {
    const c = found.find((f) => f.name === "sparse-loose")!;
    expect([c.box.w, c.box.h]).toEqual([110, 17]);
    expect(analyseText(c.picture, c.box, c.typeface).found).toBe(true);
  });
});

describe("analyseText: no usable ink", () => {
  for (const c of none) {
    it(`${c.name}: ${c.what}`, () => {
      const a = analyseText(c.picture, c.box, c.typeface);
      expect(a.found).toBe(false);
      expect(a.reason).not.toBe("ok");
      expect([a.size, a.strokeQ, a.bold]).toEqual([0, 0, false]);
    });
  }
  it("names why", () => {
    const why = Object.fromEntries(none.map((c) => [c.name, analyseText(c.picture, c.box, c.typeface).reason]));
    expect(why).toEqual({
      "none-flat": "flat", "none-faint": "low-contrast", "none-tiny": "small", "none-whole": "no-surroundings",
      "none-gradient-h": "busy", "none-gradient-v": "busy", "none-noise": "busy", "none-text-on-gradient": "busy",
      "none-square-tight": "not-text", "none-square-loose": "shape", "none-two-lines": "lines", "none-frame-touching": "frame",
    });
  });
  it("whenever nothing is found, every other field is zero (the background kept once read)", () => {
    for (const c of CASES) {
      const a = analyseText(c.picture, c.box, c.typeface);
      if (a.found) continue;
      expect([a.textColour, a.ink, a.capHeight, a.strokeQ, a.stroke, a.size, a.bold], c.name).toEqual([[0, 0, 0], { left: 0, right: 0, top: 0, baseline: 0, bottom: 0 }, 0, 0, 0, 0, false]);
    }
  });
  it("a flat area still reports its background colour", () => {
    const c = none.find((n) => n.name === "none-flat")!;
    expect(analyseText(c.picture, c.box, "interface").background).toEqual([245, 247, 250]);
  });
  it("refuses a box over TEXT_MAX_BOX_PIXELS (reason large) and reads one exactly at it", () => {
    expect(TEXT_MAX_BOX_PIXELS).toBe(250_000);
    const p = blank(520, 520, [240, 240, 240, 255]);
    expect(analyseText(p, { x: 10, y: 10, w: 500, h: 500 }, "interface").reason).toBe("flat");
    expect(analyseText(p, { x: 10, y: 10, w: 500, h: 501 }, "interface").reason).toBe("large");
  });
  it("never throws: boxes outside, empty, negative, not a number or missing; pictures too short, of no size or missing; an unknown typeface", () => {
    const p = found[0].picture;
    for (const box of [{ x: 500, y: 500, w: 20, h: 20 }, { x: 5, y: 5, w: 0, h: 9 }, { x: Number.NaN, y: 0, w: 9, h: 9 }, { x: 0, y: 0, w: Number.POSITIVE_INFINITY, h: 9 }, null, undefined]) expect(analyseText(p, box as Box, "interface").found).toBe(false);
    for (const pic of [{ data: new Uint8Array(3), width: 10, height: 10 }, { data: new Uint8Array(0), width: 0, height: 0 }, null, undefined, { width: 10, height: 10 }]) expect(analyseText(pic as unknown as Pic, { x: 1, y: 1, w: 5, h: 5 }, "serif").found).toBe(false);
    const c = found[0];
    expect(analyseText(c.picture, c.box, "comic" as never)).toEqual(analyseText(c.picture, c.box, "interface"));
  });
  it("an unusable picture or box is reason invalid; a usable box that rounds to under 4 pixels (or lies outside) is small", () => {
    const c = found[0], p = c.picture, n = p.width * p.height * 4;
    const invalid: [unknown, unknown][] = [
      [null, c.box], [undefined, c.box], [{ width: p.width, height: p.height }, c.box], [{ data: p.data.slice(0, n - 1), width: p.width, height: p.height }, c.box],
      // Only byte arrays: a plain array or a wider typed array with the same values is refused.
      [{ data: Array.from(p.data), width: p.width, height: p.height }, c.box], [{ data: new Uint16Array(p.data), width: p.width, height: p.height }, c.box],
      [p, null], [p, { ...c.box, w: 0 }], [p, { ...c.box, x: Number.NaN }], [p, { ...c.box, h: Number.NEGATIVE_INFINITY }], [p, { ...c.box, x: "8" }],
      // x + w == x in doubles: no width at all.
      [p, { ...c.box, w: 1e-320 }],
    ];
    for (const [pic, box] of invalid) expect(analyseText(pic as Pic, box as Box, "interface").reason, JSON.stringify(box)).toBe("invalid");
    for (const box of [{ x: 500, y: 4, w: 30, h: 20 }, { x: 8, y: 4, w: 3.4, h: 20 }, { x: 8.2, y: 4, w: 0.2, h: 20 }]) expect(analyseText(p, box, "interface").reason, JSON.stringify(box)).toBe("small");
    // Longer data is fine: rows are width x 4 bytes apart and trailing bytes are ignored.
    const longer = new Uint8ClampedArray(n + 9);
    longer.set(p.data);
    expect(analyseText({ data: longer, width: p.width, height: p.height }, c.box, c.typeface)).toEqual(analyseText(p, c.box, c.typeface));
  });
  it("a box with a negative width or height is the same as the box it spans; a huge negative size keeps the edge", () => {
    const c = found[0], b = c.box;
    expect(analyseText(c.picture, { x: b.x + b.w, y: b.y + b.h, w: -b.w, h: -b.h }, c.typeface)).toEqual(analyseText(c.picture, b, c.typeface));
    // lo = x + w is far off the picture, hi = x: the box runs from the picture's left edge to x.
    expect(analyseText(c.picture, { x: b.x + b.w, y: b.y, w: -1e17, h: b.h }, c.typeface).ink).toEqual(analyseText(c.picture, { x: 0, y: b.y, w: b.x + b.w, h: b.h }, c.typeface).ink);
  });
  it("ignores alpha: the same colours at any opacity read the same", () => {
    const c = found[0], faded = copyPic(c.picture);
    for (let i = 3; i < faded.data.length; i += 4) faded.data[i] = 77;
    expect(analyseText(faded, c.box, c.typeface)).toEqual(analyseText(c.picture, c.box, c.typeface));
  });
});

describe("analyseText: one line of text on a plain background, or nothing", () => {
  it("every pinned case gives its pinned answers (boxes, refusals, thresholds)", () => {
    const pinned = CASES.filter((c) => c.expect);
    expect(pinned.length).toBeGreaterThanOrEqual(40);
    for (const c of pinned) {
      const a = analyseText(c.picture, c.box, c.typeface);
      for (const [path, v] of Object.entries(c.expect!)) expect(at(a, path), `${c.name} ${path}`).toEqual(v);
    }
  });
  it("each threshold pair differs in what it pins: the threshold sits exactly between the two", () => {
    const edges = textEdgeCases();
    const names = [...new Set(edges.map((c) => c.name.replace(/-(in|out)$/, "")))];
    expect(names.sort()).toEqual(["area", "base-share", "bg-share", "colour-near", "contrast-share", "first-gap", "first-thin", "frame-fill", "frame-reach", "frame-span", "line-share", "perp", "ring-near", "ring-share", "row-edge", "rule-thin", "shape", "solid", "tall-columns", "tall-rise", "top-share", "underline-gap", "underline-thin", "wide"].sort());
    for (const name of names.filter((n) => n !== "area")) {
      const i = edges.find((c) => c.name === `${name}-in`)!, o = edges.find((c) => c.name === `${name}-out`)!;
      const ai = analyseText(i.picture, i.box, i.typeface), ao = analyseText(o.picture, o.box, o.typeface);
      const keys = [...new Set([...Object.keys(i.expect!), ...Object.keys(o.expect!)])];
      expect(keys.some((k) => JSON.stringify(at(ai, k)) !== JSON.stringify(at(ao, k))), name).toBe(true);
    }
  });
  it("AREA: columns at 15.1 % coverage are inked and change the stroke; at 14.3 % they are not and the stroke is the plain bars'", () => {
    const plain = blank(96, 40, [255, 255, 255, 255]);
    crispBars(plain, 12, 10, 7, [0, 0, 0, 255]);
    const i = byName("area-in"), o = byName("area-out");
    const base = analyseText(plain, i.box, "interface").strokeQ;
    expect(analyseText(o.picture, o.box, "interface").strokeQ).toBe(base);
    expect(analyseText(i.picture, i.box, "interface").strokeQ).not.toBe(base);
  });
  it("SHAPE and UNDERLINE_THIN pairs sit exactly at equality, so a port using < for <= fails them", () => {
    const i = analyseText(byName("shape-in").picture, byName("shape-in").box, "interface");
    expect(i.strokeQ * SHAPE_DEN).toBe(i.capHeight * 4096 * SHAPE_NUM);
    const u = byName("underline-thin-in"), us = analyseTextWithStats(u.picture, u.box, "interface").stats;
    expect(us.underlineRows * UNDERLINE_THIN).toBe(29 - 10 + 1);
  });
  it("an underline under the text changes neither the size nor the weight", () => {
    const u = byName("underline-regular"), plain = byName("dark-regular");
    const a = analyseText(u.picture, u.box, "interface"), b = analyseText(plain.picture, plain.box, "interface");
    expect([a.found, a.capHeight, a.size, a.bold, a.ink.top, a.ink.baseline, a.ink.left, a.ink.right]).toEqual([true, b.capHeight, b.size, b.bold, b.ink.top, b.ink.baseline, b.ink.left, b.ink.right]);
    expect(Math.abs(a.stroke - b.stroke)).toBeLessThan(0.1);
  });
  it("colour-fringed text reads near neutral: its three channels within 6 levels of the drawn colour, size and weight as without fringes", () => {
    for (const [fringed, plain] of [["fringe-dark", "dark-regular"], ["fringe-light", "light-regular"], ["fringe-bold", null]] as const) {
      const f = byName(fringed), a = analyseText(f.picture, f.box, "interface");
      for (let k = 0; k < 3; k++) expect(Math.abs(a.textColour[k] - f.truth!.textColour[k]), `${fringed} ${k}`).toBeLessThanOrEqual(6);
      expect(a.bold, fringed).toBe(f.truth!.bold);
      if (plain) expect(a.size, fringed).toBe(analyseText(byName(plain).picture, byName(plain).box, "interface").size);
    }
  });
});

describe("analyseText: borders, rules, carets and marks above or across the line", () => {
  const frames = ["frame-dark", "frame-light", "frame-left", "frame-top-bottom", "frame-rounded"];
  it("a border on four, two or one side, dark, light or rounded, around regular or bold text: the text reads as without it", () => {
    for (const f of frames) for (const wt of ["regular", "bold"]) {
      const c = byName(`${f}-${wt}`), { analysis: a, stats } = analyseTextWithStats(c.picture, c.box, "interface");
      expect([a.found, a.bold, Math.abs(a.size - c.truth!.size) / c.truth!.size <= 0.08], c.name).toEqual([true, c.truth!.bold, true]);
      // A light border has no mask pixel (a faint piece); a dark one is a frame piece, or a top or bottom side alone is a first or last block.
      expect(stats.framePieces + stats.faintPieces + stats.firstRows + stats.underlineRows, c.name).toBeGreaterThan(0);
    }
  });
  it("a caret after the word and a rule along the box's left edge are left out", () => {
    for (const name of ["caret-after", "rule-left"]) {
      const c = byName(name), a = analyseText(c.picture, c.box, "interface");
      expect([Math.abs(a.ink.left - c.truth!.left) <= 1, Math.abs(a.ink.right - c.truth!.right) <= 1, a.capHeight], name).toEqual([true, true, c.truth!.capHeight]);
    }
  });
  it("a strikethrough does not move the baseline", () => {
    for (const name of ["strike-regular", "strike-bold"]) {
      const c = byName(name), a = analyseText(c.picture, c.box, "interface");
      expect(a.ink.baseline, name).toBe(c.truth!.baseline);
    }
  });
  it("the previous line's descenders and a rule above are left out; an accent and i-dots stay", () => {
    const top = (name: string) => { const c = byName(name); return analyseText(c.picture, c.box, c.typeface).ink.top; };
    expect([top("cut-line-above"), top("rule-above"), top("accent-above"), top("dots-above")]).toEqual([16, 16, 13, 8]);
  });
  it("grey text with a red or a green status dot reads grey", () => {
    for (const name of ["dot-red", "dot-green"]) { const c = byName(name); expect(analyseText(c.picture, c.box, c.typeface).textColour, name).toEqual([100, 100, 100]); }
  });
});

describe("analyseText: lowercase with no tall letter", () => {
  it("tall is false when nearly every column starts at the top (TALL pairs); open capitals (H, L) and a body under taller letters say tall", () => {
    expect(analyseText(byName("tall-rise-in").picture, byName("tall-rise-in").box, "interface").tall).toBe(false);
    expect(analyseText(byName("tall-rise-out").picture, byName("tall-rise-out").box, "interface").tall).toBe(true);
    expect(analyseText(byName("dark-regular").picture, byName("dark-regular").box, "interface").tall).toBe(true);
  });
  it("when tall is false, sizeIfLowercase reads the height as the x-height (X_RATIO) and boldIfLowercase is judged against it; when tall, both equal size and bold", () => {
    for (const c of CASES) {
      const a = analyseText(c.picture, c.box, c.typeface);
      if (!a.found) { expect([a.tall, a.sizeIfLowercase, a.boldIfLowercase], c.name).toEqual([false, 0, false]); continue; }
      const face = c.typeface;
      if (a.tall) expect([a.sizeIfLowercase, a.boldIfLowercase], c.name).toEqual([a.size, a.bold]);
      else {
        const s2 = Math.floor((a.capHeight * 4000 + X_RATIO[face]) / (2 * X_RATIO[face]));
        expect(a.sizeIfLowercase, c.name).toBe(s2 / 2);
        expect(a.boldIfLowercase, c.name).toBe(2000 * a.strokeQ > BOLD_SLOPE[face] * 4096 * s2 + 2000 * BOLD_OFFSET[face]);
      }
    }
  });
});

describe("pictures: only byte arrays, size read once", () => {
  it("an object claiming to be a byte array through Symbol.toStringTag, or a byte array with a false own length, is refused", () => {
    const c = found[0], fake = { length: c.picture.data.length, [Symbol.toStringTag]: "Uint8Array" } as unknown as Uint8Array;
    for (let i = 0; i < c.picture.data.length; i++) (fake as unknown as number[])[i] = c.picture.data[i];
    expect(analyseText({ data: fake, width: c.picture.width, height: c.picture.height } as unknown as Pic, c.box, c.typeface).reason).toBe("invalid");
    const short = c.picture.data.slice(0, 10);
    Object.defineProperty(short, "length", { value: c.picture.data.length });
    expect(analyseText({ data: short, width: c.picture.width, height: c.picture.height }, c.box, c.typeface).reason).toBe("invalid");
  });
  it("a width getter answering differently on a second read cannot lead past the data", () => {
    const c = found[0];
    let reads = 0;
    const pic = { data: c.picture.data, height: c.picture.height, get width() { reads++; return reads === 1 ? c.picture.width : c.picture.width * 50; } };
    const a = analyseText(pic as Pic, c.box, c.typeface);
    expect(reads).toBe(1);
    expect(a).toEqual(analyseText(c.picture, c.box, c.typeface));
  });
});

describe("analyseText: determinism", () => {
  it("the same answer twice, from a Uint8Array as from a Uint8ClampedArray, and the input untouched", () => {
    for (const c of CASES) {
      const before = copyPic(c.picture);
      const a = analyseText(c.picture, c.box, c.typeface);
      expect(analyseText(c.picture, c.box, c.typeface)).toEqual(a);
      expect(analyseText({ data: new Uint8Array(c.picture.data), width: c.picture.width, height: c.picture.height }, c.box, c.typeface)).toEqual(a);
      expect(c.picture.data).toEqual(before.data);
    }
  });
  it("answers only integers and halves: strokeQ in 1/4096 px, the size in half pixels", () => {
    for (const c of found) {
      const a = analyseText(c.picture, c.box, c.typeface);
      expect(a.stroke).toBe(a.strokeQ / 4096);
      expect(Number.isInteger(a.size * 2)).toBe(true);
      for (const v of [a.strokeQ, ...a.background, ...a.textColour, a.ink.left, a.ink.right, a.ink.top, a.ink.baseline, a.ink.bottom, a.capHeight]) expect(Number.isInteger(v)).toBe(true);
    }
  });
});
