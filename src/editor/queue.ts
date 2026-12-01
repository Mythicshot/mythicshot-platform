// The web editor's saving (Plan 18, W1): every change of a tour's draft goes through one queue per
// page, so at most one write of the tour is in flight at a time, each write carries the revision
// the draft was at when it was sent, and the revision each answer gives is the one the next write
// carries (src/draft.ts). Edits made while a write is in flight wait in the queue, and two edits of
// the same thing (the same step, the tour's settings, or the same chapter's list of steps) merge
// into one write: a later value of a field replaces the earlier one. The page always sends a
// field's whole value (the whole card, the whole theme), so replacing a field is exactly what the
// server's own merge does with it.
//
// How an answer ends a write:
//   200: saved; the answer's revision is the draft's now.
//   409 tour_changed: the draft moved on (another tab, the app, the Chapters box). The queue stops
//     and drops what waits, and the page reads the draft again and says so: nothing is written
//     over the other change.
//   404: the tour, step or chapter is gone (deleted elsewhere). The queue stops; the page keeps
//     what it shows and says so.
//   402: the paid-plan rule (editor_not_in_plan, or subscription_ended for a read-only workspace).
//     The queue stops.
//   401: signed out. The queue stops.
//   no answer, 5xx, 429: tried again after a pause that grows, the write and everything after it
//     kept as they are; after MAX_TRIES in a row the queue stops and waits for retry().
//   any other answer (400, 403, 413): the write is refused and dropped, and the queue stops for the
//     page to read the draft again.
//
// Pure: the page hands in how to send a request and how to wait, so the tests drive it with
// stand-ins. Nothing here touches the document.

/** What a write changes: one step's fields, the tour's settings, or one chapter's steps (order and which stay). */
export type Target = { kind: "step"; stepId: string } | { kind: "settings" } | { kind: "steps"; chapterId: string };

/** One write waiting or in flight: its target and the fields it changes (a step list for "steps"), without the revision. */
export type Write = { target: Target; body: Record<string, unknown> };

/** The request a write is sent as. */
export type Request = { method: "PATCH" | "PUT"; path: string; body: Record<string, unknown> };

/** An answer as the page's request function gives it: status 0 when no answer came. */
export type Answer = { status: number; data: unknown };

export type Outcome = "saved" | "conflict" | "gone" | "plan" | "signed_out" | "retry" | "refused";

/** How the queue stands, for the page's saved/saving line. */
export type SaveState = "idle" | "saving" | "retrying" | "stopped";

/** Tries of one write in a row, with no answer or a passing failure, before the queue stops and waits for retry(). */
export const MAX_TRIES = 6;

const TOUR_ID = /^tour_[0-9a-f]{24}$/;
const STEP_ID = /^st_[0-9a-f]{24}$/;
const CHAPTER_ID = /^ch_[0-9a-f]{24}$/;

/** The key two writes of the same thing share. */
export function keyOf(t: Target): string {
  return t.kind === "step" ? `step:${t.stepId}` : t.kind === "steps" ? `steps:${t.chapterId}` : "settings";
}

/** Two writes of the same thing as one: a later value of each field replaces the earlier one. */
export function mergeBodies(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  return { ...a, ...b };
}

/**
 * The queue with `w` added: merged into a waiting write of the same thing, which keeps its place,
 * or at the end. A new list of a chapter's steps drops the waiting writes of the steps it leaves
 * out, which no longer exist once it is saved.
 */
export function enqueue(queue: readonly Write[], w: Write): Write[] {
  const key = keyOf(w.target);
  let out = queue.slice();
  if (w.target.kind === "steps") {
    const kept = Array.isArray(w.body.steps) ? (w.body.steps as unknown[]) : [];
    const removed = (q: Write) => q.target.kind === "step" && removedFrom(w, q.target.stepId, kept);
    out = out.filter((q) => !removed(q));
  }
  const at = out.findIndex((q) => keyOf(q.target) === key);
  if (at === -1) out.push({ target: w.target, body: { ...w.body } });
  else out[at] = { target: out[at].target, body: mergeBodies(out[at].body, w.body) };
  return out;
}

/** Whether a list of a chapter's steps removes this step: it was in the chapter's list the page knew and is not kept. */
function removedFrom(w: Write, stepId: string, kept: unknown[]): boolean {
  const known = Array.isArray(w.body.known) ? (w.body.known as unknown[]) : [];
  return known.includes(stepId) && !kept.includes(stepId);
}

/** The request for a write at `revision`; throws on an id of the wrong shape, so no path is ever made of anything else. */
export function requestOf(tourId: string, w: Write, revision: number): Request {
  if (!TOUR_ID.test(tourId)) throw new TypeError("tour id");
  const base = `/api/v1/tours/${tourId}`;
  const t = w.target;
  if (t.kind === "step") {
    if (!STEP_ID.test(t.stepId)) throw new TypeError("step id");
    return { method: "PATCH", path: `${base}/steps/${t.stepId}`, body: { revision, ...w.body } };
  }
  if (t.kind === "steps") {
    if (!CHAPTER_ID.test(t.chapterId)) throw new TypeError("chapter id");
    return { method: "PUT", path: `${base}/chapters/${t.chapterId}/steps`, body: { revision, steps: w.body.steps } };
  }
  return { method: "PATCH", path: `${base}/settings`, body: { revision, ...w.body } };
}

const errorOf = (data: unknown) => (data !== null && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : "");

/** What an answer means for the write it answers. */
export function outcomeOf(a: Answer): Outcome {
  if (a.status === 200) return "saved";
  if (a.status === 409 && errorOf(a.data) === "tour_changed") return "conflict";
  if (a.status === 404) return "gone";
  if (a.status === 402) return "plan";
  if (a.status === 401) return "signed_out";
  if (a.status === 0 || a.status === 429 || a.status >= 500) return "retry";
  return "refused";
}

/** The pause before try number `tries + 1` of a write, in milliseconds: 1, 2, 4, 8, 15, 15 seconds. */
export function retryDelay(tries: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.max(0, tries - 1));
}

/** The revision a 200 answer gives, or null when it has none of the right shape. */
export function revisionOf(data: unknown): number | null {
  const r = data !== null && typeof data === "object" ? (data as { revision?: unknown }).revision : undefined;
  return typeof r === "number" && Number.isSafeInteger(r) && r >= 0 ? r : null;
}

export type SaverHooks = {
  /** Sends one request; resolves with status 0 when no answer came (it never rejects for that). */
  send: (r: Request) => Promise<Answer>;
  /** Waits, then calls back; the tests give a stand-in. */
  wait: (ms: number, then: () => void) => void;
  /** A write was saved: its target, what it sent, and the answer's data. */
  saved?: (w: Write, data: unknown) => void;
  /** The queue stopped: why, the write that was in flight, and its answer. */
  stopped?: (why: Exclude<Outcome, "saved" | "retry">, w: Write, a: Answer) => void;
  /** The queue's state changed. */
  state?: (s: SaveState) => void;
};

export type Saver = {
  /** Adds a change to the queue and starts it when nothing is in flight. */
  add: (w: Write) => void;
  /** Starts again after it stopped for failures (MAX_TRIES), from the write that failed. */
  retry: () => void;
  /** Whether anything is waiting or in flight: the page warns before it is left. */
  busy: () => boolean;
  state: () => SaveState;
  /** The draft's revision as the last answer gave it. */
  revision: () => number;
  /** Starts over from a draft read again: a new revision, nothing waiting, not stopped. */
  reset: (revision: number) => void;
  /** Holds new writes back (while a publish runs) or lets them go again. */
  hold: (on: boolean) => void;
  /** What waits, for the tests. */
  pending: () => readonly Write[];
};

/** One queue of writes for one tour, from the draft's `revision`. */
export function createSaver(tourId: string, revision: number, hooks: SaverHooks): Saver {
  let rev = revision;
  let queue: Write[] = [];
  let flying: Write | null = null;
  let tries = 0;
  let st: SaveState = "idle";
  let held = false;
  let halted = false;
  // Raised by reset, so an answer to a request sent before it changes nothing.
  let epoch = 0;

  function set(s: SaveState): void {
    if (s === st) return;
    st = s;
    hooks.state?.(s);
  }

  function pump(): void {
    if (flying !== null || halted || held) return;
    const w = queue.shift();
    if (w === undefined) {
      set("idle");
      return;
    }
    flying = w;
    if (st !== "retrying") set("saving");
    send(w);
  }

  function send(w: Write): void {
    const mine = epoch;
    let req: Request;
    try {
      req = requestOf(tourId, w, rev);
    } catch {
      // A write the page made of something else: never sent.
      flying = null;
      halted = true;
      set("stopped");
      hooks.stopped?.("refused", w, { status: 0, data: null });
      return;
    }
    hooks.send(req).then(
      (a) => answered(mine, w, a),
      () => answered(mine, w, { status: 0, data: null }),
    );
  }

  function answered(mine: number, w: Write, a: Answer): void {
    if (mine !== epoch) return;
    const out = outcomeOf(a);
    const next = out === "saved" ? revisionOf(a.data) : null;
    if (out === "saved" && next !== null) {
      rev = next;
      tries = 0;
      flying = null;
      hooks.saved?.(w, a.data);
      set(queue.length > 0 ? "saving" : "idle");
      pump();
      return;
    }
    if (out === "retry" || (out === "saved" && next === null)) {
      tries++;
      if (tries >= MAX_TRIES) {
        // Kept at the front, to be sent first on retry().
        queue.unshift(w);
        flying = null;
        halted = true;
        set("stopped");
        return;
      }
      set("retrying");
      hooks.wait(retryDelay(tries), () => {
        if (mine !== epoch) return;
        send(w);
      });
      return;
    }
    // Conflict, gone, the plan, signed out or refused: nothing more is sent until the page starts over.
    flying = null;
    halted = true;
    if (out === "conflict") queue = [];
    set("stopped");
    hooks.stopped?.(out as Exclude<Outcome, "saved" | "retry">, w, a);
  }

  return {
    add(w) {
      queue = enqueue(queue, w);
      if (flying === null && !halted && !held) pump();
      else if (st === "idle" && !held) set("saving");
    },
    retry() {
      if (!halted || flying !== null) return;
      halted = false;
      tries = 0;
      pump();
    },
    busy: () => flying !== null || queue.length > 0,
    state: () => st,
    revision: () => rev,
    reset(revision) {
      epoch++;
      rev = revision;
      queue = [];
      flying = null;
      tries = 0;
      halted = false;
      set("idle");
    },
    hold(on) {
      held = on;
      if (!on) pump();
    },
    pending: () => queue,
  };
}
