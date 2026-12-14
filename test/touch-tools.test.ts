// The touch-up tools in the picture engine (Plan 21: src/draw/kinds.ts, tools.ts, model.ts and
// retext.ts): the Erase object (a box, refilled where it lands, whole pixels only), the Replace text
// object (its erased area stays, its new text moves; its size and weight guessed from the old text's
// cap height and stroke exactly as the engine guesses them, for every typeface; its new text keeping
// the old text's left edge, centre or right edge), and the tools that make them. Pure: no canvas.
import { describe, expect, it } from "vitest";
import { KINDS, kindOf, type Painter } from "../src/draw/kinds.ts";
import { bounds, defaultStyle, hidesSomething, hits, handles, itemAt, pickAt, moved, movedWithin, resized, settled, touchesUp, type Item, type RetextItem } from "../src/draw/model.ts";
import { FAMILY, RETEXT_SIZE_RANGE, guessBold, guessSize, layoutRetext, readingFor, typedRetext, withTypeface, retextFont, retextFrom, retextState, sameShown, shownRange, sizeFromShown, sizeShown, type Measure } from "../src/draw/retext.ts";
import { fontPx } from "../src/draw/text.ts";
import { TOUCH_WORDS, readingLine, refusalLine } from "../src/image/words.ts";
import { dragTo, pressOutcome, startDrag, startStyles, toolOf, toolsFor } from "../src/draw/tools.ts";

/** Every tool, Replace text included: its definition is kept for when it is offered again. */
const TOOLS = toolsFor(true);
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
  tall: true,
  sizeIfLowercase: 18,
  boldIfLowercase: false,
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
    const styles = startStyles(TOOLS);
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
    expect(r.est).toEqual({ left: 98, right: 175, baseline: 66, cap: 14, strokeQ: 6000, tall: true });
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

describe("the state Replace text's new text is drawn and measured in (F1)", () => {
  /** A canvas context stand-in with every text setting, recording the settings at each fillText. */
  function textCtx() {
    const seen: Record<string, unknown>[] = [];
    const g: Record<string, unknown> = { font: "", fillStyle: "", textAlign: "start", textBaseline: "top", fontKerning: "auto", letterSpacing: "3px", wordSpacing: "2px", direction: "rtl", fontStretch: "condensed", fontVariantCaps: "small-caps", textRendering: "optimizeSpeed", lineWidth: 1, lineCap: "", lineJoin: "", strokeStyle: "" };
    const keys = ["font", "textAlign", "textBaseline", "fontKerning", "letterSpacing", "wordSpacing", "direction", "fontStretch", "fontVariantCaps", "textRendering"];
    for (const m of ["beginPath", "moveTo", "lineTo", "closePath", "rect", "fill", "stroke", "fillRect", "setLineDash"]) g[m] = () => {};
    g.fillText = () => seen.push(Object.fromEntries(keys.map((k) => [k, g[k]])));
    return { g, seen };
  }
  const placed = layoutRetext({ ...retextFrom(found(), { x: 100, y: 50, w: 70, h: 24 }, "lines", "left", 1, style, measure), text: "Total" }, measure);
  const WANT = { textAlign: "left", textBaseline: "alphabetic", fontKerning: "normal", letterSpacing: "0px", wordSpacing: "0px", direction: "ltr", fontStretch: "normal", fontVariantCaps: "normal", textRendering: "auto" };

  it("sets every setting that changes text, the same whatever was drawn before it (an annotation's text sets kerning off)", () => {
    const { g, seen } = textCtx();
    const text: Item = { id: 9, kind: "text", x: 5, y: 5, text: "Hi", style };
    kindOf(text).draw(g as unknown as Painter, text, () => 10, null);
    kindOf(placed).draw(g as unknown as Painter, placed, () => 10, null);
    const fresh = textCtx();
    kindOf(placed).draw(fresh.g as unknown as Painter, placed, () => 10, null);
    expect(seen[1]).toEqual({ font: retextFont(placed), ...WANT });
    expect(fresh.seen[0]).toEqual(seen[1]);
    // And an annotation's text after it is drawn as it always was (its own settings, kerning off).
    kindOf(text).draw(g as unknown as Painter, text, () => 10, null);
    expect(seen[2].fontKerning).toBe("none");
  });

  it("the page measures in exactly that state", () => {
    const { g } = textCtx();
    retextState(g as never, retextFont(placed));
    expect(Object.fromEntries(Object.keys(WANT).map((k) => [k, g[k]]))).toEqual(WANT);
    expect(g.font).toBe(retextFont(placed));
  });
});

describe("clicks", () => {
  it("an annotation is hit before a touch-up, whatever their order (a touch-up is painted under every annotation)", () => {
    const arrow: Item = { id: 1, kind: "arrow", x1: 10, y1: 30, x2: 90, y2: 30, style };
    const e: Item = { id: 2, kind: "erase", x: 0, y: 0, w: 100, h: 60, mode: "lines", style };
    expect(itemAt([arrow, e], { x: 50, y: 30 }, 2, () => 0)?.id).toBe(1);
    expect(itemAt([e, arrow], { x: 50, y: 30 }, 2, () => 0)?.id).toBe(1);
    expect(itemAt([arrow, e], { x: 50, y: 50 }, 2, () => 0)?.id).toBe(2);
  });
});

describe("the status lines for a refusal (the page's mapping)", () => {
  it("a reading: a failure, too small, too large, and every other reason (known or not) as no text", () => {
    expect([readingLine(null), readingLine("small"), readingLine("large")]).toEqual([TOUCH_WORDS.readFailed, TOUCH_WORDS.bigger, TOUCH_WORDS.retextLarge]);
    for (const r of ["busy", "flat", "low-contrast", "not-text", "lines", "shape", "invalid", "no-surroundings", "a-reason-added-later"]) expect(readingLine(r), r).toBe(TOUCH_WORDS.noText);
  });

  it("a fill: too small, outside, too large alone or with a neighbour, and Replace text's own line for size", () => {
    expect([refusalLine("invalid", false), refusalLine("outside", false), refusalLine("large", false), refusalLine("joint", false), refusalLine("large", true), refusalLine("joint", true)]).toEqual([TOUCH_WORDS.bigger, TOUCH_WORDS.outside, TOUCH_WORDS.tooLarge, TOUCH_WORDS.joint, TOUCH_WORDS.retextLarge, TOUCH_WORDS.joint]);
    expect(TOUCH_WORDS.joint).toBe("That area and the touch-up next to it are too large to fill together. Use a smaller box, or one further away.");
    expect(TOUCH_WORDS.retextLarge).toBe("That box is too large. Drag closer around the words.");
    expect(TOUCH_WORDS.readFailed).toBe("The text could not be read. Drag the box again.");
    expect(TOUCH_WORDS.finishing).toBe("Finishing the touch-ups before saving…");
  });
});

describe("a touch-up under a box annotation (round 2, minor 1)", () => {
  const e: Item = { id: 9, kind: "erase", x: 20, y: 20, w: 60, h: 40, mode: "lines", style };
  it("an unfilled box annotation over it counts only near its outline; a filled one keeps its whole box; without a touch-up, nothing changes", () => {
    for (const kind of ["ellipse", "circle", "group"] as const) {
      const over: Item = { id: 1, kind, x: 0, y: 0, w: 100, h: 80, style } as Item;
      expect(itemAt([e, over], { x: 50, y: 40 }, 2, () => 0)?.id, kind).toBe(9);
      expect(itemAt([e, over], { x: 1, y: 40 }, 2, () => 0)?.id, kind).toBe(1);
      expect(itemAt([e, { ...over, style: { ...style, fill: "#ffffffff" } } as Item], { x: 50, y: 40 }, 2, () => 0)?.id, kind).toBe(1);
      expect(itemAt([over], { x: 50, y: 40 }, 2, () => 0)?.id, kind).toBe(1);
    }
    // A highlight and an area to hide paint their inside: they are not open (round 3).
    for (const kind of ["highlight", "obfuscate"] as const) {
      const over = { id: 1, kind, x: 0, y: 0, w: 100, h: 80, mode: "blur", style } as Item;
      expect(itemAt([e, over], { x: 50, y: 40 }, 2, () => 0)?.id, kind).toBe(1);
    }
    // Annotations among themselves: unchanged (an ellipse over an arrow still takes its whole box).
    const arrow: Item = { id: 2, kind: "arrow", x1: 10, y1: 40, x2: 90, y2: 40, style };
    expect(itemAt([arrow, { id: 1, kind: "ellipse", x: 0, y: 0, w: 100, h: 80, style } as Item], { x: 50, y: 40 }, 2, () => 0)?.id).toBe(1);
  });
});

describe("Replace text's size in the size control (round 2, minor 8)", () => {
  it("reads in the annotation size's own unit and mapping: the same number means the same text height as for Text", () => {
    for (const v of [10, 12, 20, 96]) expect(sizeFromShown(v)).toBeCloseTo(fontPx(v), 10);
    for (const px of [6, 18, 400]) expect(sizeFromShown(sizeShown(px))).toBeCloseTo(px, 10);
    expect(RETEXT_SIZE_RANGE).toEqual({ min: 6, max: 400 });
  });
});

describe("the drawn outline, and the selected item (round 3, minor 1)", () => {
  const e: Item = { id: 9, kind: "erase", x: 0, y: 0, w: 100, h: 80, mode: "lines", style };
  it("an unfilled ellipse or circle over a touch-up counts near the outline it draws, not its box's edge", () => {
    const ellipse: Item = { id: 1, kind: "ellipse", x: 0, y: 0, w: 100, h: 80, style };
    // The box's corner is far from the ellipse: the touch-up under it is hit.
    expect(itemAt([e, ellipse], { x: 2, y: 2 }, 2, () => 0)?.id).toBe(9);
    expect(itemAt([e, ellipse], { x: 50, y: 1 }, 2, () => 0)?.id).toBe(1);
    expect(itemAt([e, ellipse], { x: 1, y: 40 }, 2, () => 0)?.id).toBe(1);
    // A circle draws the circle inscribed in its box (here radius 40 about 50, 40).
    const circle: Item = { id: 2, kind: "circle", x: 0, y: 0, w: 100, h: 80, style };
    expect(itemAt([e, circle], { x: 2, y: 40 }, 2, () => 0)?.id).toBe(9);
    expect(itemAt([e, circle], { x: 11, y: 40 }, 2, () => 0)?.id).toBe(2);
    expect(itemAt([e, circle], { x: 50, y: 40 }, 2, () => 0)?.id).toBe(9);
  });

  it("with Select, the item already selected is grabbed where it is hit, never a touch-up under it", () => {
    const rect: Item = { id: 3, kind: "ellipse", x: 0, y: 0, w: 100, h: 80, style };
    expect(pickAt([e, rect], 3, { x: 50, y: 40 }, 2, () => 0)?.id).toBe(3);
    expect(pickAt([e, rect], null, { x: 50, y: 40 }, 2, () => 0)?.id).toBe(9);
    expect(pickAt([e, rect], 3, { x: 500, y: 400 }, 2, () => 0)).toBeNull();
  });
});

describe("the size control's shown values (round 3, minor 2)", () => {
  it("a value left as shown changes nothing; the shown range never maps outside 6 to 400 pixels", () => {
    expect(sameShown(sizeShown(18), Number(sizeShown(18).toFixed(1)))).toBe(true);
    expect(sameShown(20.2, 20.3)).toBe(false);
    const r = shownRange();
    expect(sizeFromShown(r.min)).toBeGreaterThanOrEqual(6);
    expect(sizeFromShown(r.max)).toBeLessThanOrEqual(400);
    expect(sizeFromShown(r.min - 0.1)).toBeLessThan(6);
    expect(sizeFromShown(r.max + 0.1)).toBeGreaterThan(400);
  });

  it("a reading over a touch-up has its own line", () => {
    expect(readingLine("covered")).toBe("That box is over a touch-up. Drag beside it, or double-click a replaced text to change it.");
  });
});

describe("which reading of the old text new text takes (engine merge: tall and the lowercase reading)", () => {
  it("with a tall letter seen, always the capitals' reading; with none, the typed text decides", () => {
    const table: [string, boolean, "caps" | "lower"][] = [
      ["save", false, "lower"], ["menu bar", false, "lower"], ["table", false, "lower"], ["jog", false, "lower"],
      ["Save", false, "caps"], ["$20", false, "caps"], ["240", false, "caps"], ["a1", false, "caps"], ["", false, "caps"], ["   ", false, "caps"], ["...", false, "caps"], ["it's", false, "caps"],
      ["save", true, "caps"], ["", true, "caps"], ["$20", true, "caps"],
    ];
    for (const [text, tall, want] of table) expect(readingFor(text, tall), JSON.stringify([text, tall])).toBe(want);
  });

  const lowerReading = found({ capHeight: 9, strokeQ: 5000, tall: false, sizeIfLowercase: 18, boldIfLowercase: false, ink: { left: 104, right: 160, top: 57, baseline: 66, bottom: 69 } });
  const base = retextFrom(lowerReading, { x: 100, y: 50, w: 70, h: 24 }, "lines", "left", 1, style, measure);

  it("typing switches the guesses live, only for what the person has not set by hand", () => {
    expect([base.style.size, base.bold]).toEqual([guessSize(9, "interface"), guessBold(5000, 9, "interface")]);
    const lower = typedRetext(base, "save", measure);
    expect([lower.style.size, lower.bold]).toEqual([guessSize(9, "interface", true), guessBold(5000, 9, "interface", true)]);
    expect(lower.style.size).toBe(18);
    const digits = typedRetext(lower, "$20", measure);
    expect(digits.style.size).toBe(guessSize(9, "interface"));
    // A size and a weight set by hand are never changed by typing.
    const hand = { ...base, sizeSet: true, boldSet: true, bold: true, style: { ...base.style, size: 31 } };
    const typed = typedRetext(hand, "save", measure);
    expect([typed.style.size, typed.bold]).toEqual([31, true]);
    // With a tall letter seen, typing changes nothing of the guesses.
    const tallOne = retextFrom(found(), { x: 100, y: 50, w: 70, h: 24 }, "lines", "left", 1, style, measure);
    expect(typedRetext(tallOne, "save", measure).style.size).toBe(tallOne.style.size);
  });

  it("a new typeface guesses again with the reading the typed text takes", () => {
    const lower = typedRetext(base, "save", measure);
    const mono = withTypeface(lower, "mono", measure);
    expect([mono.style.size, mono.bold]).toEqual([guessSize(9, "mono", true), guessBold(5000, 9, "mono", true)]);
    expect(withTypeface(typedRetext(base, "$20", measure), "mono", measure).style.size).toBe(guessSize(9, "mono"));
  });

  it("the new text sits on the old baseline with either reading; the lowercase reading's letters are taller than the old ink", () => {
    for (const text of ["save", "$20"]) {
      const t = typedRetext(base, text, measure);
      expect(t.at.y, text).toBe(lowerReading.ink.baseline);
      expect(t.ink.y + t.ink.h, text).toBeGreaterThanOrEqual(lowerReading.ink.baseline);
    }
    const lower = typedRetext(base, "save", measure);
    // A capital at the lowercase reading's size stands above the old ink's top (the old ink was x-height high).
    expect((lower.style.size * 772) / 1000).toBeGreaterThan(lowerReading.ink.baseline - lowerReading.ink.top);
  });

  it("the engine's new refusal, frame, and any other reason read as no text found", () => {
    expect(readingLine("frame")).toBe(TOUCH_WORDS.noText);
  });
});
