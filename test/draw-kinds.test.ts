// The picture engine's kinds and tools of slice 2 (Plan 18c: src/draw/kinds.ts, tools.ts, model.ts),
// each held to the desktop editor's rules (crates/editor lib.rs and render.rs, app editor_ui.rs): how
// each tool starts and grows its item, its starting style, its box, hit test, handles, move, resize,
// settle and emptiness, how it is drawn (through a recording stand-in of a canvas), the press rules,
// the pen's point rule and bound, and the crop that keeps items as objects.
import { describe, expect, it } from "vitest";
import { KINDS, TAIL, kindOf, type Painter } from "../src/draw/kinds.ts";
import {
  MAX_PEN_POINTS,
  SEE_THROUGH_RED,
  WHITE,
  YELLOW,
  bounds,
  conePoints,
  cropBy,
  defaultStyle,
  degenerate,
  handles,
  hasText,
  hidesSomething,
  hits,
  isFull,
  keepSquare,
  moved,
  resized,
  settled,
  fillStartOf,
  textAnchor,
  withText,
  slicePoints,
  squareFrom,
  type Item,
} from "../src/draw/model.ts";
import { dragTo, drawnEnough, hasStyle, pressOutcome, startDrag, startStyles, toolOf, toolsFor, type ToolId } from "../src/draw/tools.ts";

/** Every tool, Replace text included (offered or not in this release: its definition is kept). */
const TOOLS = toolsFor(true);
import type { WidthOf } from "../src/draw/text.ts";

const widthOf: WidthOf = (line, size) => line.length * size * 0.5;
const style = defaultStyle();

/** A drag with `tool` from a to b on an 800 x 500 picture, as the page makes it. */
function drawn(tool: ToolId, a: { x: number; y: number }, b: { x: number; y: number }, id = 1): Item {
  const start = startDrag(tool, a, 800, 500, toolOf(tool).style(), id, "pixelate")!;
  return settled(dragTo(start, a, b, 800, 500));
}

/** A canvas stand-in that records what is asked of it. */
function recorder() {
  const calls: unknown[][] = [];
  const g: Record<string, unknown> = { lineWidth: 1, lineCap: "", lineJoin: "", strokeStyle: "", fillStyle: "", font: "", textBaseline: "", textAlign: "" };
  for (const m of ["beginPath", "moveTo", "lineTo", "bezierCurveTo", "closePath", "arc", "ellipse", "rect", "fill", "stroke", "fillRect", "setLineDash", "fillText"]) {
    g[m] = (...args: unknown[]) => calls.push([m, ...args, m === "fill" || m === "fillRect" || m === "fillText" ? g.fillStyle : m === "stroke" ? g.strokeStyle : undefined]);
  }
  return { g: g as unknown as Painter, calls, names: () => calls.map((c) => c[0]) };
}

describe("every tool of the desktop but Picture, each in one place", () => {
  it("each working tool names how it makes its item, the kind it makes, and its own starting style (the desktop's default_style)", () => {
    const made = Object.fromEntries(TOOLS.map((t) => [t.id, [t.makes, t.kind]]));
    expect(made).toEqual({
      select: ["select", null],
      freehand: ["pen", "freehand"],
      arrow: ["line", "arrow"],
      line: ["line", "line"],
      circle: ["square", "circle"],
      group: ["box", "group"],
      cone: ["line", "cone"],
      rect: ["box", "rect"],
      ellipse: ["box", "ellipse"],
      text: ["text", "text"],
      slice: ["line", "slice"],
      bubble: ["bubble", "bubble"],
      step: ["step", "step"],
      picture: [null, null],
      highlight: ["box", "highlight"],
      obfuscate: ["box", "obfuscate"],
      crop: ["crop", null],
      erase: ["box", "erase"],
      retext: ["read", "retext"],
    });
    // The mockup shapes: a white outline over red at alpha 110, no shadow; every other tool the desktop's red, no fill, 3 px, 20, shadow on.
    const styles = startStyles(TOOLS);
    for (const id of ["circle", "group", "cone", "slice"]) expect(styles[id], id).toEqual({ stroke: WHITE, fill: SEE_THROUGH_RED, width: 3, size: 20, shadow: false });
    expect(SEE_THROUGH_RED).toBe("#e5484d6e");
    for (const id of ["freehand", "arrow", "line", "rect", "ellipse", "text", "bubble", "step", "highlight", "obfuscate"]) expect(styles[id], id).toEqual(style);
    // Every tool but Select and Crop keeps its own style; each starts as its own copy.
    expect(TOOLS.filter((t) => t.makes !== null && !hasStyle(t.id)).map((t) => t.id)).toEqual(["select", "crop"]);
    expect(styles.circle).not.toBe(styles.group);
    // Every kind is defined, and every working tool's kind has a definition.
    for (const t of TOOLS) if (t.kind !== null) expect(KINDS[t.kind], t.id).toBeDefined();
  });
});

describe("Line, Ellipse and Group", () => {
  it("a line: its two ends as handles, hit near its segment, round caps (selected, it shows the outline as every item)", () => {
    const l = drawn("line", { x: 10, y: 10 }, { x: 110, y: 10 });
    expect(l).toMatchObject({ kind: "line", x1: 10, y1: 10, x2: 110, y2: 10 });
    expect(handles(l)).toEqual([{ x: 10, y: 10 }, { x: 110, y: 10 }]);
    expect([hits(l, { x: 60, y: 17 }, 6, widthOf), hits(l, { x: 60, y: 18 }, 6, widthOf)]).toEqual([true, false]);
    expect(resized(l, 1, { x: 50, y: 60 })).toMatchObject({ x2: 50, y2: 60 });
    expect(degenerate({ ...l, x2: 10, y2: 10 } as Item)).toBe(true);
    const r = recorder();
    kindOf(l).draw(r.g, l, widthOf, null);
    expect(r.names()).toEqual(["setLineDash", "beginPath", "moveTo", "lineTo", "stroke"]);
  });

  it("an ellipse in its box, eight handles, hit anywhere in its box, filled then outlined", () => {
    const e = drawn("ellipse", { x: 100, y: 100 }, { x: 20, y: 40 });
    expect(e).toMatchObject({ kind: "ellipse", x: 20, y: 40, w: 80, h: 60 });
    expect(handles(e)).toHaveLength(8);
    expect(hits(e, { x: 60, y: 70 }, 6, widthOf)).toBe(true);
    const r = recorder();
    kindOf(e).draw(r.g, { ...e, style: { ...style, fill: WHITE } } as Item, widthOf, null);
    expect(r.calls.find((c) => c[0] === "ellipse")!.slice(1, 5)).toEqual([60, 70, 40, 30]);
    expect(r.names().slice(-2)).toEqual(["fill", "stroke"]);
  });

  it("a group: a dashed outline of three line widths and gaps of 0.7 of that, its see-through fill, hit anywhere in its box", () => {
    const g = drawn("group", { x: 0, y: 0 }, { x: 100, y: 50 });
    expect(g.style).toEqual({ stroke: WHITE, fill: SEE_THROUGH_RED, width: 3, size: 20, shadow: false });
    expect(hits(g, { x: 50, y: 25 }, 6, widthOf)).toBe(true);
    const r = recorder();
    kindOf(g).draw(r.g, g, widthOf, null);
    expect(r.calls.filter((c) => c[0] === "setLineDash").map((c) => c[1])).toEqual([[], [9, 9 * 0.7], []]);
    expect(r.calls.find((c) => c[0] === "fill")!.at(-1)).toBe(SEE_THROUGH_RED);
  });
});

describe("Circle, Cone and Slice", () => {
  it("a circle is the square of the longer side of the drag, and stays round when resized from a corner or a side", () => {
    const c = drawn("circle", { x: 100, y: 100 }, { x: 160, y: 120 });
    expect(c).toMatchObject({ kind: "circle", x: 100, y: 100, w: 60, h: 60 });
    expect(squareFrom({ x: 100, y: 100 }, { x: 40, y: 130 })).toEqual({ x: 40, y: 100, w: 60, h: 60 });
    const corner = resized(c, 4, { x: 200, y: 140 }) as Item & { w: number; h: number };
    expect([corner.w, corner.h]).toEqual([100, 100]);
    const side = resized(c, 3, { x: 130, y: 0 }) as Item & { w: number; h: number };
    expect([side.w, side.h]).toEqual([30, 30]);
    expect(keepSquare({ x: 0, y: 0, w: 50, h: 20 }, 0)).toEqual({ x: 0, y: -30, w: 50, h: 50 });
    const r = recorder();
    kindOf(c).draw(r.g, c, widthOf, null);
    expect(r.calls.find((c2) => c2[0] === "arc")!.slice(1, 4)).toEqual([130, 130, 30]);
  });

  it("a cone opens 45 degrees from its point to the middle of its wide end; its two ends are its handles, its box its points'", () => {
    const k = drawn("cone", { x: 100, y: 100 }, { x: 200, y: 100 });
    const ps = conePoints({ x: 100, y: 100 }, { x: 200, y: 100 });
    const half = 100 * Math.tan(Math.PI / 8);
    expect(ps.map((p) => [p.x, Math.round(p.y * 1000) / 1000])).toEqual([[100, 100], [200, Math.round((100 + half) * 1000) / 1000], [200, Math.round((100 - half) * 1000) / 1000]]);
    expect(handles(k)).toEqual([{ x: 100, y: 100 }, { x: 200, y: 100 }]);
    expect(bounds(k, widthOf).h).toBeCloseTo(2 * half, 6);
    const r = recorder();
    kindOf(k).draw(r.g, k, widthOf, null);
    expect(r.names().filter((n) => n === "lineTo")).toHaveLength(2);
  });

  it("a slice's wide end is an arc of 24 steps; moved by its ends together", () => {
    const s = drawn("slice", { x: 0, y: 0 }, { x: 100, y: 0 });
    expect(slicePoints({ x: 0, y: 0 }, { x: 100, y: 0 })).toHaveLength(26);
    expect(moved(s, 5, 5)).toMatchObject({ x1: 5, y1: 5, x2: 105, y2: 5 });
    const r = recorder();
    kindOf(s).draw(r.g, s, widthOf, null);
    expect(r.names().filter((n) => n === "lineTo")).toHaveLength(25);
  });
});

describe("Pen (freehand)", () => {
  it("takes a point when the pointer moved 1.5 pixels or more, has no handles, is hit near any of its segments, and is made by two points", () => {
    let p = startDrag("freehand", { x: 10, y: 10 }, 800, 500, style, 1, "pixelate")!;
    expect(drawnEnough(p, { x: 10, y: 10 }, { x: 10, y: 10 }, 1)).toBe(false);
    p = dragTo(p, { x: 10, y: 10 }, { x: 11, y: 10.4 }, 800, 500);
    expect((p as Item & { pts: number[] }).pts).toEqual([10, 10]);
    p = dragTo(p, { x: 10, y: 10 }, { x: 11, y: 10.5 }, 800, 500);
    p = dragTo(p, { x: 10, y: 10 }, { x: 40, y: 10.5 }, 800, 500);
    expect((p as Item & { pts: number[] }).pts).toEqual([10, 10, 11, 10.5, 40, 10.5]);
    expect([drawnEnough(p, { x: 10, y: 10 }, { x: 40, y: 10.5 }, 1), degenerate(p)]).toEqual([true, false]);
    expect(handles(p)).toEqual([]);
    expect([hits(p, { x: 25, y: 16 }, 6, widthOf), hits(p, { x: 25, y: 19 }, 6, widthOf)]).toEqual([true, false]);
    expect(bounds(p, widthOf)).toEqual({ x: 10, y: 10, w: 30, h: 0.5 });
    expect(moved(p, 1, 2)).toMatchObject({ pts: [11, 12, 12, 12.5, 41, 12.5] });
  });

  it("a shaky click draws nothing: the stroke counts only once the pointer travelled the least drag in screen pixels from where it was pressed", () => {
    let p = startDrag("freehand", { x: 10, y: 10 }, 800, 500, style, 1, "pixelate")!;
    // Two points 2 picture pixels apart: at 100% under the least drag (4), at 200% (4 screen pixels) enough.
    p = dragTo(p, { x: 10, y: 10 }, { x: 12, y: 10 }, 800, 500);
    p = dragTo(p, { x: 10, y: 10 }, { x: 10, y: 10 }, 800, 500);
    expect((p as Item & { pts: number[] }).pts).toEqual([10, 10, 12, 10, 10, 10]);
    // Where the pointer was let go does not matter: back at the start, it still travelled 2 pixels.
    expect([drawnEnough(p, { x: 10, y: 10 }, { x: 10, y: 10 }, 1), drawnEnough(p, { x: 10, y: 10 }, { x: 10, y: 10 }, 2)]).toEqual([false, true]);
  });

  it("a circle's least drag is measured on the drag itself, not on its square", () => {
    const c = startDrag("circle", { x: 10, y: 10 }, 800, 500, style, 1, "pixelate")!;
    // A drag of 3 across and 0 down: its square is 3 x 3 (6, x plus y), the drag itself 3, under the least drag.
    const grown = dragTo(c, { x: 10, y: 10 }, { x: 13, y: 10 }, 800, 500);
    expect(grown).toMatchObject({ w: 3, h: 3 });
    expect(drawnEnough(grown, { x: 10, y: 10 }, { x: 13, y: 10 }, 1)).toBe(false);
    expect(drawnEnough(grown, { x: 10, y: 10 }, { x: 14, y: 10 }, 1)).toBe(true);
  });

  it(`keeps at most ${MAX_PEN_POINTS} points: a longer stroke stops growing, so an undo step stays bounded`, () => {
    let p = startDrag("freehand", { x: 0, y: 0 }, 100_000, 100_000, style, 1, "pixelate")!;
    for (let i = 1; i < MAX_PEN_POINTS + 500; i++) p = dragTo(p, { x: 0, y: 0 }, { x: i * 2, y: 0 }, 100_000, 100_000);
    expect((p as Item & { pts: number[] }).pts.length).toBe(MAX_PEN_POINTS * 2);
    expect(isFull(p)).toBe(true);
  });

  it("tests a long stroke's box before its segments: a point far from it is a miss without walking the stroke", () => {
    const pts: number[] = [];
    for (let i = 0; i < 2000; i++) pts.push(i, (i % 2) * 3);
    const p: Item = { id: 1, kind: "freehand", pts, style };
    expect([hits(p, { x: 1000, y: 100 }, 6, widthOf), hits(p, { x: 1000, y: 1 }, 6, widthOf)]).toEqual([false, true]);
  });
});

describe("Highlight", () => {
  it("is multiplied over what is under it in its fill colour, yellow without one; no outline and never a shadow", () => {
    const h = drawn("highlight", { x: 10, y: 10 }, { x: 110, y: 40 });
    expect(kindOf(h).layer).toBe("multiply");
    const r = recorder();
    kindOf(h).draw(r.g, h, widthOf, null);
    expect(r.calls).toEqual([["fillRect", 10, 10, 100, 30, YELLOW]]);
    const pink = recorder();
    kindOf(h).draw(pink.g, { ...h, style: { ...h.style, fill: "#ff80c0ff" } } as Item, widthOf, null);
    expect(pink.calls[0].at(-1)).toBe("#ff80c0ff");
    expect(YELLOW).toBe("#ffe600ff");
    expect(hidesSomething([h])).toBe(false);
  });
});

describe("Bubble", () => {
  it("is dragged as a box with its tail a quarter across and below it by half its height, at least 30; its tail is a ninth handle", () => {
    const b = drawn("bubble", { x: 100, y: 100 }, { x: 300, y: 140 }) as Item & { tx: number; ty: number; text: string };
    expect(b).toMatchObject({ kind: "bubble", x: 100, y: 100, w: 200, h: 40, tx: 150, ty: 170, text: "" });
    const tall = drawn("bubble", { x: 0, y: 0 }, { x: 100, y: 200 }) as Item & { ty: number };
    expect(tall.ty).toBe(300);
    expect(handles(b)).toHaveLength(9);
    expect(handles(b)[TAIL]).toEqual({ x: 150, y: 170 });
    expect(resized(b, TAIL, { x: 50, y: 50 })).toMatchObject({ tx: 50, ty: 50, x: 100, w: 200 });
    expect(moved(b, 10, 0)).toMatchObject({ x: 110, tx: 160 });
    // Its box takes in its tail; its text is typed in the text box.
    expect(bounds(b, widthOf)).toEqual({ x: 100, y: 100, w: 200, h: 70 });
    expect([hasText(b), hasText(drawn("rect", { x: 0, y: 0 }, { x: 9, y: 9 }))]).toEqual([true, false]);
  });

  it("is drawn white without a fill, its tail outlined on its two outer edges only, its text wrapped inside; a shadow has no text", () => {
    const b = { ...drawn("bubble", { x: 0, y: 0 }, { x: 200, y: 80 }), text: "one two three four five six" } as Item;
    const r = recorder();
    kindOf(b).draw(r.g, b, widthOf, null);
    expect(r.calls.filter((c) => c[0] === "fill").map((c) => c.at(-1))).toEqual([WHITE, WHITE]);
    expect(r.calls.filter((c) => c[0] === "stroke")).toHaveLength(3);
    const lines = r.calls.filter((c) => c[0] === "fillText").map((c) => c[1]);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(" ")).toBe("one two three four five six");
    const shadow = recorder();
    kindOf(b).draw(shadow.g, b, widthOf, "#000000ff");
    expect(shadow.calls.some((c) => c[0] === "fillText")).toBe(false);
  });
});

describe("the press rules of every tool", () => {
  it("a drag with any drawing tool draws, a click on an item selects; Crop drags its frame; Text edits a text or a bubble", () => {
    const filled = drawn("rect", { x: 0, y: 0 }, { x: 100, y: 100 });
    const bubble = drawn("bubble", { x: 0, y: 0 }, { x: 100, y: 50 });
    for (const t of ["freehand", "line", "circle", "group", "cone", "ellipse", "slice", "bubble", "highlight"] as ToolId[]) {
      expect([pressOutcome(t, true, filled), pressOutcome(t, false, filled), pressOutcome(t, false, null)], t).toEqual(["draw", "select", "none"]);
    }
    expect([pressOutcome("crop", true, filled), pressOutcome("crop", false, filled), pressOutcome("crop", false, null)]).toEqual(["crop", "select", "none"]);
    // A click with Text on a bubble starts a new text, as on the desktop; only a text is edited by a click (a double-click edits either).
    const plain: Item = { id: 9, kind: "text", x: 0, y: 0, text: "Hi", style };
    expect([pressOutcome("text", false, bubble), pressOutcome("text", false, filled), pressOutcome("text", false, plain)]).toEqual(["new_text", "new_text", "edit_text"]);
  });
});

describe("crop, keeping every item an object", () => {
  it("cuts the picture to the frame, rounded and held to it; every item moves by the frame's corner; a frame of two pixels or less is nothing", () => {
    const full = { x: 0, y: 0, w: 800, h: 500 };
    const c = cropBy(full, { x: 100.4, y: 49.6, w: 300.2, h: 200 }, 800, 500)!;
    // Each edge rounded on its own, as the desktop does: 100.4 to 100 and 400.6 to 401.
    expect(c).toEqual({ crop: { x: 100, y: 50, w: 301, h: 200 }, dx: -100, dy: -50 });
    // A second crop is of the picture shown, in the loaded picture's pixels.
    expect(cropBy(c.crop, { x: 10, y: 10, w: 50, h: 50 }, 301, 200)).toEqual({ crop: { x: 110, y: 60, w: 50, h: 50 }, dx: -10, dy: -10 });
    // Held to the picture, from any corner.
    expect(cropBy(full, { x: 900, y: 600, w: -200, h: -200 }, 800, 500)).toEqual({ crop: { x: 700, y: 400, w: 100, h: 100 }, dx: -700, dy: -400 });
    expect(cropBy(full, { x: 10, y: 10, w: 1.4, h: 100 }, 800, 500)).toBeNull();
    // Items keep their place on the picture: an item moved by the crop's offset.
    const r = drawn("rect", { x: 150, y: 100 }, { x: 250, y: 150 });
    expect(moved(r, c.dx, c.dy)).toMatchObject({ x: 50, y: 50, w: 100, h: 50 });
  });
});

describe("Text in items, and where Fill starts", () => {
  it("keeps a bubble's box when its text is emptied, removes an emptied text, and keeps text as typed with its trailing spaces", () => {
    const b: Item = { id: 1, kind: "bubble", x: 40, y: 30, w: -20, h: 10, tx: 25, ty: 60, text: "Hi", style };
    const t: Item = { id: 2, kind: "text", x: 5, y: 6, text: "Hi", style };
    expect(withText(b, "")).toMatchObject({ kind: "bubble", text: "", x: 40, w: -20 });
    expect(withText(t, "  ")).toBeNull();
    expect(withText(b, "Hi  ")).toMatchObject({ text: "Hi  " });
    expect(withText(t, "Hi  ")).toMatchObject({ text: "Hi  " });
    // A bubble's text box opens at its box's top left, a text's at its own place.
    expect([textAnchor(b), textAnchor(t), textAnchor({ id: 3, kind: "rect", x: 0, y: 0, w: 1, h: 1, style })]).toEqual([{ x: 20, y: 30 }, { x: 5, y: 6 }, null]);
  });

  it("starts Fill from white, a highlight's yellow, and the mockup shapes' see-through red", () => {
    expect([fillStartOf("rect"), fillStartOf("ellipse"), fillStartOf("bubble"), fillStartOf("highlight")]).toEqual([WHITE, WHITE, WHITE, YELLOW]);
    expect([fillStartOf("circle"), fillStartOf("group"), fillStartOf("cone"), fillStartOf("slice")]).toEqual([SEE_THROUGH_RED, SEE_THROUGH_RED, SEE_THROUGH_RED, SEE_THROUGH_RED]);
  });
});
