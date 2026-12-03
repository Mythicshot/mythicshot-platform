// The touch-up engine's text reading (src/touch/text.ts, spec in src/touch/SPEC.md), held to the
// known truth of glyph pictures drawn from rectangles at a known cap height, stroke and colour
// (test/touch-pictures.ts). Pure logic: runs under both test configs.
import { describe, expect, it } from "vitest";
import { analyseText } from "../src/touch/text.ts";
import { copyPic, textCases } from "./touch-pictures.ts";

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
      expect(a.size * 2).toBe(Math.round(a.size * 2));
      expect(a.bold, `stroke ${a.stroke} size ${a.size}`).toBe(t.bold);
    });
  }
  it("the bold cases are bold and the regular ones regular (both kinds are present)", () => {
    expect(new Set(found.map((c) => c.truth!.bold))).toEqual(new Set([true, false]));
  });
  it("the typeface choice changes the size by its ratio and nothing else", () => {
    const c = found[0];
    const ui = analyseText(c.picture, c.box, "interface"), mono = analyseText(c.picture, c.box, "mono");
    expect(mono.capHeight).toBe(ui.capHeight);
    expect(mono.ink).toEqual(ui.ink);
    expect(mono.size).toBeGreaterThan(ui.size);
  });
});

describe("analyseText: no usable ink", () => {
  for (const c of none) {
    it(`${c.name}: ${c.what}`, () => {
      const a = analyseText(c.picture, c.box, c.typeface);
      expect(a.found).toBe(false);
      expect(a.reason).not.toBe("ok");
      expect(a.size).toBe(0);
      expect(a.bold).toBe(false);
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
  it("never throws: boxes outside, empty, negative, not a number; pictures too short or of no size; an unknown typeface", () => {
    const p = found[0].picture;
    for (const box of [{ x: 500, y: 500, w: 20, h: 20 }, { x: 5, y: 5, w: 0, h: 9 }, { x: Number.NaN, y: 0, w: 9, h: 9 }, { x: 0, y: 0, w: Number.POSITIVE_INFINITY, h: 9 }]) expect(analyseText(p, box, "interface").found).toBe(false);
    expect(analyseText({ data: new Uint8Array(3), width: 10, height: 10 }, { x: 1, y: 1, w: 5, h: 5 }, "serif").found).toBe(false);
    expect(analyseText({ data: new Uint8Array(0), width: 0, height: 0 }, { x: 1, y: 1, w: 5, h: 5 }, "serif").found).toBe(false);
    const c = found[0];
    expect(analyseText(c.picture, c.box, "comic" as never)).toEqual(analyseText(c.picture, c.box, "interface"));
  });
  it("a box with a negative width or height is the same as the box it spans", () => {
    const c = found[0], b = c.box;
    expect(analyseText(c.picture, { x: b.x + b.w, y: b.y + b.h, w: -b.w, h: -b.h }, c.typeface)).toEqual(analyseText(c.picture, b, c.typeface));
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
  it("answers only integers and halves: the stroke in 1/4096 px, the size in half pixels", () => {
    for (const c of found) {
      const a = analyseText(c.picture, c.box, c.typeface);
      expect(Number.isInteger(a.stroke * 4096)).toBe(true);
      expect(Number.isInteger(a.size * 2)).toBe(true);
      for (const v of [...a.background, ...a.textColour, a.ink.left, a.ink.right, a.ink.top, a.ink.baseline, a.ink.bottom, a.capHeight]) expect(Number.isInteger(v)).toBe(true);
    }
  });
});
