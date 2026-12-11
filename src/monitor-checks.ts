// The checks of the monitor's first round (src/monitor.ts runs them): the safety copy's two,
// the timer jobs and outgoing mail. No platform API.
//
// The safety copy (a separate Worker, safety/) writes `r2-check/safety-status.json` to the
// private file store every hour. Its contents are untrusted input: read through the app's own
// storage port, at most STATUS_MAX_BYTES, every field checked (parseSafetyStatus), every string
// stripped of control and formatting characters. Anything that deviates is "the status file
// could not be read", never a crash. It is information from the Worker, not proof: the app's own
// storage key can write that object too.
//
// "Never set up" against "stopped": an install without the safety copy must get no alarm, and
// one whose safety copy stopped must. The monitor tells the two apart by what it has seen:
// - the local disk store has no safety copy at all: "not set up", nothing is read;
// - a status file that was read and checked once is noted (`safety:seen`); from then on a
//   missing or old file is an alarm, until the operator retires the safety copy on purpose
//   (`monitor --forget-safety-copy`, forgetSafetyCopy);
// - a safety copy that is set up but has not reported yet is told by its install marker,
//   `r2-check/safety-private.txt`, which the safety copy's setup writes into the private bucket
//   (safety/run.ts, installMarkerKey) before its first run: once seen it is noted
//   (`safety:marker`), and a status file that has not come 6 hours after that is an alarm;
// - neither a status file nor the marker, ever: "not set up", and no alarm.
// A single read that fails or finds no file is no alarm by itself (a warning): only a second bad
// read in a row, or one more than 2 hours after the last good read, is.
import { overdueRemovalCounts } from "./billing-sweep.ts";
import { SWEEP_ACTOR } from "./removal-rules.ts";
import { JOBS, type Job } from "./job-runs.ts";
import { stateOf } from "./jobs.ts";
import { ALARM_AT, readMailOutcome } from "./mail-record.ts";
import { priceAndPlanProblems } from "./monitor-digest.ts";
import {
  BILLING_PRICE_LINES,
  priceMismatchLine,
  MAIL_LINES,
  NOT_SET_UP,
  testFailureWords,
  SAFETY_LINES,
  STATUS_UNREADABLE,
  OVERDUE_LINES,
  BILLING_REMOVAL_OFF,
  heldLine,
  keptPastTimeMail,
  SUSPICION_OTHER,
  SUSPICION_WORDS,
  TIMER_LINES,
  notReportedLine,
  restoreFailedMail,
  type FailedSide,
} from "./monitor-mail.ts";
import type { Check, CheckContext, Report } from "./monitor.ts";
import type { Deps, FileStore } from "./ports.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** The key of the status file in the private file store. */
export const STATUS_KEY = "r2-check/safety-status.json";
/** The key of the safety copy's install marker in the private file store. */
export const MARKER_KEY = "r2-check/safety-private.txt";
/** The largest status file read; anything larger is refused unread. */
export const STATUS_MAX_BYTES = 16 * 1024;
/** The largest install marker read. */
const MARKER_MAX_BYTES = 256;
/** How old the status file's `at` may be before the copy program counts as not reporting. */
export const STALE_STATUS_MS = 6 * HOUR;
/** A bad read this soon after the last good one, and the first in a row, is no alarm yet. */
export const BAD_READ_GRACE_MS = 2 * HOUR;
/** How old a side's last passed test may be before the restore test fails (once healthy for a day). */
export const PASS_MAX_AGE_MS = 36 * HOUR;
/** How far ahead of the monitor's clock a time in the status file may be. */
const AHEAD_MS = HOUR;
/** The earliest time the status file may name: anything before is not a time the Worker writes. */
export const EARLIEST_MS = Date.parse("2020-01-01T00:00:00Z");

/** The notes that remember the safety copy; forgetSafetyCopy clears them. */
export const SAFETY_NOTES = ["safety:seen", "safety:marker", "safety:last", "safety:read", "safety:bad", "safety:healthy"] as const;

export const SIDES = ["private", "public"] as const;
export type Side = (typeof SIDES)[number];
const STEPS = ["planted", "copied", "restore-requested", "passed", "failed"] as const;
const OUTCOMES = ["ran", "busy", "misconfigured", "error"] as const;

export type SideTest = { day: string; step: (typeof STEPS)[number]; at: number; error: string | null; lastPassedDay: string | null };
/** Something the copy program found suspicious: the side, when it names one, and its code (`why`). A held side is one, with `why` "held". */
export type Suspicion = { side: Side | null; why: string };
/** A held side's hold as a v2 status file names it: since when (null when the Worker could not say), and the unaccounted files that tripped it. */
export type HoldFacts = { since: number | null; files: number };
export type SafetyStatus = {
  at: number;
  /**
   * `copies.<side>` is null until a pass of that side has finished. From a v2 file (deletion
   * receipts): `missing` (this run's missing files, accounted and unaccounted), `holds` and
   * `overdue` (copies of deleted files past the retention and its margin, null before counted), and
   * `retentionDays`; all null from a v1 file, which a Worker of before writes.
   */
  run: {
    outcome: (typeof OUTCOMES)[number];
    finished: boolean;
    failed: number;
    failedRunsInARow: number;
    held: Side[];
    suspicious: Suspicion[];
    copies: { private: number | null; public: number | null };
    missing: Record<Side, { accounted: number; unaccounted: number }> | null;
    holds: Record<Side, HoldFacts | null> | null;
    overdue: Record<Side, number | null> | null;
    retentionDays: number | null;
    /** v2: accounted markers made on the file's UTC day, by side; and receipts the run dropped unread. */
    accountedToday: Record<Side, number> | null;
    receiptsDropped: number | null;
  };
  /** A side's test is null while none is recorded (a new install, the self-test switched off, a lost state): no test yet, not a failure by itself. */
  tests: Record<Side, SideTest | null>;
};

// ---- Reading the status file ----

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY_TEXT = /^\d{4}-\d{2}-\d{2}$/;
/** Characters that could end a line or hide in one: control, formatting, surrogate, line and paragraph separators. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
/** True when `o` has exactly these keys, `optional` ones allowed to be missing. */
function keysAre(o: Obj, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  return required.every((k) => Object.hasOwn(o, k)) && keys.every((k) => required.includes(k) || optional.includes(k));
}
const count = (v: unknown, max = 1e12): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
/** A time of the form the Worker writes, from 2020 on: anything before (1970, the year 0000) is no time. */
function timeOf(v: unknown): number | null {
  if (typeof v !== "string" || !ISO.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) || t < EARLIEST_MS ? null : t;
}
/** A real calendar day written YYYY-MM-DD, from 2020 on, or null. */
export function dayOf(v: unknown): string | null {
  if (typeof v !== "string" || !DAY_TEXT.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isNaN(t) || t < EARLIEST_MS || utcDay(t) !== v ? null : v;
}
/** A text of the status file as it may stand in a line: every hidden character taken out or made a space, at most `max` characters. */
function plain(v: string, max: number): string {
  const chars = [...v.replace(/[\p{Cf}\p{Cs}]/gu, "").replace(HIDDEN, " ").replace(/\s+/g, " ").trim()];
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");
}

/** The UTC day of a moment, YYYY-MM-DD. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
/** The start of the UTC day of a moment. */
export function dayStart(ms: number): number {
  return Math.floor(ms / DAY) * DAY;
}

/** One side's test: the test, null for "no test yet", or undefined for anything that deviates. */
function sideTestOf(v: unknown, now: number): SideTest | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !keysAre(v, ["day", "step", "at", "lastPassedDay"], ["error"])) return undefined;
  const day = dayOf(v.day);
  const at = timeOf(v.at);
  if (day === null || at === null || at > now + AHEAD_MS || !(STEPS as readonly unknown[]).includes(v.step)) return undefined;
  if (v.error !== undefined && v.error !== null && (typeof v.error !== "string" || v.error.length > 1000)) return undefined;
  const error = typeof v.error === "string" ? plain(v.error, 200) : "";
  const last = v.lastPassedDay === null ? null : dayOf(v.lastPassedDay);
  if (v.lastPassedDay !== null && (last === null || last > day)) return undefined;
  return { day, step: v.step as SideTest["step"], at, error: error === "" ? null : error, lastPassedDay: last };
}

/**
 * The status file's bytes as a status, or null for anything that deviates from the contract: not
 * UTF-8 JSON, a key missing or one too many (a suspicion may carry keys of its own beside `side`
 * and `why`), a value of another type or shape, a time before 2020 or more than an hour ahead of
 * `now`. Never throws.
 *
 * What it says is information from the safety copy Worker, not proof: the app's own storage key
 * can write this object too, so a file that reads as healthy shows only that something wrote a
 * healthy file. The checks treat it that way: they raise alarms on it and never act on it.
 */
export function parseSafetyStatus(bytes: Uint8Array, now: number): SafetyStatus | null {
  if (bytes.byteLength > STATUS_MAX_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  if (!isObj(v) || !keysAre(v, ["v", "at", "run", "tests"]) || (v.v !== 1 && v.v !== 2)) return null;
  const v2 = v.v === 2;
  const at = timeOf(v.at);
  if (at === null || at > now + AHEAD_MS) return null;
  const run = v.run;
  const RUN_KEYS = ["outcome", "finished", "failed", "failedRunsInARow", "held", "suspicious", "copies"];
  if (!isObj(run) || !keysAre(run, v2 ? [...RUN_KEYS, "missing", "holds", "overdue", "retentionDays", "accountedToday", "receiptsDropped"] : RUN_KEYS)) return null;
  // A written file never says `busy` (such runs write nothing); it is taken as healthy all the same.
  if (!(OUTCOMES as readonly unknown[]).includes(run.outcome) || typeof run.finished !== "boolean" || !count(run.failed) || !count(run.failedRunsInARow)) return null;
  const held = run.held;
  if (!Array.isArray(held) || held.length > 2 || !held.every((s) => (SIDES as readonly unknown[]).includes(s)) || new Set(held).size !== held.length) return null;
  const raw = run.suspicious;
  if (!Array.isArray(raw) || raw.length > 100) return null;
  const suspicious: Suspicion[] = [];
  for (const x of raw) {
    // Its own keys beside these two are allowed (a hold's figures); only `side` and `why` are read.
    if (!isObj(x) || typeof x.why !== "string" || x.why.length > 200) return null;
    if (x.side !== undefined && !(SIDES as readonly unknown[]).includes(x.side)) return null;
    const why = plain(x.why, 120);
    if (why === "") return null;
    suspicious.push({ side: (x.side as Side | undefined) ?? null, why });
  }
  const copies = run.copies;
  const copiesOk = (c: unknown) => c === null || count(c);
  if (!isObj(copies) || !keysAre(copies, ["private", "public"]) || !copiesOk(copies.private) || !copiesOk(copies.public)) return null;
  let missing: SafetyStatus["run"]["missing"] = null;
  let holds: SafetyStatus["run"]["holds"] = null;
  let overdue: SafetyStatus["run"]["overdue"] = null;
  let retentionDays: number | null = null;
  let accountedToday: Record<Side, number> | null = null;
  let receiptsDropped: number | null = null;
  if (v2) {
    const m = run.missing;
    const sideMissing = (x: unknown) => isObj(x) && keysAre(x, ["accounted", "unaccounted"]) && count(x.accounted) && count(x.unaccounted);
    if (!isObj(m) || !keysAre(m, ["private", "public"]) || !sideMissing(m.private) || !sideMissing(m.public)) return null;
    missing = { private: m.private as { accounted: number; unaccounted: number }, public: m.public as { accounted: number; unaccounted: number } };
    const h = run.holds;
    const holdOf = (x: unknown): HoldFacts | null | undefined => {
      if (x === null) return null;
      if (!isObj(x) || !keysAre(x, ["since", "files"]) || typeof x.since !== "string" || x.since.length > 40 || !count(x.files)) return undefined;
      const since = timeOf(x.since);
      return { since: since !== null && since <= now + AHEAD_MS ? since : null, files: x.files };
    };
    if (!isObj(h) || !keysAre(h, ["private", "public"])) return null;
    const hp = holdOf(h.private);
    const hq = holdOf(h.public);
    if (hp === undefined || hq === undefined) return null;
    holds = { private: hp, public: hq };
    const o = run.overdue;
    if (!isObj(o) || !keysAre(o, ["private", "public"]) || !copiesOk(o.private) || !copiesOk(o.public)) return null;
    overdue = { private: o.private as number | null, public: o.public as number | null };
    if (!count(run.retentionDays, 3650) || run.retentionDays < 1) return null;
    retentionDays = run.retentionDays;
    const t = run.accountedToday;
    if (!isObj(t) || !keysAre(t, ["private", "public"]) || !count(t.private) || !count(t.public) || !count(run.receiptsDropped)) return null;
    accountedToday = { private: t.private, public: t.public };
    receiptsDropped = run.receiptsDropped;
  }
  const tests = v.tests;
  if (!isObj(tests) || !keysAre(tests, ["private", "public"])) return null;
  const priv = sideTestOf(tests.private, now);
  const pub = sideTestOf(tests.public, now);
  if (priv === undefined || pub === undefined) return null;
  return {
    at,
    run: {
      outcome: run.outcome as SafetyStatus["run"]["outcome"],
      finished: run.finished,
      failed: run.failed as number,
      failedRunsInARow: run.failedRunsInARow as number,
      held: held as Side[],
      suspicious,
      copies: { private: copies.private as number | null, public: copies.public as number | null },
      missing,
      holds,
      overdue,
      retentionDays,
      accountedToday,
      receiptsDropped,
    },
    tests: { private: priv, public: pub },
  };
}

/** A small object's bytes, null when it is absent, "too_large" past `max`. Throws what the store throws. */
async function readSmall(store: FileStore, key: string, max: number): Promise<Uint8Array | null | "too_large"> {
  const file = await store.get(key);
  if (file === null) return null;
  if (file.size > max) {
    await file.body.cancel().catch(() => {});
    return "too_large";
  }
  const reader = file.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return "too_large";
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

// ---- What the two safety checks share ----

/** What the monitor knows of the safety copy in one run, read once for both checks. `soft`: a first bad read, no alarm yet. */
export type SafetyFacts =
  | { kind: "not-set-up" }
  | { kind: "waiting" }
  | { kind: "bad"; line: string; soft: boolean; key: string }
  | { kind: "status"; status: SafetyStatus; problem: { line: string; key: string } | null };

const MARKER_TEXT = /^demo-platform safety private [0-9a-f]{32}\n$/;

/** A suspicion in plain words: its side, when it names one, and what its code means. */
function suspicionWords(x: Suspicion): string {
  const words = SUSPICION_WORDS[x.why] ?? SUSPICION_OTHER;
  return x.side === null ? words : `${x.side} side: ${words}`;
}

/**
 * The first problem of a readable, fresh status, in the order of the rules, or null. A held side is
 * no problem here (the owner's decision of 2026-12-01): the copy program is protecting the copies,
 * not failing, so it is no urgent mail; the check says it as a warning, the Admin page shows it and
 * the digest names it once (heldLine, heldNotes). It reaches the operator by mail only if it lasts
 * until copies outlive the retention (the kept-past-time check).
 */
function runProblem(s: SafetyStatus): { line: string; key: string } | null {
  if (s.run.outcome === "misconfigured") return { line: SAFETY_LINES.misconfigured, key: "misconfigured" };
  if (s.run.outcome === "error") return { line: SAFETY_LINES.error, key: "error" };
  // A held side is listed among the suspicions too (`why` "held"): no problem (above).
  const found = s.run.suspicious.filter((x) => x.why !== "held");
  if (found.length > 0) {
    const codes = [...new Set(found.map((x) => `suspicious-${SUSPICION_WORDS[x.why] === undefined ? "other" : x.why}${x.side === null ? "" : `-${x.side}`}`))];
    return { line: SAFETY_LINES.suspicious([...new Set(found.slice(0, 3).map(suspicionWords))].join("; ")), key: codes.join(",") };
  }
  if (s.run.failedRunsInARow >= 3) return { line: SAFETY_LINES.failedRuns(s.run.failedRunsInARow), key: "failed-runs" };
  return null;
}

/** The held sides of a status with their files, as heldLine takes them. */
export function holdsOf(s: SafetyStatus): { side: Side; files: number | null }[] {
  return s.run.held.map((side) => ({ side, files: s.run.holds?.[side]?.files ?? null }));
}

/**
 * Notes each held side once per hold: `safety:held:<side>` while it lasts, and for the digest
 * `safety:heldday:<side>:<day>` (its value the unaccounted files) on the UTC day the monitor first saw
 * it, which outlives the hold, so the digest of that day names it once (src/monitor-digest.ts) however
 * long it lasted. A side no longer held is forgotten, so a later hold is a new incident.
 */
function heldNotes(ctx: CheckContext, s: SafetyStatus): void {
  for (const side of SIDES) {
    const key = `safety:held:${side}`;
    if (!s.run.held.includes(side)) ctx.notes.delete(key);
    else if (ctx.notes.get(key) === undefined) {
      const files = String(s.run.holds?.[side]?.files ?? "");
      ctx.notes.set(key, files, ctx.now);
      ctx.notes.set(`safety:heldday:${side}:${utcDay(ctx.now)}`, files, ctx.now);
    }
  }
}

/**
 * Notes, per side and UTC day, the most accounted markers the copy program reported for that day and
 * the side's copies (`safety:accounted:<side>:<day>`, "<n>/<copies>"), for the digest's line on a
 * large deletion on purpose (src/monitor-digest.ts). No mail, no hold: the owner's decision.
 */
function accountedNotes(ctx: CheckContext, s: SafetyStatus): void {
  if (s.run.accountedToday === null) return;
  const day = utcDay(s.at);
  for (const side of SIDES) {
    const n = s.run.accountedToday[side];
    if (n === 0) continue;
    const key = `safety:accounted:${side}:${day}`;
    const before = Number((ctx.notes.get(key)?.value ?? "0/0").split("/")[0]) || 0;
    if (n > before) ctx.notes.set(key, `${n}/${s.run.copies[side] ?? 0}`, ctx.now);
  }
}

/**
 * Reads the status file (and, while none was ever seen, the install marker) once per run, and
 * keeps the notes that tell "never set up" from "stopped" (see the top of this file). Two
 * storage calls at most.
 */
export async function safetyFacts(ctx: CheckContext): Promise<SafetyFacts> {
  const cached = ctx.cache.get("safety") as SafetyFacts | undefined;
  if (cached !== undefined) return cached;
  const facts = await readSafety(ctx);
  ctx.cache.set("safety", facts);
  // Healthy from when on: the restore test's "no pass" rule waits for 24 healthy hours. A first bad read changes nothing.
  if (facts.kind === "status" && facts.problem === null) {
    if (ctx.notes.get("safety:healthy") === undefined) ctx.notes.set("safety:healthy", "1", ctx.now);
  } else if (!(facts.kind === "bad" && facts.soft)) {
    ctx.notes.delete("safety:healthy");
  }
  return facts;
}

/** A read that failed, found no file or found one that cannot be used: no alarm yet only when it is the first in a row and the last good read is recent. */
function badRead(ctx: CheckContext, line: string, key: string): SafetyFacts {
  const read = ctx.notes.get("safety:read");
  const first = ctx.notes.get("safety:bad") === undefined;
  if (first) ctx.notes.set("safety:bad", "1", ctx.now);
  return { kind: "bad", line, key, soft: first && read !== undefined && ctx.now - read.at <= BAD_READ_GRACE_MS };
}

async function readSafety(ctx: CheckContext): Promise<SafetyFacts> {
  if (ctx.store !== "r2") return { kind: "not-set-up" };
  const seen = ctx.notes.get("safety:seen");
  const last = ctx.notes.get("safety:last");
  let read: Uint8Array | null | "too_large";
  try {
    read = await readSmall(ctx.deps.drafts, STATUS_KEY, STATUS_MAX_BYTES);
  } catch {
    // The store did not answer: an alarm only for a safety copy known to exist.
    if (seen !== undefined || ctx.notes.get("safety:marker") !== undefined) return badRead(ctx, STATUS_UNREADABLE, "unreadable");
    return { kind: "not-set-up" };
  }
  if (read === null) {
    if (seen !== undefined) {
      const lastAt = last === undefined ? seen.at : last.at;
      return ctx.now - lastAt >= STALE_STATUS_MS ? badRead(ctx, notReportedLine(lastAt), "not-reporting") : badRead(ctx, STATUS_UNREADABLE, "unreadable");
    }
    // Never seen: set up only if the safety copy's install marker is in the bucket.
    let marker: Uint8Array | null | "too_large";
    try {
      marker = await readSmall(ctx.deps.drafts, MARKER_KEY, MARKER_MAX_BYTES);
    } catch {
      marker = null;
    }
    const markerOk = marker instanceof Uint8Array && MARKER_TEXT.test(new TextDecoder().decode(marker));
    const noted = ctx.notes.get("safety:marker");
    if (!markerOk && noted === undefined) return { kind: "not-set-up" };
    const since = noted?.at ?? ctx.now;
    if (noted === undefined) ctx.notes.set("safety:marker", "1", since);
    return ctx.now - since >= STALE_STATUS_MS ? { kind: "bad", line: SAFETY_LINES.neverReported(since), soft: false, key: "never-reported" } : { kind: "waiting" };
  }
  const status = read === "too_large" ? null : parseSafetyStatus(read, ctx.now);
  if (status === null) return badRead(ctx, STATUS_UNREADABLE, "unreadable");
  ctx.notes.delete("safety:bad");
  ctx.notes.set("safety:read", "1", ctx.now);
  if (seen === undefined) ctx.notes.set("safety:seen", "1", ctx.now);
  ctx.notes.set("safety:last", "1", status.at);
  recordPasses(ctx, status);
  heldNotes(ctx, status);
  accountedNotes(ctx, status);
  const stale = ctx.now - status.at >= STALE_STATUS_MS;
  return { kind: "status", status, problem: stale ? { line: notReportedLine(status.at), key: "not-reporting" } : runProblem(status) };
}

/**
 * Notes each day a side's test is known to have passed (`pass:<side>:<day>`, within the last 8
 * days, for the weekly mail and "today's test passed"), and the latest moment it is known to have
 * passed (`lastpass:<side>`): the test's own time when its step is `passed`, else the end of its
 * last passed day (no later than now).
 */
function recordPasses(ctx: CheckContext, s: SafetyStatus): void {
  const today = utcDay(ctx.now);
  const oldest = utcDay(ctx.now - 8 * DAY);
  for (const side of SIDES) {
    const t = s.tests[side];
    if (t === null) continue;
    const days = [t.step === "passed" ? t.day : null, t.lastPassedDay];
    for (const day of days) {
      if (day === null || day > today || day < oldest) continue;
      if (ctx.notes.get(`pass:${side}:${day}`) === undefined) ctx.notes.set(`pass:${side}:${day}`, "1", ctx.now);
    }
    // The note's value is the day of the last pass, its time the moment: exact when the test itself says it passed.
    const key = `lastpass:${side}`;
    const known = ctx.notes.get(key);
    if (t.step === "passed" && (known === undefined || t.day > known.value || (t.day === known.value && t.at > known.at))) {
      ctx.notes.set(key, t.day, Math.min(t.at, ctx.now));
    } else if (t.lastPassedDay !== null && (known === undefined || t.lastPassedDay > known.value)) {
      ctx.notes.set(key, t.lastPassedDay, Math.min(Date.parse(`${t.lastPassedDay}T00:00:00Z`) + DAY - 1, ctx.now));
    }
  }
}

/** True when the side's test is known to have passed on `day`. */
export function passedOn(ctx: CheckContext, side: Side, day: string): boolean {
  return ctx.notes.get(`pass:${side}:${day}`) !== undefined;
}

/**
 * Forgets the safety copy on purpose (the admin command `monitor --forget-safety-copy`): the
 * notes of having seen its status file or its install marker are cleared, so the two checks say
 * "not set up" again until either is seen anew. Remove the safety copy Worker, its status file
 * and its install marker first, or the next run sees them again.
 */
export async function forgetSafetyCopy(db: { run(sql: string, params?: (string | number | null)[]): Promise<{ changes: number }> }): Promise<number> {
  const st = forgetSafetyCopyStatement();
  const r = await db.run(st.sql, st.params);
  return r.changes;
}

/** forgetSafetyCopy's one statement, for a batch that records it in the same write (the server command's, rework B6). */
export function forgetSafetyCopyStatement(): { sql: string; params: string[] } {
  const keys = [...SAFETY_NOTES];
  return { sql: `DELETE FROM monitor_note WHERE key IN (${keys.map(() => "?").join(", ")}) OR key LIKE 'pass:%' OR key LIKE 'lastpass:%' OR key LIKE 'safety:held%' OR key LIKE 'safety:accounted%'`, params: keys };
}

// ---- The checks ----

/** The safety checks' answer for what they share: not set up, waiting, or a bad read (a warning while it is the first). */
function sharedReport(f: SafetyFacts): Report | null {
  if (f.kind === "not-set-up") return { result: "ok", text: NOT_SET_UP };
  if (f.kind === "waiting") return { result: "ok", text: SAFETY_LINES.waiting };
  if (f.kind === "bad") return f.soft ? { result: "warning", text: SAFETY_LINES.readAgain } : { result: "failed", text: f.line, key: f.key };
  return null;
}

/** safety-copy (urgent): the copy program runs, is set up right and reports; a held side is a warning only. */
export const safetyCopyCheck: Check = {
  name: "safety-copy",
  level: "urgent",
  intervalMs: HOUR,
  group: "safety",
  async run(ctx): Promise<Report> {
    const f = await safetyFacts(ctx);
    const shared = sharedReport(f);
    if (shared !== null || f.kind !== "status") return shared!;
    if (f.problem !== null) return { result: "failed", text: f.problem.line, key: f.problem.key };
    // Held: a warning, no mail (runProblem).
    if (f.status.run.held.length > 0) return { result: "warning", text: heldLine(holdsOf(f.status)) };
    return { result: "ok", text: SAFETY_LINES.ok(f.status.at) };
  },
};

/** restore-test (urgent): each side's daily restore test passes. */
export const restoreTestCheck: Check = {
  name: "restore-test",
  level: "urgent",
  intervalMs: HOUR,
  group: "safety",
  async run(ctx): Promise<Report> {
    const f = await safetyFacts(ctx);
    const shared = sharedReport(f);
    if (shared !== null || f.kind !== "status") return shared!;
    const s = f.status;
    // A failed test: one mail naming every failing side.
    const failed: (FailedSide & { day: string })[] = [];
    for (const side of SIDES) {
      const t = s.tests[side];
      // The Worker's reason in fixed words of the monitor's own, never its text relayed (testFailureWords).
      if (t !== null && t.step === "failed") failed.push({ side, ...testFailureWords(t.error), lastPassedDay: t.lastPassedDay, day: t.day });
    }
    if (failed.length > 0) {
      const mail = restoreFailedMail({ day: failed[0].day, sides: failed, ranAt: s.at });
      return { result: "failed", text: mail.text.split("\n")[0], mail, key: failed.map((x) => `failed-${x.side}`).join(",") };
    }
    // A side whose last pass is more than 36 hours old (or that never passed), once the file has
    // been healthy for 24 hours: a fresh install, or one just back from a problem, is not alarmed
    // before a test could finish. This is no failed test: it is said in the "needs a look" mail.
    const healthy = ctx.notes.get("safety:healthy");
    if (healthy !== undefined && ctx.now - healthy.at >= DAY) {
      const stale = SIDES.map((side) => ({ side, last: ctx.notes.get(`lastpass:${side}`)?.at ?? null })).filter((x) => x.last === null || ctx.now - x.last > PASS_MAX_AGE_MS);
      if (stale.length > 0) {
        const oldest = stale.some((x) => x.last === null) ? null : Math.min(...stale.map((x) => x.last as number));
        return { result: "failed", text: oldest === null ? SAFETY_LINES.noPassYet : SAFETY_LINES.noPassSince(oldest), key: stale.map((x) => `no-pass-${x.side}`).join(",") };
      }
    }
    const lastPassed = SIDES.map((side) => {
      const t = s.tests[side];
      return t === null ? null : (t.lastPassedDay ?? (t.step === "passed" ? t.day : null));
    });
    if (lastPassed.some((d) => d === null)) return { result: "ok", text: SAFETY_LINES.testWaiting };
    const older = (lastPassed as string[]).sort()[0];
    return { result: "ok", text: SAFETY_LINES.testPassed(older) };
  },
};

/** How often each timer job is meant to run. The monitor's own may be learned instead (CheckContext.monitorIntervalMs). */
export const JOB_INTERVALS: Readonly<Record<Job, number>> = { "billing-sweep": DAY, "storage-sweep": DAY, monitor: HOUR, "direct-sweep": DAY };

/**
 * The jobs configured to exist on this site: the billing sweep with billing on, the storage sweep with
 * mail on, the monitor, and the clean-up of unused upload addresses (Plan 7a) on a site that hands
 * them out (DIRECT_UPLOADS=on, with its files in object storage: CheckContext.directUploads). On every
 * other site it is recorded but not watched, so a site that never hands one out is never alarmed.
 */
export function expectedJobs(ctx: CheckContext): Job[] {
  return JOBS.filter((job) => (job === "billing-sweep" ? ctx.billing : job === "storage-sweep" ? ctx.mailOn : job === "direct-sweep" ? ctx.directUploads === true : true));
}

/** The time a job's record starts from when it has none: when the monitor first expected it (noted). */
function expectedSince(ctx: CheckContext, key: string): number {
  const known = ctx.notes.get(key);
  if (known !== undefined) return known.at;
  ctx.notes.set(key, "1", ctx.now);
  return ctx.now;
}

/** timer-jobs (urgent): each configured timer job started, and ended without an error, within twice its interval. */
export const timerJobsCheck: Check = {
  name: "timer-jobs",
  level: "urgent",
  intervalMs: HOUR,
  async run(ctx): Promise<Report> {
    const problems: string[] = [];
    const keys: string[] = [];
    const expected = expectedJobs(ctx);
    // A job paused on the Admin page (Plan 7c) is no job that failed to run: the weekly mail names it.
    // Only while the scheduled jobs are started: after jobs-stop the separate commands run it again.
    const started = ctx.schedule?.startedAt != null;
    const paused = new Set((started ? (ctx.schedule?.rows ?? []) : []).filter((r) => r.enabled === 0).map((r) => r.job as string));
    for (const job of JOBS) {
      const startKey = `job:${job}:expected`;
      const endKey = `job:${job}:expected-end`;
      if (!expected.includes(job) || job === "monitor" || paused.has(job)) {
        ctx.notes.delete(startKey);
        ctx.notes.delete(endKey);
        continue;
      }
      const rec = ctx.jobs.get(job);
      const limit = 2 * JOB_INTERVALS[job];
      if (rec === undefined) {
        // No record yet (a site just updated, or a job never started): counted from when the monitor first expected it.
        const since = expectedSince(ctx, startKey);
        if (ctx.now - since > limit) {
          problems.push(TIMER_LINES.never(job, since));
          keys.push(`not-run-${job}`);
        }
        continue;
      }
      ctx.notes.delete(startKey);
      if (ctx.now - rec.ran > limit) {
        problems.push(TIMER_LINES.late(job, rec.ran));
        keys.push(`not-run-${job}`);
        continue;
      }
      // Started in time: it must also have ended without an error in time (a sweep that throws every run never does).
      const ended = rec.ended ?? expectedSince(ctx, endKey);
      if (rec.ended !== null) ctx.notes.delete(endKey);
      if (ctx.now - ended > limit) {
        problems.push(TIMER_LINES.notFinished(job, ended));
        keys.push(`not-finished-${job}`);
      }
    }
    // Once an admin started the scheduled jobs and the tick runs (it ran within a day), a job late by its
    // schedule (src/jobs.ts: due, and not started two ticks after the first slot it missed), unless a
    // line above names it already.
    const schedule = ctx.schedule;
    if (schedule !== null && schedule !== undefined && schedule.startedAt !== null && schedule.tickAt !== null && ctx.now - schedule.tickAt <= DAY) {
      for (const row of schedule.rows) {
        if (row.job === "monitor" || keys.includes(`not-run-${row.job}`)) continue;
        const st = stateOf(row, ctx.now);
        if (!st.late || st.firstMissed === null) continue;
        problems.push(TIMER_LINES.scheduleLate(row.job, st.firstMissed));
        keys.push(`late-${row.job}`);
      }
    }
    // The monitor itself, on its own interval (null while it is not known yet, see monitorIntervalMs).
    const interval = ctx.monitorIntervalMs;
    const previous = ctx.jobs.get("monitor");
    if (interval !== null && previous !== undefined) {
      if (ctx.now - previous.ran > 2 * interval) {
        problems.push(TIMER_LINES.gap(previous.ran, ctx.now));
        keys.push("monitor-gap");
      }
      else {
        const ended = previous.ended ?? ctx.notes.get("first-run")?.at ?? ctx.now;
        if (ctx.now - ended > 2 * interval) {
          problems.push(TIMER_LINES.notFinished("monitor", ended));
          keys.push("not-finished-monitor");
        }
      }
    }
    return problems.length === 0 ? { result: "ok", text: TIMER_LINES.ok } : { result: "failed", text: problems.join(" "), key: keys.join(",") };
  },
};

/** outgoing-mail (urgent): the last three mails the site tried to send did not all fail to connect, sign in or complete. */
export const outgoingMailCheck: Check = {
  name: "outgoing-mail",
  level: "urgent",
  intervalMs: HOUR,
  async run(ctx): Promise<Report> {
    if (!ctx.mailOn) return { result: "ok", text: MAIL_LINES.off };
    const o = await readMailOutcome(ctx.deps.db);
    if (o === null) return { result: "ok", text: MAIL_LINES.none };
    if (o.failedInARow >= ALARM_AT && o.lastFailedAt !== null) return { result: "failed", text: MAIL_LINES.failing(o.failedInARow, o.lastFailedAt) };
    return { result: "ok", text: o.lastOkAt === null ? MAIL_LINES.notYet : MAIL_LINES.ok(o.lastOkAt) };
  },
};

/** How far back the billing-prices check looks: under a day, so one difference is mailed once and not again by the next day's reminder. */
export const PRICE_MISMATCH_WINDOW_MS = 20 * HOUR;

/**
 * billing-prices (urgent): no price charged differed from what the Subscribe page showed, or from
 * what was stored for the subscription, in the last PRICE_MISMATCH_WINDOW_MS (billing_price_mismatch
 * rows, written once per difference). Failed names the first one's workspace and subscription ids
 * and both amounts; the digest lists them all. Never an address.
 */
export const billingPricesCheck: Check = {
  name: "billing-prices",
  level: "urgent",
  intervalMs: HOUR,
  async run(ctx): Promise<Report> {
    if (!ctx.billing) return { result: "ok", text: BILLING_PRICE_LINES.off };
    // One read for both (Plan 14 adds no call): the price differences, and a plan change's money problem (paid without
    // the change, a paid overcharge not credited, paid after a refused card, or stuck at Stripe), which mails the operator
    // on the same urgent check, one fixed line with the workspace (D3).
    const both = await priceAndPlanProblems(ctx.deps, ctx.now - PRICE_MISMATCH_WINDOW_MS, ctx.now + 1);
    const found = both.prices;
    // Both lists in the text and the key (G2): a price difference never hides a plan change that needs a person.
    const planText = both.plan.length > 0 ? BILLING_PRICE_LINES.planChange(both.plan.length, both.plan[0]!) : null;
    const planKey = both.plan.map((w) => `plan_change:${w}`);
    if (found.length === 0) {
      if (planText !== null) return { result: "failed", text: planText, key: planKey.join(",") };
      return { result: "ok", text: BILLING_PRICE_LINES.ok };
    }
    const priceText = BILLING_PRICE_LINES.failed(found.length, priceMismatchLine(found[0]));
    return { result: "failed", text: planText === null ? priceText : `${priceText} ${planText}`, key: [...found.map((f) => f.workspace), ...planKey].join(",") };
  },
};

/**
 * The monitor's notices for the Admin page's scheduled jobs card (src/jobs.ts): the held side's
 * warning, the files kept past their time, and BILLING_REMOVAL off on a site with billing, as the
 * last run stored them. One read. Only the admin's jobs route asks for it: the one way any of the
 * monitor's data reaches a page, and only the operator's own words, never an address or a key.
 */
export async function monitorNotices(db: Pick<Deps["db"], "first">): Promise<string[]> {
  const row = await db.first<{ held: string | null; overdue: string | null; off: number | null }>(
    "SELECT (SELECT m.text FROM monitor_check m WHERE m.name = 'safety-copy' AND m.result = 'warning') AS held," +
      " (SELECT m.text FROM monitor_check m WHERE m.name = 'kept-past-time' AND m.result = 'failed') AS overdue," +
      " (SELECT 1 FROM monitor_note n WHERE n.key = 'billing-removal:off') AS off",
  );
  if (row === null) return [];
  return [row.held, row.overdue, row.off === 1 ? BILLING_REMOVAL_OFF : null].filter((x): x is string => typeof x === "string" && x !== "");
}

/** How far past its time a file may still be there before the kept-past-time check fails. */
export const OVERDUE_MARGIN_MS = 48 * HOUR;

/** What the kept-past-time check counts, one number per promise the site makes that a file goes by a time. */
export type Overdue = {
  /** Copies of deleted files past the retention and its margin, by side (from the copy program's status file). */
  copies: Record<Side, number>;
  retentionDays: number | null;
  /** Published files a re-publish, unpublish or clean-up retired, more than the margin past their delete_after. */
  retired: number;
  /** Files of deleted tours still recorded more than the margin after the delete began. */
  deletedTours: number;
  /** Draft pictures a replace left for removal, recorded more than the margin ago. */
  replaced: number;
  /** Kept versions more than the margin past keep_until. */
  kept: number;
  /** Account removals begun more than the margin ago and neither finished nor stopped. */
  removals: number;
  /**
   * With BILLING_REMOVAL on: workspaces more than the margin past the day their content is removed, and
   * past the day the account is removed completely (src/removal-rules.ts, contentRemovalDayOf and
   * accountRemovalDayOf), with `billingMore` when more were due than were read. Null with it off.
   */
  billing: { content: number; account: number } | null;
  billingMore?: boolean;
};

/**
 * Only promises the site keeps by itself are counted: each of these kinds is cleared by a scheduled
 * step too (src/scheduled.ts: the published, replaced, tour-deletion and removal housekeeping), so a
 * count above zero is a step that is not running or a store refusing deletes. Replaced pictures
 * waiting on a publish of an older draft are left out (they wait on purpose), and so are unfinished
 * uploads, which only their workspace's next upload clears: no mail for a state the code causes.
 * The counts: one call for the app's own rows (each count on an index, or on a table the app keeps
 * small), one more with BILLING_REMOVAL on. No listing of a bucket: the copies come from the copy
 * program's status file, read once per run for the safety checks.
 */
export async function overdueCounts(ctx: CheckContext): Promise<Overdue> {
  const cut = ctx.now - OVERDUE_MARGIN_MS;
  const facts = await safetyFacts(ctx);
  const status = facts.kind === "status" ? facts.status : null;
  const row = await ctx.deps.db.first<{ retired: number; deleted: number; replaced: number; kept: number; removals: number }>(
    "SELECT (SELECT count(*) FROM public_object WHERE state = 'retired' AND delete_after < ?) AS retired," +
      " (SELECT count(*) FROM deleted_object d JOIN tour_deletion t ON t.tour_id = d.tour_id WHERE t.created_at < ?) AS deleted," +
      " (SELECT count(*) FROM replaced_object r WHERE r.created_at < ? AND NOT EXISTS (SELECT 1 FROM publish_job j WHERE j.tour_id = r.tour_id AND j.draft_version < r.draft_version)) AS replaced," +
      " (SELECT count(*) FROM kept_version WHERE keep_until < ?) AS kept," +
      " (SELECT count(*) FROM account_removal WHERE created_at < ? AND stopped_at IS NULL AND started_by <> '" + SWEEP_ACTOR + "') AS removals",
    [cut, cut, cut, cut, cut],
  );
  let billing: { content: number; account: number } | null = null;
  let billingMore = false;
  if (ctx.billingRemoval === true && ctx.billing) {
    const b = await overdueRemovalCounts(ctx.deps, OVERDUE_MARGIN_MS);
    billing = { content: b.content, account: b.account };
    billingMore = b.more;
  }
  return {
    copies: { private: status?.run.overdue?.private ?? 0, public: status?.run.overdue?.public ?? 0 },
    retentionDays: status?.run.retentionDays ?? null,
    retired: row?.retired ?? 0,
    deletedTours: row?.deleted ?? 0,
    replaced: row?.replaced ?? 0,
    kept: row?.kept ?? 0,
    removals: row?.removals ?? 0,
    billing,
    billingMore,
  };
}

/** The overdue counts as the mail's lines, each with its key: only those above zero. */
export function overdueItems(o: Overdue): { key: string; line: string }[] {
  const out: { key: string; line: string }[] = [];
  for (const side of SIDES) if (o.copies[side] > 0) out.push({ key: `copies-${side}`, line: OVERDUE_LINES.copies(o.copies[side], side, o.retentionDays) });
  if (o.retired > 0) out.push({ key: "retired", line: OVERDUE_LINES.retired(o.retired) });
  if (o.deletedTours > 0) out.push({ key: "deleted-tours", line: OVERDUE_LINES.deletedTours(o.deletedTours) });
  if (o.replaced > 0) out.push({ key: "replaced", line: OVERDUE_LINES.replaced(o.replaced) });
  if (o.kept > 0) out.push({ key: "kept", line: OVERDUE_LINES.kept(o.kept) });
  if (o.removals > 0) out.push({ key: "removals", line: OVERDUE_LINES.removals(o.removals) });
  if (o.billing !== null && o.billing.content > 0) out.push({ key: "content-removal", line: OVERDUE_LINES.contentRemoval(o.billing.content, o.billingMore === true) });
  if (o.billing !== null && o.billing.account > 0) out.push({ key: "account-removal", line: OVERDUE_LINES.accountRemoval(o.billing.account, o.billingMore === true) });
  return out;
}

/**
 * kept-past-time (urgent, its own group): no file the site promises to remove by a time is still
 * there more than OVERDUE_MARGIN_MS past it (the owner's addition of 2026-12-01). Mailed once when it
 * first fails, again at most once a week while it lasts, never when it clears (ALERT_GROUPS.overdue).
 * Counts only, never a key, a workspace or an address.
 */
export const keptPastTimeCheck: Check = {
  name: "kept-past-time",
  level: "urgent",
  intervalMs: HOUR,
  group: "overdue",
  async run(ctx): Promise<Report> {
    // The Admin page says BILLING_REMOVAL is off from this note (src/jobs.ts, jobsView); only the monitor knows the setting.
    if (ctx.billing && ctx.billingRemoval === false) {
      if (ctx.notes.get("billing-removal:off") === undefined) ctx.notes.set("billing-removal:off", "1", ctx.now);
    } else if (ctx.billingRemoval !== undefined) ctx.notes.delete("billing-removal:off");
    const items = overdueItems(await overdueCounts(ctx));
    if (items.length === 0) return { result: "ok", text: ctx.billingRemoval === false && ctx.billing ? OVERDUE_LINES.okBillingOff : OVERDUE_LINES.ok };
    const mail = keptPastTimeMail(items.map((i) => i.line));
    return { result: "failed", text: items.map((i) => i.line).join(" "), mail, key: items.map((i) => i.key).join(",") };
  },
};

/** The checks of round 1 that run before the mails; the sign-up digest and the monitor's own check are the monitor's (src/monitor.ts). */
export const ROUND_ONE_CHECKS: readonly Check[] = [safetyCopyCheck, restoreTestCheck, timerJobsCheck, outgoingMailCheck, billingPricesCheck, keptPastTimeCheck];
