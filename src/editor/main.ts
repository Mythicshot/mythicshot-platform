// The tour editor's script (Plan 18, W1), served as /dash/editor.js after the dashboard's shared
// script, on the page src/dash/editor.ts serves. It reads the tour's id from the address, the
// draft from GET /api/v1/tours/{id}/draft, and draws the current step with the player's own
// drawing (src/player/draw.ts) and stage rules, with handles to move the pulse, the spotlight, the
// card's spot and the notes by pointer or keyboard, and the card's words typed on the card itself.
// Every change goes to the draft through one queue (src/editor/queue.ts): one write at a time,
// later edits merged, the revision chained. A conflict reads the draft again and says so; a failed
// save keeps everything on screen and tries again. "Publish changes" uses the existing publish.
//
// Every request goes through Dash.api (the session, and the anti-forgery header on a change), to
// this tour's own paths only. Every value from the draft reaches the page through textContent or
// an attribute set as a value; nothing is parsed as markup. Pictures are only the draft's own
// addresses, which src/editor/model.ts checks are exactly the app's route for each step.
import { TourCore, boxOf, cardClassName, cardInfoOf, clickOf, el, holeLook, noteElements, onAccent, placeNotch, rgb, stepCardKids, type Avoid, type CardInfo } from "../player/draw.ts";
import { createSaver, type Saver, type Target, type Write } from "./queue.ts";
import * as M from "./model.ts";
import { TEXT, chapterItem, say, stepOfText, thumbItem } from "./view.ts";

type DashAnswer = { status: number; data: unknown; retryAfter: string | null };
type Question = { open(o: Record<string, unknown>): boolean; close(refocus: boolean): void; dismiss(): void; say(text: string): void; busy(on: boolean, button?: string, label?: string): void; isOpen(): boolean; isWorking(): boolean };
declare const Dash: {
  api(method: string, path: string, body?: unknown): Promise<DashAnswer>;
  start(page: (who: unknown) => unknown): void;
  failure(res: unknown): string;
  errorOf(res: unknown): string;
  signedOut(): void;
  question(o: Record<string, unknown>): Question;
};

const TOUR_PATH = /^\/tours\/(tour_[0-9a-f]{24})\/edit$/;
/** How long typing waits before it is saved, in milliseconds. */
const TYPE_MS = 600;
/** How far an arrow key moves a mark, in percent of the picture; with Shift, BIG. */
const NUDGE = 0.5;
const BIG = 5;
/** How far a pointer moves before a press becomes a drag, in pixels. */
const DRAG_PX = 4;
/** The darkening a spotlight gets when the tour had none, as the player's own default. */
const DEFAULT_DIM = 60;
const MAX_NOTES = 20;
/** A publish is driven by at most this many requests, as on the Tours page. */
const MAX_ROUNDS = 1000;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const select = (id: string) => $<HTMLSelectElement>(id);

const match = TOUR_PATH.exec(location.pathname);
const tourId = match ? match[1] : "";
const tourPath = `/api/v1/tours/${tourId}`;

let draft: M.Draft | null = null;
let currentId = "";
let saver: Saver | null = null;
let stopped: "" | "conflict" | "gone" | "plan" | "signed_out" | "refused" = "";
let everSaved = false;
let published = false;
let publishing = false;
let tab: "step" | "tour" = "step";
/** Edits being typed, by the key of what they change: saved once typing pauses. */
const typing = new Map<string, { target: Target; body: Record<string, unknown>; timer: number }>();
/** The hint over the picture: one element of the page, moved into each step's frame as it is drawn. */
let hintEl: HTMLElement | null = null;
const hint = () => (hintEl ??= $("ed-hint"));
/** Resolved when the queue is next idle. */
let idleWaiters: (() => void)[] = [];

// ---- Reading the draft -----------------------------------------------------------------

function load(first: boolean): Promise<void> {
  return Promise.all([Dash.api("GET", `${tourPath}/draft`), first ? Dash.api("GET", "/api/v1/tours") : Promise.resolve(null)]).then(
    ([res, list]) => {
      if (res.status === 401) return Dash.signedOut();
      if (res.status === 402 && Dash.errorOf(res) === "editor_not_in_plan") return locked();
      if (res.status === 404) return fail(TEXT.gone);
      const d = res.status === 200 ? M.draftOf(tourId, res.data) : null;
      if (d === null) return fail(Dash.failure(res));
      draft = d;
      if (list !== null) published = isPublished(list);
      const all = M.allSteps(d);
      if (!all.some((s) => s.step.id === currentId)) currentId = all.length > 0 ? all[0].step.id : "";
      if (saver === null) saver = createSaver(tourId, d.revision, hooks);
      else saver.reset(d.revision);
      stopped = "";
      $("ed").hidden = false;
      fitTop();
      renderAll();
      showState();
    },
    () => fail(Dash.failure(null)),
  );
}

/** Whether the tours list says this tour is published with nothing waiting. */
function isPublished(list: DashAnswer): boolean {
  const d = list.data as { tours?: unknown } | null;
  if (list.status !== 200 || d === null || typeof d !== "object" || !Array.isArray(d.tours)) return false;
  const t = (d.tours as Record<string, unknown>[]).find((x) => x !== null && typeof x === "object" && x.id === tourId);
  return !!t && t.status === "published" && t.unpublished_changes !== true;
}

function fail(text: string): void {
  say($("ed-message"), text);
}

/** A workspace without a paid plan: the lock line with the way to the plans, and no editor. */
function locked(): void {
  $("ed").hidden = true;
  $("ed-locked").hidden = false;
}

// ---- Saving ------------------------------------------------------------------------------

const hooks = {
  send: (r: { method: string; path: string; body: Record<string, unknown> }) =>
    Dash.api(r.method, r.path, r.body).then(
      (res) => ({ status: res.status, data: res.data }),
      () => ({ status: 0, data: null }),
    ),
  wait: (ms: number, then: () => void) => void window.setTimeout(then, ms),
  saved: () => {
    everSaved = true;
    published = false;
    // A message about an earlier change goes once a later one is saved.
    say($("ed-message"), "");
  },
  stopped: (why: Exclude<typeof stopped, "">, _w: Write, a: { status: number; data: unknown }) => {
    stopped = why;
    if (why === "conflict") {
      everSaved = false;
      dropTyping();
      say($("ed-message"), TEXT.changed);
      void load(false);
    } else if (why === "gone") {
      say($("ed-message"), TEXT.gone);
    } else if (why === "plan") {
      if (Dash.errorOf(a) === "editor_not_in_plan") locked();
      else say($("ed-message"), TEXT.ended);
    } else if (why === "signed_out") {
      Dash.signedOut();
    } else {
      dropTyping();
      say($("ed-message"), Dash.failure(a));
      void load(false);
    }
    showState();
  },
  state: () => {
    // After the hooks above, so the line knows why the queue stopped.
    void Promise.resolve().then(showState);
    // A publish waiting for the saves goes on once they are done, or stopped (it then says so).
    if (saver !== null && (!saver.busy() || saver.state() === "stopped")) {
      const w = idleWaiters;
      idleWaiters = [];
      w.forEach((f) => f());
    }
  },
};

/** The saved/saving line under the tour's name, and Try again while the saves stopped for failures. */
function showState(): void {
  const line = $("ed-state");
  const retry = $("ed-retry");
  retry.hidden = true;
  line.classList.remove("bad");
  const st = saver?.state() ?? "idle";
  let text = "";
  if (typing.size > 0 || st === "saving") text = TEXT.saving;
  else if (st === "retrying") text = TEXT.retrying;
  else if (st === "stopped" && stopped === "") {
    text = TEXT.notSaved;
    line.classList.add("bad");
    retry.textContent = TEXT.tryAgain;
    retry.hidden = false;
  } else if (st === "idle" && published) text = TEXT.published;
  else if (st === "idle" && everSaved) text = TEXT.saved;
  line.textContent = text;
}

function keyOf(t: Target): string {
  return t.kind === "step" ? `step:${t.stepId}` : t.kind === "steps" ? `steps:${t.chapterId}` : "settings";
}

/** Sends a change now (merged into what waits), or once typing pauses. */
function change(target: Target, body: Record<string, unknown>, typed = false): void {
  if (saver === null || stopped === "gone" || stopped === "plan") return;
  published = false;
  const key = keyOf(target);
  const held = typing.get(key);
  if (typed) {
    if (held) window.clearTimeout(held.timer);
    const merged = { ...(held?.body ?? {}), ...body };
    typing.set(key, { target, body: merged, timer: window.setTimeout(() => flush(key), TYPE_MS) });
    showState();
    return;
  }
  if (held) {
    window.clearTimeout(held.timer);
    typing.delete(key);
    body = { ...held.body, ...body };
  }
  saver.add({ target, body });
  showState();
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

function dropTyping(): void {
  typing.forEach((t) => window.clearTimeout(t.timer));
  typing.clear();
}

type StepChange = Partial<Pick<M.Step, "click" | "spotlight" | "notes" | "card" | "advance" | "zoom">>;

function editStep(st: M.Step, c: StepChange, typed = false): void {
  Object.assign(st, c);
  change({ kind: "step", stepId: st.id }, { ...c }, typed);
}

function editSettings(c: Partial<M.Settings>, typed = false): void {
  if (draft === null) return;
  Object.assign(draft.settings, c);
  change({ kind: "settings" }, { ...c }, typed);
}

function setSteps(ch: M.Chapter, steps: M.Step[]): void {
  const known = ch.steps.map((s) => s.id);
  ch.steps = steps;
  change({ kind: "steps", chapterId: ch.id }, { steps: steps.map((s) => s.id), known });
}

/** Resolves once nothing is waiting or in flight (or the queue stopped). */
function whenIdle(): Promise<void> {
  flushAll();
  if (saver === null || !saver.busy() || saver.state() === "stopped") return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

// ---- The current step ----------------------------------------------------------------------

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

// ---- Drawing --------------------------------------------------------------------------------

function renderAll(): void {
  if (draft === null) return;
  $("ed-name").textContent = draft.title;
  renderStrip();
  renderStepPanel();
  renderTourPanel();
  renderStage();
}

/** The stage's parts for the current step, kept to move them while dragging without drawing again. */
let parts: {
  root: HTMLElement;
  stage: HTMLElement;
  card: HTMLElement;
  ring: HTMLButtonElement;
  spot: HTMLButtonElement;
  aim: HTMLButtonElement;
  hole: HTMLElement;
  dim: HTMLElement;
  size: { w: number; h: number };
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

function renderStage(): void {
  const wrap = $("ed-stage-wrap");
  const here = located();
  if (draft === null || here === null) {
    wrap.textContent = "";
    parts = null;
    return;
  }
  const st = here.step;
  const s = draft.settings;
  const accent = TourCore.color(s.theme.accent, "#5dcaa5");
  const root = el("div", "dp");
  root.dataset.scheme = scheme(s.theme.card_style);
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--on-accent", onAccent(accent));
  root.style.setProperty("--accent-soft", "rgba(" + rgb(accent).join(", ") + ", .2)");
  const stage = el("div", "dp-stage");
  const frame = el("div", "dp-frame");
  const view = el("div", "dp-view");
  const size = fit(st);
  const shot = el("img", "dp-shot");
  shot.alt = stepOfText(here.index + 1, here.total);
  shot.decoding = "async";
  shot.draggable = false;
  shot.style.width = size.w + "px";
  shot.style.height = size.h + "px";
  shot.setAttribute("src", st.image);

  // The spotlight's darkening and hole, as the player draws them.
  const dim = el("div", "dp-dim");
  const hole = el("div", "dp-hole");
  dim.append(hole);
  const box = boxOf(st);
  dim.hidden = box === null;
  if (box !== null) {
    holeLook(hole, box, s.theme.spotlight_soft, (s.spotlight_dim ?? DEFAULT_DIM) / 100);
    dim.classList.add("on");
  }

  // The notes, as the player draws them, each one typed on and moved here.
  const layer = el("div", "dp-layer");
  const notes = noteElements(st);
  layer.append(notes.shapes, ...notes.texts.map((t) => t.el));
  notes.texts.forEach((t) => noteHandle(st, t.index, t.el));

  // The pulse: the player's hotspot, a handle here.
  const ring = el("button", "dp-ring");
  ring.type = "button";
  ring.setAttribute("aria-label", TEXT.pulse);
  ring.classList.toggle("pulse", s.theme.hotspot === "pulse");
  ring.classList.toggle("ed-ghost", s.theme.hotspot === "none");
  ring.hidden = st.click === null;
  if (st.click !== null) {
    ring.style.left = st.click.x + "%";
    ring.style.top = st.click.y + "%";
  }

  const spot = el("button", "ed-spot");
  spot.type = "button";
  spot.setAttribute("aria-label", TEXT.spotlight);
  spot.setAttribute("aria-keyshortcuts", "Alt+ArrowRight Alt+ArrowDown Delete");
  spot.append(el("span", "ed-grip"));
  spot.hidden = st.spotlight === null;
  placeSpot(spot, st.spotlight);

  const aim = el("button", "ed-aim");
  aim.type = "button";
  aim.setAttribute("aria-label", TEXT.spot);
  placeAim(aim, st);

  view.append(shot, dim, layer, ring);
  const bar = el("div", "dp-bar");
  const fill = el("div", "dp-bar-fill");
  bar.append(fill);
  bar.hidden = !s.theme.progress_bar;
  bar.setAttribute("aria-hidden", "true");
  fill.style.transform = `scaleX(${(here.at + 1) / here.chapter.steps.length})`;
  frame.append(view, bar, spot, aim, hint());

  const card = buildCard(st, here.at, here.chapter.steps.length);
  stage.append(frame, card);
  root.append(stage);
  wrap.replaceChildren(root);
  parts = { root, stage, card, ring, spot, aim, hole, dim, size };

  pointHandle(ring, () => st.click, (p, done) => {
    st.click = p;
    ring.style.left = p.x + "%";
    ring.style.top = p.y + "%";
    placeCard();
    if (done) {
      editStep(st, { click: p });
      renderStepPanel();
    }
  });
  pointHandle(aim, () => st.card?.point ?? null, (p, done) => {
    if (st.card === null) return;
    st.card = { ...st.card, point: p };
    placeAim(aim, st);
    placeCard();
    if (done) editStep(st, { card: st.card });
  });
  spotHandle(st, spot);
  cardHandle(st, card);
  placeCard();
}

function placeSpot(spot: HTMLElement, b: M.Box | null): void {
  if (b === null) return;
  spot.style.left = b.x + "%";
  spot.style.top = b.y + "%";
  spot.style.width = b.w + "%";
  spot.style.height = b.h + "%";
}

function placeAim(aim: HTMLElement, st: M.Step): void {
  const p = st.card !== null && st.card.anchor === "point" ? st.card.point : null;
  aim.hidden = p === null;
  if (p !== null) {
    aim.style.left = p.x + "%";
    aim.style.top = p.y + "%";
  }
}

/** The card the player shows for the step, its words typed on in place; an empty one to type on when the step has none. */
function buildCard(st: M.Step, at: number, n: number): HTMLElement {
  const s = draft!.settings;
  const has = st.card !== null;
  const info: CardInfo = has ? cardInfoOf(st) : { title: "", body: "", next: TEXT.next, point: clickOf(st), picked: false, placement: "auto", caption: false };
  const compact = s.theme.card_style === "compact" && has;
  const back = el("button", "dp-c-back", TEXT.back);
  back.type = "button";
  back.disabled = at === 0;
  back.tabIndex = -1;
  back.setAttribute("aria-hidden", "true");
  const count = el("span", "dp-c-count", `${at + 1}${TEXT.count}${n}`);
  const next = el("span", "dp-c-next", info.next);
  const kids = stepCardKids(info, back, count, next, compact);
  const card = el("div", "dp-card");
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", TEXT.card);
  card.tabIndex = 0;
  card.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown ArrowLeft ArrowRight");
  card.replaceChildren(...kids);
  let title = card.querySelector<HTMLElement>(".dp-c-title");
  let body = card.querySelector<HTMLElement>(".dp-c-body");
  if (!compact) {
    // Both are there to type on, even while empty.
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
  const cardOf = (c: Partial<M.Card>) => M.cardWith(st.card, st.click, c);
  if (title !== null && !compact) {
    editable(title, TEXT.title, false, () => st.card?.title ?? "", (v) => {
      editStep(st, { card: cardOf({ title: v }) }, true);
      placeCard();
    });
  }
  if (body !== null) {
    editable(body, TEXT.text, true, () => st.card?.body ?? "", (v) => {
      editStep(st, { card: cardOf({ body: v }) }, true);
      placeCard();
    });
  }
  editable(next, TEXT.label, false, () => st.card?.next_label ?? TEXT.next, (v) => {
    if (st.card === null) return;
    editStep(st, { card: cardOf({ next_label: v }) }, true);
    placeCard();
  });
  return card;
}

/**
 * An element of the card or a note typed on in place: plain text only (the browser's own
 * plain-text editing where it has it), its words read back as text. A card body shows its
 * bold parts and is typed on as written, with its ** markers.
 */
function editable(e: HTMLElement, label: string, multi: boolean, raw: () => string, put: (v: string) => void, after?: () => void): void {
  e.setAttribute("contenteditable", "plaintext-only");
  if (e.contentEditable !== "plaintext-only") e.setAttribute("contenteditable", "true");
  e.setAttribute("role", "textbox");
  e.setAttribute("aria-label", label);
  if (multi) e.setAttribute("aria-multiline", "true");
  e.spellcheck = true;
  e.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  e.addEventListener("focus", () => {
    if (e.textContent !== raw()) e.textContent = raw();
  });
  e.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && !multi) {
      ev.preventDefault();
      e.blur();
    }
    if (ev.key === "Escape") e.blur();
  });
  e.addEventListener("input", () => put(e.innerText.replace(/\n$/, "")));
  e.addEventListener("blur", () => {
    if (after) after();
    else window.setTimeout(() => {
      // Drawn again once the focus has settled elsewhere, unless it moved to another part being typed on.
      const a = document.activeElement as HTMLElement | null;
      if (!(a && a.isContentEditable && parts?.card.contains(a))) renderStage();
    }, 0);
  });
}

/** Where the card sits, as the player places it: clear of the spotlight or the spot it points at, docked under a picture too small. */
function placeCard(): void {
  const here = located();
  if (parts === null || here === null) return;
  const st = here.step;
  const { card, stage, size } = parts;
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
  const at = (px: number, py: number): [number, number] => [(px / 100) * W, (py / 100) * H];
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
  const aim = avoid && info?.picked && info.point ? { x: (info.point[0] / 100) * W, y: (info.point[1] / 100) * H } : null;
  let x = 8;
  let y = 8;
  let side: string;
  if (compact) {
    side = "bottom";
    y = H - h - 8;
  } else {
    const p = TourCore.placeCard(W, H, w, h, avoid, info?.placement ?? "auto", aim ?? undefined);
    ({ x, y, side } = p);
  }
  if (h > H - 16) side = "docked";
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
}

// ---- Handles ------------------------------------------------------------------------------

/** The pointer's place over the picture, in percent, kept on it. */
function pctAt(ev: PointerEvent): M.Point | null {
  const img = parts?.root.querySelector<HTMLElement>(".dp-shot");
  if (!img) return null;
  const r = img.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  return { x: M.clampPct(((ev.clientX - r.left) / r.width) * 100), y: M.clampPct(((ev.clientY - r.top) / r.height) * 100) };
}

/**
 * A press that becomes a drag once the pointer moves: move(dx, dy, at) in percent of the
 * picture as it goes, end(moved) when it is let go.
 */
function dragging(e: HTMLElement, move: (dx: number, dy: number, at: M.Point) => void, end: (moved: boolean) => void, startIf: (ev: PointerEvent) => boolean = () => true): void {
  e.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || !startIf(ev)) return;
    const start = pctAt(ev);
    if (start === null) return;
    const sx = ev.clientX;
    const sy = ev.clientY;
    let moved = false;
    e.setPointerCapture(ev.pointerId);
    const onMove = (m: PointerEvent) => {
      if (!moved && Math.hypot(m.clientX - sx, m.clientY - sy) < DRAG_PX) return;
      if (!moved) {
        moved = true;
        // A drag is never a focus or a selection of text.
        m.preventDefault();
      }
      const p = pctAt(m);
      if (p !== null) move(p.x - start.x, p.y - start.y, p);
    };
    const onUp = () => {
      e.removeEventListener("pointermove", onMove);
      e.removeEventListener("pointerup", onUp);
      e.removeEventListener("pointercancel", onUp);
      end(moved);
    };
    e.addEventListener("pointermove", onMove);
    e.addEventListener("pointerup", onUp);
    e.addEventListener("pointercancel", onUp);
  });
}

/** The arrow keys' move in percent: (dx, dy), or null for another key. */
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
  dragging(
    e,
    (dx, dy) => {
      if (from === null) from = get();
      if (from !== null) set(M.movePoint(from, dx, dy), false);
    },
    (moved) => {
      const p = get();
      if (moved && p !== null) set(p, true);
      from = null;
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
function spotHandle(st: M.Step, spot: HTMLButtonElement): void {
  let from: M.Box | null = null;
  let resizing = false;
  const show = (b: M.Box, done: boolean) => {
    st.spotlight = b;
    placeSpot(spot, b);
    if (parts) holeLook(parts.hole, [b.x, b.y, b.w, b.h], draft!.settings.theme.spotlight_soft, (draft!.settings.spotlight_dim ?? DEFAULT_DIM) / 100);
    placeCard();
    if (done) editStep(st, { spotlight: b });
  };
  dragging(
    spot,
    (dx, dy) => {
      if (from === null) from = st.spotlight;
      if (from !== null) show(resizing ? M.resizeBox(from, dx, dy) : M.moveBox(from, dx, dy), false);
    },
    (moved) => {
      if (moved && st.spotlight !== null) show(st.spotlight, true);
      from = null;
      resizing = false;
    },
    (ev) => {
      resizing = (ev.target as HTMLElement).classList.contains("ed-grip");
      return true;
    },
  );
  spot.addEventListener("keydown", (ev) => {
    if (st.spotlight === null) return;
    if (ev.key === "Delete" || ev.key === "Backspace") {
      ev.preventDefault();
      editStep(st, { spotlight: null });
      renderStage();
      $("ed-canvas").focus();
      return;
    }
    const d = arrow(ev);
    if (d === null) return;
    ev.preventDefault();
    show(ev.altKey ? M.resizeBox(st.spotlight, d[0], d[1]) : M.moveBox(st.spotlight, d[0], d[1]), true);
  });
}

/** The card: dragged to a side of what it points at, or moved there with the arrow keys; either sets where it sits. */
function cardHandle(st: M.Step, card: HTMLElement): void {
  const sideOf = (dx: number, dy: number): M.Card["placement"] => (Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top");
  const anchor = (): M.Point => {
    const info = st.card !== null ? cardInfoOf(st) : null;
    const b = st.spotlight;
    if (info?.point) return { x: info.point[0], y: info.point[1] };
    if (b) return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    return st.click ?? { x: 50, y: 50 };
  };
  const setSide = (side: M.Card["placement"]) => {
    if (st.card === null) return;
    st.card = { ...st.card, placement: side };
    editStep(st, { card: st.card });
    placeCard();
    renderStepPanel();
  };
  let last: M.Point | null = null;
  dragging(
    card,
    (_dx, _dy, at) => {
      last = at;
    },
    (moved) => {
      // Only a real drag changes the side: dropped on the side of what the card points at.
      if (moved && last !== null) {
        const a = anchor();
        setSide(sideOf(last.x - a.x, last.y - a.y));
      }
      last = null;
    },
    (ev) => !(ev.target as HTMLElement).isContentEditable,
  );
  card.addEventListener("keydown", (ev) => {
    if (ev.target !== card) return;
    const side = ({ ArrowUp: "top", ArrowDown: "bottom", ArrowLeft: "left", ArrowRight: "right" } as Record<string, M.Card["placement"]>)[ev.key];
    if (!side || st.card === null) return;
    ev.preventDefault();
    setSide(side);
    parts?.card.focus();
  });
}

/** A note: typed on in place, dragged to move, or moved with Alt and the arrow keys; emptied, it goes. */
function noteHandle(st: M.Step, index: number, e: HTMLElement): void {
  const n = st.notes[index];
  e.classList.add("ed-note");
  e.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown");
  const save = (typed: boolean) => editStep(st, { notes: st.notes.slice() }, typed);
  editable(
    e,
    n.kind === "bubble" ? TEXT.bubble : TEXT.text,
    true,
    () => st.notes[index]?.text ?? "",
    (v) => {
      const cur = st.notes[index];
      if (!cur) return;
      st.notes[index] = { ...cur, text: M.noteText(v) };
      if (st.notes[index].text.trim() !== "") save(true);
    },
    () => {
      window.setTimeout(() => {
        const cur = st.notes[index];
        if (cur && cur.text.trim() === "") {
          st.notes.splice(index, 1);
          save(false);
        }
        renderStage();
        renderStrip();
      }, 0);
    },
  );
  let from: M.Note | null = null;
  // Dragged only while it is not being typed on; a press without a move puts the caret in it.
  dragging(
    e,
    (dx, dy) => {
      if (from === null) from = st.notes[index] ?? null;
      if (from === null) return;
      const m = M.moveNote(from, dx, dy);
      st.notes[index] = m;
      e.style.left = m.x + "%";
      e.style.top = m.y + "%";
    },
    (moved) => {
      if (moved) {
        save(false);
        renderStage();
      }
      from = null;
    },
    () => document.activeElement !== e,
  );
  e.addEventListener("keydown", (ev) => {
    if (!ev.altKey) return;
    const d = arrow(ev);
    const cur = st.notes[index];
    if (d === null || !cur) return;
    ev.preventDefault();
    st.notes[index] = M.moveNote(cur, d[0], d[1]);
    e.style.left = st.notes[index].x + "%";
    e.style.top = st.notes[index].y + "%";
    save(true);
  });
}

// ---- The tools ------------------------------------------------------------------------------

function addSpotlight(): void {
  const here = located();
  if (here === null || draft === null) return;
  const st = here.step;
  if (st.spotlight === null) {
    // A spotlight needs the tour's darkening: given first, in the same queue, so it is saved first.
    if (draft.settings.spotlight_dim === null) editSettings({ spotlight_dim: DEFAULT_DIM });
    editStep(st, { spotlight: M.newSpotlight(st.click) });
    renderStage();
    renderTourPanel();
  }
  parts?.spot.focus();
}

function addNote(kind: "text" | "bubble"): void {
  const here = located();
  if (here === null) return;
  const st = here.step;
  if (st.notes.length >= MAX_NOTES) return;
  st.notes = [...st.notes, M.newNote(kind, TEXT.text)];
  editStep(st, { notes: st.notes.slice() });
  renderStage();
  renderStrip();
  const notes = parts?.root.querySelectorAll<HTMLElement>(".ed-note");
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

// ---- The panels -----------------------------------------------------------------------------

function renderStepPanel(): void {
  const here = located();
  if (here === null) return;
  const st = here.step;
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
  input("f-accent").removeAttribute("aria-invalid");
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

function renderStrip(): void {
  const here = located();
  if (draft === null || here === null) return;
  $("ed-count").textContent = stepOfText(here.index + 1, here.total);
  const list = $("ed-thumbs");
  list.textContent = "";
  const all = M.allSteps(draft);
  const many = draft.chapters.length > 1;
  all.forEach((s, i) => {
    if (many && s.at === 0) list.append(chapterItem(s.chapter.title));
    const { li, button } = thumbItem(s.step, i + 1, all.length, i === all.length - 1, s.step.id === currentId);
    button.addEventListener("click", () => {
      if (thumbDragged) return;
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
      reorder(s.chapter, s.at, s.at + (ev.key === "ArrowLeft" ? -1 : 1));
      focusThumb(s.step.id);
    });
    thumbDrag(button, s.chapter, s.step);
    list.append(li);
  });
  const removeBtn = $<HTMLButtonElement>("ed-remove");
  removeBtn.disabled = here.chapter.steps.length <= 1;
}

let thumbDragged = false;

/** A step dragged along the strip lands among its chapter's steps where it is let go. */
function thumbDrag(b: HTMLButtonElement, ch: M.Chapter, st: M.Step): void {
  b.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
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
      const buttons = ch.steps.map((s) => document.querySelector<HTMLElement>(`#ed-thumbs .th[data-step="${s.id}"]`));
      const middles = buttons.map((x) => (x ? x.getBoundingClientRect().left + x.getBoundingClientRect().width / 2 : 0));
      const from = ch.steps.findIndex((s) => s.id === st.id);
      reorder(ch, from, M.dropIndex(middles, u.clientX, from));
    };
    b.addEventListener("pointermove", onMove);
    b.addEventListener("pointerup", onUp);
    b.addEventListener("pointercancel", onUp);
  });
  b.dataset.step = st.id;
}

function reorder(ch: M.Chapter, from: number, to: number): void {
  if (to < 0 || to >= ch.steps.length || from === to) return;
  setSteps(ch, M.moved(ch.steps, from, to));
  renderStrip();
  renderStage();
}

function focusThumb(id: string): void {
  document.querySelector<HTMLElement>(`#ed-thumbs .th[data-step="${id}"]`)?.focus();
}

function go(id: string): void {
  if (id === currentId) return;
  currentId = id;
  renderStrip();
  renderStepPanel();
  renderStage();
}

// ---- Removing a step, copying to all, publishing ---------------------------------------------

const BEHIND = ["dash-top", "ed"];
let removeQ: Question;
let publishQ: Question;

function askRemove(): void {
  const here = located();
  if (here === null || here.chapter.steps.length <= 1 || removeQ.isOpen() || publishQ.isOpen()) return;
  removeQ.open({ focus: "remove-keep", fallback: "ed-remove" });
}

function removeStep(): void {
  const here = located();
  if (here === null || here.chapter.steps.length <= 1) return removeQ.close(true);
  const steps = here.chapter.steps.filter((s) => s.id !== here.step.id);
  const next = steps[Math.min(here.at, steps.length - 1)];
  setSteps(here.chapter, steps);
  currentId = next.id;
  removeQ.close(false);
  renderAll();
  focusThumb(currentId);
}

/** The current step's own settings (zoom, a click anywhere) and its card's side, given to every other step. */
function copyToAll(): void {
  const here = located();
  if (here === null || draft === null) return;
  const src = here.step;
  for (const { step } of M.allSteps(draft)) {
    if (step.id === src.id) continue;
    const c: StepChange = {};
    if (step.zoom !== src.zoom) c.zoom = src.zoom;
    if (step.advance !== src.advance) c.advance = src.advance;
    if (step.card !== null && src.card !== null && step.card.placement !== src.card.placement) c.card = { ...step.card, placement: src.card.placement };
    if (Object.keys(c).length > 0) editStep(step, c);
  }
  renderStrip();
}

/** POST .../publish until it is no longer in progress, as the Tours page drives it; the last answer. */
function runPublish(): Promise<DashAnswer | null> {
  let rounds = 0;
  const next = (body?: unknown): Promise<DashAnswer | null> => {
    rounds++;
    return Dash.api("POST", `${tourPath}/publish`, body).then((res) => {
      if (res.status !== 202 || rounds >= MAX_ROUNDS) return res;
      const id = res.data !== null && typeof res.data === "object" ? (res.data as { publish_id?: unknown }).publish_id : null;
      return typeof id === "string" ? next({ publish_id: id }) : res;
    });
  };
  return next(undefined).then(null, () => null);
}

function publishProblem(res: DashAnswer | null): string {
  if (res !== null && res.status === 400 && Dash.errorOf(res) === "empty_tour") return TEXT.emptyTour;
  if (res !== null && res.status === 402) return TEXT.ended;
  return Dash.failure(res);
}

function publish(): void {
  if (publishing || saver === null) return;
  publishing = true;
  publishQ.say("");
  publishQ.busy(true, "publish-go", TEXT.publishing);
  void whenIdle().then(() => {
    if (saver === null || saver.state() === "stopped") {
      publishing = false;
      publishQ.busy(false, "publish-go");
      publishQ.say(stopped === "gone" ? TEXT.gone : Dash.failure(null));
      return;
    }
    saver.hold(true);
    return runPublish().then((res) => {
      saver?.hold(false);
      publishing = false;
      publishQ.busy(false, "publish-go");
      if (res !== null && res.status === 401) return Dash.signedOut();
      if (res === null || res.status !== 200) {
        publishQ.say(publishProblem(res));
        return;
      }
      published = !(saver?.busy() ?? false);
      everSaved = false;
      publishQ.close(true);
      showState();
    });
  });
}

// ---- Wiring ---------------------------------------------------------------------------------

function wire(): void {
  removeQ = Dash.question({ backdrop: "remove-dialog", box: "remove-box", role: "alertdialog", title: "remove-title", message: "remove-message", behind: BEHIND, buttons: ["remove-keep", "remove-go"] });
  publishQ = Dash.question({ backdrop: "publish-dialog", box: "publish-box", role: "dialog", title: "publish-title", message: "publish-message", behind: BEHIND, buttons: ["publish-keep", "publish-go"] });
  $("remove-keep").addEventListener("click", () => removeQ.dismiss());
  $("remove-go").addEventListener("click", removeStep);
  $("publish-keep").addEventListener("click", () => publishQ.dismiss());
  $("publish-go").addEventListener("click", publish);
  $("ed-publish").addEventListener("click", () => {
    if (removeQ.isOpen() || publishQ.isOpen()) return;
    flushAll();
    publishQ.open({ focus: "publish-go", fallback: "ed-publish" });
  });
  $("ed-retry").addEventListener("click", () => {
    saver?.retry();
    showState();
  });
  $("ed-remove").addEventListener("click", askRemove);
  $("ed-copy").addEventListener("click", copyToAll);

  // The rail.
  $("tool-select").addEventListener("click", () => (document.activeElement as HTMLElement | null)?.blur());
  $("tool-card").addEventListener("click", focusCard);
  $("tool-spot").addEventListener("click", addSpotlight);
  $("tool-text").addEventListener("click", () => addNote("text"));
  $("tool-bubble").addEventListener("click", () => addNote("bubble"));

  // The tabs, with the arrow keys between them.
  const tabs = [$("tab-step"), $("tab-tour")];
  const show = (which: "step" | "tour", focus: boolean) => {
    tab = which;
    tabs.forEach((t) => {
      const on = t.id === "tab-" + which;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    $("panel-step").hidden = which !== "step";
    $("panel-tour").hidden = which !== "tour";
    if (focus) $("tab-" + which).focus();
  };
  tabs.forEach((t) => {
    t.addEventListener("click", () => show(t.id === "tab-step" ? "step" : "tour", false));
    t.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      ev.preventDefault();
      show(tab === "step" ? "tour" : "step", true);
    });
  });

  // This step.
  const cur = () => located()?.step ?? null;
  select("f-points").addEventListener("change", () => {
    const st = cur();
    if (st === null || st.card === null) return;
    editStep(st, { card: M.cardWith(st.card, st.click, { anchor: select("f-points").value as M.Card["anchor"] }) });
    renderStage();
  });
  select("f-side").addEventListener("change", () => {
    const st = cur();
    if (st === null || st.card === null) return;
    editStep(st, { card: M.cardWith(st.card, st.click, { placement: select("f-side").value as M.Card["placement"] }) });
    placeCard();
  });
  select("f-pulse").addEventListener("change", () => {
    const st = cur();
    if (st === null) return;
    if (select("f-pulse").value === "recorded") {
      const rec = st.recorded_click;
      if (rec === undefined || rec === null) return renderStepPanel();
      editStep(st, { click: rec });
    } else if (st.click === null) {
      editStep(st, { click: { x: 50, y: 50 } });
    }
    renderStage();
    renderStepPanel();
    if (select("f-pulse").value === "picked") parts?.ring.focus();
  });
  select("f-zoom").addEventListener("change", () => {
    const st = cur();
    const v = select("f-zoom").value;
    if (st !== null) editStep(st, { zoom: v === "follow" ? null : v === "on" });
  });
  input("f-anywhere").addEventListener("change", () => {
    const st = cur();
    if (st !== null) editStep(st, { advance: input("f-anywhere").checked ? "anywhere" : "hotspot" });
  });

  // The tour.
  const theme = (c: Partial<M.Theme>, typed = false) => {
    if (draft === null) return;
    editSettings({ theme: { ...draft.settings.theme, ...c } }, typed);
    renderTourPanel();
    renderStage();
  };
  select("f-style").addEventListener("change", () => theme({ card_style: select("f-style").value as M.Theme["card_style"] }));
  document.querySelectorAll<HTMLButtonElement>(".swatches .sw").forEach((b) => {
    const c = M.colourOf(b.dataset.colour ?? "");
    if (c !== null) b.style.background = c;
    b.addEventListener("click", () => {
      if (c !== null) theme({ accent: c });
    });
  });
  input("f-accent").addEventListener("input", () => {
    const c = M.colourOf(input("f-accent").value);
    if (c === null) return input("f-accent").setAttribute("aria-invalid", "true");
    input("f-accent").removeAttribute("aria-invalid");
    theme({ accent: c }, true);
  });
  select("f-hotspot").addEventListener("change", () => theme({ hotspot: select("f-hotspot").value as M.Theme["hotspot"] }));
  select("f-backdrop").addEventListener("change", () => {
    const pick = select("f-backdrop").value === "pick";
    theme({ backdrop: pick ? M.colourOf(input("f-backdrop-colour").value) ?? "#131518" : "auto" });
    if (pick) input("f-backdrop-colour").focus();
  });
  input("f-backdrop-colour").addEventListener("input", () => {
    const c = M.colourOf(input("f-backdrop-colour").value);
    if (c !== null) theme({ backdrop: c }, true);
  });
  input("f-bar").addEventListener("change", () => theme({ progress_bar: input("f-bar").checked }));
  input("f-soft").addEventListener("change", () => theme({ spotlight_soft: input("f-soft").checked }));
  input("f-zoom-on").addEventListener("change", () => {
    if (draft !== null) editSettings({ zoom: { ...draft.settings.zoom, enabled: input("f-zoom-on").checked } });
  });
  input("f-amount").addEventListener("input", () => {
    if (draft === null) return;
    const v = M.within(Number(input("f-amount").value), 105, 140);
    $("f-amount-v").textContent = v + "%";
    editSettings({ zoom: { ...draft.settings.zoom, percent: v } }, true);
  });
  input("f-darken").addEventListener("input", () => {
    const v = M.within(Number(input("f-darken").value), 10, 90);
    $("f-darken-v").textContent = v + "%";
    editSettings({ spotlight_dim: v }, true);
    renderStage();
  });
  input("f-cover").addEventListener("change", () => {
    if (draft === null) return;
    editSettings({ cover: input("f-cover").checked ? draft.settings.cover ?? M.newCover(draft.title, draft.logo) : null });
  });
  const cta = () => {
    const v = M.ctaFrom(input("f-cta-label").value, input("f-cta-url").value);
    const bad = v === undefined;
    input("f-cta-url").toggleAttribute("aria-invalid", bad && input("f-cta-url").value.trim() !== "" && input("f-cta-url").value.trim() !== "https://");
    $("f-cta-hint").hidden = !input("f-cta-url").hasAttribute("aria-invalid");
    if (!bad) editSettings({ cta: v }, true);
  };
  input("f-cta-label").addEventListener("input", cta);
  input("f-cta-url").addEventListener("input", cta);
  input("f-end-text").addEventListener("input", () => {
    if (draft !== null) editSettings({ end: M.endWith(draft.settings.end, { text: input("f-end-text").value }) }, true);
  });
  input("f-replay").addEventListener("change", () => {
    if (draft !== null) editSettings({ end: M.endWith(draft.settings.end, { replay: input("f-replay").checked }) });
  });
  input("f-autoplay").addEventListener("change", () => {
    if (draft !== null) editSettings({ autoplay: { ...draft.settings.autoplay, enabled: input("f-autoplay").checked } });
  });

  // Leaving with a change not yet saved asks first (the browser's own question).
  window.addEventListener("beforeunload", (ev) => {
    if (typing.size > 0 || (saver !== null && saver.busy())) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  });
  let resize = 0;
  window.addEventListener("resize", () => {
    window.clearTimeout(resize);
    resize = window.setTimeout(() => {
      fitTop();
      renderStage();
    }, 120);
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => renderStage());
}

/** The editor fills the window under the dashboard's top bar. */
function fitTop(): void {
  const top = document.getElementById("dash-top");
  $("ed").style.setProperty("--ed-top", (top ? top.offsetHeight : 64) + "px");
}

if (tourId === "") {
  say($("ed-message"), TEXT.gone);
} else {
  Dash.start(() => {
    wire();
    return load(true);
  });
}
