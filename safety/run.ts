// One run of the safety copy (docs/runbook-cloudflare.md, "A safety copy of the files").
//
// The copy bucket holds, under fixed prefixes:
//   private/<key>            a copy of <key> in the private live bucket, written once
//   public/<key>             a copy of <key> in the public live bucket, written once
//   missing/<side>/<key>     an empty marker: when <key> was first seen missing from that
//                            side's live bucket (its upload time, or its first-seen metadata
//                            when that is later); a marker made under a release says so
//   restore/<side>/<key>     a restore request, written by the operator
//   restored/<side>/<key>    the result of a request, a small JSON body
//   hold/<side>.json         the side's hold, its count against the cap and its last release:
//                            outside the state, so a lost state changes none of them
//   state/safety-copy-bucket.txt  the sentinel the operator writes at setup, with the install id
//   state/run.json           the lease, the position of the current pass, and each side's
//                            counts for the pass and the day
//   state/last-run.json      the summary of the last run that held the lease to its end
//   state/accounted.json     the hashes of the keys the app's deletion receipts named, by side and
//                            by the UTC day this Worker read them (readReceipts)
// Each live bucket holds r2-check/safety-<role>.txt, its install marker, with the same id.
// Everything under private/ and public/ is written exactly once and deleted only by the
// expiry step, so the operator can lock those two prefixes; the rest is outside the lock. The
// one exception is the self-test's own copies, <side>/r2-check/safety-test/<day>-<side>.txt,
// which the walk never sees and only the self-test's clean-up deletes, once they are older than
// the retention and a day.
//
// What the Worker writes to a live bucket, and nothing else:
//   <key>                                   a restored key that was absent, on request
//   r2-check/safety-test/<day>-<side>.txt   the self-test's file, in each live bucket
//   r2-check/safety-status.json             the status of the last run, in the private one
// and the one thing it deletes there besides its own test files: the app's deletion receipts
// under r2-check/deleted/ (src/deletion-receipts.ts), each once it has kept what it says.
// The walk passes over everything under r2-check/, so none of these is ever copied by it,
// marked missing, counted against an allowance or the cap, or held.
//
// Deletion receipts. Before the app deletes stored objects it writes a receipt into the private
// bucket naming the SHA-256 of each key. A run reads the new receipts (readReceipts), keeps those
// hashes in state/accounted.json for the retention and two days, and deletes the receipts it read,
// so the next run reads only newer ones: what is left under the prefix is what is unread, so no
// position needs keeping. A missing file whose hash is kept is ACCOUNTED: its marker says so
// (`accounted`), it is made even on a held side, and neither it nor its expiry counts against the
// day's allowance or the cap, so it never holds a side. A missing file without one is UNACCOUNTED
// and keeps every limit and the hold, as before receipts existed. Before a batch of unaccounted
// files holds a side, the run reads the receipts once more, so a receipt written while the walk
// went on is not missed.
// Trust: only the app and the operator can write to the private bucket, and whoever can write a
// receipt can delete the files themselves. A receipt never deletes anything, and an accounted copy
// waits out the whole retention as every other copy does: a forged receipt can at most keep a side
// from being held, never make the copy forget a file sooner. A receipt that cannot be read, is too
// large or deviates in any way is counted as refused, deleted, and changes nothing.
//
// A run (0) checks that the three bindings are this install's buckets, takes the lease, reads
// the two sides' hold objects, (1) answers the restore requests, (2) does the next step of the
// day's self-test, then (3) walks each side in key order, from where the last run stopped,
// comparing three listings at once: the live bucket, the copy of that side and that side's
// markers, and (4) writes the status file. For every key the walk gives:
//   live, no copy             copy it (streamed, with its HTTP metadata), drop any marker
//   live and copy             compare the copy's record of the source etag and size; drop any marker
//   copy, no live, no marker  a new missing marker, decided in a batch (decide)
//   copy and marker, no live  delete the copy, then the marker, once the marker is old enough,
//                             decided in a batch (decide)
//   marker only               delete the marker (its copy is already gone)
// Every storage call counts against the run's call budget; a run that reaches it stops at the
// last key it finished, and the next run carries on from there.
//
// The self-test (selfTest below), once a UTC day and side, proves on the real storage that a
// file can be copied and brought back, with the same copyOne and the same restore request that
// restores() answers: it writes its test file to the live bucket and copies it; reads the copy
// back and compares it, deletes the live file and asks for its restore; once the restore is
// answered, compares the restored file; and in a later run removes the live file, the request
// and its result. Its record, the SHA-256 included, lives in state/run.json.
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
/** Calls kept back from the start for the end of a run: the lease release, the status file read and written, and the summary. */
const FINISH_CALLS = 4;
/** Calls spent checking the bindings: the copy's sentinel, and in each live bucket the sentinel and the install marker. */
const CHECK_CALLS = 5;
/** Calls a batch needs besides its own: the side's object written (a save and a write), and once more to correct it. */
const BATCH_CALLS = 4;
/** The calls one restore request may need. */
const RESTORE_COST = 5;
/** Failed tries a restore request gets before it is given up with a `failed` result. */
const RESTORE_TRIES = 3;
/** The position is saved after about this many calls, so a run stopped from outside loses little. */
const CHECKPOINT_CALLS = 10;
/** Objects per listing page; R2 gives at most 1,000. */
const PAGE = 1000;
/** The largest marker body read; anything larger is refused unread. */
const MAX_MARKER_BYTES = 256;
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
/**
 * The calls kept for the self-test in a run where it has something to do, its own restore
 * included: a run during the test copies at most 4 files fewer (2 calls a file). One test
 * restore is asked for at a time, so a run answers at most one, which costs RESTORE_COST. The
 * dearest step, the copy's check, takes 5: the copy read, the live file read and deleted, an
 * old answer deleted and the request written.
 */
export const SELF_TEST_CALLS = 8;
/** A test not passed this long after it started is failed. */
export const SELF_TEST_LIMIT_MS = 6 * 60 * 60_000;
/** Old test copies deleted per side and run, at most. */
const SELF_TEST_DELETES = 3;
/** Days of test files still to be removed kept per side; an older one is forgotten. */
const SELF_TEST_TIDY_KEPT = 7;
/** The largest status file read back; a larger one is not read. */
const MAX_STATUS_BYTES = 16_384;
/** Where the app writes its deletion receipts, in the private live bucket (src/deletion-receipts.ts). */
export const RECEIPT_PREFIX = "r2-check/deleted/";
/** A receipt's key, exactly as the app names it. */
const RECEIPT_KEY = /^r2-check\/deleted\/(\d{4}-\d{2}-\d{2})\/\d{13}-[0-9a-f]{16}\.json$/;
/** The largest receipt read: 10,000 prefixes and a little more (src/deletion-receipts.ts, RECEIPT_KEYS_AT_MOST). */
const MAX_RECEIPT_BYTES = 256_000;
/** The most prefixes one receipt may name. */
const RECEIPT_KEYS_AT_MOST = 10_000;
/** The most prefixes a receipt's custom metadata carries (src/deletion-receipts.ts, METADATA_KEYS_AT_MOST). */
const METADATA_KEYS_AT_MOST = 120;
/** Receipts listed at once, with their metadata: R2's most. */
const RECEIPT_LIST = 1000;
/**
 * The margin on the live-key bound (forgetKey): days beyond RECEIPT_DROP_DAYS. The bound compares the
 * live object's upload time, set by the storage, with the day this Worker read a receipt; the app that
 * deletes and re-creates files must keep a clock within a day or two of real time for it to hold.
 */
const LIVE_MARGIN_DAYS = 3;
/** Calls kept for listing the receipts' next pages while large ones fill the first. */
const LIST_PAGES_KEPT = 4;
/** Receipts left unread this long are deleted unread ("dropped"): their deletes are merely unaccounted. */
export const RECEIPT_DROP_DAYS = 14;
/** The kept hashes, by side and day. */
export const ACCOUNTED_KEY = "state/accounted.json";
/** The characters of each hash kept: 64 bits, so a chance match is out of the question. */
const HASH_CHARS = 16;
/** The most hashes kept in all; past it the oldest days go, and their files are merely unaccounted. */
export const ACCOUNTED_AT_MOST = 50_000;
/** Days a hash is kept beyond the retention. */
const ACCOUNTED_EXTRA_DAYS = 2;
/** How far past the retention a copy of a deleted file may still be there before it counts as overdue. */
export const OVERDUE_MARGIN_MS = 48 * 60 * 60_000;

export const STATE_KEY = "state/run.json";
export const LAST_RUN_KEY = "state/last-run.json";
/** The copy bucket's sentinel, holding the install id; no live bucket may hold it. */
export const SENTINEL_KEY = "state/safety-copy-bucket.txt";
/** The prefix the server version keeps its own objects under, and the install markers live under. Never copied. */
const MARKER_PREFIX = "r2-check/";
export const SIDES = ["private", "public"] as const;
export type Side = (typeof SIDES)[number];
const INSTALL_ID = /^[0-9a-f]{32}$/;

export function sentinelText(id: string): string {
  return `demo-platform safety copy ${id}\n`;
}
export function installMarkerKey(side: Side): string {
  return `${MARKER_PREFIX}safety-${side}.txt`;
}
export function installMarkerText(side: Side, id: string): string {
  return `demo-platform safety ${side} ${id}\n`;
}
export function holdKey(side: Side): string {
  return `hold/${side}.json`;
}
/** The status file, in the private live bucket. */
export const STATUS_KEY = `${MARKER_PREFIX}safety-status.json`;
/** The folder of the self-test's files: the only one under r2-check/ a restore request may name. */
export const SELF_TEST_PREFIX = `${MARKER_PREFIX}safety-test/`;
export function selfTestKey(day: string, side: Side): string {
  return `${SELF_TEST_PREFIX}${day}-${side}.txt`;
}
/** True only for a self-test file of `side`, with a real date: every other r2-check/ key is refused. */
export function isSelfTestKey(key: string, side: Side): boolean {
  const m = /^r2-check\/safety-test\/(\d{4}-\d{2}-\d{2})-(private|public)\.txt$/.exec(key);
  return m !== null && m[2] === side && isUtcDate(m[1]) && isAppKey(key);
}
function selfTestText(day: string, nonce: string): string {
  return `demo-platform safety self-test\n${day}\n${nonce}\n`;
}
function isSelfTestText(day: string, text: string): boolean {
  return new RegExp(`^demo-platform safety self-test\\n${day}\\n[0-9a-f]{32}\\n$`).test(text);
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
  /** When set, a release allows at most this many new markers. */
  releaseCount: number | null;
  callBudget: number;
  /** The daily self-test of copy and restore: SAFETY_SELF_TEST, "on" (the default) or "off". */
  selfTest: boolean;
};

/** The vars, read strictly. A value that cannot be used names its setting and stops the run. */
export function readSettings(env: Record<string, unknown>): Settings | { misconfigured: string } {
  const text = (name: string): string => {
    const v = env[name];
    return typeof v === "string" ? v.trim() : "";
  };
  const whole = (name: string, fallback: number, min: number, max: number, digits = 4): number | null => {
    const v = text(name);
    if (v === "") return fallback;
    if (!new RegExp(`^\\d{1,${digits}}$`).test(v)) return null;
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
  const releaseCount = text("SAFETY_RELEASE_COUNT") === "" ? null : whole("SAFETY_RELEASE_COUNT", 0, 1, 1_000_000, 7);
  if (text("SAFETY_RELEASE_COUNT") !== "" && releaseCount === null) return { misconfigured: "SAFETY_RELEASE_COUNT" };
  const allow = text("SAFETY_ALLOW_MASS_MISSING");
  if (allow !== "" && !isUtcDate(allow)) return { misconfigured: "SAFETY_ALLOW_MASS_MISSING" };
  const selfTest = text("SAFETY_SELF_TEST");
  if (selfTest !== "" && selfTest !== "on" && selfTest !== "off") return { misconfigured: "SAFETY_SELF_TEST" };
  return { retentionDays, maxNewMissingPercent, minNewMissing, maxMarkedPercent, allowMassMissingOn: allow === "" ? null : allow, releaseCount, callBudget, selfTest: selfTest !== "off" };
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

/** True if `key` is a file the Worker copies: an app key outside r2-check/. */
function isCopyable(key: string): boolean {
  return isAppKey(key) && !key.startsWith(MARKER_PREFIX);
}

/** A side's hold: when it tripped, and the numbers that tripped it. */
export type Hold = {
  since: string;
  /** The new markers in the batch that tripped it (0 when it tripped on expiry). */
  candidates: number;
  /** The day's allowance and the cap at that moment, and the side's copies they were taken from. */
  allowance: number;
  cap: number;
  total: number;
  /** The count against the cap when it tripped. */
  counted: number;
};

/** A side's object in hold/: the authority for its hold, its count against the cap and its last release. */
export type SideObject = {
  v: 2;
  side: Side;
  held: Hold | null;
  /** Copies expired since the last release, not counting those whose markers a release made. */
  expiredSinceRelease: number;
  /** The last release: its date, how many it allowed, and how many it still allows that day. */
  release: { day: string; count: number; left: number } | null;
  /** The days of the last releases: a marker counts as a release's only when its day is here. */
  releaseDays: string[];
  updatedAt: string;
};

/** What the state keeps for one side. */
export type SideState = {
  /** Copy objects counted on this side by the last pass that finished it, or null. */
  total: number | null;
  /** Copy objects seen on this side so far in the current pass, and those of them not copied in it. */
  seen: number;
  seenOld: number;
  /** Markers not made by a release, counted by the last finished pass (or null), and so far in this pass. */
  markersTotal: number | null;
  markersSeen: number;
  /** Such markers expired in this pass, which the last finished pass still counted. */
  expiredThisPass: number;
  /** The UTC day the two counts below are for. */
  day: string;
  markedToday: number;
  expiredToday: number;
  /** True once the side's object in hold/ has been written or read: missing after that, the side is held. */
  sideWritten: boolean;
  /**
   * Copies of deleted files still there past the retention and OVERDUE_MARGIN_MS: counted by the last
   * pass that finished the side (null before one), and so far in this pass. Optional: a state written
   * before them reads as none.
   */
  overdueTotal?: number | null;
  overdueSeen?: number;
  /** Accounted markers made, and accounted copies expired, on the UTC day `day`. Optional: a state written before them reads as none. */
  accountedToday?: number;
  accountedExpiredToday?: number;
};

/** The lease, the position of the current pass and each side's counts, kept in STATE_KEY. */
export type RunState = {
  v: 4;
  holder: string | null;
  expiresAt: number;
  /** The side the pass is on, and the last key finished there ("" for none yet). */
  side: Side;
  after: string;
  sides: Record<Side, SideState>;
  /** Failed tries so far of each restore request still waiting, by the request's key. */
  restoreTries: Record<string, number>;
  /**
   * Runs in a row that did not run cleanly, mirrored into the status file. Kept here, where the
   * app's key cannot reach it; optional, and a value that cannot be read counts as 0.
   */
  failedRunsInARow?: number;
  /**
   * Each side's self-test. Optional, and read on its own: a record that cannot be read starts
   * that side's test again and never makes the rest of the state fresh.
   */
  selfTest?: Record<Side, SideTest>;
  /** How many hashes state/accounted.json held when last written: 0 or absent, and a run with no receipt to read need not read it. */
  accountedKept?: number;
  /** Since when receipts have waited unread at the end of every reading (ms); absent when none waited. */
  backlogSince?: number;
  /** The last receipt key the last run's listing reached, while the listing went on past it; absent when it reached the end. */
  receiptsAfter?: string;
};

export type TestStep = "planted" | "copied" | "restore-requested" | "passed" | "failed";

/** One day's test of one side. */
export type TestRecord = {
  day: string;
  step: TestStep;
  /** When the test started, and when its step last changed (ms). */
  startedAt: number;
  at: number;
  /** The random line of the test file, and the SHA-256 of the whole file, in hex. */
  nonce: string;
  sha256: string;
  /** True once the test wrote its file to the live bucket (false: a file there is not its own). */
  written: boolean;
  /** Why it failed, when it did: a fixed text, never a storage error or a key. */
  error: string | null;
  /** Why the last try of the current step did not complete, a fixed text. */
  lastError: string | null;
};

export type SideTest = {
  rec: TestRecord | null;
  lastPassedDay: string | null;
  /**
   * Days of tests that are over whose files are still to be removed. `live` false leaves the
   * live file alone; true deletes it only while its SHA-256 is still `sha256`.
   */
  tidy: TidyEntry[];
  /** The UTC day the side's old copies were last looked through to the end. */
  cleanedDay: string;
};

export type TidyEntry = { day: string; live: boolean; sha256: string | null };

const STEPS: readonly TestStep[] = ["planted", "copied", "restore-requested", "passed", "failed"];

function freshTest(): SideTest {
  return { rec: null, lastPassedDay: null, tidy: [], cleanedDay: "" };
}

function parseTest(x: unknown): SideTest {
  const t = x as SideTest | null;
  const shortText = (v: unknown) => v === null || (typeof v === "string" && v.length <= 200);
  const rec = (r: TestRecord | null) =>
    r === null ||
    (typeof r === "object" &&
      isUtcDate(r.day) &&
      STEPS.includes(r.step) &&
      Number.isFinite(r.startedAt) &&
      Number.isFinite(r.at) &&
      typeof r.nonce === "string" &&
      /^[0-9a-f]{32}$/.test(r.nonce) &&
      typeof r.sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(r.sha256) &&
      typeof r.written === "boolean" &&
      shortText(r.error) &&
      shortText(r.lastError));
  const ok =
    t !== null &&
    typeof t === "object" &&
    rec(t.rec) &&
    (t.lastPassedDay === null || isUtcDate(t.lastPassedDay)) &&
    Array.isArray(t.tidy) &&
    t.tidy.length <= SELF_TEST_TIDY_KEPT &&
    t.tidy.every(
      (d) => d !== null && typeof d === "object" && isUtcDate(d.day) && typeof d.live === "boolean" && (d.live ? typeof d.sha256 === "string" && /^[0-9a-f]{64}$/.test(d.sha256) : d.sha256 === null),
    ) &&
    typeof t.cleanedDay === "string";
  return ok ? t : freshTest();
}

function freshSide(): SideState {
  return { total: null, seen: 0, seenOld: 0, markersTotal: null, markersSeen: 0, expiredThisPass: 0, day: "", markedToday: 0, expiredToday: 0, sideWritten: false };
}

function freshState(): RunState {
  return { v: 4, holder: null, expiresAt: 0, side: "private", after: "", sides: { private: freshSide(), public: freshSide() }, restoreTries: {} };
}

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * Reads a stored state: the state, or a fresh one for anything this code did not write, with
 * the lease of such a state kept when it can be read, so an unreadable state never lets two
 * runs work.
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
    count(x.expiredThisPass) &&
    typeof x.day === "string" &&
    count(x.markedToday) &&
    count(x.expiredToday) &&
    typeof x.sideWritten === "boolean";
  const ok =
    s?.v === 4 &&
    (s.holder === null || typeof s.holder === "string") &&
    typeof s.expiresAt === "number" &&
    SIDES.includes(s.side as Side) &&
    typeof s.after === "string" &&
    (s.after === "" || isAppKey(s.after)) &&
    SIDES.every((x) => side(s.sides?.[x])) &&
    typeof s.restoreTries === "object" &&
    s.restoreTries !== null &&
    Object.values(s.restoreTries).every(count);
  if (ok) {
    const state = s as RunState;
    if (state.failedRunsInARow !== undefined && !count(state.failedRunsInARow)) state.failedRunsInARow = 0;
    if (state.accountedKept !== undefined && !count(state.accountedKept)) delete state.accountedKept;
    if (state.backlogSince !== undefined && !count(state.backlogSince)) delete state.backlogSince;
    if (state.receiptsAfter !== undefined && (typeof state.receiptsAfter !== "string" || !state.receiptsAfter.startsWith(RECEIPT_PREFIX) || state.receiptsAfter.length > 200)) delete state.receiptsAfter;
    for (const x of SIDES) {
      const ss = state.sides[x];
      if (ss.accountedToday !== undefined && !count(ss.accountedToday)) ss.accountedToday = 0;
      if (ss.accountedExpiredToday !== undefined && !count(ss.accountedExpiredToday)) ss.accountedExpiredToday = 0;
    }
    for (const x of SIDES) {
      const ss = state.sides[x];
      if (ss.overdueTotal !== undefined && ss.overdueTotal !== null && !count(ss.overdueTotal)) ss.overdueTotal = null;
      if (ss.overdueSeen !== undefined && !count(ss.overdueSeen)) ss.overdueSeen = 0;
    }
    if (state.selfTest !== undefined) {
      const t = state.selfTest as unknown as Record<string, unknown> | null;
      state.selfTest = { private: parseTest(t?.private), public: parseTest(t?.public) };
    }
    return { state, fresh: false };
  }
  const fresh = freshState();
  if (s !== null && typeof s === "object" && typeof s.holder === "string" && typeof s.expiresAt === "number") {
    fresh.holder = s.holder;
    fresh.expiresAt = s.expiresAt;
  }
  return { state: fresh, fresh: true };
}

function emptySide(side: Side, at: number): SideObject {
  return { v: 2, side, held: null, expiredSinceRelease: 0, release: null, releaseDays: [], updatedAt: new Date(at).toISOString() };
}

/** The hold a side object that cannot be read, or not read, stands for. */
function unreadableHold(): Hold {
  return { since: "unreadable", candidates: 0, allowance: 0, cap: 0, total: 0, counted: 0 };
}

/** Reads a side object; one that cannot be read holds its side. */
function parseSide(side: Side, text: string, at: number): SideObject {
  try {
    const o = JSON.parse(text) as SideObject;
    const hold = (h: Hold | null) => h === null || (typeof h === "object" && typeof h.since === "string" && [h.candidates, h.allowance, h.cap, h.total, h.counted].every(count));
    const release = (r: SideObject["release"]) => r === null || (typeof r === "object" && typeof r.day === "string" && count(r.count) && count(r.left));
    const days = (d: unknown) => Array.isArray(d) && d.every((x) => typeof x === "string");
    if (o?.v === 2 && o.side === side && hold(o.held) && count(o.expiredSinceRelease) && release(o.release) && days(o.releaseDays)) return o;
  } catch {
    // Falls through.
  }
  return { ...emptySide(side, at), held: unreadableHold() };
}

export type Failure = { step: string; side?: Side; key?: string; error: string };
export type Suspicion = { why: "fresh-state" } | { side: Side; why: "empty-live-listing" | "side-object-missing" } | ({ side: Side; why: "held" } & Hold);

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
  /** New missing markers of files the app's receipts account for (counted in newlyMissing too). */
  accounted: number;
  /** Deletion receipts read and kept, and those refused (unreadable, too large, deviating). */
  receiptsRead: number;
  receiptsRefused: number;
  /** Steps of reading the receipts that failed (a listing, a read, a save): never a failed run, as the files are not touched. */
  receiptsFailed: number;
  /** Receipts left unread for RECEIPT_DROP_DAYS, deleted unread: their deletes are unaccounted. */
  receiptsDropped: number;
  /** Expiries of accounted copies left for the next day by their own daily cap. */
  accountedExpiryDeferred: number;
  /** Missing files without a receipt left for the next pass while receipts still wait to be read: neither marked nor held. */
  waitingForReceipts: number;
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
  /** Keys the Worker does not copy, found in a listing and left alone. */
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
    accounted: 0,
    receiptsRead: 0,
    receiptsRefused: 0,
    receiptsFailed: 0,
    receiptsDropped: 0,
    accountedExpiryDeferred: 0,
    waitingForReceipts: 0,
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

/** Thrown before a call that the budget cannot pay for, or when a save failed: the run stops its work. */
class OutOfCalls extends Error {}
/** Thrown when a listing fails: the side stops for this run, and nothing is decided from it. */
class ListingFailed extends Error {}
/** Thrown when a write finds the lease, or a side object, taken over: the run stops at once. */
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
  /** Frees `n` held calls, to be made now or not at all. A reservation is never freed twice. */
  release(n: number): void {
    if (n > this.held) throw new Error("a call reservation was freed twice");
    this.held -= n;
  }
  /** Frees one held call for the run's last two writes; never throws, so they are never lost. */
  finishCall(): void {
    this.held = Math.max(0, this.held - 1);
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

/**
 * One listing, walked in key order a page at a time, with the prefix taken off each key. Keys
 * under r2-check/ are passed over: they are the server's and the install markers, never copied.
 */
class Listing {
  private buf: Item[] = [];
  private cursor: string | undefined;
  private started = false;
  private done = false;
  /** Objects the listing returned, those under r2-check/ left out. */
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
      for (const obj of page.objects) {
        const key = obj.key.slice(this.prefix.length);
        if (obj.key.startsWith(this.prefix) && key.startsWith(MARKER_PREFIX)) continue;
        this.raw++;
        if (!obj.key.startsWith(this.prefix) || !isCopyable(key)) this.ignored();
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

/** A side's object as read: the object, its etag (null when absent) and whether it may be written. */
type SideRecord = { obj: SideObject; etag: string | null; writable: boolean };

/** A run's clock, its calls, its lease, the side objects and its summary. */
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
  sides: Record<Side, SideRecord>;
  /** The kept hashes, once read this run (null before, or when there were no calls for them). */
  accounted: Accounted | null;
  /** True once the receipts were read again before a hold. */
  receiptsRefreshed: boolean;
  /** True while receipts wait that this run did not read: unaccounted files then wait for the next pass. */
  receiptBacklog: boolean;
  /** Missing files this run, by side: markers made for accounted ones, and unaccounted ones marked or held back. */
  missing: Record<Side, { accounted: number; unaccounted: number }>;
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

/** A small object's text, or null when it is absent or larger than a marker can be. */
async function smallText(bucket: Bucket, key: string): Promise<string | null | "too large"> {
  const o = await bucket.get(key);
  if (o === null) return null;
  if (o.size > MAX_MARKER_BYTES) {
    await drain(o.body);
    return "too large";
  }
  return o.text();
}

/**
 * Checks that the bindings are this install's three buckets, with reads only: the copy
 * bucket's sentinel names an install id, neither live bucket holds the sentinel, and each
 * live bucket holds its install marker with its own role and the same id. Answers what is
 * wrong, or null, and whether the copy bucket and the private bucket were both proven this
 * install's before anything was found wrong. A read that throws is the caller's error: the run
 * is refused.
 */
async function checkBindings(b: Buckets): Promise<{ wrong: string | null; privateProven: boolean }> {
  const no = (wrong: string) => ({ wrong, privateProven: false });
  const sentinel = await smallText(b.copy, SENTINEL_KEY);
  if (sentinel === null) return no("COPY: no sentinel");
  const id = sentinel === "too large" ? null : /^demo-platform safety copy ([0-9a-f]{32})\n$/.exec(sentinel)?.[1];
  if (id === null || id === undefined || !INSTALL_ID.test(id)) return no("COPY: sentinel not understood");
  let privateProven = false;
  for (const [name, side, bucket] of [
    ["LIVE_PRIVATE", "private", b.livePrivate],
    ["LIVE_PUBLIC", "public", b.livePublic],
  ] as const) {
    if ((await bucket.head(SENTINEL_KEY)) !== null) return { wrong: `${name}: holds the sentinel`, privateProven };
    const marker = await smallText(bucket, installMarkerKey(side));
    if (marker === null) return { wrong: `${name}: no install marker`, privateProven };
    if (marker !== installMarkerText(side, id)) return { wrong: `${name}: install marker of another install or role`, privateProven };
    if (side === "private") privateProven = true;
  }
  return { wrong: null, privateProven };
}

/**
 * True if the copy holds a copy on `side` other than the self-test's own (under
 * <side>/r2-check/). A page of only test copies that is not the whole listing counts as
 * holding some, the safe answer for both guards that ask.
 */
async function holdsCopies(bucket: Bucket, side: Side): Promise<boolean> {
  const page = await listOrFail(bucket, { prefix: `${side}/`, limit: PAGE });
  return page.truncated || page.objects.some((o) => !o.key.slice(side.length + 1).startsWith(MARKER_PREFIX));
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
  testing: { freeReservationsEarly?: boolean } = {},
): Promise<RunResult> {
  // A setting that cannot be used: nothing is read or written, so a run that is working
  // keeps its own summary; the log line says what is wrong.
  if ("misconfigured" in settingsOrError) return { outcome: "misconfigured", setting: settingsOrError.misconfigured, calls: 0 };
  const settings = settingsOrError;
  const calls = new Calls(settings.callBudget);
  const b = charged(buckets, calls);
  const started = now();

  // Bindings that are not this install's buckets: refused before any write anywhere, but the
  // status file in a private bucket proven this install's (with the copy bucket) just before.
  try {
    calls.need(CHECK_CALLS);
    const { wrong, privateProven } = await checkBindings(b);
    if (wrong !== null) {
      if (privateProven) await statusWhenMisconfigured(b, calls, started, settings.retentionDays);
      return { outcome: "misconfigured", setting: wrong, calls: calls.used };
    }
  } catch (e) {
    return { outcome: "error", error: message(e), calls: calls.used };
  }

  // The lease: read the state, and take it over with a write that only succeeds if nobody
  // wrote it in between (R2's conditional put on the etag read).
  let state: RunState;
  let freshStart: boolean;
  let leaseEtag: string;
  let seen: RunState | null = null;
  try {
    calls.need(1);
    const cur = await b.copy.get(STATE_KEY);
    const curText = cur === null ? null : await cur.text();
    ({ state, fresh: freshStart } = curText === null ? { state: freshState(), fresh: true } : parseState(curText));
    if (!freshStart) seen = state;
    // Busy: the run holding the lease writes the status at its end, and one that died lets its
    // lease expire within LEASE_MS, so the next run writes it. A busy run writing it could land
    // after the holder's and hide its result.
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
    // The bindings are proven: the status says so, from the state as far as it was read.
    const error = message(e);
    calls.finishCall();
    calls.finishCall();
    const prev = await readStatus(b);
    await writeStatus(b, { outcome: "error", at: started, finished: false, failed: prev.error === null ? 0 : 1, held: [], suspicious: [], state: seen, failedRunsInARow: streak(seen, prev) + 1, retentionDays: settings.retentionDays });
    return { outcome: "error", error, calls: calls.used };
  }

  const ctx: Ctx = {
    b,
    now,
    started,
    calls,
    s: emptySummary(started),
    settings,
    state,
    leaseEtag,
    savedAt: calls.used,
    sides: { private: { obj: emptySide("private", started), etag: null, writable: true }, public: { obj: emptySide("public", started), etag: null, writable: true } },
    accounted: null,
    receiptsRefreshed: false,
    receiptBacklog: false,
    missing: { private: { accounted: 0, unaccounted: 0 }, public: { accounted: 0, unaccounted: 0 } },
  };
  let leaseLost = false;
  try {
    // The side objects: read once a run. One that cannot be read holds its side for the run,
    // and one whose read throws is not written either.
    for (const side of SIDES) {
      calls.need(1);
      try {
        const o = await b.copy.get(holdKey(side));
        if (o !== null) {
          ctx.sides[side] = { obj: parseSide(side, await o.text(), started), etag: o.etag, writable: true };
          state.sides[side].sideWritten = true;
        } else if (state.sides[side].sideWritten) {
          // Removed by hand: its count is lost, so the side is held until a dated release.
          ctx.sides[side].obj.held = { ...unreadableHold(), since: "side-object-missing" };
          ctx.s.suspicious.push({ side, why: "side-object-missing" });
        }
      } catch (e) {
        fail(ctx, { step: "hold", side, error: message(e) });
        ctx.sides[side] = { obj: { ...emptySide(side, started), held: unreadableHold() }, etag: null, writable: false };
      }
    }
    // A state that was missing or damaged, where the copy already holds copies, is reported:
    // the counts of the pass and the day start again, and no side expires anything until a
    // whole pass of it is done.
    if (freshStart) {
      let holds = false;
      for (const side of SIDES) {
        calls.need(1);
        // The self-test's own copies are not copies to report.
        if (await holdsCopies(b.copy, side)) holds = true;
      }
      if (holds) ctx.s.suspicious.push({ why: "fresh-state" });
    }
    // The self-test's calls are kept back while the restore requests are answered, then used.
    const pool = selfTestDue(ctx) ? SELF_TEST_CALLS : 0;
    const asked = pool > 0 ? SIDES.filter((x) => testOf(ctx, x).rec?.step === "restore-requested").length : 0;
    calls.held += pool;
    try {
      await restores(ctx);
    } finally {
      calls.held -= pool;
    }
    if (pool > 0) await selfTest(ctx, Math.max(0, pool - asked * RESTORE_COST));
    await readReceipts(ctx);
    await pass(ctx);
    // The kept prefixes the walk forgot (files marked or found again), saved when a call is left for it.
    // A save that fails is counted with the receipts' failures and never fails the run (a lost lease does).
    try {
      await saveAccounted(ctx);
    } catch (e) {
      if (e instanceof LeaseLost) throw e;
      if (!(e instanceof OutOfCalls)) ctx.s.receiptsFailed++;
    }
    // Tests only: every reservation freed, so the end's own frees would be second ones.
    if (testing.freeReservationsEarly) calls.held = 0;
  } catch (e) {
    if (e instanceof LeaseLost) leaseLost = true;
    else if (!(e instanceof OutOfCalls)) fail(ctx, { step: "run", error: message(e) });
  }
  // Every run says which sides are held, until the operator releases them.
  for (const side of SIDES) {
    const held = ctx.sides[side].obj.held;
    if (held !== null && !ctx.s.suspicious.some((x) => x.why === "held" && x.side === side)) ctx.s.suspicious.push({ side, why: "held", ...held });
  }

  // Release the lease and keep the position, again only if the lease is still ours.
  if (!leaseLost) {
    ctx.s.calls = calls.used + calls.held;
    // The count of runs in a row that did not run cleanly is kept in the state, saved with the
    // lease's release; the last status file only bridges runs that could not save it.
    calls.finishCall();
    const prev = await readStatus(b);
    if (prev.error !== null) fail(ctx, { step: "status", error: prev.error });
    state.failedRunsInARow = ctx.s.failed > 0 ? Math.min(streak(state, prev) + 1, Number.MAX_SAFE_INTEGER) : 0;
    state.holder = null;
    state.expiresAt = 0;
    try {
      calls.finishCall();
      const put = await b.copy.put(STATE_KEY, JSON.stringify(state), { onlyIf: { etagMatches: ctx.leaseEtag }, httpMetadata: { contentType: "application/json" } });
      leaseLost = put === null;
    } catch (e) {
      fail(ctx, { step: "state", error: message(e) });
    }
  }
  if (!leaseLost) {
    // The status file, only while the lease was ours to the end: a run that lost it would
    // overwrite the status of the run that took over.
    calls.finishCall();
    const held = SIDES.filter((x) => ctx.sides[x].obj.held !== null);
    const holds = { private: holdFacts(ctx.sides.private.obj.held), public: holdFacts(ctx.sides.public.obj.held) };
    const error = await writeStatus(b, { outcome: "ran", at: started, finished: ctx.s.finished, failed: ctx.s.failed, held, suspicious: ctx.s.suspicious, state, failedRunsInARow: state.failedRunsInARow ?? 0, missing: ctx.missing, holds, retentionDays: settings.retentionDays, receiptsDropped: ctx.s.receiptsDropped });
    if (error !== null) fail(ctx, { step: "status", error });
    try {
      calls.finishCall();
      await b.copy.put(LAST_RUN_KEY, JSON.stringify(ctx.s), { httpMetadata: { contentType: "application/json" } });
    } catch (e) {
      fail(ctx, { step: "summary", error: message(e) });
    }
  }
  ctx.s.calls = calls.used;
  return { outcome: "ran", summary: ctx.s, leaseLost };
}

// --- The status file ---------------------------------------------------------------------

/** What a test side looks like in the status file; null when the side has no test yet. */
export type TestStatus = { day: string; step: TestStep; at: string; error?: string; lastPassedDay: string | null } | null;

/** r2-check/safety-status.json, rewritten after every run that got past the bindings check (but a busy one). */
export type Status = {
  v: 2;
  at: string;
  run: {
    outcome: "ran" | "busy" | "misconfigured" | "error";
    finished: boolean;
    failed: number;
    failedRunsInARow: number;
    held: Side[];
    /** The suspicious reports, with the side and the reason only (no figures, never a key). */
    suspicious: { side?: Side; why: string }[];
    copies: Record<Side, number | null>;
    /** v2: missing files this run, by side: accounted ones marked, and unaccounted ones marked or held back. */
    missing: Record<Side, { accounted: number; unaccounted: number }>;
    /** v2: each held side's hold: since when, and how many unaccounted files tripped it (0 for a hold no batch tripped). */
    holds: Record<Side, { since: string; files: number } | null>;
    /** v2: copies of deleted files still there past the retention and OVERDUE_MARGIN_MS, by side; null before any was counted. */
    overdue: Record<Side, number | null>;
    /** v2: SAFETY_RETENTION_DAYS. */
    retentionDays: number;
    /** v2: accounted markers made today (UTC) by side, for the digest's line on a large deletion on purpose. */
    accountedToday: Record<Side, number>;
    /** v2: receipts this run deleted unread after RECEIPT_DROP_DAYS. */
    receiptsDropped: number;
  };
  tests: Record<Side, TestStatus>;
};

export type StatusInput = {
  outcome: "ran" | "misconfigured" | "error";
  at: number;
  finished: boolean;
  failed: number;
  held: Side[];
  suspicious: Suspicion[];
  state: RunState | null;
  failedRunsInARow: number;
  missing?: Record<Side, { accounted: number; unaccounted: number }>;
  holds?: Record<Side, { since: string; files: number } | null>;
  /** SAFETY_RETENTION_DAYS, for the overdue counts' words. */
  retentionDays: number;
  receiptsDropped?: number;
};

/** A hold as the status file names it. */
function holdFacts(h: Hold | null): { since: string; files: number } | null {
  return h === null ? null : { since: h.since.slice(0, 40), files: h.candidates };
}

/** A side's accounted markers made on the status file's UTC day. */
function todayOf(x: StatusInput, side: Side): number {
  const ss = x.state?.sides[side];
  return ss !== undefined && ss.day === utcDay(x.at) ? (ss.accountedToday ?? 0) : 0;
}

/** A side's overdue count for the status file: the larger of the last finished pass's and this pass's so far. */
function overdueOf(ss: SideState | undefined): number | null {
  if (ss === undefined) return null;
  const seen = ss.overdueSeen ?? 0;
  const total = ss.overdueTotal ?? null;
  return total === null && seen === 0 ? null : Math.max(total ?? 0, seen);
}

/** The last status file's outcome and count, or nulls when there is none or it cannot be read. */
type PrevStatus = { outcome: string | null; count: number; error: string | null };

async function readStatus(b: Buckets): Promise<PrevStatus> {
  try {
    const o = await b.livePrivate.get(STATUS_KEY);
    if (o === null) return { outcome: null, count: 0, error: null };
    if (o.size > MAX_STATUS_BYTES) {
      await drain(o.body);
      return { outcome: null, count: 0, error: null };
    }
    const run = (JSON.parse(await o.text()) as { run?: { outcome?: unknown; failedRunsInARow?: unknown } } | null)?.run;
    const n = run?.failedRunsInARow;
    return count(n) && typeof run?.outcome === "string" ? { outcome: run.outcome, count: n as number, error: null } : { outcome: null, count: 0, error: null };
  } catch (e) {
    return { outcome: null, count: 0, error: message(e) };
  }
}

/**
 * The count of bad runs before this one: the state's, or, after runs that could not save the
 * state (the last status says misconfigured or error), the status file's when it is higher. A
 * status file that cannot be read, or a lost state after a run that ran, starts it from the state;
 * a state that could not be read takes the status file's.
 */
function streak(state: RunState | null, prev: PrevStatus): number {
  // A state that could not be read at all (a run refused or failing before its lease): the
  // status file is the only record.
  if (state === null) return prev.count;
  const kept = state.failedRunsInARow ?? 0;
  return prev.outcome !== null && prev.outcome !== "ran" ? Math.max(kept, prev.count) : kept;
}

function testStatus(t: SideTest | undefined): TestStatus {
  const rec = t?.rec ?? null;
  if (t === undefined || rec === null) return null;
  return { day: rec.day, step: rec.step, at: new Date(rec.at).toISOString(), ...(rec.step === "failed" && rec.error !== null ? { error: rec.error } : {}), lastPassedDay: t.lastPassedDay };
}

/**
 * Writes the status file over the last one: one call, which the caller has freed. The count of
 * runs in a row that did not run cleanly (an outcome other than `ran`, or a failure) is the
 * caller's. Never throws: answers what failed, or null.
 */
/** The status file's contents for a run (exported so the app's monitor can test its reader against the real shape). */
export function statusOf(x: StatusInput): Status {
  const none = { accounted: 0, unaccounted: 0 };
  const holdOf = (side: Side) => x.holds?.[side] ?? (x.held.includes(side) ? { since: "unknown", files: 0 } : null);
  return {
    v: 2,
    at: new Date(x.at).toISOString(),
    run: {
      outcome: x.outcome,
      finished: x.finished,
      failed: x.failed,
      failedRunsInARow: Math.min(x.failedRunsInARow, Number.MAX_SAFE_INTEGER),
      held: x.held,
      suspicious: x.suspicious.map((s) => ("side" in s ? { side: s.side, why: s.why } : { why: s.why })),
      copies: { private: x.state?.sides.private.total ?? null, public: x.state?.sides.public.total ?? null },
      missing: { private: { ...(x.missing?.private ?? none) }, public: { ...(x.missing?.public ?? none) } },
      holds: { private: holdOf("private"), public: holdOf("public") },
      overdue: { private: overdueOf(x.state?.sides.private), public: overdueOf(x.state?.sides.public) },
      retentionDays: x.retentionDays,
      accountedToday: { private: todayOf(x, "private"), public: todayOf(x, "public") },
      receiptsDropped: x.receiptsDropped ?? 0,
    },
    tests: { private: testStatus(x.state?.selfTest?.private), public: testStatus(x.state?.selfTest?.public) },
  };
}

async function writeStatus(b: Buckets, x: StatusInput): Promise<string | null> {
  let error: string | null = null;
  const status = statusOf(x);
  try {
    await b.livePrivate.put(STATUS_KEY, JSON.stringify(status), { httpMetadata: { contentType: "application/json" } });
  } catch (e) {
    error = message(e);
  }
  return error;
}

/**
 * The status of a run refused at the bindings check, written only when the copy bucket and the
 * private bucket were proven this install's: the state and the two sides' objects read from the
 * copy bucket, nothing written anywhere else, and no failure if any of it cannot be done.
 */
async function statusWhenMisconfigured(b: Buckets, calls: Calls, at: number, retentionDays: number): Promise<void> {
  try {
    calls.need(3);
    const cur = await b.copy.get(STATE_KEY);
    const text = cur === null ? null : await cur.text();
    const state = text === null ? null : parseState(text);
    const st = state === null || state.fresh ? null : state.state;
    const held: Side[] = [];
    for (const side of SIDES) {
      const o = await b.copy.get(holdKey(side));
      const h = o === null ? (st?.sides[side].sideWritten ? unreadableHold() : null) : parseSide(side, await o.text(), at).held;
      if (h !== null) held.push(side);
    }
    calls.finishCall();
    calls.finishCall();
    const prev = await readStatus(b);
    // A refused run is a bad run too: a Worker refused every hour must not look healthy. It
    // cannot save the state, so the status file carries the count to the next run.
    await writeStatus(b, { outcome: "misconfigured", at, finished: false, failed: prev.error === null ? 0 : 1, held, suspicious: held.map((side) => ({ side, why: "held", ...unreadableHold() })), state: st, failedRunsInARow: streak(st, prev) + 1, retentionDays });
  } catch {
    // Nothing is written then: the reader finds the status old.
  }
}

/**
 * Saves the state, lease still held, with a write that only succeeds while the lease is
 * ours. Throws LeaseLost if it is not, and OutOfCalls if the save failed or has no call.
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

/**
 * Writes a side's object: first the state, so the lease is known to be ours, then the object
 * with a write that only succeeds if nobody wrote it since it was read. Throws LeaseLost when
 * either was taken over; false when the object's write failed, true when it is written.
 */
async function writeSide(ctx: Ctx, side: Side): Promise<boolean> {
  const rec = ctx.sides[side];
  if (!rec.writable) return false;
  await checkpoint(ctx);
  rec.obj.updatedAt = new Date(ctx.now()).toISOString();
  let put: R2Object | null;
  try {
    ctx.calls.need(1);
    put = await ctx.b.copy.put(holdKey(side), JSON.stringify(rec.obj), {
      onlyIf: rec.etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: rec.etag },
      httpMetadata: { contentType: "application/json" },
    });
  } catch (e) {
    fail(ctx, { step: "hold", side, error: message(e) });
    return false;
  }
  if (put === null) {
    // Someone else wrote it: this run is not the one in charge any more.
    rec.writable = false;
    if (rec.obj.held === null) rec.obj.held = unreadableHold();
    throw new LeaseLost();
  }
  rec.etag = put.etag;
  ctx.state.sides[side].sideWritten = true;
  return true;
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
    // An app key outside r2-check/, or the self-test's own file of that side: never an install
    // marker, the status file or anything else under r2-check/.
    if (slash < 0 || !SIDES.includes(side) || !(isCopyable(key) || isSelfTestKey(key, side))) {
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
  // The self-test's restores are answered the same way, but not counted with the operator's.
  const s = isSelfTestKey(key, side) ? emptySummary(0) : ctx.s;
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
      s.notInCopy++;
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
        s.restored++;
        result = { status: "restored", at, size: put.size, etag: put.etag };
      } else {
        await drain(src.body);
        // A request already answered `restored` whose clean-up failed: its result stays.
        calls.need(1);
        const prior = await b.copy.get(resultKey);
        const priorStatus = prior === null ? null : (JSON.parse(await prior.text()) as { status?: unknown }).status;
        if (priorStatus === "restored") result = null;
        else {
          s.skipped++;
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
    s.restoreFailed++;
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
      ss.overdueTotal = ss.overdueSeen ?? 0;
    }
    ss.overdueSeen = 0;
    ss.seen = 0;
    ss.seenOld = 0;
    ss.markersSeen = 0;
    ss.expiredThisPass = 0;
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
    ss.accountedToday = 0;
    ss.accountedExpiredToday = 0;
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

/** How many accounted copies may expire in one day: the larger of ten allowances and 5% of the side's copies. */
function accountedExpiryCap(ctx: Ctx, side: Side): number {
  return Math.max(10 * allowance(ctx, side), Math.floor((5 * baseOf(ctx, side)) / 100));
}

/** How many markers, with the copies expired since the last release, a side may have at once. */
function cap(ctx: Ctx, side: Side): number {
  return Math.max(ctx.settings.minNewMissing, Math.floor((ctx.settings.maxMarkedPercent * baseOf(ctx, side)) / 100));
}

/**
 * The count against the cap: the side's markers that no release made (the larger of the last
 * finished pass's count, less those expired since, and this pass's count so far), plus the
 * copies expired since the last release.
 */
function counted(ctx: Ctx, side: Side): number {
  const ss = ctx.state.sides[side];
  const markers = Math.max(Math.max(0, (ss.markersTotal ?? 0) - ss.expiredThisPass), ss.markersSeen);
  return markers + ctx.sides[side].obj.expiredSinceRelease;
}

function today(ctx: Ctx): string {
  return utcDay(ctx.now());
}

function isHeld(ctx: Ctx, side: Side): boolean {
  return ctx.sides[side].obj.held !== null;
}

/** A batch of new markers and of expiries found on a side, waiting to be decided. */
type Expiry = { key: string; copyKey: string; markerKey: string; byRelease: boolean; accounted: boolean };
/** `marks`: unaccounted files for new markers; `accounted`: files the receipts account for. */
type Batch = { marks: string[]; accounted: string[]; expiries: Expiry[] };
const emptyBatch = (): Batch => ({ marks: [], accounted: [], expiries: [] });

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
  let batch: Batch = emptyBatch();
  const retentionMs = settings.retentionDays * DAY_MS;
  let complete = false;
  const pending = () => batch.marks.length + batch.accounted.length + batch.expiries.length > 0;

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
      liveEmpty = (await listOrFail(live, { limit: PAGE })).objects.every((o) => o.key.startsWith(MARKER_PREFIX));
    }
    if (liveEmpty) {
      calls.need(1);
      // The self-test's own copies are left out: they never make a side look emptied.
      if (await holdsCopies(b.copy, side)) {
        s.suspicious.push({ side, why: "empty-live-listing" });
        return "suspicious";
      }
    }

    for (;;) {
      if (!timeLeft(ctx)) break;
      // Now and then: decide the batch (taken out first, so it is never decided twice), and
      // save the position past it.
      if (calls.used - ctx.savedAt >= CHECKPOINT_CALLS && calls.can(1)) {
        const decided = batch;
        batch = emptyBatch();
        const saved = await decide(ctx, side, decided);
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
      const held = isHeld(ctx, side);
      const tag = inM?.customMetadata?.released;
      const byRelease = typeof tag === "string" && ctx.sides[side].obj.releaseDays.includes(tag);
      // A marker made for a file the app's receipts accounted for: it counts against nothing.
      const markAccounted = inM?.customMetadata?.accounted === "1";
      const exempt = byRelease || markAccounted;
      const firstSeen = inM === null ? 0 : Math.max(inM.uploaded.getTime(), Date.parse(inM.customMetadata?.["first-seen"] ?? "") || 0);
      // Expiry needs a side that is not held and whose counts come from a whole pass.
      const due = !inL && inC !== null && inM !== null && ctx.now() - firstSeen >= retentionMs && !held && ss.total !== null;
      // A missing file the receipts account for gets its marker even on a held side.
      const acc = !inL && inC !== null && inM === null ? await isAccounted(ctx, side, key) : false;
      const newMark = !inL && inC !== null && inM === null && (!held || acc);
      const extra = (newMark || due) && !pending() ? BATCH_CALLS : 0;
      const cost = (inL && !inC ? 2 : 0) + (inL && inM ? 1 : 0) + (newMark ? 1 : 0) + (due ? 2 : 0) + (!inL && !inC && inM ? 1 : 0) + extra;
      if (!calls.can(cost)) break;
      calls.held += extra;
      // A file found in the live bucket again: a receipt kept for it no longer accounts for a later loss.
      if (inL && ctx.accounted !== null && ctx.accounted.sets[side].size > 0) await forgetKey(ctx, side, key, { uploaded: inL.uploaded });
      if (inL) {
        if (inC) {
          ss.seen++;
          ss.seenOld++;
          const meta = inC.customMetadata ?? {};
          if (meta["source-etag"] === inL.etag && meta["source-size"] === String(inL.size)) s.alreadyThere++;
          else s.changedKept++;
        } else {
          const r = await copyOne(ctx, side, key);
          if (r === "copied" || r === "already") ss.seen++;
        }
        if (inM) {
          try {
            calls.need(1);
            await b.copy.delete(inM.key);
            s.reappeared++;
          } catch (e) {
            if (!exempt) ss.markersSeen++;
            fail(ctx, { step: "reappeared", side, key, error: message(e) });
          }
        }
      } else if (inC && !inM) {
        ss.seen++;
        ss.seenOld++;
        if (acc) {
          calls.held++;
          batch.accounted.push(key);
        } else if (held) {
          s.heldBack++;
          ctx.missing[side].unaccounted++;
          // Held back for longer than the retention and the margin: overdue, which the monitor mails.
          const since = Date.parse(ctx.sides[side].obj.held?.since ?? "");
          if (Number.isFinite(since) && ctx.now() - since >= retentionMs + OVERDUE_MARGIN_MS) ss.overdueSeen = (ss.overdueSeen ?? 0) + 1;
        } else {
          calls.held++;
          batch.marks.push(key);
        }
      } else if (inC && inM) {
        ss.seen++;
        ss.seenOld++;
        if (!exempt) ss.markersSeen++;
        if (ctx.now() - firstSeen >= retentionMs + OVERDUE_MARGIN_MS) ss.overdueSeen = (ss.overdueSeen ?? 0) + 1;
        if (due) {
          calls.held += 2;
          batch.expiries.push({ key, copyKey: inC.key, markerKey: inM.key, byRelease, accounted: markAccounted });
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

  const decided = batch;
  batch = emptyBatch();
  await decide(ctx, side, decided);
  return complete ? "done" : "stopped";
}

/**
 * On the date SAFETY_ALLOW_MASS_MISSING names, releases the side's hold once: it may then
 * get exactly the hold's candidates plus the day's allowance in new markers (or
 * SAFETY_RELEASE_COUNT, when that is smaller), past both the allowance and the cap; more
 * than that holds it again, and needs another date. The release is one write of the side's
 * object, which lifts the hold and records the release together.
 */
async function releaseIfDated(ctx: Ctx, side: Side): Promise<void> {
  const rec = ctx.sides[side];
  const hold = rec.obj.held;
  const day = today(ctx);
  if (hold === null || !rec.writable || ctx.settings.allowMassMissingOn !== day || rec.obj.release?.day === day) return;
  const full = hold.candidates + allowance(ctx, side);
  const n = ctx.settings.releaseCount === null ? full : Math.min(ctx.settings.releaseCount, full);
  ctx.calls.need(2);
  const before = rec.obj;
  // What the operator confirms: everything counted against the cap until now.
  rec.obj = { ...before, held: null, release: { day, count: n, left: n }, releaseDays: [...before.releaseDays, day].slice(-50), expiredSinceRelease: 0 };
  if (!(await writeSide(ctx, side))) {
    rec.obj = before;
    return;
  }
  ctx.s.released.push({ side, count: n });
}

/**
 * Decides a batch. A held side gets no marker and no expiry. A release in use for the day
 * takes the markers while it lasts, and marks them as its own. Otherwise a batch of markers
 * larger than what is left of the side's allowance for the day, or that would take the count
 * past the cap, gets none and holds the side; and a side whose count is already past the cap
 * expires nothing and is held. Expiries take at most what is left of the day's allowance; the
 * rest wait. What is to be done is counted and saved first (the state, and the side's object
 * when its count or hold changed), so a run stopped from outside can only have done less than
 * it counted. True if it saved.
 */
async function decide(ctx: Ctx, side: Side, batch: Batch): Promise<boolean> {
  const { b, calls, s } = ctx;
  if (batch.marks.length + batch.accounted.length + batch.expiries.length === 0) return false;
  calls.release(BATCH_CALLS);
  const ss = roll(ctx, side);
  const rec = ctx.sides[side];
  const day = today(ctx);
  let sideChanged = false;
  const hold = (candidates: number) => {
    rec.obj.held = { since: new Date(ctx.now()).toISOString(), candidates, allowance: allowance(ctx, side), cap: cap(ctx, side), total: baseOf(ctx, side), counted: counted(ctx, side) };
    s.suspicious.push({ side, why: "held", ...rec.obj.held });
    sideChanged = true;
  };
  // True if `n` unaccounted markers would hold the side now.
  const trips = (n: number) => {
    const release = rec.obj.release;
    if (release !== null && release.day === day) return n > release.left;
    return n > allowance(ctx, side) - ss.markedToday || counted(ctx, side) + n > cap(ctx, side);
  };

  // Before unaccounted files hold the side, the receipts written meanwhile are read once more:
  // a file the app deleted while the walk went on is accounted after all.
  let accounted = batch.accounted;
  let unaccounted = batch.marks;
  if (unaccounted.length > 0 && !isHeld(ctx, side) && trips(unaccounted.length) && !ctx.receiptsRefreshed) {
    ctx.receiptsRefreshed = true;
    await readReceipts(ctx);
    const still: string[] = [];
    const now: string[] = [];
    for (const key of unaccounted) ((await isAccounted(ctx, side, key)) ? now : still).push(key);
    accounted = [...accounted, ...now];
    unaccounted = still;
  }

  // Receipts still wait to be read: a file without one now may well have one there. It is left for
  // the next pass, neither marked nor counted nor holding the side; its copy stays as every copy does.
  if (unaccounted.length > 0 && ctx.receiptBacklog) {
    s.waitingForReceipts += unaccounted.length;
    calls.release(unaccounted.length);
    unaccounted = [];
  }

  let marks: string[] = [];
  let byRelease = false;
  const n = unaccounted.length;
  if (n > 0 && !isHeld(ctx, side)) {
    const release = rec.obj.release;
    if (release !== null && release.day === day) {
      // On the day of a release, only the release decides: within what it has left, or held.
      if (n <= release.left) {
        marks = unaccounted;
        byRelease = true;
        release.left -= n;
        sideChanged = true;
      } else hold(n);
    } else if (trips(n)) hold(n);
    else marks = unaccounted;
  }
  if (n > marks.length) {
    s.heldBack += n - marks.length;
    ctx.missing[side].unaccounted += n - marks.length;
  }
  calls.release(n - marks.length);

  // Expiries: those of accounted files take no part of the day's allowance and never count; the rest as before.
  let expiries: Expiry[] = [];
  if (batch.expiries.length > 0 && !isHeld(ctx, side)) {
    if (counted(ctx, side) > cap(ctx, side)) hold(0);
    else {
      // Accounted copies have a cap of their own, far above the allowance: a mass deletion's copies
      // drain over days, and releasing a long hold never expires everything at once.
      const free = batch.expiries.filter((x) => x.accounted);
      const freeTaken = free.slice(0, Math.max(0, accountedExpiryCap(ctx, side) - (ss.accountedExpiredToday ?? 0)));
      s.accountedExpiryDeferred += free.length - freeTaken.length;
      const rest = batch.expiries.filter((x) => !x.accounted);
      const taken = rest.slice(0, Math.max(0, allowance(ctx, side) - ss.expiredToday));
      expiries = [...freeTaken, ...taken];
      s.expiryDeferred += rest.length - taken.length;
    }
  }
  calls.release(2 * (batch.expiries.length - expiries.length));

  // Count first, and save the count.
  ss.markedToday += marks.length;
  if (!byRelease) ss.markersSeen += marks.length;
  ss.expiredToday += expiries.filter((x) => !x.accounted).length;
  ss.accountedExpiredToday = (ss.accountedExpiredToday ?? 0) + expiries.filter((x) => x.accounted).length;
  const counting = expiries.filter((x) => !x.byRelease && !x.accounted).length;
  if (counting > 0) {
    rec.obj.expiredSinceRelease += counting;
    sideChanged = true;
  }
  if (sideChanged) {
    if (!(await writeSide(ctx, side))) {
      // Not saved: nothing is done, and the side counts as held for the rest of the run.
      if (rec.obj.held === null) rec.obj.held = unreadableHold();
      calls.release(marks.length + accounted.length + 2 * expiries.length);
      return true;
    }
  } else if (marks.length + accounted.length + expiries.length > 0) await checkpoint(ctx);
  else return false;

  const firstSeen = new Date(ctx.now()).toISOString();
  for (const key of accounted) {
    try {
      calls.release(1);
      const put = await b.copy.put(`missing/${side}/${key}`, new Uint8Array(0), { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { "first-seen": firstSeen, accounted: "1" } });
      if (put !== null) {
        s.newlyMissing++;
        s.accounted++;
        ctx.missing[side].accounted++;
        ss.accountedToday = (ss.accountedToday ?? 0) + 1;
      }
      // Its receipt has done its work: a later loss of a file under the same key is unaccounted.
      await forgetKey(ctx, side, key);
    } catch (e) {
      fail(ctx, { step: "mark-missing", side, key, error: message(e) });
    }
  }
  for (const key of marks) {
    try {
      calls.release(1);
      // Only if there is no marker yet, so the moment first seen is never moved.
      const meta: Record<string, string> = { "first-seen": firstSeen };
      if (byRelease) meta.released = day;
      const put = await b.copy.put(`missing/${side}/${key}`, new Uint8Array(0), { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: meta });
      if (put !== null) {
        s.newlyMissing++;
        ctx.missing[side].unaccounted++;
      }
    } catch (e) {
      fail(ctx, { step: "mark-missing", side, key, error: message(e) });
    }
  }
  let undone = 0;
  for (const x of expiries) {
    calls.release(2);
    if (!(await expireOne(ctx, side, x)) && !x.byRelease && !x.accounted) undone++;
  }
  // An expiry that failed comes back out of the count.
  if (undone > 0 && calls.can(2)) {
    rec.obj.expiredSinceRelease -= undone;
    await writeSide(ctx, side);
  }
  return true;
}

// --- Deletion receipts -----------------------------------------------------------------------

/** The kept hashes: by side, the concatenated hashes of each UTC day they were read; the set of them; the object's etag. */
/** `readThisRun`: the prefixes this run took from receipts, never forgotten in the same run (their files may only now go missing). */
type Accounted = { days: Record<Side, Record<string, string>>; sets: Record<Side, Set<string>>; removed: Record<Side, Set<string>>; readThisRun: Record<Side, Set<string>>; etag: string | null; changed: boolean };

/** The kept hashes as read, those older than the retention and two days dropped, and at most ACCOUNTED_AT_MOST. Anything unreadable starts empty. */
function parseAccounted(ctx: Ctx, text: string | null, etag: string | null): Accounted {
  const out: Accounted = { days: { private: {}, public: {} }, sets: { private: new Set(), public: new Set() }, removed: { private: new Set(), public: new Set() }, readThisRun: { private: new Set(), public: new Set() }, etag, changed: false };
  if (text === null) return out;
  const oldest = utcDay(ctx.now() - (ctx.settings.retentionDays + ACCOUNTED_EXTRA_DAYS) * DAY_MS);
  try {
    const v = JSON.parse(text) as { v?: unknown; days?: Record<string, Record<string, unknown>> } | null;
    if (v === null || typeof v !== "object" || v.v !== 1 || typeof v.days !== "object" || v.days === null) throw new Error("not understood");
    for (const side of SIDES) {
      const d = v.days[side];
      if (d === undefined || d === null || typeof d !== "object") continue;
      for (const [day, hashes] of Object.entries(d)) {
        if (!isUtcDate(day) || typeof hashes !== "string" || hashes.length % HASH_CHARS !== 0 || !/^[0-9a-f]*$/.test(hashes)) {
          out.changed = true;
          continue;
        }
        if (day < oldest) out.changed = true;
        else out.days[side][day] = hashes;
      }
    }
  } catch {
    out.changed = true;
    out.days = { private: {}, public: {} };
  }
  capAccounted(out);
  for (const side of SIDES) for (const hashes of Object.values(out.days[side])) for (let i = 0; i < hashes.length; i += HASH_CHARS) out.sets[side].add(hashes.slice(i, i + HASH_CHARS));
  return out;
}

/** Drops the oldest days (of either side) until at most ACCOUNTED_AT_MOST hashes are kept. */
function capAccounted(a: Accounted): void {
  const all = () => SIDES.reduce((n, side) => n + Object.values(a.days[side]).reduce((m, h) => m + h.length / HASH_CHARS, 0), 0);
  let total = all();
  while (total > ACCOUNTED_AT_MOST) {
    const oldest = SIDES.flatMap((side) => Object.keys(a.days[side]).map((day) => ({ side, day }))).sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0))[0];
    const hashes = a.days[oldest.side][oldest.day];
    const over = total - ACCOUNTED_AT_MOST;
    const dropped = hashes.length / HASH_CHARS <= over ? hashes : hashes.slice(0, over * HASH_CHARS);
    if (hashes.length / HASH_CHARS <= over) delete a.days[oldest.side][oldest.day];
    else a.days[oldest.side][oldest.day] = hashes.slice(over * HASH_CHARS);
    // The set goes with the days: a prefix dropped here accounts for nothing any more.
    for (let i = 0; i < dropped.length; i += HASH_CHARS) a.sets[oldest.side].delete(dropped.slice(i, i + HASH_CHARS));
    a.changed = true;
    total = all();
  }
}

/** True if the receipts read so far account for this missing key of `side`. */
async function isAccounted(ctx: Ctx, side: Side, key: string): Promise<boolean> {
  const set = ctx.accounted?.sets[side];
  if (set === undefined || set.size === 0) return false;
  return set.has((await sha256Hex(key)).slice(0, HASH_CHARS));
}

/** Prefixes run together, as a receipt's metadata carries them: the list, or null for anything else. */
function prefixesOf(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (typeof v !== "string" || v.length % HASH_CHARS !== 0 || v.length > METADATA_KEYS_AT_MOST * HASH_CHARS || !/^[0-9a-f]*$/.test(v)) return null;
  const out: string[] = [];
  for (let i = 0; i < v.length; i += HASH_CHARS) out.push(v.slice(i, i + HASH_CHARS));
  return out;
}

/** A receipt's prefixes by side from its listing's custom metadata, or null when it carries none (it is read instead) or deviates. */
function receiptFromMetadata(obj: R2Object): Record<Side, string[]> | null {
  const m = obj.customMetadata;
  if (m === undefined || Object.keys(m).length === 0 || !Object.keys(m).every((k) => k === "p" || k === "q")) return null;
  const p = prefixesOf(m.p);
  const q = prefixesOf(m.q);
  if (p === null || q === null || p.length + q.length === 0) return null;
  return { private: p, public: q };
}

/** A receipt's prefixes by side, read from its body, or null for anything that deviates from what the app writes. */
async function receiptOf(key: string, o: R2ObjectBody): Promise<Record<Side, string[]> | null> {
  if (!RECEIPT_KEY.test(key) || o.size > MAX_RECEIPT_BYTES) {
    await drain(o.body);
    return null;
  }
  try {
    const v = JSON.parse(await o.text()) as Record<string, unknown> | null;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    if (Object.keys(v).sort().join(",") !== "at,private,public,v" || v.v !== 1 || typeof v.at !== "string" || v.at.length > 40) return null;
    const hashes = (x: unknown) => Array.isArray(x) && x.every((h) => typeof h === "string" && /^[0-9a-f]{16}$/.test(h));
    if (!hashes(v.private) || !hashes(v.public)) return null;
    const p = v.private as string[];
    const q = v.public as string[];
    if (p.length + q.length === 0 || p.length + q.length > RECEIPT_KEYS_AT_MOST) return null;
    return { private: p, public: q };
  } catch {
    return null;
  }
}

/** Keeps a receipt's prefixes under today's date. */
function keep(a: Accounted, day: string, r: Record<Side, string[]>): void {
  for (const side of SIDES) {
    const fresh = [...new Set(r[side].filter((h) => !a.sets[side].has(h)))];
    for (const h of r[side]) a.readThisRun[side].add(h);
    for (const h of fresh) {
      a.sets[side].add(h);
      a.removed[side].delete(h);
    }
    if (fresh.length > 0) {
      a.days[side][day] = (a.days[side][day] ?? "") + fresh.join("");
      a.changed = true;
    }
  }
}

/**
 * Forgets a kept prefix: its file got its accounted marker, or was found in the live bucket again
 * (`uploaded`, the live object's time). Never one taken this run. A live key is hashed only when it
 * could match: its side keeps prefixes, and its object was written after the oldest kept day less
 * RECEIPT_DROP_DAYS and a day. A key whose receipt is kept was deleted at most RECEIPT_DROP_DAYS before
 * its receipt was read (older receipts are dropped unread), so a re-created object is younger than
 * that; an older live object was never deleted since and cannot match. So a stable site hashes only its
 * newest objects in a pass, and none at all while nothing is kept.
 */
async function forgetKey(ctx: Ctx, side: Side, key: string, live?: { uploaded: Date }): Promise<void> {
  const a = ctx.accounted;
  if (a === null || a.sets[side].size === 0) return;
  if (live !== undefined) {
    const days = Object.keys(a.days[side]).sort();
    const oldest = days.length === 0 ? Number.POSITIVE_INFINITY : Date.parse(`${days[0]}T00:00:00Z`) - (RECEIPT_DROP_DAYS + LIVE_MARGIN_DAYS) * DAY_MS;
    if (live.uploaded.getTime() < oldest) return;
  }
  const h = (await sha256Hex(key)).slice(0, HASH_CHARS);
  // Only a live sighting spares a prefix read this run (its file may only now be going); a marker made for it always forgets it.
  if (live !== undefined && a.readThisRun[side].has(h)) return;
  if (!a.sets[side].delete(h)) return;
  a.removed[side].add(h);
  a.changed = true;
}

/**
 * Saves the kept prefixes when they changed, with a write that only succeeds if nobody wrote them
 * since they were read. Throws LeaseLost when someone did; false when there was no call for it.
 */
async function saveAccounted(ctx: Ctx): Promise<boolean> {
  const a = ctx.accounted;
  if (a === null || !a.changed) return true;
  if (!ctx.calls.can(1)) return false;
  for (const side of SIDES) {
    if (a.removed[side].size === 0) continue;
    for (const [day, hashes] of Object.entries(a.days[side])) {
      let kept = "";
      for (let i = 0; i < hashes.length; i += HASH_CHARS) {
        const h = hashes.slice(i, i + HASH_CHARS);
        if (!a.removed[side].has(h)) kept += h;
      }
      if (kept === "") delete a.days[side][day];
      else a.days[side][day] = kept;
    }
    a.removed[side].clear();
  }
  capAccounted(a);
  ctx.calls.need(1);
  const put = await ctx.b.copy.put(ACCOUNTED_KEY, JSON.stringify({ v: 1, days: a.days }), {
    onlyIf: a.etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: a.etag },
    httpMetadata: { contentType: "application/json" },
  });
  // Written by someone else meanwhile: this run is not the one in charge; the receipts stay.
  if (put === null) throw new LeaseLost();
  a.etag = put.etag;
  a.changed = false;
  ctx.state.accountedKept = a.sets.private.size + a.sets.public.size;
  return true;
}

/**
 * Reads the kept prefixes (once a run), then lists the receipts waiting under RECEIPT_PREFIX, oldest
 * first, with their custom metadata: a receipt that carries its prefixes there is taken from the
 * listing; one too large for that is read, a few a run (more while a backlog waits). Receipts unread
 * for RECEIPT_DROP_DAYS are deleted unread ("dropped"): their deletes are merely unaccounted. Saves
 * the kept prefixes, and only then deletes the receipts it took (refused ones too), so a run stopped
 * in between takes them again, which changes nothing. Never throws but LeaseLost.
 */
async function readReceipts(ctx: Ctx): Promise<void> {
  const { b, calls, s } = ctx;
  const load = ctx.accounted === null ? 1 : 0;
  // The listing, the kept prefixes, the save and the delete.
  if (!calls.can(load + 3) || !timeLeft(ctx)) return;
  try {
    calls.need(1);
    const page = await b.livePrivate.list({ prefix: RECEIPT_PREFIX, limit: RECEIPT_LIST, include: ["customMetadata"] });
    // The kept prefixes, read once a run, and only when there is something to keep or to look up.
    if (ctx.accounted === null) {
      if (page.objects.length === 0 && !((ctx.state.accountedKept ?? 1) > 0)) return;
      calls.need(1);
      const o = await b.copy.get(ACCOUNTED_KEY);
      ctx.accounted = parseAccounted(ctx, o === null ? null : await o.text(), o?.etag ?? null);
      if (!ctx.accounted.changed) ctx.state.accountedKept = ctx.accounted.sets.private.size + ctx.accounted.sets.public.size;
    }
    const a = ctx.accounted;
    const done: string[] = [];
    const day = today(ctx);
    const oldest = utcDay(ctx.now() - RECEIPT_DROP_DAYS * DAY_MS);
    const toRead: string[] = [];
    for (const obj of page.objects) {
      const named = RECEIPT_KEY.exec(obj.key);
      if (named !== null && named[1] < oldest) {
        s.receiptsDropped++;
        done.push(obj.key);
        continue;
      }
      const r = named === null ? null : receiptFromMetadata(obj);
      if (r !== null) {
        s.receiptsRead++;
        keep(a, day, r);
        done.push(obj.key);
      } else toRead.push(obj.key);
    }
    // Receipts read one by one: an eighth of the budget a run, a quarter while more wait than that, and
    // never past half the run's calls, so the copying always keeps the other half.
    const base = Math.max(1, Math.floor(ctx.settings.callBudget / 8));
    const reads = page.truncated || toRead.length > base ? Math.max(base, Math.floor(ctx.settings.callBudget / 4)) : base;
    const half = Math.floor(ctx.settings.callBudget / 2);
    // While the listing goes on past this page, calls are kept for its next pages (LIST_PAGES_KEPT), so
    // the metadata receipts behind a run of large ones are still taken.
    const keepForPages = page.truncated ? LIST_PAGES_KEPT : 0;
    let read = 0;
    for (const key of toRead) {
      if (read >= reads || !calls.can(3) || calls.used + 3 + keepForPages > half) break;
      calls.need(1);
      read++;
      const got = await b.livePrivate.get(key);
      done.push(key);
      if (got === null) continue;
      const r = await receiptOf(key, got);
      if (r === null) {
        s.receiptsRefused++;
        continue;
      }
      s.receiptsRead++;
      keep(a, day, r);
    }
    // Large receipts that wait never hold up the small ones behind them: while the listing goes on and
    // half the run's calls are not spent, its next pages are listed and their metadata receipts taken;
    // the large ones there wait for later runs.
    // Where the last run's listing stopped (`receiptsAfter`): the next pages start there, so over runs
    // the listing reaches the end of the queue however many large receipts wait at its start.
    let cursor = page.truncated ? page.cursor : undefined;
    const lastOfPage = page.objects.at(-1)?.key ?? "";
    let after = cursor !== undefined && typeof ctx.state.receiptsAfter === "string" && ctx.state.receiptsAfter > lastOfPage ? ctx.state.receiptsAfter : undefined;
    let lastListed = lastOfPage;
    let more = false;
    for (let pages = 0; cursor !== undefined && pages < LIST_PAGES_KEPT * 2 && calls.can(3) && calls.used + 3 <= half; pages++) {
      calls.need(1);
      const next = await b.livePrivate.list(after !== undefined ? { prefix: RECEIPT_PREFIX, limit: RECEIPT_LIST, include: ["customMetadata"], startAfter: after } : { prefix: RECEIPT_PREFIX, limit: RECEIPT_LIST, include: ["customMetadata"], cursor });
      after = undefined;
      lastListed = next.objects.at(-1)?.key ?? lastListed;
      for (const obj of next.objects) {
        const named = RECEIPT_KEY.exec(obj.key);
        if (named !== null && named[1] < oldest) {
          s.receiptsDropped++;
          done.push(obj.key);
          continue;
        }
        const r = named === null ? null : receiptFromMetadata(obj);
        if (r === null) {
          more = true;
          continue;
        }
        s.receiptsRead++;
        keep(a, day, r);
        done.push(obj.key);
      }
      cursor = next.truncated ? next.cursor : undefined;
    }
    // The listing's position moves on only once what it took is saved.
    if (await saveAccounted(ctx)) {
      if (cursor === undefined) delete ctx.state.receiptsAfter;
      else ctx.state.receiptsAfter = lastListed;
    }
    // More than this run took: unaccounted files wait (decide), for a day at most, so receipts that
    // come faster than the runs take them never keep a real loss from holding the side.
    const backlog = cursor !== undefined || more || read < toRead.length;
    if (!backlog) delete ctx.state.backlogSince;
    else ctx.state.backlogSince ??= ctx.now();
    ctx.receiptBacklog = backlog && ctx.now() - (ctx.state.backlogSince ?? 0) < DAY_MS;
    for (let i = 0; i < done.length && calls.can(1); i += 1000) {
      calls.need(1);
      await b.livePrivate.delete(done.slice(i, i + 1000));
    }
  } catch (e) {
    if (e instanceof LeaseLost) throw e;
    if (!(e instanceof OutOfCalls)) s.receiptsFailed++;
  }
}

async function listOrFail(bucket: Bucket, options: R2ListOptions): Promise<R2Objects> {
  try {
    return await bucket.list(options);
  } catch (e) {
    throw new ListingFailed(message(e));
  }
}

/**
 * Copies one live object, streamed: "copied", or "already" when the copy held it already (the
 * copy now holds it either way), "vanished" or "failed". The self-test's file is copied the
 * same way, but not counted with the customers' files.
 */
async function copyOne(ctx: Ctx, side: Side, key: string): Promise<"copied" | "already" | "vanished" | "failed"> {
  const { b, calls } = ctx;
  const s = isSelfTestKey(key, side) ? emptySummary(0) : ctx.s;
  let src: R2ObjectBody | null = null;
  try {
    calls.need(1);
    src = await liveOf(b, side).get(key);
    if (src === null) {
      s.vanished++;
      return "vanished";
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
      return "already";
    }
    s.copied++;
    return "copied";
  } catch (e) {
    // Includes a write the storage service refuses, such as one under a bucket lock.
    await drain(src?.body);
    fail(ctx, { step: "copy", side, key, error: message(e) });
    return "failed";
  }
}

/** Deletes a copy whose marker is old enough, then the marker. True if the copy is gone. */
async function expireOne(ctx: Ctx, side: Side, x: Expiry): Promise<boolean> {
  const { b, s } = ctx;
  const ss = ctx.state.sides[side];
  try {
    await b.copy.delete(x.copyKey);
  } catch (e) {
    // Refused (a lock, an outage): the marker stays, so a later run tries again.
    fail(ctx, { step: "expire", side, key: x.key, error: message(e) });
    return false;
  }
  if (!x.byRelease && !x.accounted) {
    ss.markersSeen = Math.max(0, ss.markersSeen - 1);
    ss.expiredThisPass++;
  }
  try {
    await b.copy.delete(x.markerKey);
    s.expired++;
  } catch (e) {
    // The marker without its copy is removed by a later run as an orphan.
    fail(ctx, { step: "expire-marker", side, key: x.key, error: message(e) });
  }
  return true;
}

// --- The self-test ---------------------------------------------------------------------------

function testOf(ctx: Ctx, side: Side): SideTest {
  ctx.state.selfTest ??= { private: freshTest(), public: freshTest() };
  return ctx.state.selfTest[side];
}

function isOver(step: TestStep): boolean {
  return step === "passed" || step === "failed";
}

/** True if the self-test has anything to do in this run: only then are its calls kept back. */
function selfTestDue(ctx: Ctx): boolean {
  if (!ctx.settings.selfTest) return false;
  const day = today(ctx);
  return SIDES.some((side) => {
    const t = testOf(ctx, side);
    return t.rec === null || t.rec.day !== day || !isOver(t.rec.step) || t.tidy.length > 0 || t.cleanedDay !== day;
  });
}

async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A small object's bytes, or "too large" for anything larger than a test file can be. */
async function smallBytes(o: R2ObjectBody): Promise<ArrayBuffer | "too large"> {
  if (o.size > MAX_MARKER_BYTES) {
    await drain(o.body);
    return "too large";
  }
  return o.arrayBuffer();
}

const FOREIGN = "a file the test did not write is in its place";
const COPY_DIFFERS = "the copy differs from the test file";
const RESTORED_DIFFERS = "the restored test file differs";

/**
 * One run's share of the self-test, within `pool` calls: each side's next step, then the
 * removal of the files of tests that were already over when the run started (so the record
 * that says so was saved before any of them is removed), then the side's old copies. A step
 * that cannot complete stays where it is and is tried again by the next run; nothing here
 * throws but a lost lease.
 */
async function selfTest(ctx: Ctx, pool: number): Promise<void> {
  const { calls } = ctx;
  const end = calls.used + pool;
  const fits = (n: number) => calls.used + n <= end && calls.can(n);
  const day = today(ctx);
  const now = ctx.now();
  const tidyAtStart = { private: new Set<string>(), public: new Set<string>() };
  const doneAtStart = { private: false, public: false };
  for (const side of SIDES) {
    const t = testOf(ctx, side);
    for (const d of t.tidy) tidyAtStart[side].add(d.day);
    doneAtStart[side] = t.rec !== null && t.rec.day === day && isOver(t.rec.step);
  }

  for (const side of SIDES) {
    const t = testOf(ctx, side);
    // A new day starts a new test, whatever the old one's step.
    if (t.rec !== null && t.rec.day !== day && !isOver(t.rec.step)) finishTest(ctx, side, t, "not finished before its UTC day ended");
    if (t.rec === null || t.rec.day !== day) {
      if (!fits(4)) continue;
      const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
      const text = selfTestText(day, nonce);
      t.rec = { day, step: "planted", startedAt: now, at: now, nonce, sha256: await sha256Hex(text), written: false, error: null, lastError: null };
      await plantStep(ctx, side, t);
      continue;
    }
    const rec = t.rec;
    if (isOver(rec.step)) continue;
    if (rec.step === "planted") {
      if (fits(rec.written ? 2 : 4)) await plantStep(ctx, side, t);
    } else if (rec.step === "copied") {
      // One test restore at a time, so a run answers at most one.
      const other = testOf(ctx, side === "private" ? "public" : "private").rec;
      const waits = other !== null && other.day === day && other.step === "restore-requested";
      if (!waits && fits(5)) await checkCopy(ctx, side, t);
    } else if (fits(2)) await checkRestore(ctx, side, t);
    // The run at the limit still gets its try; a test not passed by then is failed.
    if (!isOver(rec.step) && now - rec.startedAt >= SELF_TEST_LIMIT_MS) {
      finishTest(ctx, side, t, `not passed within 6 hours, at step ${rec.step}${rec.lastError === null ? "" : `: ${rec.lastError}`}`);
    }
  }

  for (const side of SIDES) {
    const t = testOf(ctx, side);
    for (const d of [...t.tidy]) {
      if (!tidyAtStart[side].has(d.day)) continue;
      if (!fits(d.live ? 3 : 1)) break;
      await tidy(ctx, side, t, d);
    }
    if (doneAtStart[side] && t.cleanedDay !== day && fits(1)) await cleanUp(ctx, side, t, day, fits);
  }
}

function setStep(ctx: Ctx, t: SideTest, step: TestStep): void {
  const rec = t.rec!;
  rec.step = step;
  rec.at = ctx.now();
  rec.lastError = null;
}

/** Ends the side's test: passed (reason null), or failed with `reason`; a later run removes its files. */
function finishTest(ctx: Ctx, side: Side, t: SideTest, reason: string | null): void {
  const rec = t.rec!;
  setStep(ctx, t, reason === null ? "passed" : "failed");
  rec.error = reason === null ? null : reason.slice(0, 200);
  if (rec.error === null) t.lastPassedDay = rec.day;
  else fail(ctx, { step: "self-test", side, key: selfTestKey(rec.day, side), error: rec.error });
  const entry: TidyEntry = rec.written ? { day: rec.day, live: true, sha256: rec.sha256 } : { day: rec.day, live: false, sha256: null };
  t.tidy = [...t.tidy.filter((d) => d.day !== rec.day), entry].slice(-SELF_TEST_TIDY_KEPT);
}

/** A step that did not complete: why, in a fixed text, and the storage error in the summary. */
function stepFailed(ctx: Ctx, side: Side, t: SideTest, why: string, e: unknown): void {
  t.rec!.lastError = why;
  fail(ctx, { step: "self-test", side, key: selfTestKey(t.rec!.day, side), error: message(e) });
}

/**
 * Writes the test file to the live bucket, only where there is none, then copies it with the
 * ordinary copy step. A file already there in the test's own form is one an earlier try wrote
 * (its record lost with a run cut short): it is taken up, with its own SHA-256.
 */
async function plantStep(ctx: Ctx, side: Side, t: SideTest): Promise<void> {
  const rec = t.rec!;
  const key = selfTestKey(rec.day, side);
  const live = liveOf(ctx.b, side);
  let wroteNow = false;
  if (!rec.written) {
    try {
      const put = await live.put(key, selfTestText(rec.day, rec.nonce), { httpMetadata: { contentType: "text/plain; charset=utf-8" }, onlyIf: { etagDoesNotMatch: "*" } });
      if (put === null) {
        const o = await live.get(key);
        if (o === null) {
          rec.lastError = "the test file went away while it was written";
          return;
        }
        const bytes = await smallBytes(o);
        const text = bytes === "too large" ? "" : new TextDecoder().decode(bytes);
        if (!isSelfTestText(rec.day, text)) {
          // Never the test's to remove: the live file is left alone.
          finishTest(ctx, side, t, FOREIGN);
          return;
        }
        rec.nonce = text.split("\n")[2];
        rec.sha256 = await sha256Hex(text);
      } else wroteNow = true;
      rec.written = true;
    } catch (e) {
      stepFailed(ctx, side, t, "could not write the test file", e);
      return;
    }
  }
  const r = await copyOne(ctx, side, key);
  if (r === "copied" || (r === "already" && !wroteNow)) setStep(ctx, t, "copied");
  else if (r === "already") finishTest(ctx, side, t, "a copy of the day's test file was already there: an earlier record was lost");
  else rec.lastError = r === "vanished" ? "the test file was gone before it could be copied" : "could not copy the test file";
}

/** Reads the copy back and compares it, deletes the live file, and asks for its restore. */
async function checkCopy(ctx: Ctx, side: Side, t: SideTest): Promise<void> {
  const rec = t.rec!;
  const key = selfTestKey(rec.day, side);
  try {
    const o = await ctx.b.copy.get(`${side}/${key}`);
    if (o === null) return finishTest(ctx, side, t, "the copy of the test file is gone");
    const bytes = await smallBytes(o);
    if (bytes === "too large" || (await sha256Hex(bytes)) !== rec.sha256) return finishTest(ctx, side, t, COPY_DIFFERS);
  } catch (e) {
    return stepFailed(ctx, side, t, "could not read the copy back", e);
  }
  let gone: "deleted" | "absent" | "foreign";
  try {
    gone = await deleteIfOurs(ctx, side, key, rec.sha256);
  } catch (e) {
    return stepFailed(ctx, side, t, "could not delete the live test file", e);
  }
  if (gone === "foreign") {
    // Never the test's to remove, now or later.
    rec.written = false;
    return finishTest(ctx, side, t, FOREIGN);
  }
  try {
    // An answer left from an earlier try would be read as this request's.
    await ctx.b.copy.delete(`restored/${side}/${key}`);
  } catch (e) {
    return stepFailed(ctx, side, t, "could not remove an old restore answer", e);
  }
  try {
    // An ordinary restore request, answered by restores() in a later run.
    await ctx.b.copy.put(`restore/${side}/${key}`, new Uint8Array(0));
  } catch (e) {
    return stepFailed(ctx, side, t, "could not ask for the restore", e);
  }
  setStep(ctx, t, "restore-requested");
}

/** Once the restore is answered: the answer says restored, and the live file is the test file again. */
async function checkRestore(ctx: Ctx, side: Side, t: SideTest): Promise<void> {
  const rec = t.rec!;
  const key = selfTestKey(rec.day, side);
  try {
    const o = await ctx.b.copy.get(`restored/${side}/${key}`);
    if (o === null) {
      rec.lastError = "the restore was not answered";
      return;
    }
    let answer: unknown;
    if (o.size > 1024) await drain(o.body);
    else {
      try {
        answer = (JSON.parse(await o.text()) as { status?: unknown } | null)?.status;
      } catch {
        answer = undefined;
      }
    }
    if (answer !== "restored") {
      const known = answer === "skipped" || answer === "not-in-copy" || answer === "failed";
      return finishTest(ctx, side, t, known ? `the restore was answered ${answer}` : "the restore's answer is not understood");
    }
    const l = await liveOf(ctx.b, side).get(key);
    if (l === null) return finishTest(ctx, side, t, "the restored test file is not in the live bucket");
    const bytes = await smallBytes(l);
    if (bytes === "too large" || (await sha256Hex(bytes)) !== rec.sha256) return finishTest(ctx, side, t, RESTORED_DIFFERS);
  } catch (e) {
    return stepFailed(ctx, side, t, "could not check the restore", e);
  }
  finishTest(ctx, side, t, null);
}

/**
 * Deletes the live file under the test's name only while it is the test's own (its SHA-256 the
 * one recorded): "absent" when there is none, "foreign" when it is something else, which is left
 * alone. R2 has no conditional delete, so a write between the read and the delete, a few
 * milliseconds, is not caught. Throws what the storage throws.
 */
async function deleteIfOurs(ctx: Ctx, side: Side, key: string, sha256: string): Promise<"deleted" | "absent" | "foreign"> {
  const live = liveOf(ctx.b, side);
  const o = await live.get(key);
  if (o === null) return "absent";
  const bytes = await smallBytes(o);
  if (bytes === "too large" || (await sha256Hex(bytes)) !== sha256) return "foreign";
  await live.delete(key);
  return "deleted";
}

/**
 * Removes a finished test's live file (only while it is the test's own), its restore request
 * and the request's result. A live file that is not the test's own fails the day's test, if it
 * is that day's, and is never deleted later.
 */
async function tidy(ctx: Ctx, side: Side, t: SideTest, d: TidyEntry): Promise<void> {
  const key = selfTestKey(d.day, side);
  try {
    if (d.live && d.sha256 !== null && (await deleteIfOurs(ctx, side, key, d.sha256)) === "foreign") {
      d.live = false;
      d.sha256 = null;
      const rec = t.rec;
      if (rec !== null && rec.day === d.day) rec.written = false;
      // A test that already failed keeps its own reason.
      if (rec !== null && rec.day === d.day && rec.step !== "failed") {
        rec.step = "failed";
        rec.error = FOREIGN;
        rec.at = ctx.now();
      }
      fail(ctx, { step: "self-test", side, key, error: FOREIGN });
    }
    await ctx.b.copy.delete([`restore/${side}/${key}`, `restored/${side}/${key}`]);
    t.tidy = t.tidy.filter((x) => x.day !== d.day);
  } catch (e) {
    fail(ctx, { step: "self-test-tidy", side, key, error: message(e) });
  }
}

/**
 * Deletes the side's test copies older than the retention and a day, by both their upload time
 * and their date, a few a run. They are under the operator's bucket lock until then; a delete
 * the storage refuses is counted, never fatal, and tried again (by the next run while others
 * are left, else the next day). No other step deletes them: the walk never sees them.
 */
async function cleanUp(ctx: Ctx, side: Side, t: SideTest, day: string, fits: (n: number) => boolean): Promise<void> {
  let page: R2Objects;
  try {
    page = await ctx.b.copy.list({ prefix: `${side}/${SELF_TEST_PREFIX}`, limit: PAGE });
  } catch (e) {
    fail(ctx, { step: "self-test-clean-up", side, error: message(e) });
    return;
  }
  const keep = (ctx.settings.retentionDays + 1) * DAY_MS;
  const now = ctx.now();
  const old = page.objects.filter((o) => {
    const key = o.key.slice(side.length + 1);
    if (!isSelfTestKey(key, side)) return false;
    const dated = Date.parse(`${key.slice(SELF_TEST_PREFIX.length, SELF_TEST_PREFIX.length + 10)}T00:00:00Z`);
    return now - o.uploaded.getTime() >= keep && now - dated >= keep;
  });
  let tried = 0;
  let refused = false;
  for (const o of old) {
    if (tried >= SELF_TEST_DELETES || !fits(1)) break;
    tried++;
    try {
      await ctx.b.copy.delete(o.key);
    } catch (e) {
      refused = true;
      fail(ctx, { step: "self-test-clean-up", side, key: o.key.slice(side.length + 1), error: message(e) });
    }
  }
  // A refused delete (such as a lock longer than the retention) waits for the next day, so the
  // same keys are not tried, and counted as failures, every run.
  if (refused || (tried === old.length && !page.truncated)) t.cleanedDay = day;
}
