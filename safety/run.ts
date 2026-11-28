// One run of the safety copy (docs/runbook-cloudflare.md, "A safety copy of the files").
//
// The copy bucket holds, under fixed prefixes:
//   private/<key>            a copy of <key> in the private live bucket, written once
//   public/<key>             a copy of <key> in the public live bucket, written once
//   missing/<side>/<key>     an empty marker: its own upload time is when <key> was first seen
//                            missing from that side's live bucket
//   restore/<side>/<key>     a restore request, written by the operator
//   restored/<side>/<key>    the result of a request, a small JSON body
//   state/run.json           the lease and the position of the current pass
//   state/last-run.json      the summary of the last run that held the lease
// Everything under private/ and public/ is written exactly once and deleted only by the
// expiry step, so the operator can lock those two prefixes; the rest is outside the lock.
//
// A run (1) answers the restore requests, then (2) walks each side in key order, from where
// the last run stopped, comparing three listings at once: the live bucket, the copy of that
// side and that side's markers. For every key that gives:
//   live, no copy           copy it (streamed, with its HTTP metadata), drop any marker
//   live and copy           compare the copy's record of the source etag and size; drop any marker
//   copy, no live, no marker  a new missing marker (subject to the two guards below)
//   copy and marker, no live  delete the copy, then the marker, once the marker is old enough
//   marker only             delete the marker (its copy is already gone)
// Every storage call counts against SAFETY_CALL_BUDGET; a run that reaches it stops at the
// last key it finished, and the next run carries on from there.
import { checkKey } from "../src/ports.ts";

/**
 * The most storage calls one run makes, every R2 call counting one. Cloudflare's Free plan
 * allows 50 subrequests per invocation and counts each R2 call as one
 * (https://developers.cloudflare.com/workers/platform/limits/); this is the same 40 the app
 * holds every request to (src/budget.ts), so the Worker fits on every plan, and a large
 * backlog is spread over several runs.
 */
export const SAFETY_CALL_BUDGET = 40;
/** Calls kept back from the start for the end of a run: the lease release and the summary. */
const FINISH_CALLS = 2;
/** The most calls the restore requests may take in one run, so copying always moves on. */
const RESTORE_CALLS = 20;
/** The calls one restore request may need: read the copy, look at the live key, write it, two tidy-ups. */
const RESTORE_COST = 5;
/** Objects per listing page; R2 gives at most 1,000. */
const PAGE = 1000;
/**
 * How long a lease lasts. A scheduled run on Cloudflare stops after at most 15 minutes of wall
 * time (Workers limits page), and a run starts no new step after WORK_MS, so a run never
 * outlives its lease and two runs never work at once.
 */
export const LEASE_MS = 30 * 60_000;
/** A run starts no new step after this long. */
export const WORK_MS = 10 * 60_000;
/** How many failures a summary names with their key. */
const FAILURES_NAMED = 5;
const DAY_MS = 24 * 60 * 60_000;

export const STATE_KEY = "state/run.json";
export const LAST_RUN_KEY = "state/last-run.json";
export const SIDES = ["private", "public"] as const;
export type Side = (typeof SIDES)[number];

/** The calls the Worker makes on a bucket. */
export type Bucket = Pick<R2Bucket, "list" | "get" | "head" | "put" | "delete">;
export type Buckets = { livePrivate: Bucket; livePublic: Bucket; copy: Bucket };

export type Settings = {
  retentionDays: number;
  maxNewMissingPercent: number;
  /** A UTC date (YYYY-MM-DD) on which the share guard may be passed, or null. */
  allowMassMissingOn: string | null;
};

/** The vars, read strictly. A value that cannot be used names its setting and stops the run. */
export function readSettings(env: Record<string, unknown>): Settings | { misconfigured: string } {
  const text = (name: string): string => {
    const v = env[name];
    return typeof v === "string" ? v.trim() : "";
  };
  const whole = (name: string, fallback: number, min: number, max: number): number | null => {
    const v = text(name);
    if (v === "") return fallback;
    if (!/^\d{1,4}$/.test(v)) return null;
    const n = Number(v);
    return n >= min && n <= max ? n : null;
  };
  const retentionDays = whole("SAFETY_RETENTION_DAYS", 30, 1, 3650);
  if (retentionDays === null) return { misconfigured: "SAFETY_RETENTION_DAYS" };
  const maxNewMissingPercent = whole("SAFETY_MAX_NEW_MISSING_PERCENT", 20, 0, 100);
  if (maxNewMissingPercent === null) return { misconfigured: "SAFETY_MAX_NEW_MISSING_PERCENT" };
  const allow = text("SAFETY_ALLOW_MASS_MISSING");
  if (allow !== "" && !isUtcDate(allow)) return { misconfigured: "SAFETY_ALLOW_MASS_MISSING" };
  return { retentionDays, maxNewMissingPercent, allowMassMissingOn: allow === "" ? null : allow };
}

function isUtcDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** True if `key` is one the app itself could have written: the rule of src/ports.ts. */
export function isAppKey(key: string): boolean {
  try {
    checkKey(key);
    return true;
  } catch {
    return false;
  }
}

/** The position of the current pass and the lease, kept in STATE_KEY. */
type RunState = {
  v: 1;
  holder: string | null;
  expiresAt: number;
  /** The side the pass is on, and the last key finished there ("" for none yet). */
  side: Side;
  after: string;
  /** Copy objects counted on each side by the last pass that finished it, or null. */
  totals: Record<Side, number | null>;
  /** This pass so far: copy objects seen, and new markers made, on each side. */
  pass: Record<Side, { seen: number; newMissing: number }>;
};

function freshState(): RunState {
  return {
    v: 1,
    holder: null,
    expiresAt: 0,
    side: "private",
    after: "",
    totals: { private: null, public: null },
    pass: { private: { seen: 0, newMissing: 0 }, public: { seen: 0, newMissing: 0 } },
  };
}

/** Reads a stored state, or a fresh one for anything that is not a state this code wrote. */
function parseState(text: string): RunState {
  try {
    const s = JSON.parse(text) as RunState;
    const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    const ok =
      s?.v === 1 &&
      (s.holder === null || typeof s.holder === "string") &&
      typeof s.expiresAt === "number" &&
      SIDES.includes(s.side) &&
      typeof s.after === "string" &&
      (s.after === "" || isAppKey(s.after)) &&
      SIDES.every((side) => (s.totals?.[side] === null || count(s.totals?.[side])) && count(s.pass?.[side]?.seen) && count(s.pass?.[side]?.newMissing));
    return ok ? s : freshState();
  } catch {
    return freshState();
  }
}

export type Failure = { step: string; side?: Side; key?: string; error: string };

export type Summary = {
  event: "safety-copy";
  at: string;
  /** true: this run reached the end of the pass; false: the next run carries on. */
  finished: boolean;
  copied: number;
  alreadyThere: number;
  changedKept: number;
  newlyMissing: number;
  /** New missing markers not made because a guard held them back. */
  heldBack: number;
  reappeared: number;
  expired: number;
  restored: number;
  skipped: number;
  notInCopy: number;
  /** Markers removed whose copy was already gone. */
  orphanMarkers: number;
  /** Live objects listed but gone before they could be read. */
  vanished: number;
  /** Keys the app's rule refuses, found in a listing and left alone. */
  ignored: number;
  failed: number;
  suspicious: { side: Side; why: "empty-live-listing" | "large-share" }[];
  calls: number;
  /** The first few failures, with their keys. */
  failures: Failure[];
};

function emptySummary(at: number): Summary {
  return {
    event: "safety-copy",
    at: new Date(at).toISOString(),
    finished: false,
    copied: 0,
    alreadyThere: 0,
    changedKept: 0,
    newlyMissing: 0,
    heldBack: 0,
    reappeared: 0,
    expired: 0,
    restored: 0,
    skipped: 0,
    notInCopy: 0,
    orphanMarkers: 0,
    vanished: 0,
    ignored: 0,
    failed: 0,
    suspicious: [],
    calls: 0,
    failures: [],
  };
}

export type RunResult =
  | { outcome: "ran"; summary: Summary; leaseLost: boolean }
  | { outcome: "busy"; calls: number }
  | { outcome: "misconfigured"; setting: string; calls: number }
  | { outcome: "error"; error: string; calls: number };

/** Thrown before a call that the budget cannot pay for. */
class OutOfCalls extends Error {}
/** Thrown when a listing fails: the side stops for this run, and nothing is decided from it. */
class ListingFailed extends Error {}

/**
 * The run's calls. Every call through the buckets is charged here by the wrapper in
 * `charged`, so the count is exact; the steps check `can` for their whole cost before they
 * start, and `held` keeps calls back for the end of the run and for the markers to be made.
 */
class Calls {
  used = 0;
  held = FINISH_CALLS;
  constructor(readonly limit: number) {}
  can(n: number): boolean {
    return this.used + this.held + n <= this.limit;
  }
  /** Throws OutOfCalls unless `n` calls are free. */
  need(n: number): void {
    if (!this.can(n)) throw new OutOfCalls();
  }
  /** Frees `n` held calls, to be made now or not at all. */
  release(n: number): void {
    this.held -= n;
  }
  /** Charged by the wrapper for every call; refuses any call past the limit, as a last net. */
  charge(): void {
    if (this.used + 1 > this.limit) throw new OutOfCalls();
    this.used++;
  }
}

function message(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

type Item = { key: string; obj: R2Object };

/** One listing, walked in key order a page at a time, with the prefix taken off each key. */
class Listing {
  private buf: Item[] = [];
  private cursor: string | undefined;
  private started = false;
  private done = false;
  /** Objects the listing returned before any was left out. */
  raw = 0;
  constructor(
    private readonly bucket: Bucket,
    private readonly prefix: string,
    private readonly after: string,
    private readonly withMeta: boolean,
    private readonly calls: Calls,
    private readonly ignored: () => void,
  ) {}

  async peek(): Promise<Item | null> {
    while (this.buf.length === 0 && !this.done) {
      this.calls.need(1);
      const options: R2ListOptions = { limit: PAGE };
      if (this.prefix !== "") options.prefix = this.prefix;
      if (this.withMeta) options.include = ["customMetadata"];
      if (this.started) options.cursor = this.cursor;
      else if (this.after !== "") options.startAfter = this.prefix + this.after;
      let page: R2Objects;
      try {
        page = await this.bucket.list(options);
      } catch (e) {
        throw new ListingFailed(message(e));
      }
      this.started = true;
      this.raw += page.objects.length;
      for (const obj of page.objects) {
        const key = obj.key.slice(this.prefix.length);
        if (!obj.key.startsWith(this.prefix) || !isAppKey(key)) this.ignored();
        else this.buf.push({ key, obj });
      }
      this.done = !page.truncated;
      this.cursor = page.truncated ? page.cursor : undefined;
    }
    return this.buf[0] ?? null;
  }

  pop(): void {
    this.buf.shift();
  }
}

/** A run's clock, its calls and its summary. */
type Ctx = {
  b: Buckets;
  now: () => number;
  started: number;
  calls: Calls;
  s: Summary;
  settings: Settings;
  state: RunState;
};

function liveOf(b: Buckets, side: Side): Bucket {
  return side === "private" ? b.livePrivate : b.livePublic;
}

function fail(ctx: Ctx, f: Failure): void {
  ctx.s.failed++;
  if (ctx.s.failures.length < FAILURES_NAMED) ctx.s.failures.push(f);
}

function timeLeft(ctx: Ctx): boolean {
  return ctx.now() - ctx.started < WORK_MS;
}

/** The buckets, with every call charged to `calls` before it is made. */
function charged(b: Buckets, calls: Calls): Buckets {
  const wrap = (bucket: Bucket): Bucket => ({
    list: (o) => (calls.charge(), bucket.list(o)),
    get: ((k: string, o?: R2GetOptions) => (calls.charge(), bucket.get(k, o))) as Bucket["get"],
    head: (k) => (calls.charge(), bucket.head(k)),
    put: ((k: string, v: never, o?: R2PutOptions) => (calls.charge(), bucket.put(k, v, o))) as Bucket["put"],
    delete: (k) => (calls.charge(), bucket.delete(k)),
  });
  return { livePrivate: wrap(b.livePrivate), livePublic: wrap(b.livePublic), copy: wrap(b.copy) };
}

/**
 * One run. `now` is the clock (injected by the tests); `runId` names this run in the lease.
 * Never throws: a failure anywhere is counted or reported in the result.
 */
export async function runSafetyCopy(
  buckets: Buckets,
  settingsOrError: Settings | { misconfigured: string },
  now: () => number,
  runId: string = crypto.randomUUID(),
): Promise<RunResult> {
  const calls = new Calls(SAFETY_CALL_BUDGET);
  const b = charged(buckets, calls);
  const started = now();
  if ("misconfigured" in settingsOrError) {
    try {
      await b.copy.put(LAST_RUN_KEY, JSON.stringify({ event: "safety-copy", at: new Date(started).toISOString(), misconfigured: settingsOrError.misconfigured }), {
        httpMetadata: { contentType: "application/json" },
      });
    } catch {
      // The log line says it all.
    }
    return { outcome: "misconfigured", setting: settingsOrError.misconfigured, calls: calls.used };
  }
  const settings = settingsOrError;

  // The lease: read the state, and take it over with a write that only succeeds if nobody
  // wrote it in between (R2's conditional put on the etag read).
  let state: RunState;
  let leaseEtag: string;
  try {
    calls.need(1);
    const cur = await b.copy.get(STATE_KEY);
    const curText = cur === null ? null : await cur.text();
    state = curText === null ? freshState() : parseState(curText);
    if (curText !== null && state.holder !== null && state.expiresAt > started) return { outcome: "busy", calls: calls.used };
    state.holder = runId;
    state.expiresAt = started + LEASE_MS;
    calls.need(1);
    const put = await b.copy.put(STATE_KEY, JSON.stringify(state), {
      onlyIf: cur === null ? { etagDoesNotMatch: "*" } : { etagMatches: cur.etag },
      httpMetadata: { contentType: "application/json" },
    });
    if (put === null) return { outcome: "busy", calls: calls.used };
    leaseEtag = put.etag;
  } catch (e) {
    return { outcome: "error", error: message(e), calls: calls.used };
  }

  const ctx: Ctx = { b, now, started, calls, s: emptySummary(started), settings, state };
  try {
    await restores(ctx);
    await pass(ctx);
  } catch (e) {
    // Every step catches its own failures; this is only a last net.
    fail(ctx, { step: "run", error: message(e) });
  }

  // Release the lease and keep the position, again only if the lease is still ours.
  state.holder = null;
  state.expiresAt = 0;
  ctx.s.calls = calls.used + calls.held;
  let leaseLost = false;
  try {
    calls.release(1);
    const put = await b.copy.put(STATE_KEY, JSON.stringify(state), { onlyIf: { etagMatches: leaseEtag }, httpMetadata: { contentType: "application/json" } });
    leaseLost = put === null;
  } catch (e) {
    fail(ctx, { step: "state", error: message(e) });
  }
  if (!leaseLost) {
    try {
      calls.release(1);
      await b.copy.put(LAST_RUN_KEY, JSON.stringify(ctx.s), { httpMetadata: { contentType: "application/json" } });
    } catch (e) {
      fail(ctx, { step: "summary", error: message(e) });
    }
  }
  ctx.s.calls = calls.used;
  return { outcome: "ran", summary: ctx.s, leaseLost };
}

// --- Restore -------------------------------------------------------------------------------

/** Answers the restore requests, within RESTORE_CALLS. */
async function restores(ctx: Ctx): Promise<void> {
  const { b, calls } = ctx;
  const budgetEnd = calls.used + RESTORE_CALLS;
  if (!calls.can(1) || !timeLeft(ctx)) return;
  calls.need(1);
  let page: R2Objects;
  try {
    page = await b.copy.list({ prefix: "restore/", limit: PAGE });
  } catch (e) {
    fail(ctx, { step: "restore-list", error: message(e) });
    return;
  }
  for (const req of page.objects) {
    if (calls.used + RESTORE_COST > budgetEnd || !calls.can(RESTORE_COST) || !timeLeft(ctx)) return;
    const rest = req.key.slice("restore/".length);
    const slash = rest.indexOf("/");
    const side = rest.slice(0, slash) as Side;
    const key = rest.slice(slash + 1);
    if (slash < 0 || !SIDES.includes(side) || !isAppKey(key)) {
      // A request the Worker cannot act on: its name may be anything, so it is named in the
      // summary as a failure (escaped by JSON), removed, and nothing else is touched.
      fail(ctx, { step: "restore", key: req.key.slice(0, 200), error: "not a restore request for an app key" });
      try {
        calls.need(1);
        await b.copy.delete(req.key);
      } catch (e) {
        fail(ctx, { step: "restore", key: req.key.slice(0, 200), error: message(e) });
      }
      continue;
    }
    await restoreOne(ctx, side, key, req.key);
  }
}

async function restoreOne(ctx: Ctx, side: Side, key: string, requestKey: string): Promise<void> {
  const { b, calls } = ctx;
  // The side decides both ends: the private copy only ever goes to the private bucket, and
  // the public copy only to the public bucket.
  const live = liveOf(b, side);
  const at = new Date(ctx.now()).toISOString();
  let result: Record<string, unknown>;
  try {
    calls.need(1);
    const src = await b.copy.get(`${side}/${key}`);
    if (src === null) {
      ctx.s.notInCopy++;
      result = { status: "not-in-copy", at };
    } else {
      calls.need(1);
      const there = await live.head(key);
      let put: R2Object | null = null;
      if (there === null) {
        calls.need(1);
        // Only if the key is still absent: never overwrite what the app wrote meanwhile.
        put = await live.put(key, src.body, { httpMetadata: src.httpMetadata, onlyIf: { etagDoesNotMatch: "*" } });
      } else {
        await src.body.cancel();
      }
      if (put === null) {
        ctx.s.skipped++;
        result = { status: "skipped", at, reason: "the live bucket already holds this key" };
      } else {
        ctx.s.restored++;
        result = { status: "restored", at, size: put.size, etag: put.etag };
      }
    }
  } catch (e) {
    // Left in place, so the next run tries again.
    fail(ctx, { step: "restore", side, key, error: message(e) });
    return;
  }
  try {
    calls.need(1);
    await b.copy.delete([requestKey, `missing/${side}/${key}`]);
    calls.need(1);
    await b.copy.put(`restored/${side}/${key}`, JSON.stringify(result), { httpMetadata: { contentType: "application/json" } });
  } catch (e) {
    fail(ctx, { step: "restore-result", side, key, error: message(e) });
  }
}

// --- Copy, missing and expiry ----------------------------------------------------------------

/** Walks the sides from where the state says, to the end of the pass or the budget. */
async function pass(ctx: Ctx): Promise<void> {
  const { state } = ctx;
  for (const side of SIDES.slice(SIDES.indexOf(state.side))) {
    state.side = side;
    const end = await walkSide(ctx, side);
    if (end === "stopped") return;
    // A side held back by the empty-listing guard keeps the total of its last real pass.
    if (end === "done") state.totals[side] = state.pass[side].seen;
    state.pass[side] = { seen: 0, newMissing: 0 };
    state.after = "";
  }
  // The pass is over; the next run starts a new one.
  state.side = "private";
  ctx.s.finished = true;
}

/**
 * Walks one side from the state's position: "done" at its end, "stopped" when the budget,
 * the time or a listing ran out first, "suspicious" when the empty-listing guard held it.
 */
async function walkSide(ctx: Ctx, side: Side): Promise<"done" | "stopped" | "suspicious"> {
  const { b, calls, s, state, settings } = ctx;
  const live = liveOf(b, side);
  const after = state.after;
  const ignored = () => void s.ignored++;
  const L = new Listing(live, "", after, false, calls, ignored);
  const C = new Listing(b.copy, `${side}/`, after, true, calls, ignored);
  const M = new Listing(b.copy, `missing/${side}/`, after, false, calls, ignored);
  const candidates: string[] = [];
  const retentionMs = settings.retentionDays * DAY_MS;
  let complete = false;

  try {
    if (!timeLeft(ctx)) return "stopped";
    // The empty-listing guard. An empty live bucket while the copy holds objects for that
    // side is what a wrong binding or an outage looks like: nothing on that side is marked,
    // expired or tidied in this run, and the run says so.
    let liveEmpty: boolean;
    if (after === "") {
      await L.peek();
      liveEmpty = L.raw === 0;
    } else {
      calls.need(1);
      liveEmpty = (await listOrFail(live, { limit: 1 })).objects.length === 0;
    }
    if (liveEmpty) {
      calls.need(1);
      const held = await listOrFail(b.copy, { prefix: `${side}/`, limit: 1 });
      if (held.objects.length > 0) {
        s.suspicious.push({ side, why: "empty-live-listing" });
        return "suspicious";
      }
    }

    for (;;) {
      if (!timeLeft(ctx)) break;
      const l = await L.peek();
      const c = await C.peek();
      const m = await M.peek();
      if (l === null && c === null && m === null) {
        complete = true;
        break;
      }
      const key = [l, c, m].filter((x): x is Item => x !== null).map((x) => x.key).sort()[0];
      const inL = l?.key === key ? l.obj : null;
      const inC = c?.key === key ? c.obj : null;
      const inM = m?.key === key ? m.obj : null;
      const cost = (inL && !inC ? 2 : 0) + (inL && inM ? 1 : 0) + (!inL && inC && !inM ? 1 : 0) + (!inL && inC && inM ? 2 : 0) + (!inL && !inC && inM ? 1 : 0);
      if (!calls.can(cost)) break;
      if (inL) {
        if (inC) {
          state.pass[side].seen++;
          const meta = inC.customMetadata ?? {};
          if (meta["source-etag"] === inL.etag && meta["source-size"] === String(inL.size)) s.alreadyThere++;
          else s.changedKept++;
        } else if (await copyOne(ctx, side, key)) {
          state.pass[side].seen++;
        }
        if (inM) {
          try {
            calls.need(1);
            await b.copy.delete(inM.key);
            s.reappeared++;
          } catch (e) {
            fail(ctx, { step: "reappeared", side, key, error: message(e) });
          }
        }
      } else if (inC && !inM) {
        state.pass[side].seen++;
        // Made at the end of this side's part of the run, if the share guard allows.
        calls.held++;
        candidates.push(key);
      } else if (inC && inM) {
        state.pass[side].seen++;
        if (ctx.now() - inM.uploaded.getTime() >= retentionMs) await expireOne(ctx, side, key, inC.key, inM.key);
      } else if (inM) {
        try {
          calls.need(1);
          await b.copy.delete(inM.key);
          s.orphanMarkers++;
        } catch (e) {
          fail(ctx, { step: "orphan-marker", side, key, error: message(e) });
        }
      }
      if (inL) L.pop();
      if (inC) C.pop();
      if (inM) M.pop();
      state.after = key;
    }
  } catch (e) {
    // A listing that fails stops the side here for this run. Nothing is decided from it: a
    // key is only ever found missing once the live listing has gone past it or ended, so the
    // candidates found before the failure stand.
    if (e instanceof ListingFailed) fail(ctx, { step: "list", side, error: e.message });
    else if (!(e instanceof OutOfCalls)) throw e;
  }

  await markMissing(ctx, side, candidates);
  return complete ? "done" : "stopped";
}

async function listOrFail(bucket: Bucket, options: R2ListOptions): Promise<R2Objects> {
  try {
    return await bucket.list(options);
  } catch (e) {
    throw new ListingFailed(message(e));
  }
}

/** Copies one live object, streamed. True if the copy now holds it. */
async function copyOne(ctx: Ctx, side: Side, key: string): Promise<boolean> {
  const { b, calls, s } = ctx;
  try {
    calls.need(1);
    const src = await liveOf(b, side).get(key);
    if (src === null) {
      s.vanished++;
      return false;
    }
    calls.need(1);
    // The etag and size are those of the object read, so the record matches the bytes copied
    // even if the object changed after it was listed. Written only if the copy has no object
    // under that key yet: the copy is never overwritten.
    const put = await b.copy.put(`${side}/${key}`, src.body, {
      httpMetadata: src.httpMetadata,
      customMetadata: { "source-etag": src.etag, "source-size": String(src.size), "copied-at": new Date(ctx.now()).toISOString() },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (put === null) s.alreadyThere++;
    else s.copied++;
    return true;
  } catch (e) {
    // Includes a write the storage service refuses, such as one under a bucket lock.
    fail(ctx, { step: "copy", side, key, error: message(e) });
    return false;
  }
}

/** Deletes a copy whose marker is old enough, then the marker. */
async function expireOne(ctx: Ctx, side: Side, key: string, copyKey: string, markerKey: string): Promise<void> {
  const { b, calls, s } = ctx;
  try {
    calls.need(1);
    await b.copy.delete(copyKey);
  } catch (e) {
    // Refused (a lock, an outage): the marker stays, so the next run tries again.
    fail(ctx, { step: "expire", side, key, error: message(e) });
    return;
  }
  try {
    calls.need(1);
    await b.copy.delete(markerKey);
    s.expired++;
  } catch (e) {
    // The marker without its copy is removed by a later run as an orphan.
    fail(ctx, { step: "expire-marker", side, key, error: message(e) });
  }
}

/** Makes the missing markers found on a side in this run, unless the share guard holds them back. */
async function markMissing(ctx: Ctx, side: Side, candidates: string[]): Promise<void> {
  const { b, calls, s, state, settings } = ctx;
  if (candidates.length === 0) return;
  const p = state.pass[side];
  const whole = Math.max(state.totals[side] ?? 0, p.seen);
  const allowed = settings.allowMassMissingOn === new Date(ctx.now()).toISOString().slice(0, 10);
  if (!allowed && (p.newMissing + candidates.length) * 100 > settings.maxNewMissingPercent * whole) {
    s.suspicious.push({ side, why: "large-share" });
    s.heldBack += candidates.length;
    calls.release(candidates.length);
    return;
  }
  for (const key of candidates) {
    try {
      calls.release(1);
      // Only if there is no marker yet, so the moment first seen is never moved.
      const put = await b.copy.put(`missing/${side}/${key}`, new Uint8Array(0), { onlyIf: { etagDoesNotMatch: "*" } });
      if (put !== null) {
        s.newlyMissing++;
        p.newMissing++;
      }
    } catch (e) {
      fail(ctx, { step: "mark-missing", side, key, error: message(e) });
    }
  }
}
