// The tour editor's parts of the page made from the tour's data (the steps strip's items, the
// chapters' names in it, a message line) and the text it is typed into (the card's words and the
// notes, typed on in place; the panel's text fields). Every value reaches the page through
// textContent or an attribute set as a value, never as markup; what is typed or pasted is read
// back as text and pasted or dropped as plain text only. test/node-editor-dom.test.ts holds these
// and the player's drawing to that with hostile text.
import { el, svgEl } from "../player/draw.ts";
import { fits, type Step } from "./model.ts";
import { TEXT } from "./words.ts";

export { TEXT };

/** A message line: its text, hidden while it has nothing to say; `plain` for a line that only informs (the text colour), else a failure's colour. */
export function say(line: HTMLElement, text: string, plain = false): void {
  if (line.textContent !== text) line.textContent = text;
  line.classList.toggle("plain", plain);
  line.hidden = text === "";
}

/** "Step 2 of 6". */
export const stepOfText = (n: number, total: number) => TEXT.step + n + TEXT.of + total;

/** One chapter's name in the strip, before its steps: the author's own text, bidi-isolated by the stylesheet. */
export function chapterItem(title: string): HTMLLIElement {
  const li = el("li");
  li.append(el("span", "chap", title));
  li.setAttribute("aria-hidden", "true");
  return li;
}

/**
 * One step in the strip: a button holding the small drawing of the step's picture (`img`, made once
 * per step by the caller and moved here, so drawing the strip again downloads nothing), its number, a tag for a
 * card and for notes, and " · end" on the tour's last step.
 */
export function thumbItem(step: Step, img: HTMLElement, n: number, total: number, last: boolean, current: boolean): { li: HTMLLIElement; button: HTMLButtonElement } {
  const li = el("li");
  const b = el("button", "th");
  b.type = "button";
  b.setAttribute("aria-label", stepOfText(n, total));
  if (current) b.setAttribute("aria-current", "step");
  b.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight Delete");
  b.append(img, el("span", "n", String(n) + (last ? TEXT.endTag : "")));
  if (step.card !== null) b.append(el("em", "", TEXT.cardTag));
  if (step.notes.length > 0) b.append(el("em", "", TEXT.textTag));
  li.append(b);
  return { li, button: b };
}

/** A step's picture, made once: the app's own checked address (set now, or later by the caller when it is to be seen), with nothing that loads it again. */
export function pictureOf(src: string, cls: string, broken: () => void, lazy = false): HTMLImageElement {
  const img = el("img", cls);
  img.alt = "";
  img.decoding = "async";
  if (lazy) img.loading = "lazy";
  img.draggable = false;
  img.addEventListener("error", broken);
  // An address only when there is one: an empty one is never set (it would count as a failed picture).
  if (src !== "") img.setAttribute("src", src);
  return img;
}

/** A field over its limit is shown so for a moment: its text stays as it was. */
function flash(e: HTMLElement): void {
  e.setAttribute("aria-invalid", "true");
  setTimeout(() => e.removeAttribute("aria-invalid"), 1500);
}

/** A text field held to `max` characters as the server counts them: typing or pasting past it is refused visibly, never cut. */
export function limitInput(input: HTMLInputElement, max: number, put: (v: string) => void): void {
  let good = input.value;
  input.addEventListener("focus", () => (good = input.value));
  input.addEventListener("input", () => {
    if (!fits(input.value, max)) {
      input.value = good;
      flash(input);
      return;
    }
    good = input.value;
    put(input.value);
  });
}

export type EditableOpts = {
  /** Its accessible name. */
  label: string;
  /** Whether it takes line breaks. */
  multi: boolean;
  /** Its limit, in characters as the server counts them. */
  max: number;
  /** Its text as written (a card body with its ** markers), shown while it is typed on. */
  raw: () => string;
  /** Called with the text on every change within the limit. */
  put: (v: string) => void;
  /** Called when it loses the focus. */
  blur?: () => void;
};

/** The text of a part typed on: line breaks as line feeds, without the trailing one the browser adds. */
function textOf(e: HTMLElement): string {
  const t = typeof e.innerText === "string" ? e.innerText : (e.textContent ?? "");
  return t.replace(/\n$/, "");
}

/** Plain text put where the caret is (or at the end), as a text node: never markup. */
function insertPlain(e: HTMLElement, text: string): void {
  const sel = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
  const node = document.createTextNode(text);
  if (sel !== null && sel.rangeCount > 0 && e.contains(sel.anchorNode)) {
    const r = sel.getRangeAt(0);
    r.deleteContents();
    r.insertNode(node);
    r.setStartAfter(node);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  } else e.append(node);
}

/**
 * A part of the card or a note typed on in place: the browser's own plain-text editing where it has
 * it, else ordinary editing with paste and drop taken as plain text only; its words read back as
 * text, held to its limit (typing past it is refused visibly, never cut).
 */
export function editable(e: HTMLElement, o: EditableOpts): void {
  e.setAttribute("contenteditable", "plaintext-only");
  if (e.contentEditable !== "plaintext-only") e.setAttribute("contenteditable", "true");
  e.setAttribute("role", "textbox");
  e.setAttribute("aria-label", o.label);
  if (o.multi) e.setAttribute("aria-multiline", "true");
  e.spellcheck = true;
  let good = o.raw();
  const changed = () => {
    const v = o.multi ? textOf(e) : textOf(e).replace(/\n/g, " ");
    if (!fits(v, o.max)) {
      e.textContent = good;
      flash(e);
      return;
    }
    good = v;
    o.put(v);
  };
  const plain = (text: string) => {
    insertPlain(e, o.multi ? text.replace(/\r\n?/g, "\n") : text.replace(/\r\n?|\n/g, " "));
    changed();
  };
  e.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  e.addEventListener("focus", () => {
    good = o.raw();
    if (e.textContent !== good) e.textContent = good;
  });
  e.addEventListener("keydown", (ev: KeyboardEvent) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && !o.multi) {
      ev.preventDefault();
      e.blur();
    }
    if (ev.key === "Escape") e.blur();
  });
  e.addEventListener("paste", (ev: ClipboardEvent) => {
    ev.preventDefault();
    plain(ev.clipboardData ? ev.clipboardData.getData("text/plain") : "");
  });
  e.addEventListener("drop", (ev: DragEvent) => {
    ev.preventDefault();
    plain(ev.dataTransfer ? ev.dataTransfer.getData("text/plain") : "");
  });
  e.addEventListener("input", changed);
  e.addEventListener("blur", () => o.blur?.());
}

/** A shape over the picture (card W3), as src/editor/picture.ts has it, in percent of the picture. */
export type DrawnShape = { kind: "arrow"; x1: number; y1: number; x2: number; y2: number } | { kind: "rect" | "highlight" | "hide"; x: number; y: number; w: number; h: number };

/** The red of the arrows and rectangles drawn into a picture (the mockup's own red swatch), and the highlight's yellow. */
export const DRAW_RED = "#e5484d";
export const DRAW_HIGHLIGHT = "rgba(255, 213, 0, 0.35)";

/**
 * One drawn shape's handle over the picture: a button at the shape's box (an arrow's, the box its two
 * ends span), named by its tool, moved by pointer or keyboard; with a grip to resize a box. Only
 * fixed words and numbers reach it.
 */
export function shapeHandle(s: DrawnShape, label: string, current: boolean): HTMLButtonElement {
  const b = el("button", "ed-shape " + s.kind);
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown Alt+ArrowRight Alt+ArrowDown Delete Enter Escape");
  if (current) b.setAttribute("aria-current", "true");
  const box = s.kind === "arrow" ? { x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) } : s;
  b.style.left = box.x + "%";
  b.style.top = box.y + "%";
  // An arrow's handle is never thinner than a finger can take.
  b.style.width = s.kind === "arrow" ? `max(${box.w}%, 24px)` : box.w + "%";
  b.style.height = s.kind === "arrow" ? `max(${box.h}%, 24px)` : box.h + "%";
  if (s.kind !== "arrow") b.append(el("span", "ed-grip"));
  return b;
}

/** The part a crop keeps, over the picture, the rest dimmed; with a grip to resize it. */
export function cropHandle(c: { x: number; y: number; w: number; h: number }, label: string): HTMLButtonElement {
  const b = el("button", "ed-crop");
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown Alt+ArrowRight Alt+ArrowDown Delete Enter Escape");
  b.style.left = c.x + "%";
  b.style.top = c.y + "%";
  b.style.width = c.w + "%";
  b.style.height = c.h + "%";
  b.append(el("span", "ed-grip"));
  return b;
}

/**
 * The lines of the drawn arrows and rectangles, in the picture's own pixels (W x H) so they look as
 * they will be drawn into it: `line` wide, an arrow's head the triangle `head` gives.
 */
export function drawnLines(shapes: readonly DrawnShape[], W: number, H: number, line: number, head: (x1: number, y1: number, x2: number, y2: number) => [number, number][]): SVGElement {
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
  for (const s of shapes) {
    if (s.kind === "rect") svg.append(svgEl("rect", { x: (s.x / 100) * W + line / 2, y: (s.y / 100) * H + line / 2, width: Math.max(0, (s.w / 100) * W - line), height: Math.max(0, (s.h / 100) * H - line), fill: "none", stroke: DRAW_RED, "stroke-width": line }));
    if (s.kind !== "arrow") continue;
    const x1 = (s.x1 / 100) * W;
    const y1 = (s.y1 / 100) * H;
    const x2 = (s.x2 / 100) * W;
    const y2 = (s.y2 / 100) * H;
    const tri = head(x1, y1, x2, y2);
    const bx = (tri[1][0] + tri[2][0]) / 2;
    const by = (tri[1][1] + tri[2][1]) / 2;
    svg.append(svgEl("line", { x1, y1, x2: bx, y2: by, stroke: DRAW_RED, "stroke-width": line, "stroke-linecap": "round" }));
    svg.append(svgEl("polygon", { points: tri.map((p) => p.join(",")).join(" "), fill: DRAW_RED }));
  }
  return svg;
}

/**
 * The editor made visibly read-only (the plan refused a change, or the tour is gone): faded, its
 * parts inert so no control takes an edit, nothing typed on any more, Publish off.
 */
export function makeReadOnly(ed: HTMLElement, parts: readonly HTMLElement[], publish: HTMLButtonElement): void {
  ed.classList.add("ro");
  for (const p of parts) p.setAttribute("inert", "");
  ed.querySelectorAll<HTMLElement>("[contenteditable]").forEach((e) => e.setAttribute("contenteditable", "false"));
  publish.disabled = true;
}
