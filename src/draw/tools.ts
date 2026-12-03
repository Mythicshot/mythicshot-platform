// The picture editor's tools (Plan 18c): all seventeen of the desktop's image tools, in its rail's
// groups and order, with its default keys (hotkeys.rs), each defined here once: how it makes its item
// (`makes`, which the page branches on, never the tool's name), the kind it makes, and the style it
// starts with (the desktop's default_style). Picture alone is still to come (`makes` null). Words
// (labels, hints) are the page's (src/image/words.ts); this is behaviour only.
import { MAX_PEN_POINTS, MIN_DRAG_SCREEN, clampPoint, defaultStyle, dragLength, mockupStyle, nextStepNumber, norm, squareFrom, type HideAs, type Item, type Kind, type Point, type Style } from "./model.ts";

export type ToolId =
  | "select"
  | "freehand"
  | "arrow"
  | "line"
  | "circle"
  | "group"
  | "cone"
  | "rect"
  | "ellipse"
  | "text"
  | "slice"
  | "bubble"
  | "step"
  | "picture"
  | "highlight"
  | "obfuscate"
  | "crop";

/**
 * How a tool makes its item. "box": a drag between two corners; "square": a drag of a square (a
 * circle); "line": a drag from one point to another; "bubble": a box, its tail below it, then its text;
 * "pen": a stroke as the pointer moves; "step": a click; "text": a click that opens the text box;
 * "crop": a drag of the frame to keep; "select": none.
 */
export type Makes = "select" | "box" | "square" | "line" | "bubble" | "pen" | "step" | "text" | "crop";

export type Tool = { id: ToolId; key: string; makes: Makes | null; kind: Kind | null; style: () => Style };

const t = (id: ToolId, key: string, makes: Makes | null, kind: Kind | null = null, style: () => Style = defaultStyle): Tool => ({ id, key, makes, kind, style });

/** The rail: groups in the desktop's order (the first has no heading), two buttons a row. */
export const RAIL: readonly { group: "draw" | "shapes" | "more" | null; tools: readonly Tool[] }[] = [
  { group: null, tools: [t("select", "V", "select")] },
  { group: "draw", tools: [t("freehand", "W", "pen", "freehand"), t("arrow", "A", "line", "arrow"), t("line", "L", "line", "line")] },
  {
    group: "shapes",
    tools: [
      t("circle", "O", "square", "circle", mockupStyle),
      t("group", "G", "box", "group", mockupStyle),
      t("cone", "C", "line", "cone", mockupStyle),
      t("rect", "R", "box", "rect"),
      t("ellipse", "E", "box", "ellipse"),
      t("text", "T", "text", "text"),
      t("slice", "U", "line", "slice", mockupStyle),
    ],
  },
  { group: "more", tools: [t("bubble", "S", "bubble", "bubble"), t("step", "N", "step", "step"), t("picture", "", null), t("highlight", "H", "box", "highlight"), t("obfuscate", "B", "box", "obfuscate"), t("crop", "K", "crop")] },
];

export const TOOLS: readonly Tool[] = RAIL.flatMap((g) => g.tools);

export const toolOf = (id: ToolId): Tool => TOOLS.find((x) => x.id === id)!;

/** Whether a tool works in this slice. */
export const isLive = (id: ToolId) => toolOf(id).makes !== null;

/** The working tool a key letter chooses (case ignored), or null. Dimmed tools take no key. */
export function toolForKey(key: string): ToolId | null {
  if (key.length !== 1) return null;
  const k = key.toUpperCase();
  const found = TOOLS.find((x) => x.key === k && x.makes !== null);
  return found === undefined ? null : found.id;
}

/** Whether a tool keeps a style of its own (the desktop's remember_style: every tool but Select and Crop). */
export const hasStyle = (id: ToolId) => {
  const m = toolOf(id).makes;
  return m !== null && m !== "select" && m !== "crop";
};

/** Each styled tool's starting style, remembered per tool from then on. */
export function startStyles(): Record<string, Style> {
  return Object.fromEntries(TOOLS.filter((x) => hasStyle(x.id)).map((x) => [x.id, x.style()]));
}

/** Whether a tool draws its item by a drag. */
const drags = (m: Makes | null) => m === "box" || m === "square" || m === "line" || m === "bubble" || m === "pen";

/**
 * What a press of the pointer with a tool other than Select does, as the desktop's (editor_ui.rs): a
 * drag with a drawing tool always makes a new item, even when it starts on one, and a drag with Crop
 * its frame; a click (no drag) on an item selects it and switches to Select, a click elsewhere makes
 * nothing; the Step tool's click always drops a step; the Text tool's click edits the text it is on
 * (a text, or a bubble), or starts a new one anywhere else; a drag with Step or Text does nothing.
 */
export function pressOutcome(tool: ToolId, dragged: boolean, hit: Item | null): "draw" | "crop" | "select" | "step" | "edit_text" | "new_text" | "none" {
  const makes = toolOf(tool).makes;
  if (drags(makes) || makes === "crop") return dragged ? (makes === "crop" ? "crop" : "draw") : hit !== null ? "select" : "none";
  if (makes === "step") return dragged ? "none" : "step";
  if (makes === "text") return dragged ? "none" : hit !== null && (hit.kind === "text" || hit.kind === "bubble") ? "edit_text" : "new_text";
  return "none";
}

/** The item a drag with a drawing tool starts at `a` (then grown by `dragTo`); null for any other tool. */
export function startDrag(tool: ToolId, a: Point, W: number, H: number, style: Style, id: number, hide: HideAs): Item | null {
  const def = toolOf(tool);
  const p = clampPoint(a, W, H);
  const s = { ...style };
  switch (def.makes) {
    case "box":
      if (def.kind === "obfuscate") return { id, kind: "obfuscate", x: p.x, y: p.y, w: 0, h: 0, mode: hide, style: s };
      return { id, kind: def.kind as "rect" | "ellipse" | "group" | "highlight", x: p.x, y: p.y, w: 0, h: 0, style: s };
    case "square":
      return { id, kind: "circle", x: p.x, y: p.y, w: 0, h: 0, style: s };
    case "line":
      return { id, kind: def.kind as "arrow" | "line" | "cone" | "slice", x1: p.x, y1: p.y, x2: p.x, y2: p.y, style: s };
    case "bubble":
      return { id, kind: "bubble", x: p.x, y: p.y, w: 0, h: 0, tx: p.x, ty: p.y + 30, text: "", style: s };
    case "pen":
      return { id, kind: "freehand", pts: [p.x, p.y], style: s };
    default:
      return null;
  }
}

/** Where a drag started, for the shapes whose box is made again from it at every move (a circle's square, a bubble's tail). */
export type DragStart = Point;

/**
 * The item being drawn with its far end or corner at `b`. A circle is the square of the longer side;
 * a bubble's tail starts a quarter across, below the box by half its height (at least 30, the
 * desktop's numbers); a pen stroke takes a point when the pointer moved 1.5 pixels or more (x plus y),
 * up to MAX_PEN_POINTS.
 */
export function dragTo(it: Item, start: DragStart, b: Point, W: number, H: number): Item {
  const p = clampPoint(b, W, H);
  switch (it.kind) {
    case "arrow":
    case "line":
    case "cone":
    case "slice":
      return { ...it, x2: p.x, y2: p.y };
    case "circle":
      return { ...it, ...squareFrom(start, p) };
    case "bubble": {
      const r = norm({ x: start.x, y: start.y, w: p.x - start.x, h: p.y - start.y });
      return { ...it, x: start.x, y: start.y, w: p.x - start.x, h: p.y - start.y, tx: r.x + r.w * 0.25, ty: r.y + r.h + Math.max(r.h * 0.5, 30) };
    }
    case "freehand": {
      const n = it.pts.length;
      if (n >= MAX_PEN_POINTS * 2) return it;
      if (Math.abs(it.pts[n - 2] - p.x) + Math.abs(it.pts[n - 1] - p.y) < 1.5) return it;
      return { ...it, pts: [...it.pts, p.x, p.y] };
    }
    case "text":
    case "step":
      return it;
    default:
      return { ...it, w: p.x - it.x, h: p.y - it.y };
  }
}

/** Whether a drag made its item: far enough (MIN_DRAG_SCREEN at this zoom), or for a pen stroke two points. */
export const drawnEnough = (it: Item, zoom: number) => dragLength(it) * zoom >= MIN_DRAG_SCREEN;

/** The step a click at `p` drops: the next number, in the Step tool's style. */
export function stepAt(items: readonly Item[], p: Point, style: Style, id: number): Item {
  return { id, kind: "step", x: p.x, y: p.y, n: nextStepNumber(items), style: { ...style } };
}

/** A text item at `p`; null for an empty text (it is dropped, as on the desktop). Trailing white space is cut. */
export function textAt(p: Point, text: string, style: Style, id: number): Item | null {
  const v = text.replace(/\s+$/, "");
  return v === "" ? null : { id, kind: "text", x: p.x, y: p.y, text: v, style: { ...style } };
}
