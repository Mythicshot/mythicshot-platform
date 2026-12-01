// The tour editor's words and the parts of the page it makes from the tour's data (the steps
// strip's items, the chapters' names in it, a message line). Every value reaches the page through
// textContent or an attribute set as a value, never as markup; test/node-editor-dom.test.ts holds
// these and the player's drawing to that with hostile text.
import { el } from "../player/draw.ts";
import type { Step } from "./model.ts";
import { TEXT } from "./words.ts";

export { TEXT };

/** A message line: its text, hidden while it has nothing to say. */
export function say(line: HTMLElement, text: string): void {
  line.textContent = text;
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
 * One step in the strip: a button with the step's picture (the app's own checked address, as the
 * draft gave it), its number, a tag for a card and for notes, and " · end" on the tour's last step.
 */
export function thumbItem(step: Step, n: number, total: number, last: boolean, current: boolean): { li: HTMLLIElement; button: HTMLButtonElement } {
  const li = el("li");
  const b = el("button", "th");
  b.type = "button";
  b.setAttribute("aria-label", stepOfText(n, total));
  if (current) b.setAttribute("aria-current", "step");
  b.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight Delete");
  const img = el("img");
  img.alt = "";
  img.decoding = "async";
  img.loading = "lazy";
  img.setAttribute("src", step.image);
  b.append(img, el("span", "n", String(n) + (last ? TEXT.endTag : "")));
  if (step.card !== null) b.append(el("em", "", TEXT.cardTag));
  if (step.notes.length > 0) b.append(el("em", "", TEXT.textTag));
  li.append(b);
  return { li, button: b };
}
