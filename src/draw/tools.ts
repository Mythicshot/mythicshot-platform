// The picture editor's tools (Plan 18c): all seventeen of the desktop's image tools, in its rail's
// groups and order, with its default keys (hotkeys.rs), each defined here once: how it makes its item
// (`makes`, which the page branches on, never the tool's name), the kind it makes, and the style it
// starts with (the desktop's default_style). Picture alone is still to come (`makes` null). Words
// (labels, hints) are the page's (src/image/words.ts); this is behaviour only.
import { kindOf } from "./kinds.ts";
import { MIN_DRAG_SCREEN, clampPoint, defaultStyle, dragLength, mockupStyle, nextStepNumber, type FillMode, type HideAs, type Item, type Kind, type Point, type Style } from "./model.ts";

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
  | "crop"
  | "erase"
  | "retext";

/**
 * How a tool makes its item. "box": a drag between two corners; "square": a drag of a square (a
 * circle); "line": a drag from one point to another; "bubble": a box, its tail below it, then its text;
 * "pen": a stroke as the pointer moves; "step": a click; "text": a click that opens the text box;
 * "crop": a drag of the frame to keep; "read": a drag of a frame whose old text is read when it is let go
 * (Replace text, Plan 21); "select": none.
 */
export type Makes = "select" | "box" | "square" | "line" | "bubble" | "pen" | "step" | "text" | "crop" | "read";

export type Tool = { id: ToolId; key: string; makes: Makes | null; kind: Kind | null; style: () => Style };

const t = (id: ToolId, key: string, makes: Makes | null, kind: Kind | null = null, style: () => Style = defaultStyle): Tool => ({ id, key, makes, kind, style });

/** The touch-up tools' style: no shadow (a touch-up is part of the picture); Replace text's colour and size are guessed per object. */
const touchStyle = (): Style => ({ ...defaultStyle(), shadow: false });

/** Whether Replace text is offered: the one switch, in src/draw/features.ts. */
export { REPLACE_TEXT_OFFERED } from "./features.ts";
import { REPLACE_TEXT_OFFERED } from "./features.ts";

type Rail = readonly { group: "draw" | "shapes" | "more" | "touch" | null; tools: readonly Tool[] }[];

/**
 * The rail: groups in the desktop's order (the first has no heading), two buttons a row; then the touch-up
 * tools (Plan 21, decisions 1 to 3): a group of their own last, Erase (X), and Replace text (I) beside it
 * when it is offered.
 */
export function railFor(replaceText: boolean): Rail {
  return ALL_RAIL.map((g) => (g.group === "touch" && !replaceText ? { ...g, tools: g.tools.filter((x) => x.id !== "retext") } : g));
}

const ALL_RAIL: Rail = [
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
  { group: "touch", tools: [t("erase", "X", "box", "erase", touchStyle), t("retext", "I", "read", "retext", touchStyle)] },
];

/** The rail of this release. */
export const RAIL: Rail = railFor(REPLACE_TEXT_OFFERED);

/** The tools of a rail, in its order. */
export const toolsFor = (replaceText: boolean): readonly Tool[] => railFor(replaceText).flatMap((g) => g.tools);

/** The tools offered in this release. */
export const TOOLS: readonly Tool[] = toolsFor(REPLACE_TEXT_OFFERED);

const ALL_TOOLS: readonly Tool[] = ALL_RAIL.flatMap((g) => g.tools);

/** A tool's definition, offered or not. */
export const toolOf = (id: ToolId): Tool => ALL_TOOLS.find((x) => x.id === id)!;

/** Whether a tool is offered and works in this slice. */
export const isLive = (id: ToolId) => TOOLS.some((x) => x.id === id) && toolOf(id).makes !== null;

/** Whether a tool is in the rail of this release at all (one not offered takes no click, key or word). */
export const offered = (id: ToolId) => TOOLS.some((x) => x.id === id);

/** The working tool a key letter chooses (case ignored) among `tools`, or null. Dimmed tools take no key. */
export function toolForKey(key: string, tools: readonly Tool[] = TOOLS): ToolId | null {
  if (key.length !== 1) return null;
  const k = key.toUpperCase();
  const found = tools.find((x) => x.key === k && x.makes !== null);
  return found === undefined ? null : found.id;
}

/** Whether a tool keeps a style of its own (the desktop's remember_style: every tool but Select and Crop). */
export const hasStyle = (id: ToolId) => {
  const m = toolOf(id).makes;
  return m !== null && m !== "select" && m !== "crop";
};

/** Each styled tool's starting style, remembered per tool from then on. */
export function startStyles(tools: readonly Tool[] = TOOLS): Record<string, Style> {
  return Object.fromEntries(tools.filter((x) => hasStyle(x.id)).map((x) => [x.id, x.style()]));
}

/** Whether a tool draws its item by a drag. */
const drags = (m: Makes | null) => m === "box" || m === "square" || m === "line" || m === "bubble" || m === "pen";

/**
 * What a press of the pointer with a tool other than Select does, as the desktop's (editor_ui.rs): a
 * drag with a drawing tool always makes a new item, even when it starts on one, and a drag with Crop
 * its frame; a click (no drag) on an item selects it and switches to Select, a click elsewhere makes
 * nothing; the Step tool's click always drops a step; the Text tool's click edits the text it is on
 * (a text, not a bubble), or starts a new one anywhere else; a drag with Step or Text does nothing.
 * Replace text's drag is a frame read when it is let go; its click on an item selects it, as Crop's.
 */
export function pressOutcome(tool: ToolId, dragged: boolean, hit: Item | null): "draw" | "crop" | "read" | "select" | "step" | "edit_text" | "new_text" | "none" {
  const makes = toolOf(tool).makes;
  if (makes === "read") return dragged ? "read" : hit !== null ? "select" : "none";
  if (drags(makes) || makes === "crop") return dragged ? (makes === "crop" ? "crop" : "draw") : hit !== null ? "select" : "none";
  if (makes === "step") return dragged ? "none" : "step";
  // Only a text is edited by a click; on a bubble it starts a new text, as on the desktop (a double-click edits either).
  if (makes === "text") return dragged ? "none" : hit !== null && hit.kind === "text" ? "edit_text" : "new_text";
  return "none";
}

/**
 * The item a drag with a drawing tool starts at `a` (then grown by `dragTo`); null for any other tool. An
 * area to hide takes the chosen way of hiding, an erase the chosen way of filling, in whole pixels.
 */
export function startDrag(tool: ToolId, a: Point, W: number, H: number, style: Style, id: number, hide: HideAs, fill: FillMode = "lines"): Item | null {
  const def = toolOf(tool);
  const p = clampPoint(a, W, H);
  const s = { ...style };
  switch (def.makes) {
    case "box":
      if (def.kind === "obfuscate") return { id, kind: "obfuscate", x: p.x, y: p.y, w: 0, h: 0, mode: hide, style: s };
      if (def.kind === "erase") return { id, kind: "erase", x: Math.round(p.x), y: Math.round(p.y), w: 0, h: 0, mode: fill, style: s };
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

/**
 * The item being drawn from `start` with its far end or corner at `b`, by its kind (src/draw/kinds.ts):
 * a box from corner to corner, a circle the square of the longer side, a bubble with its tail, a pen
 * stroke one more point. `b` is held within DRAG_MARGIN of the W x H picture first.
 */
export const dragTo = (it: Item, start: Point, b: Point, W: number, H: number): Item => kindOf(it).grow(it, start, clampPoint(b, W, H));

/** Whether a drag from `start` to `end` made its item: far enough at this zoom (MIN_DRAG_SCREEN, in screen pixels). */
export const drawnEnough = (it: Item, start: Point, end: Point, zoom: number) => dragLength(it, start, end) * zoom >= MIN_DRAG_SCREEN;

/** The step a click at `p` drops: the next number, in the Step tool's style. */
export function stepAt(items: readonly Item[], p: Point, style: Style, id: number): Item {
  return { id, kind: "step", x: p.x, y: p.y, n: nextStepNumber(items), style: { ...style } };
}

/** A text item at `p`, its text as typed (the desktop's); null for a text of nothing but white space (it is dropped, as on the desktop). */
export function textAt(p: Point, text: string, style: Style, id: number): Item | null {
  return text.trim() === "" ? null : { id, kind: "text", x: p.x, y: p.y, text, style: { ...style } };
}
