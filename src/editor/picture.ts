// The tour editor's picture tools (Plan 18, card W3): the decisions that need no document, so they
// are tested on their own (test/editor-picture.test.ts), as src/editor/decide.ts holds W1c's. The
// shapes drawn over a step's picture (an arrow, a rectangle, a highlight, a part to hide, the part
// to keep), their geometry by pointer and keyboard, the rectangle a crop keeps and what it drops
// (src/crop.ts, the server's own rule), how a hidden part's pixels are destroyed, the encodings
// tried to stay under the size limit, the check of a file the author chose, and what each answer of
// the picture routes (src/draft-picture.ts) leads to. src/editor/main.ts carries them out.
//
// Destroying a hidden part: the new picture is made from the old one's pixels, and inside each part
// to hide every pixel is replaced by a value made from averages of whole blocks of the part alone
// (pixelate: each block one colour; blur: those block colours spread smoothly between the blocks'
// middles). No pixel of the part survives, nothing of it is kept beside the picture, and nothing
// outside the part is read into it, so what was there cannot be read back from the file.
import { cropStep, type Crop, type CropFields, type CropLost } from "../crop.ts";
import { imageInfo } from "../sniff.ts";
import { PICTURE, TEXT, listText } from "./words.ts";

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; w: number; h: number };
/** A tool of the rail's Draw group. `hide` is the mockup's Obfuscate. */
export type Tool = "arrow" | "rect" | "highlight" | "hide" | "crop";
/** A shape drawn over the picture, in percent of it, kept until it is applied or cancelled. */
export type Shape = { kind: "arrow"; x1: number; y1: number; x2: number; y2: number } | { kind: "rect" | "highlight" | "hide"; x: number; y: number; w: number; h: number };
export type HideAs = "pixelate" | "blur";

/** A step picture's limits (STEP_IMAGE_RULE, src/sniff.ts; test/editor-picture.test.ts holds them equal). */
export const MAX_BYTES = 2_000_000;
export const MAX_SIDE = 4096;
/** The least a box drawn by pointer may be across, in percent: smaller is a click, not a drag. */
export const MIN_DRAG = 1;
/** The smallest a box may be made with the keyboard, in percent. */
export const MIN_BOX = 1;

const r2 = (v: number) => Math.round(v * 100) / 100;
const pct = (v: number) => r2(Math.min(100, Math.max(0, v)));

/** The box between two points, inside the picture. */
export function boxFrom(a: Point, b: Point): Box {
  const x0 = pct(Math.min(a.x, b.x));
  const y0 = pct(Math.min(a.y, b.y));
  const x1 = pct(Math.max(a.x, b.x));
  const y1 = pct(Math.max(a.y, b.y));
  return { x: x0, y: y0, w: r2(x1 - x0), h: r2(y1 - y0) };
}

/** A shape drawn by a drag from `a` to `b`; null for a drag too short to be one (an arrow needs length, a box both sides). */
export function shapeFrom(tool: Exclude<Tool, "crop">, a: Point, b: Point): Shape | null {
  if (tool === "arrow") {
    if (Math.hypot(b.x - a.x, b.y - a.y) < MIN_DRAG) return null;
    return { kind: "arrow", x1: pct(a.x), y1: pct(a.y), x2: pct(b.x), y2: pct(b.y) };
  }
  const box = boxFrom(a, b);
  return box.w < MIN_DRAG || box.h < MIN_DRAG ? null : { kind: tool, ...box };
}

/** The crop drawn by a drag; null for one too small. */
export function cropFrom(a: Point, b: Point): Box | null {
  const box = boxFrom(a, b);
  return box.w < MIN_DRAG || box.h < MIN_DRAG ? null : box;
}

/** A shape made with the keyboard (Enter on the picture with a tool chosen): in the middle of the picture. */
export function newShape(tool: Exclude<Tool, "crop">): Shape {
  if (tool === "arrow") return { kind: "arrow", x1: 35, y1: 60, x2: 55, y2: 40 };
  return { kind: tool, x: 35, y: 40, w: 30, h: 20 };
}

/** The crop made with the keyboard: the middle of the picture, a tenth in from each edge. */
export const newCrop = (): Box => ({ x: 10, y: 10, w: 80, h: 80 });

/** A box moved by (dx, dy) percent, kept whole on the picture. */
export function moveBox(b: Box, dx: number, dy: number): Box {
  return { ...b, x: pct(Math.min(100 - b.w, Math.max(0, b.x + dx))), y: pct(Math.min(100 - b.h, Math.max(0, b.y + dy))) };
}

/** A box resized by (dw, dh) percent from its top left corner, at least MIN_BOX and ending on the picture. */
export function resizeBox(b: Box, dw: number, dh: number): Box {
  return { ...b, w: pct(Math.min(100 - b.x, Math.max(MIN_BOX, b.w + dw))), h: pct(Math.min(100 - b.y, Math.max(MIN_BOX, b.h + dh))) };
}

/** A shape moved by (dx, dy) percent: an arrow as a whole, kept on the picture. */
export function moveShape(s: Shape, dx: number, dy: number): Shape {
  if (s.kind !== "arrow") return { ...s, ...moveBox(s, dx, dy) };
  const lo = { x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2) };
  const hi = { x: Math.max(s.x1, s.x2), y: Math.max(s.y1, s.y2) };
  const mx = Math.min(100 - hi.x, Math.max(-lo.x, dx));
  const my = Math.min(100 - hi.y, Math.max(-lo.y, dy));
  return { kind: "arrow", x1: pct(s.x1 + mx), y1: pct(s.y1 + my), x2: pct(s.x2 + mx), y2: pct(s.y2 + my) };
}

/** A shape resized: a box from its top left corner, an arrow by its point. */
export function resizeShape(s: Shape, dw: number, dh: number): Shape {
  if (s.kind !== "arrow") return { ...s, ...resizeBox(s, dw, dh) };
  return { ...s, x2: pct(s.x2 + dw), y2: pct(s.y2 + dh) };
}

/** A box in percent as whole pixels of a W x H picture: outward to whole pixels, at least one on a side, inside the picture. */
export function pixelBox(b: Box, W: number, H: number): Crop {
  const x0 = Math.max(0, Math.min(W - 1, Math.floor((b.x / 100) * W + 1e-9)));
  const y0 = Math.max(0, Math.min(H - 1, Math.floor((b.y / 100) * H + 1e-9)));
  const x1 = Math.max(x0 + 1, Math.min(W, Math.ceil(((b.x + b.w) / 100) * W - 1e-9)));
  const y1 = Math.max(y0 + 1, Math.min(H, Math.ceil(((b.y + b.h) / 100) * H - 1e-9)));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** What Apply makes: whether it hides (a part to hide, or a crop), the crop in pixels (null for none or the whole picture), and the new picture's size. Null when there is nothing to apply. */
export function applyPlan(shapes: readonly Shape[], crop: Box | null, W: number, H: number): { hide: boolean; crop: Crop | null; width: number; height: number } | null {
  const c = crop === null ? null : pixelBox(crop, W, H);
  const cut = c !== null && !(c.x === 0 && c.y === 0 && c.w === W && c.h === H) ? c : null;
  if (shapes.length === 0 && cut === null) return null;
  return { hide: cut !== null || shapes.some((s) => s.kind === "hide"), crop: cut, width: cut?.w ?? W, height: cut?.h ?? H };
}

/** The query of a replace (PUT .../steps/{id}/image): the revision, the hash, and hide or crop when the change hides. */
export function replaceQuery(revision: number, sha256: string, plan: { hide: boolean; crop: Crop | null } | null): string {
  let q = `?revision=${revision}&sha256=${sha256}`;
  if (plan?.crop) q += `&crop=${plan.crop.x},${plan.crop.y},${plan.crop.w},${plan.crop.h}`;
  else if (plan?.hide) q += "&hide=1";
  return q;
}

/** The query of an added step (POST .../chapters/{id}/steps): the revision, the hash, the step it goes after. */
export const addQuery = (revision: number, sha256: string, after: string) => `?revision=${revision}&sha256=${sha256}&after=${after}`;

export type Encoding = { type: "png" | "jpg"; quality?: number };

/**
 * The encodings tried for a new picture, in order, until one is within MAX_BYTES: the old picture's
 * own type first (a PNG lossless; a JPEG at 0.92), then JPEG at falling quality. A picture still over
 * the limit at the last one is not sent, and the page says so.
 */
export function encodings(type: "png" | "jpg"): Encoding[] {
  const jpegs: Encoding[] = [0.92, 0.85, 0.75, 0.6].map((quality) => ({ type: "jpg", quality }));
  return type === "png" ? [{ type: "png" }, ...jpegs] : jpegs;
}

/** The first encoding whose size fits, by index; -1 when none does. A size of null is one the browser could not make. */
export function firstFitting(sizes: readonly (number | null)[], max = MAX_BYTES): number {
  return sizes.findIndex((n) => n !== null && n > 0 && n <= max);
}

/** The side of a hidden part's blocks, in pixels: a fortieth of the picture's shorter side, at least 8, so text inside is never readable. */
export function blockSize(W: number, H: number): number {
  return Math.max(8, Math.round(Math.min(W, H) / 40));
}

/** The width of an arrow's or a rectangle's line, in pixels of the picture. */
export function lineWidth(W: number, H: number): number {
  return Math.max(3, Math.round(Math.min(W, H) / 180));
}

/** The arrow's head: the three corners of its triangle, in pixels, its point at (x2, y2). */
export function arrowHead(x1: number, y1: number, x2: number, y2: number, line: number): [number, number][] {
  const len = Math.max(1, Math.hypot(x2 - x1, y2 - y1));
  const size = Math.min(len, line * 5);
  const ux = (x2 - x1) / len;
  const uy = (y2 - y1) / len;
  const bx = x2 - ux * size;
  const by = y2 - uy * size;
  const half = size * 0.55;
  return [
    [x2, y2],
    [bx - uy * half, by + ux * half],
    [bx + uy * half, by - ux * half],
  ];
}

/**
 * The blocks of a part `len` pixels long, as start offsets: whole blocks of `block` pixels, the last one
 * taking whatever is left (so no block is ever smaller than `block`, but a part shorter than one block
 * is one block of its own length).
 */
function blockStarts(len: number, block: number): number[] {
  const n = Math.max(1, Math.floor(len / block));
  return Array.from({ length: n }, (_, i) => i * block);
}

/** The block of offset `at` among `starts`. */
const blockOf = (starts: readonly number[], block: number, at: number) => Math.min(starts.length - 1, Math.floor(at / block));

/** The averages of the blocks of `r` (each block within `r` alone): one RGBA per block, row by row, with the blocks' starts each way. */
function blockMeans(d: Uint8ClampedArray, W: number, r: Crop, block: number): { means: Float64Array; xs: number[]; ys: number[] } {
  const xs = blockStarts(r.w, block);
  const ys = blockStarts(r.h, block);
  const cols = xs.length;
  const means = new Float64Array(cols * ys.length * 4);
  for (let by = 0; by < ys.length; by++) {
    for (let bx = 0; bx < cols; bx++) {
      const x0 = r.x + xs[bx];
      const y0 = r.y + ys[by];
      const x1 = r.x + (bx === cols - 1 ? r.w : xs[bx + 1]);
      const y1 = r.y + (by === ys.length - 1 ? r.h : ys[by + 1]);
      let n = 0;
      const sum = [0, 0, 0, 0];
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          for (let c = 0; c < 4; c++) sum[c] += d[i + c];
          n++;
        }
      }
      for (let c = 0; c < 4; c++) means[(by * cols + bx) * 4 + c] = sum[c] / n;
    }
  }
  return { means, xs, ys };
}

/** Pixelates `r` of a W-wide RGBA picture in place: every block (at least `block` pixels each way, the last taking the rest) becomes its average. */
export function pixelate(d: Uint8ClampedArray, W: number, r: Crop, block: number): void {
  const { means, xs, ys } = blockMeans(d, W, r, block);
  for (let y = r.y; y < r.y + r.h; y++) {
    const by = blockOf(ys, block, y - r.y);
    for (let x = r.x; x < r.x + r.w; x++) {
      const b = (by * xs.length + blockOf(xs, block, x - r.x)) * 4;
      const i = (y * W + x) * 4;
      for (let c = 0; c < 4; c++) d[i + c] = Math.round(means[b + c]);
    }
  }
}

/** For each offset along a part, the two blocks whose middles it lies between and its weight toward the second. */
function between(len: number, starts: readonly number[]): { a: Int32Array; b: Int32Array; t: Float64Array } {
  const mids = starts.map((s0, i) => (s0 + (i === starts.length - 1 ? len : starts[i + 1])) / 2);
  const a = new Int32Array(len);
  const b = new Int32Array(len);
  const t = new Float64Array(len);
  let k = 0;
  for (let p = 0; p < len; p++) {
    const at = p + 0.5;
    while (k < mids.length - 1 && mids[k + 1] <= at) k++;
    if (at <= mids[0]) {
      a[p] = 0;
      b[p] = 0;
    } else if (k === mids.length - 1) {
      a[p] = k;
      b[p] = k;
    } else {
      a[p] = k;
      b[p] = k + 1;
      t[p] = (at - mids[k]) / (mids[k + 1] - mids[k]);
    }
  }
  return { a, b, t };
}

/**
 * Blurs `r` of a W-wide RGBA picture in place: the part is first reduced to the averages of its blocks
 * (as pixelate), and every pixel is then made from the four block averages around it, weighted by its
 * distance from their middles. Smooth to look at, and as destructive as pixelating: only the block
 * averages reach the result.
 */
export function blur(d: Uint8ClampedArray, W: number, r: Crop, block: number): void {
  const { means, xs, ys } = blockMeans(d, W, r, block);
  const cols = xs.length;
  const gx = between(r.w, xs);
  const gy = between(r.h, ys);
  const at = (bx: number, by: number, c: number) => means[(by * cols + bx) * 4 + c];
  for (let y = 0; y < r.h; y++) {
    const ya = gy.a[y];
    const yb = gy.b[y];
    const ty = gy.t[y];
    for (let x = 0; x < r.w; x++) {
      const xa = gx.a[x];
      const xb = gx.b[x];
      const tx = gx.t[x];
      const i = ((r.y + y) * W + r.x + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = at(xa, ya, c) * (1 - tx) + at(xb, ya, c) * tx;
        const bottom = at(xa, yb, c) * (1 - tx) + at(xb, yb, c) * tx;
        d[i + c] = Math.round(top * (1 - ty) + bottom * ty);
      }
    }
  }
}

/** What a crop drawn as `box` drops from a step (src/crop.ts, as the server applies it); nothing for no crop. */
export function cropLoss(f: CropFields, box: Box | null, W: number, H: number): CropLost {
  const none: CropLost = { pulse: false, spotlight: false, notes: 0, cardPoint: false, recorded: false };
  if (box === null) return none;
  return cropStep(f, pixelBox(box, W, H), W, H).lost;
}

/**
 * The line under the crop: what it removes and what it moves to the edge, and, when other steps show the
 * same picture (`shared`), that they may lose marks too; "" when it changes nothing of the step and the
 * picture is the step's alone.
 */
export function lossText(lost: CropLost, shared = false): string {
  const gone: string[] = [];
  if (lost.pulse) gone.push(PICTURE.lostPulse);
  if (lost.spotlight) gone.push(PICTURE.lostSpotlight);
  if (lost.notes === 1) gone.push(PICTURE.oneNote);
  else if (lost.notes > 1) gone.push(lost.notes + PICTURE.notes);
  const parts: string[] = [];
  if (gone.length > 0) parts.push(PICTURE.removes + listText(gone) + PICTURE.end);
  if (lost.cardPoint) parts.push(PICTURE.movesCard);
  if (shared) parts.push(PICTURE.sharedCrop);
  return parts.join(" ");
}

/** A step as a drawing remembers it, and as the page has it now (null: gone). */
type PictureOf = { id: string; width: number; height: number; picture?: string };

/** Whether a drawing no longer fits its step: the step is gone, or its picture's size or identity changed since the drawing began. */
export function staleDrawing(at: PictureOf, now: PictureOf | null): boolean {
  if (now === null || now.id !== at.id || now.width !== at.width || now.height !== at.height) return true;
  return at.picture !== undefined && now.picture !== undefined && at.picture !== now.picture;
}

/** The steps both lists have whose picture changed: told by the picture the server names, by the size where it names none. */
export function changedPictures(before: readonly PictureOf[], after: readonly PictureOf[]): string[] {
  const was = new Map(before.map((s) => [s.id, s]));
  const out: string[] = [];
  for (const s of after) {
    const b = was.get(s.id);
    if (b === undefined) continue;
    const named = b.picture !== undefined && s.picture !== undefined;
    if ((named && b.picture !== s.picture) || b.width !== s.width || b.height !== s.height) out.push(s.id);
  }
  return out;
}

/** What a picture change asks the server: the route, its query and the picture. */
export type PictureAsk = { method: "PUT" | "POST"; path: string; blob: Blob };

/** What the flow of a picture change needs of the page (src/editor/main.ts hands in the real ones; the tests, stand-ins). */
export type PictureFlowIo = {
  /** Resolves once every edit before is saved, or the saves hold. */
  whenIdle(): Promise<"idle" | "held">;
  /** Holds or releases the save queue. */
  hold(on: boolean): void;
  /** Makes the page take no edit (true), or take them again (false). */
  busy(on: boolean): void;
  /** Makes the picture and the request; a sentence when there is none to send. */
  make(): Promise<PictureAsk | string>;
  send(ask: PictureAsk): Promise<{ status: number; data: unknown }>;
  /** Acts on the answer: takes the server's steps, reads the draft again, says what happened. */
  settle(answer: { status: number; data: unknown }): Promise<void>;
  say(text: string): void;
  /** Last, whatever happened: the page drawn again and the focus put back. */
  done(): void;
};

/**
 * A picture change, as Duplicate is sent: once every edit before it is saved, with the queue held and
 * the page taking no edit, at the revision those edits left. Whatever happens (a refusal, no answer, an
 * error thrown anywhere), the queue is released once, the page takes edits again and `done` runs.
 */
export async function runPictureFlow(io: PictureFlowIo): Promise<void> {
  let held = false;
  io.busy(true);
  try {
    if ((await io.whenIdle()) === "held") return io.say(TEXT.notSaved);
    io.hold(true);
    held = true;
    const ask = await io.make();
    if (typeof ask === "string") return io.say(ask);
    await io.settle(await io.send(ask));
  } catch {
    io.say(PICTURE.refused);
  } finally {
    if (held) io.hold(false);
    io.busy(false);
    io.done();
  }
}

/** The line after a change that hid part of a picture shown on other steps too: "The same picture on step 4 was changed too." */
export function sharedText(stepNos: readonly number[]): string {
  if (stepNos.length === 0) return "";
  return (stepNos.length === 1 ? PICTURE.sharedOne : PICTURE.sharedMany) + listText(stepNos.map(String)) + (stepNos.length === 1 ? PICTURE.sharedAfterOne : PICTURE.sharedAfterMany);
}

export type FileCheck = { ok: true; type: "png" | "jpg"; width: number; height: number } | { ok: false; text: string };

/**
 * A file the author chose, checked before anything decodes it: at most MAX_BYTES, a PNG or a JPEG by
 * its own first bytes (never its name or the type the browser guessed), and at most MAX_SIDE pixels
 * on a side by its header. `bytes` is the whole file (it is at most MAX_BYTES by then).
 */
export function fileCheck(size: number, bytes: Uint8Array | null): FileCheck {
  if (size > MAX_BYTES) return { ok: false, text: PICTURE.fileTooBig };
  if (bytes === null || size === 0) return { ok: false, text: PICTURE.notPicture };
  const info = imageInfo(bytes);
  if (info === null) return { ok: false, text: PICTURE.notPicture };
  if (info.width > MAX_SIDE || info.height > MAX_SIDE) return { ok: false, text: PICTURE.tooWide };
  return { ok: true, type: info.type, width: info.width, height: info.height };
}

type Answer = { status: number; data: unknown };
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const errorOf = (a: Answer) => (isObj(a.data) && typeof a.data.error === "string" ? a.data.error : "");

export type PictureOutcome = "done" | "reread" | "conflict" | "gone" | "plan" | "ended" | "signed_out" | "terms" | "storage_full" | "too_large" | "too_many" | "upgrade" | "refused" | "failed";

/**
 * What an answer of the picture routes leads to. No answer, or a 404 for the step or chapter (removed
 * elsewhere meanwhile): the draft is read again and shown. Only the API's "no such tour" means the tour
 * is gone. A 400 is the picture refused (the page made it, so it is said plainly).
 */
export function pictureOutcome(a: Answer, success: 200 | 201): PictureOutcome {
  if (a.status === success) return "done";
  if (a.status === 0) return "reread";
  if (a.status === 409) return "conflict";
  if (a.status === 404) return isObj(a.data) && a.data.detail === "no such tour" ? "gone" : "reread";
  if (a.status === 402) return errorOf(a) === "editor_not_in_plan" ? "plan" : "ended";
  if (a.status === 401) return "signed_out";
  if (a.status === 403 && errorOf(a) === "terms_required") return "terms";
  if (a.status === 413) return errorOf(a) === "storage_full" ? "storage_full" : "too_large";
  if (a.status === 400) return errorOf(a) === "too_many_steps" ? "too_many" : "refused";
  if (a.status === 503 && errorOf(a) === "upgrade_pending") return "upgrade";
  return "failed";
}

/** The page's own sentence for an outcome that has one; null for the generic failure line. */
export function pictureMessage(o: PictureOutcome): string | null {
  if (o === "storage_full") return PICTURE.noRoom;
  if (o === "too_large") return PICTURE.tooBig;
  if (o === "too_many") return PICTURE.tooManySteps;
  if (o === "upgrade") return PICTURE.upgrade;
  if (o === "refused") return PICTURE.refused;
  return null;
}

/** The hint over the picture while a tool of the Draw group is chosen. */
export function hintOf(tool: Tool): string {
  return { arrow: PICTURE.hintArrow, rect: PICTURE.hintRect, highlight: PICTURE.hintHighlight, hide: PICTURE.hintHide, crop: PICTURE.hintCrop }[tool];
}
