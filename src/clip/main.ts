// The clip editor's script (Plan 18b, card W4a), the thin layer between the page (src/dash/clip.ts),
// the worker that makes the clip (src/clip/worker.ts) and the API. Every decision is a pure function
// of src/clip/decide.ts, plan.ts, encode-rules.ts and upload.ts, each with its tests; this file only
// reads the page, asks, and writes text. Data reaches the page through textContent and the element's
// own properties only: no markup is ever made from data, and no style attribute is written.
// test/node-clip-dom.test.ts runs it against a stand-in document, worker and API.
import { canSave, changed, cutOut, editProblem, endHere, frameAt, itemMode, sourceProblem, soundRemoved, startHere, trackAt, withScale, withSpeed, type ItemView, type SourceInfo, type SourceProblem, type Support } from "./decide.ts";
import { chooseBitrate, estimatedBytes } from "./encode-rules.ts";
import { noEdits, outputDuration, outputRate, outputSize, sourceRate, type Edits } from "./plan.ts";
import { upload, type Api, type UploadFailure } from "./upload.ts";
import { readSource, sourceNow, stillSource } from "../source-now.ts";
import { EDIT_PROBLEM, MAKE_FAILED, NEW_RESTRICTED_TOO_LARGE, PROBLEM, SEND_FAILED, TEXT, UNSUPPORTED } from "./words.ts";

type DashAnswer = { status: number; data: unknown; retryAfter: string | null };
declare const Dash: {
  api(method: string, path: string, body?: unknown, opts?: { timeout?: number; terms?: "hold"; keepalive?: boolean }): Promise<DashAnswer>;
  start(page: (who: unknown) => unknown): void;
  failure(res: unknown): string;
  errorOf(res: unknown): string;
  signedOut(): void;
  formatBytes(n: number): string;
};
/** The worker's address, with its content hash: put in by scripts/clip-bundle.ts. */
declare const __CLIP_WORKER_PATH__: string;

const PATH = /^\/gifs\/(med_[0-9a-f]{24})\/edit$/;
/** How long a request may take before it counts as no answer, in milliseconds (a part is 2 MB). */
const TIMEOUT_MS = 120_000;
/** How long a new worker may take to answer its support check before it counts as none. */
const PROBE_MS = 20_000;
/** How long the worker may go without a word while it makes the clip before the run counts as stopped (a hidden tab, a sleeping machine). */
const STALL_MS = 30_000;
const S = 1_000_000;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let id = "";
let item: ItemView | null = null;
let file: Blob | null = null;
let videoUrl = "";
let info: SourceInfo | null = null;
let problem: SourceProblem | null | undefined;
let support: Support | null = null;
let edits: Edits = noEdits(0);
let past: Edits[] = [];
let future: Edits[] = [];
let mark: number | null = null;
let busy = false;
let worker: Worker | null = null;
/** The page's number for the clip last opened in the worker: a made clip names the one it came from. */
let sourceNo = 0;
/** While a replaced clip is read back: no save may start (its file and version are about to change). */
let reloading = false;
/** Ends a grip being dragged on the track, keeping where it is (one undo step); set by wire(). */
let endTrackDrag: () => void = () => {};
/**
 * A replace was saved but the clip could not be read back: the page holds the old clip under an item
 * that is no longer current, so nothing may be saved or edited from it (TEXT.replacedNotLoaded) until
 * the page is loaded again.
 */
let stale = false;
/** Whether the page takes no edit or save now: a run under way, a read-back, or a clip no longer current. */
const locked = () => busy || reloading || stale;
let wake: { release(): Promise<void> } | null = null;

/** The page's message line: a failure in the message's own colour, a line that only informs (`plain`) in the text's. */
function say(text: string, again?: () => void, plain = false): void {
  const p = $("ce-message");
  p.textContent = text;
  p.hidden = text === "";
  p.classList.toggle("plain", plain);
  if (again !== undefined) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn sm quiet";
    b.textContent = TEXT.again;
    b.addEventListener("click", () => {
      say("");
      again();
    });
    p.append(" ", b);
  }
}

const seconds = (us: number) => (Math.round(us / 100_000) / 10).toFixed(1) + TEXT.seconds;
const duration = () => (info === null ? 0 : info.duration);
const rate = () => (info === null ? 30 : outputRate(sourceRate(info.frameTimes, info.duration)));
const limits = () => {
  const el = $("ce");
  return { max: Number(el.dataset.maxBytes), restricted: Number(el.dataset.restrictedMaxBytes) };
};
/**
 * The most bytes the new clip may have: the site's clip limit, and the restricted limit too whenever
 * the clip being edited is not public: a replace keeps who may view it, and a new clip from it is made
 * for its owner alone, both restricted.
 */
function maxBytesFor(): number {
  const l = limits();
  return item !== null && item.access !== "public" ? Math.min(l.max, l.restricted) : l.max;
}

// ---- The worker -------------------------------------------------------------------------------

/** A fresh worker; answers its support check, or none when it fails to start, is ended, or stays silent for PROBE_MS. */
function newWorker(): Promise<Support> {
  worker?.terminate();
  let w: Worker;
  try {
    w = new Worker(__CLIP_WORKER_PATH__);
  } catch {
    worker = null;
    return Promise.resolve({ ok: false, reason: "no_worker" });
  }
  worker = w;
  return new Promise<Support>((resolve) => {
    let done = false;
    const finish = (s: Support) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      w.removeEventListener("message", on);
      resolve(s);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "no_worker" }), PROBE_MS);
    const on = (e: MessageEvent) => {
      const m = e.data as { type: string; support?: Support };
      if (m.type === "probed") finish(m.support ?? { ok: false, reason: "no_worker" });
    };
    w.addEventListener("error", () => finish({ ok: false, reason: "no_worker" }), { once: true });
    w.addEventListener("message", on);
    w.postMessage({ type: "probe" });
  });
}

/**
 * Opens the clip in the current worker: what it read, and whether it can be made again. False when the
 * worker gave no answer in time: then nothing of the clip opened before is kept (its length and bounds
 * are not this one's), and the caller says the browser stopped (stopped()) after its own lines.
 */
function openInWorker(blob: Blob): Promise<boolean> {
  const w = worker;
  if (w === null) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const on = (e: MessageEvent) => {
      const m = e.data as { type: string; info: SourceInfo | null; problem: SourceProblem | null };
      if (m.type !== "opened") return;
      clearTimeout(timer);
      w.removeEventListener("message", on);
      info = m.info;
      problem = m.problem;
      resolve(true);
    };
    const timer = setTimeout(() => {
      w.removeEventListener("message", on);
      info = null;
      problem = undefined;
      resolve(false);
    }, PROBE_MS);
    w.addEventListener("message", on);
    sourceNo++;
    w.postMessage({ type: "open", file: blob, source: sourceNo });
  });
}

/** A fresh worker with the clip opened once more; if it does not answer either, the browser is said to have stopped again. */
async function reopen(): Promise<void> {
  support = await newWorker();
  const opened = file !== null && (await openInWorker(file));
  // Edits set while no clip was open (its length unknown, so nothing kept) start over from the whole clip.
  if (opened && edits.end === 0) {
    edits = noEdits(duration());
    past = [];
    future = [];
  }
  render();
  if (!opened) stopped();
}

/** The line that the browser stopped, with its way to start again: a fresh worker and the clip opened once more. */
function stopped(): void {
  say(MAKE_FAILED.codec, () => void reopen());
}

// ---- Reading the clip -------------------------------------------------------------------------

type Read = Blob | "locked" | "gone" | "signed_out" | "changed" | "failed";

/**
 * The clip's file through the signed-in route, a range at a time (an answer holds at most a few dozen
 * parts). Every later round asks with If-Range and the first answer's ETag: a file swapped meanwhile
 * (another replace) answers whole, with another ETag or another total, and the read is "changed". A
 * range answer without a Content-Range that starts where it was asked is a failure, never a short file.
 */
async function readFile(): Promise<Read> {
  const chunks: Blob[] = [];
  let from = 0;
  let etag: string | null = null;
  let total = -1;
  for (let round = 0; round < 100; round++) {
    let r: Response;
    const headers: Record<string, string> = { range: `bytes=${from}-` };
    if (etag !== null) headers["if-range"] = etag;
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
    if (r.status === 200 && round === 0) {
      chunks.push(await r.blob());
      break;
    }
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
  return new Blob(chunks, { type: "video/mp4" });
}

/** How many times the clip has been loaded in full (its item and its file together). */
let loads = 0;

async function load(): Promise<void> {
  const answer = await Dash.api("GET", `/api/v1/media/${id}`);
  if (answer.status === 401) return Dash.signedOut();
  if (answer.status === 404) return say(TEXT.notFound);
  if (answer.status !== 200 || answer.data === null || typeof answer.data !== "object") return say(Dash.failure(answer));
  // Taken as the page's item only once its file is read too: a failed read keeps the item (and its
  // last_replace, the version a save starts from) and the file it was drawn from together.
  const view = answer.data as ItemView;
  const mode = itemMode(view);
  if (mode === "not_clip") return say(TEXT.notFound);
  if (mode === "gif") return say(TEXT.gif);
  $("dash-load").textContent = TEXT.loading;
  const probing = worker === null || support === null || !support.ok ? newWorker() : Promise.resolve(support);
  let read = await readFile();
  let reloaded = false;
  // Changed between two reads: read once more from the start, and say so.
  if (read === "changed") {
    reloaded = true;
    read = await readFile();
    if (read === "changed") read = "failed";
  }
  $("dash-load").textContent = "";
  if (read === "signed_out") return Dash.signedOut();
  if (read === "locked") {
    $("ce-locked").hidden = false;
    return;
  }
  if (read === "gone") return say(TEXT.notFound);
  if (typeof read === "string") return say(Dash.failure(null));
  file = read;
  item = view;
  support = await probing;
  if (videoUrl !== "") URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(read);
  $<HTMLVideoElement>("ce-video").src = videoUrl;
  const opened = await openInWorker(read);
  edits = noEdits(duration());
  past = [];
  future = [];
  mark = null;
  $("ce-name").textContent = item.title ?? TEXT.untitled;
  $("ce").hidden = false;
  if (reloaded) say(TEXT.reloaded, undefined, true);
  loads++;
  render();
  // Said after load's own lines, but never on a replace's read-back: the clip was replaced, so "nothing was
  // changed" would be untrue (and a screen reader could queue it); that caller says its own line (info is null).
  if (!opened && !reloading) stopped();
}

// ---- Showing the state ------------------------------------------------------------------------

function render(): void {
  if (item === null) return;
  const d = duration();
  $("ce-state").textContent = changed(edits, d) ? TEXT.unsaved : "";
  $("ce-about").textContent = [item.width + TEXT.by + item.height, seconds((item.duration_ms ?? 0) * 1000), TEXT.mp4, Dash.formatBytes(item.bytes)].join(TEXT.dot);
  // The lists and the preview's speed always show the edit list, after an Undo or a Redo too.
  $<HTMLSelectElement>("ce-speed").value = String(edits.speed);
  $<HTMLSelectElement>("ce-scale").value = String(edits.scale);
  $<HTMLVideoElement>("ce-video").playbackRate = edits.speed;
  const note = $("ce-problem");
  const lines: string[] = [];
  if (support !== null && !support.ok) lines.push(UNSUPPORTED[support.reason]);
  const p = problem === undefined ? null : problem ?? (info === null ? null : sourceProblem(info));
  if (p !== null) lines.push(PROBLEM[p]);
  const e = info === null || p !== null ? null : editProblem(edits, d, rate(), info.width, info.height);
  if (e !== null) lines.push(EDIT_PROBLEM[e]);
  if (info !== null && p === null && soundRemoved(info)) lines.push(TEXT.sound);
  note.textContent = lines.join(" ");
  note.hidden = lines.length === 0;
  const out = outputDuration(edits, d);
  const size = info === null ? null : outputSize(info.width, info.height, edits.scale);
  const bitrate =
    info === null || size === null
      ? null
      : chooseBitrate({ sourceBytes: file?.size ?? item.bytes, sourceDurationUs: d, sourceWidth: info.width, sourceHeight: info.height, width: size.width, height: size.height, speed: edits.speed, outputDurationUs: out, maxBytes: maxBytesFor() });
  $("ce-after").textContent = bitrate === null ? seconds(out) : seconds(out) + TEXT.dot + TEXT.about + Dash.formatBytes(estimatedBytes(bitrate, out));
  const can = canSave({ support, problem: p, edits, duration: d, busy: locked(), rate: rate(), width: info?.width ?? 2, height: info?.height ?? 2 });
  $<HTMLButtonElement>("ce-replace").disabled = !can;
  $<HTMLButtonElement>("ce-save-new").disabled = !can;
  $<HTMLButtonElement>("ce-undo").disabled = locked() || past.length === 0;
  $<HTMLButtonElement>("ce-redo").disabled = locked() || future.length === 0;
  for (const b of ["ce-start", "ce-end", "ce-cut", "ce-play", "ce-prev", "ce-next"]) $<HTMLButtonElement>(b).disabled = locked() || info === null;
  for (const s of ["ce-speed", "ce-scale"]) $<HTMLSelectElement>(s).disabled = locked() || info === null;
  $("ce-cut").setAttribute("aria-pressed", String(mark !== null));
  renderTrack();
}

const pct = (v: number) => `${(v * 100).toFixed(3)}%`;

function renderTrack(): void {
  const d = duration();
  $("ce-cut-l").style.width = pct(trackAt(edits.start, d));
  $("ce-cut-r").style.width = pct(1 - trackAt(edits.end, d));
  $("ce-grip-l").style.left = pct(trackAt(edits.start, d));
  $("ce-grip-r").style.right = pct(1 - trackAt(edits.end, d));
  const box = $("ce-cuts");
  box.replaceChildren(
    ...edits.cuts.map((c) => {
      const s = document.createElement("span");
      s.className = "cut";
      s.style.left = pct(trackAt(c.from, d));
      s.style.width = pct(trackAt(c.to, d) - trackAt(c.from, d));
      return s;
    }),
  );
  const m = $("ce-mark");
  m.hidden = mark === null;
  if (mark !== null) m.style.left = pct(trackAt(mark, d));
  renderHead();
}

function now(): number {
  return Math.round($<HTMLVideoElement>("ce-video").currentTime * S);
}

function renderHead(): void {
  const d = duration();
  const t = Math.min(now(), d);
  $("ce-head").style.left = pct(trackAt(t, d));
  if (info !== null) {
    const f = frameAt(info.frameTimes, t);
    $("ce-frame").textContent = TEXT.frame + f.frame + TEXT.of + f.of + TEXT.dot + seconds(t);
  }
}

// ---- Editing ----------------------------------------------------------------------------------

function apply(next: Edits | null): void {
  if (locked() || next === null || JSON.stringify(next) === JSON.stringify(edits)) return;
  past.push(edits);
  future = [];
  edits = next;
  render();
}

function undo(): void {
  if (locked() || past.length === 0) return;
  future.push(edits);
  edits = past.pop()!;
  mark = null;
  render();
}

function redo(): void {
  if (locked() || future.length === 0) return;
  past.push(edits);
  edits = future.pop()!;
  mark = null;
  render();
}

function seek(us: number): void {
  const v = $<HTMLVideoElement>("ce-video");
  v.currentTime = Math.max(0, Math.min(duration(), us)) / S;
  renderHead();
}

/** One frame back or on, from the frame shown now. */
function step(by: -1 | 1): void {
  if (info === null) return;
  $<HTMLVideoElement>("ce-video").pause();
  const at = frameAt(info.frameTimes, now()).frame - 1 + by;
  const i = Math.max(0, Math.min(info.frameTimes.length - 1, at));
  // A millisecond into the frame, so the element shows that frame and not the one before it.
  seek(info.frameTimes[i] + 1000);
}

/** The preview plays the kept parts at the chosen speed: past a cut, and stopped at the end. */
function playing(): void {
  const v = $<HTMLVideoElement>("ce-video");
  if (v.paused) return;
  const t = now();
  if (t >= edits.end) {
    v.pause();
    seek(edits.end);
  } else {
    const cut = edits.cuts.find((c) => t >= c.from && t < c.to);
    if (cut !== undefined) seek(cut.to);
  }
  renderHead();
  requestAnimationFrame(playing);
}

function togglePlay(): void {
  const v = $<HTMLVideoElement>("ce-video");
  if (!v.paused) return v.pause();
  if (now() < edits.start || now() >= edits.end - 1000) seek(edits.start);
  v.playbackRate = edits.speed;
  void v.play().then(() => requestAnimationFrame(playing), () => {});
}

function trackTime(e: PointerEvent): number {
  const r = $("ce-track").getBoundingClientRect();
  return Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * duration());
}

function wire(): void {
  $("ce-undo").addEventListener("click", undo);
  $("ce-redo").addEventListener("click", redo);
  $("ce-replace").addEventListener("click", () => void make("replace"));
  $("ce-save-new").addEventListener("click", () => void make("new"));
  $("ce-play").addEventListener("click", togglePlay);
  $("ce-prev").addEventListener("click", () => step(-1));
  $("ce-next").addEventListener("click", () => step(1));
  $("ce-start").addEventListener("click", () => apply(startHere(edits, now())));
  $("ce-end").addEventListener("click", () => apply(endHere(edits, now(), duration())));
  $("ce-cut").addEventListener("click", () => {
    if (locked()) return;
    if (mark === null) {
      mark = now();
      render();
      return;
    }
    const from = mark;
    mark = null;
    const next = cutOut(edits, from, now(), duration());
    if (next === null) render();
    else apply(next);
  });
  $<HTMLSelectElement>("ce-speed").addEventListener("change", (e) => apply(withSpeed(edits, Number((e.target as HTMLSelectElement).value))));
  $<HTMLSelectElement>("ce-scale").addEventListener("change", (e) => apply(withScale(edits, Number((e.target as HTMLSelectElement).value))));
  const v = $<HTMLVideoElement>("ce-video");
  for (const ev of ["seeked", "timeupdate", "loadeddata"]) v.addEventListener(ev, renderHead);
  v.addEventListener("play", () => ($("ce-play").textContent = TEXT.pause));
  v.addEventListener("pause", () => ($("ce-play").textContent = $("ce-play").dataset.word ?? ""));
  $("ce-play").dataset.word = $("ce-play").textContent ?? "";
  // The track, a picture of the edit list for a pointer (every action on it has a button or a key too):
  // a press seeks; the yellow grips are dragged to move the start and the end.
  const track = $("ce-track");
  let dragging: "l" | "r" | null = null;
  let before: Edits | null = null;
  track.addEventListener("pointerdown", (e) => {
    if (info === null || locked()) return;
    const target = e.target as HTMLElement;
    dragging = target.id === "ce-grip-l" ? "l" : target.id === "ce-grip-r" ? "r" : null;
    if (dragging !== null) {
      before = edits;
      track.setPointerCapture(e.pointerId);
    } else seek(trackTime(e));
  });
  track.addEventListener("pointermove", (e) => {
    if (dragging === null) return;
    const t = trackTime(e);
    edits = dragging === "l" ? startHere(edits, t) : endHere(edits, t, duration());
    seek(t);
    render();
  });
  const drop = () => {
    if (dragging === null || before === null) return;
    dragging = null;
    const after = edits;
    edits = before;
    before = null;
    apply(after);
  };
  endTrackDrag = drop;
  track.addEventListener("pointerup", drop);
  track.addEventListener("pointercancel", drop);
  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (!$("ce-dialog").hidden) {
      if (e.key === "Escape") cancel();
      return;
    }
    if (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || $("ce").hidden) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "z" && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if ((e.ctrlKey || e.metaKey) && (k === "y" || (k === "z" && e.shiftKey))) {
      e.preventDefault();
      redo();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.ctrlKey && !e.metaKey && !e.altKey && info !== null && !locked()) {
      // ← and → move one second, with Shift one frame.
      e.preventDefault();
      const by = e.key === "ArrowLeft" ? -1 : 1;
      if (e.shiftKey) step(by);
      else {
        $<HTMLVideoElement>("ce-video").pause();
        seek(now() + by * S);
      }
    }
  });
  // While the clip is being made or sent, leaving the page asks first; if it is left anyway, what this run created is given up.
  window.addEventListener("beforeunload", (e) => {
    if (busy) e.preventDefault();
  });
  // Not when the page goes into the back/forward cache (persisted): it may come back, and its run with it.
  window.addEventListener("pagehide", (e) => {
    if ((e as PageTransitionEvent).persisted) return;
    if (createdId !== null) void Dash.api("DELETE", `/api/v1/media/${createdId}`, undefined, { keepalive: true, terms: "hold" }).catch(() => {});
  });
}

// ---- Making and sending -----------------------------------------------------------------------

let cancelAsked = false;
let phase: "make" | "send" | "commit" | null = null;
/** What the run under way created (the replace, or the new clip) and has not finished: deleted if the page is left. */
let createdId: string | null = null;
/** The control that opened the dialog: focus goes back to it when the dialog closes. */
let opener: HTMLElement | null = null;
let cancelMaking: (() => void) | null = null;

function dialog(open: boolean): void {
  $("ce-dialog").hidden = !open;
  if (open) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $("ce-dialog-title").focus();
  } else {
    const back = opener;
    opener = null;
    back?.focus();
  }
}

function progress(fraction: number, hint: string): void {
  const p = Math.max(0, Math.min(100, Math.floor(fraction * 100)));
  $("ce-bar-fill").style.width = `${p}%`;
  $("ce-bar").setAttribute("aria-valuenow", String(p));
  $("ce-dialog-hint").textContent = hint;
}

async function holdScreen(): Promise<void> {
  try {
    const lock = (navigator as unknown as { wakeLock?: { request(kind: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
    wake = lock === undefined ? null : await lock.request("screen");
  } catch {
    wake = null;
  }
}

function letScreenGo(): void {
  void wake?.release().catch(() => {});
  wake = null;
}

type Made = { mp4: ArrayBuffer; preview: ArrayBuffer; width: number; height: number; durationMs: number; source?: number | null };

/**
 * Asks the worker for the new clip, showing its progress; the clip, a reason, or "cancelled" when
 * Cancel ended the worker. A worker that fails, or says nothing for STALL_MS (its codecs taken away
 * while the tab was hidden or the machine slept), counts as the browser having stopped ("codec").
 */
function makeInWorker(maxBytes: number, mode: "replace" | "new"): Promise<Made | { failed: keyof typeof MAKE_FAILED } | "cancelled"> {
  const w = worker;
  if (w === null) return Promise.resolve({ failed: "failed" });
  const then = mode === "replace" ? TEXT.thenReplace : TEXT.thenSave;
  let began = performance.now();
  let retrying = false;
  progress(0, TEXT.starting + " " + then);
  return new Promise((resolve) => {
    let done = false;
    let stall = setTimeout(() => end({ failed: "codec" }), STALL_MS);
    const end = (r: Made | { failed: keyof typeof MAKE_FAILED } | "cancelled") => {
      if (done) return;
      done = true;
      clearTimeout(stall);
      w.removeEventListener("message", on);
      w.removeEventListener("error", onError);
      cancelMaking = null;
      resolve(r);
    };
    const onError = () => end({ failed: "codec" });
    const on = (e: MessageEvent) => {
      clearTimeout(stall);
      stall = setTimeout(() => end({ failed: "codec" }), STALL_MS);
      const m = e.data as { type: string; done?: number; total?: number; reason?: keyof typeof MAKE_FAILED } & Made;
      if (m.type === "retrying") {
        retrying = true;
        began = performance.now();
        progress(0, TEXT.retrying);
      } else if (m.type === "progress" && typeof m.done === "number" && typeof m.total === "number" && m.total > 0) {
        const f = m.done / m.total;
        const spent = (performance.now() - began) / 1000;
        const left = f > 0.02 ? Math.max(1, Math.round((spent / f) * (1 - f))) : null;
        const lead = retrying ? TEXT.retrying + " " : "";
        progress(f, left === null ? lead + TEXT.starting + " " + then : `${lead}${Math.floor(f * 100)}%${TEXT.dot}${TEXT.about}${left}${TEXT.secondsLeft}. ${then}`);
      } else if (m.type === "made") end(m);
      else if (m.type === "failed") end({ failed: m.reason ?? "failed" });
    };
    w.addEventListener("message", on);
    w.addEventListener("error", onError);
    cancelMaking = () => end("cancelled");
    w.postMessage({ type: "make", edits, maxBytes });
  });
}

async function make(mode: "replace" | "new"): Promise<void> {
  if (item === null || file === null || locked() || info === null || !canSave({ support, problem, edits, duration: duration(), busy, rate: rate(), width: info.width, height: info.height })) return;
  // The clip this run is made from, held for the whole run: its id, version, title, who may view it and its stamp go
  // with the upload, whatever the page reads meanwhile, and the worker's result must name the same source.
  // A grip still being dragged ends here, so the edit list cannot change after the clip is asked for.
  endTrackDrag();
  const source = item;
  const sourceFile = file;
  const fromNo = sourceNo;
  busy = true;
  cancelAsked = false;
  phase = "make";
  $<HTMLVideoElement>("ce-video").pause();
  say("");
  render();
  $<HTMLButtonElement>("ce-cancel").disabled = false;
  dialog(true);
  await holdScreen();
  const maxBytes = maxBytesFor();
  // Cancelled before the worker was even asked (pressed at once): as any Cancel.
  const made = phase !== "make" ? "cancelled" : await makeInWorker(maxBytes, mode);
  if (made === "cancelled" || "failed" in made) {
    // Cancel ended the worker, and a stopped or stalled one is unusable: a fresh one with the clip opened again.
    let opened = true;
    if (made === "cancelled" || made.failed === "codec") {
      support = await newWorker();
      opened = await openInWorker(file);
    }
    finish();
    // The fresh worker did not open the clip: that is what the page says, with its way to start again.
    if (!opened) stopped();
    else if (made === "cancelled") say(TEXT.cancelled, undefined, true);
    // Start again: makes the clip again, or opens it first when no worker holds it.
    else if (made.failed === "codec") say(MAKE_FAILED.codec, () => void (info === null ? reopen() : make(mode)));
    else say(MAKE_FAILED[made.failed]);
    return;
  }
  // Made. From here a Cancel stops the run before anything is created or committed (it never ends the worker,
  // which stays ready for the next run).
  phase = "send";
  // Made from another source than this run's (the clip was opened again meanwhile): dropped, nothing is sent.
  if (made.source !== fromNo || sourceNo !== fromNo || file !== sourceFile) {
    finish();
    say(SEND_FAILED.changed);
    return;
  }
  // "Save as a new clip": the clip as it is on the site now, read just before sending (src/source-now.ts).
  // Changed since this source was read: nothing is sent. Else the new one gets the title and who may view it
  // as they are now, never wider.
  let title = source.title;
  let access = source.access;
  const api: Api = (method, path, body) => Dash.api(method, path, body, { timeout: TIMEOUT_MS, terms: "hold" });
  const readNow = () => readSource(() => api("GET", `/api/v1/media/${source.id}`));
  if (mode === "new") {
    const now = await readNow();
    if (!now.ok && now.reason === "signed_out") {
      finish();
      return Dash.signedOut();
    }
    let line: string | null = !now.ok ? SEND_FAILED[now.reason] : null;
    if (now.ok) {
      const src = sourceNow(source, now.item);
      if (!src.ok) line = SEND_FAILED.changed;
      else {
        title = src.title;
        access = src.access;
      }
    }
    if (line !== null) {
      finish();
      return say(line);
    }
  }
  // Cancelled while the clip was read again: nothing is sent.
  if (cancelAsked) {
    finish();
    return say(TEXT.cancelled, undefined, true);
  }
  const result = await upload(
    api,
    { mode, kind: "clip", mime: "video/mp4", itemId: source.id, title, access, stamped: source.stamped === true, file: new Blob([made.mp4], { type: "video/mp4" }), ifLastReplace: source.last_replace ?? null, preview: new Blob([made.preview], { type: "image/jpeg" }), width: made.width, height: made.height, durationMs: made.durationMs },
    {
      cancelled: () => cancelAsked,
      created: (rid) => (createdId = rid),
      // A new clip: read once more right before its commit, so one changed or narrowed meanwhile makes none.
      ...(mode === "new"
        ? {
            beforeCommit: async (): Promise<UploadFailure | null> => {
              const now = await readNow();
              if (!now.ok) return now.reason;
              return stillSource(source, access, now.item) ? null : "changed";
            },
          }
        : {}),
      progress: (sent, total) => progress(total > 0 ? sent / total : 0, TEXT.uploading + Math.floor((total > 0 ? sent / total : 0) * 100) + (mode === "replace" ? TEXT.uploadReplace : TEXT.uploadSave)),
      committing: () => {
        // From the commit on, the clip may already be saved (a new clip online, a replace swapped in): never given up by leaving the page.
        createdId = null;
        phase = "commit";
        $<HTMLButtonElement>("ce-cancel").disabled = true;
        progress(1, TEXT.finishing);
      },
    },
  );
  createdId = null;
  // A replace: no save may start until the clip is read back, on success or failure.
  if (result.ok && mode === "replace") reloading = true;
  finish();
  if (result.ok) {
    if (mode === "replace") {
      // The editor goes on with the clip as it is now. Read back or not, the clip is replaced; if it could
      // not be read back, the page keeps the old clip with the old version, so a save from it is refused (409).
      const before = loads;
      try {
        await load();
      } catch {
        // Said below: the clip was not read back.
      } finally {
        reloading = false;
      }
      if (loads > before && info !== null) {
        render();
        say(TEXT.replaced, undefined, true);
      } else {
        // Not read back, or read but not opened by the worker: the site's file was swapped all the same, so the page
        // says so (never that nothing was changed), and nothing more may be saved or edited from the old clip.
        stale = true;
        render();
        say(TEXT.replacedNotLoaded);
      }
    } else say(TEXT.saved, undefined, true);
    return;
  }
  if (result.reason === "signed_out") return Dash.signedOut();
  say(failureText(result.reason, mode), undefined, result.reason === "cancelled");
}

function failureText(reason: UploadFailure, mode: "replace" | "new"): string {
  if (reason === "cancelled") return TEXT.cancelled;
  const mb = String(Math.floor(limits().restricted / 1_000_000));
  if (reason === "too_large_to_restrict" && mode === "new") return NEW_RESTRICTED_TOO_LARGE.replace("{mb}", mb);
  return SEND_FAILED[reason].replace("{mb}", mb);
}

function finish(): void {
  busy = false;
  phase = null;
  letScreenGo();
  dialog(false);
  render();
}

/** Cancel (or Escape): once only, whatever is pressed again; while making it ends the worker at once, while sending it stops before the commit. */
function cancel(): void {
  const button = $<HTMLButtonElement>("ce-cancel");
  if (phase === null || button.disabled) return;
  button.disabled = true;
  if (phase === "make") {
    phase = null;
    const w = worker;
    worker = null;
    w?.terminate();
    cancelMaking?.();
  } else if (phase === "send") {
    cancelAsked = true;
  }
}

function startPage(): void {
  const m = PATH.exec(location.pathname);
  if (m === null) return say(TEXT.notFound);
  id = m[1];
  wire();
  $("ce-cancel").addEventListener("click", cancel);
  void load();
}

Dash.start(() => startPage());
