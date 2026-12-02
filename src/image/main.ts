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
  defaultStyle,
  dragLength,
  handleAt,
  handles,
  hidesSomething,
  itemAt,
  moved,
  resized,
  settled,
  toFront,
  type HideAs,
  type Item,
  type Point,
  type Style,
} from "../draw/model.ts";
import { ShadowCache, flatten, renderPicture, type RenderEnv, type Surface } from "../draw/render.ts";
import { canvasFont } from "../draw/text.ts";
import { RAIL, dragTo, isLive, startDrag, stepAt, textAt, toolForKey, type ToolId } from "../draw/tools.ts";
import { firstFitting } from "../editor/picture.ts";
import { upload, type Api } from "../clip/upload.ts";
import { closePicker, openPicker, pickerOpenFor, pickerShows } from "./picker.ts";
import { Leftover, PREVIEW_MAX_BYTES, PREVIEW_QUALITIES, imageType, maxBytesFor, mimeOf, previewSize, saveEncodings, type ItemView } from "./save-rules.ts";
import { MAKE_FAILED, NEW_RESTRICTED_TOO_LARGE, SEND_FAILED, TEXT, TOOL_LABEL } from "./words.ts";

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

type Snap = { items: Item[]; sel: number | null };
type Drag =
  | { mode: "draw"; it: Item; before: Snap }
  | { mode: "move" | "handle"; h: number; start: Point; orig: Item; moved: boolean };

let id = "";
let item: ItemView | null = null;
let type: "png" | "jpg" = "png";
let base: ImageBitmap | null = null;
let W = 1;
let H = 1;
let items: Item[] = [];
let sel: number | null = null;
let tool: ToolId = "select";
let zoomSet: number | null = null;
let hideMode: HideAs = "pixelate";
let panelOpen = false;
let dirty = false;
let msg: { t: string; text: string } | null = null;
let nid = 1;
let drag: Drag | null = null;
let text: { id: number } | { at: Point } | null = null;
let busy = false;
/** What a save under way created and has not committed: given up if the page is left (save-rules.ts). */
const leftover = new Leftover();
const history = new History<Snap>();
const styles: Record<string, Style> = Object.fromEntries(RAIL.flatMap((g) => g.tools).map((t) => [t.id, defaultStyle()]));
const shadows = new ShadowCache();

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const selItem = () => items.find((i) => i.id === sel) ?? null;
const curStyle = (): Style => selItem()?.style ?? styles[tool];
const snap = (): Snap => ({ items: clone(items), sel });

// ---- Drawing ---------------------------------------------------------------------------------

const measure = document.createElement("canvas").getContext("2d")!;
const env: RenderEnv = {
  surface(w, h): Surface {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    return { canvas, ctx: canvas.getContext("2d", { willReadFrequently: true })! };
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
  if (base !== null && picCtx !== null) renderPicture(picCtx, base, W, H, items, env, shadows);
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

/** The selection, as the desktop draws it: a gold outline 3 points outside the item over a dark halo, and white handles; an arrow only its two ends. */
function renderChrome(): void {
  const svg = $("ie-chrome");
  const z = zoom();
  svg.setAttribute("width", String(W * z));
  svg.setAttribute("height", String(H * z));
  const parts: SVGElement[] = [];
  const it = selItem();
  if (it !== null) {
    if (it.kind !== "arrow") {
      const b = bounds(it, env.widthOf);
      const box = { x: b.x * z - 3, y: b.y * z - 3, width: b.w * z + 6, height: b.h * z + 6, fill: "none" };
      parts.push(svgEl("rect", { ...box, stroke: "#16121c", "stroke-width": 3 }), svgEl("rect", { ...box, stroke: "#f5b841", "stroke-width": 1 }));
    }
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
  $("ie-edit-text").hidden = !(it !== null && it.kind === "text");
  $<HTMLButtonElement>("ie-undo").disabled = busy || !history.canUndo;
  $<HTMLButtonElement>("ie-redo").disabled = busy || !history.canRedo;
  $<HTMLButtonElement>("ie-save").disabled = busy || base === null;
  setOn($("ie-props"), panelOpen);
  $("ie-panel").hidden = !panelOpen;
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
  dirty = true;
  msg = null;
}

function restore(s: Snap): void {
  items = s.items;
  sel = s.items.some((i) => i.id === s.sel) ? s.sel : null;
  dirty = true;
  msg = null;
  draw();
}

function undo(): void {
  if (busy || drag !== null) return;
  if (text !== null) closeText();
  const prev = history.undo(snap());
  if (prev !== null) restore(prev);
}

function redo(): void {
  if (busy || drag !== null) return;
  if (text !== null) closeText();
  const next = history.redo(snap());
  if (next !== null) restore(next);
}

function setTool(t: ToolId): void {
  if (!isLive(t)) return say(TOOL_LABEL[t] + TEXT.laterSlice);
  if (text !== null) commitText();
  if (t !== tool) {
    tool = t;
    if (t !== "select") sel = null;
  }
  draw();
}

/** A style change to the selected item (one undo step per burst of changes), or to the tool's next items. */
function setStyle(patch: Partial<Style>): void {
  const it = selItem();
  const now = it?.style ?? styles[tool];
  // A change that changes nothing (a value typed back as it was) is no undo step.
  if ((Object.keys(patch) as (keyof Style)[]).every((k) => patch[k] === now[k])) return refresh();
  if (it !== null) {
    const key = `style:${it.id}`;
    const now = Date.now();
    if (!history.burst(key, now)) record();
    history.touched(key, now);
    Object.assign(it.style, patch);
    Object.assign(styles[it.kind], patch);
  } else Object.assign(styles[tool], patch);
  draw();
}

function setHideMode(mode: HideAs): void {
  const it = selItem();
  if (it !== null && it.kind === "obfuscate") {
    if (it.mode !== mode) {
      record();
      it.mode = mode;
    }
  } else hideMode = mode;
  draw();
}

function add(it: Item): void {
  items.push(it);
  sel = it.id;
}

function deleteSelected(): void {
  if (selItem() === null) return;
  record();
  items = items.filter((i) => i.id !== sel);
  sel = null;
  draw();
}

function bringToFront(): void {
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
  const z = zoom();
  const p = it !== null && it.kind === "text" ? { x: it.x, y: it.y } : at!;
  text = it !== null ? { id: it.id } : { at: p };
  const pop = $("ie-textpop");
  pop.style.left = `${Math.max(0, p.x * z)}px`;
  pop.style.top = `${Math.max(0, p.y * z)}px`;
  const input = $<HTMLTextAreaElement>("ie-text-in");
  input.value = it !== null && it.kind === "text" ? it.text : "";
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
  const t = text;
  const value = $<HTMLTextAreaElement>("ie-text-in").value;
  closeText();
  if (t === null) return;
  if ("id" in t) {
    const it = items.find((i) => i.id === t.id);
    if (it === undefined || it.kind !== "text") return;
    const v = value.replace(/\s+$/, "");
    if (v === "") {
      record();
      items = items.filter((i) => i !== it);
      sel = null;
    } else if (v !== it.text) {
      record();
      it.text = v;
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
  if (text !== null) {
    commitText();
    return;
  }
  const p = toPic(e);
  const z = zoom();
  capture(pic(), e.pointerId);
  const hi = handleAt(selItem(), p, 6 / z);
  if (hi >= 0) {
    drag = { mode: "handle", h: hi, start: p, orig: clone(selItem()!), moved: false };
    return;
  }
  const hit = itemAt(items, p, HIT_SCREEN / z, env.widthOf);
  if (tool === "select") {
    if (hit !== null) startMove(hit, p);
    else sel = null;
    return draw();
  }
  if (hit !== null) {
    // A drawing tool on an item: the Text tool edits a text; any tool selects it and switches to Select.
    if (tool === "text" && hit.kind === "text") return openText(hit);
    tool = "select";
    startMove(hit, p);
    return draw();
  }
  if (tool === "text") return openText(null, p);
  if (tool === "step") {
    record();
    add(stepAt(items, p, styles.step, nid++));
    return draw();
  }
  const before = snap();
  const it = startDrag(tool, p, W, H, styles[tool], nid++, hideMode);
  if (it === null) return;
  items.push(it);
  drag = { mode: "draw", it, before };
}

function cursorAt(p: Point): string {
  const z = zoom();
  if (tool === "select") return handleAt(selItem(), p, 6 / z) >= 0 ? "grab" : itemAt(items, p, HIT_SCREEN / z, env.widthOf) !== null ? "move" : "default";
  return tool === "text" ? "text" : "crosshair";
}

function onMove(e: PointerEvent): void {
  const p = toPic(e);
  const d = drag;
  if (d === null) {
    pic().style.cursor = cursorAt(p);
    return;
  }
  if (d.mode === "draw") {
    const grown = dragTo(d.it, p, W, H);
    items[items.indexOf(d.it)] = grown;
    d.it = grown;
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
  items[at] = d.mode === "move" ? moved(d.orig, dx, dy) : resized(d.orig, d.h, c);
  drawSoon();
}

function onUp(): void {
  const d = drag;
  if (d === null) return;
  drag = null;
  if (d.mode === "draw") {
    const at = items.indexOf(d.it);
    // A drag under 4 screen pixels makes nothing.
    if (dragLength(d.it) * zoom() < MIN_DRAG_SCREEN) items.splice(at, 1);
    else {
      items[at] = settled(d.it);
      record(d.before);
      sel = d.it.id;
    }
  } else {
    const at = items.findIndex((i) => i.id === sel);
    if (at >= 0) items[at] = settled(items[at]);
  }
  draw();
}

function cancelDrag(): void {
  const d = drag;
  drag = null;
  if (d === null) return;
  if (d.mode === "draw") items = items.filter((i) => i !== d.it);
  else if (d.moved) {
    const before = history.drop();
    if (before !== null) items = before.items;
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
  el.addEventListener("pointerdown", (e) => {
    if (!el.readOnly) return;
    e.preventDefault();
    el.focus();
    capture(el, e.pointerId);
    const x0 = e.clientX;
    const v0 = curStyle()[prop];
    let movedAway = false;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      if (Math.abs(dx) > 2) movedAway = true;
      if (movedAway) set(v0 + dx * speed);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      if (!movedAway) edit();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  });
  el.addEventListener("keydown", (e) => {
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

type Read = Blob | "locked" | "gone" | "signed_out" | "changed" | "failed";

/**
 * The image's file through the signed-in route (src/media-file.ts), a range at a time when it is
 * larger than one answer holds; every later round asks with If-Range and the first answer's ETag, so
 * a file swapped meanwhile (another replace) is "changed", never a mix of two files.
 */
async function readFile(): Promise<Read> {
  const chunks: Blob[] = [];
  let from = 0;
  let etag: string | null = null;
  let total = -1;
  for (let round = 0; round < 100; round++) {
    let r: Response;
    const headers: Record<string, string> = round === 0 ? {} : { range: `bytes=${from}-`, "if-range": etag ?? "" };
    try {
      r = await fetch(`/api/v1/media/${id}/file`, { headers, credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    } catch {
      return "failed";
    }
    if (r.status === 401) return "signed_out";
    if (r.status === 402) return "locked";
    if (r.status === 404) return "gone";
    const tag = r.headers.get("etag");
    if (round > 0 && (r.status !== 206 || tag !== etag)) return "changed";
    if (r.status === 200 && round === 0) return await r.blob();
    if (r.status !== 206) return "failed";
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
    if (range === null || Number(range[1]) !== from || Number(range[2]) < from) return "failed";
    if (total >= 0 && Number(range[3]) !== total) return "changed";
    total = Number(range[3]);
    etag = tag;
    const body = await r.blob();
    if (body.size !== Number(range[2]) - from + 1) return "failed";
    chunks.push(body);
    from = Number(range[2]) + 1;
    if (from >= total) break;
  }
  return new Blob(chunks);
}

async function load(): Promise<boolean> {
  const answer = await Dash.api("GET", `/api/v1/media/${id}`);
  if (answer.status === 401) {
    Dash.signedOut();
    return false;
  }
  if (answer.status === 404) return (pageMessage(TEXT.notFound), false);
  if (answer.status !== 200 || answer.data === null || typeof answer.data !== "object") return (pageMessage(Dash.failure(answer)), false);
  const view = answer.data as ItemView;
  const t = imageType(view);
  if (t === null) return (pageMessage(TEXT.notFound), false);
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
    $("ie-locked").hidden = false;
    return false;
  }
  if (read === "gone") return (pageMessage(TEXT.notFound), false);
  if (typeof read === "string") return (pageMessage(Dash.failure(null)), false);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(read);
  } catch {
    return (pageMessage(TEXT.unreadable), false);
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
  items = [];
  sel = null;
  drag = null;
  closeText();
  history.clear();
  dirty = false;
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

/** The new picture, in the first encoding that fits the limit; or why there is none. */
async function encode(canvas: HTMLCanvasElement, max: number): Promise<{ blob: Blob; mime: string } | "too_large" | "failed"> {
  const tries = saveEncodings(type);
  const sizes: (number | null)[] = [];
  for (const e of tries) {
    const b = await blobOf(canvas, mimeOf(e), e.quality);
    sizes.push(b === null || b.type !== mimeOf(e) ? null : b.size);
    if (firstFitting(sizes, max) === sizes.length - 1 && b !== null) return { blob: b, mime: mimeOf(e) };
  }
  return sizes.every((s) => s === null) ? "failed" : "too_large";
}

async function previewOf(full: HTMLCanvasElement): Promise<Blob | null> {
  const s = previewSize(W, H);
  const out = env.surface(s.width, s.height);
  out.ctx.imageSmoothingQuality = "high";
  out.ctx.drawImage(full, 0, 0, s.width, s.height);
  for (const q of PREVIEW_QUALITIES) {
    const b = await blobOf(out.canvas as HTMLCanvasElement, "image/jpeg", q);
    if (b !== null && b.size <= PREVIEW_MAX_BYTES) return b;
  }
  return null;
}

let opener: HTMLElement | null = null;

function openSave(): void {
  if (busy || base === null) return;
  if (text !== null) commitText();
  closePicker(false);
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $("ie-dialog-caution").hidden = !hidesSomething(items);
  $("ie-dialog").hidden = false;
  document.querySelector<HTMLElement>("#ie-dialog [data-save=replace]")!.focus();
}

function closeSave(): void {
  $("ie-dialog").hidden = true;
  const back = opener;
  opener = null;
  back?.focus();
}

async function save(mode: "replace" | "new"): Promise<void> {
  if (busy || base === null || item === null) return;
  busy = true;
  say(TEXT.saving);
  const it = item;
  const finish = (line: string) => {
    busy = false;
    say(line);
    toast(line);
  };
  try {
    const surface = flatten(base, W, H, items, env);
    const canvas = surface.canvas as HTMLCanvasElement;
    const max = maxBytesFor(it.access, limits());
    const made = await encode(canvas, max);
    if (made === "failed") return finish(MAKE_FAILED.failed);
    if (made === "too_large") return finish(mode === "new" && it.access !== "public" ? NEW_RESTRICTED_TOO_LARGE.replace("{mb}", String(Math.floor(limits().restricted / 1_000_000))) : MAKE_FAILED.too_large);
    const preview = it.has_preview === true ? await previewOf(canvas) : null;
    const api: Api = (method, path, body) => Dash.api(method, path, body, { timeout: TIMEOUT_MS, terms: "hold" });
    const result = await upload(
      api,
      { mode, kind: "image", contentType: made.mime, itemId: it.id, title: it.title, access: it.access, stamped: it.stamped === true, file: made.blob, preview, width: W, height: H, durationMs: null },
      { created: (rid) => leftover.created(rid), committing: () => leftover.done() },
    );
    leftover.done();
    if (result.ok) {
      if (mode === "replace") {
        busy = false;
        if (await load()) {
          say(TEXT.replaced);
          toast(TEXT.replaced);
        }
        return;
      }
      return finish(TEXT.savedNew);
    }
    if (result.reason === "signed_out") {
      busy = false;
      return Dash.signedOut();
    }
    const mb = String(Math.floor(limits().restricted / 1_000_000));
    finish(result.reason === "too_large_to_restrict" && mode === "new" ? NEW_RESTRICTED_TOO_LARGE.replace("{mb}", mb) : SEND_FAILED[result.reason].replace("{mb}", mb));
  } catch {
    leftover.done();
    finish(MAKE_FAILED.failed);
  }
}

// ---- Wiring ------------------------------------------------------------------------------------

function wire(): void {
  const c = pic();
  c.addEventListener("pointerdown", onDown);
  c.addEventListener("pointermove", onMove);
  c.addEventListener("pointerup", onUp);
  c.addEventListener("pointercancel", onUp);
  c.addEventListener("dblclick", (e) => {
    const it = itemAt(items, toPic(e), HIT_SCREEN / zoom(), env.widthOf);
    if (tool === "select" && it !== null && it.kind === "text") openText(it);
  });
  const input = $<HTMLTextAreaElement>("ie-text-in");
  input.addEventListener("keydown", (e) => {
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
  for (const d of all<HTMLInputElement>(".ie-dv")) initDragValue(d);

  document.addEventListener("click", (e) => {
    const b = (e.target as Element).closest("button");
    if (b === null || b.closest(".ie-page") === null) return;
    if (b.dataset.tool !== undefined) return setTool(b.dataset.tool as ToolId);
    if (b.classList.contains("ie-later")) return say((b.getAttribute("aria-label") ?? b.textContent ?? "") + TEXT.laterSlice);
    if (b.dataset.save !== undefined) {
      const how = b.dataset.save;
      closeSave();
      if (how === "replace" || how === "new") void save(how);
      return;
    }
    if (b.classList.contains("ie-sw")) {
      const fill = b.classList.contains("ie-c-fillc");
      if (pickerOpenFor(b)) return closePicker(true);
      return openPicker(b, fill ? (curStyle().fill ?? WHITE) : curStyle().stroke, (hex) => setStyle(fill ? { fill: hex } : { stroke: hex }));
    }
    if (b.classList.contains("ie-c-fill")) return setStyle({ fill: curStyle().fill !== null ? null : WHITE });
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
    if (t.type === "checkbox" && t.classList.contains("ie-c-fill")) setStyle({ fill: t.checked ? WHITE : null });
    else if (t.type === "checkbox" && t.classList.contains("ie-c-shadow")) setStyle({ shadow: t.checked });
    else if (t.classList.contains("ie-hide")) setHideMode(t.value as HideAs);
    else if (t.classList.contains("ie-zoom") && t.value !== "custom") setZoom(t.value === "fit" ? null : Number(t.value) / 100);
  });
  $("ie-dialog").addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    // Tab stays inside the dialog.
    const f = all<HTMLButtonElement>("#ie-dialog button");
    const i = f.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
  });
  document.addEventListener("keydown", (e) => {
    if ($("ie").hidden) return;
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
    if (e.key === "Escape") {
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
      setZoom(zoom() * (1 - e.deltaY * 0.002));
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
