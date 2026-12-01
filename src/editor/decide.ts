// The tour editor page's decisions for card W1c that need no document, so they are tested on their
// own (test/editor-decide.test.ts), as src/editor/rules.ts holds W1's: what an undo or a redo shows
// and says, when the history is cut, the keyboard rule, what each answer to Duplicate leads to,
// Preview's cases, and the Publish dialog's list of changes; and card W5's: the Publish dialog's line
// about the previous version and the way back to it. src/editor/main.ts only carries them out.
import type { Entry, History } from "./history.ts";
import { CHANGES, CONTROLS, DUPLICATE, GO_BACK, PREVIEW, REFUSED, TEXT, UNDO, changesText, listText } from "./words.ts";

type Answer = { status: number; data: unknown };

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---- Undo and Redo ------------------------------------------------------------------------------

/** The names of what one part changed: the mockup's control names, the part of the look or the zoom that differs, on its step. */
function namesOf(p: Entry["parts"][number], stepNo: (id: string) => number): string[] {
  const t = p.target;
  if (t.kind === "steps") return [UNDO.order];
  const out: string[] = [];
  for (const f of Object.keys(p.after)) {
    if (t.kind === "settings") {
      const b = p.before[f];
      const a = p.after[f];
      // The look and the zoom: each part of it that differs, by its own control.
      if ((f === "theme" || f === "zoom") && isObj(a)) {
        const keys = Object.keys(a).filter((k) => !same(isObj(b) ? b[k] : undefined, a[k]));
        const named = keys.map((k) => CONTROLS[`settings.${f}.${k}`]).filter((n): n is string => typeof n === "string");
        out.push(...(named.length > 0 ? named : [CONTROLS[`settings.${f}`]]));
      } else out.push(CONTROLS[`settings.${f}`] ?? CONTROLS["settings.theme"]);
    } else out.push(CONTROLS[f] ?? CONTROLS.card);
  }
  if (t.kind === "step") {
    const n = stepNo(t.stepId);
    if (n > 0 && out.length > 0) out[out.length - 1] += REFUSED.onStep + n;
  }
  return out;
}

/** What the message line says after an undo or a redo: "Undone: Card on step 2.", "Redone: Copy to all steps." */
export function announce(which: "undo" | "redo", e: Pick<Entry, "parts" | "label">, stepNo: (id: string) => number): string {
  const lead = which === "undo" ? UNDO.undone : UNDO.redone;
  if (e.label !== undefined) return lead + e.label + UNDO.end;
  const names = [...new Set(e.parts.flatMap((p) => namesOf(p, stepNo)))];
  return lead + listText(names) + UNDO.end;
}

/**
 * Where an undo or a redo goes first, so nothing changes out of sight: an entry of one step goes to
 * that step on This step; one of the tour's settings alone opens the Tour tab; an entry of several
 * steps (Copy to all steps) or of the order stays where it is.
 */
export function placeOf(e: Pick<Entry, "parts">): { step: string | null; tab: "step" | "tour" | null } {
  const steps = [...new Set(e.parts.flatMap((p) => (p.target.kind === "step" ? [p.target.stepId] : [])))];
  if (e.parts.some((p) => p.target.kind === "steps")) return { step: null, tab: null };
  if (steps.length === 1) return { step: steps[0], tab: "step" };
  if (steps.length === 0 && e.parts.length > 0) return { step: null, tab: "tour" };
  return { step: null, tab: null };
}

/**
 * After the draft was read again, an edit refused, or a copy made: when an entry that could be
 * undone no longer applies to the draft as it is (`values`), the whole history goes, so the next
 * Undo can never jump back to an older edit, and the page says so once (UNDO.cut). What could be
 * redone goes silently when its fields no longer hold its values before, and stays otherwise; an
 * undo of the author's own is never a reason to cut.
 */
export function cutAfter(h: History, values: ReadonlyMap<string, unknown>): string {
  if (h.undoBroken(values)) {
    h.cut();
    return UNDO.cut;
  }
  h.dropStaleRedos(values);
  return "";
}

/** The conflict sentence about a copy stays when a later read again only says the changes were kept. */
export function messageAfterResolve(pinned: string, text: string, droppedSomething: boolean): string {
  return pinned !== "" && !droppedSomething ? pinned : text;
}

// ---- The keyboard -------------------------------------------------------------------------------

export type KeyEvent = { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing?: boolean; repeat?: boolean };

/**
 * Whether a keydown is the page's Undo or Redo: Ctrl or Cmd with Z undoes, with Shift and Z redoes;
 * Ctrl (not Cmd) with Y redoes. A key whose letter is not Latin is read by its place (KeyZ, KeyY).
 * In a field that types text, the page's undo runs until the field has been typed in since it got
 * the focus; from then on the browser's own undo of the typing goes first. Never with Alt, while
 * composing text, or when the key is held down.
 */
export function keyDecision(ev: KeyEvent, focus: { typesText: boolean; typedSinceFocus: boolean }): "undo" | "redo" | null {
  if ((focus.typesText && focus.typedSinceFocus) || ev.altKey || ev.isComposing === true || ev.repeat === true || !(ev.ctrlKey || ev.metaKey)) return null;
  const k = ev.key.toLowerCase();
  const letter = /^[a-z]$/.test(k) ? k : ev.code === "KeyZ" ? "z" : ev.code === "KeyY" ? "y" : "";
  if (letter === "z") return ev.shiftKey ? "redo" : "undo";
  if (letter === "y" && ev.ctrlKey && !ev.metaKey && !ev.shiftKey) return "redo";
  return null;
}

// ---- Duplicate ----------------------------------------------------------------------------------

export type DuplicateOutcome = "made" | "reread" | "conflict" | "gone" | "plan" | "ended" | "signed_out" | "terms" | "too_many" | "storage_full" | "failed";

const errorOf = (a: Answer) => (isObj(a.data) && typeof a.data.error === "string" ? a.data.error : "");

/**
 * What an answer to Duplicate leads to. No answer: the draft is read again to see whether the copy
 * was made (as for a 201 the page cannot use, which main.ts sends to the same path). Only the API's
 * "no such tour" means the tour is gone; any other 404 is a failure.
 */
export function duplicateOutcome(a: Answer): DuplicateOutcome {
  if (a.status === 201) return "made";
  if (a.status === 0) return "reread";
  if (a.status === 409) return "conflict";
  if (a.status === 404) return isObj(a.data) && a.data.detail === "no such tour" ? "gone" : "failed";
  if (a.status === 402) return errorOf(a) === "editor_not_in_plan" ? "plan" : "ended";
  if (a.status === 401) return "signed_out";
  if (a.status === 403 && errorOf(a) === "terms_required") return "terms";
  if (a.status === 400 && errorOf(a) === "too_many_steps") return "too_many";
  if (a.status === 413 && errorOf(a) === "storage_full") return "storage_full";
  return "failed";
}

/** After a lost answer and the draft read again: plainly whether the copy is there. */
export function rereadText(stepNo: number, present: boolean): string {
  return DUPLICATE.before + stepNo + (present ? DUPLICATE.made : DUPLICATE.notMade);
}

/** The most steps a tour can publish (MAX_PUBLISH_STEPS, src/publish.ts; test/editor-decide.test.ts holds the two equal). */
export const MOST_STEPS = 400;

/** The page's own sentence for an answer that has one (storage full, too many steps); null for the generic failure line. */
export function duplicateMessage(o: DuplicateOutcome): string | null {
  if (o === "storage_full") return DUPLICATE.noRoom;
  if (o === "too_many") return TEXT.tooManySteps;
  return null;
}

type StepLike = { id: string; width: number; height: number; card: unknown };

/**
 * After a lost answer and the draft read again: the copy is there only when the step right after the
 * source in the chapter as read is new to the page and has the source's picture size and card.
 */
export function copyThere(fresh: readonly StepLike[], source: StepLike, known: ReadonlySet<string>): { there: boolean; id: string | null } {
  const at = fresh.findIndex((s) => s.id === source.id);
  const next = at >= 0 ? fresh[at + 1] : undefined;
  if (next === undefined || known.has(next.id) || next.width !== source.width || next.height !== source.height || !same(next.card, source.card)) return { there: false, id: null };
  return { there: true, id: next.id };
}

/** Duplicate is on only while the draft has fewer steps than a tour can publish. */
export function canDuplicate(totalSteps: number): boolean {
  return totalSteps < MOST_STEPS;
}

// ---- Preview ------------------------------------------------------------------------------------

/**
 * Preview's next step. `click`: the tab was just asked for; `saved`: every edit is saved; `held`:
 * the saves cannot go on. A blocked tab says so at once; a gone tour has nothing to show; in
 * read-only (the plan refused a change) nothing waits, so what was saved opens at once; a tab the
 * person closed meanwhile is left alone.
 */
export function previewDecision(s: { stage: "click" | "saved" | "held"; closed: "" | "plan" | "gone"; win: { closed: boolean } | null }): { action: "say" | "close" | "wait" | "open" | "none"; text: string } {
  if (s.win === null) return { action: "say", text: PREVIEW.blocked };
  if (s.closed === "gone") return { action: "close", text: "" };
  if (s.win.closed) return { action: "none", text: "" };
  if (s.stage === "held") return { action: "close", text: TEXT.notSaved + " " + PREVIEW.notOpened };
  if (s.stage === "saved" || s.closed === "plan") return { action: "open", text: "" };
  return { action: "wait", text: "" };
}

// ---- The list of changes ------------------------------------------------------------------------

export type ChangesView = { kind: "list"; lines: string[]; canPublish: true } | { kind: "line"; text: string; canPublish: true } | { kind: "none"; canPublish: true };

/**
 * What the Publish dialog shows from GET .../changes (null: no answer): the list; one line for a
 * tour never published (the Tours page's words) or for one with nothing changed; nothing at all
 * when the read failed. Publish is never stopped by it.
 */
export function changesView(a: Answer | null): ChangesView {
  if (a === null || a.status !== 200) return { kind: "none", canPublish: true };
  const lines = changesText(a.data);
  if (lines === null) return { kind: "none", canPublish: true };
  if (isObj(a.data) && a.data.published === false) return { kind: "line", text: CHANGES.notPublished, canPublish: true };
  // Publishing an unchanged draft is harmless, and the comparison can be stale: Publish stays on.
  if (lines.length === 0) return { kind: "line", text: CHANGES.nothing, canPublish: true };
  return { kind: "list", lines, canPublish: true };
}

// ---- Going back to the previous version (card W5) -------------------------------------------------

/** The mockup's line, and the way back when the server keeps a previous version (src/kept.ts). */
export type PreviousView = { hint: boolean; back: { version: string; until: number } | null };

const VERSION = /^pub_[0-9a-f]{24}$/;

/**
 * What the Publish dialog shows of the previous version, from GET .../changes (null: no answer): the
 * mockup's line ("The version live now is kept for 30 days, …") only when the server says this publish
 * keeps the version live now (`keeps`); and "Go back to the previous version" only while one is kept.
 * A failed read, or an older server, which says neither, shows neither.
 */
export function previousView(a: Answer | null): PreviousView {
  if (a === null || a.status !== 200 || !isObj(a.data) || a.data.published !== true) return { hint: false, back: null };
  const p = a.data.previous;
  const back = isObj(p) && typeof p.version === "string" && VERSION.test(p.version) && typeof p.until === "number" && Number.isSafeInteger(p.until) && p.until > 0 ? { version: p.version, until: p.until } : null;
  return { hint: a.data.keeps === true, back };
}

export type GoBackOutcome = "done" | "checking" | "gone" | "incomplete" | "busy" | "plan" | "ended" | "signed_out" | "terms" | "gone_tour" | "failed";

/** What an answer to Go back leads to. 202: the server is still checking the pictures, send it again. Only the API's "no such tour" means the tour is gone. */
export function goBackOutcome(a: Answer): GoBackOutcome {
  const e = errorOf(a);
  if (a.status === 200) return "done";
  if (a.status === 202) return "checking";
  if (a.status === 409) return e === "no_previous_version" ? "gone" : e === "previous_incomplete" ? "incomplete" : e === "publish_busy" || e === "access_switching" ? "busy" : "failed";
  if (a.status === 402) return e === "editor_not_in_plan" ? "plan" : "ended";
  if (a.status === 401) return "signed_out";
  if (a.status === 403 && e === "terms_required") return "terms";
  if (a.status === 404) return isObj(a.data) && a.data.detail === "no such tour" ? "gone_tour" : "failed";
  return "failed";
}

/** The page's own sentence for an outcome; null for the generic failure line. "plan" and "terms" have the page's own handling. */
export function goBackMessage(o: GoBackOutcome): string | null {
  if (o === "done") return GO_BACK.done;
  if (o === "gone") return GO_BACK.gone;
  if (o === "incomplete") return GO_BACK.incomplete;
  if (o === "busy") return GO_BACK.busy;
  if (o === "ended") return TEXT.ended;
  if (o === "signed_out") return TEXT.signedOut;
  if (o === "gone_tour") return TEXT.gone;
  return null;
}

/** The confirmation's text: what going back does, and until when the previous version is kept (`until`, a date as the page writes it). */
export function goBackText(until: string): string {
  return GO_BACK.text + " " + GO_BACK.untilBefore + until + GO_BACK.untilAfter;
}

export type RemoveOutcome = "done" | "more" | "signed_out" | "terms" | "gone_tour" | "failed";

/**
 * How long the page waits before it sends a request again while the answer is 202 (`round` from 0):
 * 300 ms, growing by half each time, to at most 2 seconds.
 */
export function pollDelay(round: number): number {
  return Math.min(POLL_MAX_MS, Math.round(POLL_FIRST_MS * 1.5 ** Math.max(0, round)));
}
export const POLL_FIRST_MS = 300;
export const POLL_MAX_MS = 2000;
/** How many times the page sends Go back or Remove again while the answer is 202, before it says it is still working. */
export const POLL_ROUNDS = 40;

/**
 * Sends a request again while it answers 202, waiting pollDelay between tries (`wait` does the
 * waiting), at most `rounds` requests in all: the last answer, or null when every one answered 202
 * (the page then says it is still working and the button tries again).
 */
export function pollUntilDone<A extends { status: number }>(send: () => Promise<A>, wait: (ms: number) => Promise<void>, rounds = POLL_ROUNDS): Promise<A | null> {
  let round = 0;
  const next = (): Promise<A | null> =>
    send().then((res) => {
      if (res.status !== 202) return res;
      if (++round >= rounds) return null;
      return wait(pollDelay(round - 1)).then(next);
    });
  return next();
}

/** What an answer to "Remove the previous version now" leads to: 202 has files still to delete, sent again by the page; 500 cleanup_pending counts as removed. */
export function removeOutcome(a: Answer): RemoveOutcome {
  // 500 cleanup_pending: the version is removed, only some of its pictures are left to delete (later, by themselves).
  if (a.status === 204 || (a.status === 500 && errorOf(a) === "cleanup_pending")) return "done";
  if (a.status === 202) return "more";
  if (a.status === 401) return "signed_out";
  if (a.status === 403 && errorOf(a) === "terms_required") return "terms";
  if (a.status === 404) return isObj(a.data) && a.data.detail === "no such tour" ? "gone_tour" : "failed";
  return "failed";
}
