// The tour editor's script (Plan 18, W1), served as /dash/editor.js after the dashboard's shared
// script, on the page src/dash/editor.ts serves. It reads the tour's id from the address, the
// draft from GET /api/v1/tours/{id}/draft, and draws the current step with the player's own
// drawing (src/player/draw.ts, src/player/layout.ts) and stage rules: the backdrop, the step's
// zoom, the spotlight, the notes, the hotspot, the card and the always-on button, with handles to
// move the pulse, the spotlight, the card's spot and the notes by pointer or keyboard, and the
// card's words typed on the card itself.
//
// Every change goes to the draft through one queue (src/editor/queue.ts): one write at a time,
// edits merged, the revision chained, conflicts resolved field by field, failures retried. The
// rule: an author never loses what they typed without being told exactly what, and is never stuck.
// Typing is saved once it pauses, and at once when the tab is hidden or left.
//
// Drawing: each step's picture is one <img>, made once and reused (the picture route answers
// no-store, so a new element would download it again); a slider tick, typing, a change of the
// look or a resize redraws only what lies over the picture, and the strip reuses its pictures.
//
// Every request goes through Dash.api (the session, and the anti-forgery header on a change), to
// this tour's own paths only, with a timeout. Every value from the draft reaches the page through
// textContent or an attribute set as a value; nothing is parsed as markup.
import { TourCore, boxOf, cardClassName, cardInfoOf, clickOf, el, holeLook, mix, noteElements, onAccent, placeNotch, rgb, stepCardKids, type Avoid, type CardInfo } from "../player/draw.ts";
import { ctaCorner, hotspotBox, type Rect } from "../player/layout.ts";
import { copyOf, createSaver, keyOf, type Answer, type Dropped, type Hold, type ReadResult, type ResolveWhy, type Saver, type Target, type Write } from "./queue.ts";
import * as M from "./model.ts";
import { KEEPALIVE_BUDGET, cardLeft as cardLeftRule, cardTyped, emptyNotes, keepaliveFor, noteSlots, onStale, pictureStore, publisher, rebuildAfterResolve, releaseFocus, removeQuestionStands, resumeDecision, typedWaits, withTimeout, withoutField, withoutIndexes, type Focused } from "./rules.ts";
import { TEXT, chapterItem, editable, limitInput, makeReadOnly, pictureOf, say, stepOfText, thumbItem } from "./view.ts";
import { CONFLICT, GO_BACK, REFUSED, changesText, conflictText, controlOf, refusedText } from "./words.ts";
import { createHistory, fieldKey, typesText } from "./history.ts";
import { announce, canDuplicate, changesView, copyThere, cutAfter, duplicateMessage, duplicateOutcome, goBackMessage, goBackOutcome, goBackText, pollUntilDone, keyDecision, messageAfterResolve, placeOf, previewDecision, previousView, removeOutcome, rereadText, type PreviousView } from "./decide.ts";
import { MAX_BYTES, MAX_SIDE, addQuery, applyPlan, arrowHead, blockSize, blur, changedPictures, cropFrom, cropLoss, encodings, fileCheck, firstFitting, hintOf, lineWidth, lossText, moveBox, moveShape, newCrop, newShape, pictureMessage, pictureOutcome, pixelBox, pixelate, replaceQuery, resizeBox, resizeShape, runPictureFlow, shapeFrom, sharedText, staleDrawing, type Box as PBox, type Encoding, type HideAs, type PictureAsk, type Shape, type Tool } from "./picture.ts";
import { DRAW_HIGHLIGHT, DRAW_RED, cropHandle, drawnLines, shapeHandle } from "./view.ts";
import { PICTURE } from "./words.ts";
import { sniffImage } from "../sniff.ts";

type DashAnswer = { status: number; data: unknown; retryAfter: string | null };
type Question = { open(o: Record<string, unknown>): boolean; close(refocus: boolean): void; dismiss(): void; say(text: string): void; isOpen(): boolean };
declare const Dash: {
  api(method: string, path: string, body?: unknown, opts?: { timeout?: number; keepalive?: boolean; terms?: "hold" }): Promise<DashAnswer>;
  start(page: (who: { accountId: string; workspaceId: string }) => unknown): void;
  refresh(expected?: { accountId: string; workspaceId: string }): Promise<{ status: number; error: string; accountId: string; workspaceId: string; kept: boolean }>;
  failure(res: unknown): string;
  errorOf(res: unknown): string;
  signedOut(): void;
  reload(): void;
  question(o: Record<string, unknown>): Question;
};

const TOUR_PATH = /^\/tours\/(tour_[0-9a-f]{24})\/edit$/;
/** How long a request may take before it counts as no answer, in milliseconds. */
const TIMEOUT_MS = 20_000;
/** How long typing waits before it is saved, in milliseconds. */
const TYPE_MS = 600;
/** How far an arrow key moves a mark, in percent of the picture; with Shift, BIG. */
const NUDGE = 0.5;
const BIG = 5;
/** How far a pointer moves before a press becomes a drag, in pixels. */
const DRAG_PX = 4;
/** How long a finger rests on a step in the strip before it is picked up to move, in milliseconds. */
const LONG_PRESS_MS = 450;
/** The darkening a spotlight gets when the tour had none, as the player's own default. */
const DEFAULT_DIM = 60;
const MAX_NOTES = 20;
/** A publish is driven by at most this many requests, as on the Tours page. */
const MAX_ROUNDS = 1000;
const L = M.LIMITS;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const select = (id: string) => $<HTMLSelectElement>(id);

const match = TOUR_PATH.exec(location.pathname);
const tourId = match ? match[1] : "";
const tourPath = `/api/v1/tours/${tourId}`;

let draft: M.Draft | null = null;
/** Who the page was opened for: saving resumes after a new sign-in only for the same account and workspace. */
let who = { accountId: "", workspaceId: "" };
/** Whether a stale session was already refreshed once for the writes held now. */
let staleTried = false;
/** What may still be kept alive as the page is left, in bytes. */
let keepBudget = KEEPALIVE_BUDGET;
/** The draft as last read, for the queue's resolve to start from. */
let lastRead: M.Draft | null = null;
let currentId = "";
let saver: Saver | null = null;
let closed: "" | "plan" | "gone" = "";
let everSaved = false;
let published = false;
let tab: "step" | "tour" = "step";
let leaving = false;
let dragging = false;
/** Raised by every rebuild: a drag that began before it ends without a write. */
let dragGen = 0;
/** The step "Remove this step?" was asked about. */
let removeAsked = "";
/** Edits being typed, by the key of what they change: saved once typing pauses. */
const typing = new Map<string, { target: Target; body: Record<string, unknown>; timer: number }>();
/** Resolved when the queue is next idle, or holds. */
let idleWaiters: (() => void)[] = [];
/** Each step's picture, made once and fetched once it is to be seen (src/editor/rules.ts), and its small drawing in the strip. */
const pictures = pictureStore((id) => {
  const img = pictureOf("", "dp-shot", () => {
    pictures.fail(id);
    thumbs.get(id)?.classList.add("gone");
    if (currentId === id) renderStage(true);
  });
  img.addEventListener("load", () => paintThumb(id));
  return img;
});
const thumbs = new Map<string, HTMLCanvasElement>();
/** Shows a strip picture's step once its drawing comes into view (all at once where the browser cannot tell). */
const seen = typeof IntersectionObserver === "function"
  ? new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const id = (e.target as HTMLElement).dataset.step ?? "";
        const st = stepById(id);
        if (st !== null) pictures.show(id, srcOf(st));
        seen?.unobserve(e.target);
      }
    }, { rootMargin: "200px" })
  : null;
/** Undo and Redo (src/editor/history.ts): the author's own edits in this page session, in memory only. */
const history = createHistory();
/** Every field's value as the history last saw it, by key: what an edit changed it from. */
let shadow = new Map<string, unknown>();
/** An undo or a redo being applied: its edits go to the queue as any edit, but are not recorded again. */
let replaying = false;
/** A duplicate on its way: the strip's changes wait for it. */
let duplicating = false;
/** Raised by every opening of the Publish dialog, so a late list of changes is not shown in another. */
let changesRun = 0;
/** A conflict sentence about a copy, kept when the next read again only says the changes were kept. */
let pinned = "";
/** Whether the field with the focus has been typed in since it got it (the browser's own undo goes first then). */
let typedSinceFocus = false;
/** The hint over the picture: one element of the page, moved into each step's frame. */
let hintEl: HTMLElement | null = null;
const hint = () => (hintEl ??= $("ed-hint"));

// ---- Requests --------------------------------------------------------------------------------

function api(method: string, path: string, body?: unknown): Promise<Answer> {
  const k = keepaliveFor(leaving, keepBudget, body);
  const keep = k.keep;
  keepBudget = k.left;
  const asked = Dash.api(method, path, body, { timeout: TIMEOUT_MS, terms: "hold", ...(keep ? { keepalive: true } : {}) }).then(
    (res): Answer => ({ status: res.status, data: res.data, retryAfter: res.retryAfter }),
    (): Answer => ({ status: 0, data: null }),
  );
  // Where fetch cannot be given a timeout, the answer is not waited for longer either.
  return withTimeout(asked, TIMEOUT_MS + 1000, { status: 0, data: null }, (ms, then) => void window.setTimeout(then, ms));
}

// ---- Reading the draft -----------------------------------------------------------------------

/** The draft read again for the queue: its snapshot, a hold its refusal means, or null (no answer). */
function readForQueue(): Promise<ReadResult> {
  // What is being typed joins the queue first, so it is checked against the draft with the rest; so
  // does the removal of an emptied card or note that has the focus (the rebuild that may follow lets
  // go of the focus without the leave handlers). The removal is put on the page's own draft too, so
  // page and queue agree when no rebuild follows (or the read gets no answer), and leaving the card
  // later sends nothing more; an emptied note's element goes with it.
  flushAll();
  const focus = focusedPart();
  if (draft !== null && releaseFocus(draft, draft, focus, (w) => {
    if (w.body.card === null) dropTypingField(w.target.stepId, "card");
    flush(keyOf(w.target));
    saver?.add(w);
  }, () => {}).length > 0) {
    if (focus?.kind === "card") emptied.delete(focus.stepId);
    if (focus?.kind === "note" && noteAt.stepId === focus.stepId) {
      noteAt.els[focus.index]?.remove();
      noteAt = { stepId: focus.stepId, els: withoutIndexes(noteAt.els, [focus.index]) };
    }
    renderStrip();
    renderStepPanel();
  }
  return api("GET", `${tourPath}/draft`).then((res): ReadResult => {
    // Only the API's own "no such tour" means gone; any other 404 holds.
    if (res.status === 404) return { hold: (res.data as { detail?: unknown } | null)?.detail === "no such tour" ? "gone" : "failures", answer: res };
    if (res.status === 401) return { hold: "signed_out", answer: res };
    if (res.status === 403 && Dash.errorOf(res) === "terms_required") return { hold: "terms", answer: res };
    if (res.status === 402) return { hold: "plan", answer: res };
    const d = res.status === 200 ? M.draftOf(tourId, res.data) : null;
    if (d === null) return null;
    lastRead = d;
    retryPictures();
    return M.snapshotOf(d);
  });
}

function open(): Promise<void> {
  return Promise.all([api("GET", `${tourPath}/draft`), api("GET", "/api/v1/tours")]).then(([res, list]) => {
    if (res.status === 401) return Dash.signedOut();
    if (res.status === 402 && Dash.errorOf(res) === "editor_not_in_plan") return locked();
    if (res.status === 404) return say($("ed-message"), TEXT.gone);
    const d = res.status === 200 ? M.draftOf(tourId, res.data) : null;
    if (d === null) return say($("ed-message"), Dash.failure(res));
    const all = M.allSteps(d);
    if (all.length === 0) return say($("ed-message"), TEXT.emptyTour);
    draft = d;
    lastRead = d;
    published = isPublished(list);
    currentId = all[0].step.id;
    saver = createSaver(tourId, M.snapshotOf(d), hooks);
    shadowFrom(d);
    $("ed").hidden = false;
    fitTop();
    renderAll();
    showState();
  });
}

/** Whether the tours list says this tour is published with nothing waiting. */
function isPublished(list: Answer): boolean {
  const d = list.data as { tours?: unknown } | null;
  if (list.status !== 200 || d === null || typeof d !== "object" || !Array.isArray(d.tours)) return false;
  const t = (d.tours as Record<string, unknown>[]).find((x) => x !== null && typeof x === "object" && x.id === tourId);
  return !!t && t.status === "published" && t.unpublished_changes !== true;
}

/** A workspace without a paid plan: the lock line with the way to the plans, and no editor. */
function locked(): void {
  $("ed").hidden = true;
  $("ed-locked").hidden = false;
}

/** After the plan refused a change or the tour is gone: everything visibly read-only, nothing quietly ignored. */
function readOnly(why: "plan" | "gone"): void {
  closed = why;
  dropTyping();
  publish.cancel();
  makeReadOnly($("ed"), ["ed-rail", "ed-props", "ed-strip", "ed-stage-wrap"].map((id) => $(id)), $<HTMLButtonElement>("ed-publish"));
  // Nothing more can be saved, so nothing can be undone either; the preview of what was saved stays
  // (it opens at once, nothing waiting), but a tour that is gone has nothing to show.
  $<HTMLButtonElement>("ed-preview").disabled = why === "gone";
  history.cut();
  syncUndo();
  showState();
}

// ---- Saving ------------------------------------------------------------------------------------

/** The parts of the tour a dropped change is named by: the control and its step where it can ("Card on step 3"), else the step, the Tour tab or the order. */
function partsOf(d: M.Draft, x: Dropped): string[] {
  const t = x.target;
  if (t.kind === "steps") {
    // A removal is named by the step it removed, numbered as the draft read again has it.
    const nums = x.fields.map((id) => (lastRead !== null ? M.stepNumber(lastRead, id) : 0)).filter((n) => n > 0);
    return nums.length > 0 ? nums.map((n) => CONFLICT.removal + n) : [CONFLICT.order];
  }
  if (t.kind === "settings") return x.fields.length > 0 ? x.fields.map((f) => controlOf("settings", undefined, [f])) : [CONFLICT.tour];
  const n = M.stepNumber(d, t.stepId);
  if (n === 0) return [CONFLICT.step.trim()];
  return x.fields.length > 0 ? x.fields.map((f) => controlOf("step", undefined, [f]) + REFUSED.onStep + n) : [CONFLICT.step + n];
}

/** The page is being rebuilt after a resolve: a part's leaving sends nothing. */
let refilling = false;

const hooks = {
  send: (r: { method: string; path: string; body: Record<string, unknown> }) => api(r.method, r.path, r.body),
  wait: (ms: number, then: () => void) => void window.setTimeout(then, ms),
  read: readForQueue,
  saved: () => {
    everSaved = true;
    published = false;
    staleTried = false;
    waitUntil = 0;
    retryPictures();
  },
  resolved: (kept: readonly Write[], dropped: readonly Dropped[], _snap: unknown, _why: ResolveWhy, rebuild: boolean) => {
    const before = draft;
    const fresh = lastRead;
    if (fresh === null) return;
    // The queue says whether the page is rebuilt: not only for a write found landed exactly at its
    // revision + 1, nothing of it kept or dropped (the page already shows that draft).
    if (!rebuild) return;
    // Everything is rebuilt from the draft read again plus what is still on its way (src/editor/rules.ts):
    // whatever has the focus is let go (its typing joined the queue before the read), an emptied card
    // or note being queued for removal first, and no handler keeps a step, an index or an element
    // across this (a drag under way ends).
    refilling = true;
    dragGen++;
    dragging = false;
    const parts = before === null ? [] : dropped.filter((x) => x.why !== "replaced").flatMap((x) => partsOf(before, x));
    const replaced = before === null ? [] : dropped.filter((x) => x.why === "replaced").flatMap((x) => partsOf(before, x));
    const r = rebuildAfterResolve(before, fresh, kept, [...typing.values()], currentId);
    if (before !== null) {
      releaseFocus(before, r.draft, focusedPart(), (w) => {
        if (w.body.card === null) dropTypingField(w.target.stepId, "card");
        // Taken out of the typing that waits for the same step first, then queued as a normal write.
        flush(keyOf(w.target));
        saver?.add(w);
      }, () => (document.activeElement as HTMLElement | null)?.blur?.());
    } else (document.activeElement as HTMLElement | null)?.blur?.();
    window.setTimeout(() => (refilling = false), 0);
    freshChangedPictures(before, r.draft);
    draft = r.draft;
    currentId = r.currentId;
    emptied.clear();
    // The history goes once anything of it no longer applies to the draft as read again: no undo puts an old value over another editor's change.
    const cut = historyFrom(r.draft);
    // The page is rebuilt from the draft read again: nothing it shows has been typed in since.
    typedSinceFocus = false;
    // "Remove this step?" goes when the step it asked about is gone or no longer the one shown.
    if (removeQ.isOpen() && !removeQuestionStands(removeAsked, currentId, stepById(removeAsked) !== null)) removeQ.dismiss();
    // What was drawn goes with its step, or when another step is shown now.
    if (tool !== null && (drawStep !== currentId || stepById(drawStep) === null)) endDraw(false);
    // Pictures of steps no longer in the draft are let go.
    for (const id of [...thumbs.keys()]) {
      if (stepById(id) !== null) continue;
      pictures.release(id);
      const t = thumbs.get(id);
      if (t) seen?.unobserve(t);
      thumbs.delete(id);
    }
    // A conflict about a copy keeps its own sentence when this read only says the changes were kept.
    const said = conflictText(parts, replaced, kept.length > 0) + (r.removedStep > 0 ? TEXT.removedBefore + r.removedStep + TEXT.removedAfter : "");
    const text = andThen(messageAfterResolve(pinned, said, parts.length + replaced.length + r.removedStep > 0), cut);
    pinned = "";
    say($("ed-message"), text);
    publish.conflict(text);
    renderAll();
    renderStage(true);
  },
  refused: (x: Dropped) => {
    if (draft === null) return;
    // What the site refused goes back to what it has, field by field (a merged object's part on its own); a refused order to the order it has.
    const k = keyOf(x.target);
    if (x.target.kind === "steps") {
      const ids = saver?.base(k);
      if (Array.isArray(ids)) M.applyWrite(draft, { target: x.target, body: { steps: [...ids] } });
    } else {
      const back: Record<string, unknown> = {};
      // A copy: the page changes its draft in place, the queue's record must not change with it.
      for (const f of x.fields) {
        const top = f.split(".")[0];
        const v = saver?.base(`${k}.${top}`);
        back[top] = v === undefined ? null : JSON.parse(JSON.stringify(v));
      }
      if (x.fields.length > 0) M.applyWrite(draft, { target: x.target, body: back });
    }
    // An edit the site refused, and what was built on it, can no longer be undone.
    const cut = historyFrom(draft);
    const n = x.target.kind === "step" ? M.stepNumber(draft, x.target.stepId) : 0;
    say($("ed-message"), andThen(x.target.kind === "steps" || x.error === undefined || x.error === "" ? Dash.failure(null) : refusedText(controlOf(x.target.kind, x.error, x.fields), n), cut));
    renderAll();
  },
  held: (why: Hold, a: Answer | null, waiting: number) => {
    const lost = waiting > 0 ? TEXT.lastLost : "";
    if (why === "plan") {
      if (a !== null && Dash.errorOf(a) === "editor_not_in_plan") locked();
      else say($("ed-message"), TEXT.ended + lost);
      readOnly("plan");
    } else if (why === "gone") {
      say($("ed-message"), TEXT.gone + lost);
      readOnly("gone");
    } else if (why === "stale_session") {
      // The anti-forgery value belongs to a session that is no longer this browser's: take the
      // current one once and go on; never reload with changes waiting.
      const once = onStale(staleTried);
      staleTried = once.tried;
      if (once.refresh) void resume(true);
    } else if (why === "signed_out") heldLine(TEXT.signedOut, TEXT.signIn, "/signin");
    else if (why === "terms") heldLine(TEXT.terms, TEXT.readThem, "/terms?next=%2Ftours");
    wakeWaiters();
    showState();
  },
  waiting: (ms: number) => {
    waitUntil = ms >= LONG_WAIT_MS ? Date.now() + ms : 0;
    showState();
  },
  state: () => {
    void Promise.resolve().then(showState);
    if (saver !== null && (!saver.busy() || saver.state() === "held" || saver.state() === "stopped" || saver.state() === "closed")) wakeWaiters();
  },
};

function wakeWaiters(): void {
  const w = idleWaiters;
  idleWaiters = [];
  w.forEach((f) => f());
}

/** The line for a held queue, with its link in a new tab; saving goes on when the person is back. */
function heldLine(text: string, link: string, href: string): void {
  $("ed-held-text").textContent = text;
  const a = $<HTMLAnchorElement>("ed-held-link");
  a.textContent = link;
  a.setAttribute("href", href);
  $("ed-held").hidden = false;
}

/**
 * Back on the page (its tab shown again, or focused), or Try again: the session is read again
 * first, since its anti-forgery value changes with a new sign-in. The same account and workspace
 * go on saving (and pictures that failed are fetched again); another account does not, and the page
 * says so, keeping everything on screen.
 */
function resume(force = false): Promise<void> {
  if (saver === null) return Promise.resolve();
  const why = saver.why();
  if (!force && !heldAside && why !== "signed_out" && why !== "terms" && why !== "failures" && why !== "stale_session") return Promise.resolve();
  // The account and workspace are compared before anything is sent again (src/editor/rules.ts, resumeDecision).
  return Dash.refresh(who).then((r) => {
    if (saver === null) return;
    const next = resumeDecision(r, who);
    if (next === "signed_out") heldLine(TEXT.signedOut, TEXT.signIn, "/signin");
    else if (next === "terms") heldLine(TEXT.terms, TEXT.readThem, "/terms?next=%2Ftours");
    else if (next === "other_account") {
      $("ed-held").hidden = true;
      say($("ed-message"), TEXT.otherAccount);
    } else if (next === "resume") {
      heldAside = false;
      $("ed-held").hidden = true;
      retryPictures();
      saver.retry();
    }
    showState();
  });
}

/** Pictures that failed, fetched again (after a save or a draft read went through, or on return). */
function retryPictures(): void {
  for (const id of pictures.retry()) {
    thumbs.get(id)?.classList.remove("gone");
    const st = stepById(id);
    if (st !== null) {
      pictures.show(id, srcOf(st));
      if (currentId === id) renderStage(true);
    }
  }
}

/** A 429 asked to wait at least this long, in milliseconds, before the line says when saving goes on. */
const LONG_WAIT_MS = 10_000;
/** When saving goes on after a long wait (0: none). */
let waitUntil = 0;

/** "14:05", the time a long wait ends, as the clock on this computer shows it. */
function clockOf(ms: number): string {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

let shownState = "";
/** The saved/saving line under the tour's name, changed only when its words change; Try again while the saves hold. */
function showState(): void {
  const st = saver?.state() ?? "idle";
  const why = saver?.why() ?? "";
  let text = "";
  let bad = false;
  if (closed !== "") text = "";
  else if (st === "stopped") {
    text = TEXT.notSaved;
    bad = true;
  } else if (st === "held") {
    text = TEXT.notSaved;
    bad = true;
  } else if (typing.size > 0 || st === "saving") text = TEXT.saving;
  else if (st === "retrying") text = waitUntil > Date.now() ? TEXT.waitBefore + clockOf(waitUntil) + TEXT.waitAfter : TEXT.retrying;
  else if (published) text = TEXT.published;
  else if (everSaved) text = TEXT.saved;
  const key = text + "|" + bad + "|" + why;
  if (key === shownState) return;
  shownState = key;
  const line = $("ed-state");
  line.textContent = text;
  line.classList.toggle("bad", bad);
  const retry = $("ed-retry");
  retry.textContent = TEXT.tryAgain;
  retry.hidden = !(st === "stopped" || (st === "held" && (why !== "stale_session" || staleTried)));
}

/** Sends a change now (merged into what waits), or once typing pauses. */
function change(target: Target, body: Record<string, unknown>, opts: { typed?: boolean; after?: string[]; paced?: boolean } = {}): void {
  if (saver === null || closed !== "") return;
  published = false;
  // A message about an earlier change goes with the next one.
  say($("ed-message"), "");
  pinned = "";
  recordEdit(target, body);
  const key = keyOf(target);
  const held = typing.get(key);
  // While the draft is read again, what is typed joins the queue at once, so it is checked against that draft with the rest.
  if (opts.typed && !typedWaits(true, saver.reading())) opts = { ...opts, typed: false };
  if (opts.typed) {
    if (held) window.clearTimeout(held.timer);
    // A copy: the typing waiting never shares an object with the page's draft.
    const merged = copyOf(held ? mergeTyped(target, held.body, body) : body);
    typing.set(key, { target, body: merged, timer: window.setTimeout(() => flush(key), TYPE_MS) });
    showState();
    return;
  }
  if (held) {
    window.clearTimeout(held.timer);
    typing.delete(key);
    saver.add({ target, body: held.body });
  }
  saver.add({ target, body, ...(opts.after ? { after: opts.after } : {}), ...(opts.paced ? { paced: true } : {}) });
  showState();
}

// ---- Undo and Redo ------------------------------------------------------------------------------

/** The whole value a field has in the page's draft now (a copy), by its target and name; undefined when the step or chapter is not there. */
function valueNow(t: Target, f: string): unknown {
  if (draft === null) return undefined;
  if (t.kind === "steps") return chapterById(t.chapterId)?.steps.map((s) => s.id);
  if (t.kind === "settings") return copyOf((draft.settings as Record<string, unknown>)[f]);
  const st = stepById(t.stepId);
  return st === null ? undefined : copyOf((st as Record<string, unknown>)[f]);
}

/** The fields an edit changes, by name: a chapter's order is its one field, "steps". */
const fieldsOf = (t: Target, body: Record<string, unknown>) => (t.kind === "steps" ? ["steps"] : Object.keys(body));

/**
 * An edit joins the history (src/editor/history.ts) as the whole value of each field it changed,
 * before (as the history last saw it) and after (as the page's draft has it now: every edit sets
 * the draft before it is sent). An undo or a redo being applied is not recorded again.
 */
function recordEdit(target: Target, body: Record<string, unknown>): void {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const f of fieldsOf(target, body)) {
    const k = fieldKey(target, f);
    const now = valueNow(target, f);
    before[f] = copyOf(shadow.get(k));
    after[f] = now;
    shadow.set(k, copyOf(now));
  }
  if (!replaying) history.record(target, before, after, Date.now());
  syncUndo();
}

/** Every field's value as the page's draft has it, by key, as the history last saw it. */
function shadowFrom(d: M.Draft): void {
  shadow = new Map(M.snapshotOf(d).values);
}

/**
 * After the draft was read again, an edit refused or a copy made: when an entry no longer applies to
 * `d` the whole history goes (src/editor/decide.ts, cutAfter), and the answer is the sentence that
 * says so once ("" when nothing went); the history then starts again from `d`.
 */
function historyFrom(d: M.Draft): string {
  const cut = cutAfter(history, M.snapshotOf(d).values);
  shadowFrom(d);
  syncUndo();
  return cut;
}

/** A sentence, then another after a space ("" adds nothing). */
const andThen = (a: string, b: string) => (b === "" ? a : a === "" ? b : a + " " + b);

/** Undo and Redo are off in read-only, before the editor opens, and while a duplicate is on its way. */
function syncUndo(): void {
  const off = closed !== "" || saver === null || duplicating || picturing;
  $<HTMLButtonElement>("ed-undo").disabled = off || !history.canUndo();
  $<HTMLButtonElement>("ed-redo").disabled = off || !history.canRedo();
}

/**
 * Undo or Redo: a new edit that sets each field the entry changed back to its value before (or
 * again to its value after), through the same queue as any edit, so it is checked against the
 * draft's revision and can itself meet a conflict. A chapter's order is set back only while it
 * holds the same steps: an undo never adds or removes a step.
 */
function undoRedo(which: "undo" | "redo"): void {
  if (saver === null || closed !== "" || draft === null || duplicating || picturing || removeQ.isOpen() || publishQ?.isOpen()) return;
  // What is being typed is an edit of its own, and joins the history and the queue first.
  flushAll();
  const e = which === "undo" ? history.undo() : history.redo();
  if (e === null) return syncUndo();
  // Nothing changes out of sight: an entry of one step goes to that step first, one of the tour's settings opens the Tour tab.
  const place = placeOf(e);
  if (place.step !== null && stepById(place.step) !== null) go(place.step);
  if (place.tab !== null) showTab(place.tab, false);
  replaying = true;
  try {
    for (const p of which === "undo" ? [...e.parts].reverse() : e.parts) setValues(p.target, which === "undo" ? p.before : p.after, e.parts.length > 1);
  } finally {
    replaying = false;
  }
  if (!M.allSteps(draft).some((s) => s.step.id === currentId)) currentId = M.allSteps(draft)[0]?.step.id ?? "";
  renderAll();
  syncUndo();
  // A field it rewrote has not been typed in since: the page's undo goes on working there.
  typedSinceFocus = false;
  // What it did, in the message line, which a screen reader hears too.
  say($("ed-message"), announce(which, e, (id) => (draft === null ? 0 : M.stepNumber(draft, id))), true);
}

/** Shows the This step or the Tour tab (set by wire). */
let showTab: (which: "step" | "tour", focus: boolean) => void = () => undefined;

/** Sets fields to values the history kept, as an edit. */
function setValues(t: Target, values: Record<string, unknown>, paced = false): void {
  if (draft === null) return;
  if (t.kind === "steps") {
    const ch = chapterById(t.chapterId);
    const ids = values.steps;
    const have = ch?.steps.map((s) => s.id) ?? [];
    if (ch === null || !Array.isArray(ids) || ids.length !== have.length || !ids.every((id) => have.includes(id as string))) return;
    const byId = new Map(ch.steps.map((s) => [s.id, s]));
    return setSteps(ch, ids.map((id) => byId.get(id as string) as M.Step));
  }
  const body: Record<string, unknown> = {};
  for (const f of Object.keys(values)) if (values[f] !== undefined) body[f] = copyOf(values[f]);
  if (Object.keys(body).length === 0) return;
  if (t.kind === "settings") return editSettings(body as Partial<M.Settings>);
  const st = stepById(t.stepId);
  if (st === null) return;
  emptied.delete(st.id);
  // A spotlight set again follows the tour's darkening when that is set again too.
  // Many steps set back at once (Copy to all steps) are paced, as they were when made.
  editStep(st, body as StepChange, { ...(body.spotlight !== undefined && body.spotlight !== null ? { after: ["settings"] } : {}), ...(paced ? { paced: true } : {}) });
}

/** Typing merged as the queue merges: the card's parts one level. */
function mergeTyped(t: Target, a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a };
  for (const k of Object.keys(b)) {
    const x = a[k];
    const y = b[k];
    out[k] = t.kind === "step" && k === "card" && x !== null && typeof x === "object" && y !== null && typeof y === "object" ? { ...x, ...y } : y;
  }
  return out;
}

function flush(key: string): void {
  const held = typing.get(key);
  if (!held || saver === null) return;
  window.clearTimeout(held.timer);
  typing.delete(key);
  saver.add({ target: held.target, body: held.body });
  showState();
}

function flushAll(): void {
  [...typing.keys()].forEach(flush);
}

/** Takes one field out of a step's typing (emptying the card drops its card typing, never the rest). */
function dropTypingField(stepId: string, field: string): void {
  const key = `step:${stepId}`;
  const t = typing.get(key);
  if (!t) return;
  const rest = withoutField(t.body, field);
  if (rest === null) dropTyping(key);
  else t.body = rest;
}

function dropTyping(key?: string): void {
  for (const [k, t] of typing) {
    if (key !== undefined && k !== key) continue;
    window.clearTimeout(t.timer);
    typing.delete(k);
  }
}

type StepChange = Partial<Pick<M.Step, "click" | "spotlight" | "notes" | "card" | "advance" | "zoom">>;

function editStep(st: M.Step, c: StepChange, opts: { typed?: boolean; after?: string[]; paced?: boolean } = {}): void {
  Object.assign(st, c);
  change({ kind: "step", stepId: st.id }, { ...c }, opts);
}

/** A part of a step's card (where it points, sits, its label): only that part is sent, the server merging it into the card it has. */
function editCard(st: M.Step, part: Partial<M.Card>, opts: { typed?: boolean; paced?: boolean } = {}): void {
  if (st.card === null) return;
  st.card = { ...st.card, ...part };
  change({ kind: "step", stepId: st.id }, { card: part }, opts);
}

function editSettings(c: Partial<M.Settings>, typed = false): void {
  if (draft === null) return;
  Object.assign(draft.settings, c);
  change({ kind: "settings" }, { ...c }, { typed });
}

/** A step of the draft as it is now, by id: every handler looks it up again, so none writes to a draft a conflict replaced. */
function stepById(id: string): M.Step | null {
  if (draft === null) return null;
  for (const c of draft.chapters) for (const s of c.steps) if (s.id === id) return s;
  return null;
}

function chapterById(id: string): M.Chapter | null {
  return draft?.chapters.find((c) => c.id === id) ?? null;
}

function setSteps(ch: M.Chapter, steps: M.Step[]): void {
  const known = ch.steps.map((s) => s.id);
  ch.steps = steps;
  change({ kind: "steps", chapterId: ch.id }, { steps: steps.map((s) => s.id), known });
}

/** Resolves once nothing is waiting or in flight, or the queue holds. */
function whenIdle(): Promise<"idle" | "held"> {
  flushAll();
  const held = () => (saver === null || saver.state() === "held" || saver.state() === "stopped" || saver.state() === "closed" ? "held" : "idle");
  if (saver === null || !saver.busy() || held() === "held") return Promise.resolve(held());
  return new Promise((resolve) => idleWaiters.push(() => resolve(held())));
}

// ---- The current step ---------------------------------------------------------------------------

function located(): { chapter: M.Chapter; step: M.Step; at: number; index: number; total: number } | null {
  if (draft === null) return null;
  const all = M.allSteps(draft);
  const index = all.findIndex((s) => s.step.id === currentId);
  if (index < 0) return null;
  return { ...all[index], index, total: all.length };
}

function scheme(style: M.Theme["card_style"]): "dark" | "light" {
  if (style === "auto") return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  return style === "dark" ? "dark" : "light";
}

// ---- Drawing ---------------------------------------------------------------------------------------

function renderAll(): void {
  if (draft === null) return;
  $("ed-name").textContent = draft.title;
  renderStrip();
  renderStepPanel();
  renderTourPanel();
  renderStage();
}

/** The stage of the current step, kept to redraw what lies over the picture without making it again. */
let parts: {
  stepId: string;
  size: { w: number; h: number };
  root: HTMLElement;
  stage: HTMLElement;
  frame: HTMLElement;
  view: HTMLElement;
  shot: HTMLElement;
  dim: HTMLElement;
  hole: HTMLElement;
  layer: HTMLElement;
  ring: HTMLButtonElement;
  spot: HTMLButtonElement;
  aim: HTMLButtonElement;
  bar: HTMLElement;
  fill: HTMLElement;
  cta: HTMLElement;
  card: HTMLElement;
  draw: HTMLElement;
  zoom: { k: number; tx: number; ty: number };
} | null = null;

function fit(st: M.Step): { w: number; h: number } {
  const canvas = $("ed-canvas");
  const narrow = window.matchMedia("(max-width: 900px)").matches;
  const cs = getComputedStyle(canvas);
  const availW = Math.max(120, canvas.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  const availH = narrow ? Math.max(160, window.innerHeight * 0.6) : Math.max(120, canvas.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom));
  const k = Math.min(availW / st.width, availH / st.height);
  return { w: Math.max(1, Math.floor(st.width * k)), h: Math.max(1, Math.floor(st.height * k)) };
}

/** The step's picture over the stage (fetched now: it is to be seen), or the player's placeholder when it could not be loaded. */
function shotOf(st: M.Step): HTMLElement {
  return pictures.failed(st.id) ? el("div", "dp-missing", TEXT.missing) : pictures.show(st.id, srcOf(st));
}

/** The step's picture in the strip: a small drawing of the same picture, fetched once its place comes into view. */
function thumbOf(st: M.Step): HTMLCanvasElement {
  let c = thumbs.get(st.id);
  if (!c) {
    c = el("canvas", "thumb");
    c.width = 96;
    c.height = 60;
    c.setAttribute("aria-hidden", "true");
    c.dataset.step = st.id;
    thumbs.set(st.id, c);
    pictures.get(st.id, srcOf(st));
    if (seen !== null) seen.observe(c);
    else pictures.show(st.id, srcOf(st));
    paintThumb(st.id);
  }
  return c;
}

/** Draws a step's picture into its strip drawing, cropped to fill it, once the picture has loaded. */
function paintThumb(stepId: string): void {
  if (!pictures.has(stepId)) return;
  const img = pictures.get(stepId, "");
  const c = thumbs.get(stepId);
  const g = c?.getContext("2d");
  if (!img || !c || !g || !img.complete || img.naturalWidth === 0) return;
  const k = Math.max(c.width / img.naturalWidth, c.height / img.naturalHeight);
  const w = img.naturalWidth * k;
  const h = img.naturalHeight * k;
  g.drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
}

/** Makes the stage for the current step when the step or the room changed (or `again`); then redraws what lies over it. */
function renderStage(again = false): void {
  const wrap = $("ed-stage-wrap");
  const here = located();
  if (draft === null || here === null) {
    wrap.textContent = "";
    parts = null;
    return;
  }
  const st = here.step;
  const size = fit(st);
  if (again || parts === null || parts.stepId !== st.id || parts.size.w !== size.w || parts.size.h !== size.h) build(st, size);
  refresh();
}

function build(st: M.Step, size: { w: number; h: number }): void {
  const root = el("div", "dp");
  const stage = el("div", "dp-stage");
  const frame = el("div", "dp-frame");
  const view = el("div", "dp-view");
  const shot = shotOf(st);
  shot.style.width = size.w + "px";
  shot.style.height = size.h + "px";
  const dim = el("div", "dp-dim");
  const hole = el("div", "dp-hole");
  dim.append(hole);
  const layer = el("div", "dp-layer");
  // The pulse: the player's hotspot, a handle here.
  const ring = el("button", "dp-ring");
  ring.type = "button";
  ring.setAttribute("aria-label", TEXT.pulse);
  const spot = el("button", "ed-spot");
  spot.type = "button";
  spot.setAttribute("aria-label", TEXT.spotlight);
  spot.setAttribute("aria-keyshortcuts", "Alt+ArrowRight Alt+ArrowDown Delete");
  spot.append(el("span", "ed-grip"));
  const aim = el("button", "ed-aim");
  aim.type = "button";
  aim.setAttribute("aria-label", TEXT.spot);
  // What the Draw group's tools draw over the picture (card W3), until it is applied or cancelled.
  const draw = el("div", "ed-draw");
  draw.hidden = true;
  view.append(shot, dim, layer, ring, spot, aim, draw);
  const bar = el("div", "dp-bar");
  const fill = el("div", "dp-bar-fill");
  bar.append(fill);
  bar.setAttribute("aria-hidden", "true");
  // The always-on button, as the player shows it in a corner of the picture; not a link here.
  const cta = el("span", "dp-cta");
  cta.setAttribute("aria-hidden", "true");
  frame.append(view, bar, cta, hint());
  const card = el("div", "dp-card");
  stage.append(frame, card);
  root.append(stage);
  $("ed-stage-wrap").replaceChildren(root);
  parts = { stepId: st.id, size, root, stage, frame, view, shot, dim, hole, layer, ring, spot, aim, bar, fill, cta, card, draw, zoom: { k: 1, tx: 0, ty: 0 } };
  drawHandlers(draw);

  pointHandle(ring, () => current()?.click ?? null, (p, done) => {
    const s = current();
    if (s === null) return;
    s.click = p;
    placeMarks();
    placeCard();
    if (done) {
      editStep(s, { click: p });
      renderStepPanel();
    }
  });
  pointHandle(aim, () => current()?.card?.point ?? null, (p, done) => {
    const s = current();
    if (s === null || s.card === null) return;
    s.card = { ...s.card, point: p };
    placeMarks();
    placeCard();
    if (done) editCard(s, { point: p });
  });
  spotHandle(spot);
  cardHandle(card);
}

const current = (): M.Step | null => located()?.step ?? null;

/** Redraws everything that lies over the picture, keeping the picture itself. */
function refresh(): void {
  const here = located();
  if (draft === null || here === null || parts === null) return;
  const st = here.step;
  const s = draft.settings;
  const p = parts;
  const sc = scheme(s.theme.card_style);
  const accent = TourCore.color(s.theme.accent, "#5dcaa5");
  p.root.dataset.scheme = sc;
  p.root.style.setProperty("--accent", accent);
  p.root.style.setProperty("--on-accent", onAccent(accent));
  p.root.style.setProperty("--accent-soft", "rgba(" + rgb(accent).join(", ") + ", .2)");
  // The backdrop, as the player draws it: the tour's colour, or a calm tint of its page colour toward the accent.
  $("ed-canvas").style.background = s.theme.backdrop === "auto" ? mix(sc === "light" ? "#eeede8" : "#131518", accent, 0.06) : s.theme.backdrop;
  if (p.shot instanceof HTMLImageElement) p.shot.alt = stepOfText(here.index + 1, here.total);
  // The notes, as the player draws them; kept while one is typed on.
  const typingNote = p.layer.contains(document.activeElement);
  if (!typingNote) {
    const notes = noteElements(st);
    p.layer.replaceChildren(notes.shapes, ...notes.texts.map((t) => t.el));
    noteAt = { stepId: st.id, els: noteSlots(notes.texts, st.notes.length) };
    notes.texts.forEach((t) => noteHandle(st.id, t.index, t.el));
  }
  p.ring.classList.toggle("pulse", s.theme.hotspot === "pulse");
  p.ring.classList.toggle("ed-ghost", s.theme.hotspot === "none");
  p.bar.hidden = !s.theme.progress_bar;
  p.fill.style.transform = `scaleX(${(here.at + 1) / here.chapter.steps.length})`;
  p.cta.hidden = s.cta === null;
  if (s.cta !== null && p.cta.textContent !== s.cta.label) p.cta.textContent = s.cta.label;
  // The card, made again unless it is being typed on.
  if (!p.card.contains(document.activeElement)) fillCard(st.id, here.at, here.chapter.steps.length);
  // While a tool of the Draw group is chosen, the picture is shown whole with what is drawn over it.
  p.root.classList.toggle("drawing", tool !== null);
  renderDraw();
  placeMarks();
  placeCard();
}

/** The step's zoom, as the player computes it (TourCore.zoomOffset), held still while a mark is dragged. */
function zoomOf(st: M.Step, sz: { w: number; h: number }): { k: number; tx: number; ty: number } {
  if (draft === null) return { k: 1, tx: 0, ty: 0 };
  const z = draft.settings.zoom;
  const on = tool === null && (st.zoom === true || (st.zoom !== false && z.enabled));
  const b = boxOf(st);
  const f = b ? [b[0] + b[2] / 2, b[1] + b[3] / 2] : clickOf(st);
  if (!on || !f) return { k: 1, tx: 0, ty: 0 };
  const k = TourCore.num(z.percent, 105, 140, 118) / 100;
  const o = TourCore.zoomOffset(sz.w, sz.h, (f[0] / 100) * sz.w, (f[1] / 100) * sz.h, k);
  return { k, tx: o.tx, ty: o.ty };
}

/** The spotlight, the pulse and the card's spot where the step has them. */
function placeMarks(): void {
  const st = current();
  if (draft === null || st === null || parts === null) return;
  const p = parts;
  if (!dragging) {
    p.zoom = zoomOf(st, p.size);
    p.view.style.transform = `translate(${p.zoom.tx}px, ${p.zoom.ty}px) scale(${p.zoom.k})`;
  }
  const b = boxOf(st);
  p.dim.hidden = b === null;
  p.spot.hidden = st.spotlight === null;
  if (b !== null && st.spotlight !== null) {
    holeLook(p.hole, b, draft.settings.theme.spotlight_soft, (draft.settings.spotlight_dim ?? DEFAULT_DIM) / 100);
    p.dim.classList.add("on");
    p.spot.style.left = st.spotlight.x + "%";
    p.spot.style.top = st.spotlight.y + "%";
    p.spot.style.width = st.spotlight.w + "%";
    p.spot.style.height = st.spotlight.h + "%";
  }
  p.ring.hidden = st.click === null;
  if (st.click !== null) {
    p.ring.style.left = st.click.x + "%";
    p.ring.style.top = st.click.y + "%";
  }
  const pt = st.card !== null && st.card.anchor === "point" ? st.card.point : null;
  p.aim.hidden = pt === null;
  if (pt !== null) {
    p.aim.style.left = pt.x + "%";
    p.aim.style.top = pt.y + "%";
  }
}

/** Card typing that waits: a card whose words are all gone stays (where it points, sits and its label) while it has the focus. */
const emptied = new Set<string>();

/** The notes this page emptied (typed empty here): only these are removed as a note is left. */
const pageEmptied = new WeakSet<object>();

/** The current step's note elements by note index, as last drawn (src/editor/rules.ts, noteSlots): every note handler finds its index here when it is used. */
let noteAt: { stepId: string; els: (HTMLElement | null)[] } = { stepId: "", els: [] };

/** What has the focus, for a rebuild letting go of it: the current step's card or one of its notes. */
function focusedPart(): Focused {
  const a = document.activeElement as HTMLElement | null;
  if (parts === null || a === null) return null;
  if (parts.card.contains(a)) return { kind: "card", stepId: parts.stepId, emptied: emptied.has(parts.stepId) };
  if (parts.layer.contains(a)) return { kind: "note", stepId: parts.stepId, index: noteAt.stepId === parts.stepId ? noteAt.els.indexOf(a) : -1 };
  return null;
}

/** A step's emptied notes go as a note is left, never the one being typed in; the elements' indexes follow. Answers whether any went. */
function dropEmptyNotes(stepId: string, keep: HTMLElement | null): boolean {
  const st = stepById(stepId);
  if (st === null) return false;
  const slots = noteAt.stepId === stepId ? noteAt.els : [];
  // Only notes this page emptied: an empty note another editor is in the middle of typing stays.
  const gone = emptyNotes(st.notes.map((n) => n.text), slots, keep, st.notes.map((n) => pageEmptied.has(n)));
  if (gone.length === 0) return false;
  for (const i of gone) slots[i]?.remove();
  st.notes = withoutIndexes(st.notes, gone);
  if (noteAt.stepId === stepId) noteAt = { stepId, els: withoutIndexes(slots, gone) };
  editStep(st, { notes: st.notes.slice() });
  return true;
}

/** The card the player shows for the step, its words typed on in place; an empty one to type on when the step has none. Its handlers look the step up by id. */
function fillCard(stepId: string, at: number, n: number): void {
  const st = stepById(stepId);
  if (draft === null || parts === null || st === null) return;
  const card = parts.card;
  const s = draft.settings;
  const has = st.card !== null;
  const info: CardInfo = has ? cardInfoOf(st) : { title: "", body: "", next: TEXT.next, point: clickOf(st), picked: false, placement: "auto", caption: false };
  if (st.card !== null && emptied.has(st.id)) Object.assign(info, { title: "", body: "" });
  const compact = s.theme.card_style === "compact" && has;
  const back = el("button", "dp-c-back", TEXT.back);
  back.type = "button";
  back.disabled = at === 0;
  back.tabIndex = -1;
  back.setAttribute("aria-hidden", "true");
  const count = el("span", "dp-c-count", `${at + 1}${TEXT.count}${n}`);
  const next = el("span", "dp-c-next", info.next);
  card.replaceChildren(...stepCardKids(info, back, count, next, compact));
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", TEXT.card);
  card.tabIndex = 0;
  card.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown ArrowLeft ArrowRight");
  let title = card.querySelector<HTMLElement>(".dp-c-title");
  let body = card.querySelector<HTMLElement>(".dp-c-body");
  if (!compact) {
    const foot = card.querySelector(".dp-c-foot");
    if (title === null) {
      title = el("div", "dp-c-title");
      card.insertBefore(title, card.firstChild);
    }
    if (body === null) {
      body = el("div", "dp-c-body");
      card.insertBefore(body, foot);
    }
  }
  const palette = s.theme.card_style === "compact" ? "light" : scheme(s.theme.card_style);
  card.className = cardClassName(compact ? "compact" : "guide", palette, false) + " in" + (has ? "" : " ed-empty");
  const blurCard = () =>
    window.setTimeout(() => {
      if (card.contains(document.activeElement)) return;
      if (!refilling) cardLeft(stepId);
      refresh();
    }, 0);
  const textOf = (e: HTMLElement | null) => (e !== null ? (e.innerText ?? e.textContent ?? "") : "");
  const raw = (f: "title" | "body") => () => (emptied.has(stepId) ? "" : (stepById(stepId)?.card?.[f] ?? ""));
  if (title !== null && !compact) editable(title, { label: TEXT.title, multi: false, max: L.cardTitle, raw: raw("title"), put: (v) => cardText(stepId, "title", v, textOf(body)), blur: blurCard });
  if (body !== null) editable(body, { label: TEXT.text, multi: true, max: L.cardBody, raw: raw("body"), put: (v) => cardText(stepId, "body", v, textOf(title)), blur: blurCard });
  editable(next, { label: TEXT.label, multi: false, max: L.nextLabel, raw: () => stepById(stepId)?.card?.next_label ?? TEXT.next, put: (v) => cardLabel(stepId, v), blur: blurCard });
}

/** A card's title or body typed (src/editor/rules.ts, cardTyped): only that part is sent while the server has the card; every word gone waits until the card is left. */
function cardText(stepId: string, f: "title" | "body", v: string, other: string): void {
  const st = stepById(stepId);
  if (st === null) return;
  placeCard();
  const onServer = saver?.base(`step:${stepId}.card`) ?? null;
  const got = cardTyped(st.card, st.click, onServer !== null, emptied.has(stepId), f, v, other);
  if (got.kind === "hold") {
    emptied.add(stepId);
    // Only the card's typing waits; the step's notes and other fields go on.
    dropTypingField(stepId, "card");
    showState();
    return;
  }
  emptied.delete(stepId);
  st.card = got.card;
  change({ kind: "step", stepId }, got.body, { typed: true });
}

function cardLabel(stepId: string, v: string): void {
  const st = stepById(stepId);
  if (st === null || st.card === null) return;
  const label = M.oneLine(v, L.nextLabel);
  placeCard();
  if (label.trim() === "") return;
  editCard(st, { next_label: label }, { typed: true });
}

/** The card left (src/editor/rules.ts, cardLeft): every word gone removes it, once; an empty label is "Next" again. */
function cardLeft(stepId: string): void {
  const st = stepById(stepId);
  if (st === null) return;
  const send = cardLeftRule(st.card, emptied.has(stepId));
  emptied.delete(stepId);
  if (send !== null && send.card === null) {
    dropTypingField(stepId, "card");
    editStep(st, { card: null });
    renderStepPanel();
    renderStrip();
    return;
  }
  if (send !== null) editCard(st, send.card);
  flush(`step:${stepId}`);
}

/** Where the card sits, as the player places it after the zoom: clear of the spotlight or the spot it points at, docked under a picture too small; and the always-on button in a free corner. */
function placeCard(dock = false): void {
  const here = located();
  if (parts === null || here === null || draft === null) return;
  const st = here.step;
  const { card, stage, size, zoom: z } = parts;
  const W = size.w;
  const H = size.h;
  const compact = card.classList.contains("compact");
  const w = compact ? W - 16 : Math.min(320, W - 16);
  stage.style.paddingBottom = "";
  card.style.width = w + "px";
  let h = card.offsetHeight;
  const info = st.card !== null ? cardInfoOf(st) : null;
  const point = info?.point ?? clickOf(st);
  const b = boxOf(st);
  const at = (px: number, py: number): [number, number] => [(px / 100) * W * z.k + z.tx, (py / 100) * H * z.k + z.ty];
  let avoid: Avoid | null = null;
  if (b) {
    const p0 = at(b[0], b[1]);
    const p1 = at(b[0] + b[2], b[1] + b[3]);
    avoid = { x0: Math.max(0, p0[0]), y0: Math.max(0, p0[1]), x1: Math.min(W, p1[0]), y1: Math.min(H, p1[1]) };
  } else if (point) {
    const p = at(point[0], point[1]);
    avoid = { x0: Math.max(0, p[0] - 22), y0: Math.max(0, p[1] - 22), x1: Math.min(W, p[0] + 22), y1: Math.min(H, p[1] + 22) };
  }
  if (avoid && !(avoid.x1 > avoid.x0 && avoid.y1 > avoid.y0)) avoid = null;
  let aim: { x: number; y: number } | null = null;
  if (avoid && info?.picked && info.point) {
    const a = at(info.point[0], info.point[1]);
    if (a[0] >= 0 && a[0] <= W && a[1] >= 0 && a[1] <= H) aim = { x: a[0], y: a[1] };
  }
  let x = 8;
  let y = 8;
  let side: string;
  if (compact) {
    side = "bottom";
    y = H - h - 8;
  } else ({ x, y, side } = TourCore.placeCard(W, H, w, h, avoid, info?.placement ?? "auto", aim ?? undefined));
  if (h > H - 16 || dock) side = "docked";
  if (side === "docked") {
    card.style.width = W + "px";
    h = card.offsetHeight;
    x = 0;
    y = H + 12;
    stage.style.paddingBottom = h + 12 + "px";
  }
  card.style.left = Math.round(x) + "px";
  card.style.top = Math.round(y) + "px";
  card.classList.toggle("docked", side === "docked");
  placeNotch(card, side, avoid, aim, x, y, w, h);
  if (!dock) placeCta(side === "docked" ? null : { x0: x, y0: y, x1: x + w, y1: y + h }, avoid);
}

/** The always-on button in its corner, as the player chooses it (layout.ts, ctaCorner); the card docks when no corner is free of it. */
function placeCta(cardBox: Rect | null, avoid: Avoid | null): void {
  const st = current();
  if (parts === null || st === null || parts.cta.hidden) return;
  const { cta, size, zoom: z } = parts;
  const c = clickOf(st);
  const hot = c ? hotspotBox((c[0] / 100) * size.w * z.k + z.tx, (c[1] / 100) * size.h * z.k + z.ty, z.k) : null;
  const inset = window.matchMedia("(max-width: 640px)").matches ? 9 : 12;
  let corner = ctaCorner(size.w, size.h, cta.offsetWidth, cta.offsetHeight, inset, cardBox, [hot, avoid]);
  if (corner === null) {
    placeCard(true);
    corner = ctaCorner(size.w, size.h, cta.offsetWidth, cta.offsetHeight, inset, null, [hot, avoid]) ?? { left: false, bottom: false };
  }
  cta.classList.toggle("left", corner.left);
  cta.classList.toggle("bottom", corner.bottom);
}

// ---- Handles --------------------------------------------------------------------------------------

/** The pointer's place over the picture, in percent, kept on it (the zoom included: the picture's own box). */
function pctAt(ev: PointerEvent): M.Point | null {
  if (parts === null) return null;
  const r = parts.shot.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  return { x: M.clampPct(((ev.clientX - r.left) / r.width) * 100), y: M.clampPct(((ev.clientY - r.top) / r.height) * 100) };
}

/** A press that becomes a drag once the pointer moves: move(dx, dy, at) in percent of the picture as it goes, end(moved) when it is let go. */
function draggable(e: HTMLElement, move: (dx: number, dy: number, at: M.Point) => void, end: (moved: boolean) => void, startIf: (ev: PointerEvent) => boolean = () => true): void {
  e.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || closed !== "" || !startIf(ev)) return;
    const start = pctAt(ev);
    if (start === null) return;
    const sx = ev.clientX;
    const sy = ev.clientY;
    let moved = false;
    // A rebuild under way of the drag ends it: nothing from this press is put on the page or sent.
    const gen = dragGen;
    e.setPointerCapture(ev.pointerId);
    const stale = () => {
      if (gen === dragGen) return false;
      e.removeEventListener("pointermove", onMove);
      e.removeEventListener("pointerup", onUp);
      e.removeEventListener("pointercancel", onUp);
      dragging = false;
      return true;
    };
    const onMove = (m: PointerEvent) => {
      if (stale()) return;
      if (!moved && Math.hypot(m.clientX - sx, m.clientY - sy) < DRAG_PX) return;
      if (!moved) {
        moved = true;
        dragging = true;
        m.preventDefault();
      }
      const p = pctAt(m);
      if (p !== null) move(p.x - start.x, p.y - start.y, p);
    };
    const onUp = () => {
      if (stale()) return;
      e.removeEventListener("pointermove", onMove);
      e.removeEventListener("pointerup", onUp);
      e.removeEventListener("pointercancel", onUp);
      dragging = false;
      end(moved);
    };
    e.addEventListener("pointermove", onMove);
    e.addEventListener("pointerup", onUp);
    e.addEventListener("pointercancel", onUp);
  });
}

function arrow(ev: KeyboardEvent): [number, number] | null {
  const d = ev.shiftKey ? BIG : NUDGE;
  if (ev.key === "ArrowLeft") return [-d, 0];
  if (ev.key === "ArrowRight") return [d, 0];
  if (ev.key === "ArrowUp") return [0, -d];
  if (ev.key === "ArrowDown") return [0, d];
  return null;
}

/** A mark at a point (the pulse, the card's spot): dragged, or moved with the arrow keys. */
function pointHandle(e: HTMLElement, get: () => M.Point | null, set: (p: M.Point, done: boolean) => void): void {
  let from: M.Point | null = null;
  draggable(
    e,
    (dx, dy) => {
      if (from === null) from = get();
      if (from !== null) set(M.movePoint(from, dx, dy), false);
    },
    (moved) => {
      const p = get();
      if (moved && p !== null) set(p, true);
      from = null;
      refresh();
    },
  );
  e.addEventListener("keydown", (ev) => {
    const d = arrow(ev);
    const p = get();
    if (d === null || p === null) return;
    ev.preventDefault();
    set(M.movePoint(p, d[0], d[1]), true);
  });
}

/** The spotlight: dragged to move, its corner dragged to resize; the arrow keys move it, with Alt they resize it; Delete removes it. */
function spotHandle(spot: HTMLButtonElement): void {
  let from: M.Box | null = null;
  let resizing = false;
  const show = (b: M.Box, done: boolean) => {
    const st = current();
    if (st === null) return;
    st.spotlight = b;
    placeMarks();
    placeCard();
    if (done) editStep(st, { spotlight: b });
  };
  draggable(
    spot,
    (dx, dy) => {
      const st = current();
      if (from === null) from = st?.spotlight ?? null;
      if (from !== null) show(resizing ? M.resizeBox(from, dx, dy) : M.moveBox(from, dx, dy), false);
    },
    (moved) => {
      const st = current();
      if (moved && st?.spotlight) show(st.spotlight, true);
      from = null;
      resizing = false;
      refresh();
    },
    (ev) => {
      resizing = (ev.target as HTMLElement).classList.contains("ed-grip");
      return true;
    },
  );
  spot.addEventListener("keydown", (ev) => {
    const st = current();
    if (st === null || st.spotlight === null) return;
    if (ev.key === "Delete" || ev.key === "Backspace") {
      ev.preventDefault();
      editStep(st, { spotlight: null });
      refresh();
      // The focus goes to the tool that brings it back.
      $("tool-spot").focus();
      return;
    }
    const d = arrow(ev);
    if (d === null) return;
    ev.preventDefault();
    show(ev.altKey ? M.resizeBox(st.spotlight, d[0], d[1]) : M.moveBox(st.spotlight, d[0], d[1]), true);
    refresh();
  });
}

/** The card: dragged to a side of what it points at, or moved there with the arrow keys; either sets where it sits. */
function cardHandle(card: HTMLElement): void {
  const sideOf = (dx: number, dy: number): M.Card["placement"] => (Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top");
  const anchor = (st: M.Step): M.Point => {
    const info = st.card !== null ? cardInfoOf(st) : null;
    if (info?.point) return { x: info.point[0], y: info.point[1] };
    if (st.spotlight) return { x: st.spotlight.x + st.spotlight.w / 2, y: st.spotlight.y + st.spotlight.h / 2 };
    return st.click ?? { x: 50, y: 50 };
  };
  const setSide = (side: M.Card["placement"]) => {
    const st = current();
    if (st === null || st.card === null) return;
    editCard(st, { placement: side });
    placeCard();
    renderStepPanel();
  };
  let last: M.Point | null = null;
  draggable(
    card,
    (_dx, _dy, at) => {
      last = at;
    },
    (moved) => {
      const st = current();
      if (moved && last !== null && st !== null) {
        const a = anchor(st);
        setSide(sideOf(last.x - a.x, last.y - a.y));
      }
      last = null;
    },
    (ev) => !(ev.target as HTMLElement).isContentEditable,
  );
  card.addEventListener("keydown", (ev) => {
    if (ev.target !== card) return;
    const side = ({ ArrowUp: "top", ArrowDown: "bottom", ArrowLeft: "left", ArrowRight: "right" } as Record<string, M.Card["placement"]>)[ev.key];
    if (!side) return;
    ev.preventDefault();
    setSide(side);
    card.focus();
  });
}

/**
 * A note: typed on in place, dragged to move, or moved with Alt and the arrow keys; emptied, it goes
 * when it is left. Its handlers look the step up by id and the note's index up by the element's
 * place among the step's note elements at the time of use (another note removed meanwhile moves it).
 */
function noteHandle(stepId: string, drawnAt: number, e: HTMLElement): void {
  const first = stepById(stepId);
  if (first === null) return;
  const n = first.notes[drawnAt];
  e.classList.add("ed-note");
  e.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown");
  const save = (typed: boolean) => {
    const st = stepById(stepId);
    if (st !== null) editStep(st, { notes: st.notes.slice() }, { typed });
  };
  const index = () => (noteAt.stepId === stepId ? noteAt.els.indexOf(e) : -1);
  const note = () => {
    const i = index();
    return i < 0 ? undefined : stepById(stepId)?.notes[i];
  };
  const put = (m: M.Note) => {
    const st = stepById(stepId);
    const i = index();
    if (st !== null && i >= 0) st.notes[i] = m;
  };
  editable(e, {
    label: n.kind === "bubble" ? TEXT.bubble : TEXT.text,
    multi: true,
    max: L.noteText,
    raw: () => note()?.text ?? "",
    put: (v) => {
      const cur = note();
      if (!cur) return;
      const m = { ...cur, text: M.noteText(v) };
      put(m);
      if (m.text.trim() !== "") save(true);
      else pageEmptied.add(m);
    },
    blur: () =>
      window.setTimeout(() => {
        // Every emptied note of the step goes, except one being typed in now (its element and index with it).
        const typingIn = parts !== null && parts.layer.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
        if (!refilling && dropEmptyNotes(stepId, typingIn)) {
          renderStrip();
          renderStepPanel();
        }
        refresh();
      }, 0),
  });
  let from: M.Note | null = null;
  draggable(
    e,
    (dx, dy) => {
      if (from === null) from = note() ?? null;
      if (from === null) return;
      const m = M.moveNote(from, dx, dy);
      put(m);
      e.style.left = m.x + "%";
      e.style.top = m.y + "%";
    },
    (moved) => {
      if (moved) {
        save(false);
        refresh();
      }
      from = null;
    },
    () => document.activeElement !== e,
  );
  e.addEventListener("keydown", (ev) => {
    if (!ev.altKey) return;
    const d = arrow(ev);
    const cur = note();
    if (d === null || !cur) return;
    ev.preventDefault();
    const m = M.moveNote(cur, d[0], d[1]);
    put(m);
    e.style.left = m.x + "%";
    e.style.top = m.y + "%";
    save(true);
  });
}

// ---- The tools -----------------------------------------------------------------------------------

function addSpotlight(): void {
  const st = current();
  if (st === null || draft === null) return;
  if (st.spotlight === null) {
    // A spotlight needs the tour's darkening: given first, and the step's write waits for it.
    const needs = draft.settings.spotlight_dim === null;
    // One entry of the history: an undo takes the spotlight away, then the darkening it brought.
    history.batch(() => {
      if (needs) editSettings({ spotlight_dim: DEFAULT_DIM });
      editStep(st, { spotlight: M.newSpotlight(st.click) }, needs ? { after: ["settings"] } : {});
    }, Date.now());
    syncUndo();
    refresh();
    renderTourPanel();
  }
  parts?.spot.focus();
}

function addNote(kind: "text" | "bubble"): void {
  const st = current();
  if (st === null || st.notes.length >= MAX_NOTES) return;
  // A note being typed in is let go first, so the layer is drawn again with the new one; an emptied
  // one goes now, before the new note is sent (its own leave handler then finds nothing to do).
  (document.activeElement as HTMLElement | null)?.blur?.();
  dropEmptyNotes(st.id, null);
  st.notes = [...st.notes, M.newNote(kind, TEXT.text)];
  editStep(st, { notes: st.notes.slice() });
  refresh();
  renderStrip();
  renderStepPanel();
  const notes = parts?.layer.querySelectorAll<HTMLElement>(".ed-note");
  const last = notes && notes.length > 0 ? notes[notes.length - 1] : null;
  if (last) {
    last.focus();
    const range = document.createRange();
    range.selectNodeContents(last);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
}

function focusCard(): void {
  const t = parts?.card.querySelector<HTMLElement>(".dp-c-title") ?? parts?.card.querySelector<HTMLElement>(".dp-c-body");
  t?.focus();
}

// ---- The panels ----------------------------------------------------------------------------------

function renderStepPanel(): void {
  const st = current();
  if (st === null) return;
  const points = select("f-points");
  const side = select("f-side");
  const has = st.card !== null;
  points.disabled = !has;
  side.disabled = !has;
  points.value = st.card?.anchor ?? (st.click === null ? "none" : "hotspot");
  side.value = st.card?.placement ?? "auto";
  (points.querySelector('option[value="hotspot"]') as HTMLOptionElement).disabled = st.click === null;
  const pulse = select("f-pulse");
  const rec = st.recorded_click;
  (pulse.querySelector('option[value="recorded"]') as HTMLOptionElement).disabled = rec === undefined || rec === null;
  pulse.value = M.pulseChoice(st);
  select("f-zoom").value = st.zoom === null ? "follow" : st.zoom ? "on" : "off";
  input("f-anywhere").checked = st.advance === "anywhere";
  $<HTMLButtonElement>("tool-text").disabled = st.notes.length >= MAX_NOTES;
  $<HTMLButtonElement>("tool-bubble").disabled = st.notes.length >= MAX_NOTES;
}

function renderTourPanel(): void {
  if (draft === null) return;
  const s = draft.settings;
  select("f-style").value = s.theme.card_style;
  document.querySelectorAll<HTMLButtonElement>(".swatches .sw").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.colour === s.theme.accent)));
  if (document.activeElement !== input("f-accent")) input("f-accent").value = s.theme.accent;
  select("f-hotspot").value = s.theme.hotspot;
  select("f-backdrop").value = s.theme.backdrop === "auto" ? "auto" : "pick";
  const colour = input("f-backdrop-colour");
  colour.hidden = s.theme.backdrop === "auto";
  if (s.theme.backdrop !== "auto") colour.value = s.theme.backdrop;
  input("f-bar").checked = s.theme.progress_bar;
  input("f-zoom-on").checked = s.zoom.enabled;
  input("f-amount").value = String(s.zoom.percent);
  $("f-amount-v").textContent = s.zoom.percent + "%";
  input("f-soft").checked = s.theme.spotlight_soft;
  const dim = s.spotlight_dim ?? DEFAULT_DIM;
  input("f-darken").value = String(dim);
  $("f-darken-v").textContent = dim + "%";
  input("f-cover").checked = s.cover !== null;
  if (document.activeElement !== input("f-cta-label")) input("f-cta-label").value = s.cta?.label ?? "";
  if (document.activeElement !== input("f-cta-url")) input("f-cta-url").value = s.cta?.url ?? "https://";
  if (document.activeElement !== input("f-end-text")) input("f-end-text").value = s.end?.text ?? "";
  input("f-replay").checked = s.end !== null && s.end.replay;
  input("f-autoplay").checked = s.autoplay.enabled;
}

/** The strip: its items made again, its pictures reused. */
function renderStrip(): void {
  const here = located();
  if (draft === null || here === null) return;
  $("ed-count").textContent = stepOfText(here.index + 1, here.total);
  const list = $("ed-thumbs");
  const items: HTMLElement[] = [];
  const all = M.allSteps(draft);
  const many = draft.chapters.length > 1;
  all.forEach((s, i) => {
    if (many && s.at === 0) items.push(chapterItem(s.chapter.title));
    const { li, button } = thumbItem(s.step, thumbOf(s.step), i + 1, all.length, i === all.length - 1, s.step.id === currentId);
    button.dataset.step = s.step.id;
    if (movingId === s.step.id) button.classList.add("moving");
    button.addEventListener("click", () => {
      if (thumbDragged) return;
      if (movingId !== "") return dropMoving(s.chapter.id, s.step.id);
      go(s.step.id);
    });
    button.addEventListener("keydown", (ev) => {
      if (ev.key === "Delete") {
        ev.preventDefault();
        go(s.step.id);
        askRemove();
        return;
      }
      if (!ev.altKey || (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight")) return;
      ev.preventDefault();
      const ch = chapterById(s.chapter.id);
      const at = ch ? ch.steps.findIndex((x) => x.id === s.step.id) : -1;
      if (ch && at >= 0) reorder(ch, at, at + (ev.key === "ArrowLeft" ? -1 : 1));
      focusThumb(s.step.id);
    });
    thumbDrag(button, s.chapter.id, s.step.id);
    items.push(li);
  });
  list.replaceChildren(...items);
  // The current step's picture is scrolled into the strip's view when the step changes.
  if (stripShown !== currentId) {
    stripShown = currentId;
    const cur = list.querySelector<HTMLElement>(`.th[data-step="${currentId}"]`);
    const li = cur?.parentElement;
    if (li) {
      const left = li.offsetLeft;
      const right = left + li.offsetWidth;
      if (left < list.scrollLeft) list.scrollLeft = left - 4;
      else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth + 4;
    }
  }
  $<HTMLButtonElement>("ed-remove").disabled = here.chapter.steps.length <= 1 || duplicating;
  // Off while a copy is on its way, and ahead of time once the draft has as many steps as a tour can publish.
  $<HTMLButtonElement>("ed-duplicate").disabled = duplicating || !canDuplicate(all.length);
  // "+ Add step" the same way: a step from a picture is a step as a copy is.
  $<HTMLButtonElement>("ed-add").disabled = duplicating || picturing || !canDuplicate(all.length);
}

/** The step whose picture the strip last scrolled into view. */
let stripShown = "";
let thumbDragged = false;
/** A step picked up by a long press (on a touch screen), to be put where the next step tapped is. */
let movingId = "";

/** A step dragged along the strip with a mouse lands where it is let go; a finger swipes the strip, and a long press picks a step up. */
function thumbDrag(b: HTMLButtonElement, chapterId: string, stepId: string): void {
  b.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || closed !== "") return;
    if (ev.pointerType === "touch") {
      const sx = ev.clientX;
      let still = true;
      const timer = window.setTimeout(() => {
        if (!still) return;
        movingId = movingId === stepId ? "" : stepId;
        thumbDragged = true;
        window.setTimeout(() => (thumbDragged = false), 600);
        renderStrip();
      }, LONG_PRESS_MS);
      const cancel = (m: PointerEvent) => {
        if (m.type !== "pointermove" || Math.abs(m.clientX - sx) > DRAG_PX * 2) {
          still = false;
          window.clearTimeout(timer);
          b.removeEventListener("pointermove", cancel);
          b.removeEventListener("pointerup", cancel);
          b.removeEventListener("pointercancel", cancel);
        }
      };
      b.addEventListener("pointermove", cancel);
      b.addEventListener("pointerup", cancel);
      b.addEventListener("pointercancel", cancel);
      return;
    }
    const sx = ev.clientX;
    const sy = ev.clientY;
    let moved = false;
    thumbDragged = false;
    b.setPointerCapture(ev.pointerId);
    const onMove = (m: PointerEvent) => {
      if (!moved && Math.hypot(m.clientX - sx, m.clientY - sy) < DRAG_PX * 2) return;
      moved = true;
      b.classList.add("dragging");
    };
    const onUp = (u: PointerEvent) => {
      b.removeEventListener("pointermove", onMove);
      b.removeEventListener("pointerup", onUp);
      b.removeEventListener("pointercancel", onUp);
      b.classList.remove("dragging");
      if (!moved) return;
      thumbDragged = true;
      window.setTimeout(() => (thumbDragged = false), 0);
      const ch = chapterById(chapterId);
      if (ch === null) return;
      const middles = ch.steps.map((s) => {
        const x = document.querySelector<HTMLElement>(`#ed-thumbs .th[data-step="${s.id}"]`);
        return x ? x.getBoundingClientRect().left + x.getBoundingClientRect().width / 2 : 0;
      });
      const from = ch.steps.findIndex((s) => s.id === stepId);
      reorder(ch, from, M.dropIndex(middles, u.clientX, from));
    };
    b.addEventListener("pointermove", onMove);
    b.addEventListener("pointerup", onUp);
    b.addEventListener("pointercancel", onUp);
  });
}

/** The step picked up goes where the tapped one is, in its chapter; tapped itself, it is put down. */
function dropMoving(chapterId: string, targetId: string): void {
  const ch = chapterById(chapterId);
  const from = ch ? ch.steps.findIndex((s) => s.id === movingId) : -1;
  const to = ch ? ch.steps.findIndex((s) => s.id === targetId) : -1;
  const id = movingId;
  movingId = "";
  if (ch && from >= 0 && to >= 0 && from !== to) reorder(ch, from, to);
  else renderStrip();
  focusThumb(id);
}

function reorder(ch: M.Chapter, from: number, to: number): void {
  // While a duplicate is on its way the order waits: a list sent meanwhile would not name the copy.
  if (to < 0 || to >= ch.steps.length || from === to || closed !== "" || duplicating) return;
  setSteps(ch, M.moved(ch.steps, from, to));
  renderStrip();
  refresh();
}

function focusThumb(id: string): void {
  document.querySelector<HTMLElement>(`#ed-thumbs .th[data-step="${id}"]`)?.focus();
}

function go(id: string): void {
  if (id === currentId) return;
  // What was drawn belongs to the step it was drawn on: another step leaves it, unapplied.
  if (tool !== null) endDraw(false);
  currentId = id;
  renderStrip();
  renderStepPanel();
  renderStage();
}

// ---- Removing a step, copying to all, publishing --------------------------------------------------

const BEHIND = ["dash-top", "ed"];
let removeQ: Question;
let publishQ: Question | null = null;

function askRemove(): void {
  const here = located();
  if (here === null || here.chapter.steps.length <= 1 || removeQ.isOpen() || publishQ?.isOpen() || closed !== "" || duplicating || picturing) return;
  removeAsked = here.step.id;
  removeQ.open({ focus: "remove-keep", fallback: "ed-remove" });
}

function removeStep(): void {
  const here = located();
  // Only the step the question was asked about, and only while it is the one shown.
  if (here === null || !removeQuestionStands(removeAsked, here.step.id, stepById(removeAsked) !== null)) return removeQ.dismiss();
  if (here.chapter.steps.length <= 1 || saver === null) return removeQ.close(true);
  const gone = here.step.id;
  // What was being typed on it goes with it, and nothing about it is sent from now on.
  dropTyping(`step:${gone}`);
  emptied.delete(gone);
  const steps = here.chapter.steps.filter((s) => s.id !== gone);
  const next = steps[Math.min(here.at, steps.length - 1)];
  setSteps(here.chapter, steps);
  saver.removeStep(gone);
  // Its picture is deleted on the server, so the removal cannot be undone, and nothing before it can.
  history.cut();
  syncUndo();
  // Its picture is let go.
  pictures.release(gone);
  const t = thumbs.get(gone);
  if (t) seen?.unobserve(t);
  thumbs.delete(gone);
  currentId = next.id;
  removeQ.close(false);
  renderAll();
  focusThumb(currentId);
}

/** The current step's own settings (zoom, a click anywhere) and its card's side, given to every other step, paced. */
function copyToAll(): void {
  const st = current();
  if (st === null || draft === null) return;
  const all = M.allSteps(draft);
  // One entry of the history: one undo gives every step back what it had.
  history.batch(() => {
    for (const { step } of all) {
      if (step.id === st.id) continue;
      const c: StepChange = {};
      if (step.zoom !== st.zoom) c.zoom = st.zoom;
      if (step.advance !== st.advance) c.advance = st.advance;
      if (Object.keys(c).length > 0) editStep(step, c, { paced: true });
      if (step.card !== null && st.card !== null && step.card.placement !== st.card.placement) editCard(step, { placement: st.card.placement }, { paced: true });
    }
  }, Date.now(), $("ed-copy").textContent ?? undefined);
  syncUndo();
  renderStrip();
}

// ---- Duplicate --------------------------------------------------------------------------------------

/**
 * Duplicate (card W1c): the server makes the copy (POST .../steps/{id}/duplicate), right after the
 * step, sharing its picture file. It is sent once every edit before it is saved, with the revision
 * those left, while new writes wait (as for a publish), so it is checked against the draft like any
 * edit. Each answer leads to one action (src/editor/decide.ts, duplicateOutcome). The copy then joins
 * the page and the queue's record of what the server has; Undo, Redo and the strip's other changes
 * wait for it. A duplicate is not undone (Remove step removes the copy). Focus goes to the copy's
 * picture in the strip when it is made, else back to Duplicate.
 */
function duplicateStep(): void {
  const here = located();
  if (here === null || draft === null || saver === null || closed !== "" || duplicating || picturing || removeQ.isOpen() || publishQ?.isOpen()) return;
  if (!canDuplicate(M.allSteps(draft).length)) return say($("ed-message"), TEXT.tooManySteps);
  const sourceId = here.step.id;
  const chapterId = here.chapter.id;
  const n = here.index + 1;
  const before = new Set(here.chapter.steps.map((x) => x.id));
  const source = { id: here.step.id, width: here.step.width, height: here.step.height, card: copyOf(here.step.card) };
  duplicating = true;
  say($("ed-message"), "");
  renderStrip();
  syncUndo();
  const done = (focusCopy = false) => {
    duplicating = false;
    renderAll();
    syncUndo();
    if (focusCopy) return focusThumb(currentId);
    // Back to Duplicate; in read-only (or with it off) to a control that is on.
    const dup = $<HTMLButtonElement>("ed-duplicate");
    const preview = $<HTMLButtonElement>("ed-preview");
    (closed === "" && !dup.disabled ? dup : !preview.disabled ? preview : (document.querySelector<HTMLElement>(".ed-top .back") ?? preview)).focus();
  };
  void whenIdle().then((got) => {
    const s = saver;
    if (s === null || closed !== "") return done();
    if (got === "held") {
      say($("ed-message"), TEXT.notSaved);
      return done();
    }
    s.hold(true);
    return api("POST", `${tourPath}/steps/${sourceId}/duplicate`, { revision: s.revision() }).then((res) => {
      let outcome = duplicateOutcome(res);
      if (outcome === "made") {
        if (duplicated(s, chapterId, res)) {
          s.hold(false);
          say($("ed-message"), duplicateCut, true);
          return done(true);
        }
        // A 201 the page cannot use: as a lost answer, the draft read again says whether the copy is there.
        outcome = "reread";
      }
      if (outcome === "reread") return duplicateReread(s, chapterId, source, before, n).then((made) => done(made));
      if (outcome === "conflict") return duplicateConflict(s, n).then(() => done());
      s.hold(false);
      if (outcome === "gone") s.close("gone");
      else if (outcome === "plan") {
        locked();
        s.close("plan");
      } else if (outcome === "ended") s.close("plan");
      else if (outcome === "signed_out") pictureHeld(TEXT.signedOut, TEXT.signIn, "/signin");
      else if (outcome === "terms") pictureHeld(TEXT.terms, TEXT.readThem, "/terms?next=%2Ftours");
      else say($("ed-message"), duplicateMessage(outcome) ?? Dash.failure(res.status === 0 ? null : res));
      done();
    });
  });
}

/** What making the copy cut from the history, said after it ("" for nothing). */
let duplicateCut = "";

/**
 * The copy made: its chapter as the server answered it, checked by the model's own rules, joins the
 * page (each step that was here kept as the page has it, with what is still on its way) and the
 * queue's record of the server (the revision the copy made, the copy's fields, the chapter's order),
 * keeping every write that waits. False when the answer is not of its shape.
 */
function duplicated(s: Saver, chapterId: string, res: Answer): boolean {
  duplicateCut = "";
  if (draft === null) return false;
  const data = res.data !== null && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
  const checked = M.draftOf(tourId, { revision: data.revision, title: draft.title, logo: draft.logo, logo_image: draft.logo_image, settings: draft.settings, chapters: [data.chapter] });
  const copyId = data.step !== null && typeof data.step === "object" ? (data.step as { id?: unknown }).id : undefined;
  const ch = chapterById(chapterId);
  const fresh = checked?.chapters[0];
  const made = fresh?.steps.find((x) => x.id === copyId);
  if (checked === null || ch === null || fresh === undefined || fresh.id !== chapterId || made === undefined) return false;
  const byId = new Map(ch.steps.map((x) => [x.id, x]));
  if (!fresh.steps.every((x) => x.id === made.id || byId.has(x.id)) || fresh.steps.length !== ch.steps.length + 1) return false;
  ch.steps = fresh.steps.map((x) => byId.get(x.id) ?? x);
  const local = M.snapshotOf(draft);
  const values = new Map<string, unknown>();
  for (const [k, v] of local.values) {
    const b = s.base(k);
    values.set(k, b !== undefined ? copyOf(b) : v);
  }
  for (const f of M.STEP_FIELDS) values.set(`step:${made.id}.${f}`, copyOf(made[f]));
  values.set(`steps:${chapterId}`, fresh.steps.map((x) => x.id));
  const waiting = s.pending().map((w) => copyOf(w));
  s.reset({ revision: checked.revision, values, steps: local.steps, chapters: local.chapters });
  for (const w of waiting) s.add(w);
  currentId = made.id;
  duplicateCut = historyFrom(draft);
  return true;
}

/**
 * No answer came, or one the page cannot use: the draft is read again and shown (with nothing
 * waiting it becomes the queue's start too; with writes waiting they are put back on it and meet the
 * change themselves), and the page says plainly whether the copy is there: the step right after the
 * source, new to the page, with the source's picture size and card (src/editor/decide.ts, copyThere);
 * otherwise it was not made, and the sentence says to try again. Resolves whether it is there.
 */
function duplicateReread(s: Saver, chapterId: string, source: { id: string; width: number; height: number; card: unknown }, before: ReadonlySet<string>, n: number): Promise<boolean> {
  return readForQueue().then((got) => {
    if (got === null || "hold" in got || lastRead === null) {
      say($("ed-message"), Dash.failure(null));
      s.hold(false);
      return false;
    }
    const fresh = lastRead.chapters.find((c) => c.id === chapterId);
    const found = copyThere(fresh?.steps ?? [], source, before);
    const was = draft;
    if (s.pending().length === 0 && typing.size === 0) {
      s.reset(got);
      draft = copyOf(lastRead);
    } else draft = rebuildAfterResolve(draft, lastRead, s.pending(), [...typing.values()], currentId).draft;
    freshChangedPictures(was, draft);
    if (found.id !== null) currentId = found.id;
    if (!M.allSteps(draft).some((x) => x.step.id === currentId)) currentId = M.allSteps(draft)[0]?.step.id ?? "";
    const cut = historyFrom(draft);
    renderStage(true);
    // "Was made" only informs; "was not made" is a failure.
    say($("ed-message"), andThen(rereadText(n, found.there), cut), found.there);
    s.hold(false);
    flushAll();
    return found.there;
  });
}
/**
 * A duplicate that met a change made somewhere else: nothing was copied. With writes waiting, they
 * go and meet the change themselves (the queue reads the draft again and keeps what it can); with
 * none, the draft is read again here and the page starts from it. Either way the page says so, and
 * that sentence is not replaced by a later "Your changes were kept." (pinned).
 */
function duplicateConflict(s: Saver, n: number, text = conflictText([CONFLICT.copy + n])): Promise<void> {
  pinned = text;
  if (s.pending().length > 0 || typing.size > 0) {
    say($("ed-message"), text);
    s.hold(false);
    flushAll();
    return Promise.resolve();
  }
  return readForQueue().then((got) => {
    let cut = "";
    if (got !== null && !("hold" in got) && lastRead !== null && s.pending().length === 0 && typing.size === 0) {
      s.reset(got);
      const was = draft;
      draft = copyOf(lastRead);
      freshChangedPictures(was, draft);
      if (!M.allSteps(draft).some((x) => x.step.id === currentId)) currentId = M.allSteps(draft)[0]?.step.id ?? "";
      cut = historyFrom(draft);
      renderStage(true);
    }
    say($("ed-message"), andThen(text, cut));
    s.hold(false);
  });
}

// ---- The picture tools (card W3) ----------------------------------------------------------------------
//
// The rail's Draw group draws over the current step's picture: arrows, rectangles, highlights, parts
// to hide (Obfuscate: pixelated or blurred) and the part to keep (Crop), each a handle moved by pointer
// or keyboard until Apply (or Enter), or gone with Cancel (or Esc). Apply makes the new picture here:
// the picture's own bytes are fetched from the app's checked route, drawn at its own size, every part
// to hide has its pixels replaced by averages of whole blocks of it (src/editor/picture.ts), the
// drawings go on top, a crop takes its rectangle, and the result is encoded as the picture's own type
// (a JPEG more and more compressed when that is over the limit) and sent with its SHA-256 to
// PUT .../steps/{id}/image. "Replace picture…" and "+ Add step" send a file the author chose, checked
// first by its size and its own header, then by decoding it, as it is.
//
// With the save queue: a picture change waits for every edit before it to be saved, holds the queue
// while it is made and sent (as Duplicate does), and carries the revision those edits left, so it is
// revision-checked; meanwhile the page takes no edit at all. On success the page takes the server's
// steps (a hiding change answers every step of the file) and starts the queue's record of the server
// from them. Undo: a picture change cannot be undone (the old picture is deleted on the server, and a
// hidden one must never come back), so it cuts the history, as removing a step does; the Draw panel
// says so before Apply, and the message line after. An added step is not undone either (Remove step
// removes it), as a copy is not. No old picture is kept in the page: its element is let go once the
// new one is the step's, and the bytes and canvas used to make it are dropped as soon as it is sent.

/** The tool of the Draw group chosen, or null. */
let tool: Tool | null = null;
/** What was drawn, on the step `drawStep`. */
let shapes: Shape[] = [];
let cropBox: PBox | null = null;
let drawStep = "";
/** The handle chosen: a shape's index, -1 for the crop. */
let chosen = -1;
/** Whether the Draw panel shows (a tab chosen meanwhile hides it, the tool stays). */
let drawPanel = false;
let hideAs: HideAs = "pixelate";
/** A picture change on its way: the page takes no edit until it is answered. */
let picturing = false;
/** Each step's picture's version in this page: raised when its picture changes, so the same address is fetched again. */
const picVersion = new Map<string, number>();
/** The hint over the picture as the page has it, given back when the Draw group is left. */
let stepHint = "";
const TOOL_IDS: Record<Tool, string> = { arrow: "tool-arrow", rect: "tool-rect", highlight: "tool-highlight", hide: "tool-hide", crop: "tool-crop" };
/** The longest a picture's upload may take before it counts as no answer, in milliseconds: 2 MB on a slow line. */
const PICTURE_TIMEOUT_MS = 120_000;

/** A step's picture address as this page fetches it: the app's own route, with the page's version once its picture changed. */
function srcOf(st: M.Step): string {
  const v = picVersion.get(st.id);
  return v === undefined ? st.image : `${st.image}?v=${v}`;
}

/** A tool's own word, as the rail shows it (its button's text, before its "picture" tag). */
function toolWord(t: Tool): string {
  const b = $(TOOL_IDS[t]);
  for (const n of Array.from(b.childNodes)) if (n.nodeType === 3 && (n.textContent ?? "").trim() !== "") return (n.textContent ?? "").trim();
  return "";
}

/** A tool of the Draw group chosen (`byKeyboard`: a shape is made at once, the keyboard's way to draw one). Choosing it again shows its panel. */
function chooseTool(t: Tool, byKeyboard: boolean): void {
  const st = current();
  if (closed !== "" || picturing || goingBack || duplicating || st === null || removeQ.isOpen() || publishQ?.isOpen()) return;
  flushAll();
  (document.activeElement as HTMLElement | null)?.blur?.();
  if (tool === null || drawStep !== st.id) {
    shapes = [];
    cropBox = null;
    chosen = -1;
    drawStep = st.id;
  }
  tool = t;
  drawPanel = true;
  if (byKeyboard) {
    if (t === "crop") {
      cropBox ??= newCrop();
      chosen = -1;
    } else {
      shapes = [...shapes, newShape(t)];
      chosen = shapes.length - 1;
    }
  }
  syncDraw();
  refresh();
  focusChosen();
}

/** The Draw group left: what was drawn and not applied goes. `refocus`: the focus goes back to the rail. */
function endDraw(refocus = true): void {
  const was = tool;
  tool = null;
  shapes = [];
  cropBox = null;
  chosen = -1;
  drawStep = "";
  drawPanel = false;
  syncDraw();
  refresh();
  if (refocus && was !== null) $(TOOL_IDS[was]).focus();
}

/** The rail's pressed tool, the Draw panel in the place of the tabs' panels, its lines, the hint. */
function syncDraw(): void {
  for (const t of Object.keys(TOOL_IDS) as Tool[]) $(TOOL_IDS[t]).setAttribute("aria-pressed", String(tool === t));
  const showDraw = tool !== null && drawPanel;
  $("panel-draw").hidden = !showDraw;
  if (showDraw) {
    $("panel-step").hidden = true;
    $("panel-tour").hidden = true;
  } else showTab(tab, false);
  if (tool !== null) {
    $("draw-title").textContent = toolWord(tool);
    $("draw-hide").hidden = tool !== "hide";
    select("f-hide").value = hideAs;
    $("draw-gone").hidden = !(tool === "hide" || tool === "crop" || shapes.some((s) => s.kind === "hide") || cropBox !== null);
  }
  const st = current();
  const shared = st !== null && st.picture !== undefined && draft !== null && M.allSteps(draft).some((x) => x.step.id !== st.id && x.step.picture === st.picture);
  const loss = st !== null && cropBox !== null ? lossText(cropLoss(st, cropBox, st.width, st.height), shared) : "";
  say($("draw-loss"), loss, true);
  $<HTMLButtonElement>("draw-apply").disabled = st === null || applyPlan(shapes, cropBox, st.width, st.height) === null || picturing;
  hint().textContent = tool === null ? stepHint : hintOf(tool);
}

/** Draws the shapes over the picture again: the lines as they will be drawn into it, and a handle for each. */
function renderDraw(): void {
  const st = current();
  if (parts === null || st === null) return;
  const d = parts.draw;
  d.hidden = tool === null;
  if (tool === null) return d.replaceChildren();
  const line = lineWidth(st.width, st.height);
  const svg = drawnLines(shapes, st.width, st.height, line, (x1, y1, x2, y2) => arrowHead(x1, y1, x2, y2, line));
  const handles = shapes.map((s, i) => {
    const words: Record<Shape["kind"], Tool> = { arrow: "arrow", rect: "rect", highlight: "highlight", hide: "hide" };
    const h = shapeHandle(s, toolWord(words[s.kind]), i === chosen);
    h.dataset.index = String(i);
    shapeHandlers(h, i);
    return h;
  });
  const kids: HTMLElement[] = [...handles];
  if (cropBox !== null) {
    const c = cropHandle(cropBox, toolWord("crop"));
    c.dataset.index = "-1";
    shapeHandlers(c, -1);
    kids.push(c);
  }
  d.setAttribute("role", "group");
  d.setAttribute("aria-label", toolWord(tool));
  d.tabIndex = shapes.length === 0 && cropBox === null ? 0 : -1;
  d.replaceChildren(svg as unknown as HTMLElement, ...kids);
}

/** The chosen handle takes the focus (or the drawing surface, when nothing is drawn yet). */
function focusChosen(): void {
  if (parts === null) return;
  const h = parts.draw.querySelector<HTMLElement>(`[data-index="${chosen}"]`);
  (h ?? parts.draw).focus();
}

/** The pointer's place over the picture, in percent, not held to it (a drag may start or end past an edge). */
function freePctAt(ev: PointerEvent): M.Point | null {
  if (parts === null) return null;
  const r = parts.shot.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  return { x: ((ev.clientX - r.left) / r.width) * 100, y: ((ev.clientY - r.top) / r.height) * 100 };
}

/** The drawing surface: a drag on it draws a shape of the tool chosen (the crop is redrawn); Enter applies, Esc cancels, Space draws one in the middle. */
function drawHandlers(d: HTMLElement): void {
  d.setAttribute("aria-keyshortcuts", "Enter Escape Space");
  d.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || tool === null || picturing || ev.target !== d) return;
    const start = freePctAt(ev);
    if (start === null) return;
    const t = tool;
    const gen = dragGen;
    let drawing = false;
    d.setPointerCapture(ev.pointerId);
    const show = (end: M.Point) => {
      if (t === "crop") cropBox = cropFrom(start, end) ?? cropBox;
      else {
        const s = shapeFrom(t, start, end);
        if (s !== null) {
          if (chosen >= 0 && drawing) shapes[chosen] = s;
          else {
            shapes = [...shapes, s];
            chosen = shapes.length - 1;
            drawing = true;
          }
        }
      }
      renderDraw();
    };
    if (t === "crop") chosen = -1;
    const onMove = (m: PointerEvent) => {
      if (gen !== dragGen || tool !== t) return;
      const p = freePctAt(m);
      if (p !== null) show(p);
    };
    const onUp = (u: PointerEvent) => {
      d.removeEventListener("pointermove", onMove);
      d.removeEventListener("pointerup", onUp);
      d.removeEventListener("pointercancel", onUp);
      if (gen !== dragGen || tool !== t) return;
      const p = freePctAt(u);
      if (p !== null && u.type === "pointerup") show(p);
      syncDraw();
      focusChosen();
    };
    d.addEventListener("pointermove", onMove);
    d.addEventListener("pointerup", onUp);
    d.addEventListener("pointercancel", onUp);
  });
  d.addEventListener("keydown", (ev) => drawKey(ev, null));
}

/** A key on the drawing surface or a handle: Enter applies, Esc cancels; on a handle the arrows move it, with Alt they resize it, Delete removes it; Space draws a shape in the middle. */
function drawKey(ev: KeyboardEvent, index: number | null): void {
  if (tool === null) return;
  if (ev.key === "Enter") {
    ev.preventDefault();
    ev.stopPropagation();
    return applyDraw();
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    return endDraw();
  }
  if (ev.key === " " && index === null) {
    ev.preventDefault();
    return chooseTool(tool, true);
  }
  if (index === null) return;
  if (ev.key === "Delete" || ev.key === "Backspace") {
    ev.preventDefault();
    if (index === -1) cropBox = null;
    else shapes = shapes.filter((_, i) => i !== index);
    chosen = shapes.length - 1;
    syncDraw();
    refresh();
    return focusChosen();
  }
  const d = arrow(ev);
  if (d === null) return;
  ev.preventDefault();
  if (index === -1 && cropBox !== null) cropBox = ev.altKey ? resizeBox(cropBox, d[0], d[1]) : moveBox(cropBox, d[0], d[1]);
  else if (index >= 0 && shapes[index]) shapes[index] = ev.altKey ? resizeShape(shapes[index], d[0], d[1]) : moveShape(shapes[index], d[0], d[1]);
  chosen = index;
  syncDraw();
  renderDraw();
  focusChosen();
}

/** A handle: dragged to move its shape (by its grip, to resize a box), chosen by a press, and its keys. */
function shapeHandlers(h: HTMLElement, index: number): void {
  let from: Shape | PBox | null = null;
  let resizing = false;
  draggable(
    h,
    (dx, dy) => {
      if (from === null) from = index === -1 ? cropBox : (shapes[index] ?? null);
      if (from === null) return;
      if (index === -1) cropBox = resizing ? resizeBox(from as PBox, dx, dy) : moveBox(from as PBox, dx, dy);
      else shapes[index] = resizing ? resizeShape(from as Shape, dx, dy) : moveShape(from as Shape, dx, dy);
      chosen = index;
      const box = index === -1 ? cropBox : shapes[index];
      if (box && "w" in box) {
        h.style.left = box.x + "%";
        h.style.top = box.y + "%";
        h.style.width = box.w + "%";
        h.style.height = box.h + "%";
      }
    },
    () => {
      from = null;
      resizing = false;
      chosen = index;
      syncDraw();
      renderDraw();
      focusChosen();
    },
    (ev) => {
      resizing = (ev.target as HTMLElement).classList.contains("ed-grip");
      return tool !== null && !picturing;
    },
  );
  h.addEventListener("keydown", (ev) => drawKey(ev, index));
  h.addEventListener("focus", () => (chosen = index));
}

/** While a picture change is on its way the page takes no edit: everything but the top row is inert, and the buttons that start a change are off. */
function pictureBusy(on: boolean): void {
  picturing = on;
  if (closed === "") for (const id of ["ed-rail", "ed-props", "ed-strip", "ed-stage-wrap"]) $(id).toggleAttribute("inert", on);
  if (on) $("ed").setAttribute("aria-busy", "true");
  else $("ed").removeAttribute("aria-busy");
  $<HTMLButtonElement>("ed-publish").disabled = on || closed !== "";
  syncUndo();
  if (!on) {
    renderStrip();
    syncDraw();
  }
}

/** A picture's bytes, as a hidden part's pixels are destroyed and the drawings burned in: the new picture and its SHA-256, or the sentence why there is none. */
async function makePicture(st: M.Step, plan: NonNullable<ReturnType<typeof applyPlan>>, drawn: readonly Shape[], how: HideAs): Promise<{ blob: Blob; sha: string } | string> {
  // The picture as the server has it now, from the app's own checked route.
  let bytes: Uint8Array | null = null;
  try {
    const r = await fetch(srcOf(st), { credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    if (!r.ok) return PICTURE.unreadable;
    bytes = new Uint8Array(await r.arrayBuffer());
  } catch {
    return PICTURE.unreadable;
  }
  const type = sniffImage(bytes);
  if (type === null) return PICTURE.unreadable;
  let canvas: HTMLCanvasElement | null = null;
  let out: HTMLCanvasElement | null = null;
  try {
    // Decoded as stored, with no turn from any orientation note, so its size is the one the server recorded.
    const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), { imageOrientation: "none" });
    bytes = null;
    const W = bitmap.width;
    const H = bitmap.height;
    // A picture of another size than the step's is not the one the drawing was made on.
    if (W !== st.width || H !== st.height) {
      bitmap.close();
      return PICTURE.stale;
    }
    canvas = el("canvas");
    canvas.width = W;
    canvas.height = H;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    if (g === null) {
      bitmap.close();
      return PICTURE.unreadable;
    }
    g.drawImage(bitmap, 0, 0);
    bitmap.close();
    // Each part to hide first: its pixels replaced by averages of whole blocks of it, nothing of it kept.
    const block = blockSize(W, H);
    for (const s of drawn) {
      if (s.kind !== "hide") continue;
      const r = pixelBox(s, W, H);
      const part = g.getImageData(r.x, r.y, r.w, r.h);
      (how === "blur" ? blur : pixelate)(part.data, r.w, { x: 0, y: 0, w: r.w, h: r.h }, block);
      g.putImageData(part, r.x, r.y);
    }
    // Then the drawings, on top: highlights, rectangles, arrows.
    const line = lineWidth(W, H);
    for (const s of drawn) {
      if (s.kind !== "highlight") continue;
      const r = pixelBox(s, W, H);
      g.fillStyle = DRAW_HIGHLIGHT;
      g.fillRect(r.x, r.y, r.w, r.h);
    }
    g.strokeStyle = DRAW_RED;
    g.fillStyle = DRAW_RED;
    g.lineWidth = line;
    g.lineCap = "round";
    for (const s of drawn) {
      if (s.kind === "rect") {
        const r = pixelBox(s, W, H);
        g.strokeRect(r.x + line / 2, r.y + line / 2, Math.max(0, r.w - line), Math.max(0, r.h - line));
      } else if (s.kind === "arrow") {
        const x1 = (s.x1 / 100) * W;
        const y1 = (s.y1 / 100) * H;
        const x2 = (s.x2 / 100) * W;
        const y2 = (s.y2 / 100) * H;
        const tri = arrowHead(x1, y1, x2, y2, line);
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo((tri[1][0] + tri[2][0]) / 2, (tri[1][1] + tri[2][1]) / 2);
        g.stroke();
        g.beginPath();
        g.moveTo(tri[0][0], tri[0][1]);
        g.lineTo(tri[1][0], tri[1][1]);
        g.lineTo(tri[2][0], tri[2][1]);
        g.closePath();
        g.fill();
      }
    }
    // The crop: only its rectangle goes on.
    out = canvas;
    if (plan.crop !== null) {
      out = el("canvas");
      out.width = plan.crop.w;
      out.height = plan.crop.h;
      out.getContext("2d")?.drawImage(canvas, plan.crop.x, plan.crop.y, plan.crop.w, plan.crop.h, 0, 0, plan.crop.w, plan.crop.h);
      canvas.width = 0;
      canvas = null;
    }
    return await encodedOf(out, type);
  } catch {
    return PICTURE.unreadable;
  } finally {
    // Nothing of the old picture is kept: the canvases are emptied.
    if (canvas !== null) canvas.width = 0;
    if (out !== null) out.width = 0;
  }
}

/** A canvas as the picture's own type, then a JPEG more and more compressed, until it is within the limit; with its SHA-256. The sentence why not, when none fits. */
async function encodedOf(c: HTMLCanvasElement, type: "png" | "jpg"): Promise<{ blob: Blob; sha: string } | string> {
  let blob: Blob | null = null;
  for (const e of encodings(type)) {
    const b = await encode(c, e);
    if (firstFitting([b?.size ?? null], MAX_BYTES) === 0) {
      blob = b;
      break;
    }
  }
  if (blob === null) return PICTURE.tooBig;
  return { blob, sha: await sha256Of(new Uint8Array(await blob.arrayBuffer())) };
}

/** The lowercase hex SHA-256 of `bytes`. */
async function sha256Of(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let sha = "";
  for (const x of digest) sha += x.toString(16).padStart(2, "0");
  return sha;
}

/** One encoding of a canvas; a JPEG of a picture with clear parts is put on white first. Null when the browser makes none. */
function encode(c: HTMLCanvasElement, e: Encoding): Promise<Blob | null> {
  let src = c;
  if (e.type === "jpg") {
    src = el("canvas");
    src.width = c.width;
    src.height = c.height;
    const g = src.getContext("2d");
    if (g !== null) {
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, src.width, src.height);
      g.drawImage(c, 0, 0);
    }
  }
  return new Promise((resolve) => {
    src.toBlob(
      (b) => {
        if (src !== c) src.width = 0;
        resolve(b);
      },
      e.type === "png" ? "image/png" : "image/jpeg",
      e.quality,
    );
  });
}

/** A request of the picture routes: the picture's bytes as the body (Dash.api sends a Blob as it is), with a timeout of its own; never kept alive past the page. */
function sendPicture(method: "PUT" | "POST", path: string, blob: Blob): Promise<Answer> {
  return withTimeout(
    Dash.api(method, path, blob, { timeout: PICTURE_TIMEOUT_MS, terms: "hold" }).then(
      (res): Answer => ({ status: res.status, data: res.data, retryAfter: res.retryAfter }),
      (): Answer => ({ status: 0, data: null }),
    ),
    PICTURE_TIMEOUT_MS + 1000,
    { status: 0, data: null },
    (ms, then) => void window.setTimeout(then, ms),
  );
}

/** Apply (or Enter): the new picture made from what was drawn, sent as the step's picture, once the saves before it are done and only if the step's picture is still the one drawn on. */
function applyDraw(): void {
  const st = current();
  if (tool === null || st === null || saver === null || picturing || closed !== "") return;
  const plan = applyPlan(shapes, cropBox, st.width, st.height);
  if (plan === null) return;
  const drawn = shapes.slice();
  const how = hideAs;
  const at = { id: st.id, width: st.width, height: st.height, ...(st.picture !== undefined ? { picture: st.picture } : {}) };
  const version = picVersion.get(st.id);
  runPicture("replace", st.id, TOOL_IDS[tool], (s) => {
    // Looked up again once the saves are done: a step gone, or whose picture changed meanwhile, is not drawn on.
    const now = stepById(at.id);
    if (now === null || staleDrawing(at, now) || picVersion.get(at.id) !== version) return Promise.resolve(PICTURE.stale);
    return makePicture(now, plan, drawn, how).then((made) => (typeof made === "string" ? made : { method: "PUT" as const, path: `${tourPath}/steps/${at.id}/image${replaceQuery(s.revision(), made.sha, plan)}`, blob: made.blob }));
  });
}

/** What "Replace picture…" or "+ Add step" does with the file the author chose. */
let fileFor: "replace" | "add" = "replace";

/** Opens the browser's own file picker for a picture. */
function chooseFile(forWhat: "replace" | "add"): void {
  if (closed !== "" || picturing || goingBack || duplicating || current() === null || removeQ.isOpen() || publishQ?.isOpen()) return;
  if (forWhat === "add" && draft !== null && !canDuplicate(M.allSteps(draft).length)) return say($("ed-message"), PICTURE.tooManySteps);
  fileFor = forWhat;
  const input = $<HTMLInputElement>("ed-file");
  input.value = "";
  input.click();
}

/**
 * A file the author chose, made again by the browser: checked by its size and its own header before
 * anything decodes it, decoded with its orientation note applied, drawn on a canvas at that size and
 * encoded again (a PNG as a PNG, a JPEG as a JPEG at 0.92, then the size fallback), so the turn a
 * camera noted is applied and nothing else of the file (where it was taken, the device) is ever sent.
 */
async function remadeFile(file: File): Promise<{ blob: Blob; sha: string } | string> {
  if (file.size > MAX_BYTES) return PICTURE.fileTooBig;
  let bytes: Uint8Array | null = new Uint8Array(await file.arrayBuffer());
  const checked = fileCheck(file.size, bytes);
  if (!checked.ok) return checked.text;
  let canvas: HTMLCanvasElement | null = null;
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), { imageOrientation: "from-image" });
    bytes = null;
    if (bitmap.width > MAX_SIDE || bitmap.height > MAX_SIDE) {
      bitmap.close();
      return PICTURE.tooWide;
    }
    canvas = el("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    return await encodedOf(canvas, checked.type);
  } catch {
    return PICTURE.unreadable;
  } finally {
    if (canvas !== null) canvas.width = 0;
  }
}

/** The file chosen: made again by the browser (remadeFile), then sent as the step's picture or as a new step after it. */
function fileChosen(): void {
  const input = $<HTMLInputElement>("ed-file");
  const file = input.files?.[0];
  input.value = "";
  const st = current();
  const here = located();
  if (file === undefined || st === null || here === null) return;
  if (file.size > MAX_BYTES) return say($("ed-message"), PICTURE.fileTooBig);
  const forWhat = fileFor;
  const chapterId = here.chapter.id;
  const back = forWhat === "replace" ? "ed-replace" : "ed-add";
  runPicture(forWhat, st.id, back, (s) =>
    remadeFile(file).then((made) => {
      if (typeof made === "string") return made;
      return forWhat === "replace"
        ? { method: "PUT" as const, path: `${tourPath}/steps/${st.id}/image${replaceQuery(s.revision(), made.sha, null)}`, blob: made.blob }
        : { method: "POST" as const, path: `${tourPath}/chapters/${chapterId}/steps${addQuery(s.revision(), made.sha, st.id)}`, blob: made.blob };
    }),
  );
}

/** A held line shown by a picture change or a copy (not by the queue): taken away when the person is back and signed in. */
let heldAside = false;

/**
 * A picture change (src/editor/picture.ts, runPictureFlow): once every edit before it is saved, with the
 * queue held and the page taking no edit, at the revision those edits left; whatever happens, the queue
 * is released, the page takes edits again and the focus goes back to `focusId` (the tool or the button
 * that started it). Each answer leads to one action (pictureOutcome).
 */
function runPicture(kind: "replace" | "add", stepId: string, focusId: string, make: (s: Saver) => Promise<PictureAsk | string>): void {
  const s = saver;
  // Never while going back (its dialog is open and its request on its way): one of the two at a time.
  if (s === null || closed !== "" || picturing || goingBack) return;
  const n = draft === null ? 0 : M.stepNumber(draft, stepId);
  const chapterId = located()?.chapter.id ?? "";
  let focus = focusId;
  say($("ed-message"), PICTURE.making, true);
  void runPictureFlow({
    whenIdle: () => (saver === null || closed !== "" ? Promise.resolve("held") : whenIdle()),
    hold: (on) => s.hold(on),
    busy: (on) => pictureBusy(on),
    make: () => make(s),
    send: (ask) => sendPicture(ask.method, ask.path, ask.blob),
    say: (text) => say($("ed-message"), text),
    settle: async (res) => {
      const outcome = pictureOutcome(res, kind === "add" ? 201 : 200);
      if (outcome === "done" && (kind === "replace" ? pictureReplaced(s, res) : stepAdded(s, chapterId, res))) {
        if (kind === "add") focus = "";
        return;
      }
      if (outcome === "done" || outcome === "reread") return pictureReread(s);
      if (outcome === "conflict") return duplicateConflict(s, 0, conflictText([kind === "add" ? PICTURE.newStep : PICTURE.part + n]));
      if (outcome === "gone") s.close("gone");
      else if (outcome === "plan") {
        locked();
        s.close("plan");
      } else if (outcome === "ended") s.close("plan");
      else if (outcome === "signed_out") pictureHeld(TEXT.signedOut, TEXT.signIn, "/signin");
      else if (outcome === "terms") pictureHeld(TEXT.terms, TEXT.readThem, "/terms?next=%2Ftours");
      else say($("ed-message"), pictureMessage(outcome) ?? Dash.failure(res.status === 0 ? null : res));
    },
    done: () => {
      renderAll();
      // Back to what started it (a tool of the Draw group, or the button), or to the new step in the strip.
      if (focus !== "" && closed === "") $(focus).focus();
      else if (kind === "add") focusThumb(currentId);
    },
  });
}

/** The signed-out or terms line of a picture change or a copy: shown, and taken away once the person is back (resume). */
function pictureHeld(text: string, link: string, href: string): void {
  heldAside = true;
  heldLine(text, link, href);
}

/** The steps of an answer, checked by the model's own rules (as a chapter of the draft), or null. */
function checkedSteps(stepsOf: unknown, revision: unknown): { revision: number; steps: M.Step[] } | null {
  if (draft === null) return null;
  const checked = M.draftOf(tourId, { revision, title: draft.title, logo: draft.logo, logo_image: draft.logo_image, settings: draft.settings, chapters: [{ id: "ch_" + "0".repeat(24), title: "", steps: stepsOf }] });
  return checked === null ? null : { revision: checked.revision, steps: checked.chapters[0].steps };
}

/** A step's picture, made again from its address: its element and strip drawing let go (the old picture with them), fetched again under a new version. */
function freshPicture(id: string): void {
  picVersion.set(id, (picVersion.get(id) ?? 0) + 1);
  pictures.release(id);
  const t = thumbs.get(id);
  if (t) seen?.unobserve(t);
  thumbs.delete(id);
}

/** After the page's draft was replaced by one read again: every step whose picture changed is fetched again. */
function freshChangedPictures(before: M.Draft | null, after: M.Draft): void {
  if (before === null) return;
  const of = (d: M.Draft) => M.allSteps(d).map((x) => x.step);
  for (const id of changedPictures(of(before), of(after))) freshPicture(id);
}

/**
 * The queue's record of the server started again from the page's draft with `answered` as the server
 * has them, and `orders` (a chapter's list of steps) as the server has them, at `revision`; what waits
 * is kept.
 */
function restartQueue(s: Saver, revision: number, answered: readonly M.Step[], orders: readonly { chapterId: string; ids: string[] }[] = []): void {
  if (draft === null) return;
  const local = M.snapshotOf(draft);
  const values = new Map<string, unknown>();
  for (const [k, v] of local.values) {
    const b = s.base(k);
    values.set(k, b !== undefined ? copyOf(b) : v);
  }
  for (const st of answered) for (const f of M.STEP_FIELDS) values.set(`step:${st.id}.${f}`, copyOf(st[f]));
  for (const o of orders) values.set(`steps:${o.chapterId}`, [...o.ids]);
  const waiting = s.pending().map((w) => copyOf(w));
  s.reset({ revision, values, steps: local.steps, chapters: local.chapters });
  for (const w of waiting) s.add(w);
}

/** A replace answered: every step that took the new picture takes the server's fields, size and picture, and its picture is fetched again. False when the answer is not of its shape. */
function pictureReplaced(s: Saver, res: Answer): boolean {
  if (draft === null) return false;
  const data = res.data !== null && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
  const got = checkedSteps(data.steps, data.revision);
  if (got === null || got.steps.length === 0 || got.steps.some((x) => stepById(x.id) === null)) return false;
  const others: number[] = [];
  for (const fresh of got.steps) {
    const st = stepById(fresh.id) as M.Step;
    Object.assign(st, { width: fresh.width, height: fresh.height, click: fresh.click, spotlight: fresh.spotlight, notes: fresh.notes, card: fresh.card });
    if (fresh.picture !== undefined) st.picture = fresh.picture;
    if (Object.hasOwn(fresh, "recorded_click")) st.recorded_click = fresh.recorded_click;
    freshPicture(fresh.id);
    if (fresh.id !== got.steps[0].id) others.push(M.stepNumber(draft, fresh.id));
  }
  restartQueue(s, got.revision, got.steps);
  // A picture change cannot be undone: the history before it goes, as with a removal, and starts again from the draft as it is now.
  history.cut();
  shadowFrom(draft);
  syncUndo();
  published = false;
  everSaved = true;
  tool = null;
  shapes = [];
  cropBox = null;
  chosen = -1;
  drawStep = "";
  drawPanel = false;
  showState();
  say($("ed-message"), andThen(PICTURE.done, sharedText(others.sort((a, b) => a - b))), true);
  renderStage(true);
  return true;
}

/** A step added: its chapter as the server answered it joins the page (as a copy does), with its order in the queue's record, and the new step is shown. False when the answer is not of its shape. */
function stepAdded(s: Saver, chapterId: string, res: Answer): boolean {
  if (draft === null) return false;
  const data = res.data !== null && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
  const checked = M.draftOf(tourId, { revision: data.revision, title: draft.title, logo: draft.logo, logo_image: draft.logo_image, settings: draft.settings, chapters: [data.chapter] });
  const madeId = data.step !== null && typeof data.step === "object" ? (data.step as { id?: unknown }).id : undefined;
  const ch = chapterById(chapterId);
  const fresh = checked?.chapters[0];
  const made = fresh?.steps.find((x) => x.id === madeId);
  if (checked === null || ch === null || fresh === undefined || fresh.id !== chapterId || made === undefined) return false;
  const byId = new Map(ch.steps.map((x) => [x.id, x]));
  if (!fresh.steps.every((x) => x.id === made.id || byId.has(x.id)) || fresh.steps.length !== ch.steps.length + 1) return false;
  ch.steps = fresh.steps.map((x) => byId.get(x.id) ?? x);
  restartQueue(s, checked.revision, [made], [{ chapterId, ids: fresh.steps.map((x) => x.id) }]);
  currentId = made.id;
  published = false;
  everSaved = true;
  showState();
  const cut = historyFrom(draft);
  say($("ed-message"), andThen(PICTURE.added, cut), true);
  return true;
}

/**
 * No answer, or one the page cannot use: the draft is read again and shown (with writes waiting, they
 * are put back on it, as for a copy), the steps whose picture changed fetched again, and the page says
 * to look. The history goes either way: what the server holds now is not known to it.
 */
async function pictureReread(s: Saver): Promise<void> {
  history.cut();
  const got = await readForQueue();
  if (got === null || "hold" in got || lastRead === null) {
    if (draft !== null) shadowFrom(draft);
    syncUndo();
    say($("ed-message"), Dash.failure(null));
    return;
  }
  const before = draft;
  if (s.pending().length === 0 && typing.size === 0) {
    s.reset(got);
    draft = copyOf(lastRead);
  } else draft = rebuildAfterResolve(draft, lastRead, s.pending(), [...typing.values()], currentId).draft;
  freshChangedPictures(before, draft);
  if (!M.allSteps(draft).some((x) => x.step.id === currentId)) currentId = M.allSteps(draft)[0]?.step.id ?? "";
  shadowFrom(draft);
  syncUndo();
  if (tool !== null) endDraw(false);
  say($("ed-message"), PICTURE.unsure);
  renderStage(true);
}

// ---- Preview ----------------------------------------------------------------------------------------

/**
 * Preview (card W1c): the draft as a viewer will see it once published, drawn by the real player on
 * the app's own preview page (src/draft-view.ts), in a tab of its own so this page keeps its state.
 * The tab is opened at once, inside the click (a blocked one is said at once), and sent to the
 * preview once every edit is saved; in read-only nothing waits, so what was saved opens at once; a
 * gone tour has nothing to show (the button is off). Each case: src/editor/decide.ts, previewDecision.
 */
function openPreview(): void {
  if (draft === null) return;
  const win = window.open("", "_blank");
  const go = (stage: "click" | "saved" | "held") => {
    const d = previewDecision({ stage, closed, win: win === null ? null : { closed: win.closed } });
    if (d.action === "say") return say($("ed-message"), d.text);
    if (d.action === "close") {
      win?.close();
      if (d.text !== "") say($("ed-message"), d.text);
      return;
    }
    if (d.action === "open" && win !== null) {
      try {
        win.opener = null;
      } catch {
        // A tab that cannot be told to forget this page is still sent on.
      }
      win.location.replace(`/tours/${tourId}/preview`);
      return;
    }
    if (d.action === "wait") {
      flushAll();
      void whenIdle().then((got) => go(got === "held" ? "held" : "saved"));
    }
  };
  go("click");
}

// ---- The list of changes in the Publish dialog ---------------------------------------------------------

/**
 * "Publish changes": every edit is saved first, then the list of changes (GET .../changes) is read,
 * and the dialog opens with it already in place (no jump), as part of its description. A read that
 * fails or takes too long shows nothing and never stops publishing; a published tour with nothing
 * changed shows one line and Publish is off (it would do nothing); a tour never published shows the
 * Tours page's words as a line (src/editor/decide.ts, changesView).
 */
function openPublish(): void {
  if (removeQ.isOpen() || publishQ?.isOpen() || closed !== "" || duplicating || picturing) return;
  const button = $<HTMLButtonElement>("ed-publish");
  if (button.getAttribute("aria-busy") === "true") return;
  const mine = ++changesRun;
  // Working, with the buttons' own busy look, until the dialog opens.
  button.setAttribute("aria-busy", "true");
  button.disabled = true;
  flushAll();
  const show = (view: ReturnType<typeof changesView>, prev: PreviousView) => {
    button.removeAttribute("aria-busy");
    button.disabled = closed !== "";
    if (mine !== changesRun || closed !== "" || removeQ.isOpen() || publishQ?.isOpen() || gobackQ?.isOpen()) return;
    const list = $("publish-list");
    const line = $("publish-line");
    list.replaceChildren(...(view.kind === "list" ? view.lines.map((t) => el("li", "", t)) : []));
    list.hidden = view.kind !== "list";
    say(line, view.kind === "line" ? view.text : "");
    // Card W5: the mockup's line for a published tour, and the way back while a previous version is kept.
    showPrevious(prev);
    $<HTMLButtonElement>("publish-go").disabled = !view.canPublish;
    publishQ?.open({ focus: "publish-go", fallback: "ed-publish" });
  };
  void whenIdle().then((got) => {
    if (got === "held") return show({ kind: "none", canPublish: true }, previousView(null));
    return withTimeout(api("GET", `${tourPath}/changes`), CHANGES_MS, { status: 0, data: null }, (ms, then) => void window.setTimeout(then, ms)).then((res) => show(changesView(res), previousView(res)));
  });
}

/** How long the list of changes is waited for before the dialog opens without it, in milliseconds. */
const CHANGES_MS = 4000;

/** POST .../publish until it is no longer in progress, as the Tours page drives it; the last answer, or null once cancelled. */
function runPublish(alive: () => boolean): Promise<Answer | null> {
  let rounds = 0;
  const next = (body?: unknown): Promise<Answer | null> => {
    rounds++;
    return api("POST", `${tourPath}/publish`, body).then((res) => {
      if (!alive()) return null;
      if (res.status !== 202 || rounds >= MAX_ROUNDS) return res;
      const id = res.data !== null && typeof res.data === "object" ? (res.data as { publish_id?: unknown }).publish_id : null;
      return typeof id === "string" ? next({ publish_id: id }) : res;
    });
  };
  return next(undefined);
}

function publishProblem(res: Answer): string {
  if (res.status === 401) return TEXT.signedOut;
  if (res.status === 400 && Dash.errorOf(res) === "empty_tour") return TEXT.emptyTour;
  if (res.status === 402) return TEXT.ended;
  return Dash.failure(res.status === 0 ? null : res);
}

function publishBusy(on: boolean): void {
  const go = $<HTMLButtonElement>("publish-go");
  go.disabled = on;
  $<HTMLButtonElement>("publish-back").disabled = on || previousBack === null;
  go.textContent = on ? TEXT.publishing : (go.dataset.label ?? go.textContent);
  if (on) go.setAttribute("aria-busy", "true");
  else go.removeAttribute("aria-busy");
}

/** "Publish changes" (src/editor/rules.ts, publisher): waits for the saves, publishes, and can be cancelled at any moment. */
const publish = publisher(
  { busy: publishBusy, say: (t) => publishQ?.say(t), close: () => publishQ?.close(true) },
  {
    whenIdle,
    hold: (on) => saver?.hold(on),
    run: (alive) => runPublish(alive).then((res) => (res === null ? null : { ok: res.status === 200, problem: res.status === 200 ? "" : publishProblem(res) })),
    heldText: () => (closed === "gone" ? TEXT.gone : TEXT.notSaved),
    done: () => {
      published = !(saver?.busy() ?? false);
      everSaved = false;
      showState();
    },
  },
);

// ---- Going back to the previous version (card W5) ------------------------------------------------

let gobackQ: Question | null = null;
/** The confirmation of "Remove the previous version now". */
let dropQ: Question | null = null;
/** The previous version the Publish dialog last offered, or null. */
let previousBack: { version: string; until: number } | null = null;
let goingBack = false;

function showPrevious(prev: PreviousView): void {
  previousBack = prev.back;
  $("publish-hint").hidden = !prev.hint;
  $("publish-back-line").hidden = prev.back === null;
  // Hidden is also off, so the dialog's Tab order never lands on it.
  $<HTMLButtonElement>("publish-back").disabled = prev.back === null;
}

/** A date as the page writes it: "31 December 2026", in the browser's language. */
function dayOf(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

/** "Go back to the previous version": the Publish dialog gives way to the confirmation, which says what will happen. */
function askGoBack(): void {
  // Never while a picture change is on its way (it holds the queue and the page): one of the two at a time.
  if (previousBack === null || publish.phase() !== "" || closed !== "" || picturing) return;
  const until = previousBack.until;
  publish.cancel();
  $("goback-text").textContent = goBackText(dayOf(until));
  gobackQ?.open({ focus: "goback-go", fallback: "ed-publish" });
}

function goBackBusy(on: boolean, button: "goback-go" | "dropprev-go"): void {
  goingBack = on;
  for (const id of ["goback-go", "goback-remove", "goback-keep", "dropprev-go", "dropprev-keep"]) $<HTMLButtonElement>(id).disabled = on;
  const b = $<HTMLButtonElement>(button);
  if (on) {
    b.dataset.label = b.textContent ?? "";
    if (button === "goback-go") b.textContent = GO_BACK.checking;
    b.setAttribute("aria-busy", "true");
  } else {
    if (b.dataset.label !== undefined) b.textContent = b.dataset.label;
    b.removeAttribute("aria-busy");
  }
}

/** The page's sentence for a refusal: its own, or the shared failure line. */
function goBackProblem(o: ReturnType<typeof goBackOutcome>, res: Answer): string {
  if (o === "terms") return TEXT.terms;
  return goBackMessage(o) ?? Dash.failure(res.status === 0 ? null : res);
}

/** Sends a request again while it answers 202, waiting longer each time (src/editor/decide.ts, pollUntilDone). */
function poll(send: () => Promise<Answer>): Promise<Answer | null> {
  return pollUntilDone(send, (ms) => new Promise<void>((done) => void window.setTimeout(done, ms)));
}

/** "Go back": POST .../go-back while the server checks the pictures, then says how it went. */
function goBack(): void {
  const back = previousBack;
  if (back === null || goingBack) return;
  goBackBusy(true, "goback-go");
  void poll(() => api("POST", `${tourPath}/go-back`, { version: back.version })).then((res) => {
    goBackBusy(false, "goback-go");
    if (res === null) return gobackQ?.say(GO_BACK.stillWorking);
    const o = goBackOutcome(res);
    if (o !== "done") return gobackQ?.say(goBackProblem(o, res));
    previousBack = null;
    gobackQ?.close(true);
    // The draft was not touched: what it holds beyond the version now live is not published.
    published = false;
    showState();
    say($("ed-message"), GO_BACK.done, true);
  });
}

/** "Remove the previous version now": the confirmation takes the place of the go-back dialog. */
function askRemovePrevious(): void {
  if (goingBack) return;
  gobackQ?.close(false);
  dropQ?.open({ focus: "dropprev-keep", fallback: "ed-publish" });
}

/** Removes it, sending again while pictures are left to delete; a removal whose pictures could not all be deleted yet counts as done. */
function removePrevious(): void {
  if (goingBack) return;
  goBackBusy(true, "dropprev-go");
  void poll(() => api("DELETE", `${tourPath}/previous`)).then((res) => {
    goBackBusy(false, "dropprev-go");
    if (res === null) return dropQ?.say(GO_BACK.stillWorking);
    const o = removeOutcome(res);
    if (o !== "done" && o !== "more") return dropQ?.say(o === "terms" ? TEXT.terms : o === "signed_out" ? TEXT.signedOut : o === "gone_tour" ? TEXT.gone : Dash.failure(res.status === 0 ? null : res));
    previousBack = null;
    dropQ?.close(true);
    say($("ed-message"), GO_BACK.removed, true);
  });
}

// ---- Wiring ---------------------------------------------------------------------------------------

function wire(): void {
  removeQ = Dash.question({ backdrop: "remove-dialog", box: "remove-box", role: "alertdialog", title: "remove-title", message: "remove-message", behind: BEHIND, buttons: ["remove-keep", "remove-go"] });
  publishQ = Dash.question({ backdrop: "publish-dialog", box: "publish-box", role: "dialog", title: "publish-title", message: "publish-message", behind: BEHIND, buttons: ["publish-back", "publish-keep", "publish-go"], beforeDismiss: () => (publish.cancel(), false) });
  $("publish-go").dataset.label = $("publish-go").textContent ?? "";
  // Card W5: the way back, in the Publish dialog, and its confirmation.
  gobackQ = Dash.question({ backdrop: "goback-dialog", box: "goback-box", role: "alertdialog", title: "goback-title", message: "goback-message", behind: BEHIND, buttons: ["goback-remove", "goback-keep", "goback-go"], beforeDismiss: () => !goingBack });
  $("publish-back").addEventListener("click", askGoBack);
  $("goback-keep").addEventListener("click", () => gobackQ?.dismiss());
  $("goback-go").addEventListener("click", goBack);
  $("goback-remove").addEventListener("click", askRemovePrevious);
  dropQ = Dash.question({ backdrop: "dropprev-dialog", box: "dropprev-box", role: "alertdialog", title: "dropprev-title", message: "dropprev-message", behind: BEHIND, buttons: ["dropprev-keep", "dropprev-go"], beforeDismiss: () => !goingBack });
  $("dropprev-keep").addEventListener("click", () => dropQ?.dismiss());
  $("dropprev-go").addEventListener("click", removePrevious);
  $("remove-keep").addEventListener("click", () => removeQ.dismiss());
  $("remove-go").addEventListener("click", removeStep);
  $("publish-keep").addEventListener("click", () => publish.cancel());
  $("publish-go").addEventListener("click", () => publish.start());
  $("ed-publish").addEventListener("click", openPublish);
  $("ed-retry").addEventListener("click", () => void resume(true));
  $("ed-remove").addEventListener("click", askRemove);
  $("ed-copy").addEventListener("click", copyToAll);
  $("ed-duplicate").addEventListener("click", duplicateStep);
  $("ed-preview").addEventListener("click", openPreview);
  $("ed-undo").addEventListener("click", () => undoRedo("undo"));
  $("ed-redo").addEventListener("click", () => undoRedo("redo"));
  // Ctrl+Z (Cmd+Z) undoes, Ctrl+Shift+Z (Cmd+Shift+Z) or Ctrl+Y redoes, anywhere on the page; in a
  // field that types text only until it is typed in, from when the browser's own undo of the typing
  // goes first (src/editor/decide.ts, keyDecision). Listened to first (capturing), since a part typed
  // on in place keeps its keys to itself.
  document.addEventListener("focusin", () => (typedSinceFocus = false), true);
  document.addEventListener("input", (ev) => {
    if (typesText(ev.target as HTMLElement | null)) typedSinceFocus = true;
  }, true);
  document.addEventListener("keydown", (ev) => {
    const which = keyDecision(ev, { typesText: typesText(document.activeElement as HTMLElement | null), typedSinceFocus });
    if (which === null || removeQ.isOpen() || publishQ?.isOpen()) return;
    ev.preventDefault();
    ev.stopPropagation();
    undoRedo(which);
  }, true);

  // The rail: each tool is an action (Select ends any typing).
  $("tool-select").addEventListener("click", () => {
    const a = document.activeElement as HTMLElement | null;
    if (a && a.isContentEditable) a.blur();
  });
  $("tool-card").addEventListener("click", focusCard);
  $("tool-spot").addEventListener("click", addSpotlight);
  $("tool-text").addEventListener("click", () => addNote("text"));
  $("tool-bubble").addEventListener("click", () => addNote("bubble"));
  // The Draw group (card W3): each tool is a mode, pressed while chosen; chosen by keyboard it draws a shape at once.
  stepHint = hint().textContent ?? "";
  for (const t of Object.keys(TOOL_IDS) as Tool[]) {
    const b = $(TOOL_IDS[t]);
    b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", (ev) => chooseTool(t, (ev as MouseEvent).detail === 0));
  }
  select("f-hide").addEventListener("change", () => {
    hideAs = select("f-hide").value === "blur" ? "blur" : "pixelate";
  });
  $("draw-apply").addEventListener("click", applyDraw);
  $("draw-cancel").addEventListener("click", () => endDraw());
  $("ed-replace").addEventListener("click", () => chooseFile("replace"));
  $("ed-add").addEventListener("click", () => chooseFile("add"));
  $("ed-file").addEventListener("change", fileChosen);
  // Esc leaves the Draw group from anywhere on the page but a field or a dialog.
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || tool === null || picturing || removeQ.isOpen() || publishQ?.isOpen()) return;
    const a = document.activeElement as HTMLElement | null;
    if (a !== null && (a.tagName === "SELECT" || typesText(a))) return;
    endDraw();
  });

  // The tabs, with the arrow keys, Home and End between them.
  const tabs = [$("tab-step"), $("tab-tour")];
  const show = (which: "step" | "tour", focus: boolean) => {
    tab = which;
    // A tab chosen while a tool of the Draw group is: its panel steps aside (the tool and what was drawn stay).
    drawPanel = false;
    $("panel-draw").hidden = true;
    tabs.forEach((t) => {
      const on = t.id === "tab-" + which;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    $("panel-step").hidden = which !== "step";
    $("panel-tour").hidden = which !== "tour";
    if (focus) $("tab-" + which).focus();
  };
  showTab = show;
  tabs.forEach((t) => {
    t.addEventListener("click", () => show(t.id === "tab-step" ? "step" : "tour", false));
    t.addEventListener("keydown", (ev) => {
      const to = ev.key === "Home" ? "step" : ev.key === "End" ? "tour" : ev.key === "ArrowLeft" || ev.key === "ArrowRight" ? (tab === "step" ? "tour" : "step") : null;
      if (to === null) return;
      ev.preventDefault();
      show(to, true);
    });
  });

  // This step.
  select("f-points").addEventListener("change", () => {
    const st = current();
    if (st === null || st.card === null) return;
    const c = M.cardWith(st.card, st.click, { anchor: select("f-points").value as M.Card["anchor"] });
    if (c === null) return;
    editCard(st, { anchor: c.anchor, point: c.point });
    refresh();
  });
  select("f-side").addEventListener("change", () => {
    const st = current();
    if (st === null || st.card === null) return;
    editCard(st, { placement: select("f-side").value as M.Card["placement"] });
    placeCard();
  });
  select("f-pulse").addEventListener("change", () => {
    const st = current();
    if (st === null) return;
    if (select("f-pulse").value === "recorded") {
      const rec = st.recorded_click;
      if (rec === undefined || rec === null) return renderStepPanel();
      editStep(st, { click: rec });
    } else if (st.click === null) editStep(st, { click: { x: 50, y: 50 } });
    refresh();
    renderStepPanel();
    if (select("f-pulse").value === "picked") parts?.ring.focus();
  });
  select("f-zoom").addEventListener("change", () => {
    const st = current();
    const v = select("f-zoom").value;
    if (st !== null) editStep(st, { zoom: v === "follow" ? null : v === "on" });
    refresh();
  });
  input("f-anywhere").addEventListener("change", () => {
    const st = current();
    if (st !== null) editStep(st, { advance: input("f-anywhere").checked ? "anywhere" : "hotspot" });
  });

  // The tour.
  const theme = (c: Partial<M.Theme>, typed = false) => {
    if (draft === null) return;
    draft.settings.theme = { ...draft.settings.theme, ...c };
    change({ kind: "settings" }, { theme: c }, { typed });
    renderTourPanel();
    refresh();
  };
  select("f-style").addEventListener("change", () => {
    theme({ card_style: select("f-style").value as M.Theme["card_style"] });
    renderStage(true);
  });
  document.querySelectorAll<HTMLButtonElement>(".swatches .sw").forEach((b) => {
    const c = M.colourOf(b.dataset.colour ?? "");
    if (c !== null) b.style.background = c;
    b.addEventListener("click", () => {
      if (c !== null) theme({ accent: c });
    });
  });
  limitInput(input("f-accent"), 7, (v) => {
    const c = M.colourOf(v);
    if (c === null) return input("f-accent").setAttribute("aria-invalid", "true");
    input("f-accent").removeAttribute("aria-invalid");
    theme({ accent: c }, true);
  });
  select("f-hotspot").addEventListener("change", () => theme({ hotspot: select("f-hotspot").value as M.Theme["hotspot"] }));
  select("f-backdrop").addEventListener("change", () => {
    const pick = select("f-backdrop").value === "pick";
    theme({ backdrop: pick ? (M.colourOf(input("f-backdrop-colour").value) ?? "#131518") : "auto" });
    if (pick) input("f-backdrop-colour").focus();
  });
  input("f-backdrop-colour").addEventListener("input", () => {
    const c = M.colourOf(input("f-backdrop-colour").value);
    if (c !== null) theme({ backdrop: c }, true);
  });
  input("f-bar").addEventListener("change", () => theme({ progress_bar: input("f-bar").checked }));
  input("f-soft").addEventListener("change", () => theme({ spotlight_soft: input("f-soft").checked }));
  const zoomSet = (c: Partial<M.Settings["zoom"]>, typed = false) => {
    if (draft === null) return;
    draft.settings.zoom = { ...draft.settings.zoom, ...c };
    change({ kind: "settings" }, { zoom: c }, { typed });
    refresh();
  };
  input("f-zoom-on").addEventListener("change", () => zoomSet({ enabled: input("f-zoom-on").checked }));
  input("f-amount").addEventListener("input", () => {
    const v = M.within(Number(input("f-amount").value), 105, 140);
    $("f-amount-v").textContent = v + "%";
    zoomSet({ percent: v }, true);
  });
  input("f-darken").addEventListener("input", () => {
    const v = M.within(Number(input("f-darken").value), 10, 90);
    $("f-darken-v").textContent = v + "%";
    editSettings({ spotlight_dim: v }, true);
    refresh();
  });
  input("f-cover").addEventListener("change", () => {
    if (draft === null) return;
    editSettings({ cover: input("f-cover").checked ? (draft.settings.cover ?? M.newCover(draft.title, draft.logo)) : null });
  });
  const cta = () => {
    const url = input("f-cta-url").value.trim();
    const v = M.ctaFrom(input("f-cta-label").value, input("f-cta-url").value);
    const bad = v === undefined && url !== "" && url !== "https://" && M.safeUrl(url) === null;
    input("f-cta-url").toggleAttribute("aria-invalid", bad);
    $("f-cta-hint").hidden = !bad;
    if (v !== undefined) {
      editSettings({ cta: v }, true);
      refresh();
    }
  };
  limitInput(input("f-cta-label"), L.buttonLabel, cta);
  limitInput(input("f-cta-url"), L.link, cta);
  limitInput(input("f-end-text"), L.endText, (v) => {
    if (draft !== null) editSettings({ end: M.endWith(draft.settings.end, { text: v }) }, true);
  });
  input("f-replay").addEventListener("change", () => {
    if (draft !== null) editSettings({ end: M.endWith(draft.settings.end, { replay: input("f-replay").checked }) });
  });
  input("f-autoplay").addEventListener("change", () => {
    if (draft !== null) editSettings({ autoplay: { ...draft.settings.autoplay, enabled: input("f-autoplay").checked } });
  });

  // Leaving with a change not yet saved asks first (the browser's own question); hiding the tab
  // or leaving it sends what is being typed at once, kept alive past the page where it can be.
  window.addEventListener("beforeunload", (ev) => {
    flushAll();
    if (saver !== null && saver.busy()) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      leaving = true;
      flushAll();
    } else {
      keepBudget = KEEPALIVE_BUDGET;
      leaving = false;
      void resume();
    }
  });
  // As the page is left: what is typed joins the queue, and every request that goes out from now
  // on is sent with keepalive while the byte budget lasts. The queue sends one write at a time, so
  // that is the write in flight's retry or the next one waiting; the browser's own question covers
  // the rest, and nothing is sent twice.
  window.addEventListener("pagehide", () => {
    leaving = true;
    keepBudget = KEEPALIVE_BUDGET;
    flushAll();
  });
  window.addEventListener("focus", () => void resume());
  let resize = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(resize);
    resize = window.setTimeout(() => {
      fitTop();
      renderStage();
    }, 120);
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => refresh());
}

/** The editor fills the window under the dashboard's top bar. */
function fitTop(): void {
  // Everything above the editor: the top bar and the message line's kept room.
  const top = $("ed").getBoundingClientRect().top + window.scrollY;
  $("ed").style.setProperty("--ed-top", Math.max(64, Math.round(top)) + "px");
}

if (tourId === "") say($("ed-message"), TEXT.gone);
else
  Dash.start((w) => {
    who = { accountId: w.accountId, workspaceId: w.workspaceId };
    wire();
    return open();
  });
