// The touch-up tools' fills in the image editor (Plan 21), without a document: which part of the picture
// each Erase and Replace text needs, what the engine (src/touch/) reads there, what the worker answers,
// and the queue that keeps one job at a time in the worker. The page (src/image/main.ts) gives it the
// picture's pixels and a worker; the worker (src/image/touch-worker.ts) runs `answer`. Tested in
// test/touch-fill.test.ts and test/touch-privacy.test.ts with the real engine.
//
// The rules it keeps:
// - The engine reads the ORIGINAL picture only (never an annotation, never a pixel inside the box), so an
//   arrow over an erase stays an arrow. An applied crop is the picture's edge: the engine is given the
//   picture shown (coordinates on it) and never reads what the crop removed; the crop is part of a job.
// - Every Obfuscate area is hidden in what the engine reads, as the renderer hides it on the picture, and
//   before any hiding every touch-up's patch is made a fixed neutral colour (NEUTRAL), so nothing inside
//   a touch-up reaches a block mean or a blur, for that touch-up or for any other.
// - Touch-ups that would read each other's boxes (the work area of one reaching the patch of another)
//   are filled as one box around them all, so no fill ever reads what another one erased.
// - The worker is sent only the part of the picture the engine reads (its work area, or a text box and
//   its ring), and answers exactly what the engine answers on the whole picture: the picture it is
//   given keeps the whole picture's coordinates (everything before the part left empty), so the
//   engine's clipping and its grain's seed are the same.
// - An empty patch (invalid, outside, large) is refused before anything is sent: nothing was erased.
import { kindOf } from "../draw/kinds.ts";
import { REPLACE_TEXT_OFFERED } from "../draw/features.ts";
import { norm, type Box, type Crop, type FillMode, type HideAs, type Item, type Typeface } from "../draw/model.ts";
import { TOUCH_NEUTRAL, blocksOver, hideArea, pixelArea } from "../draw/pixels.ts";
import { BAND, ERASE_MAX_WORK_PIXELS, PAD, TEXT_MAX_BOX_PIXELS, TEXT_MIN_SIDE, TEXT_RING } from "../touch/constants.ts";
import { eraseWithStats, span, type EraseReason, type Picture } from "../touch/erase.ts";
import { analyseText, type TextAnalysis } from "../touch/text.ts";

/** A rectangle of whole pixels. */
export type Rect = { x: number; y: number; w: number; h: number };

const clampInt = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const meets = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const common = (a: Rect, b: Rect): Rect | null => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
};

/** What the engine does with an erase box on a SW x SH picture (SPEC.md sections 0 and 1, steps 1 to 5): its refusal, or its patch and work area. */
export type EraseArea = { reason: "invalid" | "outside" | "large" } | { reason: "ok"; patch: Rect; work: Rect };

export function eraseArea(box: Box, SW: number, SH: number): EraseArea {
  if (box === null || typeof box !== "object") return { reason: "invalid" };
  const sx = span(box.x, box.w);
  const sy = span(box.y, box.h);
  if (sx === null || sy === null) return { reason: "invalid" };
  const fx0 = Math.floor(sx[0]), fx1 = Math.ceil(sx[1]), fy0 = Math.floor(sy[0]), fy1 = Math.ceil(sy[1]);
  if (fx0 >= SW || fx1 <= 0 || fy0 >= SH || fy1 <= 0) return { reason: "outside" };
  const x0 = clampInt(fx0 - PAD, 0, SW), y0 = clampInt(fy0 - PAD, 0, SH);
  const x1 = clampInt(fx1 + PAD, 0, SW), y1 = clampInt(fy1 + PAD, 0, SH);
  const ox = Math.max(0, x0 - BAND), oy = Math.max(0, y0 - BAND);
  const work = { x: ox, y: oy, w: Math.min(SW, x1 + BAND) - ox, h: Math.min(SH, y1 + BAND) - oy };
  if (work.w * work.h > ERASE_MAX_WORK_PIXELS) return { reason: "large" };
  return { reason: "ok", patch: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, work };
}

/** What the engine reads of a text box on a SW x SH picture (SPEC.md section 8, steps 1 to 3): its refusal, or the box and its ring. */
export type TextRegion = { reason: "invalid" | "small" | "large" } | { reason: "ok"; ring: Rect; box: Rect };

export function textRegion(box: Box, SW: number, SH: number): TextRegion {
  if (box === null || typeof box !== "object") return { reason: "invalid" };
  const sx = span(box.x, box.w);
  const sy = span(box.y, box.h);
  if (sx === null || sy === null) return { reason: "invalid" };
  const x0 = clampInt(Math.floor(sx[0] + 0.5), 0, SW), x1 = clampInt(Math.floor(sx[1] + 0.5), 0, SW);
  const y0 = clampInt(Math.floor(sy[0] + 0.5), 0, SH), y1 = clampInt(Math.floor(sy[1] + 0.5), 0, SH);
  const w = x1 - x0, h = y1 - y0;
  if (w < TEXT_MIN_SIDE || h < TEXT_MIN_SIDE) return { reason: "small" };
  if (w * h > TEXT_MAX_BOX_PIXELS) return { reason: "large" };
  const rx = Math.max(0, x0 - TEXT_RING), ry = Math.max(0, y0 - TEXT_RING);
  return { reason: "ok", ring: { x: rx, y: ry, w: Math.min(SW, x1 + TEXT_RING) - rx, h: Math.min(SH, y1 + TEXT_RING) - ry }, box: { x: x0, y: y0, w, h } };
}

/** An Obfuscate area as the picture shows it, in the loaded picture's pixels. */
export type Hide = Rect & { mode: HideAs };

/** The colour every touch-up's patch is made before any hiding is computed (the renderer's too). */
export const NEUTRAL = TOUCH_NEUTRAL;

/**
 * One fill the worker makes: the box, how, the areas hidden in what it reads, the touch-up patches made
 * neutral there, the hiding's block scale, the engine's patch and work area; all in the job's own
 * coordinates, which are the loaded picture's for a job away from the crop's edges (so a crop changes
 * nothing of it, its grain included) and the picture shown's for one at an edge (the crop is the picture
 * there). `origin` is where the job's coordinates start in the loaded picture (for reading it), `shift`
 * how far they are from the picture shown's (for putting the patch in).
 */
export type FillJob = { key: string; box: Rect; mode: FillMode; hides: Hide[]; holes: Rect[]; block: { w: number; h: number }; patch: Rect; work: Rect; origin: { x: number; y: number }; shift: { x: number; y: number } };

/**
 * Every touch-up's fill: the jobs by key, each item's job and its own part of that job's patch (on the
 * picture shown), the items refused ("large" alone, "joint" only with a neighbour), the items wholly outside
 * the picture shown (cropped away: nothing to fill), every touch-up's patch (made neutral before hiding),
 * and the Obfuscate items hidden before the touch-ups are put in (firstPassOf).
 */
export type Plan = { jobs: Map<string, FillJob>; parts: Map<number, { key: string; part: Rect }>; refused: Map<number, "invalid" | "large" | "joint">; outside: Set<number>; holes: Map<number, Rect>; firstPass: Set<number> };

/** The picture shown: its crop of the loaded picture (W x H), the loaded picture's size, and which load it is (a new picture after a replace). */
export type View = { crop: Crop; W: number; H: number; picture: { w: number; h: number }; generation: number };

/** A touch-up's box on the picture shown. */
const touchBox = (it: Item): Box | null => (it.kind === "erase" ? norm(it) : it.kind === "retext" ? it.area : null);

type IdHide = Hide & { id: number };

/** Every Obfuscate area as the renderer hides it (clipped to the picture shown), on the picture shown, in the list's order. */
function hidesOf(items: readonly Item[], v: View): IdHide[] {
  const out: IdHide[] = [];
  for (const it of items) {
    if (it.kind !== "obfuscate") continue;
    const a = pixelArea(it, v.W, v.H);
    if (a !== null) out.push({ id: it.id, x: a.x, y: a.y, w: a.w, h: a.h, mode: it.mode });
  }
  return out;
}

/** The hidden areas that change what is read in `r`: those over it, and any over one of those (hidden after one another, as drawn). */
function hidesOver<H extends Rect>(all: readonly H[], r: Rect): H[] {
  const take = all.map((h) => meets(h, r));
  for (let grew = true; grew; ) {
    grew = false;
    for (let i = 0; i < all.length; i++) {
      if (take[i]) continue;
      if (all.some((h, j) => take[j] && meets(h, all[i]))) {
        take[i] = true;
        grew = true;
      }
    }
  }
  return all.filter((_, i) => take[i]);
}

/**
 * The one rule for the hiding done before the touch-ups are put in, which the renderer draws and every fill
 * reads alike: every hidden area that meets a zone (a touch-up's work area, which holds its patch), and
 * every hidden area overlapping one of those. The ids of those areas.
 */
export function firstPassOf(hides: readonly (Rect & { id: number })[], zones: readonly Rect[]): Set<number> {
  const ids = new Set<number>();
  for (const z of zones) for (const h of hidesOver(hides, z)) ids.add(h.id);
  return ids;
}

const plain = (h: IdHide): Hide => ({ x: h.x, y: h.y, w: h.w, h: h.h, mode: h.mode });
const moveRect = <R extends Rect>(r: R, dx: number, dy: number): R => ({ ...r, x: r.x + dx, y: r.y + dy });

/** The hiding's block scale: the loaded picture's size, as the renderer's (hideScale). */
const blockOf = (v: View) => ({ w: Math.max(v.picture.w, v.W), h: Math.max(v.picture.h, v.H) });

/** Every touch-up's patch on the picture shown (made neutral before hiding, and shown neutral until filled). */
export const holesOf = (p: Plan): Rect[] => [...p.holes.values()];

/** Whether a work area reaches an edge of the W x H picture shown (an applied crop's edge, or the picture's). */
const atEdge = (r: Rect, W: number, H: number) => r.x <= 0 || r.y <= 0 || r.x + r.w >= W || r.y + r.h >= H;

/**
 * The fills the items need on the picture shown (an applied crop is the picture). Each touch-up is one job;
 * those that would read each other's boxes are one job around them all (filled smooth if any of them is);
 * a job the engine would refuse refuses its items.
 */
export function planFills(items: readonly Item[], v: View): Plan {
  const plan: Plan = { jobs: new Map(), parts: new Map(), refused: new Map(), outside: new Set(), holes: new Map(), firstPass: new Set() };
  type Node = { ids: number[]; box: Rect; mode: FillMode; patch: Rect; work: Rect };
  const nodes: Node[] = [];
  for (const it of items) {
    const b = touchBox(it);
    if (b === null) continue;
    const box = { x: b.x, y: b.y, w: b.w, h: b.h };
    const area = eraseArea(box, v.W, v.H);
    if (area.reason === "outside") plan.outside.add(it.id);
    else if (area.reason !== "ok") plan.refused.set(it.id, area.reason);
    else {
      plan.holes.set(it.id, area.patch);
      nodes.push({ ids: [it.id], box, mode: (it as { mode: FillMode }).mode, patch: area.patch, work: area.work });
    }
  }
  for (let merged = true; merged; ) {
    merged = false;
    outer: for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        if (!meets(a.work, b.patch) && !meets(b.work, a.patch)) continue;
        const x = Math.min(a.box.x, b.box.x), y = Math.min(a.box.y, b.box.y);
        const box = { x, y, w: Math.max(a.box.x + a.box.w, b.box.x + b.box.w) - x, h: Math.max(a.box.y + a.box.h, b.box.y + b.box.h) - y };
        const area = eraseArea(box, v.W, v.H);
        nodes.splice(j, 1);
        if (area.reason !== "ok") {
          nodes.splice(i, 1);
          for (const id of [...a.ids, ...b.ids]) plan.refused.set(id, "joint");
        } else nodes[i] = { ids: [...a.ids, ...b.ids], box, mode: a.mode === "lines" && b.mode === "lines" ? "lines" : "smooth", patch: area.patch, work: area.work };
        merged = true;
        break outer;
      }
    }
  }
  for (const id of plan.refused.keys()) plan.holes.delete(id);
  const allHides = hidesOf(items, v);
  plan.firstPass = firstPassOf(allHides, nodes.map((n) => n.work));
  const first = allHides.filter((h) => plan.firstPass.has(h.id));
  const block = blockOf(v);
  for (const n of nodes) {
    const hides = hidesOver(first, n.work);
    const holes = [...plan.holes.values()].filter((h) => meets(h, n.work) || hides.some((d) => meets(d, h)));
    // Away from every edge of the picture shown, a job is the loaded picture's own: a crop changes nothing of it.
    const own = !atEdge(n.work, v.W, v.H);
    const d = own ? { x: v.crop.x, y: v.crop.y } : { x: 0, y: 0 };
    const job = {
      box: moveRect(n.box, d.x, d.y),
      mode: n.mode,
      hides: hides.map((h) => moveRect(plain(h), d.x, d.y)),
      holes: holes.map((h) => moveRect(h, d.x, d.y)),
      block,
      patch: moveRect(n.patch, d.x, d.y),
      work: moveRect(n.work, d.x, d.y),
      origin: own ? { x: 0, y: 0 } : { x: v.crop.x, y: v.crop.y },
      shift: d,
    };
    const key = JSON.stringify([v.generation, own ? null : v.crop, job.box, job.mode, job.hides, job.holes, block]);
    plan.jobs.set(key, { key, ...job });
    for (const id of n.ids) plan.parts.set(id, { key, part: plan.holes.get(id)! });
  }
  // Parts in the list's order.
  plan.parts = new Map(items.filter((it) => plan.parts.has(it.id)).map((it) => [it.id, plan.parts.get(it.id)!]));
  return plan;
}

/** A Replace text reading on the picture shown: the box, the part read (the box and its ring), the areas hidden there and the touch-ups made neutral, the typeface, the crop's place. */
export type TextJob = { box: Box; region: Rect; hides: Hide[]; holes: Rect[]; block: { w: number; h: number }; typeface: Typeface; origin: { x: number; y: number } };

/** How much of a box a touch-up's patch may cover and the box still be read: a sliver along its side, at most this many pixels deep. */
export const SLIVER = 2;

/**
 * The reading of the old text in `box` (dragged on the picture shown, which an applied crop is), or why the
 * engine would refuse it before reading; or "covered": the box lies over an earlier touch-up's patch (more
 * than a sliver), where what is left to read is that touch-up, not old text. Every touch-up patch the box,
 * its ring or a hidden area there meets is made neutral in what is read, as for a fill.
 *
 * The accepted case: a Replace text made first keeps its guesses (colour, size, place) when an Erase is
 * drawn over its area later; the person saw them, and accepted them, before anything was erased there.
 */
export function textJob(box: Box, items: readonly Item[], v: View, typeface: Typeface): TextJob | { refused: "invalid" | "small" | "large" | "covered" } {
  let r = textRegion(box, v.W, v.H);
  if (r.reason !== "ok") return { refused: r.reason };
  const patches = [...planFills(items, v).holes.values()];
  // A box over a patch, more than a sliver: refused. A sliver along a side: the box made smaller by it, so
  // the engine never reads the neutral strip inside its box (the patch stays neutral in its ring).
  let read: Rect = r.box;
  for (const h of patches) {
    const c = common(h, read);
    if (c === null) continue;
    if (c.w > SLIVER && c.h > SLIVER) return { refused: "covered" };
    const cut: Rect[] = [];
    if (c.w <= SLIVER && c.x === read.x) cut.push({ ...read, x: read.x + c.w, w: read.w - c.w });
    if (c.w <= SLIVER && c.x + c.w === read.x + read.w) cut.push({ ...read, w: read.w - c.w });
    if (c.h <= SLIVER && c.y === read.y) cut.push({ ...read, y: read.y + c.h, h: read.h - c.h });
    if (c.h <= SLIVER && c.y + c.h === read.y + read.h) cut.push({ ...read, h: read.h - c.h });
    // A strip inside the box, along no side of it: nothing honest to read either.
    if (cut.length === 0) return { refused: "covered" };
    read = cut.sort((a, b) => b.w * b.h - a.w * a.h)[0];
  }
  if (read !== r.box) {
    r = textRegion(read, v.W, v.H);
    if (r.reason !== "ok") return { refused: r.reason };
  }
  const hides = hidesOver(hidesOf(items, v), r.ring).map(plain);
  const holes = patches.filter((h) => meets(h, r.ring) || hides.some((d) => meets(d, h)));
  return { box: { x: read.x, y: read.y, w: read.w, h: read.h }, region: r.ring, hides, holes, block: blockOf(v), typeface, origin: { x: v.crop.x, y: v.crop.y } };
}

/**
 * What the engine reads in `region`: the original picture (`read` gives its pixels, RGBA), with every
 * touch-up patch in `holes` made NEUTRAL and then every hidden area hidden in it as the renderer hides it,
 * one after another in the list's order, each block of it that a patch reaches made NEUTRAL as a whole.
 */
export function sourceOf(region: Rect, hides: readonly Hide[], holes: readonly Rect[], block: { w: number; h: number }, read: (r: Rect) => Uint8ClampedArray): Uint8ClampedArray {
  const copyInto = (to: Uint8ClampedArray, tr: Rect, from: Uint8ClampedArray, fr: Rect) => {
    const c = common(tr, fr);
    if (c === null) return;
    for (let y = 0; y < c.h; y++) {
      const s = ((c.y + y - fr.y) * fr.w + (c.x - fr.x)) * 4;
      to.set(from.subarray(s, s + c.w * 4), ((c.y + y - tr.y) * tr.w + (c.x - tr.x)) * 4);
    }
  };
  const neutral = (to: Uint8ClampedArray, tr: Rect, rects: readonly Rect[] = holes) => {
    for (const h of rects) {
      const c = common(tr, h);
      if (c === null) continue;
      for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) to.set(NEUTRAL, ((c.y + y - tr.y) * tr.w + (c.x + x - tr.x)) * 4);
    }
  };
  const done: Uint8ClampedArray[] = [];
  hides.forEach((h, i) => {
    const d = read(h);
    neutral(d, h);
    for (let j = 0; j < i; j++) copyInto(d, h, done[j], hides[j]);
    // Every block a touch-up reaches made neutral as a whole, as the renderer makes it.
    neutral(d, h, holes.map((o) => blocksOver(h, o, block.w, block.h)).filter((c) => c !== null));
    hideArea(d, h.w, h.h, h.mode, block.w, block.h);
    done.push(d);
  });
  const out = read(region);
  neutral(out, region);
  hides.forEach((h, i) => copyInto(out, region, done[i], h));
  return out;
}

/** A job sent to the worker: the part of the picture read (in the picture's coordinates) and its pixels, and the engine's input. */
export type FillRequest =
  | { id: number; job: "erase"; region: Rect; data: ArrayBuffer; box: Box; mode: FillMode }
  | { id: number; job: "text"; region: Rect; data: ArrayBuffer; box: Box; typeface: Typeface };

/** The worker's answer: the engine's patch (its bytes handed over) and whether the area was busy, or its reading; or a failure. */
export type FillAnswer =
  | { id: number; ok: false }
  | { id: number; ok: true; job: "erase"; patch: { x: number; y: number; w: number; h: number; data: ArrayBuffer; reason: EraseReason }; busy: boolean }
  | { id: number; ok: true; job: "text"; analysis: TextAnalysis };

/**
 * The most pixels of a picture given to the engine in the whole picture's coordinates (everything before
 * the part left empty, so its grain's seed is the whole picture's): past it, the part is given as a
 * picture of its own and the answer moved back (the same patch, its grain seeded from the part's place).
 */
export const PADDED_MAX_PIXELS = 4_000_000;

/** The picture the engine is given, and how far its coordinates are from the picture's. */
function picture(region: Rect, data: ArrayBuffer, padded: boolean): { pic: Picture; dx: number; dy: number } {
  const src = new Uint8ClampedArray(data);
  if (!Number.isInteger(region.x) || !Number.isInteger(region.y) || !Number.isInteger(region.w) || !Number.isInteger(region.h) || region.x < 0 || region.y < 0 || region.w < 1 || region.h < 1 || src.length !== region.w * region.h * 4) throw new Error("bad region");
  if (!padded) return { pic: { width: region.w, height: region.h, data: src }, dx: region.x, dy: region.y };
  const width = region.x + region.w;
  const height = region.y + region.h;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < region.h; y++) out.set(src.subarray(y * region.w * 4, (y + 1) * region.w * 4), ((region.y + y) * width + region.x) * 4);
  return { pic: { width, height, data: out }, dx: 0, dy: 0 };
}

const shifted = (b: Box, dx: number, dy: number): Box => ({ x: b.x - dx, y: b.y - dy, w: b.w, h: b.h });

/**
 * The worker's work: the engine on the part sent, as on the whole picture. A text reading is always given
 * the part alone (the engine reads only the box and its ring, and has no seed: the same answer, moved
 * back); an erase is given the whole picture's coordinates up to PADDED_MAX_PIXELS. Throws on a request it cannot read.
 */
export function answer(req: FillRequest, paddedMax = PADDED_MAX_PIXELS): FillAnswer {
  if (req === null || typeof req !== "object" || !(req.data instanceof ArrayBuffer)) throw new Error("bad request");
  // Replace text not offered (REPLACE_TEXT_OFFERED, src/draw/features.ts): a reading is refused and the
  // engine's text code is never run.
  if (req.job === "text") return REPLACE_TEXT_OFFERED ? answerText(req) : notOffered();
  return answerErase(req, paddedMax);
}

const notOffered = (): never => {
  throw new Error("not offered");
};

/** As answer, a reading answered whatever the switch: Replace text's own rules, kept and tested for when it is offered again. */
export function answerOffered(req: FillRequest, paddedMax = PADDED_MAX_PIXELS): FillAnswer {
  if (req === null || typeof req !== "object" || !(req.data instanceof ArrayBuffer)) throw new Error("bad request");
  return req.job === "text" ? answerText(req) : answerErase(req, paddedMax);
}

function answerText(req: FillRequest & { job: "text" }): FillAnswer {
  const { pic, dx, dy } = picture(req.region, req.data, false);
  const a = analyseText(pic, shifted(req.box, dx, dy), req.typeface);
  const ink = a.found ? { left: a.ink.left + dx, right: a.ink.right + dx, top: a.ink.top + dy, baseline: a.ink.baseline + dy, bottom: a.ink.bottom + dy } : a.ink;
  return { id: req.id, ok: true, job: "text", analysis: { ...a, ink } };
}

function answerErase(req: FillRequest, paddedMax: number): FillAnswer {
  if (req.job !== "erase") throw new Error("bad job");
  const { pic, dx, dy } = picture(req.region, req.data, (req.region.x + req.region.w) * (req.region.y + req.region.h) <= paddedMax);
  const { patch, stats } = eraseWithStats(pic, shifted(req.box, dx, dy), req.mode);
  const bytes = patch.data.byteOffset === 0 && patch.data.byteLength === patch.data.buffer.byteLength ? patch.data.buffer : patch.data.slice().buffer;
  const moved = patch.w > 0 ? { x: patch.x + dx, y: patch.y + dy } : { x: 0, y: 0 };
  return { id: req.id, ok: true, job: "erase", patch: { ...moved, w: patch.w, h: patch.h, data: bytes as ArrayBuffer, reason: patch.reason }, busy: stats.noisy };
}

/**
 * The items the editor takes: with Replace text not offered (REPLACE_TEXT_OFFERED), any Replace text object
 * it is handed (an undo or redo step, anything restored) is left out, never filled, drawn or saved.
 */
export const offeredItems = (items: readonly Item[], replaceText = REPLACE_TEXT_OFFERED): Item[] => items.filter((it) => replaceText || it.kind !== "retext");

/** The bytes an answer hands over to the page rather than copying. */
export const transferOf = (a: FillAnswer): ArrayBuffer[] => (a.ok && a.job === "erase" ? [a.patch.data] : []);

/**
 * What the queue needs from the page: a worker to post to, the loaded picture's pixels, an image of a patch
 * for the canvas, word of fills done or failed; and, optionally, a timer and a way to start the worker again.
 */
export type FillIO<I> = {
  post(req: FillRequest, transfer: ArrayBuffer[]): void;
  read(r: Rect): Uint8ClampedArray;
  image(data: Uint8ClampedArray, w: number, h: number): I;
  changed(keys: string[]): void;
  later?(fn: () => void, ms: number): () => void;
  restart?(): void;
};

/** A patch part to put into the picture shown: whose it is, the image, where its top left goes, and the part of it put. */
export type Put<I> = { id: number; image: I; x: number; y: number; dx: number; dy: number; dw: number; dh: number };

type Entry<I> = { state: "pending" | "ready" | "failed"; job: FillJob; wanted: number; used: number; image: I | null; patch: Rect | null; busy: boolean; bytes: number; retry: boolean };

/** The patches kept that no object needs now (for Undo and Redo), at most this many bytes. */
export const KEPT_BYTES = 48_000_000;
/** How long the worker has for one job before it is taken as lost (the engine's cap takes seconds). */
export const JOB_MS = 60_000;

/**
 * The fills: one job in the worker at a time (so a newer request for an object never waits behind an
 * older one that is no longer wanted: what is not wanted any more is dropped before it is sent), newest
 * first, a text reading before any fill (a newer reading supersedes one waiting); answers kept by their
 * job, so Undo back to a place is filled at once; a failed job stays failed until what is wanted
 * changes; a job not answered within JOB_MS fails and the worker is started again.
 */
export class Fills<I> {
  private cache = new Map<string, Entry<I>>();
  private parts = new Map<number, { key: string; part: Rect }>();
  private jobs = new Map<string, FillJob>();
  private wanted = new Set<string>();
  private texts: { job: TextJob; resolve: (a: TextAnalysis | null) => void }[] = [];
  private flight: { id: number; key: string | null; resolve: ((a: TextAnalysis | null) => void) | null; stop: (() => void) | null } | null = null;
  private waiters: (() => void)[] = [];
  private ids = 0;
  private clock = 0;

  constructor(
    private readonly io: FillIO<I>,
    private readonly keptBytes = KEPT_BYTES,
  ) {}

  /**
   * The fills the items need now (planFills): new jobs are queued newest first, jobs no longer wanted and
   * not yet sent are dropped. Failed jobs are tried again only when asked (`retry`: a change was committed),
   * after every new job.
   */
  plan(p: Plan, opts: { retry?: boolean } = {}): void {
    const tick = ++this.clock;
    this.parts = p.parts;
    this.jobs = p.jobs;
    this.wanted = new Set(p.jobs.keys());
    for (const [key, job] of p.jobs) {
      const e = this.cache.get(key);
      if (e === undefined) this.cache.set(key, { state: "pending", job, wanted: tick, used: tick, image: null, patch: null, busy: false, bytes: 0, retry: false });
      else {
        e.used = tick;
        if (e.state === "failed" && opts.retry === true && this.flight?.key !== key) {
          e.state = "pending";
          e.wanted = tick;
          e.retry = true;
        }
      }
    }
    for (const [key, e] of this.cache) if (e.state !== "ready" && !this.wanted.has(key) && this.flight?.key !== key) this.cache.delete(key);
    this.trim();
    this.pump();
    this.settle();
  }

  /** An item's fill: ready (its patch is put), pending, failed (nothing was erased), or none (no touch-up, refused, or cropped away). */
  state(id: number): "ready" | "pending" | "failed" | "none" {
    const p = this.parts.get(id);
    if (p === undefined) return "none";
    return this.cache.get(p.key)?.state ?? "pending";
  }

  /** The key an item's fill is, or null. */
  keyOf(id: number): string | null {
    return this.parts.get(id)?.key ?? null;
  }

  /** Whether the area around an item's fill was busy (a smooth blend with grain, to check closely). */
  busy(id: number): boolean {
    const p = this.parts.get(id);
    return p !== undefined && this.cache.get(p.key)?.busy === true;
  }

  /** Whether any fill wanted now failed. */
  failed(): boolean {
    for (const k of this.wanted) if (this.cache.get(k)?.state === "failed") return true;
    return false;
  }

  /** Whether any fill wanted now is still being made. */
  pending(): boolean {
    for (const k of this.wanted) if (this.cache.get(k)?.state !== "ready" && this.cache.get(k)?.state !== "failed") return true;
    return false;
  }

  /**
   * The parts to put into the picture shown, in the list's order; `skip`, items being dragged; `current`,
   * when given, the jobs of the plan now (during a drag the queue keeps its last plan: a patch of a job no
   * longer in the plan is not put, so its place shows neutral, never old pixels).
   */
  puts(skip: ReadonlySet<number> = new Set(), current: ReadonlySet<string> | null = null): Put<I>[] {
    const out: Put<I>[] = [];
    for (const [id, p] of this.parts) {
      if (skip.has(id) || (current !== null && !current.has(p.key))) continue;
      const e = this.cache.get(p.key);
      if (e === undefined || e.state !== "ready" || e.image === null || e.patch === null) continue;
      // Where the job's coordinates lie on the picture shown now (a patch kept from before a crop is the same patch).
      const shift = this.jobs.get(p.key)?.shift ?? e.job.shift;
      const x = e.patch.x - shift.x;
      const y = e.patch.y - shift.y;
      out.push({ id, image: e.image, x, y, dx: p.part.x - x, dy: p.part.y - y, dw: p.part.w, dh: p.part.h });
    }
    return out;
  }

  /** Resolves once no fill wanted now is still being made (each ready or failed). */
  idle(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.settle();
    });
  }

  /** Reads the old text of a Replace text: the engine's reading, or null when the worker failed or a newer reading superseded it. */
  readText(job: TextJob): Promise<TextAnalysis | null> {
    for (const t of this.texts.splice(0)) t.resolve(null);
    return new Promise((resolve) => {
      this.texts.push({ job, resolve });
      this.pump();
    });
  }

  /** The worker's answer to the job it holds (any other is ignored). */
  answer(a: FillAnswer): void {
    const f = this.flight;
    if (f === null || a === null || typeof a !== "object" || a.id !== f.id) return;
    this.flight = null;
    f.stop?.();
    if (f.resolve !== null) f.resolve(a.ok && a.job === "text" ? a.analysis : null);
    else if (f.key !== null) {
      const e = this.cache.get(f.key);
      if (e !== undefined) {
        if (a.ok && a.job === "erase" && a.patch.w > 0 && a.patch.h > 0 && a.patch.data.byteLength === a.patch.w * a.patch.h * 4) {
          e.state = "ready";
          e.image = this.io.image(new Uint8ClampedArray(a.patch.data), a.patch.w, a.patch.h);
          e.patch = { x: a.patch.x, y: a.patch.y, w: a.patch.w, h: a.patch.h };
          e.busy = a.busy;
          e.bytes = a.patch.data.byteLength;
        } else e.state = "failed";
        this.io.changed([f.key]);
      }
    }
    this.trim();
    this.pump();
    this.settle();
  }

  /** The worker stopped (it failed or could not start): the job it held failed; the next goes to a new one. */
  lost(): void {
    const f = this.flight;
    this.flight = null;
    if (f !== null) {
      f.stop?.();
      if (f.resolve !== null) f.resolve(null);
      else if (f.key !== null) {
        const e = this.cache.get(f.key);
        if (e !== undefined) e.state = "failed";
        this.io.changed([f.key]);
      }
    }
    this.pump();
    this.settle();
  }

  /** Forgets every patch kept (a new picture is loaded). */
  clear(): void {
    for (const [k] of this.cache) if (this.flight?.key !== k) this.cache.delete(k);
    this.parts = new Map();
    this.jobs = new Map();
    this.wanted = new Set();
    this.settle();
  }

  private send(req: FillRequest, key: string | null, resolve: ((a: TextAnalysis | null) => void) | null): void {
    this.flight = { id: req.id, key, resolve, stop: null };
    const flight = this.flight;
    flight.stop =
      this.io.later?.(() => {
        if (this.flight !== flight) return;
        this.io.restart?.();
        this.lost();
      }, JOB_MS) ?? null;
    this.io.post(req, [req.data]);
  }

  private pump(): void {
    if (this.flight !== null) return;
    const text = this.texts.shift();
    const id = ++this.ids;
    const bytes = (d: Uint8ClampedArray) => (d.byteOffset === 0 && d.byteLength === d.buffer.byteLength ? d.buffer : d.slice().buffer) as ArrayBuffer;
    const reader = (o: { x: number; y: number }) => (r: Rect) => this.io.read({ x: r.x + o.x, y: r.y + o.y, w: r.w, h: r.h });
    if (text !== undefined) {
      try {
        const t = text.job;
        const data = bytes(sourceOf(t.region, t.hides, t.holes, t.block, reader(t.origin)));
        this.send({ id, job: "text", region: t.region, data, box: t.box, typeface: t.typeface }, null, text.resolve);
      } catch {
        this.flight = { id, key: null, resolve: text.resolve, stop: null };
        this.lost();
      }
      return;
    }
    let next: Entry<I> | null = null;
    for (const k of this.wanted) {
      const e = this.cache.get(k);
      // New jobs first, newest first; jobs tried again after them.
      if (e !== undefined && e.state === "pending" && (next === null || (next.retry && !e.retry) || (next.retry === e.retry && e.wanted > next.wanted))) next = e;
    }
    if (next === null) return;
    const job = next.job;
    try {
      const data = bytes(sourceOf(job.work, job.hides, job.holes, job.block, reader(job.origin)));
      this.send({ id, job: "erase", region: job.work, data, box: job.box, mode: job.mode }, job.key, null);
    } catch {
      this.flight = { id, key: job.key, resolve: null, stop: null };
      this.lost();
    }
  }

  private settle(): void {
    if (this.pending() || this.waiters.length === 0) return;
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  /** Drops the least recently used patches no object needs now, past `keptBytes`. */
  private trim(): void {
    let total = 0;
    for (const [k, e] of this.cache) if (!this.wanted.has(k)) total += e.bytes;
    if (total <= this.keptBytes) return;
    const old = [...this.cache.entries()].filter(([k, e]) => !this.wanted.has(k) && e.state === "ready").sort((a, b) => a[1].used - b[1].used);
    for (const [k, e] of old) {
      if (total <= this.keptBytes) break;
      this.cache.delete(k);
      total -= e.bytes;
    }
  }
}

/**
 * When the page plans its fills (round 2): nothing new is planned while anything is dragged (a drag commits
 * nothing until it is let go, and nothing is sent meanwhile), and failed fills tried again once per committed change
 * (a new state of the items: a step recorded, Undo, Redo), never on a mere redraw.
 */
export class FillPolicy {
  private last: number | null = null;

  tick(dragging: boolean, version: number): { plan: boolean; retry: boolean } {
    if (dragging) return { plan: false, retry: false };
    const retry = version !== this.last;
    this.last = version;
    return { plan: true, retry };
  }
}

/**
 * The touch-ups that show on the picture now (not wholly cropped away): what Save cautions about and notes in
 * the file. The one exception to "nothing outside the crop": a Replace text whose old area was cropped away
 * but whose new text is on the picture keeps the guesses the person accepted, and counts.
 */
export function shownTouches(items: readonly Item[], p: Plan, W: number, H: number): Item[] {
  return items.filter((it) => {
    if (it.kind !== "erase" && it.kind !== "retext") return false;
    if (!p.outside.has(it.id)) return true;
    // A Replace text's new text may still be on the picture although its old text was cropped away.
    return it.kind === "retext" && it.text !== "" && it.ink.x < W && it.ink.y < H && it.ink.x + it.ink.w > 0 && it.ink.y + it.ink.h > 0;
  });
}

/** Whether an item is a touch-up (an Erase or a Replace text). */
export const isTouch = (it: Item): boolean => kindOf(it).layer === "touch";
