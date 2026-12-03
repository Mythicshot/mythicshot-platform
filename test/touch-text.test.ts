// The touch-up engine's text reading (src/touch/text.ts, spec in src/touch/SPEC.md), held to the
// known truth of glyph pictures drawn from rectangles, rings and slanted strokes at a known cap
// height, stroke and colour (test/touch-pictures.ts). Pure logic: runs under both test configs.
// The real-text crops are checked in test/node-touch-fixtures.test.ts (they are files).
import { describe, expect, it } from "vitest";
import { analyseText } from "../src/touch/text.ts";
import { TEXT_MAX_BOX_PIXELS } from "../src/touch/constants.ts";
import type { Box } from "../src/touch/erase.ts";
import { blank, copyPic, textCases, type Pic } from "./touch-pictures.ts";

const CASES = textCases();
const found = CASES.filter((c) => c.truth);
const none = CASES.filter((c) => !c.truth);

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
    expect(why).toEqual({ "none-flat": "flat", "none-faint": "low-contrast", "none-tiny": "small", "none-whole": "no-surroundings" });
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
