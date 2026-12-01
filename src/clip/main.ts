// The clip editor's script (Plan 18b, card W4a), the thin layer between the page (src/dash/clip.ts),
// the worker that makes the clip (src/clip/worker.ts) and the API. Every decision is a pure function
// of src/clip/decide.ts, plan.ts, encode-rules.ts and upload.ts, each with its tests; this file only
// reads the page, asks, and writes text. Data reaches the page through textContent and the element's
// own properties only: no markup is ever made from data, and no style attribute is written.
import { canSave, changed, cutOut, endHere, frameAt, itemMode, sourceProblem, soundRemoved, startHere, trackAt, withScale, withSpeed, type ItemView, type SourceInfo, type SourceProblem, type Support } from "./decide.ts";
import { chooseBitrate, estimatedBytes } from "./encode-rules.ts";
import { noEdits, outputDuration, outputSize, type Edits } from "./plan.ts";
import { upload, type Api, type UploadFailure } from "./upload.ts";
import { MAKE_FAILED, PROBLEM, SEND_FAILED, TEXT, UNSUPPORTED } from "./words.ts";

type DashAnswer = { status: number; data: unknown; retryAfter: string | null };
declare const Dash: {
  api(method: string, path: string, body?: unknown, opts?: { timeout?: number; terms?: "hold" }): Promise<DashAnswer>;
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
const S = 1_000_000;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let id = "";
let item: ItemView | null = null;
let file: Blob | null = null;
let videoUrl = "";
let info: SourceInfo | null = null;
let problem: SourceProblem | null | undefined;
let support: Support | null = null;
let sourceBitrate = 0;
let edits: Edits = noEdits(0);
let past: Edits[] = [];
let future: Edits[] = [];
let mark: number | null = null;
let busy = false;
let worker: Worker | null = null;
let workerOpened: Promise<void> = Promise.resolve();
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
const limits = () => {
  const el = $("ce");
  return { max: Number(el.dataset.maxBytes), restricted: Number(el.dataset.restrictedMaxBytes) };
};
/** The most bytes the new clip may have: the site's clip limit, and for a replace of a clip only some people may view the restricted limit too. */
function maxBytesFor(mode: "replace" | "new"): number {
  const l = limits();
  return mode === "replace" && item !== null && item.access !== "public" ? Math.min(l.max, l.restricted) : l.max;
}

// ---- The worker -------------------------------------------------------------------------------

/** A fresh worker, with the clip opened in it when there is one; answers its support check. */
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
    const failed = () => resolve({ ok: false, reason: "no_worker" });
    w.addEventListener("error", failed, { once: true });
    w.addEventListener("message", function on(e: MessageEvent) {
      const m = e.data as { type: string; support?: Support };
      if (m.type !== "probed") return;
      w.removeEventListener("message", on);
      w.removeEventListener("error", failed);
      resolve(m.support ?? { ok: false, reason: "no_worker" });
    });
    w.postMessage({ type: "probe" });
  });
}

/** Opens the clip in the current worker: what it read, and whether it can be made again. */
function openInWorker(blob: Blob): Promise<void> {
  const w = worker;
  if (w === null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    w.addEventListener("message", function on(e: MessageEvent) {
      const m = e.data as { type: string; info: SourceInfo | null; problem: SourceProblem | null; sourceBitrate: number };
      if (m.type !== "opened") return;
      w.removeEventListener("message", on);
      info = m.info;
      problem = m.problem;
      sourceBitrate = m.sourceBitrate;
      resolve();
    });
    w.postMessage({ type: "open", file: blob });
  });
}

// ---- Reading the clip -------------------------------------------------------------------------

/** The clip's file through the signed-in route, a range at a time (an answer holds at most a few dozen parts). */
async function readFile(): Promise<Blob | "locked" | "gone" | "signed_out" | "failed"> {
  const chunks: Blob[] = [];
  let from = 0;
  for (let round = 0; round < 100; round++) {
    let r: Response;
    try {
      r = await fetch(`/api/v1/media/${id}/file`, { headers: { range: `bytes=${from}-` }, credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    } catch {
      return "failed";
    }
    if (r.status === 401) return "signed_out";
    if (r.status === 402) return "locked";
    if (r.status === 404) return "gone";
    if (r.status !== 206 && r.status !== 200) return "failed";
    chunks.push(await r.blob());
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
    if (r.status === 200 || range === null) break;
    from = Number(range[2]) + 1;
    if (from >= Number(range[3])) break;
  }
  return new Blob(chunks, { type: "video/mp4" });
}

async function load(): Promise<void> {
  const answer = await Dash.api("GET", `/api/v1/media/${id}`);
  if (answer.status === 401) return Dash.signedOut();
  if (answer.status === 404) return say(TEXT.notFound);
  if (answer.status !== 200 || answer.data === null || typeof answer.data !== "object") return say(Dash.failure(answer));
  item = answer.data as ItemView;
  const mode = itemMode(item);
  if (mode === "not_clip") return say(TEXT.notFound);
  if (mode === "gif") return say(TEXT.gif);
  $("dash-load").textContent = TEXT.loading;
  const probing = support === null || !support.ok ? newWorker() : Promise.resolve(support);
  const read = await readFile();
  $("dash-load").textContent = "";
  if (read === "signed_out") return Dash.signedOut();
  if (read === "locked") {
    $("ce-locked").hidden = false;
    return;
  }
  if (read === "gone") return say(TEXT.notFound);
  if (read === "failed") return say(Dash.failure(null));
  file = read;
  support = await probing;
  if (videoUrl !== "") URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(read);
  $<HTMLVideoElement>("ce-video").src = videoUrl;
  workerOpened = openInWorker(read);
  await workerOpened;
  edits = noEdits(duration());
  past = [];
  future = [];
  mark = null;
  $<HTMLSelectElement>("ce-speed").value = "1";
  $<HTMLSelectElement>("ce-scale").value = "1";
  $("ce-name").textContent = item.title ?? TEXT.untitled;
  $("ce").hidden = false;
  render();
}

// ---- Showing the state ------------------------------------------------------------------------

function render(): void {
  if (item === null) return;
  const d = duration();
  $("ce-state").textContent = changed(edits, d) ? TEXT.unsaved : "";
  $("ce-about").textContent = [item.width + TEXT.by + item.height, seconds((item.duration_ms ?? 0) * 1000), TEXT.mp4, Dash.formatBytes(item.bytes)].join(TEXT.dot);
  const note = $("ce-problem");
  const lines: string[] = [];
  if (support !== null && !support.ok) lines.push(UNSUPPORTED[support.reason]);
  const p = problem === undefined ? null : problem ?? (info === null ? null : sourceProblem(info));
  if (p !== null) lines.push(PROBLEM[p]);
  if (info !== null && p === null && soundRemoved(info)) lines.push(TEXT.sound);
  note.textContent = lines.join(" ");
  note.hidden = lines.length === 0;
  const out = outputDuration(edits, d);
  const size = info === null ? null : outputSize(info.width, info.height, edits.scale);
  const bitrate =
    info === null || size === null
      ? null
      : chooseBitrate({ sourceBytes: file?.size ?? item.bytes, sourceDurationUs: d, sourceWidth: info.width, sourceHeight: info.height, width: size.width, height: size.height, speed: edits.speed, outputDurationUs: out, maxBytes: maxBytesFor("replace") });
  $("ce-after").textContent = bitrate === null ? seconds(out) : seconds(out) + TEXT.dot + TEXT.about + Dash.formatBytes(estimatedBytes(bitrate, out));
  const can = canSave({ support, problem: p, edits, duration: d, busy });
  $<HTMLButtonElement>("ce-replace").disabled = !can;
  $<HTMLButtonElement>("ce-save-new").disabled = !can;
  $<HTMLButtonElement>("ce-undo").disabled = busy || past.length === 0;
  $<HTMLButtonElement>("ce-redo").disabled = busy || future.length === 0;
  for (const b of ["ce-start", "ce-end", "ce-cut", "ce-play", "ce-prev", "ce-next"]) $<HTMLButtonElement>(b).disabled = busy || info === null;
  for (const s of ["ce-speed", "ce-scale"]) $<HTMLSelectElement>(s).disabled = busy || info === null;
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
  if (next === null || JSON.stringify(next) === JSON.stringify(edits)) return;
  past.push(edits);
  future = [];
  edits = next;
  render();
}

function undo(): void {
  const prev = past.pop();
  if (prev === undefined || busy) return;
  future.push(edits);
  edits = prev;
  mark = null;
  render();
}

function redo(): void {
  const next = future.pop();
  if (next === undefined || busy) return;
  past.push(edits);
  edits = next;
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
  $<HTMLSelectElement>("ce-speed").addEventListener("change", (e) => {
    apply(withSpeed(edits, Number((e.target as HTMLSelectElement).value)));
    $<HTMLVideoElement>("ce-video").playbackRate = edits.speed;
  });
  $<HTMLSelectElement>("ce-scale").addEventListener("change", (e) => apply(withScale(edits, Number((e.target as HTMLSelectElement).value))));
  const v = $<HTMLVideoElement>("ce-video");
  for (const ev of ["seeked", "timeupdate", "loadeddata"]) v.addEventListener(ev, renderHead);
  v.addEventListener("play", () => ($("ce-play").textContent = TEXT.pause));
  v.addEventListener("pause", () => ($("ce-play").textContent = $("ce-play").dataset.word ?? ""));
  $("ce-play").dataset.word = $("ce-play").textContent ?? "";
  // The track, a picture of the edit list for a pointer (every action on it has a button too): a press
  // seeks; the yellow grips are dragged to move the start and the end.
  const track = $("ce-track");
  let dragging: "l" | "r" | null = null;
  let before: Edits | null = null;
  track.addEventListener("pointerdown", (e) => {
    if (info === null || busy) return;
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
  track.addEventListener("pointerup", drop);
  track.addEventListener("pointercancel", drop);
  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || !$("ce-dialog").hidden) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "z" && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if ((e.ctrlKey || e.metaKey) && (k === "y" || (k === "z" && e.shiftKey))) {
      e.preventDefault();
      redo();
    }
  });
  // While the clip is being made or sent, leaving the page asks first.
  window.addEventListener("beforeunload", (e) => {
    if (busy) e.preventDefault();
  });
}

// ---- Making and sending -----------------------------------------------------------------------

let cancelAsked = false;
let phase: "make" | "send" | "commit" | null = null;

function dialog(open: boolean): void {
  $("ce-dialog").hidden = !open;
  if (open) $("ce-dialog-title").focus();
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

type Made = { mp4: ArrayBuffer; preview: ArrayBuffer; width: number; height: number; durationMs: number };

/** Asks the worker for the new clip, showing its progress; the clip, a reason, or "cancelled" when Cancel ended the worker. */
function makeInWorker(maxBytes: number, mode: "replace" | "new"): Promise<Made | { failed: keyof typeof MAKE_FAILED } | "cancelled"> {
  const w = worker;
  if (w === null) return Promise.resolve({ failed: "failed" });
  const then = mode === "replace" ? TEXT.thenReplace : TEXT.thenSave;
  const began = performance.now();
  progress(0, TEXT.starting + " " + then);
  return new Promise((resolve) => {
    const on = (e: MessageEvent) => {
      const m = e.data as { type: string; done?: number; total?: number; reason?: keyof typeof MAKE_FAILED } & Made;
      if (m.type === "progress" && typeof m.done === "number" && typeof m.total === "number" && m.total > 0) {
        const f = m.done / m.total;
        const spent = (performance.now() - began) / 1000;
        const left = f > 0.02 ? Math.max(1, Math.round((spent / f) * (1 - f))) : null;
        progress(f, left === null ? TEXT.starting + " " + then : `${Math.floor(f * 100)}%${TEXT.dot}${TEXT.about}${left}${TEXT.secondsLeft}. ${then}`);
      } else if (m.type === "made") {
        w.removeEventListener("message", on);
        resolve(m);
      } else if (m.type === "failed") {
        w.removeEventListener("message", on);
        resolve({ failed: m.reason ?? "failed" });
      }
    };
    w.addEventListener("message", on);
    cancelMaking = () => {
      w.removeEventListener("message", on);
      resolve("cancelled");
    };
    w.postMessage({ type: "make", edits, maxBytes });
  });
}

let cancelMaking: (() => void) | null = null;

async function make(mode: "replace" | "new"): Promise<void> {
  if (item === null || file === null || busy || !canSave({ support, problem, edits, duration: duration(), busy })) return;
  busy = true;
  cancelAsked = false;
  phase = "make";
  $<HTMLVideoElement>("ce-video").pause();
  say("");
  render();
  $<HTMLButtonElement>("ce-cancel").disabled = false;
  dialog(true);
  await holdScreen();
  const maxBytes = maxBytesFor(mode);
  const made = await makeInWorker(maxBytes, mode);
  cancelMaking = null;
  if (made === "cancelled" || "failed" in made) {
    // Cancel ended the worker, and a codec error leaves it unusable: a fresh one with the clip opened again.
    if (made === "cancelled" || made.failed === "codec") {
      support = await newWorker();
      workerOpened = openInWorker(file);
      await workerOpened;
    }
    finish();
    if (made === "cancelled") say(TEXT.cancelled, undefined, true);
    else if (made.failed === "codec") say(MAKE_FAILED.codec, () => void make(mode));
    else say(MAKE_FAILED[made.failed]);
    return;
  }
  phase = "send";
  const api: Api = (method, path, body) => Dash.api(method, path, body, { timeout: TIMEOUT_MS, terms: "hold" });
  const result = await upload(
    api,
    { mode, itemId: item.id, title: item.title, access: item.access, stamped: item.stamped === true, mp4: new Blob([made.mp4], { type: "video/mp4" }), preview: new Blob([made.preview], { type: "image/jpeg" }), width: made.width, height: made.height, durationMs: made.durationMs },
    {
      cancelled: () => cancelAsked,
      progress: (sent, total) => progress(total > 0 ? sent / total : 0, TEXT.uploading + Math.floor((total > 0 ? sent / total : 0) * 100) + (mode === "replace" ? TEXT.uploadReplace : TEXT.uploadSave)),
      committing: () => {
        phase = "commit";
        $<HTMLButtonElement>("ce-cancel").disabled = true;
        progress(1, TEXT.finishing);
      },
    },
  );
  finish();
  if (result.ok) {
    if (mode === "replace") {
      // The editor goes on with the clip as it is now.
      await load();
      say(TEXT.replaced, undefined, true);
    } else say(TEXT.saved, undefined, true);
    return;
  }
  say(failureText(result.reason), undefined, result.reason === "cancelled");
}

function failureText(reason: UploadFailure): string {
  if (reason === "cancelled") return TEXT.cancelled;
  const mb = Math.floor(limits().restricted / 1_000_000);
  return SEND_FAILED[reason].replace("{mb}", String(mb));
}

function finish(): void {
  busy = false;
  phase = null;
  letScreenGo();
  dialog(false);
  render();
}

function cancel(): void {
  if (phase === "make") {
    worker?.terminate();
    worker = null;
    cancelMaking?.();
  } else if (phase === "send") {
    cancelAsked = true;
    $<HTMLButtonElement>("ce-cancel").disabled = true;
  }
}

function startPage(): void {
  const m = PATH.exec(location.pathname);
  if (m === null) return say(TEXT.notFound);
  id = m[1];
  wire();
  $("ce-cancel").addEventListener("click", cancel);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("ce-dialog").hidden && !$<HTMLButtonElement>("ce-cancel").disabled) cancel();
  });
  void load();
}

Dash.start(() => startPage());

