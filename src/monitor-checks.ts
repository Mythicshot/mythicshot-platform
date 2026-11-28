// The checks of the monitor's first round (src/monitor.ts runs them): the safety copy's two,
// the timer jobs and outgoing mail. No platform API.
//
// The safety copy (a separate Worker, safety/) writes `r2-check/safety-status.json` to the
// private file store every hour. Its contents are untrusted input: read through the app's own
// storage port, at most STATUS_MAX_BYTES, every field checked strictly (parseSafetyStatus).
// Anything that deviates is "the status file could not be read", never a crash.
//
// "Never set up" against "stopped": an install without the safety copy must get no alarm, and
// one whose safety copy stopped must. The monitor tells the two apart by what it has seen:
// - the local disk store has no safety copy at all: "not set up", nothing is read;
// - a status file that was read and checked once is noted (`safety:seen`); from then on a
//   missing or old file is an alarm, for good;
// - a safety copy that is set up but has not reported yet is told by its install marker,
//   `r2-check/safety-private.txt`, which the safety copy's setup writes into the private bucket
//   (safety/run.ts, installMarkerKey) before its first run: once seen it is noted
//   (`safety:marker`), and a status file that has not come 6 hours after that is an alarm;
// - neither a status file nor the marker, ever: "not set up", and no alarm.
import { JOBS, type Job } from "./job-runs.ts";
import { readMailOutcome } from "./mail-record.ts";
import {
  MAIL_LINES,
  NOT_SET_UP,
  NO_ERROR_GIVEN,
  NO_PASS_ERROR,
  SAFETY_LINES,
  STATUS_UNREADABLE,
  TIMER_LINES,
  notReportedLine,
  restoreFailedMail,
} from "./monitor-mail.ts";
import type { Check, CheckContext, Report } from "./monitor.ts";
import type { FileStore } from "./ports.ts";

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
/** How far ahead of the monitor's clock a time in the status file may be. */
const AHEAD_MS = HOUR;

export const SIDES = ["private", "public"] as const;
export type Side = (typeof SIDES)[number];
const STEPS = ["planted", "copied", "restore-requested", "passed", "failed"] as const;
const OUTCOMES = ["ran", "busy", "misconfigured", "error"] as const;

export type SideTest = { day: string; step: (typeof STEPS)[number]; at: number; error: string | null; lastPassedDay: string | null };
/** Something the copy program found suspicious: the side, when it names one, and why, in short plain text. A held side is one, with `why` "held". */
export type Suspicion = { side: Side | null; why: string };
export type SafetyStatus = {
  at: number;
  /** `copies.<side>` is null until a pass of that side has finished. */
  run: { outcome: (typeof OUTCOMES)[number]; finished: boolean; failed: number; failedRunsInARow: number; held: Side[]; suspicious: Suspicion[]; copies: { private: number | null; public: number | null } };
  /** A side's test is null while none is recorded (a new install, the self-test switched off, a lost state): no test yet, not a failure by itself. */
  tests: Record<Side, SideTest | null>;
};

// ---- Reading the status file ----

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY_TEXT = /^\d{4}-\d{2}-\d{2}$/;
/** A short line of text: no control character, line or paragraph separator, at most 200 characters. */
const SHORT = /^[^\p{Cc}\p{Zl}\p{Zp}]{0,200}$/u;
/** The `why` of a suspicion: plain text of 1 to 120 characters, no control or formatting character, no line break. Never markup: the mails are plain text. */
const WHY = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,120}$/u;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
/** True when `o` has exactly these keys, `optional` ones allowed to be missing. */
function keysAre(o: Obj, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  return required.every((k) => Object.hasOwn(o, k)) && keys.every((k) => required.includes(k) || optional.includes(k));
}
const count = (v: unknown, max = 1e12): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
function timeOf(v: unknown): number | null {
  if (typeof v !== "string" || !ISO.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}
/** A real calendar day written YYYY-MM-DD, or null. */
export function dayOf(v: unknown): string | null {
  if (typeof v !== "string" || !DAY_TEXT.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isNaN(t) || utcDay(t) !== v ? null : v;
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
  return sideTestShape(v, now) ?? undefined;
}

function sideTestShape(v: unknown, now: number): SideTest | null {
  if (!isObj(v) || !keysAre(v, ["day", "step", "at", "lastPassedDay"], ["error"])) return null;
  const day = dayOf(v.day);
  const at = timeOf(v.at);
  if (day === null || at === null || at > now + AHEAD_MS || !(STEPS as readonly unknown[]).includes(v.step)) return null;
  const error = v.error === undefined || v.error === null ? null : typeof v.error === "string" && SHORT.test(v.error) ? v.error : undefined;
  if (error === undefined) return null;
  const last = v.lastPassedDay === null ? null : dayOf(v.lastPassedDay);
  if (v.lastPassedDay !== null && (last === null || last > day)) return null;
  return { day, step: v.step as SideTest["step"], at, error, lastPassedDay: last };
}

/**
 * The status file's bytes as a status, or null for anything that deviates from the contract in
 * the slightest: not UTF-8 JSON, a key missing or one too many, a value of another type or
 * shape, a time more than an hour ahead of `now`. Never throws.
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
  if (!isObj(v) || !keysAre(v, ["v", "at", "run", "tests"]) || v.v !== 1) return null;
  const at = timeOf(v.at);
  if (at === null || at > now + AHEAD_MS) return null;
  const run = v.run;
  if (!isObj(run) || !keysAre(run, ["outcome", "finished", "failed", "failedRunsInARow", "held", "suspicious", "copies"])) return null;
  if (!(OUTCOMES as readonly unknown[]).includes(run.outcome) || typeof run.finished !== "boolean" || !count(run.failed) || !count(run.failedRunsInARow)) return null;
  const held = run.held;
  if (!Array.isArray(held) || held.length > 2 || !held.every((s) => (SIDES as readonly unknown[]).includes(s)) || new Set(held).size !== held.length) return null;
  const raw = run.suspicious;
  if (!Array.isArray(raw) || raw.length > 100) return null;
  const suspicious: Suspicion[] = [];
  for (const x of raw) {
    if (!isObj(x) || !keysAre(x, ["why"], ["side"]) || typeof x.why !== "string" || !WHY.test(x.why)) return null;
    if (x.side !== undefined && !(SIDES as readonly unknown[]).includes(x.side)) return null;
    suspicious.push({ side: (x.side as Side | undefined) ?? null, why: x.why });
  }
  const copies = run.copies;
  const copiesOk = (c: unknown) => c === null || count(c);
  if (!isObj(copies) || !keysAre(copies, ["private", "public"]) || !copiesOk(copies.private) || !copiesOk(copies.public)) return null;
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

/** What the monitor knows of the safety copy in one run, read once for both checks. */
export type SafetyFacts =
  | { kind: "not-set-up" }
  | { kind: "waiting" }
  | { kind: "bad"; line: string }
  | { kind: "status"; status: SafetyStatus; problem: string | null };

const MARKER_TEXT = /^demo-platform safety private [0-9a-f]{32}\n$/;

/** The first problem of a readable, fresh status, in the order of the rules, or null. */
function runProblem(s: SafetyStatus): string | null {
  if (s.run.outcome === "misconfigured") return SAFETY_LINES.misconfigured;
  if (s.run.outcome === "error") return SAFETY_LINES.error;
  if (s.run.held.length > 0) return SAFETY_LINES.held(s.run.held.join(" and the "));
  // A held side is listed among the suspicions too (`why` "held"): said by the line above, not again.
  const found = s.run.suspicious.filter((x) => !(x.why === "held" && (x.side === null || s.run.held.includes(x.side))));
  if (found.length > 0) return SAFETY_LINES.suspicious(found.slice(0, 3).map((x) => (x.side === null ? x.why : `${x.side}: ${x.why}`)).join("; "));
  if (s.run.failedRunsInARow >= 3) return SAFETY_LINES.failedRuns(s.run.failedRunsInARow);
  return null;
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
  // Healthy from when on: the restore test's "no pass" rule waits for 24 healthy hours.
  if (facts.kind === "status" && facts.problem === null) {
    if (ctx.notes.get("safety:healthy") === undefined) ctx.notes.set("safety:healthy", "1", ctx.now);
  } else {
    ctx.notes.delete("safety:healthy");
  }
  return facts;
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
    if (seen !== undefined || ctx.notes.get("safety:marker") !== undefined) return { kind: "bad", line: STATUS_UNREADABLE };
    return { kind: "not-set-up" };
  }
  if (read === null) {
    if (seen !== undefined) {
      const lastAt = last === undefined ? seen.at : last.at;
      return { kind: "bad", line: ctx.now - lastAt >= STALE_STATUS_MS ? notReportedLine(lastAt) : STATUS_UNREADABLE };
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
    return ctx.now - since >= STALE_STATUS_MS ? { kind: "bad", line: SAFETY_LINES.neverReported(since) } : { kind: "waiting" };
  }
  const status = read === "too_large" ? null : parseSafetyStatus(read, ctx.now);
  if (status === null) return { kind: "bad", line: STATUS_UNREADABLE };
  if (seen === undefined) ctx.notes.set("safety:seen", "1", ctx.now);
  ctx.notes.set("safety:last", "1", status.at);
  recordPasses(ctx, status);
  const stale = ctx.now - status.at >= STALE_STATUS_MS;
  return { kind: "status", status, problem: stale ? notReportedLine(status.at) : runProblem(status) };
}

/** Notes each day a side's test is known to have passed (`pass:<side>:<day>`), within the last 8 days. */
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
  }
}

/** True when the side's test is known to have passed on `day`. */
export function passedOn(ctx: CheckContext, side: Side, day: string): boolean {
  return ctx.notes.get(`pass:${side}:${day}`) !== undefined;
}

// ---- The checks ----

/** safety-copy (urgent): the copy program runs, is set up right, holds nothing back, and reports. */
export const safetyCopyCheck: Check = {
  name: "safety-copy",
  level: "urgent",
  intervalMs: HOUR,
  group: "safety",
  async run(ctx): Promise<Report> {
    const f = await safetyFacts(ctx);
    if (f.kind === "not-set-up") return { result: "ok", text: NOT_SET_UP };
    if (f.kind === "waiting") return { result: "ok", text: SAFETY_LINES.waiting };
    if (f.kind === "bad") return { result: "failed", text: f.line };
    if (f.problem !== null) return { result: "failed", text: f.problem };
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
    if (f.kind === "not-set-up") return { result: "ok", text: NOT_SET_UP };
    if (f.kind === "waiting") return { result: "ok", text: SAFETY_LINES.waiting };
    if (f.kind === "bad") return { result: "failed", text: f.line };
    const s = f.status;
    for (const side of SIDES) {
      const t = s.tests[side];
      if (t !== null && t.step === "failed") {
        const mail = restoreFailedMail({ day: t.day, side, step: t.step, error: t.error ?? NO_ERROR_GIVEN, lastPassedDay: t.lastPassedDay, ranAt: s.at });
        return { result: "failed", text: mail.text.split("\n")[0], mail };
      }
    }
    // No pass on the current or the previous day, once the file has been healthy for 24 hours:
    // a fresh install, or one just back from a problem, is not alarmed before a test could finish.
    const healthy = ctx.notes.get("safety:healthy");
    const today = utcDay(ctx.now);
    const yesterday = utcDay(ctx.now - DAY);
    if (healthy !== undefined && ctx.now - healthy.at >= DAY) {
      for (const side of SIDES) {
        if (passedOn(ctx, side, today) || passedOn(ctx, side, yesterday)) continue;
        const t = s.tests[side];
        const mail = restoreFailedMail({ day: yesterday, side, step: t === null ? null : t.step, error: NO_PASS_ERROR(yesterday, today), lastPassedDay: t === null ? null : t.lastPassedDay, ranAt: s.at });
        return { result: "failed", text: mail.text.split("\n")[0], mail };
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

/** How often each timer job is meant to run. */
export const JOB_INTERVALS: Readonly<Record<Job, number>> = { "billing-sweep": DAY, "storage-sweep": DAY, monitor: HOUR };

/** The jobs configured to exist on this site: the billing sweep with billing on, the storage sweep with mail on, and the monitor. */
export function expectedJobs(ctx: CheckContext): Job[] {
  return JOBS.filter((job) => (job === "billing-sweep" ? ctx.billing : job === "storage-sweep" ? ctx.mailOn : true));
}

/** timer-jobs (urgent): each configured timer job ran within twice its interval. */
export const timerJobsCheck: Check = {
  name: "timer-jobs",
  level: "urgent",
  intervalMs: HOUR,
  async run(ctx): Promise<Report> {
    const problems: string[] = [];
    const expected = expectedJobs(ctx);
    for (const job of JOBS) {
      const noteKey = `job:${job}:expected`;
      if (!expected.includes(job) || job === "monitor") {
        ctx.notes.delete(noteKey);
        continue;
      }
      const last = ctx.jobs.get(job);
      const limit = 2 * JOB_INTERVALS[job];
      if (last === undefined) {
        // No record yet (a site just updated, or a job never started): counted from when the monitor first expected it.
        const since = ctx.notes.get(noteKey)?.at ?? ctx.now;
        if (ctx.notes.get(noteKey) === undefined) ctx.notes.set(noteKey, "1", since);
        if (ctx.now - since > limit) problems.push(TIMER_LINES.never(job, since));
        continue;
      }
      ctx.notes.delete(noteKey);
      if (ctx.now - last > limit) problems.push(TIMER_LINES.late(job, last));
    }
    // The monitor itself: the run before this one, if there was one, within twice its interval.
    const previous = ctx.jobs.get("monitor");
    if (previous !== undefined && ctx.now - previous > 2 * JOB_INTERVALS.monitor) problems.push(TIMER_LINES.gap(previous, ctx.now));
    return problems.length === 0 ? { result: "ok", text: TIMER_LINES.ok } : { result: "failed", text: problems.join(" ") };
  },
};

/** outgoing-mail (urgent): the last three mails the site tried to send did not all fail. */
export const outgoingMailCheck: Check = {
  name: "outgoing-mail",
  level: "urgent",
  intervalMs: HOUR,
  async run(ctx): Promise<Report> {
    if (!ctx.mailOn) return { result: "ok", text: MAIL_LINES.off };
    const o = await readMailOutcome(ctx.deps.db);
    if (o === null) return { result: "ok", text: MAIL_LINES.none };
    if (o.failedInARow >= 3 && o.lastFailedAt !== null) return { result: "failed", text: MAIL_LINES.failing(o.failedInARow, o.lastFailedAt) };
    return { result: "ok", text: o.lastOkAt === null ? MAIL_LINES.none : MAIL_LINES.ok(o.lastOkAt) };
  },
};

/** The checks of round 1 that run before the mails; the sign-up digest is the monitor's own (src/monitor.ts). */
export const ROUND_ONE_CHECKS: readonly Check[] = [safetyCopyCheck, restoreTestCheck, timerJobsCheck, outgoingMailCheck];
