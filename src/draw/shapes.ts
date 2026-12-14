// The picture engine's types and the small geometry every kind of item shares (Plan 18c). No kind's
// own rules are here: each kind is defined in one place, src/draw/kinds.ts, and src/draw/model.ts is
// what the page calls. Coordinates are the picture's own pixels.

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; w: number; h: number };

/** A colour with its opacity: "#rrggbbaa", lower case. */
export type Colour = string;

/** How an item is drawn. `size` is the text and step size (the desktop's font size); `fill` null is no fill. */
export type Style = { stroke: Colour; fill: Colour | null; width: number; size: number; shadow: boolean };

export type HideAs = "pixelate" | "blur";

type Base = { id: number; style: Style };
type BoxFields = { x: number; y: number; w: number; h: number };
type LineFields = { x1: number; y1: number; x2: number; y2: number };

/** Items drawn in a box: a rectangle, an ellipse, a circle (round in its square box), a group's dashed outline, a highlight. */
export type BoxItem = Base & BoxFields & { kind: "rect" | "ellipse" | "circle" | "group" | "highlight" };
export type ObfuscateItem = Base & BoxFields & { kind: "obfuscate"; mode: HideAs };
/** A speech bubble: its box, its tail's point and its text. */
export type BubbleItem = Base & BoxFields & { kind: "bubble"; tx: number; ty: number; text: string };
/** Items between two points: an arrow, a line, a cone and a slice (from the point to the middle of the wide end). */
export type LineItem = Base & LineFields & { kind: "arrow" | "line" | "cone" | "slice" };
/** A freehand stroke: its points, x and y in turn. */
export type PenItem = Base & { kind: "freehand"; pts: number[] };
export type TextItem = Base & { kind: "text"; x: number; y: number; text: string };
export type StepItem = Base & { kind: "step"; x: number; y: number; n: number };

/** How a touch-up fills its gap (the engine's two modes, src/touch/erase.ts): carrying lines and edges across, or a smooth blend only. */
export type FillMode = "lines" | "smooth";
/** The typefaces new text can be set in (Plan 21, decision 9): the browser's generic families. */
export type Typeface = "interface" | "serif" | "mono";
/** Which edge of the old text the new text keeps (Plan 21, decision 7). */
export type Keep = "left" | "centre" | "right";
/** Erase (Plan 21): a box in whole picture pixels, filled from around it by the engine; nothing of its own is drawn. */
export type EraseItem = Base & BoxFields & { kind: "erase"; mode: FillMode };
/**
 * Replace text (Plan 21): the old text's area erased (whole pixels) and new text set over it. `est` is the
 * engine's reading of the old text (its ink's left and right edges and baseline, cap height and stroke, and
 * whether a letter taller than the rest was seen: when not, the old text may have been lowercase);
 * `dx`/`dy` how far the new text was dragged from its place; `at` (where its baseline starts) and `ink`
 * (its drawn box) are laid out by the page from the font's metrics (src/draw/retext.ts). Its colour and
 * size are the style's stroke and size; `sizeSet`/`boldSet` say the person chose them, so a new typeface
 * does not guess them again.
 */
export type RetextItem = Base & {
  kind: "retext";
  area: Box;
  mode: FillMode;
  text: string;
  font: Typeface;
  bold: boolean;
  keep: Keep;
  sizeSet: boolean;
  boldSet: boolean;
  est: { left: number; right: number; baseline: number; cap: number; strokeQ: number; tall?: boolean };
  dx: number;
  dy: number;
  at: Point;
  ink: Box;
};

export type Item = BoxItem | ObfuscateItem | BubbleItem | LineItem | PenItem | TextItem | StepItem | EraseItem | RetextItem;
export type Kind = Item["kind"];

/** The desktop's annotation colours. */
export const RED: Colour = "#e5484dff";
export const WHITE: Colour = "#ffffffff";
export const YELLOW: Colour = "#ffe600ff";
/** The see-through red the desktop's mockup shapes (circle, group, cone, slice) are filled with: alpha 110. */
export const SEE_THROUGH_RED: Colour = "#e5484d6e";

/** The desktop's default style: red, no fill, 3 px, size 20, shadow on. */
export function defaultStyle(): Style {
  return { stroke: RED, fill: null, width: 3, size: 20, shadow: true };
}

/** The desktop's style for its mockup shapes (circle, group, cone, slice): a white outline over a see-through red fill, no shadow. */
export function mockupStyle(): Style {
  return { stroke: WHITE, fill: SEE_THROUGH_RED, width: 3, size: 20, shadow: false };
}

/** The most points a pen stroke keeps: a longer stroke ends there (each undo step copies the list). */
export const MAX_PEN_POINTS = 4000;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A box with no negative side. */
export function norm(b: Box): Box {
  return { x: Math.min(b.x, b.x + b.w), y: Math.min(b.y, b.y + b.h), w: Math.abs(b.w), h: Math.abs(b.h) };
}

/** Whether `p` is in `b` grown by `m` each way. */
export const inside = (b: Box, p: Point, m: number) => p.x >= b.x - m && p.x <= b.x + b.w + m && p.y >= b.y - m && p.y <= b.y + b.h + m;

/** The box around some points. */
export function pointsBox(ps: readonly Point[]): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of ps) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return ps.length === 0 ? { x: 0, y: 0, w: 0, h: 0 } : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The distance from `p` to the segment a-b. */
export function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / l2, 0, 1);
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/** The eight handles of a box, clockwise from the top left. */
export function boxHandles(b: Box): Point[] {
  const { x, y, w, h } = norm(b);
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

/** A box with its handle `h` (0 to 7, clockwise from the top left) dragged to `p` (the desktop's resize_bounds). */
export function resizeBox(b: Box, h: number, p: Point): Box {
  const n = norm(b);
  let x0 = n.x;
  let y0 = n.y;
  let x1 = n.x + n.w;
  let y1 = n.y + n.h;
  if (h === 0 || h === 6 || h === 7) x0 = p.x;
  if (h === 2 || h === 3 || h === 4) x1 = p.x;
  if (h === 0 || h === 1 || h === 2) y0 = p.y;
  if (h === 4 || h === 5 || h === 6) y1 = p.y;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * A box kept square after its handle `h` moved, as the desktop's keep_square: from a corner the
 * smaller side grows to the larger and the opposite corner stays; a side handle sets both sides.
 */
export function keepSquare(b: Box, h: number): Box {
  let x0 = b.x;
  let y0 = b.y;
  let x1 = b.x + b.w;
  let y1 = b.y + b.h;
  if (h === 0 || h === 2 || h === 4 || h === 6) {
    const w = x1 - x0;
    const hh = y1 - y0;
    const side = Math.max(Math.abs(w), Math.abs(hh));
    const sw = Math.sign(w) || 1;
    const sh = Math.sign(hh) || 1;
    if (h === 0 || h === 6) x0 = x1 - side * sw;
    else x1 = x0 + side * sw;
    if (h === 0 || h === 2) y0 = y1 - side * sh;
    else y1 = y0 + side * sh;
  }
  if (h === 1 || h === 5) x1 = x0 + Math.abs(y1 - y0);
  if (h === 3 || h === 7) y1 = y0 + Math.abs(x1 - x0);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** A square from `a` towards `b`, as big as the longer side of the drag (the desktop's square_from). */
export function squareFrom(a: Point, b: Point): Box {
  const side = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  return norm({ x: a.x, y: a.y, w: side * (Math.sign(b.x - a.x) || 1), h: side * (Math.sign(b.y - a.y) || 1) });
}

/** How wide a cone and a slice open, in degrees. */
export const CONE_SPREAD_DEG = 45;

/** A cone's corners: its point, then the two ends of its wide side (the desktop's cone_points). */
export function conePoints(apex: Point, tip: Point): Point[] {
  const dx = tip.x - apex.x;
  const dy = tip.y - apex.y;
  const half = Math.tan(((CONE_SPREAD_DEG / 2) * Math.PI) / 180);
  const px = -dy * half;
  const py = dx * half;
  return [apex, { x: tip.x + px, y: tip.y + py }, { x: tip.x - px, y: tip.y - py }];
}

/** A slice's outline: its point, then 25 points along its arc (the desktop's slice_points, 24 steps). */
export function slicePoints(apex: Point, tip: Point): Point[] {
  const dx = tip.x - apex.x;
  const dy = tip.y - apex.y;
  const r = Math.hypot(dx, dy);
  const mid = Math.atan2(dy, dx);
  const half = ((CONE_SPREAD_DEG / 2) * Math.PI) / 180;
  const out: Point[] = [apex];
  for (let i = 0; i <= 24; i++) {
    const a = mid - half + (2 * half * i) / 24;
    out.push({ x: apex.x + r * Math.cos(a), y: apex.y + r * Math.sin(a) });
  }
  return out;
}

/** A pen stroke's points as points. */
export function penPoints(pts: readonly number[]): Point[] {
  const out: Point[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) out.push({ x: pts[i], y: pts[i + 1] });
  return out;
}
