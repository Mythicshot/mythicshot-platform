// One run of the safety copy (docs/runbook-cloudflare.md, "A safety copy of the files").
//
// The copy bucket holds, under fixed prefixes:
//   private/<key>            a copy of <key> in the private live bucket, written once
//   public/<key>             a copy of <key> in the public live bucket, written once
//   missing/<side>/<key>     an empty marker: when <key> was first seen missing from that
//                            side's live bucket (its upload time, or its first-seen metadata
//                            when that is later)
//   restore/<side>/<key>     a restore request, written by the operator
//   restored/<side>/<key>    the result of a request, a small JSON body
//   hold/<side>.json         a side's hold, when it has one (see decide); removed only by a
//                            release on the date SAFETY_ALLOW_MASS_MISSING names
//   state/safety-copy-bucket.txt  the sentinel the operator writes at setup: this is the copy
//   state/run.json           the lease, the position of the current pass, and each side's
//                            counts (never the authority for a hold)
//   state/last-run.json      the summary of the last run that held the lease to its end
// Everything under private/ and public/ is written exactly once and deleted only by the
// expiry step, so the operator can lock those two prefixes; the rest is outside the lock.
//
// A run (0) checks that the three bindings are the right buckets, takes the lease, reads the
// two holds, (1) answers the restore requests, then (2) walks each side in key order, from
// where the last run stopped, comparing three listings at once: the live bucket, the copy of
// that side and that side's markers. For every key that gives:
//   live, no copy             copy it (streamed, with its HTTP metadata), drop any marker
//   live and copy             compare the copy's record of the source etag and size; drop any marker
//   copy, no live, no marker  a new missing marker, decided in a batch (decide)
//   copy and marker, no live  delete the copy, then the marker, once the marker is old enough,
//                             decided in a batch (decide)
//   marker only               delete the marker (its copy is already gone)
// Every storage call counts against the run's call budget; a run that reaches it stops at the
// last key it finished, and the next run carries on from there.
import { checkKey } from "../src/ports.ts";

/**
 * The calls a run makes by default, every R2 call counting one. Cloudflare's Free plan
 * allows 50 subrequests per invocation and counts each R2 call as one
 * (https://developers.cloudflare.com/workers/platform/limits/); this is the same 40 the app
 * holds every request to (src/budget.ts), so the Worker fits on every plan.
 */
export const DEFAULT_CALL_BUDGET = 40;
/**
 * The most SAFETY_CALL_BUDGET may raise it to. The Paid plan's per-invocation limit could not
 * be read offline, so this stays below the 1,000 subrequests it was last documented with;
 * the runbook marks that figure unverified.
 */
export const MAX_CALL_BUDGET = 900;
/** Calls kept back from the start for the end of a run: the lease release and the summary. */
const FINISH_CALLS = 2;
/** Calls spent checking the bindings: the sentinel in each bucket, the role marker of each live one. */
const CHECK_CALLS = 5;
/** Calls a batch of markers or expiries needs besides its own: a hold to write, the count to save first. */
const BATCH_CALLS = 2;
/** The calls one restore request may need. */
const RESTORE_COST = 5;
/** Failed tries a restore request gets before it is given up with a `failed` result. */
const RESTORE_TRIES = 3;
/** The position is saved after about this many calls, so a run stopped from outside loses little. */
const CHECKPOINT_CALLS = 10;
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
/** The object the operator writes into the copy bucket at setup, and that no live bucket may hold. */
export const SENTINEL_KEY = "state/safety-copy-bucket.txt";
/** The role marker the server's r2-check writes into each live bucket (src/node/file-tools.ts). */
export const ROLE_MARKER_KEY = "r2-check/role.txt";
export function roleMarkerText(role: Side): string {
  return `demo-platform bucket role: ${role}\n`;
}
export const SIDES = ["private", "public"] as const;
export type Side = (typeof SIDES)[number];
export function holdKey(side: Side): string {
  return `hold/${side}.json`;
}

/** The calls the Worker makes on a bucket. */
export type Bucket = Pick<R2Bucket, "list" | "get" | "head" | "put" | "delete">;
export type Buckets = { livePrivate: Bucket; livePublic: Bucket; copy: Bucket };

export type Settings = {
  retentionDays: number;
  /** The share of a side's copies that may get new markers, or expire, in one UTC day. */
  maxNewMissingPercent: number;
  /** The floor of the daily allowance and of the cap, whatever the shares give. */
  minNewMissing: number;
  /** The share of a side's copies that may be marked, or have expired since the last release, at once. */
  maxMarkedPercent: number;
  /** A UTC date (YYYY-MM-DD) on which a hold is released once, or null. */
  allowMassMissingOn: string | null;
  callBudget: number;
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
  const minNewMissing = whole("SAFETY_MIN_NEW_MISSING", 10, 0, 1000);
  if (minNewMissing === null) return { misconfigured: "SAFETY_MIN_NEW_MISSING" };
  const maxMarkedPercent = whole("SAFETY_MAX_MARKED_PERCENT", 25, 1, 100);
  if (maxMarkedPercent === null) return { misconfigured: "SAFETY_MAX_MARKED_PERCENT" };
  const callBudget = whole("SAFETY_CALL_BUDGET", DEFAULT_CALL_BUDGET, DEFAULT_CALL_BUDGET, MAX_CALL_BUDGET);
  if (callBudget === null) return { misconfigured: "SAFETY_CALL_BUDGET" };
  const allow = text("SAFETY_ALLOW_MASS_MISSING");
  if (allow !== "" && !isUtcDate(allow)) return { misconfigured: "SAFETY_ALLOW_MASS_MISSING" };
  return { retentionDays, maxNewMissingPercent, minNewMissing, maxMarkedPercent, allowMassMissingOn: allow === "" ? null : allow, callBudget };
}

function isUtcDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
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

/** A side's hold, kept in hold/<side>.json: when it tripped, and the numbers that tripped it. */
export type Hold = {
  v: 1;
  side: Side;
  since: string;
  /** The new markers in the batch that tripped it. */
  candidates: number;
  /** The day's allowance and the cap at that moment, and the side's copies they were taken from. */
  allowance: number;
  cap: number;
  total: number;
  /** Markers that existed plus copies expired since the last release, when it tripped. */
  counted: number;
  /** The date of the release used up the day it tripped, or null. */
  lastRelease: string | null;
};

/** What the state keeps for one side. */
export type SideState = {
  /** Copy objects counted on this side by the last pass that finished it, or null. */
  total: number | null;
  /** Copy objects seen on this side so far in the current pass, and those of them not copied in it. */
  seen: number;
  seenOld: number;
  /** Markers counted on this side by the last finished pass, or null, and so far in this pass. */
  markersTotal: number | null;
  markersSeen: number;
  /** Copies expired since the last release, and the markers a release has allowed since. */
  expiredSinceRelease: number;
  releasedMarked: number;
  /** The UTC day the two counts below are for. */
  day: string;
  markedToday: number;
  expiredToday: number;
  /** A release in use: the day and how many new markers it still allows. */
  release: { day: string; left: number } | null;
};

/** The lease, the position of the current pass and each side's counts, kept in STATE_KEY. */
export type RunState = {
  v: 3;
  holder: string | null;
  expiresAt: number;
  /** The side the pass is on, and the last key finished there ("" for none yet). */
  side: Side;
  after: string;
  sides: Record<Side, SideState>;
  /** Failed tries so far of each restore request still waiting, by the request's key. */
  restoreTries: Record<string, number>;
};

function freshSide(): SideState {
  return { total: null, seen: 0, seenOld: 0, markersTotal: null, markersSeen: 0, expiredSinceRelease: 0, releasedMarked: 0, day: "", markedToday: 0, expiredToday: 0, release: null };
}

function freshState(): RunState {
  return { v: 3, holder: null, expiresAt: 0, side: "private", after: "", sides: { private: freshSide(), public: freshSide() }, restoreTries: {} };
}

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * Reads a stored state: the state, or null for one this code did not write, with the lease
 * of such a state kept when it can be read, so an unreadable state never lets two runs work.
 */
function parseState(text: string): { state: RunState; fresh: boolean } {
  let s: Partial<RunState> & Record<string, unknown>;
  try {
    s = JSON.parse(text) as typeof s;
  } catch {
    return { state: freshState(), fresh: true };
  }
  const side = (x: SideState | undefined) =>
    x !== undefined &&
    (x.total === null || count(x.total)) &&
    count(x.seen) &&
    count(x.seenOld) &&
    (x.markersTotal === null || count(x.markersTotal)) &&
    count(x.markersSeen) &&
    count(x.expiredSinceRelease) &&
    count(x.releasedMarked) &&
    typeof x.day === "string" &&
    count(x.markedToday) &&
    count(x.expiredToday) &&
    (x.release === null || (typeof x.release === "object" && typeof x.release.day === "string" && count(x.release.left)));
  const ok =
    s?.v === 3 &&
    (s.holder === null || typeof s.holder === "string") &&
    typeof s.expiresAt === "number" &&
    SIDES.includes(s.side as Side) &&
    typeof s.after === "string" &&
    (s.after === "" || isAppKey(s.after)) &&
    SIDES.every((x) => side(s.sides?.[x])) &&
    typeof s.restoreTries === "object" &&
    s.restoreTries !== null &&
    Object.values(s.restoreTries).every(count);
  if (ok) return { state: s as RunState, fresh: false };
  const fresh = freshState();
  if (s !== null && typeof s === "object" && typeof s.holder === "string" && typeof s.expiresAt === "number") {
    fresh.holder = s.holder;
    fresh.expiresAt = s.expiresAt;
  }
  return { state: fresh, fresh: true };
}

/** Reads a hold object; one that cannot be read still holds, with what could be read. */
function parseHold(side: Side, text: string): Hold {
  try {
    const h = JSON.parse(text) as Hold;
    if (h?.v === 1 && h.side === side && typeof h.since === "string" && [h.candidates, h.allowance, h.cap, h.total, h.counted].every(count)) {
      return { ...h, lastRelease: typeof h.lastRelease === "string" ? h.lastRelease : null };
    }
  } catch {
    // Falls through.
  }
  return { v: 1, side, since: "unreadable", candidates: 0, allowance: 0, cap: 0, total: 0, counted: 0, lastRelease: null };
}

export type Failure = { step: string; side?: Side; key?: string; error: string };
export type Suspicion = { why: "fresh-state" } | { side: Side; why: "empty-live-listing" } | ({ why: "held" } & Hold);

export type Summary = {
  event: "safety-copy";
  at: string;
  /** true: this run reached the end of the pass; false: the next run carries on. */
  finished: boolean;
  copied: number;
  alreadyThere: number;
  changedKept: number;
  newlyMissing: number;
  /** New missing markers not made because the side is held. */
  heldBack: number;
  reappeared: number;
  expired: number;
  /** Copies old enough to expire that wait for the next day's allowance. */
  expiryDeferred: number;
  restored: number;
  skipped: number;
  notInCopy: number;
  /** Restore requests given up after their tries, each with a `failed` result. */
  restoreFailed: number;
  /** Markers removed whose copy was already gone. */
  orphanMarkers: number;
  /** Live objects listed but gone before they could be read. */
  vanished: number;
  /** Keys the app's rule refuses, found in a listing and left alone. */
  ignored: number;
  failed: number;
  suspicious: Suspicion[];
  /** Holds this run released with SAFETY_ALLOW_MASS_MISSING, and how many new markers each release allows. */
  released: { side: Side; count: number }[];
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
    expiryDeferred: 0,
    restored: 0,
    skipped: 0,
    notInCopy: 0,
    restoreFailed: 0,
    orphanMarkers: 0,
    vanished: 0,
    ignored: 0,
    failed: 0,
    suspicious: [],
    released: [],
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
/** Thrown when a checkpoint finds the lease taken over: the run stops at once. */
class LeaseLost extends Error {}

/**
 * The run's calls. Every call through the buckets is charged here by the wrapper in
 * `charged`, so the count is exact; the steps check `can` for their whole cost before they
 * start, and `held` keeps calls back for the end of the run and for the batch to be decided.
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

/** Cancels a body that was not read, so its stream is not left open. */
async function drain(body: ReadableStream | undefined): Promise<void> {
  try {
    await body?.cancel();
  } catch {
    // Already read, or locked by the write that took it.
  }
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

/** A run's clock, its calls, its lease, the holds and its summary. */
type Ctx = {
  b: Buckets;
  now: () => number;
  started: number;
  calls: Calls;
  s: Summary;
  settings: Settings;
  state: RunState;
  leaseEtag: string;
  /** Calls used when the position was last saved. */
  savedAt: number;
  /** Each side's hold as read at the start of the run, or made in it. */
  holds: Record<Side, Hold | null>;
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
 * Checks that the bindings are the right three buckets, with reads only: the copy bucket
 * holds the sentinel and neither live bucket does, and a live bucket that carries the
 * server's role marker is marked with its own role. Answers what is wrong, or null.
 */
async function checkBindings(b: Buckets): Promise<string | null> {
  if ((await b.copy.head(SENTINEL_KEY)) === null) return "COPY: no sentinel";
  for (const [name, side, bucket] of [
    ["LIVE_PRIVATE", "private", b.livePrivate],
    ["LIVE_PUBLIC", "public", b.livePublic],
  ] as const) {
    if ((await bucket.head(SENTINEL_KEY)) !== null) return `${name}: holds the sentinel`;
    const marker = await bucket.get(ROLE_MARKER_KEY);
    if (marker === null) continue;
    let text = "";
    if (marker.size <= 256) text = await marker.text();
    else await drain(marker.body);
    if (text === roleMarkerText(side)) continue;
    const other: Side = side === "private" ? "public" : "private";
    return text === roleMarkerText(other) ? `${name}: marked as the ${other} bucket` : `${name}: role marker not understood`;
  }
  return null;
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
  // A setting that cannot be used: nothing is read or written, so a run that is working
  // keeps its own summary; the log line says what is wrong.
  if ("misconfigured" in settingsOrError) return { outcome: "misconfigured", setting: settingsOrError.misconfigured, calls: 0 };
  const settings = settingsOrError;
  const calls = new Calls(settings.callBudget);
  const b = charged(buckets, calls);
  const started = now();

  // Bindings that are not the right buckets: refused before any write anywhere.
  try {
    calls.need(CHECK_CALLS);
    const wrong = await checkBindings(b);
    if (wrong !== null) return { outcome: "misconfigured", setting: wrong, calls: calls.used };
  } catch (e) {
    return { outcome: "error", error: message(e), calls: calls.used };
  }

  // The lease: read the state, and take it over with a write that only succeeds if nobody
  // wrote it in between (R2's conditional put on the etag read).
  let state: RunState;
  let freshStart: boolean;
  let leaseEtag: string;
  try {
    calls.need(1);
    const cur = await b.copy.get(STATE_KEY);
    const curText = cur === null ? null : await cur.text();
    ({ state, fresh: freshStart } = curText === null ? { state: freshState(), fresh: true } : parseState(curText));
    if (state.holder !== null && state.expiresAt > started) return { outcome: "busy", calls: calls.used };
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

  const ctx: Ctx = { b, now, started, calls, s: emptySummary(started), settings, state, leaseEtag, savedAt: calls.used, holds: { private: null, public: null } };
  let leaseLost = false;
  try {
    // The holds live in their own objects, so a lost or damaged state never clears one. A
    // hold that cannot be read holds, for this run.
    for (const side of SIDES) {
      calls.need(1);
      try {
        const o = await b.copy.get(holdKey(side));
        if (o !== null) ctx.holds[side] = parseHold(side, await o.text());
      } catch (e) {
        fail(ctx, { step: "hold", side, error: message(e) });
        ctx.holds[side] = parseHold(side, "");
      }
    }
    // A state that was missing or damaged, where the copy already holds copies, is reported:
    // the counts start again, and no side expires anything until a whole pass of it is done.
    if (freshStart) {
      let holdsCopies = false;
      for (const side of SIDES) {
        calls.need(1);
        if ((await b.copy.list({ prefix: `${side}/`, limit: 1 })).objects.length > 0) holdsCopies = true;
      }
      if (holdsCopies) ctx.s.suspicious.push({ why: "fresh-state" });
    }
    await restores(ctx);
    await pass(ctx);
  } catch (e) {
    if (e instanceof LeaseLost) leaseLost = true;
    else if (!(e instanceof OutOfCalls)) fail(ctx, { step: "run", error: message(e) });
  }
  // Every run says which sides are held, until the operator releases them.
  for (const side of SIDES) {
    const held = ctx.holds[side];
    if (held !== null && !ctx.s.suspicious.some((x) => x.why === "held" && x.side === side)) ctx.s.suspicious.push({ why: "held", ...held });
  }

  // Release the lease and keep the position, again only if the lease is still ours.
  if (!leaseLost) {
    state.holder = null;
    state.expiresAt = 0;
    ctx.s.calls = calls.used + calls.held;
    try {
      calls.release(1);
      const put = await b.copy.put(STATE_KEY, JSON.stringify(state), { onlyIf: { etagMatches: ctx.leaseEtag }, httpMetadata: { contentType: "application/json" } });
      leaseLost = put === null;
    } catch (e) {
      fail(ctx, { step: "state", error: message(e) });
    }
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

/**
 * Saves the state, lease still held, with a write that only succeeds while the lease is
 * ours. Throws LeaseLost if it is not, and OutOfCalls if the budget has no call for it.
 */
async function checkpoint(ctx: Ctx): Promise<void> {
  const { b, calls, state } = ctx;
  calls.need(1);
  ctx.savedAt = calls.used;
  let put: R2Object | null;
  try {
    put = await b.copy.put(STATE_KEY, JSON.stringify(state), { onlyIf: { etagMatches: ctx.leaseEtag }, httpMetadata: { contentType: "application/json" } });
  } catch (e) {
    // Not saved: whatever was to follow this save does not happen in this run.
    fail(ctx, { step: "checkpoint", error: message(e) });
    throw new OutOfCalls();
  }
  if (put === null) throw new LeaseLost();
  ctx.leaseEtag = put.etag;
}

// --- Restore -------------------------------------------------------------------------------

/** Answers the restore requests, within half the budget. */
async function restores(ctx: Ctx): Promise<void> {
  const { b, calls, state } = ctx;
  const budgetEnd = calls.used + Math.floor(ctx.settings.callBudget / 2);
  if (!calls.can(1) || !timeLeft(ctx)) return;
  calls.need(1);
  let page: R2Objects;
  try {
    page = await b.copy.list({ prefix: "restore/", limit: PAGE });
  } catch (e) {
    fail(ctx, { step: "restore-list", error: message(e) });
    return;
  }
  // The tries of requests that are gone are forgotten; a page that is not the whole list keeps them.
  if (!page.truncated) {
    const waiting = new Set(page.objects.map((o) => o.key));
    for (const k of Object.keys(state.restoreTries)) if (!waiting.has(k)) delete state.restoreTries[k];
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
  const { b, calls, state } = ctx;
  // The side decides both ends: the private copy only ever goes to the private bucket, and
  // the public copy only to the public bucket.
  const live = liveOf(b, side);
  const resultKey = `restored/${side}/${key}`;
  const at = new Date(ctx.now()).toISOString();
  let result: Record<string, unknown> | null;
  let src: R2ObjectBody | null = null;
  try {
    calls.need(1);
    src = await b.copy.get(`${side}/${key}`);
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
      }
      if (put !== null) {
        ctx.s.restored++;
        result = { status: "restored", at, size: put.size, etag: put.etag };
      } else {
        await drain(src.body);
        // A request already answered `restored` whose clean-up failed: its result stays.
        calls.need(1);
        const prior = await b.copy.get(resultKey);
        const priorStatus = prior === null ? null : (JSON.parse(await prior.text()) as { status?: unknown }).status;
        if (priorStatus === "restored") result = null;
        else {
          ctx.s.skipped++;
          result = { status: "skipped", at, reason: "the live bucket already holds this key" };
        }
      }
    }
  } catch (e) {
    await drain(src?.body);
    fail(ctx, { step: "restore", side, key, error: message(e) });
    const tries = (state.restoreTries[requestKey] ?? 0) + 1;
    if (tries < RESTORE_TRIES) {
      // Left in place, so a later run tries again.
      state.restoreTries[requestKey] = tries;
      return;
    }
    ctx.s.restoreFailed++;
    result = { status: "failed", at, tries, error: message(e) };
  }
  delete state.restoreTries[requestKey];
  try {
    // The result first, then the request: a failed clean-up leaves the result standing.
    if (result !== null) {
      calls.need(1);
      await b.copy.put(resultKey, JSON.stringify(result), { httpMetadata: { contentType: "application/json" } });
    }
    calls.need(1);
    await b.copy.delete(result?.status === "failed" ? requestKey : [requestKey, `missing/${side}/${key}`]);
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
    const ss = state.sides[side];
    // A side held back by the empty-listing guard keeps the figures of its last real pass.
    if (end === "done") {
      ss.total = ss.seen;
      ss.markersTotal = ss.markersSeen;
    }
    ss.seen = 0;
    ss.seenOld = 0;
    ss.markersSeen = 0;
    state.after = "";
  }
  // The pass is over; the next run starts a new one.
  state.side = "private";
  ctx.s.finished = true;
}

/** Starts the side's daily counts again on a new UTC day. */
function roll(ctx: Ctx, side: Side): SideState {
  const ss = ctx.state.sides[side];
  const today = utcDay(ctx.now());
  if (ss.day !== today) {
    ss.day = today;
    ss.markedToday = 0;
    ss.expiredToday = 0;
  }
  return ss;
}

/**
 * The side's copies the allowance and the cap are taken from: the last finished pass's
 * figure, or this pass's when it has seen more, not counting the copies it made itself.
 */
function baseOf(ctx: Ctx, side: Side): number {
  const ss = ctx.state.sides[side];
  return Math.max(ss.total ?? 0, ss.seenOld);
}

/** How many new markers, and how many expiries, a side may have in one day. */
function allowance(ctx: Ctx, side: Side): number {
  return Math.max(ctx.settings.minNewMissing, Math.floor((ctx.settings.maxNewMissingPercent * baseOf(ctx, side)) / 100));
}

/** How many markers, with the copies expired since the last release, a side may have at once. */
function cap(ctx: Ctx, side: Side): number {
  return Math.max(ctx.settings.minNewMissing, Math.floor((ctx.settings.maxMarkedPercent * baseOf(ctx, side)) / 100));
}

/**
 * Markers on the side (the larger of the last finished pass's count and this pass's so far),
 * plus copies expired since the last release, less the markers a release has allowed since.
 */
function counted(ctx: Ctx, side: Side): number {
  const ss = ctx.state.sides[side];
  return Math.max(0, Math.max(ss.markersTotal ?? 0, ss.markersSeen) + ss.expiredSinceRelease - ss.releasedMarked);
}

function today(ctx: Ctx): string {
  return utcDay(ctx.now());
}

/** A batch of new markers and of expiries found on a side, waiting to be decided. */
type Batch = { marks: string[]; expiries: { key: string; copyKey: string; markerKey: string }[] };

/**
 * Walks one side from the state's position: "done" at its end, "stopped" when the budget,
 * the time or a listing ran out first, "suspicious" when the empty-listing guard held it.
 */
async function walkSide(ctx: Ctx, side: Side): Promise<"done" | "stopped" | "suspicious"> {
  const { b, calls, s, state, settings } = ctx;
  const ss = roll(ctx, side);
  const live = liveOf(b, side);
  const after = state.after;
  const ignored = () => void s.ignored++;
  const L = new Listing(live, "", after, false, calls, ignored);
  const C = new Listing(b.copy, `${side}/`, after, true, calls, ignored);
  const M = new Listing(b.copy, `missing/${side}/`, after, true, calls, ignored);
  let batch: Batch = { marks: [], expiries: [] };
  const retentionMs = settings.retentionDays * DAY_MS;
  let complete = false;
  const pending = () => batch.marks.length + batch.expiries.length > 0;

  try {
    if (!timeLeft(ctx)) return "stopped";
    await releaseIfDated(ctx, side);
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
      // Now and then: decide the batch, and save the position past it.
      if (calls.used - ctx.savedAt >= CHECKPOINT_CALLS && calls.can(1)) {
        const saved = await decide(ctx, side, batch);
        batch = { marks: [], expiries: [] };
        if (!saved) await checkpoint(ctx);
      }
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
      const held = ctx.holds[side] !== null;
      const firstSeen = inM === null ? 0 : Math.max(inM.uploaded.getTime(), Date.parse(inM.customMetadata?.["first-seen"] ?? "") || 0);
      // Expiry needs a side that is not held and whose counts come from a whole pass.
      const due = !inL && inC !== null && inM !== null && ctx.now() - firstSeen >= retentionMs && !held && ss.total !== null;
      const newMark = !inL && inC !== null && inM === null && !held;
      const extra = (newMark || due) && !pending() ? BATCH_CALLS : 0;
      const cost = (inL && !inC ? 2 : 0) + (inL && inM ? 1 : 0) + (newMark ? 1 : 0) + (due ? 2 : 0) + (!inL && !inC && inM ? 1 : 0) + extra;
      if (!calls.can(cost)) break;
      calls.held += extra;
      if (inL) {
        if (inC) {
          ss.seen++;
          ss.seenOld++;
          const meta = inC.customMetadata ?? {};
          if (meta["source-etag"] === inL.etag && meta["source-size"] === String(inL.size)) s.alreadyThere++;
          else s.changedKept++;
        } else if (await copyOne(ctx, side, key)) {
          ss.seen++;
        }
        if (inM) {
          try {
            calls.need(1);
            await b.copy.delete(inM.key);
            s.reappeared++;
          } catch (e) {
            ss.markersSeen++;
            fail(ctx, { step: "reappeared", side, key, error: message(e) });
          }
        }
      } else if (inC && !inM) {
        ss.seen++;
        ss.seenOld++;
        if (held) s.heldBack++;
        else {
          calls.held++;
          batch.marks.push(key);
        }
      } else if (inC && inM) {
        ss.seen++;
        ss.seenOld++;
        ss.markersSeen++;
        if (due) {
          calls.held += 2;
          batch.expiries.push({ key, copyKey: inC.key, markerKey: inM.key });
        }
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
    // batch found before the failure stands.
    if (e instanceof ListingFailed) fail(ctx, { step: "list", side, error: e.message });
    else if (!(e instanceof OutOfCalls)) throw e;
  }

  await decide(ctx, side, batch);
  return complete ? "done" : "stopped";
}

/**
 * On the date SAFETY_ALLOW_MASS_MISSING names, releases the side's hold once: it may then
 * get exactly the hold's candidates plus the day's allowance in new markers, past both the
 * allowance and the cap; more than that holds it again, and needs another date. The release
 * is saved before the hold object is removed, and only while the lease is ours.
 */
async function releaseIfDated(ctx: Ctx, side: Side): Promise<void> {
  const ss = ctx.state.sides[side];
  const hold = ctx.holds[side];
  if (hold === null || ctx.settings.allowMassMissingOn !== today(ctx)) return;
  if (hold.lastRelease === today(ctx) || ss.release?.day === today(ctx)) return;
  const count = hold.candidates + allowance(ctx, side);
  ctx.calls.need(2);
  ss.release = { day: today(ctx), left: count };
  // What the operator confirms: everything counted against the cap until now.
  ss.expiredSinceRelease = 0;
  ss.releasedMarked = 0;
  await checkpoint(ctx);
  try {
    await ctx.b.copy.delete(holdKey(side));
  } catch (e) {
    // The hold stays; the release stands in the state for this date, and a later run removes it.
    fail(ctx, { step: "release", side, error: message(e) });
  }
  ctx.holds[side] = null;
  ctx.s.released.push({ side, count });
}

/**
 * Decides a batch. A held side gets no marker and no expiry. A release in use for the day
 * takes the markers while it lasts. Otherwise a batch of markers larger than what is left of
 * the side's allowance for the day, or that would take the counted markers past the cap,
 * gets none and holds the side, in hold/<side>.json. Expiries take at most what is left of
 * the day's allowance; the rest wait. What is to be done is counted and saved first, so a
 * run stopped from outside can only have done less than it counted. True if it saved.
 */
async function decide(ctx: Ctx, side: Side, batch: Batch): Promise<boolean> {
  const { b, calls, s } = ctx;
  if (batch.marks.length + batch.expiries.length === 0) return false;
  calls.release(BATCH_CALLS);
  const ss = roll(ctx, side);
  const day = today(ctx);
  let marks: string[] = [];
  const n = batch.marks.length;
  if (n > 0 && ctx.holds[side] === null) {
    if (ss.release !== null && ss.release.day === day && n <= ss.release.left) {
      marks = batch.marks;
      ss.release.left -= n;
      ss.releasedMarked += n;
    } else if (n > allowance(ctx, side) - ss.markedToday || counted(ctx, side) + n > cap(ctx, side)) {
      const hold: Hold = {
        v: 1,
        side,
        since: new Date(ctx.now()).toISOString(),
        candidates: n,
        allowance: allowance(ctx, side),
        cap: cap(ctx, side),
        total: baseOf(ctx, side),
        counted: counted(ctx, side),
        lastRelease: ss.release?.day === day ? day : null,
      };
      ctx.holds[side] = hold;
      s.suspicious.push({ why: "held", ...hold });
      try {
        calls.need(1);
        // Only where there is none: an existing hold is never replaced.
        await b.copy.put(holdKey(side), JSON.stringify(hold), { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" } });
      } catch (e) {
        // Held for this run all the same; the next run trips it again.
        fail(ctx, { step: "hold", side, error: message(e) });
      }
    } else marks = batch.marks;
  }
  if (n > marks.length && ctx.holds[side] !== null) s.heldBack += n - marks.length;
  calls.release(n - marks.length);
  let expiries = batch.expiries;
  if (ctx.holds[side] !== null) expiries = [];
  else expiries = expiries.slice(0, Math.max(0, allowance(ctx, side) - ss.expiredToday));
  s.expiryDeferred += ctx.holds[side] === null ? batch.expiries.length - expiries.length : 0;
  calls.release(2 * (batch.expiries.length - expiries.length));
  if (marks.length + expiries.length === 0) return false;

  // Count first, and save the count.
  ss.markedToday += marks.length;
  ss.markersSeen += marks.length;
  ss.expiredToday += expiries.length;
  await checkpoint(ctx);

  for (const key of marks) {
    try {
      calls.release(1);
      // Only if there is no marker yet, so the moment first seen is never moved.
      const put = await b.copy.put(`missing/${side}/${key}`, new Uint8Array(0), {
        onlyIf: { etagDoesNotMatch: "*" },
        customMetadata: { "first-seen": new Date(ctx.now()).toISOString() },
      });
      if (put !== null) s.newlyMissing++;
    } catch (e) {
      fail(ctx, { step: "mark-missing", side, key, error: message(e) });
    }
  }
  for (const x of expiries) {
    calls.release(2);
    await expireOne(ctx, side, x.key, x.copyKey, x.markerKey);
  }
  return true;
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
  let src: R2ObjectBody | null = null;
  try {
    calls.need(1);
    src = await liveOf(b, side).get(key);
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
    if (put === null) {
      await drain(src.body);
      s.alreadyThere++;
    } else s.copied++;
    return true;
  } catch (e) {
    // Includes a write the storage service refuses, such as one under a bucket lock.
    await drain(src?.body);
    fail(ctx, { step: "copy", side, key, error: message(e) });
    return false;
  }
}

/** Deletes a copy whose marker is old enough, then the marker. */
async function expireOne(ctx: Ctx, side: Side, key: string, copyKey: string, markerKey: string): Promise<void> {
  const { b, s } = ctx;
  const ss = ctx.state.sides[side];
  try {
    await b.copy.delete(copyKey);
  } catch (e) {
    // Refused (a lock, an outage): the marker stays, so a later run tries again.
    fail(ctx, { step: "expire", side, key, error: message(e) });
    return;
  }
  ss.expiredSinceRelease++;
  ss.markersSeen = Math.max(0, ss.markersSeen - 1);
  try {
    await b.copy.delete(markerKey);
    s.expired++;
  } catch (e) {
    // The marker without its copy is removed by a later run as an orphan.
    fail(ctx, { step: "expire-marker", side, key, error: message(e) });
  }
}
