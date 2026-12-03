// The image editor's script (Plan 18c, card I1): the thin layer between the page
// (src/dash/image-editor.ts), the picture engine (src/draw/: the items, their geometry, the history
// and the renderer) and the API. It reads the image through the signed-in file route, draws it and
// its items on a canvas the picture's own size (the browser scales it for the zoom), puts the
// selection's outline and handles on an SVG over it in screen pixels, and saves by drawing the same
// into a fresh canvas and sending it as the image's new file (src/clip/upload.ts).
//
// Data reaches the page through textContent and element properties only: no markup is ever made from
// data (the item's name included), and no style attribute is written, only style properties.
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
  type HideAs,
  type Item,
  type Point,
  type Style,
} from "../draw/model.ts";
import { ShadowCache, flatten, renderPicture, type RenderEnv, type Surface } from "../draw/render.ts";
import { canvasFont } from "../draw/text.ts";
import { PICTURE_BUDGET } from "../draw/pixels.ts";
import { drawnEnough, dragTo, isLive, pressOutcome, startDrag, startStyles, stepAt, textAt, toolForKey, toolOf, type ToolId } from "../draw/tools.ts";
import { firstFitting, type Encoding } from "../editor/picture.ts";
import { upload, type Api } from "../clip/upload.ts";
import { closePicker, openPicker, pickerOpenFor, pickerShows } from "./picker.ts";
import { readItemFile } from "./read-file.ts";
import { keep, recall } from "./remember.ts";
import { Leftover, PREVIEW_MAX_BYTES, PREVIEW_QUALITIES, QUALITY, downloadEncoding, formatEncodings, formatOf, imageType, maxBytesFor, mimeOf, previewSize, qualityOf, type Format, type ItemView } from "./save-rules.ts";
import { downloadName, handOver, type DownloadEnv } from "./download.ts";
import { readSource, sourceNow, stillSource } from "../source-now.ts";
import { MAKE_FAILED, NEW_RESTRICTED_TOO_LARGE, SEND_FAILED, TEXT, TOOL_LABEL, notYet } from "./words.ts";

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
/** Keeps each tool's style for the next page load. */
const keepStyles = () => keep(store, { styles, hide: hideMode });
let panelOpen = false;
let dirty = false;
let msg: { t: string; text: string } | null = null;
let nid = 1;
let drag: Drag | null = null;
let text: { id: number } | { at: Point } | null = null;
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

const measure = document.createElement("canvas").getContext("2d")!;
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
    measure.font = canvasFont(size);
    if ("fontKerning" in measure) measure.fontKerning = "none";
    return measure.measureText(line).width;
  },
};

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
  const live = drag === null || drag.mode === "press" || drag.mode === "crop" ? null : drag.mode === "draw" ? drag.it.id : sel;
  if (base !== null && picCtx !== null) renderPicture(picCtx, base, W, H, items, env, shadows, live, crop);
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
  const bar = $("ie-cropbar");
  bar.hidden = pendingCrop === null;
  if (pendingCrop !== null) {
    bar.style.left = `${Math.max(0, pendingCrop.x * z)}px`;
    bar.style.top = `${(pendingCrop.y + pendingCrop.h) * z + 8}px`;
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
  for (const d of all<HTMLInputElement>(".ie-dv")) if (d.readOnly) d.value = cs[d.dataset.prop as "width" | "size"].toFixed(1) + (d.dataset.suffix ?? "");
  const obfSel = it !== null && it.kind === "obfuscate";
  for (const e of all(".ie-hidewrap")) e.hidden = !(tool === "obfuscate" || obfSel);
  for (const s of all<HTMLSelectElement>(".ie-hide")) s.value = obfSel ? it.mode : hideMode;
  for (const e of all(".ie-selonly")) e.hidden = it === null;
  $("ie-edit-text").hidden = !hasText(it);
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
  items = s.items;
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
  if (!isLive(t)) return say(notYet(TOOL_LABEL[t]));
  if (text !== null) commitText();
  pendingCrop = null;
  if (t !== tool) {
    tool = t;
    if (t !== "select") sel = null;
  }
  draw();
}

/** A style change to the selected item (one undo step per burst of changes), or to the tool's next items. */
function setStyle(patch: Partial<Style>): void {
  if (busy) return refresh();
  const it = selItem();
  const now = curStyle();
  // A change that changes nothing (a value typed back as it was) is no undo step.
  if ((Object.keys(patch) as (keyof Style)[]).every((k) => patch[k] === now[k])) return refresh();
  if (it !== null) {
    const key = `style:${it.id}`;
    const now = Date.now();
    if (!history.burst(key, now)) record();
    else changed();
    history.touched(key, now);
    Object.assign(it.style, patch);
    // The tool that makes this kind remembers the item's whole style, as the desktop's remember_style.
    if (styles[it.kind] !== undefined) styles[it.kind] = { ...it.style };
  } else if (styles[tool] !== undefined) Object.assign(styles[tool], patch);
  keepStyles();
  draw();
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
  if (busy || selItem() === null) return;
  record();
  items = items.filter((i) => i.id !== sel);
  sel = null;
  draw();
}

function bringToFront(): void {
  if (busy || sel === null) return;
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

function closeText(): void {
  text = null;
  $("ie-textpop").hidden = true;
}

function commitText(): void {
  if (busy) return;
  const t = text;
  const value = $<HTMLTextAreaElement>("ie-text-in").value;
  closeText();
  if (t === null) return;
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
  if (e.button !== 0 || busy || base === null) return;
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
    if (hit !== null) startMove(hit, p);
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
  const it = startDrag(tool, p, W, H, toolStyle(), nid, hideMode);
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
  if (d.mode === "crop") {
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
  if (d.mode === "draw" || d.mode === "press" || d.mode === "crop") {
    const end = d.mode === "draw" ? d.end : e !== undefined ? toPic(e) : d.start;
    const far = d.mode === "draw" ? drawnEnough(d.it, d.start, end, zoom()) : dragged(d.start, end);
    const outcome = pressOutcome(tool, far, d.hit);
    if (d.mode === "crop") {
      const f = norm(d.frame);
      // A frame more than MIN_CROP pixels each way waits for Apply crop (Enter) or Cancel (Esc).
      if (outcome === "crop" && f.w > MIN_CROP && f.h > MIN_CROP) pendingCrop = f;
    }
    if (d.mode === "draw") {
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
  }
  draw();
}

function cancelDrag(): void {
  const d = drag;
  drag = null;
  pointer = null;
  if (d === null) return;
  if (d.mode === "draw") items = items.filter((i) => i !== d.it);
  else if (d.mode !== "press" && d.mode !== "crop" && d.moved) {
    // Taken back as if it never started: the redo list stays as it was.
    const before = history.drop();
    if (before !== null) {
      items = before.items;
      version = before.v;
    }
  }
  draw();
}

// ---- Values dragged sideways ("3.0 px"), or typed ----------------------------------------------

function initDragValue(el: HTMLInputElement): void {
  const prop = el.dataset.prop as "width" | "size";
  const range = prop === "width" ? WIDTH_RANGE : SIZE_RANGE;
  const speed = Number(el.dataset.speed);
  const set = (v: number) => setStyle({ [prop]: Math.round(clamp(v, range.min, range.max) * 10) / 10 });
  const edit = () => {
    el.readOnly = false;
    el.value = curStyle()[prop].toFixed(1);
    el.select();
  };
  const done = (keep: boolean) => {
    if (el.readOnly) return;
    const v = parseFloat(el.value);
    el.readOnly = true;
    if (keep && Number.isFinite(v)) set(v);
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
    const v0 = curStyle()[prop];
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
        set(curStyle()[prop] + step);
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

/** The new picture, in the first of these encodings that fits the limit; or why there is none. */
async function encode(canvas: HTMLCanvasElement, max: number, tries: Encoding[]): Promise<{ blob: Blob; mime: string } | "too_large" | "failed"> {
  const sizes: (number | null)[] = [];
  // Every JPEG tried is made from the picture on white.
  let onWhite: HTMLCanvasElement | null = null;
  for (const e of tries) {
    if (e.type === "jpg" && onWhite === null) onWhite = onWhiteOf(canvas);
    const b = await blobOf(e.type === "jpg" && onWhite !== null ? onWhite : canvas, mimeOf(e), e.quality);
    sizes.push(b === null || b.type !== mimeOf(e) ? null : b.size);
    if (firstFitting(sizes, max) === sizes.length - 1 && b !== null) return { blob: b, mime: mimeOf(e) };
  }
  return sizes.every((s) => s === null) ? "failed" : "too_large";
}

async function previewOf(full: HTMLCanvasElement): Promise<Blob | null> {
  const s = previewSize(W, H);
  const out = env.surface(s.width, s.height);
  // A JPEG has no transparency: on white, as the picture itself.
  out.ctx.fillStyle = "#ffffffff";
  out.ctx.fillRect(0, 0, s.width, s.height);
  out.ctx.imageSmoothingQuality = "high";
  out.ctx.drawImage(full, 0, 0, s.width, s.height);
  for (const q of PREVIEW_QUALITIES) {
    const b = await blobOf(out.canvas as HTMLCanvasElement, "image/jpeg", q);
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
  if (busy || base === null || drag !== null) return;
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
  $("ie-dialog-caution").hidden = !hidesSomething(items);
  $("ie-dialog-new").hidden = !hidesSomething(items);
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
  return flatten(from, W, H, items, env, crop).canvas as HTMLCanvasElement;
}

async function save(mode: "replace" | "new", fmt: Choice): Promise<void> {
  if (busy || base === null || item === null) return;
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
    const sent = asSaved(base);
    const encoded = await encode(sent, maxBytesFor(opened.access, limits()), formatEncodings(fmt.format, fmt.quality));
    if (encoded === "failed") return finish(MAKE_FAILED.failed);
    if (encoded === "too_large") return finish(mode === "new" && opened.access !== "public" ? NEW_RESTRICTED_TOO_LARGE.replace("{mb}", String(Math.floor(limits().restricted / 1_000_000))) : MAKE_FAILED.too_large);
    made = encoded;
    preview = opened.has_preview === true ? await previewOf(sent) : null;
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
  if (busy || base === null || item === null) return;
  busy = true;
  // The status line says "Saving…" while the file is made, then shows again what it showed before.
  const before = msg;
  say(TEXT.saving);
  const title = item.title;
  let line: string = MAKE_FAILED.failed;
  try {
    const sent = asSaved(base);
    const e = downloadEncoding(chosen.format, chosen.quality);
    const mime = mimeOf(e);
    const b = await blobOf(e.type === "jpg" ? onWhiteOf(sent) : sent, mime, e.quality);
    if (b !== null && b.type === mime && b.size > 0 && handOver(b, downloadName(title, mime), browserDownload)) line = TEXT.downloaded;
  } catch {
    // Said below: the browser could not make the file, and nothing was changed.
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
  c.addEventListener("pointerdown", onDown);
  // A double-click on a text or a bubble edits it with any tool, as on the desktop.
  c.addEventListener("dblclick", (e) => {
    if (busy || base === null || drag !== null) return;
    const hit = itemAt(items, toPic(e), HIT_SCREEN / zoom(), env.widthOf);
    if (hit === null || !hasText(hit)) return;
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
      closeText();
      draw();
    }
  });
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
      // The Format row as chosen, read before the dialog closes; Cancel changes nothing.
      const chosen = choice();
      closeSave();
      if (how === "replace" || how === "new") void save(how, chosen);
      else if (how === "download") void download(chosen);
      return;
    }
    // While a save runs, only the view changes (zoom, the panel): nothing that edits.
    if (busy && b.dataset.act !== "fit" && b.dataset.act !== "actual" && b.dataset.act !== "closePanel" && b.id !== "ie-props") return;
    if (b.classList.contains("ie-sw")) {
      const fill = b.classList.contains("ie-c-fillc");
      if (pickerOpenFor(b)) return closePicker(true);
      return openPicker(b, fill ? (curStyle().fill ?? fillOn()) : curStyle().stroke, (hex) => setStyle(fill ? { fill: hex } : { stroke: hex }));
    }
    if (b.classList.contains("ie-c-fill")) return setStyle({ fill: curStyle().fill !== null ? null : fillOn() });
    if (b.classList.contains("ie-c-shadow")) return setStyle({ shadow: !curStyle().shadow });
    if (b.id === "ie-props") return setPanel(!panelOpen);
    const acts: Record<string, () => void> = {
      save: openSave,
      undo,
      redo,
      front: bringToFront,
      delete: deleteSelected,
      edittext: () => {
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
    else if (t.classList.contains("ie-zoom") && t.value !== "custom") setZoom(t.value === "fit" ? null : Number(t.value) / 100);
    else if (t.name === "ie-fmt") showChoice(choice());
  });
  // The quality's number follows the slider as it moves.
  $("ie-quality").addEventListener("input", () => showChoice(choice()));
  $("ie-dialog").addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    // Tab stays inside the dialog: the Format row (the checked radio, the slider while shown), then the buttons in their row.
    const f = all<HTMLElement>("#ie-dialog button, #ie-dialog input[type=range], #ie-dialog input[type=radio]:checked").filter((el) => el.offsetParent !== null);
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
      if (e.key === "Escape") closeSave();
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

Dash.start(() => startPage());
