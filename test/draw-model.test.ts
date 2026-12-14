// The picture engine's parts that need no canvas (Plan 18c, card I1: src/draw/model.ts, history.ts,
// tools.ts, text.ts, pixels.ts, and the colour picker's sums in src/image/colour.ts), held to the
// desktop editor's numbers: the defaults, the handles, the hit test, the step numbers, the history's
// limit and bursts, the annotation font's metrics, the shadow's blur, and the hiding, which must be
// the tour editor's own method (src/editor/picture.ts), not a copy of it.
import { describe, expect, it } from "vitest";
import { History, STYLE_BURST_MS, UNDO_LIMIT } from "../src/draw/history.ts";
import {
  DRAG_MARGIN,
  RED,
  WHITE,
  bounds,
  clampPoint,
  defaultStyle,
  degenerate,
  movedWithin,
  dragLength,
  handleAt,
  handles,
  hidesSomething,
  hits,
  itemAt,
  moved,
  nextStepNumber,
  resized,
  settled,
  toFront,
  type Item,
} from "../src/draw/model.ts";
import { PICTURE_BUDGET, PixelCache, SHADOW_CACHE_PIXELS, boxBlurAlpha, hideArea, pixelArea, shadowPad, shadowRect } from "../src/draw/pixels.ts";
import { ascentOf, fontPx, lineHeight, measureText, wrapText, type WidthOf } from "../src/draw/text.ts";
import { RAIL, REPLACE_TEXT_OFFERED, TOOLS, dragTo, isLive, pressOutcome, railFor, startDrag, stepAt, textAt, toolForKey, toolsFor } from "../src/draw/tools.ts";
import { blockSize, blur, pixelate } from "../src/editor/picture.ts";
import { hsvToRgb, normalHex, parseHex, rgbToHsv, toHex } from "../src/image/colour.ts";

/** A stand-in for the canvas: every character half the size wide. */
const widthOf: WidthOf = (line, size) => line.length * size * 0.5;
const style = defaultStyle();
const rect = (x: number, y: number, w: number, h: number, extra: Partial<Item> = {}): Item => ({ id: 1, kind: "rect", x, y, w, h, style: { ...style }, ...extra }) as Item;

describe("the engine's items", () => {
  it("start with the desktop's style: red #E5484D, no fill, 3 px, size 20, shadow on", () => {
    expect(defaultStyle()).toEqual({ stroke: "#e5484dff", fill: null, width: 3, size: 20, shadow: true });
    expect([RED, WHITE]).toEqual(["#e5484dff", "#ffffffff"]);
  });

  it("a box has eight handles clockwise from the top left, an arrow only its two ends, a text and a step none", () => {
    expect(handles(rect(10, 20, 100, 50))).toEqual([
      { x: 10, y: 20 }, { x: 60, y: 20 }, { x: 110, y: 20 }, { x: 110, y: 45 }, { x: 110, y: 70 }, { x: 60, y: 70 }, { x: 10, y: 70 }, { x: 10, y: 45 },
    ]);
    const arrow: Item = { id: 2, kind: "arrow", x1: 5, y1: 6, x2: 50, y2: 60, style };
    expect(handles(arrow)).toEqual([{ x: 5, y: 6 }, { x: 50, y: 60 }]);
    expect(handles({ id: 3, kind: "text", x: 0, y: 0, text: "Hi", style })).toEqual([]);
    expect(handles({ id: 4, kind: "step", x: 0, y: 0, n: 1, style })).toEqual([]);
    expect(handles({ id: 5, kind: "obfuscate", x: 0, y: 0, w: 10, h: 10, mode: "pixelate", style })).toHaveLength(8);
    expect(handleAt(arrow, { x: 52, y: 58 }, 3)).toBe(1);
    expect(handleAt(arrow, { x: 30, y: 30 }, 3)).toBe(-1);
    expect(handleAt(null, { x: 0, y: 0 }, 3)).toBe(-1);
  });

  it("an unfilled rectangle is hit on its outline only, a filled one anywhere inside; an arrow near its line", () => {
    const r = rect(100, 100, 200, 100);
    // Tolerance 6 plus half the 3 px line.
    expect(hits(r, { x: 100, y: 150 }, 6, widthOf)).toBe(true);
    expect(hits(r, { x: 92.6, y: 150 }, 6, widthOf)).toBe(true);
    expect(hits(r, { x: 92, y: 150 }, 6, widthOf)).toBe(false);
    expect(hits(r, { x: 200, y: 150 }, 6, widthOf)).toBe(false);
    expect(hits({ ...r, style: { ...style, fill: WHITE } } as Item, { x: 200, y: 150 }, 6, widthOf)).toBe(true);
    const arrow: Item = { id: 2, kind: "arrow", x1: 0, y1: 0, x2: 100, y2: 0, style };
    expect(hits(arrow, { x: 50, y: 7 }, 6, widthOf)).toBe(true);
    expect(hits(arrow, { x: 50, y: 8 }, 6, widthOf)).toBe(false);
    // The topmost item wins.
    const a = rect(0, 0, 50, 50, { id: 1, style: { ...style, fill: WHITE } });
    const b = rect(0, 0, 50, 50, { id: 2, style: { ...style, fill: WHITE } });
    expect(itemAt([a, b], { x: 25, y: 25 }, 6, widthOf)?.id).toBe(2);
    expect(itemAt([a, b], { x: 500, y: 500 }, 6, widthOf)).toBeNull();
  });

  it("a text's box is its measured lines, at least 0.3 of the size wide; a step's is its circle and half its line", () => {
    const t: Item = { id: 1, kind: "text", x: 10, y: 20, text: "abcd\nab", style };
    expect(bounds(t, widthOf)).toEqual({ x: 10, y: 20, w: 40, h: 2 * lineHeight(20) });
    expect(bounds({ ...t, text: "" } as Item, widthOf).w).toBe(6);
    const s: Item = { id: 2, kind: "step", x: 100, y: 100, n: 1, style };
    expect(bounds(s, widthOf)).toEqual({ x: 100 - 17.5, y: 100 - 17.5, w: 35, h: 35 });
  });

  it("moves and resizes: a box by its handle (crossing over and settled), an arrow by its ends", () => {
    const r = rect(10, 10, 100, 100);
    expect(moved(r, 5, -5)).toMatchObject({ x: 15, y: 5, w: 100, h: 100 });
    expect(resized(r, 4, { x: 200, y: 50 })).toMatchObject({ x: 10, y: 10, w: 190, h: 40 });
    expect(resized(r, 0, { x: 0, y: 0 })).toMatchObject({ x: 0, y: 0, w: 110, h: 110 });
    expect(resized(r, 1, { x: 999, y: 30 })).toMatchObject({ x: 10, y: 30, w: 100, h: 80 });
    const crossed = resized(r, 2, { x: 0, y: 200 });
    expect(settled(crossed)).toMatchObject({ x: 0, y: 110, w: 10, h: 90 });
    const arrow: Item = { id: 2, kind: "arrow", x1: 0, y1: 0, x2: 10, y2: 10, style };
    expect(resized(arrow, 0, { x: 5, y: 6 })).toMatchObject({ x1: 5, y1: 6, x2: 10, y2: 10 });
    expect(resized(arrow, 1, { x: 50, y: 60 })).toMatchObject({ x1: 0, y1: 0, x2: 50, y2: 60 });
    expect(moved(arrow, 1, 2)).toMatchObject({ x1: 1, y1: 2, x2: 11, y2: 12 });
  });

  it("holds a drag within 50 pixels of the picture and measures its length as the desktop does (x plus y)", () => {
    expect(DRAG_MARGIN).toBe(50);
    expect(clampPoint({ x: -100, y: 2000 }, 800, 600)).toEqual({ x: -50, y: 650 });
    expect(dragLength(rect(0, 0, -3, 2), { x: 0, y: 0 }, { x: -3, y: 2 })).toBe(5);
    expect(dragLength({ id: 1, kind: "arrow", x1: 0, y1: 0, x2: 1, y2: -2, style }, { x: 0, y: 0 }, { x: 1, y: -2 })).toBe(3);
  });

  it("numbers a step one past the highest, and deleting one renumbers nothing", () => {
    expect(nextStepNumber([])).toBe(1);
    const items: Item[] = [{ id: 1, kind: "step", x: 0, y: 0, n: 1, style }, { id: 2, kind: "step", x: 0, y: 0, n: 4, style }, rect(0, 0, 1, 1, { id: 3 })];
    expect(nextStepNumber(items)).toBe(5);
    expect(nextStepNumber(items.filter((i) => i.id !== 2))).toBe(2);
    expect(stepAt(items, { x: 3, y: 4 }, style, 9)).toMatchObject({ id: 9, kind: "step", x: 3, y: 4, n: 5 });
  });

  it("brings an item to the top of the list, and knows when anything hides part of the picture", () => {
    const items = [rect(0, 0, 1, 1, { id: 1 }), rect(0, 0, 1, 1, { id: 2 }), rect(0, 0, 1, 1, { id: 3 })];
    expect(toFront(items, 1).map((i) => i.id)).toEqual([2, 3, 1]);
    expect(hidesSomething(items)).toBe(false);
    expect(hidesSomething([...items, { id: 4, kind: "obfuscate", x: 0, y: 0, w: 1, h: 1, mode: "blur", style }])).toBe(true);
  });
});

describe("the engine's tools", () => {
  it("this release (Erase alone, 14 Dec 2026): Replace text is not offered: the Touch up group holds Erase alone, and I chooses nothing", () => {
    expect(REPLACE_TEXT_OFFERED).toBe(false);
    expect(RAIL.map((g) => [g.group, g.tools.map((t) => t.id)]).pop()).toEqual(["touch", ["erase"]]);
    expect(TOOLS.map((t) => t.key).join("")).toBe("VWALOGCRETUSNHBKX");
    expect(TOOLS.some((t) => t.id === "retext")).toBe(false);
    expect([toolForKey("x"), toolForKey("i"), toolForKey("I")]).toEqual(["erase", null, null]);
    expect(isLive("retext")).toBe(false);
  });

  it("with Replace text offered: all seventeen desktop tools in its groups and order, with its default keys, then the Touch up group (Plan 21); all but Picture work", () => {
    const RAIL = railFor(true);
    const TOOLS = toolsFor(true);
    const toolForKeyOn = (k: string) => toolForKey(k, TOOLS);
    expect(RAIL.map((g) => [g.group, g.tools.map((t) => t.id)])).toEqual([
      [null, ["select"]],
      ["draw", ["freehand", "arrow", "line"]],
      ["shapes", ["circle", "group", "cone", "rect", "ellipse", "text", "slice"]],
      ["more", ["bubble", "step", "picture", "highlight", "obfuscate", "crop"]],
      // Plan 21, decisions 1 to 3: a new group last, Erase (X) and Replace text (I) in one row.
      ["touch", ["erase", "retext"]],
    ]);
    expect(TOOLS.map((t) => t.key).join("")).toBe("VWALOGCRETUSNHBKXI");
    // Every key is one tool's: X and I clash with none.
    expect(new Set(TOOLS.map((t) => t.key).filter((k) => k !== "")).size).toBe(TOOLS.filter((t) => t.key !== "").length);
    expect(TOOLS.filter((t) => t.makes === null).map((t) => t.id)).toEqual(["picture"]);
    expect([..."VWALOGCRETUSNHBKXI"].map((k) => toolForKeyOn(k.toLowerCase()))).toEqual(["select", "freehand", "arrow", "line", "circle", "group", "cone", "rect", "ellipse", "text", "slice", "bubble", "step", "highlight", "obfuscate", "crop", "erase", "retext"]);
    // No other key is a tool (Picture has none).
    expect(["p", "q", "Enter", ""].map(toolForKeyOn)).toEqual([null, null, null, null]);
  });

  it("starts and grows a drag for the box and line tools, with the tool's style and the chosen way of hiding", () => {
    const a = startDrag("arrow", { x: 10, y: 10 }, 100, 100, style, 1, "pixelate")!;
    expect(dragTo(a, { x: 10, y: 10 }, { x: 500, y: 40 }, 100, 100)).toMatchObject({ kind: "arrow", x1: 10, y1: 10, x2: 150, y2: 40 });
    const o = startDrag("obfuscate", { x: 10, y: 10 }, 100, 100, style, 2, "blur")!;
    expect(dragTo(o, { x: 10, y: 10 }, { x: 30, y: 5 }, 100, 100)).toMatchObject({ kind: "obfuscate", mode: "blur", x: 10, y: 10, w: 20, h: -5 });
    expect(startDrag("text", { x: 0, y: 0 }, 100, 100, style, 3, "pixelate")).toBeNull();
    // The item gets its own copy of the style.
    expect(a.style).not.toBe(style);
  });

  it("acts on a press as the desktop: a drag draws even over an item, a click on an item selects it, Step always drops, Text edits only a text", () => {
    const filled = rect(0, 0, 100, 100, { style: { ...style, fill: WHITE } });
    const text: Item = { id: 2, kind: "text", x: 0, y: 0, text: "Hi", style };
    // A second obfuscate over the first, an arrow starting inside a filled rectangle: new items.
    expect(pressOutcome("obfuscate", true, { id: 3, kind: "obfuscate", x: 0, y: 0, w: 50, h: 50, mode: "pixelate", style })).toBe("draw");
    expect(pressOutcome("arrow", true, filled)).toBe("draw");
    expect(pressOutcome("rect", false, filled)).toBe("select");
    expect(pressOutcome("rect", false, null)).toBe("none");
    expect([pressOutcome("step", false, filled), pressOutcome("step", true, null)]).toEqual(["step", "none"]);
    expect([pressOutcome("text", false, text), pressOutcome("text", false, filled), pressOutcome("text", false, null), pressOutcome("text", true, text)]).toEqual(["edit_text", "new_text", "new_text", "none"]);
    expect(pressOutcome("select", false, filled)).toBe("none");
  });

  it("a move leaves part of the item on the picture, and a box or arrow with nothing left is removed", () => {
    const r = rect(10, 10, 100, 50);
    expect(movedWithin(r, -5000, 9000, 800, 500, widthOf)).toMatchObject({ x: 8 - 100, y: 500 - 8 });
    expect(movedWithin(r, 20, 30, 800, 500, widthOf)).toMatchObject({ x: 30, y: 40 });
    const step: Item = { id: 2, kind: "step", x: 50, y: 50, n: 1, style: { ...style, size: 2, width: 0 } };
    // An item smaller than the margin keeps all of itself on the picture.
    expect(movedWithin(step, 9999, 0, 800, 500, widthOf)).toMatchObject({ x: 800 - 1.6 });
    expect([degenerate(rect(0, 0, 0, 40)), degenerate(rect(0, 0, 3, 3)), degenerate({ id: 3, kind: "arrow", x1: 4, y1: 4, x2: 4, y2: 4, style }), degenerate({ id: 4, kind: "step", x: 0, y: 0, n: 1, style })]).toEqual([true, false, true, false]);
  });

  it("drops an empty text, and keeps a text as typed, trailing white space too (the desktop's)", () => {
    expect(textAt({ x: 1, y: 2 }, "  \n ", style, 1)).toBeNull();
    expect(textAt({ x: 1, y: 2 }, "Click here\nthen here \n", style, 1)).toMatchObject({ kind: "text", text: "Click here\nthen here \n" });
  });
});

describe("the engine's history", () => {
  it(`keeps at most ${UNDO_LIMIT} steps, and a new change empties redo`, () => {
    expect(UNDO_LIMIT).toBe(100);
    const h = new History<number>();
    for (let i = 0; i < 150; i++) h.record(i);
    expect(h.size).toBe(100);
    let now = 150;
    let undone = 0;
    for (let s = h.undo(now); s !== null; s = h.undo(now)) {
      now = s;
      undone++;
    }
    expect([undone, now]).toEqual([100, 50]);
    expect(h.redo(now)).toBe(51);
    h.record(7);
    expect(h.canRedo).toBe(false);
  });

  it(`a burst of style changes to one item within ${STYLE_BURST_MS} ms is one step`, () => {
    const h = new History<string>();
    expect(h.burst("style:1", 1000)).toBe(false);
    h.record("a");
    h.touched("style:1", 1000);
    expect(h.burst("style:1", 1000 + STYLE_BURST_MS - 1)).toBe(true);
    h.touched("style:1", 1000 + STYLE_BURST_MS - 1);
    expect(h.burst("style:1", 1000 + 2 * STYLE_BURST_MS)).toBe(false);
    expect(h.burst("style:2", 1001)).toBe(false);
    // An undo ends a burst.
    h.touched("style:1", 5000);
    h.undo("b");
    expect(h.burst("style:1", 5001)).toBe(false);
  });

  it("takes back a record without a redo (a drag cancelled after it recorded), and gives back the redo list it emptied", () => {
    const h = new History<string>();
    h.record("before");
    expect(h.drop()).toBe("before");
    expect([h.canUndo, h.canRedo]).toEqual([false, false]);
    h.record("a");
    expect(h.undo("b")).toBe("a");
    expect(h.canRedo).toBe(true);
    // A move starts (records, emptying redo) and is cancelled with Escape: redo is as it was.
    h.record("a");
    expect(h.canRedo).toBe(false);
    h.drop();
    expect(h.redo("a")).toBe("b");
  });
});

describe("annotation text, measured as the desktop measures it", () => {
  it("uses the font's own metrics: size is ascent to descent, lines are ascent, descent and gap apart", () => {
    // The annotation font's hhea: ascent 932, descent -189, line gap 28, 1000 units to the em.
    expect(fontPx(1121)).toBeCloseTo(1000, 9);
    expect(lineHeight(1121)).toBeCloseTo(1149, 9);
    expect(ascentOf(1121)).toBeCloseTo(932, 9);
    expect(measureText("ab\nabcdef", 20, widthOf)).toEqual({ w: 60, h: 2 * lineHeight(20) });
  });

  it("wraps at spaces as the desktop's wrap_text, keeping the text's own line breaks", () => {
    expect(wrapText("one two three four", 10, 45, widthOf)).toEqual(["one two", "three", "four"]);
    expect(wrapText("a\nb c", 10, 1000, widthOf)).toEqual(["a", "b c"]);
  });
});

describe("hiding, and the shadow's blur", () => {
  const picture = (w: number, h: number) => {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < d.length; i++) d[i] = (i * 37 + (i >> 3) * 11) & 255;
    return d;
  };

  it("hides an area clamped to the picture and rounded outward to whole pixels", () => {
    expect(pixelArea({ x: 10.4, y: -5, w: 20.2, h: 10 }, 100, 50)).toEqual({ x: 10, y: 0, w: 21, h: 5 });
    expect(pixelArea({ x: 120, y: 0, w: 10, h: 10 }, 100, 50)).toBeNull();
    expect(pixelArea({ x: 50, y: 40, w: -20, h: -30 }, 100, 50)).toEqual({ x: 30, y: 10, w: 20, h: 30 });
  });

  it("is the tour editor's own pixelate and blur, with blocks scaled to the whole picture", () => {
    const W = 1600;
    const H = 1000;
    expect(blockSize(W, H)).toBe(25);
    for (const mode of ["pixelate", "blur"] as const) {
      const w = 90;
      const h = 60;
      const mine = picture(w, h);
      const theirs = mine.slice();
      hideArea(mine, w, h, mode, W, H);
      (mode === "blur" ? blur : pixelate)(theirs, w, { x: 0, y: 0, w, h }, blockSize(W, H));
      expect(Buffer.from(mine).equals(Buffer.from(theirs)), mode).toBe(true);
    }
  });

  it("keeps nothing of the area but block averages: two areas with the same averages hide to the same pixels", () => {
    for (const mode of ["pixelate", "blur"] as const) {
      const w = 50;
      const h = 50;
      const a = picture(w, h);
      // The same block averages, other pixels: swap two pixels inside each 25 x 25 block.
      const b = a.slice();
      for (const [bx, by] of [[0, 0], [25, 0], [0, 25], [25, 25]]) {
        const p = ((by + 1) * w + bx + 1) * 4;
        const q = ((by + 20) * w + bx + 17) * 4;
        for (let c = 0; c < 4; c++) [b[p + c], b[q + c]] = [b[q + c], b[p + c]];
      }
      expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
      hideArea(a, w, h, mode, 1000, 1000);
      hideArea(b, w, h, mode, 1000, 1000);
      expect(Buffer.from(a).equals(Buffer.from(b)), mode).toBe(true);
    }
  });

  it("blurs a shadow's alpha as the desktop's box blur (radius 3, three passes), its colour black", () => {
    expect(shadowPad(3)).toBe(3 + 9 + 3 + 4);
    const w = 21;
    const h = 21;
    const d = new Uint8ClampedArray(w * h * 4);
    d[(10 * w + 10) * 4] = 200;
    d[(10 * w + 10) * 4 + 3] = 255;
    boxBlurAlpha(d, w, h, 3, 3);
    const alpha = (x: number, y: number) => d[(y * w + x) * 4 + 3];
    // Spread evenly, symmetric, and no colour left.
    expect(alpha(10, 10)).toBeGreaterThan(0);
    expect(alpha(10, 10)).toBeLessThan(255);
    expect(alpha(9, 10)).toBe(alpha(11, 10));
    expect(alpha(10, 9)).toBe(alpha(10, 11));
    expect(alpha(0, 0)).toBe(0);
    expect(d[(10 * w + 10) * 4]).toBe(0);
    // One pass across a single bright pixel: a window of 7, each 255 / 7 truncated.
    const line = new Uint8ClampedArray(9 * 4);
    line[4 * 4 + 3] = 255;
    boxBlurAlpha(line, 9, 1, 3, 1);
    expect([...Array(9).keys()].map((x) => line[x * 4 + 3])).toEqual([0, 36, 36, 36, 36, 36, 36, 36, 0]);
  });
});

describe("the shadow layers' cache", () => {
  it("holds at most its budget of pixels: the oldest go first, a layer over the whole budget is never kept", () => {
    const c = new PixelCache<string>(1000);
    c.set("a", "A", 400);
    c.set("b", "B", 400);
    expect([c.size, c.pixels]).toEqual([2, 800]);
    // Using a makes b the oldest.
    expect(c.get("a")).toBe("A");
    c.set("c", "C", 300);
    expect([c.get("b"), c.get("a"), c.get("c"), c.pixels]).toEqual([undefined, "A", "C", 700]);
    c.set("huge", "H", 1001);
    expect([c.get("huge"), c.pixels]).toEqual([undefined, 700]);
    // The same key again replaces its own pixels, never counts them twice.
    c.set("a", "A2", 100);
    expect([c.get("a"), c.pixels]).toEqual(["A2", 400]);
    for (let i = 0; i < 50; i++) c.set(`k${i}`, "x", 90);
    expect(c.pixels).toBeLessThanOrEqual(1000);
  });
});

describe("a shadow's layer", () => {
  it("is cut to the picture and the shadow's reach, so no item's shadow is too large to keep for a picture the editor takes", () => {
    expect(shadowRect({ x: 10, y: 10, w: 100, h: 50 }, 3, 800, 500)).toEqual({ x: -9, y: -9, w: 138, h: 88 });
    // A text far wider than the picture: only the part over the picture and its border.
    const pad = shadowPad(20);
    expect(shadowRect({ x: -5000, y: 100, w: 100_000, h: 96 }, 20, 800, 500)).toEqual({ x: -pad, y: 100 - pad, w: 800 + 2 * pad, h: 96 + 2 * pad });
    // Wholly off the picture beyond the reach: nothing to draw.
    expect(shadowRect({ x: 2000, y: 0, w: 10, h: 10 }, 3, 800, 500)).toBeNull();
    // The largest pictures the editor takes, at their most stretched shapes, with the widest line.
    for (const [W, H] of [[6000, 6000], [8192, Math.floor(PICTURE_BUDGET / 8192)], [Math.floor(PICTURE_BUDGET / 8192), 8192]]) {
      expect(W * H).toBeLessThanOrEqual(PICTURE_BUDGET);
      const r = shadowRect({ x: -1e6, y: -1e6, w: 3e6, h: 3e6 }, 20, W, H)!;
      expect(r.w * r.h, `${W} x ${H}`).toBeLessThanOrEqual(SHADOW_CACHE_PIXELS);
    }
  });
});

describe("the colour picker's sums", () => {
  it("reads and writes #rrggbbaa, and the short forms", () => {
    expect(parseHex("#E5484D")).toEqual({ r: 229, g: 72, b: 77, a: 255 });
    expect(parseHex("e5484d80")).toEqual({ r: 229, g: 72, b: 77, a: 128 });
    expect(parseHex("#f00")).toEqual({ r: 255, g: 0, b: 0, a: 255 });
    expect(parseHex("#f008")).toEqual({ r: 255, g: 0, b: 0, a: 136 });
    for (const bad of ["", "#12", "#12345", "red", "#ggg", "#1234567"]) expect(parseHex(bad), bad).toBeNull();
    expect(toHex({ r: 229, g: 72, b: 77, a: 128 })).toBe("#e5484d80");
    expect(normalHex("#FFF")).toBe("#ffffffff");
  });

  it("goes to hue, saturation and value and back without losing a colour", () => {
    for (const hex of ["#e5484dff", "#ffe600ff", "#000000ff", "#ffffff00", "#123456aa", "#7352eaff"]) {
      const c = parseHex(hex)!;
      expect(toHex(hsvToRgb(rgbToHsv(c), c.a)), hex).toBe(hex);
    }
  });
});
