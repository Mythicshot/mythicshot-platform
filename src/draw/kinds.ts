// Every kind of item the picture engine has, each defined in ONE place (Plan 18c, slice 2): its box
// for selection, its hit test, its handles and what dragging one does, how it grows while drawn, moves,
// settles after a drag and counts as empty, where its text is typed, the colour its Fill starts from,
// how it is drawn, and how the renderer layers it. A new kind is one entry here (and its tool in
// src/draw/tools.ts); nothing else switches on kinds.
//
// Every rule is the desktop editor's (its crates/editor lib.rs and render.rs): an unfilled rectangle
// is hit on its outline only, a line, an arrow and a pen stroke near their segments, everything else
// anywhere in its box; a box has eight handles, a line, an arrow, a cone and a slice their two ends, a
// bubble its eight and its tail, a pen stroke, a text and a step none; a circle stays round. Every
// selected item shows the selection outline around its bounds, a line and an arrow too.
//
// Drawing goes through Painter, the part of a canvas's 2D context the kinds use, so the kinds carry
// no document type and are tested with a recording stand-in (test/draw-kinds.test.ts).
import { retextFont } from "./retext.ts";
import { ascentOf, canvasFont, lineHeight, linesOf, measureText, wrapText, type WidthOf } from "./text.ts";
import {
  MAX_PEN_POINTS,
  SEE_THROUGH_RED,
  YELLOW,
  WHITE,
  boxHandles,
  conePoints,
  inside,
  keepSquare,
  norm,
  penPoints,
  pointsBox,
  resizeBox,
  segmentDistance,
  slicePoints,
  squareFrom,
  type BoxItem,
  type Colour,
  type BubbleItem,
  type Box,
  type EraseItem,
  type Item,
  type Kind,
  type LineItem,
  type ObfuscateItem,
  type PenItem,
  type Point,
  type RetextItem,
  type StepItem,
  type TextItem,
} from "./shapes.ts";

/** The part of a 2D canvas context the kinds draw with. */
export type Painter = {
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  strokeStyle: unknown;
  fillStyle: unknown;
  font: string;
  textBaseline: string;
  textAlign: string;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number): void;
  closePath(): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, a0: number, a1: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  fill(): void;
  stroke(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  setLineDash(d: number[]): void;
  fillText(t: string, x: number, y: number): void;
};

/**
 * How the renderer layers a kind: an ordinary shape (its shadow, then itself), a highlight (multiplied), a
 * part to hide, or a touch-up (Plan 21), which is part of the picture: put in before every other item.
 */
export type Layer = "shape" | "multiply" | "hide" | "touch";

/** The handle a bubble's tail is: after its box's eight. */
export const TAIL = 8;

export type KindDef<I extends Item> = {
  layer: Layer;
  /**
   * Where its text box opens (a text, a bubble), or null for a kind with no text. `keepsEmpty`: emptied,
   * it stays (a bubble keeps its box); else it goes (a text).
   */
  text: { at(it: I): Point; keepsEmpty: boolean } | null;
  /** The colour Fill starts from when it is switched on. */
  fillStart: Colour;
  bounds(it: I, widthOf: WidthOf): Box;
  /** `t` is the tolerance with half the line width already added. */
  hit(it: I, p: Point, t: number, widthOf: WidthOf): boolean;
  handles(it: I): Point[];
  moved(it: I, dx: number, dy: number): I;
  /** What dragging the item moves, when not the whole item (Replace text: its new text only; a crop still moves all of it). */
  dragMoved?(it: I, dx: number, dy: number): I;
  /** The item with its handle `h` dragged to `p`. */
  dragged(it: I, h: number, p: Point): I;
  settled(it: I): I;
  /** The item being drawn from `start` with its far end at `p` (held to the picture's margin already). */
  grow(it: I, start: Point, p: Point): I;
  /** Whether it can grow no more (a pen stroke at MAX_PEN_POINTS). */
  full(it: I): boolean;
  /** Nothing left to draw or click. */
  empty(it: I): boolean;
  /**
   * How far it was drawn, x plus y, in picture pixels, from `start` to `end` where the pointer is: under
   * the least drag it is no item. The drag itself, as the desktop measures it (a circle too, not its square).
   */
  drawnLength(it: I, start: Point, end: Point): number;
  draw(g: Painter, it: I, widthOf: WidthOf, mono: string | null): void;
};

// ---- Shared pieces -------------------------------------------------------------------------------

const lineStyle = (g: Painter, width: number) => {
  g.lineCap = "round";
  g.lineJoin = "round";
  g.lineWidth = Math.max(0.5, width);
  g.setLineDash([]);
};

/** The fill colour if the style has one, then the outline, of the path just built (the desktop's fill_and_stroke). */
function fillAndStroke(g: Painter, it: Item, mono: string | null): void {
  if (it.style.fill !== null) {
    g.fillStyle = mono ?? it.style.fill;
    g.fill();
  }
  g.strokeStyle = mono ?? it.style.stroke;
  g.stroke();
}

function polygon(g: Painter, ps: readonly Point[]): void {
  g.beginPath();
  ps.forEach((p, i) => (i === 0 ? g.moveTo(p.x, p.y) : g.lineTo(p.x, p.y)));
  g.closePath();
}

function polyline(g: Painter, ps: readonly Point[]): void {
  g.beginPath();
  if (ps.length === 0) return;
  g.moveTo(ps[0].x, ps[0].y);
  // One point is a dot (the desktop draws it as a tiny segment).
  if (ps.length === 1) g.lineTo(ps[0].x + 0.01, ps[0].y);
  for (let i = 1; i < ps.length; i++) g.lineTo(ps[i].x, ps[i].y);
}

/** Lines of annotation text with their top left at (x, y), as the desktop's draw_lines. */
function textLines(g: Painter, lines: readonly string[], x: number, y: number, size: number, colour: string): void {
  g.font = canvasFont(size);
  if ("fontKerning" in g) (g as { fontKerning: string }).fontKerning = "none";
  g.textBaseline = "alphabetic";
  g.textAlign = "left";
  g.fillStyle = colour;
  const lh = lineHeight(size);
  const base = ascentOf(size);
  lines.forEach((l, i) => g.fillText(l, x, y + base + i * lh));
}

/** A rounded box's path (the desktop's rounded_rect: radius at most half a side, quarter circles as curves). */
function roundedBox(g: Painter, b: Box, radius: number): void {
  const r = Math.min(radius, b.w / 2, b.h / 2);
  const k = 0.4477;
  const l = b.x;
  const t = b.y;
  const rt = b.x + b.w;
  const bt = b.y + b.h;
  g.beginPath();
  g.moveTo(l + r, t);
  g.lineTo(rt - r, t);
  g.bezierCurveTo(rt - r * k, t, rt, t + r * k, rt, t + r);
  g.lineTo(rt, bt - r);
  g.bezierCurveTo(rt, bt - r * k, rt - r * k, bt, rt - r, bt);
  g.lineTo(l + r, bt);
  g.bezierCurveTo(l + r * k, bt, l, bt - r * k, l, bt - r);
  g.lineTo(l, t + r);
  g.bezierCurveTo(l, t + r * k, l + r * k, t, l + r, t);
  g.closePath();
}

/** A box at least half a pixel each way, as the desktop draws one. */
const drawnBox = (it: Box): Box => {
  const n = norm(it);
  return { x: n.x, y: n.y, w: Math.max(0.5, n.w), h: Math.max(0.5, n.h) };
};

/** The drag itself, x plus y. */
const dragOf = (_it: Item, a: Point, b: Point) => Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
const never = () => false;
const endsOf = (it: LineItem): [Point, Point] => [
  { x: it.x1, y: it.y1 },
  { x: it.x2, y: it.y2 },
];

/** What every box kind shares: its box, eight handles, moves and settles as a box. */
function boxKind<I extends BoxItem | ObfuscateItem | EraseItem>(layer: Layer, draw: KindDef<I>["draw"], over: Partial<KindDef<I>> = {}): KindDef<I> {
  return {
    layer,
    text: null,
    fillStart: WHITE,
    bounds: (it) => norm(it),
    hit: (it, p, t) => inside(norm(it), p, t),
    handles: (it) => boxHandles(it),
    moved: (it, dx, dy) => ({ ...it, x: it.x + dx, y: it.y + dy }),
    dragged: (it, h, p) => ({ ...it, ...resizeBox(it, h, p) }),
    settled: (it) => ({ ...it, ...norm(it) }),
    grow: (it, start, p) => ({ ...it, x: start.x, y: start.y, w: p.x - start.x, h: p.y - start.y }),
    full: never,
    empty: (it) => Math.abs(it.w) < 0.5 || Math.abs(it.h) < 0.5,
    drawnLength: dragOf,
    draw,
    ...over,
  };
}

/** What every two-point kind shares: its ends as handles, moved together. */
function lineKind(fillStart: Colour, hit: KindDef<LineItem>["hit"], bounds: KindDef<LineItem>["bounds"], draw: KindDef<LineItem>["draw"]): KindDef<LineItem> {
  return {
    layer: "shape",
    text: null,
    fillStart,
    bounds,
    hit,
    handles: (it) => endsOf(it),
    moved: (it, dx, dy) => ({ ...it, x1: it.x1 + dx, y1: it.y1 + dy, x2: it.x2 + dx, y2: it.y2 + dy }),
    dragged: (it, h, p) => (h === 0 ? { ...it, x1: p.x, y1: p.y } : { ...it, x2: p.x, y2: p.y }),
    settled: (it) => it,
    grow: (it, _start, p) => ({ ...it, x2: p.x, y2: p.y }),
    full: never,
    empty: (it) => it.x1 === it.x2 && it.y1 === it.y2,
    drawnLength: dragOf,
    draw,
  };
}

const nearSegment = (it: LineItem, p: Point, t: number) => {
  const [a, b] = endsOf(it);
  return segmentDistance(p, a, b) <= t;
};
const segmentBox = (it: LineItem) => norm({ x: it.x1, y: it.y1, w: it.x2 - it.x1, h: it.y2 - it.y1 });

// ---- The kinds -----------------------------------------------------------------------------------

const rect = boxKind<BoxItem>(
  "shape",
  (g, it, _w, mono) => {
    lineStyle(g, it.style.width);
    const b = drawnBox(it);
    g.beginPath();
    g.rect(b.x, b.y, b.w, b.h);
    fillAndStroke(g, it, mono);
  },
  {
    // Unfilled: only the outline, so things inside the box stay clickable.
    hit: (it, p, t) => {
      const b = norm(it);
      if (it.style.fill !== null) return inside(b, p, t);
      return inside(b, p, t) && !inside({ x: b.x + t, y: b.y + t, w: b.w - 2 * t, h: b.h - 2 * t }, p, 0);
    },
  },
);

const ellipse = boxKind<BoxItem>("shape", (g, it, _w, mono) => {
  lineStyle(g, it.style.width);
  const b = drawnBox(it);
  g.beginPath();
  g.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
  fillAndStroke(g, it, mono);
});

const circle = boxKind<BoxItem>(
  "shape",
  (g, it, _w, mono) => {
    lineStyle(g, it.style.width);
    const b = norm(it);
    g.beginPath();
    // The biggest circle centred in its box (the desktop's circle_in).
    g.arc(b.x + b.w / 2, b.y + b.h / 2, Math.max(0.5, Math.min(b.w, b.h) / 2), 0, Math.PI * 2);
    fillAndStroke(g, it, mono);
  },
  // It stays round: drawn as the square of the drag's longer side, and resizing keeps its box square.
  // Fill starts from the mockup shapes' see-through red.
  { fillStart: SEE_THROUGH_RED, grow: (it, start, p) => ({ ...it, ...squareFrom(start, p) }), dragged: (it, h, p) => ({ ...it, ...keepSquare(resizeBox(it, h, p), h) }) },
);

const group = boxKind<BoxItem>(
  "shape",
  (g, it, _w, mono) => {
  lineStyle(g, it.style.width);
  const b = drawnBox(it);
  g.beginPath();
  g.rect(b.x, b.y, b.w, b.h);
  if (it.style.fill !== null) {
    g.fillStyle = mono ?? it.style.fill;
    g.fill();
  }
  // Dashes of three line widths, gaps of 0.7 of that, square ends.
  const dash = Math.max(1, it.style.width) * 3;
  g.lineCap = "butt";
  g.setLineDash([dash, dash * 0.7]);
  g.strokeStyle = mono ?? it.style.stroke;
  g.stroke();
  g.setLineDash([]);
  },
  { fillStart: SEE_THROUGH_RED },
);

/**
 * A highlight: its fill colour multiplied over what is under it, yellow without one; no outline, no
 * shadow. Fill starts from that yellow (white multiplied would show nothing).
 */
const highlight = boxKind<BoxItem>(
  "multiply",
  (g, it) => {
    const b = drawnBox(it);
    g.fillStyle = it.style.fill ?? YELLOW;
    g.fillRect(b.x, b.y, b.w, b.h);
  },
  { fillStart: YELLOW },
);

/** A part to hide: the renderer hides what is under it (src/draw/pixels.ts); nothing of its own is drawn. */
const obfuscate = boxKind<ObfuscateItem>("hide", () => {});

/** A box in whole picture pixels (an erase is filled pixel by pixel, so where it is never falls between pixels). */
const whole = <B extends Box>(b: B): B => {
  const x0 = Math.round(b.x);
  const y0 = Math.round(b.y);
  return { ...b, x: x0, y: y0, w: Math.round(b.x + b.w) - x0, h: Math.round(b.y + b.h) - y0 };
};

/**
 * Erase (Plan 21): a box the renderer fills from around it (src/image/touch.ts, put in before every other
 * item); nothing of its own is drawn. Always in whole pixels: drawn, moved (refilled where it lands) and
 * resized with its eight handles.
 */
const erase = boxKind<EraseItem>("touch", () => {}, {
  moved: (it, dx, dy) => ({ ...it, x: Math.round(it.x + dx), y: Math.round(it.y + dy) }),
  dragged: (it, h, p) => whole({ ...it, ...resizeBox(it, h, p) }),
  grow: (it, start, p) => whole({ ...it, x: start.x, y: start.y, w: p.x - start.x, h: p.y - start.y }),
});

const shiftBox = (b: Box, dx: number, dy: number): Box => ({ ...b, x: b.x + dx, y: b.y + dy });

/**
 * Replace text (Plan 21): its erased area is filled like an erase; it draws only its new text, in its own
 * font, where the page laid it out (src/draw/retext.ts). Dragging moves the new text (the erased area
 * stays, as in the approved mockup); a crop moves all of it. Selected by its new text, or its area.
 */
const retext: KindDef<RetextItem> = {
  layer: "touch",
  text: null,
  fillStart: WHITE,
  bounds: (it) => (it.text === "" ? it.area : it.ink),
  hit: (it, p, t) => (it.text !== "" && inside(it.ink, p, t)) || inside(it.area, p, 0),
  handles: () => [],
  moved: (it, dx, dy) => ({
    ...it,
    area: shiftBox(it.area, dx, dy),
    est: { ...it.est, left: it.est.left + dx, right: it.est.right + dx, baseline: it.est.baseline + dy },
    at: { x: it.at.x + dx, y: it.at.y + dy },
    ink: shiftBox(it.ink, dx, dy),
  }),
  dragMoved: (it, dx, dy) => ({ ...it, dx: it.dx + dx, dy: it.dy + dy, at: { x: it.at.x + dx, y: it.at.y + dy }, ink: shiftBox(it.ink, dx, dy) }),
  dragged: (it) => it,
  settled: (it) => it,
  grow: (it) => it,
  full: never,
  empty: () => false,
  drawnLength: () => Infinity,
  draw: (g, it, _w, mono) => {
    if (it.text === "") return;
    g.font = retextFont(it);
    g.textBaseline = "alphabetic";
    g.textAlign = "left";
    g.fillStyle = mono ?? it.style.stroke;
    g.fillText(it.text, it.at.x, it.at.y);
  },
};

const bubble: KindDef<BubbleItem> = {
  layer: "shape",
  // Typed from its box's top left; emptied, it keeps its box (the desktop's).
  text: { at: (it) => ({ x: norm(it).x, y: norm(it).y }), keepsEmpty: true },
  fillStart: WHITE,
  bounds: (it) => {
    const b = norm(it);
    return pointsBox([
      { x: b.x, y: b.y },
      { x: b.x + b.w, y: b.y + b.h },
      { x: it.tx, y: it.ty },
    ]);
  },
  hit: (it, p, t, w) => inside(bubble.bounds(it, w), p, t),
  handles: (it) => [...boxHandles(it), { x: it.tx, y: it.ty }],
  moved: (it, dx, dy) => ({ ...it, x: it.x + dx, y: it.y + dy, tx: it.tx + dx, ty: it.ty + dy }),
  dragged: (it, h, p) => (h === TAIL ? { ...it, tx: p.x, ty: p.y } : { ...it, ...resizeBox(it, h, p) }),
  settled: (it) => ({ ...it, ...norm(it) }),
  // The tail starts a quarter across, below the box by half its height (at least 30): the desktop's numbers.
  grow: (it, start, p) => {
    const r = norm({ x: start.x, y: start.y, w: p.x - start.x, h: p.y - start.y });
    return { ...it, x: start.x, y: start.y, w: p.x - start.x, h: p.y - start.y, tx: r.x + r.w * 0.25, ty: r.y + r.h + Math.max(r.h * 0.5, 30) };
  },
  full: never,
  empty: (it) => Math.abs(it.w) < 0.5 || Math.abs(it.h) < 0.5,
  drawnLength: dragOf,
  draw: (g, it, widthOf, mono) => {
    const r = drawnBox(it);
    const s = it.style;
    const fill = mono ?? s.fill ?? WHITE;
    const line = mono ?? s.stroke;
    // The tail's base on the side of the box facing the tail's point.
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    const tx = it.tx - cx;
    const ty = it.ty - cy;
    const spread = Math.max(Math.min(r.w, r.h) * 0.18, 6);
    const inset = s.width + 1;
    let b1: Point;
    let b2: Point;
    if (Math.abs(ty) * r.w >= Math.abs(tx) * r.h) {
      const y = ty > 0 ? r.y + r.h - inset : r.y + inset;
      b1 = { x: cx - spread, y };
      b2 = { x: cx + spread, y };
    } else {
      const x = tx > 0 ? r.x + r.w - inset : r.x + inset;
      b1 = { x, y: cy - spread };
      b2 = { x, y: cy + spread };
    }
    lineStyle(g, s.width);
    roundedBox(g, r, 12);
    g.fillStyle = fill;
    g.fill();
    g.strokeStyle = line;
    g.stroke();
    polygon(g, [b1, { x: it.tx, y: it.ty }, b2]);
    g.fillStyle = fill;
    g.fill();
    // Only the tail's two outer edges are outlined, so it joins the box cleanly.
    g.strokeStyle = line;
    for (const side of [[b1, { x: it.tx, y: it.ty }], [{ x: it.tx, y: it.ty }, b2]]) {
      polyline(g, side);
      g.stroke();
    }
    if (mono === null) {
      // The text, wrapped inside the box's padding and centred top to bottom.
      const pad = 10 + s.width;
      const lines = wrapText(it.text, s.size, Math.max(10, r.w - pad * 2), widthOf);
      const total = lines.length * lineHeight(s.size);
      const y = r.y + Math.max((r.h - total) / 2, pad / 2);
      textLines(g, lines, r.x + pad, y, s.size, s.stroke);
    }
  },
};

/** The arrow's head as the desktop draws it: min(width x 3.5 + 8, 0.6 of the length) long, 0.55 of that each side. */
const arrow = lineKind(WHITE, nearSegment, segmentBox, (g, it, _w, mono) => {
  const dx = it.x2 - it.x1;
  const dy = it.y2 - it.y1;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const head = Math.min(it.style.width * 3.5 + 8, len * 0.6);
  const half = head * 0.55;
  const bx = it.x2 - ux * head;
  const by = it.y2 - uy * head;
  const colour = mono ?? it.style.stroke;
  lineStyle(g, it.style.width);
  g.strokeStyle = colour;
  polyline(g, [
    { x: it.x1, y: it.y1 },
    { x: bx + ux, y: by + uy },
  ]);
  g.stroke();
  g.fillStyle = colour;
  polygon(g, [
    { x: it.x2, y: it.y2 },
    { x: bx - uy * half, y: by + ux * half },
    { x: bx + uy * half, y: by - ux * half },
  ]);
  g.fill();
});

const line = lineKind(WHITE, nearSegment, segmentBox, (g, it, _w, mono) => {
  lineStyle(g, it.style.width);
  g.strokeStyle = mono ?? it.style.stroke;
  polyline(g, endsOf(it));
  g.stroke();
});

const cone = lineKind(
  SEE_THROUGH_RED,
  (it, p, t) => inside(pointsBox(conePoints(...endsOf(it))), p, t),
  (it) => pointsBox(conePoints(...endsOf(it))),
  (g, it, _w, mono) => {
    lineStyle(g, it.style.width);
    polygon(g, conePoints(...endsOf(it)));
    fillAndStroke(g, it, mono);
  },
);

const slice = lineKind(
  SEE_THROUGH_RED,
  (it, p, t) => inside(pointsBox(slicePoints(...endsOf(it))), p, t),
  (it) => pointsBox(slicePoints(...endsOf(it))),
  (g, it, _w, mono) => {
    lineStyle(g, it.style.width);
    polygon(g, slicePoints(...endsOf(it)));
    fillAndStroke(g, it, mono);
  },
);

const freehand: KindDef<PenItem> = {
  layer: "shape",
  text: null,
  fillStart: WHITE,
  bounds: (it) => pointsBox(penPoints(it.pts)),
  hit: (it, p, t) => {
    // The stroke's box first: a long stroke is tested segment by segment only near it.
    if (!inside(pointsBox(penPoints(it.pts)), p, t)) return false;
    const ps = penPoints(it.pts);
    if (ps.length === 1) return Math.hypot(p.x - ps[0].x, p.y - ps[0].y) <= t;
    for (let i = 1; i < ps.length; i++) if (segmentDistance(p, ps[i - 1], ps[i]) <= t) return true;
    return false;
  },
  // Moved only, as on the desktop.
  handles: () => [],
  moved: (it, dx, dy) => ({ ...it, pts: it.pts.map((v, i) => v + (i % 2 === 0 ? dx : dy)) }),
  dragged: (it) => it,
  settled: (it) => it,
  // A point when the pointer moved 1.5 pixels or more (x plus y), as the desktop's; none past MAX_PEN_POINTS.
  grow: (it, _start, p) => {
    const n = it.pts.length;
    if (n >= MAX_PEN_POINTS * 2) return it;
    if (Math.abs(it.pts[n - 2] - p.x) + Math.abs(it.pts[n - 1] - p.y) < 1.5) return it;
    return { ...it, pts: [...it.pts, p.x, p.y] };
  },
  full: (it) => it.pts.length >= MAX_PEN_POINTS * 2,
  empty: (it) => it.pts.length < 4,
  // How far the pointer travelled from where it was pressed, at its farthest: a shaky click draws nothing
  // (the desktop's stroke starts only once the pointer is dragged).
  drawnLength: (it) => {
    let most = 0;
    for (let i = 2; i + 1 < it.pts.length; i += 2) most = Math.max(most, Math.abs(it.pts[i] - it.pts[0]) + Math.abs(it.pts[i + 1] - it.pts[1]));
    return most;
  },
  draw: (g, it, _w, mono) => {
    lineStyle(g, it.style.width);
    g.strokeStyle = mono ?? it.style.stroke;
    polyline(g, penPoints(it.pts));
    g.stroke();
  },
};

const text: KindDef<TextItem> = {
  layer: "shape",
  text: { at: (it) => ({ x: it.x, y: it.y }), keepsEmpty: false },
  fillStart: WHITE,
  bounds: (it, widthOf) => {
    const m = measureText(it.text, it.style.size, widthOf);
    return { x: it.x, y: it.y, w: m.w, h: m.h };
  },
  hit: (it, p, t, w) => inside(text.bounds(it, w), p, t),
  handles: () => [],
  moved: (it, dx, dy) => ({ ...it, x: it.x + dx, y: it.y + dy }),
  dragged: (it) => it,
  settled: (it) => it,
  grow: (it) => it,
  full: never,
  empty: () => false,
  drawnLength: () => Infinity,
  draw: (g, it, widthOf, mono) => {
    const m = measureText(it.text, it.style.size, widthOf);
    if (it.style.fill !== null) {
      g.fillStyle = mono ?? it.style.fill;
      g.fillRect(it.x - 4, it.y - 2, m.w + 8, m.h + 4);
    }
    textLines(g, linesOf(it.text), it.x, it.y, it.style.size, mono ?? it.style.stroke);
  },
};

/** The radius of a step's circle: 0.8 of its size. */
export const stepRadius = (size: number) => size * 0.8;

const step: KindDef<StepItem> = {
  layer: "shape",
  text: null,
  fillStart: WHITE,
  bounds: (it) => {
    const r = stepRadius(it.style.size) + it.style.width / 2;
    return { x: it.x - r, y: it.y - r, w: 2 * r, h: 2 * r };
  },
  hit: (it, p, t, w) => inside(step.bounds(it, w), p, t),
  handles: () => [],
  moved: (it, dx, dy) => ({ ...it, x: it.x + dx, y: it.y + dy }),
  dragged: (it) => it,
  settled: (it) => it,
  grow: (it) => it,
  full: never,
  empty: () => false,
  drawnLength: () => Infinity,
  draw: (g, it, widthOf, mono) => {
    g.fillStyle = mono ?? it.style.stroke;
    g.beginPath();
    g.arc(it.x, it.y, stepRadius(it.style.size), 0, Math.PI * 2);
    g.fill();
    const label = String(it.n);
    const w = measureText(label, it.style.size, widthOf).w;
    textLines(g, [label], it.x - w / 2, it.y - lineHeight(it.style.size) / 2, it.style.size, mono ?? WHITE);
  },
};

/** Every kind, by its name (each typed for its own items where it is defined above). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const KINDS: Readonly<Record<Kind, KindDef<any>>> = {
  rect,
  ellipse,
  circle,
  group,
  highlight,
  obfuscate,
  bubble,
  arrow,
  line,
  cone,
  slice,
  freehand,
  text,
  step,
  erase,
  retext,
};

/** The definition of an item's kind, typed for that item. */
export const kindOf = <I extends Item>(it: I) => KINDS[it.kind] as unknown as KindDef<I>;
