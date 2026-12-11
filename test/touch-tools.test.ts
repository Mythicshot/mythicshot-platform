// The touch-up tools in the picture engine (Plan 21: src/draw/kinds.ts, tools.ts, model.ts and
// retext.ts): the Erase object (a box, refilled where it lands, whole pixels only), the Replace text
// object (its erased area stays, its new text moves; its size and weight guessed from the old text's
// cap height and stroke exactly as the engine guesses them, for every typeface; its new text keeping
// the old text's left edge, centre or right edge), and the tools that make them. Pure: no canvas.
import { describe, expect, it } from "vitest";
import { KINDS, kindOf, type Painter } from "../src/draw/kinds.ts";
import { bounds, defaultStyle, hidesSomething, hits, handles, moved, movedWithin, resized, settled, touchesUp, type Item, type RetextItem } from "../src/draw/model.ts";
import { FAMILY, RETEXT_SIZE_RANGE, guessBold, guessSize, layoutRetext, retextFont, retextFrom, type Measure } from "../src/draw/retext.ts";
import { TOOLS, dragTo, pressOutcome, startDrag, startStyles, toolOf } from "../src/draw/tools.ts";
import { analyseText, type TextAnalysis } from "../src/touch/text.ts";
import { textCases } from "./touch-pictures.ts";

const style = defaultStyle();
/** A stand-in for the canvas's text metrics: every character half the size wide, ink from 0. */
const measure: Measure = (text, font) => {
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]);
  return { left: 0, right: text.length * size * 0.5, ascent: size * 0.7, descent: size * 0.2 };
};

const found = (over: Partial<TextAnalysis> = {}): TextAnalysis => ({
  found: true,
  reason: "ok",
  background: [255, 255, 255],
  textColour: [17, 34, 51],
  ink: { left: 104, right: 160, top: 52, baseline: 66, bottom: 69 },
  capHeight: 14,
  strokeQ: 6000,
  stroke: 6000 / 4096,
  size: 18,
  bold: false,
  ...over,
});

describe("the Touch up tools", () => {
  it("Erase drags a box (an erase object in the chosen way of filling); Replace text drags a frame to read, like Crop", () => {
    expect([toolOf("erase").makes, toolOf("erase").kind, toolOf("erase").key]).toEqual(["box", "erase", "X"]);
    expect([toolOf("retext").makes, toolOf("retext").kind, toolOf("retext").key]).toEqual(["read", "retext", "I"]);
    const e = startDrag("erase", { x: 10.4, y: 20.6 }, 800, 500, style, 7, "pixelate", "smooth")!;
    expect(e).toMatchObject({ id: 7, kind: "erase", x: 10, y: 21, w: 0, h: 0, mode: "smooth" });
    expect(startDrag("erase", { x: 10, y: 20 }, 800, 500, style, 7, "pixelate")).toMatchObject({ mode: "lines" });
    // Replace text makes no item while it is dragged: the page reads the old text when it is let go.
    expect(startDrag("retext", { x: 10, y: 20 }, 800, 500, style, 7, "pixelate")).toBeNull();
    expect([pressOutcome("retext", true, null), pressOutcome("retext", false, null)]).toEqual(["read", "none"]);
    const hit: Item = { id: 3, kind: "rect", x: 0, y: 0, w: 50, h: 50, style };
    expect(pressOutcome("retext", false, hit)).toBe("select");
    // A drag with Erase always makes one, over an item too; a click on an item selects it, as every drawing tool.
    expect([pressOutcome("erase", true, hit), pressOutcome("erase", false, hit), pressOutcome("erase", false, null)]).toEqual(["draw", "select", "none"]);
    // Both keep a style of their own (no shadow: a touch-up is part of the picture).
    const styles = startStyles();
    expect([styles.erase.shadow, styles.retext.shadow]).toEqual([false, false]);
    for (const t of TOOLS) if (t.kind !== null) expect(KINDS[t.kind], t.id).toBeDefined();
  });

  it("an erase is a box in whole pixels: drawn, moved, resized and settled to whole pixels, with eight handles", () => {
    const start = startDrag("erase", { x: 10.2, y: 20.7 }, 800, 500, style, 1, "pixelate")!;
    const drawn = settled(dragTo(start, { x: 10.2, y: 20.7 }, { x: 4.6, y: 80.4 }, 800, 500));
    expect(drawn).toMatchObject({ kind: "erase", x: 5, y: 21, w: 5, h: 59 });
    expect(handles(drawn)).toHaveLength(8);
    expect(moved(drawn, 3.4, -2.6)).toMatchObject({ x: 8, y: 18, w: 5, h: 59 });
    expect(settled(resized(drawn, 4, { x: 40.5, y: 100.2 }))).toMatchObject({ x: 5, y: 21, w: 36, h: 79 });
    // Hit anywhere in its box (there is nothing to see of it but the picture).
    expect(hits(drawn, { x: 7, y: 50 }, 0, () => 0)).toBe(true);
    expect(kindOf(drawn).layer).toBe("touch");
  });

  it("a touch-up is part of the picture: neither hides (so the Obfuscate caution is its own), and touchesUp finds both kinds", () => {
    const e: Item = { id: 1, kind: "erase", x: 0, y: 0, w: 10, h: 10, mode: "lines", style };
    const r = retextFrom(found(), { x: 100, y: 50, w: 70, h: 24 }, "lines", "left", 2, style, measure);
    expect([touchesUp([e]), touchesUp([r]), touchesUp([{ id: 3, kind: "rect", x: 0, y: 0, w: 1, h: 1, style }])]).toEqual([true, true, false]);
    expect(hidesSomething([e, r])).toBe(false);
    expect(kindOf(r).layer).toBe("touch");
  });
});

describe("Replace text's guesses", () => {
  it("size and bold for each typeface are exactly the engine's own reading for that typeface, from the cap height and stroke", () => {
    let checked = 0;
    for (const c of textCases().filter((t) => t.truth !== null)) {
      const a = analyseText(c.picture, c.box, "interface");
      if (!a.found) continue;
      for (const face of ["interface", "serif", "mono"] as const) {
        const b = analyseText(c.picture, c.box, face);
        expect([guessSize(a.capHeight, face), guessBold(a.strokeQ, a.capHeight, face)], `${c.name} ${face}`).toEqual([b.size, b.bold]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(30);
  });

  it("an item from a reading: the erased area is the box and the ink, in whole pixels; the colour, size and weight guessed for Interface; the edge kept as last chosen", () => {
    const r = retextFrom(found({ ink: { left: 98, right: 175, top: 52, baseline: 66, bottom: 69 } }), { x: 100.4, y: 50.5, w: 70.2, h: 24 }, "smooth", "right", 9, style, measure);
    expect(r).toMatchObject({ id: 9, kind: "retext", text: "", mode: "smooth", font: "interface", bold: false, keep: "right", sizeSet: false, boldSet: false, dx: 0, dy: 0 });
    // The box rounded outward, grown to the ink and one pixel around it.
    expect(r.area).toEqual({ x: 97, y: 50, w: 79, h: 25 });
    expect(r.style).toMatchObject({ stroke: "#112233ff", size: guessSize(14, "interface"), shadow: false, fill: null });
    expect(r.est).toEqual({ left: 98, right: 175, baseline: 66, cap: 14, strokeQ: 6000 });
    expect(r.bold).toBe(guessBold(6000, 14, "interface"));
  });

  it("the typefaces are the browser's own generic families; the font names the weight and size", () => {
    expect(FAMILY).toEqual({ interface: "system-ui, sans-serif", serif: "serif", mono: "monospace" });
    const r = retextFrom(found(), { x: 100, y: 50, w: 70, h: 24 }, "lines", "left", 1, style, measure);
    expect(retextFont({ ...r, bold: true, font: "mono" })).toBe(`700 ${r.style.size}px monospace`);
    expect(retextFont(r)).toBe(`400 ${r.style.size}px system-ui, sans-serif`);
    expect(RETEXT_SIZE_RANGE.min).toBeLessThanOrEqual(6);
  });
});

describe("Replace text's placing", () => {
  const base = retextFrom(found(), { x: 100, y: 50, w: 70, h: 24 }, "lines", "left", 1, { ...style, size: 20 }, measure);
  const typed = (keep: RetextItem["keep"], text = "abcd") => layoutRetext({ ...base, keep, text, style: { ...base.style, size: 20 } }, measure);

  it("keeps the old text's left edge, centre or right edge, on its baseline", () => {
    // "abcd" at 20 px is 40 wide in the stand-in; the old ink is 104 to 160 (centre 132), baseline 66.
    expect(typed("left").ink).toEqual({ x: 104, y: 66 - 14, w: 40, h: 18 });
    expect(typed("centre").ink.x).toBe(132 - 20);
    expect(typed("right").ink.x + typed("right").ink.w).toBe(160);
    for (const k of ["left", "centre", "right"] as const) expect(typed(k).at.y, k).toBe(66);
  });

  it("drags only its new text (the erased area stays); a crop moves both; selection and hit by the new text or the area", () => {
    const t = typed("left");
    const m = movedWithin(t, 10.5, -4, 800, 500, () => 0);
    expect([m.area, m.est]).toEqual([t.area, t.est]);
    expect([m.dx, m.dy, m.ink.x, m.at.y]).toEqual([10.5, -4, t.ink.x + 10.5, t.at.y - 4]);
    const c = moved(t, -30, -20);
    expect([c.area.x, c.area.y, c.est.left, c.est.baseline, c.ink.x, c.at.y, c.dx]).toEqual([t.area.x - 30, t.area.y - 20, t.est.left - 30, t.est.baseline - 20, t.ink.x - 30, t.at.y - 20, 0]);
    expect(bounds(t, () => 0)).toEqual(t.ink);
    expect(handles(t)).toEqual([]);
    expect(hits(m, { x: m.ink.x + 1, y: m.ink.y + 1 }, 0, () => 0)).toBe(true);
    expect(hits(m, { x: t.area.x + 1, y: t.area.y + t.area.h - 1 }, 0, () => 0)).toBe(true);
    expect(hits(m, { x: 500, y: 400 }, 0, () => 0)).toBe(false);
  });

  it("draws its text alone (the erased area is the renderer's), in its own font and colour at its laid-out place; nothing while empty", () => {
    const calls: unknown[][] = [];
    const g = { font: "", fillStyle: "", textAlign: "", textBaseline: "", fillText: (...a: unknown[]) => calls.push([g.font, g.fillStyle, g.textAlign, g.textBaseline, ...a]) };
    const t = typed("centre");
    kindOf(t).draw(g as unknown as Painter, t, () => 0, null);
    expect(calls).toEqual([[retextFont(t), t.style.stroke, "left", "alphabetic", "abcd", t.at.x, t.at.y]]);
    calls.length = 0;
    kindOf(base).draw(g as unknown as Painter, base, () => 0, null);
    expect(calls).toEqual([]);
  });
});
