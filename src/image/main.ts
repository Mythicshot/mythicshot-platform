// The image editor's script (Plan 18c, card I1): the thin layer between the page
// (src/dash/image-editor.ts), the picture engine (src/draw/: the items, their geometry, the history
// and the renderer) and the API. It reads the image through the signed-in file route, draws it and
// its items on a canvas the picture's own size (the browser scales it for the zoom), puts the
// selection's outline and handles on an SVG over it in screen pixels, and saves by drawing the same
// into a fresh canvas and sending it as the image's new file (src/clip/upload.ts).
//
// Data reaches the page through textContent and element properties only: no markup is ever made from
// data (the item's name included), and no style attribute is written, only style properties.
//
// The touch-up tools (Plan 21): Erase and Replace text are objects like Obfuscate's, filled by the engine
// (src/touch/) from the original picture only, in a Web Worker that is this same script started again
// from its own address (src/image/touch-worker.ts; the page's policy already allows it as a script).
// src/image/touch.ts plans the fills and keeps their queue; the renderer puts their patches into the
// picture before every annotation; Save waits for every fill, and writes a note into the file
// (src/image/note.ts).
import { History } from "../draw/history.ts";
import {
  HIT_SCREEN,
  MIN_DRAG_SCREEN,
  SIZE_RANGE,
  WHITE,
  WIDTH_RANGE,
  bounds,
  clamp,
  clampPoint,
  cropBy,
  defaultStyle,
  degenerate,
  handleAt,
  handles,
  hasText,
  hidesSomething,
  itemAt,
  pickAt,
  MIN_CROP,
  norm,
  HANDLE_SCREEN,
  fillStartOf,
  isFull,
  textAnchor,
  textOf,
  withText,
  moved,
  movedWithin,
  resized,
  settled,
  toFront,
  type Box,
  type Crop,
  type FillMode,
  type HideAs,
  type Item,
  type Keep,
  type Point,
  type RetextItem,
  type Style,
  type Typeface,
} from "../draw/model.ts";
import { layoutRetext, retextFrom, retextState, sameShown, typedRetext, shownRange, sizeFromShown, sizeShown, withTypeface, type Measure } from "../draw/retext.ts";
import { FillPolicy, Fills, holesOf, isTouch, offeredItems, planFills, shownTouches, textJob, type FillAnswer, type FillRequest, type Plan, type View } from "./touch.ts";
import { attemptSave } from "./save-wait.ts";
import { serveTouch, type WorkerScope } from "./touch-worker.ts";
import { noteFor, withNote } from "./note.ts";
import { ShadowCache, flatten, renderPicture, type RenderEnv, type Surface } from "../draw/render.ts";
import { canvasFont } from "../draw/text.ts";
import { PICTURE_BUDGET } from "../draw/pixels.ts";
import { REPLACE_TEXT_OFFERED, drawnEnough, dragTo, isLive, offered, pressOutcome, startDrag, startStyles, stepAt, textAt, toolForKey, toolOf, type ToolId } from "../draw/tools.ts";
import { firstFitting, type Encoding } from "../editor/picture.ts";
import { upload, type Api } from "../clip/upload.ts";
import { closePicker, openPicker, pickerOpenFor, pickerShows } from "./picker.ts";
import { readItemFile } from "./read-file.ts";
import { keep, recall } from "./remember.ts";
import { Leftover, PREVIEW_MAX_BYTES, PREVIEW_QUALITIES, QUALITY, downloadEncoding, formatEncodings, formatOf, imageType, maxBytesFor, mimeOf, previewSize, qualityOf, type Format, type ItemView } from "./save-rules.ts";
import { downloadName, handOver, type DownloadEnv } from "./download.ts";
import { readSource, sourceNow, stillSource } from "../source-now.ts";
import { MAKE_FAILED, NEW_RESTRICTED_TOO_LARGE, SEND_FAILED, TEXT, TOOL_HINT, TOOL_LABEL, TOUCH_WORDS, notYet, readingLine, refusalLine } from "./words.ts";

type DashAnswer = { status: number; data: unknown; retryAfter: string | null };
declare const Dash: {
  api(method: string, path: string, body?: unknown, opts?: { timeout?: number; terms?: "hold"; keepalive?: boolean }): Promise<DashAnswer>;
  start(page: (who: unknown) => unknown): void;
  failure(res: unknown): string;
  signedOut(): void;
};

const PATH = /^\/images\/(med_[0-9a-f]{24})\/edit$/;
const TIMEOUT_MS = 120_000;
const SVG_NS = "http://www.w3.org/2000/svg";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const all = <T extends Element = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)] as T[];

// ---- State -----------------------------------------------------------------------------------

/** One undo step: the items, the selection and the crop (a rectangle of the loaded picture, never a copy of it). */
type Snap = { items: Item[]; sel: number | null; crop: Crop; v: number };
type Drag =
  | { mode: "draw"; it: Item; before: Snap; hit: Item | null; start: Point; end: Point; full: boolean }
  | { mode: "press"; start: Point; hit: Item | null }
  | { mode: "crop"; start: Point; frame: Box; hit: Item | null }
  /** Replace text's frame, read when it is let go. */
  | { mode: "read"; start: Point; frame: Box; hit: Item | null }
  | { mode: "move" | "handle"; h: number; start: Point; orig: Item; moved: boolean };

let id = "";
let item: ItemView | null = null;
let type: "png" | "jpg" = "png";
let base: ImageBitmap | null = null;
/** The part of the loaded picture shown and saved; W x H is its size. */
let crop: Crop = { x: 0, y: 0, w: 1, h: 1 };
/** A crop frame drawn and waiting for Apply crop (Enter) or Cancel (Esc), in the shown picture's pixels. */
let pendingCrop: Box | null = null;
let W = 1;
let H = 1;
let items: Item[] = [];
let sel: number | null = null;
let tool: ToolId = "select";
let zoomSet: number | null = null;
let hideMode: HideAs = "pixelate";
/** How Erase and Replace text fill their gap, and which edge new text keeps (Plan 21, decision 7), as last chosen. */
let fillMode: FillMode = "lines";
let keepEdge: Keep = "left";
/** Keeps each tool's style for the next page load. */
const keepStyles = () => keep(store, { styles, hide: hideMode, fill: fillMode, keep: keepEdge });
let panelOpen = false;
let dirty = false;
let msg: { t: string; text: string } | null = null;
let nid = 1;
let drag: Drag | null = null;
/**
 * The text box open: a text or bubble's (`id`), a new text's (`at`), or a Replace text's (`retext`): `before`
 * is the state before a new one was made (it is recorded when the text is placed), null when one already
 * placed is edited again; `orig` its text when the box opened.
 */
let text: { id: number } | { at: Point } | { retext: number; before: Snap | null; orig: string } | null = null;
let busy = false;
/** The pointer of the drag under way: a second one (another finger, a pen) is ignored. */
let pointer: number | null = null;
/**
 * A number for each state of the items and crop: every change takes a new one, an Undo or Redo brings its
 * state's back. The page has unsaved changes while it differs from the one last saved or loaded (an Undo
 * back to it is saved again), found without comparing the items themselves at every draw.
 */
let version = 0;
let versions = 0;
let savedVersion = 0;
/** What a save under way created and has not committed: given up if the page is left (save-rules.ts). */
const leftover = new Leftover();
const history = new History<Snap>();
/** The browser's storage for the remembered styles, or null where it cannot be reached. */
const store = (() => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
})();
/**
 * Each tool's whole style, remembered across page loads as the desktop remembers it across captures
 * (src/image/remember.ts); Select and Crop show a plain one.
 */
const remembered = recall(store, startStyles(), "pixelate");
const styles: Record<string, Style> = remembered.styles;
hideMode = remembered.hide;
fillMode = remembered.fill;
keepEdge = remembered.keep;
const plainStyle = defaultStyle();
const toolStyle = (): Style => styles[tool] ?? plainStyle;
const shadows = new ShadowCache();

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const selItem = () => items.find((i) => i.id === sel) ?? null;
const curStyle = (): Style => selItem()?.style ?? toolStyle();
const snap = (): Snap => ({ items: clone(items), sel, crop: { ...crop }, v: version });
/** A change to the items or the crop: a state of its own. */
const changed = () => {
  version = ++versions;
};

// ---- Drawing ---------------------------------------------------------------------------------

/** The canvas that measures text (made when first needed: this script also runs as the worker, which has no document). */
let measuring: CanvasRenderingContext2D | null = null;
const measurer = () => (measuring ??= document.createElement("canvas").getContext("2d")!);
const env: RenderEnv = {
  surface(w, h): Surface {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx === null) throw new Error("no canvas");
    return { canvas, ctx };
  },
  widthOf(line, size) {
    const measure = measurer();
    measure.font = canvasFont(size);
    if ("fontKerning" in measure) measure.fontKerning = "none";
    return measure.measureText(line).width;
  },
};

/** Replace text's new text measured in its own font, kerned as drawn (src/draw/retext.ts places it by its ink). */
const measureInk: Measure = (line, font) => {
  const m = measurer();
  // Every text setting as Replace text draws it (src/draw/retext.ts), whatever the annotations' measuring left.
  retextState(m, font);
  const r = m.measureText(line);
  return { left: r.actualBoundingBoxLeft, right: r.actualBoundingBoxRight, ascent: r.actualBoundingBoxAscent, descent: r.actualBoundingBoxDescent };
};

// ---- The touch-up fills, made in a worker ------------------------------------------------------

/** This script's own address, read while it runs as the page's script: the worker is started from it. */
const SELF = typeof document !== "undefined" && document.currentScript instanceof HTMLScriptElement ? document.currentScript.src : "";
let worker: Worker | null = null;
/** Which load of a picture this is: a fill made for an older one is never put into a newer one. */
let generation = 0;
/** Touch-ups whose fill, once made, is said in the status line: by id, the fill's key. */
const announce = new Map<number, string>();
/** A Replace text frame being read, shown as a frame until the reading comes back; its number. */
let reading: Box | null = null;
let readToken = 0;

/** The worker's failure, or none could be started: the job it held is not erased, and the next starts a new one. */
function workerLost(): void {
  if (worker !== null) worker.terminate();
  worker = null;
  fills.lost();
}

function post(req: FillRequest, transfer: ArrayBuffer[]): void {
  if (worker === null) {
    try {
      if (SELF === "") throw new Error("no address");
      worker = new Worker(SELF);
      worker.onmessage = (e: MessageEvent<FillAnswer>) => fills.answer(e.data);
      worker.onerror = (e) => {
        e.preventDefault();
        workerLost();
      };
      worker.onmessageerror = () => workerLost();
    } catch {
      worker = null;
      // After this call returns: the queue then holds the job that failed.
      queueMicrotask(() => fills.lost());
      return;
    }
  }
  worker.postMessage(req, transfer);
}

/** The original picture's pixels in `r` (loaded picture pixels), as the canvas reads them. */
function readOriginal(r: { x: number; y: number; w: number; h: number }): Uint8ClampedArray {
  if (base === null) throw new Error("no picture");
  const s = env.surface(r.w, r.h);
  s.ctx.drawImage(base, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
  return s.ctx.getImageData(0, 0, r.w, r.h).data;
}

const fills = new Fills<ImageData>({
  post,
  read: readOriginal,
  // A job the worker does not answer in time: the worker is started again (Fills fails the job).
  later: (fn, ms) => {
    const t = window.setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  restart: () => {
    if (worker !== null) worker.terminate();
    worker = null;
  },
  image: (data, w, h) => new ImageData(data as Uint8ClampedArray<ArrayBuffer>, w, h),
  changed: (keys) => {
    // A fill made: said once for the touch-up just made, moved or resized; a failure said always (nothing was erased).
    let failed = false;
    for (const it of items) {
      const k = fills.keyOf(it.id);
      if (k === null || !keys.includes(k)) continue;
      const st = fills.state(it.id);
      if (st === "failed") failed = true;
      if (announce.get(it.id) !== k) continue;
      announce.delete(it.id);
      if (st === "ready") say(fills.busy(it.id) ? TOUCH_WORDS.erasedBusy : TOUCH_WORDS.erased);
    }
    if (failed) say(TOUCH_WORDS.fillFailed);
    drawSoon();
  },
});

/** The picture shown, for planning the fills. */
const view = (): View => ({ crop, W, H, picture: { w: base?.width ?? W, h: base?.height ?? H }, generation });

/** The touch-up being dragged (drawn, moved or resized): its fill waits until it is let go. */
function touchDragged(): number | null {
  const d = drag;
  if (d === null) return null;
  if (d.mode === "draw") return isTouch(d.it) ? d.it.id : null;
  if ((d.mode === "move" || d.mode === "handle") && d.moved && isTouch(d.orig)) return d.orig.id;
  return null;
}

/** The last plan of the fills: every touch-up's patch (shown neutral until filled), and those cropped away. */
let plan: Plan = planFills([], { crop: { x: 0, y: 0, w: 1, h: 1 }, W: 1, H: 1, picture: { w: 1, h: 1 }, generation: 0 });

/**
 * The fills the items need now, asked of the queue (not while a touch-up is dragged: it is filled where it
 * is let go, and its patch is shown neutral where it is).
 */
function replan(): void {
  if (base === null) return;
  plan = planFills(offeredItems(items), view());
  // Nothing new is planned while anything is dragged; a failed fill is tried again once per committed change.
  const t = policy.tick(drag !== null, version);
  if (t.plan) fills.plan(plan, { retry: t.retry });
}

const policy = new FillPolicy();

/** Whether the size control is Replace text's (its selected object, or its tool with nothing selected). */
const retextSized = () => {
  const it = selItem();
  return it !== null ? it.kind === "retext" : tool === "retext";
};

/**
 * A value as the toolbar shows it: Replace text's size (CSS pixels) in the annotation size's own unit and
 * mapping (sizeShown), so a number means the same text size for Text and for Replace text.
 */
const shownValue = (prop: "width" | "size") => (prop === "size" && retextSized() ? sizeShown(curStyle().size) : curStyle()[prop]);

/** The size control's range in its own unit: Replace text's 6 to 400 pixels, converted; else the annotation sizes. */
const sizeRange = () => (retextSized() ? shownRange() : SIZE_RANGE);

/** The touch-ups whose fill failed (their new text is not drawn over the unerased old one). */
const failedTouches = () => new Set(items.filter((it) => isTouch(it) && fills.state(it.id) === "failed").map((it) => it.id));

/** The status line for a touch-up the engine would refuse (nothing is erased). */
const refusal = (reason: "invalid" | "outside" | "large" | "joint", it: Item | null = null) => refusalLine(reason, it !== null && it.kind === "retext");

/** Says an erase's fill once it is made: at once when it was kept from before, else when the worker answers. */
function announceFill(id: number): void {
  const key = fills.keyOf(id);
  if (key === null) return;
  if (fills.state(id) === "ready") {
    announce.delete(id);
    say(fills.busy(id) ? TOUCH_WORDS.erasedBusy : TOUCH_WORDS.erased);
  } else announce.set(id, key);
}

/** A selected Replace text still being typed for the first time (its changes are not steps of their own). */
const typingNew = (it: Item | null) => it !== null && text !== null && "retext" in text && text.retext === it.id && text.before !== null;

const pic = () => $<HTMLCanvasElement>("ie-pic");
let picCtx: CanvasRenderingContext2D | null = null;
let frame = 0;

function zoom(): number {
  if (zoomSet !== null) return zoomSet;
  const c = $("ie-canvas");
  return clamp(Math.min((c.clientWidth - 32) / W, (c.clientHeight - 32) / H), 0.05, 1);
}

/** Draws the picture, its items and the selection now. */
function draw(): void {
  frame = 0;
  const live = drag === null || drag.mode === "press" || drag.mode === "crop" || drag.mode === "read" ? null : drag.mode === "draw" ? drag.it.id : sel;
  replan();
  const dragged = touchDragged();
  if (base !== null && picCtx !== null) renderPicture(picCtx, base, W, H, offeredItems(items), env, shadows, live, crop, fills.puts(new Set(dragged === null ? [] : [dragged]), new Set(plan.jobs.keys())), holesOf(plan), plan.firstPass, failedTouches());
  renderChrome();
  refresh();
}

/** Draws on the next frame (pointer moves come faster than a large picture draws). */
function drawSoon(): void {
  if (frame === 0) frame = requestAnimationFrame(draw);
}

function svgEl(name: string, attrs: Record<string, string | number>): SVGElement {
  const e = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** The selection, as the desktop draws it: a gold outline 3 points outside the item over a dark halo, and white handles (a line and an arrow only their two ends). */
function renderChrome(): void {
  const svg = $("ie-chrome");
  const z = zoom();
  svg.setAttribute("width", String(W * z));
  svg.setAttribute("height", String(H * z));
  const parts: SVGElement[] = [];
  const it = selItem();
  // A crop frame: everything outside it dimmed (black at alpha 150, as the desktop's), the frame outlined, its two buttons under it.
  const frame = drag !== null && drag.mode === "crop" ? norm(drag.frame) : pendingCrop;
  if (frame !== null) {
    const f = { x: frame.x * z, y: frame.y * z, w: frame.w * z, h: frame.h * z };
    const dim = { fill: "#000000", "fill-opacity": 150 / 255 };
    parts.push(
      svgEl("rect", { ...dim, x: 0, y: 0, width: W * z, height: Math.max(0, f.y) }),
      svgEl("rect", { ...dim, x: 0, y: f.y + f.h, width: W * z, height: Math.max(0, H * z - f.y - f.h) }),
      svgEl("rect", { ...dim, x: 0, y: f.y, width: Math.max(0, f.x), height: f.h }),
      svgEl("rect", { ...dim, x: f.x + f.w, y: f.y, width: Math.max(0, W * z - f.x - f.w), height: f.h }),
      svgEl("rect", { x: f.x, y: f.y, width: f.w, height: f.h, fill: "none", stroke: "#16121c", "stroke-width": 3 }),
      svgEl("rect", { x: f.x, y: f.y, width: f.w, height: f.h, fill: "none", stroke: "#f5b841", "stroke-width": 1 }),
    );
  }
  // Touch-ups (Plan 21): one being filled, or dragged, shows an opaque neutral veil and a dashed outline
  // (never the look of a finished erase, and nothing of what it erases); one whose fill failed a red tint
  // and a red outline over the neutral patch, plain on any picture.
  const dragged = touchDragged();
  for (const t of items) {
    if (!isTouch(t) || plan.outside.has(t.id)) continue;
    const st = t.id === dragged ? "pending" : fills.state(t.id);
    if (st === "ready") continue;
    const b = norm(t.kind === "retext" ? t.area : (t as Item & Box));
    const r = { x: b.x * z, y: b.y * z, width: b.w * z, height: b.h * z };
    if (st === "failed") {
      parts.push(svgEl("rect", { ...r, fill: "#e5484d", "fill-opacity": 0.45, "data-touch": "failed" }));
      parts.push(svgEl("rect", { ...r, fill: "none", stroke: "#e5484d", "stroke-width": 2 }));
    } else {
      parts.push(svgEl("rect", { ...r, fill: "#77737f", "data-touch": "pending" }));
      parts.push(svgEl("rect", { ...r, fill: "none", stroke: "#f5b841", "stroke-width": 1.5, "stroke-dasharray": "5 4" }));
    }
  }
  // Replace text's frame while it is dragged or read.
  const rf = drag !== null && drag.mode === "read" ? norm(drag.frame) : reading;
  if (rf !== null) parts.push(svgEl("rect", { x: rf.x * z, y: rf.y * z, width: rf.w * z, height: rf.h * z, fill: "#7352ea", "fill-opacity": 0.12, stroke: "#7352ea", "stroke-width": 1.5, "stroke-dasharray": "5 4" }));
  const bar = $("ie-cropbar");
  bar.hidden = pendingCrop === null;
  if (pendingCrop !== null) {
    bar.style.left = `${Math.max(0, pendingCrop.x * z)}px`;
    bar.style.top = `${(pendingCrop.y + pendingCrop.h) * z + 8}px`;
  }
  if (it !== null && it.kind === "retext" && it.text !== "") {
    // A selected Replace text also shows the area it erased, dashed (the mockup's).
    const a = it.area;
    parts.push(svgEl("rect", { x: a.x * z, y: a.y * z, width: a.w * z, height: a.h * z, fill: "none", stroke: "#f5b841", "stroke-width": 1, "stroke-dasharray": "3 3" }));
  }
  if (it !== null) {
    // Every selected item shows the outline around its bounds, a line and an arrow too (the desktop's).
    const b = bounds(it, env.widthOf);
    const box = { x: b.x * z - 3, y: b.y * z - 3, width: b.w * z + 6, height: b.h * z + 6, fill: "none" };
    parts.push(svgEl("rect", { ...box, stroke: "#16121c", "stroke-width": 3 }), svgEl("rect", { ...box, stroke: "#f5b841", "stroke-width": 1 }));
    for (const h of handles(it)) {
      const sq = { x: h.x * z - 4, y: h.y * z - 4, width: 8, height: 8, fill: "#ffffff" };
      parts.push(svgEl("rect", { ...sq, stroke: "#16121c", "stroke-width": 3 }), svgEl("rect", { ...sq, stroke: "#f5b841", "stroke-width": 1 }));
    }
  }
  svg.replaceChildren(...parts);
}

function applyZoom(): void {
  if (text !== null) commitText();
  const z = zoom();
  const c = pic();
  c.style.width = `${W * z}px`;
  c.style.height = `${H * z}px`;
  renderChrome();
  refresh();
}

function setZoom(z: number | null): void {
  zoomSet = z === null ? null : clamp(z, 0.05, 8);
  applyZoom();
}

// ---- The toolbar, panel and status ------------------------------------------------------------

const clock = () => new Date().toTimeString().slice(0, 8);

/** The status line's message, with the time, as the desktop's. */
function say(line: string): void {
  msg = { t: clock(), text: line };
  refresh();
}

let toastTimer = 0;
function toast(line: string): void {
  const t = $("ie-toast");
  t.textContent = line;
  t.classList.add("ie-show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("ie-show"), 4000);
}

/** The page's message line above the editor (a failure before the editor opens). */
function pageMessage(line: string): void {
  const p = $("ie-message");
  p.textContent = line;
  p.hidden = line === "";
}

const setOn = (el: Element, on: boolean) => {
  el.classList.toggle("ie-on", on);
  el.setAttribute("aria-pressed", String(on));
};

function refresh(): void {
  const it = selItem();
  const cs = curStyle();
  for (const b of all("#ie-rail [data-tool]:not(.ie-later)")) setOn(b, b.dataset.tool === tool);
  for (const s of all(".ie-c-stroke")) {
    (s.firstElementChild as HTMLElement).style.background = cs.stroke;
    pickerShows(s, cs.stroke);
  }
  for (const f of all<HTMLInputElement>(".ie-c-fill")) {
    if (f.type === "checkbox") f.checked = cs.fill !== null;
    else setOn(f, cs.fill !== null);
  }
  for (const s of all(".ie-c-fillc")) {
    s.hidden = cs.fill === null;
    if (cs.fill !== null) {
      (s.firstElementChild as HTMLElement).style.background = cs.fill;
      pickerShows(s, cs.fill);
    } else if (pickerOpenFor(s)) closePicker(false);
  }
  for (const s of all<HTMLInputElement>(".ie-c-shadow")) {
    if (s.type === "checkbox") s.checked = cs.shadow;
    else setOn(s, cs.shadow);
  }
  for (const d of all<HTMLInputElement>(".ie-dv")) if (d.readOnly) d.value = shownValue(d.dataset.prop as "width" | "size").toFixed(1) + (d.dataset.suffix ?? "");
  const obfSel = it !== null && it.kind === "obfuscate";
  for (const e of all(".ie-hidewrap")) e.hidden = !(tool === "obfuscate" || obfSel);
  for (const s of all<HTMLSelectElement>(".ie-hide")) s.value = obfSel ? it.mode : hideMode;
  // The touch-up controls (Plan 21): the way of filling for Erase and Replace text, the text's own for Replace text.
  const touchSel = it !== null && (it.kind === "erase" || it.kind === "retext");
  for (const e of all(".ie-fillwrap")) e.hidden = !(touchSel || (it === null && (tool === "erase" || tool === "retext")));
  for (const s of all<HTMLSelectElement>(".ie-fillas")) s.value = touchSel ? (it as { mode: FillMode }).mode : fillMode;
  const rt = it !== null && it.kind === "retext" ? it : null;
  for (const e of all(".ie-textwrap")) e.hidden = !(rt !== null || (it === null && tool === "retext"));
  for (const s of all<HTMLSelectElement>(".ie-font")) s.value = rt?.font ?? "interface";
  for (const s of all<HTMLSelectElement>(".ie-keep")) s.value = rt?.keep ?? keepEdge;
  for (const b of all<HTMLInputElement>(".ie-c-bold")) {
    if (b.type === "checkbox") b.checked = rt?.bold ?? false;
    else setOn(b, rt?.bold ?? false);
  }
  // Only the controls that apply (Plan 21): an Erase has none of the style's; a Replace text its colour and
  // size alone, its size in its own range (old text is often smaller than an annotation's).
  const touchKind = it !== null ? (it.kind === "erase" || it.kind === "retext" ? it.kind : null) : tool === "erase" || tool === "retext" ? tool : null;
  const shown: [string, boolean][] = [
    [".ie-c-stroke", touchKind !== "erase"],
    [".ie-c-fill", touchKind === null],
    [".ie-dv[data-prop=width]", touchKind === null],
    [".ie-dv[data-prop=size]", touchKind !== "erase"],
    [".ie-c-shadow", touchKind === null],
  ];
  for (const [q, on] of shown) for (const e of all(q)) (e.closest<HTMLElement>(".ie-panel .ie-prow") ?? e).hidden = !on;
  if (touchKind !== null) for (const e of all(".ie-c-fillc")) e.hidden = true;
  for (const d of all<HTMLInputElement>(".ie-dv[data-prop=size]")) {
    d.dataset.min = String(sizeRange().min);
    d.dataset.max = String(sizeRange().max);
  }
  for (const e of all(".ie-selonly")) e.hidden = it === null;
  $("ie-edit-text").hidden = !hasText(it) && rt === null;
  $<HTMLButtonElement>("ie-undo").disabled = busy || !history.canUndo;
  $<HTMLButtonElement>("ie-redo").disabled = busy || !history.canRedo;
  $<HTMLButtonElement>("ie-save").disabled = busy || base === null;
  setOn($("ie-props"), panelOpen);
  $("ie-panel").hidden = !panelOpen;
  dirty = version !== savedVersion;
  $("ie-msg").textContent = msg !== null ? msg.t + TEXT.dash + msg.text : dirty ? TEXT.unsaved : TEXT.saved;
  const size = W + TEXT.by + H;
  $("ie-size").textContent = size;
  $("ie-panel-size").textContent = size;
  const pct = Math.round(zoom() * 100);
  const preset = zoomSet !== null && [25, 50, 75, 100, 150, 200, 400].find((p) => Math.abs(zoomSet! * 100 - p) < 1e-6);
  for (const s of all<HTMLSelectElement>(".ie-zoom")) {
    s.options[0].textContent = zoomSet === null ? TEXT.fit + pct + TEXT.percent : TEXT.fitTo;
    s.querySelector("option[value=custom]")!.textContent = pct + TEXT.percent;
    s.value = zoomSet === null ? "fit" : preset ? String(preset) : "custom";
  }
  setOn($("ie-fit"), zoomSet === null);
  setOn($("ie-actual"), zoomSet === 1);
}

// ---- Editing ---------------------------------------------------------------------------------

/** Records the state a change is about to leave (one undo step); the page then has unsaved changes. */
function record(before: Snap = snap()): void {
  history.record(before);
  changed();
  msg = null;
}

function restore(s: Snap): void {
  // An undo or redo step carrying a Replace text while it is not offered: that object is left out.
  items = offeredItems(s.items);
  version = s.v;
  sel = s.items.some((i) => i.id === s.sel) ? s.sel : null;
  pendingCrop = null;
  msg = null;
  setCrop(s.crop);
}

/** Shows `c` of the loaded picture: the canvas takes its size, the zoom follows, everything is drawn again. */
function setCrop(c: Crop): void {
  crop = { ...c };
  W = c.w;
  H = c.h;
  const canvas = pic();
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  applyZoom();
  draw();
}

/** Crops the picture to the frame waiting (the desktop's Document::crop): one undo step, items kept as objects in their places on it. */
function applyCrop(): void {
  if (busy || pendingCrop === null) return;
  const next = cropBy(crop, pendingCrop, W, H);
  pendingCrop = null;
  if (next === null) return draw();
  record();
  items = items.map((i) => moved(i, next.dx, next.dy));
  setCrop(next.crop);
}

function cancelCrop(): void {
  pendingCrop = null;
  draw();
}

function undo(): void {
  if (busy || drag !== null) return;
  // While a text is typed, Undo keeps it: the text is taken as typed, and nothing else is undone.
  if (text !== null) return commitText();
  const prev = history.undo(snap());
  if (prev !== null) restore(prev);
}

function redo(): void {
  if (busy || drag !== null) return;
  if (text !== null) return commitText();
  const next = history.redo(snap());
  if (next !== null) restore(next);
}

function setTool(t: ToolId): void {
  if (busy) return;
  // A tool not offered in this release (Replace text) takes no click and says nothing.
  if (!offered(t)) return;
  if (!isLive(t)) return say(notYet(TOOL_LABEL[t]));
  if (text !== null) commitText();
  pendingCrop = null;
  if (t !== tool) {
    tool = t;
    if (t !== "select") sel = null;
  }
  draw();
  // The touch-up tools say what they do in the status line when chosen (the mockup's).
  if (t === "erase" || t === "retext") say(TOOL_HINT[t]!);
}

/** A style change to the selected item (one undo step per burst of changes), or to the tool's next items. */
function setStyle(patch: Partial<Style>): void {
  if (busy) return refresh();
  const it = selItem();
  const now = curStyle();
  // A change that changes nothing (a value typed back as it was) is no undo step.
  if ((Object.keys(patch) as (keyof Style)[]).every((k) => patch[k] === now[k])) return refresh();
  if (it !== null) {
    // A Replace text still being typed for the first time changes with no step of its own (its making is one).
    if (!typingNew(it)) {
      const key = `style:${it.id}`;
      const now = Date.now();
      if (!history.burst(key, now)) record();
      else changed();
      history.touched(key, now);
    }
    Object.assign(it.style, patch);
    if (it.kind === "retext") {
      // A size chosen by hand is kept when the typeface changes (decision 9); the new text is placed again.
      const at = items.indexOf(it);
      items[at] = layoutRetext({ ...it, sizeSet: it.sizeSet || patch.size !== undefined }, measureInk);
    }
    // The tool that makes this kind remembers the item's whole style, as the desktop's remember_style.
    else if (styles[it.kind] !== undefined) styles[it.kind] = { ...it.style };
  } else if (styles[tool] !== undefined) Object.assign(styles[tool], patch);
  keepStyles();
  draw();
  refocusRetext();
}

/** While Replace text's box is open, the focus goes back to it after a change in the toolbar (the mockup's). */
function refocusRetext(): void {
  if (text !== null && "retext" in text) setTimeout(() => $<HTMLTextAreaElement>("ie-text-in").focus());
}

/** Erase and Replace text's way of filling (Plan 21): of the selected one (one undo step, refilled), and remembered for the next. */
function setFillMode(mode: FillMode): void {
  if (busy) return refresh();
  const it = selItem();
  const touched = it !== null && (it.kind === "erase" || it.kind === "retext") && it.mode !== mode ? it : null;
  if (touched !== null) {
    if (!typingNew(touched)) record();
    touched.mode = mode;
  }
  fillMode = mode;
  keepStyles();
  draw();
  // Its new fill is said when it is made.
  if (touched !== null && touched.kind === "erase") announceFill(touched.id);
  refocusRetext();
}

/**
 * Replace text's typeface, weight and kept edge (Plan 21): of the selected one (one undo step per burst,
 * none while it is first typed), its new text placed again. A new typeface guesses again the size and
 * weight not chosen by hand (decision 9); the edge chosen is remembered for the next one (decision 7).
 */
function setRetext(patch: { font?: Typeface; bold?: boolean; keep?: Keep }): void {
  if (busy) return refresh();
  if (patch.keep !== undefined) {
    keepEdge = patch.keep;
    keepStyles();
  }
  const it = selItem();
  if (it === null || it.kind !== "retext") return refresh();
  // A change that changes nothing is no undo step.
  if ((patch.font === undefined || patch.font === it.font) && (patch.bold === undefined || patch.bold === it.bold) && (patch.keep === undefined || patch.keep === it.keep)) return refresh();
  if (!typingNew(it)) {
    const key = `retext:${it.id}`;
    const now = Date.now();
    if (!history.burst(key, now)) record();
    else changed();
    history.touched(key, now);
  }
  let next: RetextItem = it;
  if (patch.font !== undefined && patch.font !== it.font) next = withTypeface(next, patch.font, measureInk);
  if (patch.bold !== undefined) next = { ...next, bold: patch.bold, boldSet: true };
  if (patch.keep !== undefined) next = { ...next, keep: patch.keep };
  items[items.indexOf(it)] = layoutRetext(next, measureInk);
  draw();
  refocusRetext();
}

/**
 * The colour Fill starts from when it is switched on, by the kind (src/draw/kinds.ts): white, as on the
 * desktop, but a highlight's own yellow (white multiplied shows nothing) and the mockup shapes' see-through red.
 */
function fillOn(): string {
  const it = selItem();
  const kind = it !== null ? it.kind : toolOf(tool).kind;
  return kind === null ? WHITE : fillStartOf(kind);
}

function setHideMode(mode: HideAs): void {
  if (busy) return refresh();
  const it = selItem();
  if (it !== null && it.kind === "obfuscate" && it.mode !== mode) {
    record();
    it.mode = mode;
  }
  // The tool remembers the way of hiding last chosen, for a selected area too (as a style).
  hideMode = mode;
  keepStyles();
  draw();
}

function add(it: Item): void {
  items.push(it);
  sel = it.id;
}

function deleteSelected(): void {
  if (busy) return;
  // A text box open: a new Replace text being typed is not made at all (never half made, never undone back
  // to); anything else typed is taken as typed first.
  if (text !== null) {
    if ("retext" in text && text.before !== null) return cancelText();
    commitText();
  }
  if (selItem() === null) return;
  record();
  if (sel !== null) announce.delete(sel);
  items = items.filter((i) => i.id !== sel);
  sel = null;
  draw();
}

function bringToFront(): void {
  if (busy) return;
  if (text !== null) commitText();
  if (sel === null) return;
  record();
  items = toFront(items, sel);
  draw();
}

function setPanel(open: boolean): void {
  panelOpen = open;
  refresh();
  if (zoomSet === null) applyZoom();
}

// ---- Text, typed in a box over the picture as on the desktop -----------------------------------

function openText(it: Item | null, at?: Point): void {
  if (busy) return;
  if (it !== null && it.kind === "retext") return openRetext(it, null);
  const z = zoom();
  // Editing a text selects it, whichever tool opened it.
  if (it !== null) sel = it.id;
  const p = (it !== null ? textAnchor(it) : null) ?? at!;
  text = it !== null ? { id: it.id } : { at: p };
  const pop = $("ie-textpop");
  pop.style.left = `${Math.max(0, p.x * z)}px`;
  pop.style.top = `${Math.max(0, p.y * z)}px`;
  const input = $<HTMLTextAreaElement>("ie-text-in");
  input.value = it !== null ? (textOf(it) ?? "") : "";
  pop.hidden = false;
  setTimeout(() => {
    input.focus();
    input.select();
  });
}

/** The text box's words for a text or a bubble, as the document has them. */
const textBoxWords = { placeholder: "", keys: "" };

function closeText(): void {
  text = null;
  $("ie-textpop").hidden = true;
  // The box's own words back for a text or a bubble (the document's, kept when the page started).
  $<HTMLTextAreaElement>("ie-text-in").placeholder = textBoxWords.placeholder;
  $("ie-text-keys").textContent = textBoxWords.keys;
}

/**
 * Replace text's box (Plan 21): just under the erased area, so the new text shows in its place as it is
 * typed. `before` is the state before a new one was made (recorded when the text is placed); null for
 * one already placed, edited again.
 */
function openRetext(it: RetextItem, before: Snap | null): void {
  if (busy) return;
  sel = it.id;
  text = { retext: it.id, before, orig: it.text };
  const z = zoom();
  const pop = $("ie-textpop");
  pop.style.left = `${Math.max(0, it.area.x * z)}px`;
  pop.style.top = `${Math.max(0, (it.area.y + it.area.h + 6) * z)}px`;
  const input = $<HTMLTextAreaElement>("ie-text-in");
  input.value = it.text;
  input.placeholder = TEXT.retextPlaceholder;
  $("ie-text-keys").textContent = TEXT.retextKeys;
  pop.hidden = false;
  draw();
  setTimeout(() => {
    input.focus();
    input.select();
  });
}

/**
 * Replace text's text as typed so far, shown in place (one line: a line break is a space), with no undo step;
 * the size and weight not set by hand follow the reading the typed text takes (typedRetext).
 */
function typeRetext(): void {
  const t = text;
  if (t === null || !("retext" in t)) return;
  const at = items.findIndex((i) => i.id === t.retext);
  const it = at < 0 ? null : items[at];
  if (it === null || it.kind !== "retext") return;
  items[at] = typedRetext(it, $<HTMLTextAreaElement>("ie-text-in").value.replace(/\r?\n/g, " "), measureInk);
  drawSoon();
}

/** Esc in a text box: a new Replace text is not made; one edited again keeps its text; a text or bubble's box closes. */
function cancelText(): void {
  const t = text;
  closeText();
  if (t !== null && "retext" in t) {
    const at = items.findIndex((i) => i.id === t.retext);
    const it = at < 0 ? null : items[at];
    if (it !== null && it.kind === "retext") {
      if (t.before !== null) {
        items.splice(at, 1);
        sel = null;
        announce.delete(it.id);
        draw();
        return say(TOUCH_WORDS.cancelled);
      }
      items[at] = typedRetext(it, t.orig, measureInk);
    }
  }
  draw();
}

function commitText(): void {
  if (busy) return;
  const t = text;
  const value = $<HTMLTextAreaElement>("ie-text-in").value;
  closeText();
  if (t === null) return;
  if ("retext" in t) {
    const at = items.findIndex((i) => i.id === t.retext);
    const it = at < 0 ? null : items[at];
    if (it === null || it.kind !== "retext") return draw();
    const v = value.replace(/\r?\n/g, " ").replace(/\s+$/, "");
    if (t.before !== null) {
      // A new one: made with its text (one undo step from before it was dragged), or not made at all.
      if (v === "") {
        items.splice(at, 1);
        sel = null;
        draw();
        return say(TOUCH_WORDS.nothingTyped);
      }
      // Placed over a fill that failed: nothing was erased, and it says so, never "Text replaced". Read before
      // the step and the drawing, which try the fill again (a retry that works then says its own line).
      const failedFill = fills.state(it.id) === "failed";
      items[at] = typedRetext(it, v, measureInk);
      record(t.before);
      sel = it.id;
      draw();
      pic().focus({ preventScroll: true });
      return say(failedFill ? TOUCH_WORDS.fillFailed : TOUCH_WORDS.placed);
    }
    // Edited again: a new text is one undo step; nothing typed, or the same, keeps it as it was.
    if (v === "") {
      items[at] = typedRetext(it, t.orig, measureInk);
      draw();
      pic().focus({ preventScroll: true });
      return say(TOUCH_WORDS.nothingTyped);
    }
    if (v !== t.orig) {
      items[at] = typedRetext(it, t.orig, measureInk);
      record();
      items[at] = typedRetext(it, v, measureInk);
      draw();
      pic().focus({ preventScroll: true });
      return say(TOUCH_WORDS.changed);
    }
    items[at] = typedRetext(it, t.orig, measureInk);
    draw();
    pic().focus({ preventScroll: true });
    return;
  }
  if ("id" in t) {
    const at = items.findIndex((i) => i.id === t.id);
    const it = at < 0 ? null : items[at];
    if (it === null || textOf(it) === null) return;
    // Kept as typed, trailing spaces too (the desktop's); a text emptied goes, a bubble keeps its box.
    const next = withText(it, value);
    if (next === null) {
      record();
      items = items.filter((i) => i !== it);
      sel = null;
    } else {
      if (textOf(next) !== textOf(it)) {
        record();
        items[at] = next;
      }
      sel = it.id;
    }
  } else {
    const made = textAt(t.at, value, styles.text, nid);
    if (made !== null) {
      nid++;
      record();
      add(made);
    }
  }
  draw();
  pic().focus({ preventScroll: true });
}

// ---- The pointer on the picture ----------------------------------------------------------------

function toPic(e: { clientX: number; clientY: number }): Point {
  const r = pic().getBoundingClientRect();
  const z = r.width / W;
  return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z };
}

/** Keeps a drag's pointer on `el` past its edges; a pointer the browser no longer knows (lifted at that moment) is left alone. */
function capture(el: Element, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // The drag still works while the pointer stays over the element.
  }
}

function startMove(it: Item, p: Point): void {
  sel = it.id;
  drag = { mode: "move", h: -1, start: p, orig: clone(it), moved: false };
}

function onDown(e: PointerEvent): void {
  if (e.button !== 0 || busy || attempt !== null || base === null) return;
  // A second pointer while one drags is ignored.
  if (pointer !== null) return;
  if (text !== null) {
    commitText();
    return;
  }
  const p = toPic(e);
  const z = zoom();
  pointer = e.pointerId;
  capture(pic(), e.pointerId);
  const hit = itemAt(items, p, HIT_SCREEN / z, env.widthOf);
  if (tool === "select") {
    // Handles are grabbed only with Select, as on the desktop.
    const hi = handleAt(selItem(), p, HANDLE_SCREEN / z);
    if (hi >= 0) {
      drag = { mode: "handle", h: hi, start: p, orig: clone(selItem()!), moved: false };
      return;
    }
    // The item already selected is dragged wherever it is hit (never a touch-up under it).
    const take = pickAt(items, sel, p, HIT_SCREEN / z, env.widthOf);
    if (take !== null) startMove(take, p);
    else sel = null;
    return draw();
  }
  // A drawing tool: a box or line tool starts its new item at once (a drag always makes one, over an
  // item too); what a click does instead is decided when the pointer is lifted (pressOutcome).
  if (toolOf(tool).makes === "crop") {
    pendingCrop = null;
    drag = { mode: "crop", start: p, frame: { x: p.x, y: p.y, w: 0, h: 0 }, hit };
    return draw();
  }
  // Replace text: a frame, read when it is let go.
  if (toolOf(tool).makes === "read") {
    const c = clampPoint(p, W, H);
    drag = { mode: "read", start: c, frame: { x: c.x, y: c.y, w: 0, h: 0 }, hit };
    return draw();
  }
  const it = startDrag(tool, p, W, H, toolStyle(), nid, hideMode, fillMode);
  if (it !== null) {
    nid++;
    const before = snap();
    items.push(it);
    const start = clampPoint(p, W, H);
    drag = { mode: "draw", it, before, hit, start, end: start, full: false };
  } else drag = { mode: "press", start: p, hit };
}

function cursorAt(p: Point): string {
  const z = zoom();
  if (tool === "select") return handleAt(selItem(), p, HANDLE_SCREEN / z) >= 0 ? "grab" : itemAt(items, p, HIT_SCREEN / z, env.widthOf) !== null ? "move" : "default";
  return tool === "text" ? "text" : "crosshair";
}

function onMove(e: PointerEvent): void {
  const p = toPic(e);
  const d = drag;
  // The button was let go where no pointerup reached the page: whatever was under way is taken back, and the pointer is free again.
  if (e.buttons === 0 && e.pointerId === pointer) {
    if (d !== null) return cancelDrag();
    pointer = null;
  }
  if (d === null) {
    if (pointer === null) pic().style.cursor = cursorAt(p);
    return;
  }
  if (e.pointerId !== pointer) return;
  if (d.mode === "press") return;
  if (d.mode === "crop" || d.mode === "read") {
    const c = clampPoint(p, W, H);
    d.frame = { x: d.start.x, y: d.start.y, w: c.x - d.start.x, h: c.y - d.start.y };
    return drawSoon();
  }
  if (d.mode === "draw") {
    const grown = dragTo(d.it, d.start, p, W, H);
    items[items.indexOf(d.it)] = grown;
    d.it = grown;
    d.end = clampPoint(p, W, H);
    // A pen stroke at its most points ends there, as if the button were let go, and says so once.
    if (isFull(grown) && !d.full) {
      d.full = true;
      onUp();
      return say(TEXT.penFull);
    }
    return drawSoon();
  }
  const c = clampPoint(p, W, H);
  const dx = c.x - d.start.x;
  const dy = c.y - d.start.y;
  const at = items.findIndex((i) => i.id === sel);
  if (at < 0) return;
  if (!d.moved) {
    if ((Math.abs(dx) + Math.abs(dy)) * zoom() < 2) return;
    record();
    d.moved = true;
  }
  items[at] = d.mode === "move" ? movedWithin(d.orig, dx, dy, W, H, env.widthOf) : resized(d.orig, d.h, c);
  drawSoon();
}

/** Whether a press moved far enough to be a drag rather than a click (the desktop's 4 screen pixels, x plus y). */
const dragged = (a: Point, b: Point) => (Math.abs(b.x - a.x) + Math.abs(b.y - a.y)) * zoom() >= MIN_DRAG_SCREEN;

function onUp(e?: PointerEvent): void {
  if (e !== undefined && pointer !== null && e.pointerId !== pointer) return;
  pointer = null;
  const d = drag;
  if (d === null) return;
  drag = null;
  if (d.mode === "draw" || d.mode === "press" || d.mode === "crop" || d.mode === "read") {
    const end = d.mode === "draw" ? d.end : d.mode === "read" ? { x: d.start.x + d.frame.w, y: d.start.y + d.frame.h } : e !== undefined ? toPic(e) : d.start;
    const far = d.mode === "draw" ? drawnEnough(d.it, d.start, end, zoom()) : dragged(d.start, end);
    const outcome = pressOutcome(tool, far, d.hit);
    if (d.mode === "crop") {
      const f = norm(d.frame);
      // A frame more than MIN_CROP pixels each way waits for Apply crop (Enter) or Cancel (Esc).
      if (outcome === "crop" && f.w > MIN_CROP && f.h > MIN_CROP) pendingCrop = f;
    }
    // Replace text's frame: its old text is read (in the worker), then its text box opens.
    if (d.mode === "read" && outcome === "read") {
      draw();
      return void startRead(norm(d.frame));
    }
    if (d.mode === "read" && outcome === "none") {
      draw();
      return say(TOUCH_WORDS.bigger);
    }
    if (d.mode === "draw" && isTouch(d.it)) {
      // An erase (Plan 21): made only when the engine will fill it, else nothing is made and the status line says why.
      const at = items.indexOf(d.it);
      const made = settled(d.it);
      if (outcome !== "draw") {
        items.splice(at, 1);
        // A drag too short to make one (not a click on an item, which selects it) asks for a bigger box.
        if (outcome === "none") {
          draw();
          return say(TOUCH_WORDS.bigger);
        }
      } else if (degenerate(made)) {
        items.splice(at, 1);
        draw();
        return say(TOUCH_WORDS.bigger);
      } else {
        items[at] = made;
        const p = planFills(items, view());
        const refused = p.outside.has(made.id) ? "outside" : p.refused.get(made.id);
        if (refused !== undefined) {
          items.splice(at, 1);
          draw();
          return say(refusal(refused, made));
        }
        record(d.before);
        sel = made.id;
        draw();
        announceFill(made.id);
        return;
      }
    } else if (d.mode === "draw") {
      const at = items.indexOf(d.it);
      if (outcome === "draw" && !degenerate(settled(d.it))) {
        items[at] = settled(d.it);
        record(d.before);
        sel = d.it.id;
        // An item with text drawn by a drag (a bubble) opens its text box at once, as on the desktop,
        // drawn first so its handles, Undo and the status line are right while it is typed.
        if (hasText(d.it)) {
          draw();
          return openText(items[at]);
        }
      } else items.splice(at, 1);
    }
    if (outcome === "select" && d.hit !== null) {
      tool = "select";
      sel = d.hit.id;
    } else if (outcome === "step") {
      record();
      add(stepAt(items, d.start, styles.step, nid++));
    } else if (outcome === "edit_text" && d.hit !== null) return openText(d.hit);
    else if (outcome === "new_text") return openText(null, d.start);
    return draw();
  }
  const at = items.findIndex((i) => i.id === sel);
  if (at >= 0) {
    const done = settled(items[at]);
    // A box resized to nothing, or an arrow to no length, goes (the drag recorded the step before it).
    if (d.moved && degenerate(done)) {
      items.splice(at, 1);
      sel = null;
    } else items[at] = done;
    // A touch-up moved or resized (Plan 21) is filled where it is let go; one the engine would refuse there is
    // taken back as if never dragged (nothing erased), and the status line says why.
    if (d.moved && at < items.length && items[at] === done && isTouch(done)) {
      const refused = planFills(items, view()).refused;
      if (refused.size > 0) {
        const before = history.drop();
        if (before !== null) {
          items = offeredItems(before.items);
          version = before.v;
        }
        draw();
        return say(refusal([...refused.values()][0], done));
      }
      const was = fills.keyOf(done.id);
      draw();
      if (done.kind === "erase" && fills.keyOf(done.id) !== was) announceFill(done.id);
      return;
    }
  }
  draw();
}

/**
 * Replace text (Plan 21): reads the old text in `box` (the picture shown) in the worker. Found: the object is
 * made with its guesses (the area erased at once) and its text box opens; not found: nothing is made, and
 * the status line says so. A reading that comes back after anything else began is dropped.
 */
async function startRead(box: Box): Promise<void> {
  // Replace text not offered (REPLACE_TEXT_OFFERED): nothing is ever read.
  if (!REPLACE_TEXT_OFFERED || base === null) return;
  const job = textJob(box, items, view(), "interface");
  if ("refused" in job) return say(readingLine(job.refused));
  const token = ++readToken;
  const gen = generation;
  const before = snap();
  reading = box;
  draw();
  const a = await fills.readText(job);
  // A newer reading, Undo, a drag, a tool change, a text box opened, a save or another picture meanwhile: dropped, nothing opens.
  if (token !== readToken) return;
  reading = null;
  if (busy || base === null || gen !== generation || text !== null || drag !== null || version !== before.v || tool !== "retext") return draw();
  // A failure, or any refusal, known or not (readingLine): nothing is made.
  if (a === null || !a.found || a.reason !== "ok") {
    draw();
    return say(readingLine(a === null ? null : a.reason));
  }
  // The reading is on the picture shown (an applied crop is the picture).
  const made = retextFrom(a, box, fillMode, keepEdge, nid++, styles.retext ?? toolStyle(), measureInk);
  items.push(made);
  const p = planFills(items, view());
  const refused = p.outside.has(made.id) ? "outside" : p.refused.get(made.id);
  if (refused !== undefined) {
    items.pop();
    draw();
    return say(refusal(refused, made));
  }
  sel = made.id;
  openRetext(made, before);
  say(TOUCH_WORDS.read);
}

function cancelDrag(): void {
  const d = drag;
  drag = null;
  pointer = null;
  if (d === null) return;
  if (d.mode === "draw") items = items.filter((i) => i !== d.it);
  else if (d.mode !== "press" && d.mode !== "crop" && d.mode !== "read" && d.moved) {
    // Taken back as if it never started: the redo list stays as it was.
    const before = history.drop();
    if (before !== null) {
      items = offeredItems(before.items);
      version = before.v;
    }
  }
  draw();
}

// ---- Values dragged sideways ("3.0 px"), or typed ----------------------------------------------

function initDragValue(el: HTMLInputElement): void {
  const prop = el.dataset.prop as "width" | "size";
  const speed = Number(el.dataset.speed);
  // Every value in the control's own unit (shownValue); Replace text's size is turned back into its pixels.
  const range = () => (prop === "width" ? WIDTH_RANGE : sizeRange());
  const set = (v: number) => {
    const shown = Math.round(clamp(v, range().min, range().max) * 10) / 10;
    setStyle({ [prop]: prop === "size" && retextSized() ? sizeFromShown(shown) : shown });
  };
  const edit = () => {
    el.readOnly = false;
    el.value = shownValue(prop).toFixed(1);
    el.select();
  };
  const done = (keep: boolean) => {
    if (el.readOnly) return;
    const v = parseFloat(el.value);
    el.readOnly = true;
    // A value left as shown (one decimal) changes nothing: no step, not unsaved, a guessed size stays guessed.
    if (keep && Number.isFinite(v) && !sameShown(v, shownValue(prop))) set(v);
    else refresh();
  };
  let dragging = false;
  el.addEventListener("pointerdown", (e) => {
    if (!el.readOnly || busy || dragging || e.button !== 0) return;
    dragging = true;
    e.preventDefault();
    el.focus();
    capture(el, e.pointerId);
    const x0 = e.clientX;
    const v0 = shownValue(prop);
    let movedAway = false;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      if (ev.buttons === 0) return up(ev);
      const dx = ev.clientX - x0;
      if (Math.abs(dx) > 2) movedAway = true;
      if (movedAway) set(v0 + dx * speed);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("lostpointercapture", up);
      dragging = false;
      if (!movedAway && ev.type === "pointerup") edit();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("lostpointercapture", up);
  });
  el.addEventListener("keydown", (e) => {
    if (busy || e.isComposing || e.keyCode === 229) return;
    if (el.readOnly) {
      const step = ({ ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 } as Record<string, number>)[e.key];
      if (step !== undefined) {
        e.preventDefault();
        set(shownValue(prop) + step);
      } else if (e.key === "Enter") {
        e.preventDefault();
        edit();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      done(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      done(false);
    }
  });
  el.addEventListener("blur", () => done(true));
}

// ---- Reading the image -------------------------------------------------------------------------

/** The image's file through the signed-in route, each request within its time (src/image/read-file.ts). */
const readFile = () => readItemFile((url, init) => fetch(url, init), id);

/** Loads the image; `again`, after a replace that already showed its result: a failure is said in the status line and the editor stays as it is. */
async function load(again = false): Promise<boolean> {
  const fail = (line: string) => {
    if (again) say(TEXT.reloadFailed);
    else pageMessage(line);
    return false;
  };
  const answer = await Dash.api("GET", `/api/v1/media/${id}`);
  if (answer.status === 401) {
    Dash.signedOut();
    return false;
  }
  if (answer.status === 404) return fail(TEXT.notFound);
  if (answer.status !== 200 || answer.data === null || typeof answer.data !== "object") return fail(Dash.failure(answer));
  const view = answer.data as ItemView;
  const t = imageType(view);
  if (t === null) return fail(TEXT.notFound);
  // A picture larger than the editor's canvases can hold: refused before anything is read.
  if (view.width * view.height > PICTURE_BUDGET) return fail(TEXT.tooLarge);
  const loading = document.getElementById("dash-load");
  if (loading !== null) loading.textContent = TEXT.loading;
  let read = await readFile();
  let reloaded = false;
  if (read === "changed") {
    reloaded = true;
    read = await readFile();
    if (read === "changed") read = "failed";
  }
  if (loading !== null) loading.textContent = "";
  if (read === "signed_out") {
    Dash.signedOut();
    return false;
  }
  if (read === "locked") {
    if (again) return fail("");
    $("ie-locked").hidden = false;
    return false;
  }
  if (read === "gone") return fail(TEXT.notFound);
  if (typeof read === "string") return fail(Dash.failure(null));
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(read, { imageOrientation: "from-image" });
  } catch {
    return fail(TEXT.unreadable);
  }
  if (bitmap.width * bitmap.height > PICTURE_BUDGET) {
    bitmap.close();
    return fail(TEXT.tooLarge);
  }
  try {
    await document.fonts.load(canvasFont(20));
  } catch {
    // The text is drawn in the browser's own font then; it still saves.
  }
  base?.close();
  base = bitmap;
  item = view;
  type = t;
  W = bitmap.width;
  H = bitmap.height;
  const c = pic();
  c.width = W;
  c.height = H;
  picCtx = c.getContext("2d", { willReadFrequently: true });
  // A browser that will not give a canvas this size (out of memory): said plainly, never a blank editor.
  if (picCtx === null) {
    $("ie").hidden = true;
    pageMessage(TEXT.tooLarge);
    return false;
  }
  items = [];
  crop = { x: 0, y: 0, w: W, h: H };
  pendingCrop = null;
  changed();
  savedVersion = version;
  sel = null;
  drag = null;
  closeText();
  history.clear();
  msg = null;
  // A new picture: no fill or reading of the one before is kept or shown.
  generation++;
  fills.clear();
  announce.clear();
  reading = null;
  readToken++;
  $("ie-name").textContent = view.title ?? TEXT.untitled;
  $("ie").hidden = false;
  pageMessage("");
  applyZoom();
  draw();
  if (reloaded) say(TEXT.reloaded);
  return true;
}

// ---- Saving ------------------------------------------------------------------------------------

const limits = () => {
  const el = $("ie");
  return { max: Number(el.dataset.maxBytes), restricted: Number(el.dataset.restrictedMaxBytes) };
};

const blobOf = (canvas: HTMLCanvasElement, mime: string, quality?: number) => new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), mime, quality));

/** A JPEG has no transparency: the picture on white, as a browser would show it, never on black. */
function onWhiteOf(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const w = env.surface(canvas.width, canvas.height);
  w.ctx.fillStyle = "#ffffffff";
  w.ctx.fillRect(0, 0, canvas.width, canvas.height);
  w.ctx.drawImage(canvas, 0, 0);
  return w.canvas as HTMLCanvasElement;
}

/** The file with the touch-up note written into it (src/image/note.ts), when there is one; its pixels as encoded. */
async function noted(b: Blob | null, note: string | null): Promise<Blob | null> {
  if (b === null || note === null) return b;
  return new Blob([withNote(new Uint8Array(await b.arrayBuffer()), note) as Uint8Array<ArrayBuffer>], { type: b.type });
}

/** The new picture, in the first of these encodings that fits the limit (the note counted in); or why there is none. */
async function encode(canvas: HTMLCanvasElement, max: number, tries: Encoding[], note: string | null): Promise<{ blob: Blob; mime: string } | "too_large" | "failed"> {
  const sizes: (number | null)[] = [];
  // Every JPEG tried is made from the picture on white.
  let onWhite: HTMLCanvasElement | null = null;
  for (const e of tries) {
    if (e.type === "jpg" && onWhite === null) onWhite = onWhiteOf(canvas);
    const b = await noted(await blobOf(e.type === "jpg" && onWhite !== null ? onWhite : canvas, mimeOf(e), e.quality), note);
    sizes.push(b === null || b.type !== mimeOf(e) ? null : b.size);
    if (firstFitting(sizes, max) === sizes.length - 1 && b !== null) return { blob: b, mime: mimeOf(e) };
  }
  return sizes.every((s) => s === null) ? "failed" : "too_large";
}

async function previewOf(full: HTMLCanvasElement, note: string | null): Promise<Blob | null> {
  const s = previewSize(W, H);
  const out = env.surface(s.width, s.height);
  // A JPEG has no transparency: on white, as the picture itself.
  out.ctx.fillStyle = "#ffffffff";
  out.ctx.fillRect(0, 0, s.width, s.height);
  out.ctx.imageSmoothingQuality = "high";
  out.ctx.drawImage(full, 0, 0, s.width, s.height);
  for (const q of PREVIEW_QUALITIES) {
    const b = await noted(await blobOf(out.canvas as HTMLCanvasElement, "image/jpeg", q), note);
    if (b !== null && b.size <= PREVIEW_MAX_BYTES) return b;
  }
  return null;
}

let opener: HTMLElement | null = null;

/** The dialog's Format row as chosen: PNG or JPEG, and the JPEG quality. */
type Choice = { format: Format; quality: number };

function choice(): Choice {
  const jpg = document.querySelector<HTMLInputElement>("#ie-dialog input[name=ie-fmt][value=jpg]")!.checked;
  return { format: jpg ? "jpg" : "png", quality: qualityOf($<HTMLInputElement>("ie-quality").value) };
}

/** Shows the row's choice: the radio checked, and the quality slider (with its value) only while JPEG is chosen. */
function showChoice(c: Choice): void {
  for (const r of all<HTMLInputElement>("#ie-dialog input[name=ie-fmt]")) r.checked = r.value === c.format;
  $("ie-q").hidden = c.format !== "jpg";
  $<HTMLInputElement>("ie-quality").value = String(c.quality);
  $("ie-quality-out").textContent = String(c.quality);
}

function openSave(): void {
  if (busy || base === null) return;
  if (drag !== null) return say(TOUCH_WORDS.finishFirst);
  if (text !== null) commitText();
  // A crop frame not applied is removed and said, so nothing is saved as if it were cropped (the desktop
  // has no rule for it: it saves the whole picture and keeps the frame).
  if (pendingCrop !== null) {
    pendingCrop = null;
    say(TEXT.cropDropped);
    draw();
  }
  closePicker(false);
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // The caution names what cannot be brought back: hidden, touched up (Plan 21), or both; a touch-up adds the file's note line.
  const hid = hidesSomething(items);
  // Touch-ups wholly cropped away are not in the picture saved: no caution and no note for them.
  replan();
  const touched = shownTouches(offeredItems(items), plan, W, H).length > 0;
  $("ie-dialog-caution").hidden = !(hid || touched);
  $("ie-dialog-caution-text").textContent = hid && touched ? TEXT.cautionBoth : touched ? TEXT.cautionTouched : TEXT.cautionHid;
  $("ie-dialog-note").hidden = !touched;
  $("ie-dialog-new").hidden = !(hid || touched);
  // The Format row starts at the image's own type every time, JPEG at the start quality.
  showChoice({ format: formatOf(type), quality: QUALITY.start });
  $("ie-dialog").hidden = false;
  document.querySelector<HTMLElement>("#ie-dialog [data-save=replace]")!.focus();
}

function closeSave(): void {
  $("ie-dialog").hidden = true;
  const back = opener;
  opener = null;
  back?.focus();
}

/**
 * The picture as it will be saved: the loaded picture cut to its crop, at the shown size, with every item
 * and the hiding (blocks scaled to the loaded picture). The one way Save, its preview and Download make
 * their pixels, so none of them can differ from the others or from the screen.
 */
function asSaved(from: ImageBitmap): HTMLCanvasElement {
  replan();
  return flatten(from, W, H, offeredItems(items), env, crop, fills.puts(), holesOf(plan), plan.firstPass).canvas as HTMLCanvasElement;
}

/** The touch-ups that must be filled for the picture as it will be saved (those not wholly cropped away). */
const touchesToFill = () => items.filter((it) => isTouch(it) && !plan.outside.has(it.id));

/** Whether every touch-up is filled now (no waiting: the one wait is the save attempt's, src/image/save-wait.ts). */
function touchUpsReady(): boolean {
  replan();
  return touchesToFill().every((it) => fills.state(it.id) === "ready");
}

/** Takes the wait's own line off the status line (any other line stays). */
function clearFinishing(): void {
  if (msg?.text === TOUCH_WORDS.finishing) msg = null;
}

/** The save or download attempt under way (waiting for the fills), which the dialog's Cancel or Esc ends. */
let attempt: { cancel(): void } | null = null;

/** The dialog's buttons while it waits for the fills: Cancel alone works. */
function dialogWaits(on: boolean): void {
  for (const b of all<HTMLButtonElement>("#ie-dialog [data-save]")) b.disabled = on && b.dataset.save !== "cancel";
  // The focus is never left on a button turned off: Cancel, the one that works.
  if (on) document.querySelector<HTMLElement>("#ie-dialog [data-save=cancel]")?.focus();
}

/** Ends a save attempt waiting for the fills: nothing is saved after it, the buttons come back for the next time. */
function cancelAttempt(): void {
  attempt?.cancel();
  attempt = null;
  dialogWaits(false);
  clearFinishing();
}

/** Starts Save or Download from the dialog, waiting first, if it must, for the touch-ups' fills (one attempt, one wait). */
function startAttempt(how: string, chosen: Choice): void {
  if (attempt !== null || drag !== null) return;
  try {
    if (text !== null) commitText();
    replan();
  } catch {
    // Never a dead Save: refused, and said.
    closeSave();
    say(TOUCH_WORDS.saveBlocked);
    return toast(TOUCH_WORDS.saveBlocked);
  }
  const a = attemptSave({
    pending: () => {
      replan();
      return fills.pending();
    },
    ready: touchUpsReady,
    idle: () => fills.idle(),
    later: (fn, ms) => {
      const t = window.setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    say: (line) => (line === "" ? (clearFinishing(), refresh()) : say(line)),
    waiting: dialogWaits,
    close: closeSave,
    go: () => {
      if (how === "replace" || how === "new") void save(how, chosen);
      else if (how === "download") void download(chosen);
    },
    blocked: () => {
      say(TOUCH_WORDS.saveBlocked);
      toast(TOUCH_WORDS.saveBlocked);
    },
  });
  attempt = a;
  // Whatever the attempt ends in (attemptSave answers a throw as refused), it never stays under way.
  void a.done.finally(() => {
    if (attempt === a) attempt = null;
    if (attempt === null) dialogWaits(false);
  });
}

async function save(mode: "replace" | "new", fmt: Choice): Promise<void> {
  // Never while a touch-up is dragged or a text is typed (its patch or text not where it will be).
  if (busy || base === null || item === null || drag !== null || text !== null) return;
  busy = true;
  say(TEXT.saving);
  const opened = item;
  const finish = (line: string) => {
    busy = false;
    say(line);
    toast(line);
  };
  let made: { blob: Blob; mime: string };
  let preview: Blob | null;
  let result: Awaited<ReturnType<typeof upload>>;
  /** For a replace, the picture the page will show once it is saved, made before anything is sent. */
  let next: ImageBitmap | null = null;
  const drop = () => {
    next?.close();
    next = null;
  };
  try {
    // Every touch-up filled first; else nothing is made or sent.
    if (!touchUpsReady()) return finish(TOUCH_WORDS.saveBlocked);
    const note = noteFor(shownTouches(offeredItems(items), plan, W, H));
    const sent = asSaved(base);
    const encoded = await encode(sent, maxBytesFor(opened.access, limits()), formatEncodings(fmt.format, fmt.quality), note);
    if (encoded === "failed") return finish(MAKE_FAILED.failed);
    if (encoded === "too_large") return finish(mode === "new" && opened.access !== "public" ? NEW_RESTRICTED_TOO_LARGE.replace("{mb}", String(Math.floor(limits().restricted / 1_000_000))) : MAKE_FAILED.too_large);
    made = encoded;
    preview = opened.has_preview === true ? await previewOf(sent, note) : null;
    // What the page shows once the replace is saved, made now: if the browser cannot make it, nothing is
    // sent, so the page never goes on showing (and saving from) a picture older than the image's file.
    // A JPEG is the picture on white: the page shows that too, never a transparency the saved file does not have.
    if (mode === "replace") next = await createImageBitmap(made.mime === "image/jpeg" ? onWhiteOf(sent) : sent);
    // "Save as a new image": the image as it is on the site now, read just before sending. Changed since
    // it was opened: nothing is made. Else the new one gets who may view it as it is now, never wider,
    // and its title as it is now.
    let access = opened.access;
    let title = opened.title;
    const api: Api = (method, path, body) => Dash.api(method, path, body, { timeout: TIMEOUT_MS, terms: "hold" });
    const readNow = () => readSource(() => api("GET", `/api/v1/media/${opened.id}`));
    if (mode === "new") {
      const now = await readNow();
      if (!now.ok) {
        if (now.reason === "signed_out") {
          busy = false;
          drop();
          return Dash.signedOut();
        }
        return finish(SEND_FAILED[now.reason]);
      }
      const src = sourceNow(opened, now.item);
      if (!src.ok) return finish(SEND_FAILED.changed);
      access = src.access;
      title = src.title;
    }
    const chosen = access;
    result = await upload(
      api,
      { mode, kind: "image", mime: made.mime, itemId: opened.id, title, access, stamped: opened.stamped === true, file: made.blob, preview, width: W, height: H, durationMs: null, ifLastReplace: opened.last_replace ?? null },
      {
        created: (rid) => leftover.created(rid),
        committing: () => leftover.done(),
        // A new image: read once more right before its commit, so one changed or narrowed meanwhile makes none.
        ...(mode === "new"
          ? {
              beforeCommit: async () => {
                const now = await readNow();
                if (!now.ok) return now.reason;
                return stillSource(opened, chosen, now.item) ? null : ("changed" as const);
              },
            }
          : {}),
      },
    );
    leftover.done();
  } catch {
    leftover.done();
    drop();
    return finish(MAKE_FAILED.failed);
  }
  if (!result.ok) {
    drop();
    if (result.reason === "signed_out") {
      busy = false;
      return Dash.signedOut();
    }
    const mb = String(Math.floor(limits().restricted / 1_000_000));
    return finish(result.reason === "too_large_to_restrict" && mode === "new" ? NEW_RESTRICTED_TOO_LARGE.replace("{mb}", mb) : SEND_FAILED[result.reason].replace("{mb}", mb));
  }
  if (mode === "new") {
    drop();
    return finish(TEXT.savedNew);
  }
  // Replaced. Only assignments that cannot fail: the page's item is the new version, so a later save
  // starts from it; the picture shown is the one just saved; the edits are gone (they are in it).
  const old = base;
  base = next;
  next = null;
  item = { ...opened, content_type: made.mime, has_preview: preview !== null, last_replace: result.replaced ?? opened.last_replace ?? null };
  type = made.mime === "image/png" ? "png" : "jpg";
  items = [];
  // The fills were for the picture before: none is kept for the one just saved.
  generation++;
  fills.clear();
  announce.clear();
  // The picture shown is the one just saved, the crop in it: its crop is now all of it.
  crop = { x: 0, y: 0, w: W, h: H };
  pendingCrop = null;
  changed();
  savedVersion = version;
  sel = null;
  history.clear();
  say(TEXT.replaced);
  toast(TEXT.replaced);
  try {
    old?.close();
    draw();
  } catch {
    // Never reached by design; but if the saved version cannot be shown, nothing may be saved from what is.
    return stale();
  }
  // Then the image read back from the site, still taking no edit so nothing typed meanwhile is dropped
  // by the reload. A failure here is said apart: the save stands, and the page keeps the saved picture.
  let back = false;
  try {
    back = await load(true);
  } catch {
    say(TEXT.reloadFailed);
  } finally {
    busy = false;
  }
  if (back) say(TEXT.replaced);
  else refresh();
}

/** The page's own hand-over: a link with the download attribute, never added to the page, clicked once. */
const browserDownload: DownloadEnv = {
  createUrl: (blob) => URL.createObjectURL(blob),
  revokeUrl: (url) => URL.revokeObjectURL(url),
  click(url, name) {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
  },
  later: (fn, ms) => void window.setTimeout(fn, ms),
};

/**
 * "Download image": the picture flattened exactly as a save makes it (the same renderer, the hidden
 * parts destroyed, its true size), in the chosen format, handed to the browser as a file named after
 * the image's title. No request of any kind, and nothing on the site or the page changes: the edits
 * stay, still unsaved, and it works whatever the image on the site is now (these are the user's own
 * pixels). Refused while a save runs; it holds the page for its own moment (busy), so no save starts
 * while it encodes. Its result is said in the toast; the status line shows what it showed before.
 */
async function download(chosen: Choice): Promise<void> {
  if (busy || base === null || item === null || drag !== null || text !== null) return;
  busy = true;
  // The status line says "Saving…" while the file is made, then shows again what it showed before.
  const before = msg;
  say(TEXT.saving);
  const title = item.title;
  let line: string = MAKE_FAILED.failed;
  try {
    if (!touchUpsReady()) throw new Error(TOUCH_WORDS.saveBlocked);
    const sent = asSaved(base);
    const e = downloadEncoding(chosen.format, chosen.quality);
    const mime = mimeOf(e);
    const b = await noted(await blobOf(e.type === "jpg" ? onWhiteOf(sent) : sent, mime, e.quality), noteFor(shownTouches(offeredItems(items), plan, W, H)));
    if (b !== null && b.type === mime && b.size > 0 && handOver(b, downloadName(title, mime), browserDownload)) line = TEXT.downloaded;
  } catch (err) {
    // Said below: the browser could not make the file (or a touch-up is not filled), and nothing was changed.
    if (err instanceof Error && err.message === TOUCH_WORDS.saveBlocked) line = TOUCH_WORDS.saveBlocked;
  }
  busy = false;
  msg = before;
  refresh();
  toast(line);
}

/**
 * The page cannot show the image's current version: the picture it holds is let go and the editor
 * closed with the page-level line, so no save can ever be made from a picture older than the image's
 * file (its last_replace would be the newer one, and the server would take it).
 */
function stale(): void {
  try {
    base?.close();
  } catch {
    // Let go either way.
  }
  base = null;
  items = [];
  busy = false;
  if (frame !== 0) cancelAnimationFrame(frame);
  frame = 0;
  closeText();
  closePicker(false);
  $("ie-dialog").hidden = true;
  $("ie").hidden = true;
  refresh();
  pageMessage(TEXT.reloadFailed);
}

// ---- Wiring ------------------------------------------------------------------------------------

function wire(): void {
  const c = pic();
  textBoxWords.placeholder = $<HTMLTextAreaElement>("ie-text-in").placeholder;
  textBoxWords.keys = $("ie-text-keys").textContent ?? "";
  c.addEventListener("pointerdown", onDown);
  // A double-click on a text or a bubble edits it with any tool, as on the desktop.
  c.addEventListener("dblclick", (e) => {
    if (busy || base === null || drag !== null) return;
    const hit = itemAt(items, toPic(e), HIT_SCREEN / zoom(), env.widthOf);
    // A Replace text too (Plan 21): its words edited again.
    if (hit === null || (!hasText(hit) && hit.kind !== "retext")) return;
    if (text !== null) closeText();
    sel = hit.id;
    draw();
    openText(hit);
  });
  c.addEventListener("pointermove", onMove);
  c.addEventListener("pointerup", (e) => onUp(e));
  c.addEventListener("pointercancel", (e) => {
    if (e.pointerId === pointer) cancelDrag();
  });
  // The browser took the pointer away (a system gesture, a window switch): the drag is taken back, never finished.
  c.addEventListener("lostpointercapture", (e) => {
    if (e.pointerId === pointer && drag !== null) cancelDrag();
  });
  const input = $<HTMLTextAreaElement>("ie-text-in");
  input.addEventListener("keydown", (e) => {
    // A key that ends an input method's composition is the composition's own, never the text's Enter.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      commitText();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelText();
    } else if (e.key === "Enter" && text !== null && "retext" in text) e.preventDefault(); // Replace text is one line
  });
  input.addEventListener("input", typeRetext);
  $("ie-text-done").addEventListener("click", commitText);
  $("ie-crop-apply").addEventListener("click", applyCrop);
  $("ie-crop-cancel").addEventListener("click", cancelCrop);
  for (const d of all<HTMLInputElement>(".ie-dv")) initDragValue(d);

  document.addEventListener("click", (e) => {
    const b = (e.target as Element).closest("button");
    if (b === null || b.closest(".ie-page") === null) return;
    if (b.dataset.tool !== undefined) return setTool(b.dataset.tool as ToolId);
    if (b.classList.contains("ie-later")) return say(notYet(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    if (b.dataset.save !== undefined) {
      const how = b.dataset.save;
      // Cancel changes nothing (and ends a wait for the touch-ups' fills: nothing is saved after it).
      if (how === "cancel") {
        cancelAttempt();
        closeSave();
        return refresh();
      }
      // The Format row as chosen, read before the dialog closes.
      startAttempt(how, choice());
      return;
    }
    // While a save runs, only the view changes (zoom, the panel): nothing that edits.
    // While a save runs, or waits for the touch-ups, only the view changes (zoom, the panel): nothing that edits.
    if ((busy || attempt !== null) && b.dataset.act !== "fit" && b.dataset.act !== "actual" && b.dataset.act !== "closePanel" && b.id !== "ie-props") return;
    if (b.classList.contains("ie-sw")) {
      const fill = b.classList.contains("ie-c-fillc");
      if (pickerOpenFor(b)) return closePicker(true);
      return openPicker(b, fill ? (curStyle().fill ?? fillOn()) : curStyle().stroke, (hex) => setStyle(fill ? { fill: hex } : { stroke: hex }));
    }
    if (b.classList.contains("ie-c-fill")) return setStyle({ fill: curStyle().fill !== null ? null : fillOn() });
    if (b.classList.contains("ie-c-bold")) {
      const it = selItem();
      return setRetext({ bold: !(it !== null && it.kind === "retext" && it.bold) });
    }
    if (b.classList.contains("ie-c-shadow")) return setStyle({ shadow: !curStyle().shadow });
    if (b.id === "ie-props") return setPanel(!panelOpen);
    const acts: Record<string, () => void> = {
      save: openSave,
      undo,
      redo,
      front: bringToFront,
      delete: deleteSelected,
      edittext: () => {
        // A box already open is taken as typed first (a new Replace text with nothing typed is not made).
        if (text !== null) commitText();
        const it = selItem();
        if (it !== null) openText(it);
      },
      fit: () => setZoom(null),
      actual: () => setZoom(1),
      closePanel: () => setPanel(false),
    };
    const act = b.dataset.act;
    if (act !== undefined && acts[act] !== undefined) acts[act]();
  });
  document.addEventListener("change", (e) => {
    const t = e.target as HTMLInputElement;
    if (t.type === "checkbox" && t.classList.contains("ie-c-fill")) setStyle({ fill: t.checked ? fillOn() : null });
    else if (t.type === "checkbox" && t.classList.contains("ie-c-shadow")) setStyle({ shadow: t.checked });
    else if (t.classList.contains("ie-hide")) setHideMode(t.value as HideAs);
    else if (t.type === "checkbox" && t.classList.contains("ie-c-bold")) setRetext({ bold: t.checked });
    else if (t.classList.contains("ie-fillas")) setFillMode(t.value === "smooth" ? "smooth" : "lines");
    else if (t.classList.contains("ie-font")) setRetext({ font: t.value === "serif" || t.value === "mono" ? t.value : "interface" });
    else if (t.classList.contains("ie-keep")) setRetext({ keep: t.value === "centre" || t.value === "right" ? t.value : "left" });
    else if (t.classList.contains("ie-zoom") && t.value !== "custom") setZoom(t.value === "fit" ? null : Number(t.value) / 100);
    else if (t.name === "ie-fmt") showChoice(choice());
  });
  // The quality's number follows the slider as it moves.
  $("ie-quality").addEventListener("input", () => showChoice(choice()));
  $("ie-dialog").addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    // Tab stays inside the dialog: the Format row (the checked radio, the slider while shown), then the buttons in their row.
    // Buttons turned off while the dialog waits for the touch-ups are not in the order.
    const f = all<HTMLElement>("#ie-dialog button, #ie-dialog input[type=range], #ie-dialog input[type=radio]:checked").filter((el) => el.offsetParent !== null && !(el instanceof HTMLButtonElement && el.disabled));
    const i = f.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
  });
  const narrow = window.matchMedia("(max-width: 999px)");
  document.addEventListener("keydown", (e) => {
    // Ctrl+S on this page is never the browser's own Save page, whatever state the editor is in.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") e.preventDefault();
    // No editor to act on: hidden, the narrow window's note in its place, or a save under way.
    if ($("ie").hidden || narrow.matches || busy) return;
    if (!$("ie-dialog").hidden) {
      if (e.key === "Escape") {
        cancelAttempt();
        closeSave();
        refresh();
      }
      return;
    }
    const t = e.target as HTMLElement;
    const k = e.key.toLowerCase();
    // Ctrl+S saves wherever the focus is (typing a text included), as on the desktop, never the browser's own Save page.
    if ((e.ctrlKey || e.metaKey) && k === "s" && !e.altKey) {
      e.preventDefault();
      return openSave();
    }
    const typing = t.tagName === "TEXTAREA" || t.tagName === "SELECT" || (t instanceof HTMLInputElement && !t.readOnly && t.type !== "checkbox");
    if (typing || $("ie-picker").contains(t)) return;
    if (e.ctrlKey || e.metaKey) {
      if (k === "z" && !e.shiftKey) undo();
      else if (k === "y" || (k === "z" && e.shiftKey)) redo();
      else return;
      e.preventDefault();
      return;
    }
    if (e.altKey) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      if (selItem() !== null) {
        e.preventDefault();
        deleteSelected();
      }
      return;
    }
    // Enter applies a crop frame, unless a button, a value or a list has the focus: its own Enter runs.
    const control = t instanceof HTMLButtonElement || t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLAnchorElement;
    if (e.key === "Enter" && pendingCrop !== null && !control) {
      e.preventDefault();
      return applyCrop();
    }
    if (e.key === "Escape") {
      if (pendingCrop !== null) return cancelCrop();
      if (drag !== null) cancelDrag();
      else if (sel !== null) {
        sel = null;
        draw();
      }
      return;
    }
    const chosen = toolForKey(e.key);
    if (chosen !== null && (t.tagName !== "INPUT" || t.classList.contains("ie-dv"))) {
      e.preventDefault();
      setTool(chosen);
    }
  });
  const canvasEl = $("ie-canvas");
  canvasEl.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      // Line and page wheel units as about 16 and 400 pixels.
      const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      setZoom(zoom() * (1 - dy * 0.002));
    },
    { passive: false },
  );
  new ResizeObserver(() => {
    if (zoomSet === null && base !== null) applyZoom();
  }).observe(canvasEl);
  window.addEventListener("beforeunload", (e) => {
    if (busy || dirty) e.preventDefault();
  });
  // A save under way when the tab closes: what it created and did not finish is given up.
  // Not when the page goes into the back/forward cache (persisted): it may come back, and its save with it.
  window.addEventListener("pagehide", (e) => {
    const giveUp = leftover.onPageHide(e.persisted);
    if (giveUp !== null) void Dash.api("DELETE", `/api/v1/media/${giveUp}`, undefined, { keepalive: true, terms: "hold" }).catch(() => {});
  });
}

function startPage(): void {
  const m = PATH.exec(location.pathname);
  if (m === null) return pageMessage(TEXT.notFound);
  id = m[1];
  wire();
  void load();
}

// Started as the page's script, the editor; started again as a worker from its own address, the touch-up
// engine's worker only (src/image/touch-worker.ts), which has no document and does nothing else.
if (typeof document === "undefined") serveTouch(self as unknown as WorkerScope);
else Dash.start(() => startPage());
