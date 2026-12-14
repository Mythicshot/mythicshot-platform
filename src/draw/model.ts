// The picture editor's object layer (Plan 18c): a picture and a list of items drawn over it, each
// an object until the picture is saved, as in the desktop editor (its crates/editor model). This
// module is what the page calls: it holds the rules every item shares (the least drag, the clamp to
// the picture, the hit tolerance, the step numbers, the crop) and hands each item to its kind's own
// definition (src/draw/kinds.ts) for the rest. No document or canvas here, so it is tested on its own
// (test/draw-model.test.ts, test/draw-kinds.test.ts).
//
// Coordinates are the picture's own pixels. The list order is the drawing order, newest on top.
import { KINDS, kindOf, stepRadius } from "./kinds.ts";
import { clamp, inside, norm, type Box, type Colour, type HideAs, type Item, type Kind, type Point } from "./shapes.ts";
import type { WidthOf } from "./text.ts";

export * from "./shapes.ts";
export { stepRadius };

/** The ranges of the toolbar's values, as the desktop's: width 1 to 20 px, text size 10 to 96. */
export const WIDTH_RANGE = { min: 1, max: 20 } as const;
export const SIZE_RANGE = { min: 10, max: 96 } as const;

/** The least a drag must cover, in screen pixels (x plus y distance), to make an item. */
export const MIN_DRAG_SCREEN = 4;
/** How far outside the picture a drag point may go, in picture pixels. */
export const DRAG_MARGIN = 50;
/** The hit tolerance in screen pixels, before half the line width is added. */
export const HIT_SCREEN = 6;
/** How near a handle the pointer grabs it, in screen pixels each way (the desktop's HANDLE, 8). */
export const HANDLE_SCREEN = 8;

/** A drag point held within DRAG_MARGIN of a W x H picture. */
export function clampPoint(p: Point, W: number, H: number): Point {
  return { x: clamp(p.x, -DRAG_MARGIN, W + DRAG_MARGIN), y: clamp(p.y, -DRAG_MARGIN, H + DRAG_MARGIN) };
}

/** The area an item covers, for selection and hit testing (the desktop's Item::bounds). */
export const bounds = (it: Item, widthOf: WidthOf): Box => kindOf(it).bounds(it, widthOf);

/** Whether `p` touches the item within `tol` picture pixels plus half its line width (the desktop's Item::hit). */
export const hits = (it: Item, p: Point, tol: number, widthOf: WidthOf): boolean => kindOf(it).hit(it, p, tol + it.style.width / 2, widthOf);

/** Box annotations hit anywhere in their box though nothing is drawn inside it (unfilled): over a touch-up, hit only near what they draw. */
const OPEN = new Set(["ellipse", "circle", "group"]);
const openBox = (it: Item) => OPEN.has(it.kind) && it.style.fill === null;

/** Whether `p` is within `t` of the outline an open box annotation draws: an ellipse's, the circle inscribed in a circle's box, a group's box. */
function nearOutline(it: Item, p: Point, t: number, widthOf: WidthOf): boolean {
  const b = bounds(it, widthOf);
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  if (it.kind === "circle") return Math.abs(Math.hypot(p.x - cx, p.y - cy) - Math.max(0.5, Math.min(b.w, b.h) / 2)) <= t;
  if (it.kind === "ellipse") {
    // Between the ellipse grown by t and the one shrunk by t.
    const inE = (rx: number, ry: number) => rx > 0 && ry > 0 && ((p.x - cx) / rx) ** 2 + ((p.y - cy) / ry) ** 2 <= 1;
    return inE(b.w / 2 + t, b.h / 2 + t) && !inE(b.w / 2 - t, b.h / 2 - t);
  }
  return inside(b, p, t) && !inside({ x: b.x + t, y: b.y + t, w: b.w - 2 * t, h: b.h - 2 * t }, p, 0);
}

/**
 * The topmost item under `p`, or null. A touch-up is part of the picture, painted under every annotation
 * (Plan 21), so annotations are hit first, then touch-ups, each topmost first; but where a touch-up is
 * under `p`, an open box annotation (an unfilled ellipse, circle or group) counts only near the outline it
 * draws, as an unfilled rectangle always does, so the touch-up inside it can be clicked. A highlight and
 * an area to hide paint their inside: they keep their whole box.
 */
export function itemAt(items: readonly Item[], p: Point, tol: number, widthOf: WidthOf): Item | null {
  const touchUnder = items.some((it) => kindOf(it).layer === "touch" && hits(it, p, tol, widthOf));
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (kindOf(it).layer === "touch" || !hits(it, p, tol, widthOf)) continue;
    if (touchUnder && openBox(it) && !nearOutline(it, p, tol + it.style.width / 2, widthOf)) continue;
    return it;
  }
  for (let i = items.length - 1; i >= 0; i--) if (kindOf(items[i]).layer === "touch" && hits(items[i], p, tol, widthOf)) return items[i];
  return null;
}

/** What a press with Select takes at `p`: the item already selected wherever it is hit (it is dragged, never a touch-up under it), else itemAt. */
export function pickAt(items: readonly Item[], selected: number | null, p: Point, tol: number, widthOf: WidthOf): Item | null {
  const s = items.find((i) => i.id === selected);
  if (s !== undefined && hits(s, p, tol, widthOf)) return s;
  return itemAt(items, p, tol, widthOf);
}

/** An item's handles, by its kind. */
export const handles = (it: Item): Point[] => kindOf(it).handles(it);

/** The index of the handle of `it` within `tol` of `p` (a square around it), or -1. */
export function handleAt(it: Item | null, p: Point, tol: number): number {
  if (it === null) return -1;
  return handles(it).findIndex((h) => Math.abs(h.x - p.x) <= tol && Math.abs(h.y - p.y) <= tol);
}

/** The item `orig` moved by (dx, dy). */
export const moved = <T extends Item>(orig: T, dx: number, dy: number): T => kindOf(orig).moved(orig, dx, dy);

/** The item `orig` with handle `h` dragged to `p`. */
export const resized = <T extends Item>(orig: T, h: number, p: Point): T => kindOf(orig).dragged(orig, h, p);

/** An item after a drag that may have crossed it over. */
export const settled = <T extends Item>(it: T): T => kindOf(it).settled(it);

/** How far a drag from `start` to `end` drew `it`, in picture pixels (x plus y), to compare with MIN_DRAG_SCREEN over the zoom. */
export const dragLength = (it: Item, start: Point, end: Point): number => kindOf(it).drawnLength(it, start, end);

/** Whether an item being drawn can grow no more (a pen stroke at MAX_PEN_POINTS). */
export const isFull = (it: Item): boolean => kindOf(it).full(it);

/** An item with nothing left to draw or click: removed when a drag ends. */
export const degenerate = (it: Item): boolean => kindOf(it).empty(it);

/** How much of an item a move must leave on the picture, in picture pixels each way (or all of it, when it is smaller). */
export const KEEP_ON_PICTURE = 8;

/**
 * The item `orig` moved by (dx, dy), held so a part of it stays on the W x H picture and can still be
 * clicked (the desktop holds the pointer within 50 pixels for the same end).
 */
export function movedWithin<T extends Item>(orig: T, dx: number, dy: number, W: number, H: number, widthOf: WidthOf): T {
  const b = bounds(orig, widthOf);
  const kx = Math.min(KEEP_ON_PICTURE, b.w);
  const ky = Math.min(KEEP_ON_PICTURE, b.h);
  const cx = clamp(dx, kx - (b.x + b.w), W - kx - b.x);
  const cy = clamp(dy, ky - (b.y + b.h), H - ky - b.y);
  const def = kindOf(orig);
  return (def.dragMoved ?? def.moved)(orig, cx, cy);
}

/** The next step's number: the highest step number in the picture plus one (deleting does not renumber). */
export function nextStepNumber(items: readonly Item[]): number {
  return items.reduce((m, it) => (it.kind === "step" ? Math.max(m, it.n) : m), 0) + 1;
}

/** Whether any item hides part of the picture. */
export const hidesSomething = (items: readonly Item[]) => items.some((it) => kindOf(it).layer === "hide");

/** Whether any item touches up the picture (an Erase or a Replace text, Plan 21): what Save cautions about and notes in the file. */
export const touchesUp = (items: readonly Item[]) => items.some((it) => kindOf(it).layer === "touch");

/** Whether an item's text is typed in the text box (a text, a bubble). */
export const hasText = (it: Item | null): boolean => it !== null && kindOf(it).text !== null;

/** Where an item's text box opens, or null for an item with no text. */
export const textAnchor = (it: Item): Point | null => kindOf(it).text?.at(it) ?? null;

/** An item's text, or null for an item with no text. */
export const textOf = (it: Item): string | null => (hasText(it) ? (it as Item & { text: string }).text : null);

/**
 * The item with its text set to `v` as typed (trailing spaces kept, as the desktop's), or null when it goes
 * (a text emptied; a bubble keeps its box).
 */
export function withText<T extends Item>(it: T, v: string): T | null {
  const def = kindOf(it).text;
  if (def === null) return it;
  if (v.trim() === "" && !def.keepsEmpty) return null;
  return { ...it, text: v };
}

/** The colour Fill starts from for items of `kind` (white, a highlight's yellow, the mockup shapes' see-through red). */
export const fillStartOf = (kind: Kind): Colour => KINDS[kind].fillStart;

/** The items with `id` moved to the top. */
export function toFront(items: readonly Item[], id: number): Item[] {
  const it = items.find((i) => i.id === id);
  return it === undefined ? [...items] : [...items.filter((i) => i.id !== id), it];
}

/** The part of the picture shown and saved, in the loaded picture's own pixels. */
export type Crop = Box;

/** The least a crop frame must be each way, in picture pixels (the desktop's 3). */
export const MIN_CROP = 3;

/**
 * A crop of the picture now shown (W x H, itself `crop` of the loaded picture), by a frame drawn on
 * it, as the desktop's Document::crop: the frame rounded and held to the picture; nothing when less
 * than two pixels are left either way. The new crop in the loaded picture's pixels, and how far
 * every item moves so it keeps its place on the picture (items stay editable).
 */
export function cropBy(crop: Crop, frame: Box, W: number, H: number): { crop: Crop; dx: number; dy: number } | null {
  const n = norm(frame);
  const x0 = clamp(Math.round(n.x), 0, W);
  const y0 = clamp(Math.round(n.y), 0, H);
  const x1 = clamp(Math.round(n.x + n.w), 0, W);
  const y1 = clamp(Math.round(n.y + n.h), 0, H);
  if (x1 <= x0 + 1 || y1 <= y0 + 1) return null;
  return { crop: { x: crop.x + x0, y: crop.y + y0, w: x1 - x0, h: y1 - y0 }, dx: -x0, dy: -y0 };
}

export type { HideAs };
