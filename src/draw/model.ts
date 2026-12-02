// The picture editor's object layer (Plan 18c): a picture and a list of items drawn over it, each
// an object until the picture is saved, as in the desktop editor (its crates/editor model). This
// module is the engine's data and geometry only, with no document or canvas, so it is tested on its
// own (test/draw-model.test.ts) and shared by every page that edits a picture: the image editor
// today (src/image/main.ts), the tour editor's picture tools later.
//
// Coordinates are the picture's own pixels. The list order is the drawing order, newest on top.
// Everything follows the desktop's numbers: a drag shorter than 4 screen pixels makes nothing, a
// drag point is held within 50 pixels of the picture, the hit tolerance is 6 screen pixels plus half
// the line width, an unfilled rectangle is hit on its outline only, a box has eight handles (clockwise
// from the top left), a line or an arrow its two ends, a text or a step none (they only move).
// Adding a kind of item for a later slice is one more member of Item and its case in each switch.
import { measureText, type WidthOf } from "./text.ts";

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; w: number; h: number };

/** A colour with its opacity: "#rrggbbaa", lower case. */
export type Colour = string;

/** How an item is drawn. `size` is the text and step size (the desktop's font size); `fill` null is no fill. */
export type Style = { stroke: Colour; fill: Colour | null; width: number; size: number; shadow: boolean };

export type HideAs = "pixelate" | "blur";

type Base = { id: number; style: Style };
export type RectItem = Base & { kind: "rect"; x: number; y: number; w: number; h: number };
export type ArrowItem = Base & { kind: "arrow"; x1: number; y1: number; x2: number; y2: number };
export type TextItem = Base & { kind: "text"; x: number; y: number; text: string };
export type StepItem = Base & { kind: "step"; x: number; y: number; n: number };
export type ObfuscateItem = Base & { kind: "obfuscate"; x: number; y: number; w: number; h: number; mode: HideAs };
export type Item = RectItem | ArrowItem | TextItem | StepItem | ObfuscateItem;
export type Kind = Item["kind"];

/** The desktop's annotation colours. */
export const RED: Colour = "#e5484dff";
export const WHITE: Colour = "#ffffffff";

/** The desktop's default style for every tool of this slice: red, no fill, 3 px, size 20, shadow on. */
export function defaultStyle(): Style {
  return { stroke: RED, fill: null, width: 3, size: 20, shadow: true };
}

/** The ranges of the toolbar's values, as the desktop's: width 1 to 20 px, text size 10 to 96. */
export const WIDTH_RANGE = { min: 1, max: 20 } as const;
export const SIZE_RANGE = { min: 10, max: 96 } as const;

/** The least a drag must cover, in screen pixels (x plus y distance), to make an item. */
export const MIN_DRAG_SCREEN = 4;
/** How far outside the picture a drag point may go, in picture pixels. */
export const DRAG_MARGIN = 50;
/** The hit tolerance in screen pixels, before half the line width is added. */
export const HIT_SCREEN = 6;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A drag point held within DRAG_MARGIN of a W x H picture. */
export function clampPoint(p: Point, W: number, H: number): Point {
  return { x: clamp(p.x, -DRAG_MARGIN, W + DRAG_MARGIN), y: clamp(p.y, -DRAG_MARGIN, H + DRAG_MARGIN) };
}

/** A box with no negative side. */
export function norm(b: Box): Box {
  return { x: Math.min(b.x, b.x + b.w), y: Math.min(b.y, b.y + b.h), w: Math.abs(b.w), h: Math.abs(b.h) };
}

/** The radius of a step's circle: 0.8 of its size. */
export const stepRadius = (size: number) => size * 0.8;

/** The area an item covers, for selection and hit testing (the desktop's Item::bounds). */
export function bounds(it: Item, widthOf: WidthOf): Box {
  switch (it.kind) {
    case "rect":
    case "obfuscate":
      return norm(it);
    case "arrow":
      return norm({ x: it.x1, y: it.y1, w: it.x2 - it.x1, h: it.y2 - it.y1 });
    case "text": {
      const m = measureText(it.text, it.style.size, widthOf);
      return { x: it.x, y: it.y, w: m.w, h: m.h };
    }
    case "step": {
      const r = stepRadius(it.style.size) + it.style.width / 2;
      return { x: it.x - r, y: it.y - r, w: 2 * r, h: 2 * r };
    }
  }
}

const inside = (b: Box, p: Point, m: number) => p.x >= b.x - m && p.x <= b.x + b.w + m && p.y >= b.y - m && p.y <= b.y + b.h + m;

/** The distance from `p` to the segment a-b. */
export function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / l2, 0, 1);
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/** Whether `p` touches the item within `tol` picture pixels plus half its line width (the desktop's Item::hit). */
export function hits(it: Item, p: Point, tol: number, widthOf: WidthOf): boolean {
  const t = tol + it.style.width / 2;
  if (it.kind === "arrow") return segmentDistance(p, { x: it.x1, y: it.y1 }, { x: it.x2, y: it.y2 }) <= t;
  const b = bounds(it, widthOf);
  if (it.kind === "rect" && it.style.fill === null) {
    // Only the outline, so things inside the box stay clickable.
    return inside(b, p, t) && !inside({ x: b.x + t, y: b.y + t, w: b.w - 2 * t, h: b.h - 2 * t }, p, 0);
  }
  return inside(b, p, t);
}

/** The topmost item under `p`, or null. */
export function itemAt(items: readonly Item[], p: Point, tol: number, widthOf: WidthOf): Item | null {
  for (let i = items.length - 1; i >= 0; i--) if (hits(items[i], p, tol, widthOf)) return items[i];
  return null;
}

/** An item's handles: a box's eight, clockwise from the top left; an arrow's two ends (tail, point); none for a text or a step. */
export function handles(it: Item): Point[] {
  if (it.kind === "arrow") return [{ x: it.x1, y: it.y1 }, { x: it.x2, y: it.y2 }];
  if (it.kind !== "rect" && it.kind !== "obfuscate") return [];
  const { x, y, w, h } = norm(it);
  return [
    [x, y],
    [x + w / 2, y],
    [x + w, y],
    [x + w, y + h / 2],
    [x + w, y + h],
    [x + w / 2, y + h],
    [x, y + h],
    [x, y + h / 2],
  ].map(([hx, hy]) => ({ x: hx, y: hy }));
}

/** The index of the handle of `it` within `tol` of `p` (a square around it), or -1. */
export function handleAt(it: Item | null, p: Point, tol: number): number {
  if (it === null) return -1;
  return handles(it).findIndex((h) => Math.abs(h.x - p.x) <= tol && Math.abs(h.y - p.y) <= tol);
}

/** The item `orig` moved by (dx, dy). */
export function moved<T extends Item>(orig: T, dx: number, dy: number): T {
  if (orig.kind === "arrow") return { ...orig, x1: orig.x1 + dx, y1: orig.y1 + dy, x2: orig.x2 + dx, y2: orig.y2 + dy };
  return { ...orig, x: orig.x + dx, y: orig.y + dy };
}

/** The item `orig` with handle `h` dragged to `p`: an arrow's end follows it, a box's sides follow its handle. */
export function resized<T extends Item>(orig: T, h: number, p: Point): T {
  if (orig.kind === "arrow") return h === 0 ? { ...orig, x1: p.x, y1: p.y } : { ...orig, x2: p.x, y2: p.y };
  if (orig.kind !== "rect" && orig.kind !== "obfuscate") return orig;
  const n = norm(orig);
  let x0 = n.x;
  let y0 = n.y;
  let x1 = n.x + n.w;
  let y1 = n.y + n.h;
  if (h === 0 || h === 6 || h === 7) x0 = p.x;
  if (h === 2 || h === 3 || h === 4) x1 = p.x;
  if (h === 0 || h === 1 || h === 2) y0 = p.y;
  if (h === 4 || h === 5 || h === 6) y1 = p.y;
  return { ...orig, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** A box item with no negative side, after a drag that may have crossed it over. */
export function settled<T extends Item>(it: T): T {
  return it.kind === "rect" || it.kind === "obfuscate" ? { ...it, ...norm(it) } : it;
}

/** How far a drag went, in picture pixels (x plus y), to compare with MIN_DRAG_SCREEN over the zoom. */
export function dragLength(it: Item): number {
  if (it.kind === "arrow") return Math.abs(it.x2 - it.x1) + Math.abs(it.y2 - it.y1);
  if (it.kind === "rect" || it.kind === "obfuscate") return Math.abs(it.w) + Math.abs(it.h);
  return Infinity;
}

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
  return moved(orig, cx, cy);
}

/** An item with nothing left to draw or click (a box resized to no width or height, an arrow to no length): removed when a drag ends. */
export function degenerate(it: Item): boolean {
  if (it.kind === "arrow") return it.x1 === it.x2 && it.y1 === it.y2;
  if (it.kind === "rect" || it.kind === "obfuscate") return Math.abs(it.w) < 0.5 || Math.abs(it.h) < 0.5;
  return false;
}

/** The next step's number: the highest step number in the picture plus one (deleting does not renumber). */
export function nextStepNumber(items: readonly Item[]): number {
  return items.reduce((m, it) => (it.kind === "step" ? Math.max(m, it.n) : m), 0) + 1;
}

/** Whether any item hides part of the picture. */
export const hidesSomething = (items: readonly Item[]) => items.some((it) => it.kind === "obfuscate");

/** The items with `id` moved to the top. */
export function toFront(items: readonly Item[], id: number): Item[] {
  const it = items.find((i) => i.id === id);
  return it === undefined ? [...items] : [...items.filter((i) => i.id !== id), it];
}

/** Which style values each kind uses, so the toolbar shows only what changes it (the desktop shows them all; this is only for tests and later slices). */
export const USES: Readonly<Record<Kind, readonly (keyof Style)[]>> = {
  rect: ["stroke", "fill", "width", "shadow"],
  arrow: ["stroke", "width", "shadow"],
  text: ["stroke", "fill", "size", "shadow"],
  step: ["stroke", "size", "shadow"],
  obfuscate: [],
};
