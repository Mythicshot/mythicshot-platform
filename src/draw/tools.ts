// The picture editor's tools (Plan 18c): all seventeen of the desktop's image tools, in its rail's
// groups and order, with its default keys (hotkeys.rs), and what each makes. A tool that works in
// this slice names how it makes its item (`makes`); the rest are listed so the rail matches the
// desktop, and get theirs in a later slice: one entry here and the item's kind in model.ts and
// render.ts. Words (labels, hints) are the page's (src/image/words.ts); this is behaviour only.
import { clampPoint, nextStepNumber, type HideAs, type Item, type Point, type Style } from "./model.ts";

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

/** How a working tool makes its item: by a drag (a box or a line), a click (a step), a click that opens the text box, or not at all (Select). */
export type Makes = "box" | "line" | "step" | "text" | "none";

export type Tool = { id: ToolId; key: string; makes: Makes | null };

const t = (id: ToolId, key: string, makes: Makes | null = null): Tool => ({ id, key, makes });

/** The rail: groups in the desktop's order (the first has no heading), two buttons a row. */
export const RAIL: readonly { group: "draw" | "shapes" | "more" | null; tools: readonly Tool[] }[] = [
  { group: null, tools: [t("select", "V", "none")] },
  { group: "draw", tools: [t("freehand", "W"), t("arrow", "A", "line"), t("line", "L")] },
  { group: "shapes", tools: [t("circle", "O"), t("group", "G"), t("cone", "C"), t("rect", "R", "box"), t("ellipse", "E"), t("text", "T", "text"), t("slice", "U")] },
  { group: "more", tools: [t("bubble", "S"), t("step", "N", "step"), t("picture", ""), t("highlight", "H"), t("obfuscate", "B", "box"), t("crop", "K")] },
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

/**
 * What a press of the pointer with a drawing tool does, as the desktop's (editor_ui.rs): a drag with
 * a box or line tool always makes a new item, even when it starts on one; a click (no drag) on an item
 * selects it and switches to Select, a click elsewhere makes nothing; the Step tool's click always
 * drops a step; the Text tool's click edits the text it is on, or starts a new one anywhere else; a
 * drag with Step or Text does nothing. Select and its handles are the page's own (handles only there).
 */
export function pressOutcome(tool: ToolId, dragged: boolean, hit: Item | null): "draw" | "select" | "step" | "edit_text" | "new_text" | "none" {
  const makes = toolOf(tool).makes;
  if (makes === "box" || makes === "line") return dragged ? "draw" : hit !== null ? "select" : "none";
  if (makes === "step") return dragged ? "none" : "step";
  if (makes === "text") return dragged ? "none" : hit !== null && hit.kind === "text" ? "edit_text" : "new_text";
  return "none";
}

/** The item a drag with a box or line tool starts at `a` (then grown by `dragTo`); null for any other tool. */
export function startDrag(tool: ToolId, a: Point, W: number, H: number, style: Style, id: number, hide: HideAs): Item | null {
  const p = clampPoint(a, W, H);
  if (tool === "arrow") return { id, kind: "arrow", x1: p.x, y1: p.y, x2: p.x, y2: p.y, style: { ...style } };
  if (tool === "rect") return { id, kind: "rect", x: p.x, y: p.y, w: 0, h: 0, style: { ...style } };
  if (tool === "obfuscate") return { id, kind: "obfuscate", x: p.x, y: p.y, w: 0, h: 0, mode: hide, style: { ...style } };
  return null;
}

/** The item being drawn, its far end or corner at `b`. */
export function dragTo(it: Item, b: Point, W: number, H: number): Item {
  const p = clampPoint(b, W, H);
  if (it.kind === "arrow") return { ...it, x2: p.x, y2: p.y };
  if (it.kind === "rect" || it.kind === "obfuscate") return { ...it, w: p.x - it.x, h: p.y - it.y };
  return it;
}

/** The step a click at `p` drops: the next number, in the Step tool's style. */
export function stepAt(items: readonly Item[], p: Point, style: Style, id: number): Item {
  return { id, kind: "step", x: p.x, y: p.y, n: nextStepNumber(items), style: { ...style } };
}

/** A text item at `p`; null for an empty text (it is dropped, as on the desktop). Trailing white space is cut. */
export function textAt(p: Point, text: string, style: Style, id: number): Item | null {
  const v = text.replace(/\s+$/, "");
  return v === "" ? null : { id, kind: "text", x: p.x, y: p.y, text: v, style: { ...style } };
}
