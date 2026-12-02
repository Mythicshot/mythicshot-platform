// The image editor's colour picker (card I1): the desktop's picker gives any colour with its opacity,
// which a browser's own colour input cannot (it has no opacity), so this is a small one of the same
// parts: a square of saturation and brightness, a hue slider, an opacity slider and the colour's code
// (#rrggbbaa). The page holds one (#ie-picker, src/dash/image-editor.ts) and opens it under a swatch.
// Every part works with the keyboard: the square with the arrow keys, the sliders as sliders, the code
// as text (Enter takes it). Escape, a click outside or the swatch again closes it, and the focus goes
// back to the swatch. No markup is made: the parts are the document's, values go through properties.
import { hsvToRgb, parseHex, rgbToHsv, toHex, type Hsv } from "./colour.ts";

type Open = { anchor: HTMLElement; hsv: Hsv; a: number; onChange: (hex: string) => void };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let open: Open | null = null;
let wired = false;

function drawSquare(): void {
  if (open === null) return;
  const c = $<HTMLCanvasElement>("ie-sv");
  const g = c.getContext("2d");
  if (g === null) return;
  const { width: w, height: h } = c;
  const hue = hsvToRgb({ h: open.hsv.h, s: 1, v: 1 }, 255);
  g.fillStyle = toHex(hue);
  g.fillRect(0, 0, w, h);
  const white = g.createLinearGradient(0, 0, w, 0);
  white.addColorStop(0, "#ffffffff");
  white.addColorStop(1, "#ffffff00");
  g.fillStyle = white;
  g.fillRect(0, 0, w, h);
  const black = g.createLinearGradient(0, 0, 0, h);
  black.addColorStop(0, "#00000000");
  black.addColorStop(1, "#000000ff");
  g.fillStyle = black;
  g.fillRect(0, 0, w, h);
  const x = open.hsv.s * w;
  const y = (1 - open.hsv.v) * h;
  g.lineWidth = 2;
  g.strokeStyle = open.hsv.v > 0.5 ? "#000000ff" : "#ffffffff";
  g.beginPath();
  g.arc(x, y, 5, 0, Math.PI * 2);
  g.stroke();
}

function show(): void {
  if (open === null) return;
  drawSquare();
  $<HTMLInputElement>("ie-hue").value = String(Math.round(open.hsv.h));
  $<HTMLInputElement>("ie-alpha").value = String(Math.round((open.a / 255) * 100));
  const hex = $<HTMLInputElement>("ie-hex");
  if (document.activeElement !== hex) hex.value = toHex(hsvToRgb(open.hsv, open.a));
  $("ie-sv").setAttribute("aria-valuenow", String(Math.round(open.hsv.s * 100)));
  $("ie-sv").setAttribute("aria-valuetext", `${Math.round(open.hsv.s * 100)}%, ${Math.round(open.hsv.v * 100)}%`);
}

function emit(): void {
  if (open === null) return;
  open.onChange(toHex(hsvToRgb(open.hsv, open.a)));
  show();
}

function wire(): void {
  if (wired) return;
  wired = true;
  const sv = $<HTMLCanvasElement>("ie-sv");
  const at = (e: PointerEvent) => {
    if (open === null) return;
    const r = sv.getBoundingClientRect();
    open.hsv = { ...open.hsv, s: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), v: Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height)) };
    emit();
  };
  let held = false;
  sv.addEventListener("pointerdown", (e) => {
    held = true;
    try {
      sv.setPointerCapture(e.pointerId);
    } catch {
      // A pointer the browser no longer knows: the square still follows it while it is over it.
    }
    at(e);
  });
  sv.addEventListener("pointermove", (e) => {
    if (held) at(e);
  });
  const release = () => (held = false);
  sv.addEventListener("pointerup", release);
  sv.addEventListener("pointercancel", release);
  sv.addEventListener("keydown", (e) => {
    if (open === null) return;
    const step = e.shiftKey ? 0.1 : 0.02;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (d === undefined) return;
    e.preventDefault();
    open.hsv = { ...open.hsv, s: Math.min(1, Math.max(0, open.hsv.s + d[0])), v: Math.min(1, Math.max(0, open.hsv.v + d[1])) };
    emit();
  });
  $<HTMLInputElement>("ie-hue").addEventListener("input", (e) => {
    if (open === null) return;
    open.hsv = { ...open.hsv, h: Number((e.target as HTMLInputElement).value) };
    emit();
  });
  $<HTMLInputElement>("ie-alpha").addEventListener("input", (e) => {
    if (open === null) return;
    open.a = Math.round((Number((e.target as HTMLInputElement).value) / 100) * 255);
    emit();
  });
  const hex = $<HTMLInputElement>("ie-hex");
  const take = () => {
    const c = parseHex(hex.value);
    if (open === null || c === null) return show();
    open.hsv = rgbToHsv(c);
    open.a = c.a;
    emit();
  };
  hex.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      take();
    }
  });
  hex.addEventListener("change", take);
  $("ie-picker").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePicker(true);
    }
  });
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (open === null) return;
      const t = e.target as Node;
      if ($("ie-picker").contains(t) || open.anchor.contains(t)) return;
      closePicker(false);
    },
    true,
  );
}

/** Whether the picker is open under `anchor`. */
export const pickerOpenFor = (anchor: HTMLElement) => open !== null && open.anchor === anchor;

/** Opens the picker under `anchor` with `hex`; every change is handed to `onChange` as "#rrggbbaa". */
export function openPicker(anchor: HTMLElement, hex: string, onChange: (hex: string) => void): void {
  wire();
  closePicker(false);
  const c = parseHex(hex) ?? { r: 0, g: 0, b: 0, a: 255 };
  open = { anchor, hsv: rgbToHsv(c), a: c.a, onChange };
  const p = $("ie-picker");
  p.hidden = false;
  const r = anchor.getBoundingClientRect();
  const pw = p.offsetWidth;
  const ph = p.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left));
  const top = r.bottom + 6 + ph > window.innerHeight - 8 ? Math.max(8, r.top - ph - 6) : r.bottom + 6;
  p.style.left = `${left}px`;
  p.style.top = `${top}px`;
  anchor.setAttribute("aria-expanded", "true");
  show();
  $("ie-sv").focus();
}

/** Closes the picker; with `refocus`, the focus goes back to its swatch. */
export function closePicker(refocus: boolean): void {
  if (open === null) return;
  const anchor = open.anchor;
  open = null;
  $("ie-picker").hidden = true;
  anchor.setAttribute("aria-expanded", "false");
  if (refocus) anchor.focus();
}

/** Shows `hex` in the picker when it is open under `anchor` (an Undo, or another selection, changed the colour under it). */
export function pickerShows(anchor: HTMLElement, hex: string): void {
  if (open === null || open.anchor !== anchor) return;
  const c = parseHex(hex);
  if (c === null) return;
  const now = toHex(hsvToRgb(open.hsv, open.a));
  if (now === toHex(c)) return;
  open.hsv = rgbToHsv(c);
  open.a = c.a;
  show();
}
