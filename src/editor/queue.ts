// The web editor's saving (Plan 18, W1): every change of a tour's draft goes through one queue per
// page. The rule it keeps: an author never loses what they typed without being told exactly what,
// and is never stuck.
//
// - At most one write of the tour is in flight. Each carries the revision the draft was at when it
//   was sent, and the revision each answer gives is the one the next write carries (src/draft.ts).
// - Edits made meanwhile wait, and two edits of the same thing (one step, the tour's settings, one
//   chapter's list of steps) merge into one write. A field the server merges one level (a step's
//   card; the settings' theme, zoom, cover, end and autoplay) is merged one level here too, so the
//   page may send only the parts it changed; any other field is replaced.
// - A write that needs another (a step's first spotlight needs the tour's darkening) names it in
//   `after`, and is never sent before it, also once merged into a write that was waiting already.
// - The queue keeps, for every field it has seen, the value the server last had ("base"). On a real
//   conflict (409 tour_changed) the draft is read again and every waiting write is sent again for
//   the fields the server still has as they were; only the fields changed elsewhere are dropped,
//   and the page is told which.
// - A write sent again after no answer may have landed the first time: its 409 (or a 200 with no
//   revision) is checked against the draft before it counts as a conflict.
//
// How each answer ends a write:
//   200 with a revision: saved.
//   200 without one, or 409 for a write sent before: checked against the draft read again.
//   409 tour_changed: the draft moved on; read again and resolved as above.
//   404 "no such tour": the tour is gone; the queue closes for good.
//   404 "no such step" or "no such chapter": that write is dropped and the draft read again.
//   any other 404: held, the write kept first, until retry().
//   402: the paid-plan rule; the queue closes for good.
//   401, 403 terms_required: held, the write kept first, until retry().
//   403 bad_csrf or bad_origin: another session holds this browser; held (the page reloads).
//   429: waits for at least its retry-after; never counted as a failure.
//   no answer, 5xx: tried again after a growing pause; after MAX_TRIES in a row, held until retry().
//   any other answer (400, 413): that write alone is refused and dropped; the rest go on.
//
// Pure: the page hands in how to send a request, how to wait and how to read the draft, so the
// tests drive it with stand-ins. Nothing here touches the document.

/** What a write changes: one step's fields, the tour's settings, or one chapter's steps (order and which stay). */
export type Target = { kind: "step"; stepId: string } | { kind: "settings" } | { kind: "steps"; chapterId: string };

/**
 * One write waiting or in flight: its target, the fields it changes (for "steps", `steps` and the
 * list the page knew, `known`), the keys of the writes it must follow, and whether it is one of
 * many sent together (paced, so a burst does not run into the server's limit at once).
 */
export type Write = { target: Target; body: Record<string, unknown>; after?: string[]; paced?: boolean };

export type Request = { method: "PATCH" | "PUT"; path: string; body: Record<string, unknown> };

/** An answer as the page's request function gives it: status 0 when no answer came (or it timed out). */
export type Answer = { status: number; data: unknown; retryAfter?: string | null };

export type Outcome = "saved" | "verify" | "conflict" | "gone" | "missing" | "hold" | "plan" | "signed_out" | "terms" | "stale_session" | "busy" | "retry" | "refused";

/** How the queue stands, for the page's saved/saving line. */
export type SaveState = "idle" | "saving" | "retrying" | "stopped" | "held" | "closed";

/** Why the queue holds (until retry()) or is closed (for good). */
export type Hold = "" | "failures" | "signed_out" | "terms" | "stale_session" | "plan" | "gone";

/** The draft as read again: its revision, and every field's value by key (as fieldKeysOf names them), with the steps and chapters it has. */
export type Snapshot = { revision: number; values: Map<string, unknown>; steps: Set<string>; chapters: Set<string> };

/** What a draft read gives the queue: the draft, a hold the read was refused for, or null (no answer). */
export type ReadResult = Snapshot | { hold: "signed_out" | "terms" | "plan" | "gone" | "failures"; answer: Answer | null } | null;

/** Why the page is shown a draft read again: a conflict, a write found to have landed, or a step or chapter found missing. */
export type ResolveWhy = "conflict" | "landed" | "missing";

/**
 * What was dropped, by target and field (a merged object's part as "card.title"), so the page can say
 * what. "replaced": a field of a write sent before, found neither as sent nor as before (landed and
 * then overwritten, or never landed: the queue cannot tell which); "conflict": a waiting write's field
 * changed elsewhere.
 */
export type Dropped = { target: Target; fields: string[]; why: "conflict" | "replaced" | "missing" | "refused"; error?: string };

export const MAX_TRIES = 6;
/** Conflicts resolved in a row with no write saved between them before the queue holds (another editor that never stops). */
export const MAX_RESOLVES = 5;
/** The pause between paced writes, in milliseconds. */
export const PACE_MS = 400;

const TOUR_ID = /^tour_[0-9a-f]{24}$/;
const STEP_ID = /^st_[0-9a-f]{24}$/;
const CHAPTER_ID = /^ch_[0-9a-f]{24}$/;

/** The fields the server merges one level into the value it has. */
export const MERGED = { step: ["card"], settings: ["theme", "zoom", "cover", "end", "autoplay"] } as const;

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function keyOf(t: Target): string {
  return t.kind === "step" ? `step:${t.stepId}` : t.kind === "steps" ? `steps:${t.chapterId}` : "settings";
}

/** The fields a write sets, each by its key: "step:<id>.card", "settings.theme", "steps:<chapter id>". */
export function fieldKeysOf(w: Write): string[] {
  if (w.target.kind === "steps") return [keyOf(w.target)];
  const k = keyOf(w.target);
  return Object.keys(w.body).map((f) => `${k}.${f}`);
}

const mergedFor = (t: Target): readonly string[] => (t.kind === "step" ? MERGED.step : t.kind === "settings" ? MERGED.settings : []);

/** Two writes of the same thing as one: a later value replaces the earlier one, but a merged field given as two objects merges one level. */
export function mergeBodies(t: Target, a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  const merged = mergedFor(t);
  for (const k of Object.keys(b)) out[k] = merged.includes(k) && isPlain(a[k]) && isPlain(b[k]) ? { ...(a[k] as object), ...(b[k] as object) } : b[k];
  // Two lists of a chapter's steps: the later list, made from the list the earlier one was made from, so every removal of both is still known.
  if (t.kind === "steps" && Array.isArray(a.known)) out.known = a.known;
  return out;
}

/** The value a field will have once a write lands on `base`: merged one level for a merged field given as an object. */
export function expectedValue(t: Target, field: string, base: unknown, sent: unknown): unknown {
  return mergedFor(t).includes(field) && isPlain(sent) && isPlain(base) ? { ...base, ...sent } : sent;
}

/** Equal as the server would store them: strings compared trimmed (the server trims text), objects key by key. */
export function same(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.trim() === b.trim();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isPlain(a) && isPlain(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
  }
  return a === b;
}

/**
 * The queue with `w` added: merged into a waiting write of the same thing, which keeps its place
 * unless that would put it before a write it must follow, or at the end. A new list of a chapter's
 * steps drops the waiting writes of the steps it removes.
 */
export function enqueue(queue: readonly Write[], w: Write): Write[] {
  const key = keyOf(w.target);
  let out = queue.slice();
  if (w.target.kind === "steps") {
    const kept = Array.isArray(w.body.steps) ? (w.body.steps as unknown[]) : [];
    const known = Array.isArray(w.body.known) ? (w.body.known as unknown[]) : [];
    out = out.filter((q) => !(q.target.kind === "step" && known.includes(q.target.stepId) && !kept.includes(q.target.stepId)));
  }
  const at = out.findIndex((q) => keyOf(q.target) === key);
  let merged: Write;
  if (at === -1) merged = { target: w.target, body: { ...w.body }, ...(w.after ? { after: [...w.after] } : {}), ...(w.paced ? { paced: true } : {}) };
  else {
    const was = out[at];
    const after = [...new Set([...(was.after ?? []), ...(w.after ?? [])])];
    merged = { target: was.target, body: mergeBodies(was.target, was.body, w.body), ...(after.length ? { after } : {}), ...(was.paced && w.paced ? { paced: true } : {}) };
    out.splice(at, 1);
  }
  // Its place: where it was (or the end), but after every write it must follow.
  let place = at === -1 ? out.length : at;
  for (const dep of merged.after ?? []) {
    const d = out.findIndex((q) => keyOf(q.target) === dep);
    if (d >= place) place = d + 1;
  }
  out.splice(place, 0, merged);
  return out;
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

const field = (data: unknown, name: string): unknown => (isPlain(data) ? data[name] : undefined);
export const errorOf = (data: unknown) => (typeof field(data, "error") === "string" ? (field(data, "error") as string) : "");

/** What an answer means for the write it answers; `again` when the write was sent before with no answer. */
export function outcomeOf(a: Answer, again = false): Outcome {
  const code = errorOf(a.data);
  if (a.status === 200) return revisionOf(a.data) === null ? "verify" : "saved";
  if (a.status === 409 && code === "tour_changed") return again ? "verify" : "conflict";
  if (a.status === 404) {
    const detail = field(a.data, "detail");
    return detail === "no such tour" ? "gone" : detail === "no such step" || detail === "no such chapter" ? "missing" : "hold";
  }
  if (a.status === 402) return "plan";
  if (a.status === 401) return "signed_out";
  if (a.status === 403 && code === "terms_required") return "terms";
  if (a.status === 403 && (code === "bad_csrf" || code === "bad_origin")) return "stale_session";
  if (a.status === 429) return "busy";
  if (a.status === 0 || a.status >= 500) return "retry";
  return "refused";
}

/** The pause before try number `tries + 1` of a write, in milliseconds: 1, 2, 4, 8, 15, 15 seconds. */
export function retryDelay(tries: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.max(0, tries - 1));
}

/** How long a 429 asks to wait, in milliseconds: its retry-after in seconds, at least one second. */
export function busyDelay(a: Answer): number {
  const s = typeof a.retryAfter === "string" && /^[0-9]{1,6}$/.test(a.retryAfter.trim()) ? Number(a.retryAfter.trim()) : 0;
  return Math.max(1000, s * 1000);
}

export function revisionOf(data: unknown): number | null {
  const r = field(data, "revision");
  return typeof r === "number" && Number.isSafeInteger(r) && r >= 0 ? r : null;
}

/** The values a 200 answer gives back for the fields of its write, by key: the base after it. */
export function answeredValues(w: Write, data: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const t = w.target;
  if (t.kind === "steps") {
    const steps = field(field(data, "chapter"), "steps");
    if (Array.isArray(steps)) out.set(keyOf(t), steps.map((s) => field(s, "id")));
    return out;
  }
  const holder = t.kind === "step" ? field(data, "step") : field(data, "settings");
  if (!isPlain(holder)) return out;
  for (const f of Object.keys(w.body)) if (Object.hasOwn(holder, f)) out.set(`${keyOf(t)}.${f}`, holder[f]);
  return out;
}

/** A deep copy of a JSON value. */
export function copyOf<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Whether any field of a step differs between two sets of values (the queue's base and the server's, as judging has reached them). */
function stepChanged(id: string, base: ReadonlyMap<string, unknown>, now: ReadonlyMap<string, unknown>): boolean {
  const prefix = `step:${id}.`;
  const keys = new Set([...base.keys(), ...now.keys()].filter((k) => k.startsWith(prefix)));
  for (const k of keys) if (!same(base.get(k), now.get(k))) return true;
  return false;
}

function exists(s: Snapshot, t: Target): boolean {
  return t.kind === "step" ? s.steps.has(t.stepId) : t.kind === "steps" ? s.chapters.has(t.chapterId) : true;
}

/** The fields a write names, a merged field given as an object by each of its keys ("card.title"): how a dropped write is named. */
export function fieldNamesOf(w: Write): string[] {
  if (w.target.kind === "steps") return [];
  const merged = mergedFor(w.target);
  return Object.keys(w.body).flatMap((f) => (merged.includes(f) && isPlain(w.body[f]) ? Object.keys(w.body[f] as object).map((k) => `${f}.${k}`) : [f]));
}

/** How one write came out of a resolve: what of it is sent again (null: nothing), what of it is dropped, and whether the server already has all of it as sent. */
export type Judged = { kept: Write | null; dropped: Dropped[]; done: boolean };

/** A list of steps that only leaves steps out of the one it was made from, keeping their order. */
const onlyRemoves = (steps: readonly string[], known: readonly string[]) => same(steps, known.filter((id) => steps.includes(id)));

/**
 * Every write checked, in order, against a draft read again, as a sequence: each is judged against
 * the server as it will be once the writes before it that are kept have been sent again, and against
 * the base those leave. A field the server has as the queue last saw it is kept (sent again), one it
 * already has as sent is done, one changed elsewhere is dropped; a merged object key by key. So a
 * write that landed never makes a later write of the same field look like another editor's change,
 * and a later write that sets a field back (an undo) is sent after the earlier one it undoes.
 *
 * A list of a chapter's steps is judged by what its PUT would delete now: a list the server has
 * changed elsewhere is dropped (naming each removal it carried that is not already done, or the
 * order); otherwise it is made again from the server's list, leaving out only the steps it removes,
 * and a removed step that was edited elsewhere is kept and its removal named. A write about a step
 * or chapter that is no longer there is dropped whole; one about a step the page removed itself is
 * judged (for the base) but neither sent nor named.
 */
export function judge(writes: readonly Write[], base: ReadonlyMap<string, unknown>, snap: Snapshot, removed: ReadonlySet<string>): Judged[] {
  const b = new Map(base);
  const now = new Map(snap.values);
  const out: Judged[] = [];
  for (const w of writes) {
    const quiet = w.target.kind === "step" && removed.has(w.target.stepId);
    if (!exists(snap, w.target)) {
      out.push({ kept: null, dropped: quiet ? [] : [{ target: w.target, fields: fieldNamesOf(w), why: "missing" }], done: false });
      continue;
    }
    const k = keyOf(w.target);
    if (w.target.kind === "steps") {
      const cur = Array.isArray(now.get(k)) ? (now.get(k) as string[]) : [];
      const was = Array.isArray(b.get(k)) ? (b.get(k) as string[]) : cur;
      const steps = Array.isArray(w.body.steps) ? (w.body.steps as string[]) : [];
      const known = Array.isArray(w.body.known) ? (w.body.known as string[]) : was;
      const removes = known.filter((id) => !steps.includes(id));
      if (same(cur, steps)) {
        b.set(k, cur);
        out.push({ kept: null, dropped: [], done: true });
        continue;
      }
      const pure = onlyRemoves(steps, known);
      if (!same(cur, was)) {
        // Changed elsewhere: dropped, naming each removal not already done (never one another editor made), or the order.
        const still = removes.filter((id) => cur.includes(id));
        const dropped: Dropped[] = [];
        if (still.length > 0) dropped.push({ target: w.target, fields: still, why: "conflict" });
        if (!pure) dropped.push({ target: w.target, fields: [], why: "conflict" });
        if (dropped.length === 0) b.set(k, cur);
        out.push({ kept: null, dropped, done: dropped.length === 0 });
        continue;
      }
      // As before: made again from the server's list, deleting only what this write removes, and never a step edited elsewhere.
      const deletes = cur.filter((id) => removes.includes(id));
      const held = deletes.filter((id) => stepChanged(id, b, now));
      const gone = deletes.filter((id) => !held.includes(id));
      const list = pure ? cur.filter((id) => !gone.includes(id)) : [...steps.filter((id) => cur.includes(id)), ...cur.filter((id) => !steps.includes(id) && !gone.includes(id))];
      const dropped: Dropped[] = held.length > 0 ? [{ target: w.target, fields: held, why: "conflict" }] : [];
      if (same(list, cur)) {
        out.push({ kept: null, dropped, done: dropped.length === 0 });
        continue;
      }
      now.set(k, list);
      b.set(k, list);
      out.push({ kept: { ...w, body: { ...w.body, steps: list, known: cur } }, dropped, done: false });
      continue;
    }
    const body: Record<string, unknown> = {};
    const lost: string[] = [];
    for (const f of Object.keys(w.body)) {
      const fk = `${k}.${f}`;
      const cur = now.get(fk);
      const was = b.has(fk) ? b.get(fk) : cur;
      const sent = w.body[f];
      if (mergedFor(w.target).includes(f) && isPlain(sent) && (isPlain(cur) || isPlain(was))) {
        // A part of a merged object: each of its keys on its own (an object the server lacks has none of them).
        const c = isPlain(cur) ? cur : {};
        const v = isPlain(was) ? was : {};
        const part: Record<string, unknown> = {};
        // Keys found as sent take the server's value; an object the base lacked is the server's whole (it was made from this write).
        const doneBase: Record<string, unknown> = isPlain(was) ? { ...v } : { ...c };
        for (const key of Object.keys(sent)) {
          if (same(c[key], sent[key])) doneBase[key] = c[key];
          else if (same(c[key], v[key])) part[key] = sent[key];
          else lost.push(`${f}.${key}`);
        }
        if (Object.keys(part).length > 0) {
          body[f] = part;
          if (!quiet) {
            now.set(fk, { ...c, ...part });
            Object.assign(doneBase, part);
          }
        }
        b.set(fk, doneBase);
        continue;
      }
      const expected = expectedValue(w.target, f, was, sent);
      if (same(cur, expected)) b.set(fk, cur);
      else if (same(cur, was)) {
        body[f] = sent;
        if (!quiet) {
          now.set(fk, expected);
          b.set(fk, expected);
        }
      } else lost.push(f);
    }
    const done = Object.keys(body).length === 0 && lost.length === 0;
    if (quiet) {
      out.push({ kept: null, dropped: [], done });
      continue;
    }
    out.push({ kept: Object.keys(body).length > 0 ? { ...w, body } : null, dropped: lost.length > 0 ? [{ target: w.target, fields: lost, why: "conflict" }] : [], done });
  }
  return out;
}

/** Every write checked against a draft read again (judge), as what is sent again and what is dropped. */
export function resolve(writes: readonly Write[], base: ReadonlyMap<string, unknown>, snap: Snapshot, removed: ReadonlySet<string>): { kept: Write[]; dropped: Dropped[] } {
  const all = judge(writes, base, snap, removed);
  return { kept: all.flatMap((j) => (j.kept !== null ? [j.kept] : [])), dropped: all.flatMap((j) => j.dropped) };
}

export type SaverHooks = {
  /** Sends one request; resolves with status 0 when no answer came in time (it never rejects for that). */
  send: (r: Request) => Promise<Answer>;
  wait: (ms: number, then: () => void) => void;
  /** Reads the draft again. */
  read: () => Promise<ReadResult>;
  saved?: (w: Write) => void;
  /**
   * The draft was read again and every write checked: what is kept and what was dropped, with the
   * draft as read, why it was read, and whether the page is rebuilt from it (false only for a write
   * sent before found landed exactly at its revision + 1, nothing of it kept or dropped and no waiting
   * write dropped: the page already shows that draft).
   */
  resolved?: (kept: readonly Write[], dropped: readonly Dropped[], snap: Snapshot, why: ResolveWhy, rebuild: boolean) => void;
  /** A 429 asked to wait this long, in milliseconds, before saving goes on. */
  waiting?: (ms: number) => void;
  /** A write was refused alone and dropped. */
  refused?: (d: Dropped) => void;
  /** The queue holds, or closed for good; with the answer that made it, when one did, and how many writes were waiting then (in flight included). */
  held?: (why: Hold, a: Answer | null, waiting: number) => void;
  state?: (s: SaveState) => void;
};

export type Saver = {
  add: (w: Write) => void;
  /** Goes on after a hold. */
  retry: () => void;
  busy: () => boolean;
  /** Whether the draft is being read again (what is added meanwhile is checked against it with the rest). */
  reading: () => boolean;
  state: () => SaveState;
  why: () => Hold;
  revision: () => number;
  /** The value the server last had for a field (a copy). */
  base: (key: string) => unknown;
  /** Starts over from a draft read again: its revision and values, nothing waiting. */
  reset: (snap: Snapshot) => void;
  /** Holds new writes back (while a publish runs) or lets them go again. */
  hold: (on: boolean) => void;
  /** A step the page removed: its waiting writes go, and any later one is ignored. */
  removeStep: (stepId: string) => void;
  /** Closes the queue for good (the tour was found gone, or the plan refused, outside a write). */
  close: (why: "plan" | "gone") => void;
  pending: () => readonly Write[];
};

export function createSaver(tourId: string, first: Snapshot, hooks: SaverHooks): Saver {
  let rev = first.revision;
  let base = new Map(first.values);
  let queue: Write[] = [];
  let flying: { w: Write; rev: number; again: boolean } | null = null;
  let tries = 0;
  let st: SaveState = "idle";
  let why: Hold = "";
  let held = false;
  let reading = false;
  // A write held while its landing is in doubt (sent before, maybe landed), or a draft read that was
  // cut off: kept apart from the waiting writes (nothing is merged into it) and taken up again as it
  // was by retry(), its revision and its sent-before state kept, so the read that finally answers
  // judges it in sequence with what waits behind it.
  let parked: Write | null = null;
  let resume: (() => void) | null = null;
  let lastPaced = false;
  let resolves = 0;
  // While the page is told of a resolve: a write it adds then waits until the queue has settled.
  let telling = false;
  const removed = new Set<string>();
  // Raised by reset, so an answer to a request sent before it changes nothing.
  let epoch = 0;

  function set(s: SaveState): void {
    if (s === st) return;
    st = s;
    hooks.state?.(s);
  }

  function stop(h: Hold, keep: Write | null, a: Answer | null = null, again: (() => void) | null = null): void {
    const closing = h === "plan" || h === "gone";
    if (again !== null && !closing) {
      parked = keep;
      resume = again;
    } else if (keep !== null) queue.unshift(keep);
    flying = null;
    reading = false;
    why = h;
    set(h === "plan" || h === "gone" ? "closed" : h === "failures" ? "stopped" : "held");
    hooks.held?.(h, a, queue.length + (parked !== null ? 1 : 0));
  }

  function pump(): void {
    if (flying !== null || why !== "" || held || reading) return;
    const w = queue.shift();
    if (w === undefined) {
      lastPaced = false;
      set("idle");
      return;
    }
    flying = { w, rev, again: false };
    if (st !== "retrying") set("saving");
    if (w.paced && lastPaced) {
      // A paced write waits a moment after the one before it.
      const mine = epoch;
      hooks.wait(PACE_MS, () => {
        if (mine === epoch) send(false);
      });
      return;
    }
    send(false);
  }

  function send(again: boolean): void {
    if (flying === null) return;
    const f = flying;
    f.rev = rev;
    f.again = f.again || again;
    lastPaced = !!f.w.paced;
    const mine = epoch;
    let req: Request;
    try {
      req = requestOf(tourId, f.w, rev);
    } catch {
      flying = null;
      hooks.refused?.({ target: f.w.target, fields: Object.keys(f.w.body), why: "refused" });
      return pump();
    }
    hooks.send(req).then(
      (a) => answered(mine, a),
      () => answered(mine, { status: 0, data: null }),
    );
  }

  function savedNow(w: Write, values: Map<string, unknown>, next: number): void {
    rev = next;
    for (const [k, v] of values) base.set(k, v);
    tries = 0;
    resolves = 0;
    flying = null;
    hooks.saved?.(w);
    set(queue.length > 0 ? "saving" : "idle");
    pump();
  }

  /**
   * Reads the draft and checks every write against it; `checking` is the write in flight, and `rev`
   * the revision it was sent at when its own landing is in doubt (else -1). That write is judged
   * with the waiting ones, by the same rule, field by field: as sent, done; as before, kept (sent
   * again); otherwise dropped and named ("replaced"). It counts as saved when none of its fields was
   * kept.
   */
  function reread(mine: number, checking: { w: Write; rev: number } | null, extra: Dropped[] = []): void {
    reading = true;
    // Taken up again after a hold: the same write, still in doubt, read again.
    const readAgain = () => {
      flying = checking !== null ? { w: checking.w, rev: checking.rev, again: checking.rev >= 0 } : null;
      reread(epoch, checking, extra);
    };
    hooks.read().then(
      (got) => {
        if (mine !== epoch) return;
        reading = false;
        if (got !== null && "hold" in got) return stop(got.hold, checking !== null ? checking.w : null, got.answer, readAgain);
        if (got === null) {
          // No answer: the draft is read again after a pause, the write still in doubt (nothing merged into it, nothing sent meanwhile).
          tries++;
          if (tries >= MAX_TRIES) return stop("failures", checking !== null ? checking.w : null, null, readAgain);
          reading = true;
          set("retrying");
          return hooks.wait(retryDelay(tries), () => {
            if (mine === epoch) reread(mine, checking, extra);
          });
        }
        const snap = got;
        let why: ResolveWhy = extra.length > 0 ? "missing" : "conflict";
        let rebuild = true;
        let kept: Write[];
        let dropped: Dropped[];
        // The write in flight first, then the waiting ones, judged as one sequence (judge).
        const all = judge(checking !== null ? [checking.w, ...queue] : queue, base, snap, removed);
        const mineOut = checking !== null ? all[0] : null;
        const rest = checking !== null ? all.slice(1) : all;
        const restDropped = rest.flatMap((j) => j.dropped);
        kept = all.flatMap((j) => (j.kept !== null ? [j.kept] : []));
        dropped = [...(mineOut?.dropped ?? []), ...restDropped];
        if (checking !== null && mineOut !== null && checking.rev >= 0) {
          // A write sent before: its fields found neither as sent nor as before are "replaced"; a list held back over a removed step edited elsewhere keeps "conflict" (its list was as before, so it never landed).
          const listAsBefore = (d: Dropped) => d.target.kind === "steps" && same(snap.values.get(keyOf(d.target)), base.get(keyOf(d.target)));
          dropped = [...mineOut.dropped.map((d): Dropped => (d.why === "conflict" && !listAsBefore(d) ? { ...d, why: "replaced" } : d)), ...restDropped];
          const done = mineOut.done;
          // Saved when nothing of it is sent again: all of it found as sent, or what is not was replaced (and named).
          if (mineOut.kept === null && (done || mineOut.dropped.length > 0) && !mineOut.dropped.some((d) => d.why === "missing")) {
            tries = 0;
            resolves = 0;
            hooks.saved?.(checking.w);
          }
          if (done) why = "landed";
          rebuild = !(done && snap.revision === checking.rev + 1 && restDropped.length === 0 && extra.length === 0);
        }
        flying = null;
        rev = snap.revision;
        base = new Map(snap.values);
        queue = kept;
        tries = 0;
        // A step removed here that the draft still has, and that no write still removes, is a step again.
        const removing = new Set<string>();
        for (const q of queue) if (q.target.kind === "steps" && Array.isArray(q.body.known) && Array.isArray(q.body.steps)) for (const id of q.body.known as string[]) if (!(q.body.steps as string[]).includes(id)) removing.add(id);
        for (const id of [...removed]) if (snap.steps.has(id) && !removing.has(id)) removed.delete(id);
        telling = true;
        try {
          hooks.resolved?.(kept.slice(), [...extra, ...dropped], snap, why, rebuild);
        } catch {
          // The page failed to show the draft: the queue holds with its writes kept (Try again goes on), never stuck.
          telling = false;
          return stop("failures", null);
        } finally {
          telling = false;
        }
        // Only conflicts that kept something count toward the bound (one that dropped everything leaves nothing to send).
        if (why !== "landed" && kept.length > 0) {
          resolves++;
          if (resolves >= MAX_RESOLVES && queue.length > 0) return stop("failures", null);
        }
        set(queue.length > 0 ? "saving" : "idle");
        pump();
      },
      () => {
        if (mine !== epoch) return;
        reading = false;
        stop("failures", checking !== null ? checking.w : null, null, readAgain);
      },
    );
  }

  function answered(mine: number, a: Answer): void {
    if (mine !== epoch || flying === null) return;
    const f = flying;
    // A hold of a write sent before: taken up again as it was (sent again as a retry, so a 409 is checked, not taken for a conflict).
    const doubt = f.again
      ? () => {
          flying = { w: f.w, rev: f.rev, again: true };
          send(true);
        }
      : null;
    const fields = f.w.target.kind === "steps" ? [] : Object.keys(f.w.body);
    switch (outcomeOf(a, f.again)) {
      case "saved":
        return savedNow(f.w, answeredValues(f.w, a.data), revisionOf(a.data) as number);
      case "verify":
        return reread(mine, { w: f.w, rev: f.rev });
      case "conflict":
        return reread(mine, { w: f.w, rev: -1 });
      case "missing":
        flying = null;
        return reread(mine, null, [{ target: f.w.target, fields: fieldNamesOf(f.w), why: "missing" }]);
      case "hold":
        // A 404 that is not the API's own word for a step or a chapter: nothing is dropped on it.
        return stop("failures", f.w, a, doubt);
      case "gone":
        return stop("gone", f.w, a);
      case "plan":
        return stop("plan", f.w, a);
      case "signed_out":
        return stop("signed_out", f.w, a, doubt);
      case "terms":
        return stop("terms", f.w, a, doubt);
      case "stale_session":
        return stop("stale_session", f.w, a, doubt);
      case "busy":
        // Waited for as the server asks; never counted as a failure.
        set("retrying");
        hooks.waiting?.(busyDelay(a));
        return hooks.wait(busyDelay(a), () => {
          if (mine === epoch) send(true);
        });
      case "retry":
        tries++;
        if (tries >= MAX_TRIES) return stop("failures", f.w, null, doubt);
        set("retrying");
        return hooks.wait(retryDelay(tries), () => {
          if (mine === epoch) send(true);
        });
      default: {
        flying = null;
        const detail = field(a.data, "detail");
        hooks.refused?.({ target: f.w.target, fields, why: "refused", error: typeof detail === "string" ? detail : errorOf(a.data) });
        set(queue.length > 0 ? "saving" : "idle");
        return pump();
      }
    }
  }

  return {
    add(w) {
      if (w.target.kind === "step" && removed.has(w.target.stepId)) return;
      if (why === "plan" || why === "gone") return;
      // A copy: nothing the page holds is ever the same object as what the queue holds.
      queue = enqueue(queue, { ...w, body: copyOf(w.body) });
      if (flying === null && why === "" && !held && !reading && !telling) pump();
      else if (st === "idle") set("saving");
    },
    retry() {
      if (why === "" || why === "plan" || why === "gone" || flying !== null) return;
      why = "";
      tries = 0;
      resolves = 0;
      set("saving");
      const again = resume;
      resume = null;
      parked = null;
      if (again !== null) again();
      else pump();
    },
    busy: () => flying !== null || queue.length > 0 || reading || parked !== null,
    reading: () => reading,
    state: () => st,
    why: () => why,
    revision: () => rev,
    base: (key) => copyOf(base.get(key)),
    reset(snap) {
      epoch++;
      rev = snap.revision;
      base = new Map(snap.values);
      queue = [];
      flying = null;
      parked = null;
      resume = null;
      tries = 0;
      reading = false;
      resolves = 0;
      if (why !== "plan" && why !== "gone") {
        why = "";
        set("idle");
      }
    },
    hold(on) {
      held = on;
      if (!on) pump();
    },
    removeStep(stepId) {
      removed.add(stepId);
      queue = queue.filter((q) => !(q.target.kind === "step" && q.target.stepId === stepId));
    },
    close(h) {
      epoch++;
      reading = false;
      if (flying !== null) queue.unshift(flying.w);
      if (parked !== null) queue.unshift(parked);
      parked = null;
      resume = null;
      stop(h, null);
    },
    pending: () => (parked !== null ? [parked, ...queue] : queue),
  };
}
