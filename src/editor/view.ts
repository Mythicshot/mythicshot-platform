// The tour editor's parts of the page made from the tour's data (the steps strip's items, the
// chapters' names in it, a message line) and the text it is typed into (the card's words and the
// notes, typed on in place; the panel's text fields). Every value reaches the page through
// textContent or an attribute set as a value, never as markup; what is typed or pasted is read
// back as text and pasted or dropped as plain text only. test/node-editor-dom.test.ts holds these
// and the player's drawing to that with hostile text.
import { el } from "../player/draw.ts";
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
