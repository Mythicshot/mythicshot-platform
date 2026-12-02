// The monitor (src/monitor.ts), on both targets: the checks of round 1, the stored results and
// their history, the mail rules, the digest, overlapping and late runs, flapping, a store that
// fails, and a hostile status file. Every test runs on an injected clock; the made-up addresses
// are example.test ones.
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { auditStatement } from "../src/audit.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { jobEndedStatement, jobRanStatement } from "../src/job-runs.ts";
import { PROOF_QUIET_MS, mailOutcomeStatement, recordingMailer } from "../src/mail-record.ts";
import { FLIPS_PER_DAY, LOCK_MS, LOCK_SKEW_MS, OVER_HOLD_MS, monitorLines, monitorWithinBudget, runMonitor, underRunLock, type AlertGroup, type Check, type MonitorOptions } from "../src/monitor.ts";
import { MARKER_KEY, STATUS_KEY, STATUS_MAX_BYTES, forgetSafetyCopy, parseSafetyStatus, restoreTestCheck, safetyCopyCheck, timerJobsCheck } from "../src/monitor-checks.ts";
import { planName } from "../src/monitor-digest.ts";
import type { Db, Deps } from "../src/ports.ts";
import { scheduledParts, type ScheduledOptions } from "../src/scheduled.ts";

/**
 * The monitor and the sweeps as the Worker's tick runs them (Plan 7c): each on a tick, and so on a
 * meter, of its own (src/scheduled.ts, scheduledParts). Answers the most calls one of them made, and
 * the most the harness counted for one of them.
 */
async function eachOnItsOwnTick(deps: Deps, counted: () => number, opts: ScheduledOptions, log: (l: string) => void, error: (l: string) => void): Promise<{ calls: number; counted: number }> {
  let calls = 0;
  let most = 0;
  for (const part of ["monitor", "billing", "storage", "direct"] as const) {
    const before = counted();
    const parts = scheduledParts(deps, opts, log, error);
    await parts[part]();
    calls = Math.max(calls, parts.calls());
    most = Math.max(most, counted() - before);
  }
  return { calls, counted: most };
}
import { workspaceStatements } from "../src/workspaces.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = "ops@example.test";
/** A Monday, 00:00 UTC. */
const MONDAY = Date.parse("2026-11-23T00:00:00Z");
const BILLING = { apiKey: "rk_test_x", webhookSecret: "whsec_x", priceId: "price_x", publishableKey: "pk_test_x" };

/** The two safety copy checks alone, so the other checks' alarms (a gap in the test's runs) stay out of these tests. */
const SAFETY: readonly Check[] = [safetyCopyCheck, restoreTestCheck];
const NEEDS_LOOK = "Mythicshot safety copy: needs a look";
const BACK = "Mythicshot safety copy: back to normal";

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);

type SideOpts = { day?: string; step?: string; at?: number; error?: string | null; lastPassedDay?: string | null };
type StatusOpts = { at: number; outcome?: string; held?: string[]; suspicious?: Record<string, unknown>[]; failedRunsInARow?: number; priv?: SideOpts | null; pub?: SideOpts | null; copies?: [number | null, number | null] };

/** A status file as the safety copy writes it: both sides passed today by default. */
function status(o: StatusOpts): Record<string, unknown> {
  const side = (s: SideOpts | null = {}) => {
    if (s === null) return null;
    const out: Record<string, unknown> = { day: s.day ?? day(o.at), step: s.step ?? "passed", at: iso(s.at ?? o.at), lastPassedDay: s.lastPassedDay === undefined ? (s.step === undefined || s.step === "passed" ? (s.day ?? day(o.at)) : null) : s.lastPassedDay };
    if (s.error !== undefined) out.error = s.error;
    return out;
  };
  return {
    v: 1,
    at: iso(o.at),
    run: { outcome: o.outcome ?? "ran", finished: true, failed: 0, failedRunsInARow: o.failedRunsInARow ?? 0, held: o.held ?? [], suspicious: o.suspicious ?? [], copies: { private: o.copies === undefined ? 120 : o.copies[0], public: o.copies === undefined ? 45 : o.copies[1] } },
    tests: { private: side(o.priv), public: side(o.pub) },
  };
}

/** Deps on a clock the test moves, with the fake mailer (or none), and a run helper. */
async function setup(opts: { mail?: boolean; billing?: boolean; checks?: readonly Check[] } = {}) {
  const made = await makeDeps(opts.billing === true ? { billing: BILLING } : {}, { mail: opts.mail });
  let t = MONDAY + 9 * HOUR;
  const deps: Deps = { ...made.deps, now: () => t };
  const run = (o: Partial<MonitorOptions> = {}) => runMonitor(deps, { operatorTo: OPS, store: "r2", ...(opts.checks === undefined ? {} : { checks: opts.checks }), ...o });
  const putStatus = async (body: unknown) => {
    const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
    await deps.drafts.put(STATUS_KEY, bytes, { contentType: "application/json" });
  };
  const result = async (name: string) => deps.db.first<{ result: string; text: string; level: string }>("SELECT result, text, level FROM monitor_check WHERE name = ?", [name]);
  return {
    ...made,
    deps,
    run,
    putStatus,
    result,
    at: (ms: number) => void (t = ms),
    tick: (ms: number) => void (t += ms),
    now: () => t,
    sent: () => made.mail.sent.map((m) => ({ to: m.to, subject: m.subject, text: m.text })),
    subjects: () => made.mail.sent.map((m) => m.subject),
  };
}

/** A check the test sets to fail or pass, in a group of its own, with plain test words. */
function switchable(name = "switch") {
  let failing = false;
  const check: Check = { name, level: "urgent", intervalMs: HOUR, run: async () => (failing ? { result: "failed", text: "it is down" } : { result: "ok", text: "it is up" }) };
  const group: AlertGroup = { title: "switch", needsLook: (line) => ({ subject: "down", text: line + "\n" }), back: (on) => ({ subject: "up", text: `since ${day(on)}\n` }) };
  return { check, groups: { [name]: group }, set: (v: boolean) => void (failing = v) };
}

describe("the monitor's core", () => {
  it("on the disk store, with nothing set up, records every check and mails nothing", async () => {
    const m = await setup();
    const s = await m.run({ store: "disk" });
    expect(s.alreadyRunning).toBe(false);
    expect(s.results.map((r) => [r.name, r.level, r.result])).toEqual([
      ["safety-copy", "urgent", "ok"],
      ["restore-test", "urgent", "ok"],
      ["timer-jobs", "urgent", "ok"],
      ["outgoing-mail", "urgent", "ok"],
      ["billing-prices", "urgent", "ok"],
      ["kept-past-time", "urgent", "ok"],
      ["monitor", "urgent", "ok"],
      ["sign-up-digest", "info", "ok"],
    ]);
    expect((await m.result("safety-copy"))?.text).toBe("not set up");
    expect((await m.result("monitor"))?.text).toBe("the monitor ran in full");
    expect(m.sent()).toEqual([]);
    expect((await m.deps.db.all("SELECT name FROM monitor_history")).length).toBe(8);
    expect(await m.deps.db.first("SELECT last_ran_at, last_ended_at FROM job_run WHERE job = 'monitor'")).toEqual({ last_ran_at: m.now(), last_ended_at: m.now() });
    expect(monitorLines(s)[0]).toBe("Monitor run done.");
  });

  it("on R2 without a status file or an install marker, ever, the safety checks are 'not set up' and never mail", async () => {
    const m = await setup();
    for (let i = 0; i < 30; i++) {
      await m.run();
      m.tick(HOUR);
    }
    expect((await m.result("safety-copy"))?.text).toBe("not set up");
    expect(m.sent()).toEqual([]);
  });

  it("writes a row of history when a result changes, else at most one an hour, and deletes history older than 30 days", async () => {
    const m = await setup();
    await m.run({ store: "disk" });
    m.tick(10 * 60_000);
    await m.run({ store: "disk" });
    const n = async () => (await m.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM monitor_history WHERE name = 'timer-jobs'"))!.n;
    expect(await n()).toBe(1);
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect(await n()).toBe(2);
    await m.deps.db.run("INSERT INTO monitor_history (name, result, text, at) VALUES ('timer-jobs', 'ok', 'old', ?)", [m.now() - 31 * DAY]);
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect(await m.deps.db.first("SELECT 1 AS x FROM monitor_history WHERE text = 'old'")).toBeNull();
  });

  it("is safe to run twice at once: one run works, the other does nothing, and a mail goes out once", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const [a, b] = await Promise.all([m.run(), m.run()]);
    expect([a.alreadyRunning, b.alreadyRunning].sort()).toEqual([false, true]);
    expect(monitorLines(a.alreadyRunning ? a : b)).toEqual(["The monitor is already running. Nothing was done."]);
    expect(m.subjects()).toEqual([NEEDS_LOOK]);
    m.tick(HOUR);
    expect((await m.run()).alreadyRunning).toBe(false);
  });

  it("a lock left by a run that stopped is taken again once it has expired", async () => {
    const m = await setup();
    await m.deps.db.run("INSERT INTO monitor_note (key, value, at) VALUES ('lock', 'abc', ?)", [m.now() + LOCK_MS]);
    expect((await m.run()).alreadyRunning).toBe(true);
    m.tick(LOCK_MS);
    expect((await m.run()).alreadyRunning).toBe(false);
  });

  it("without an operator address, or with mail off, records every result and sends nothing", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const s = await m.run({ operatorTo: null });
    expect(s.mail).toBe("no_address");
    expect((await m.result("safety-copy"))?.result).toBe("failed");
    expect((await m.result("sign-up-digest"))?.text).toBe("no operator address is set, so no digest is sent");
    expect(m.sent()).toEqual([]);
    expect(monitorLines(s)).toContain("No operator address is set (OPERATOR_MAIL_TO), so no monitor mail was sent.");
    m.tick(HOUR);
    await m.run();
    expect(m.sent()).toHaveLength(1);

    const off = await setup({ mail: false });
    const s2 = await off.run();
    expect(s2.mail).toBe("off");
    expect((await off.result("outgoing-mail"))?.text).toBe("mail is off");
    expect(monitorLines(s2)).toContain("Mail is off, so no monitor mail was sent.");
  });

  it("no line of what it says or stores holds the operator's address", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const s = await m.run();
    expect(m.sent()[0].to).toBe(OPS);
    expect(monitorLines(s).join("\n")).not.toContain("example.test");
    for (const table of ["monitor_check", "monitor_history", "monitor_alert", "monitor_mail", "monitor_note", "job_run", "mail_outcome"]) {
      expect(JSON.stringify(await m.deps.db.all(`SELECT * FROM ${table}`)), table).not.toContain("ops@");
    }
  });

  it("a check that cannot report keeps its last result, and counts as failed once it is older than twice its interval", async () => {
    const m = await setup();
    let broken = false;
    const flaky: Check = { name: "flaky", level: "urgent", intervalMs: HOUR, run: async () => {
      if (broken) throw new Error("x");
      return { result: "ok", text: "fine" };
    } };
    await m.run({ checks: [flaky] });
    broken = true;
    m.tick(HOUR);
    const s = await m.run({ checks: [flaky] });
    expect(s.silent).toEqual(["flaky"]);
    expect(await m.result("flaky")).toEqual({ result: "ok", text: "fine", level: "urgent" });
    m.tick(HOUR + 1);
    await m.run({ checks: [flaky] });
    expect(await m.result("flaky")).toEqual({ result: "failed", text: "The monitor could not run its flaky check since 23 Nov 2026 09:00 UTC.", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot flaky: needs a look", text: "The monitor could not run its flaky check since 23 Nov 2026 09:00 UTC.\n" }]);
  });

  it("a store that fails is the monitor's own urgent failure, stored on its own and mailed; then back to normal", async () => {
    const m = await setup();
    // A check whose name the table refuses makes the whole batch of results fail.
    const bad: Check = { name: "Bad Name", level: "info", intervalMs: HOUR, run: async () => ({ result: "ok", text: "x" }) };
    const s = await m.run({ checks: [bad] });
    expect(s.errors).toContain("store");
    expect(await m.result("monitor")).toEqual({ result: "failed", text: "The monitor could not store its results.", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot monitor: needs a look", text: "The monitor could not store its results.\n" }]);
    expect(monitorLines(s)).toContain("Part of the run stopped on an unexpected error; the next run says so.");
    // Its end is not noted.
    expect(await m.deps.db.first("SELECT last_ended_at FROM job_run WHERE job = 'monitor'")).toEqual({ last_ended_at: null });
    // The next run says the run before stopped part-way; two clean runs later it is over.
    m.tick(HOUR);
    await m.run({ checks: [] });
    expect((await m.result("monitor"))?.text).toBe("The monitor stopped part of its last run on an unexpected error.");
    for (let i = 0; i < 2; i++) {
      m.tick(HOUR);
      await m.run({ checks: [] });
    }
    expect((await m.result("monitor"))?.result).toBe("ok");
    // The second problem (a run that stopped part-way) is a new one, mailed at once; then over.
    expect(m.subjects()).toEqual(["Mythicshot monitor: needs a look", "Mythicshot monitor: needs a look", "Mythicshot monitor: back to normal"]);
    expect(m.sent()[1].text).toBe("The monitor stopped part of its last run on an unexpected error.\n");
  });

  it("a database that refuses every write still gets exactly one mail to the operator, unrecorded, and the run throws", async () => {
    const m = await setup({ checks: [] });
    const refuse = async () => {
      throw new Error("attempt to write a readonly database");
    };
    const db: Db = { all: (q, p) => m.deps.db.all(q, p), first: (q, p) => m.deps.db.first(q, p), run: refuse, batch: refuse };
    const deps: Deps = { ...m.deps, db };
    let gateAsked = 0;
    let open = true;
    const gate = async () => {
      gateAsked += 1;
      const was = open;
      open = false;
      return was;
    };
    await expect(runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [], unrecordedGate: gate })).rejects.toThrow(/readonly/);
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot monitor: needs a look", text: "The monitor could not store its results.\n" }]);
    // The next run within the gate's hour: nothing more.
    m.tick(HOUR / 2);
    await expect(runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [], unrecordedGate: gate })).rejects.toThrow();
    expect(m.sent()).toHaveLength(1);
    expect(gateAsked).toBe(2);
    // Without a gate (the Worker): once per run.
    await expect(runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [] })).rejects.toThrow();
    expect(m.sent()).toHaveLength(2);
    // Without an address: nothing.
    await expect(runMonitor(deps, { operatorTo: null, store: "disk", checks: [] })).rejects.toThrow();
    expect(m.sent()).toHaveLength(2);
  });

  it("the run lock: a fresh lock survives a clock a second behind, and two runs interleaved take it once", async () => {
    const m = await setup();
    const { takeLock } = await import("../src/monitor.ts");
    expect(await takeLock(m.deps, m.now())).not.toBeNull();
    // Another run whose clock is a second behind: the fresh lock is not taken over.
    expect(await takeLock(m.deps, m.now() - 1000)).toBeNull();
    // Nor by one ten minutes behind, within the margin.
    expect(await takeLock(m.deps, m.now() - LOCK_SKEW_MS + 1000)).toBeNull();
    await m.deps.db.run("DELETE FROM monitor_note WHERE key = 'lock'");
    const both = await Promise.all([takeLock(m.deps, m.now()), takeLock(m.deps, m.now() + 500)]);
    expect(both.filter((t) => t !== null)).toHaveLength(1);
  });

  it("a database busy on the lock: silent while the count says so, an alarm once it says so, the count reset by a run that gets the lock", async () => {
    const m = await setup({ checks: [] });
    let locked = true;
    const maybeBusy = async <T>(go: () => Promise<T>): Promise<T> => {
      if (locked) throw new Error("database is locked");
      return go();
    };
    const deps: Deps = { ...m.deps, db: { all: (q, p) => m.deps.db.all(q, p), first: (q, p) => m.deps.db.first(q, p), run: (q, p) => maybeBusy(() => m.deps.db.run(q, p)), batch: (b) => maybeBusy(() => m.deps.db.batch(b)) } };
    // A counter as the Node command keeps one: the third busy run in a row alarms.
    let n = 0;
    let resets = 0;
    const busyRuns = { busy: async () => ++n >= 3, reset: async () => void ((n = 0), (resets += 1)) };
    for (let i = 0; i < 2; i++) {
      expect((await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [], busyRuns })).alreadyRunning).toBe(true);
      m.tick(HOUR);
    }
    expect(m.sent()).toEqual([]);
    await expect(runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [], busyRuns })).rejects.toThrow(/database is locked/);
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot monitor: needs a look", text: "The monitor could not store its results.\n" }]);
    // The database free again: the run gets the lock and the count starts over.
    locked = false;
    m.tick(HOUR);
    await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [], busyRuns });
    expect([n, resets]).toEqual([0, 1]);
    // Without a counter (the Worker, which has nowhere to keep one): a busy database alarms at once.
    locked = true;
    m.tick(HOUR);
    const before = m.sent().length;
    await expect(runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [] })).rejects.toThrow(/database is locked/);
    expect(m.sent().length).toBe(before + 1);
  });

  it("the run lock: work under it waits for no run, a lock set ahead of the clock (a clock set back) is taken over", async () => {
    const m = await setup();
    await m.deps.db.run("INSERT INTO monitor_note (key, value, at) VALUES ('lock', 'other', ?)", [m.now() + LOCK_MS - 1]);
    expect(await underRunLock(m.deps, m.now(), async () => "done")).toBeNull();
    // A lock that would run out far later than any run's: a clock set back since it was taken.
    await m.deps.db.run("UPDATE monitor_note SET at = ? WHERE key = 'lock'", [m.now() + LOCK_MS + LOCK_SKEW_MS + 1]);
    expect(await underRunLock(m.deps, m.now(), async () => "done")).toBe("done");
    expect(await m.deps.db.first("SELECT 1 AS x FROM monitor_note WHERE key = 'lock'")).toBeNull();
    // Forgetting the safety copy while a run holds the lock changes nothing.
    await m.deps.db.run("INSERT INTO monitor_note (key, value, at) VALUES ('lock', 'other', ?), ('safety:seen', '1', 1)", [m.now() + LOCK_MS]);
    expect(await underRunLock(m.deps, m.now(), () => forgetSafetyCopy(m.deps.db))).toBeNull();
    expect(await m.deps.db.first("SELECT 1 AS x FROM monitor_note WHERE key = 'safety:seen'")).toEqual({ x: 1 });
  });

  it("a time at or before 1970 in the status file never reaches the database: the file cannot be read, and the monitor goes on", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    for (const at of ["1969-12-31T23:59:59Z", "1970-01-01T00:00:00Z", "0000-01-01T00:00:00Z", "2019-12-31T23:59:59Z"]) {
      const bytes = new TextEncoder().encode(JSON.stringify({ ...status({ at: m.now() }), at }));
      expect(parseSafetyStatus(bytes, m.now()), at).toBeNull();
      const side = { ...status({ at: m.now() }) } as { tests: Record<string, Record<string, unknown>> };
      side.tests = { ...side.tests, public: { ...side.tests.public, at } };
      expect(parseSafetyStatus(new TextEncoder().encode(JSON.stringify(side)), m.now()), `test at ${at}`).toBeNull();
      const days = { ...status({ at: m.now() }) } as { tests: Record<string, Record<string, unknown>> };
      days.tests = { ...days.tests, public: { ...days.tests.public, lastPassedDay: at.slice(0, 10) } };
      expect(parseSafetyStatus(new TextEncoder().encode(JSON.stringify(days)), m.now()), `day ${at}`).toBeNull();
    }
    for (let i = 0; i < 2; i++) {
      m.tick(HOUR);
      await m.putStatus({ ...status({ at: m.now() }), at: "1970-01-01T00:00:00Z" });
      const s = await m.run();
      expect(s.errors).toEqual([]);
    }
    expect(await m.result("safety-copy")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    expect(await m.result("monitor")).toEqual({ result: "ok", text: "the monitor ran in full", level: "urgent" });
  });
});

describe("urgent mails", () => {
  it("a group with a silent end (billing-prices) mails its failure once, and its end not at all", async () => {
    const m = await setup();
    const sw = switchable();
    const groups = { [sw.check.name]: { ...sw.groups[sw.check.name], silentEnd: true } };
    const run = () => m.run({ checks: [sw.check], groups });
    await run();
    sw.set(true);
    m.tick(HOUR);
    await run();
    expect(m.subjects()).toEqual(["down"]);
    sw.set(false);
    for (let i = 0; i < 5; i++) {
      m.tick(HOUR);
      await run();
    }
    expect(m.subjects()).toEqual(["down"]);
    // A new failure later is a new incident, mailed at once.
    sw.set(true);
    m.tick(HOUR);
    await run();
    expect(m.subjects()).toEqual(["down", "down"]);
  });

  it("mails a failure at once, again at most once per 24 hours while it lasts, and once when it is over (after two passing runs)", async () => {
    const m = await setup();
    const sw = switchable();
    const run = () => m.run({ checks: [sw.check], groups: sw.groups });
    await run();
    sw.set(true);
    m.tick(HOUR);
    await run();
    expect(m.subjects()).toEqual(["down"]);
    for (let i = 0; i < 23; i++) {
      m.tick(HOUR);
      await run();
    }
    expect(m.sent()).toHaveLength(1);
    m.tick(HOUR);
    await run();
    expect(m.subjects()).toEqual(["down", "down"]);
    sw.set(false);
    m.tick(HOUR);
    await run();
    expect(m.sent()).toHaveLength(2);
    m.tick(HOUR);
    await run();
    m.tick(HOUR);
    await run();
    expect(m.sent().map((x) => [x.subject, x.text])).toEqual([
      ["down", "it is down\n"],
      ["down", "it is down\n"],
      ["up", "since 2026-11-23\n"],
    ]);
    // Failing again long after: a new incident, mailed at once.
    m.tick(7 * HOUR);
    sw.set(true);
    await run();
    expect(m.sent()).toHaveLength(4);
  });

  it("a failure after 'back to normal' is mailed at once, and every end gets its own mail", async () => {
    const m = await setup();
    const sw = switchable();
    const run = async (failing: boolean) => {
      sw.set(failing);
      await m.run({ checks: [sw.check], groups: sw.groups });
      m.tick(HOUR);
    };
    await run(true);
    await run(false);
    await run(false);
    expect(m.subjects()).toEqual(["down", "up"]);
    // Fails again an hour later and stays failed: mailed at the very run it fails.
    await run(true);
    expect(m.subjects()).toEqual(["down", "up", "down"]);
    for (let i = 0; i < 3; i++) await run(true);
    expect(m.subjects()).toHaveLength(3);
    // Over again: its own mail.
    await run(false);
    await run(false);
    expect(m.subjects()).toEqual(["down", "up", "down", "up"]);
    expect(await m.deps.db.all<{ key: string }>("SELECT key FROM monitor_mail WHERE key LIKE 'over:%' AND sent_at IS NOT NULL")).toHaveLength(2);
  });

  it("flapping is bounded without ever holding a failure: failures are told at once, back to normal waits OVER_HOLD_MS, the last mail matches", async () => {
    for (const final of [true, false]) {
      const m = await setup();
      const sw = switchable();
      const last = () => m.subjects()[m.subjects().length - 1];
      const run = async (failing: boolean) => {
        sw.set(failing);
        await m.run({ checks: [sw.check], groups: sw.groups });
        // A failure is never held: after every failing run the operator's last mail says it is down.
        if (failing) expect(last(), `failing at ${iso(m.now())}`).toBe("down");
        m.tick(HOUR);
      };
      // A day and a half of failing and passing every other hour.
      for (let i = 0; i < 18; i++) {
        await run(true);
        await run(false);
      }
      // Bounded: after FLIPS_PER_DAY changes the operator stays told "down", and the hourly failures send nothing more.
      expect(m.sent().length).toBeLessThanOrEqual(FLIPS_PER_DAY + 2);
      // It settles: passing, "back to normal" once the group has passed for OVER_HOLD_MS; failing, nothing but the daily reminder.
      for (let i = 0; i < 30; i++) await run(final);
      expect(last(), `settled ${final ? "failing" : "passing"}`).toBe(final ? "down" : "up");
      const n = m.sent().length;
      for (let i = 0; i < 10; i++) await run(final);
      if (final) expect(m.subjects().slice(n).every((x) => x === "down")).toBe(true);
      else expect(m.sent()).toHaveLength(n);
    }
    expect(OVER_HOLD_MS).toBe(6 * HOUR);
  });

  it("a mail's claim key names the problems it is about, not its place in the list", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), outcome: "misconfigured" }));
    await m.run();
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now(), outcome: "misconfigured", pub: { step: "failed", error: "the copy differs from the test file", lastPassedDay: "2026-11-21" } }));
    await m.run();
    const keys = (await m.deps.db.all<{ key: string }>("SELECT key FROM monitor_mail WHERE key LIKE 'alert:%' AND sent_at IS NOT NULL ORDER BY claimed_at, key")).map((r) => r.key);
    expect(keys).toHaveLength(3);
    for (const k of keys) expect(k).toMatch(/^alert:safety:\d+:\d+:[0-9a-f]{8}$/);
    // The "needs a look" mail about the refusal has the same code both times; mail 1 about the failed test has its own.
    const code = (k: string) => k.split(":")[4];
    const [first, ...second] = keys;
    expect(second.map(code)).toContain(code(first));
    expect(new Set(second.map(code)).size).toBe(2);
  });

  it("a new problem in a group already mailed is mailed at once, and every mail names every open problem", async () => {
    const m = await setup({ billing: true, checks: [timerJobsCheck] });
    await m.run();
    // The storage sweep ends every time; the billing sweep does not run for two days.
    const ran = async (job: "billing-sweep" | "storage-sweep") => {
      for (const st of [jobRanStatement(job, m.now()), jobEndedStatement(job, m.now())]) await m.deps.db.run(st.sql, st.params);
    };
    for (let h = 0; h < 49; h++) {
      if (h % 12 === 0) await ran("storage-sweep");
      m.tick(HOUR);
      await m.run();
    }
    expect(m.sent()).toHaveLength(1);
    expect(m.sent()[0].text).toBe("The billing sweep has not run since the monitor began watching it on 23 Nov 2026 09:00 UTC.\n");
    // An hour later the monitor's own runs leave a gap: a new problem, mailed at once, naming both.
    m.tick(3 * HOUR);
    await m.run();
    expect(m.sent()).toHaveLength(2);
    expect(m.sent()[1].text).toMatch(/^The billing sweep has not run since .* The monitor did not run from .*\n$/);
  });

  it("a restore test already mailed, then the copy program refusing to run or not reporting: mailed at once, with every open problem", async () => {
    for (const second of ["misconfigured", "not reporting"] as const) {
      const m = await setup({ checks: SAFETY });
      const failedTest = { pub: { step: "failed", error: "the copy differs from the test file", lastPassedDay: "2026-11-21" } };
      await m.putStatus(status({ at: m.now(), ...failedTest }));
      await m.run();
      expect(m.subjects()).toEqual(["Mythicshot safety copy: restore test FAILED"]);
      m.tick(HOUR);
      if (second === "misconfigured") await m.putStatus(status({ at: m.now(), outcome: "misconfigured", ...failedTest }));
      else m.tick(6 * HOUR);
      await m.run();
      // Mail 1 again for the open test, and the needs-a-look mail with the new problem.
      expect(m.subjects().slice(1).sort(), second).toEqual([NEEDS_LOOK, "Mythicshot safety copy: restore test FAILED"].sort());
      const look = m.sent().find((x, i) => i > 0 && x.subject === NEEDS_LOOK)!;
      expect(look.text, second).toBe(
        second === "misconfigured" ? "The copy program is refusing to run because one of its storage settings does not match its setup.\n" : "The copy program has not reported for 6 hours. Its last run was 23 Nov 2026 09:00 UTC.\n",
      );
    }
  });

  it("a failed send is recorded and tried at the next run, never thrown; an incident whose every mail failed ends with one 'was down' mail", async () => {
    const m = await setup();
    const sw = switchable();
    const run = () => m.run({ checks: [sw.check], groups: sw.groups });
    sw.set(true);
    m.mail.failNext();
    const s = await run();
    expect(s.mailsFailed).toBe(1);
    expect(await m.deps.db.first("SELECT failures, sent_at, claimed_at FROM monitor_mail")).toEqual({ failures: 1, sent_at: null, claimed_at: null });
    m.mail.failNext();
    m.tick(HOUR);
    await run();
    expect(m.sent()).toEqual([]);
    sw.set(false);
    for (let i = 0; i < 2; i++) {
      m.tick(HOUR);
      await run();
    }
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot switch: was down",
        text: "A problem began on 23 Nov 2026 09:00 UTC and was over by 23 Nov 2026 12:00 UTC. No mail could be sent while it lasted.\nit is down\n",
      },
    ]);
    // An incident never mailed because no address was set ends with no mail either.
    const q = await setup();
    const sw2 = switchable();
    sw2.set(true);
    await q.run({ checks: [sw2.check], groups: sw2.groups, operatorTo: null });
    sw2.set(false);
    for (let i = 0; i < 3; i++) {
      q.tick(HOUR);
      await q.run({ checks: [sw2.check], groups: sw2.groups });
    }
    expect(q.sent()).toEqual([]);
  });

  it("a failure mail whose record was cut off after the mail server's yes is sent again at most once, an hour later", async () => {
    const m = await setup();
    const sw = switchable();
    let cut = true;
    const db: Db = {
      ...m.deps.db,
      all: (sql, p) => m.deps.db.all(sql, p),
      first: (sql, p) => m.deps.db.first(sql, p),
      run: (sql, p) => m.deps.db.run(sql, p),
      batch: async (stmts) => {
        if (cut && stmts[0]?.sql.startsWith("UPDATE monitor_mail SET sent_at")) {
          cut = false;
          throw new Error("the process stopped");
        }
        return m.deps.db.batch(stmts);
      },
    };
    const deps: Deps = { ...m.deps, db };
    sw.set(true);
    const first = await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [sw.check], groups: sw.groups });
    expect(first.errors).toContain("alert:switch");
    const downs = () => m.subjects().filter((x) => x === "down").length;
    expect(downs()).toBe(1);
    m.tick(30 * 60_000);
    await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [sw.check], groups: sw.groups });
    expect(downs()).toBe(1);
    // The run that stopped part-way is the monitor's own failure, mailed as such.
    expect(m.subjects()).toContain("Mythicshot monitor: needs a look");
    m.tick(31 * 60_000);
    await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [sw.check], groups: sw.groups });
    expect(downs()).toBe(2);
    for (let i = 0; i < 5; i++) {
      m.tick(HOUR);
      await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [sw.check], groups: sw.groups });
    }
    expect(downs()).toBe(2);
  });
});

describe("the safety copy checks", () => {
  it("a fresh, healthy status file: both ok, nothing mailed", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() - HOUR }));
    await m.run();
    expect(await m.result("safety-copy")).toEqual({ result: "ok", text: "the copy program reported at 23 Nov 2026 08:00 UTC", level: "urgent" });
    expect(await m.result("restore-test")).toEqual({ result: "ok", text: "the last restore test passed on 23 Nov 2026", level: "urgent" });
    expect(m.sent()).toEqual([]);
  });

  it("not reported for 6 hours: mail 2 at once in the approved words; back with today's tests passed: mail 3 once, after two passing runs", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() - HOUR }));
    await m.run();
    m.tick(6 * HOUR);
    await m.run();
    expect(m.sent()).toEqual([{ to: OPS, subject: NEEDS_LOOK, text: "The copy program has not reported for 6 hours. Its last run was 23 Nov 2026 08:00 UTC.\n" }]);
    for (let i = 0; i < 3; i++) {
      m.tick(HOUR);
      await m.putStatus(status({ at: m.now() - 60_000 }));
      await m.run();
    }
    expect(m.sent()[1]).toEqual({ to: OPS, subject: BACK, text: "The problem reported on 23 Nov 2026 is over. Today's restore test passed on both sides.\n" });
    expect(m.sent()).toHaveLength(2);
  });

  it("back to normal waits for today's restore test on both sides", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), suspicious: [{ side: "public", why: "empty-live-listing" }] }));
    await m.run();
    expect(m.sent()[0].text).toBe("The copy program found something suspicious and is waiting for a look: public side: an empty listing where files were expected.\n");
    m.at(MONDAY + DAY + HOUR);
    const tuesday = day(m.now());
    for (let i = 0; i < 3; i++) {
      await m.putStatus(status({ at: m.now(), priv: { day: tuesday, step: "planted", lastPassedDay: day(MONDAY) }, pub: { day: tuesday, step: "copied", lastPassedDay: day(MONDAY) } }));
      await m.run();
      m.tick(HOUR);
    }
    expect(m.sent()).toHaveLength(1);
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    expect(m.subjects()).toEqual([NEEDS_LOOK, BACK]);
  });

  it("each rule of the safety copy check fails it with its own line", async () => {
    const cases: [Partial<StatusOpts>, string][] = [
      [{ outcome: "misconfigured" }, "The copy program is refusing to run because one of its storage settings does not match its setup."],
      [{ outcome: "error" }, "The copy program's last run ended with an error."],
      [
        { suspicious: [{ side: "public", why: "empty-live-listing" }, { why: "fresh-state" }, { side: "private", why: "side-object-missing" }] },
        "The copy program found something suspicious and is waiting for a look: public side: an empty listing where files were expected; its saved position was lost; private side: its record for a side is missing.",
      ],
      [{ suspicious: [{ why: "<b>new-code</b>" }] }, "The copy program found something suspicious and is waiting for a look: something it did not expect."],
      [{ failedRunsInARow: 3 }, "The copy program's last 3 runs failed."],
    ];
    for (const [o, line] of cases) {
      const m = await setup({ checks: SAFETY });
      await m.putStatus(status({ at: m.now(), ...o }));
      await m.run();
      expect(await m.result("safety-copy"), line).toEqual({ result: "failed", text: line, level: "urgent" });
      expect(m.sent(), line).toEqual([{ to: OPS, subject: NEEDS_LOOK, text: line + "\n" }]);
    }
    // A held side is no failure and no mail any more (the owner's decision of 2026-12-01): a warning.
    for (const o of [{ held: ["private", "public"] }, { held: ["private"], suspicious: [{ side: "private", why: "held", since: "2026-11-20", count: 12 }] }] as Partial<StatusOpts>[]) {
      const h = await setup({ checks: SAFETY });
      await h.putStatus(status({ at: h.now(), ...o }));
      await h.run();
      expect((await h.result("safety-copy"))?.result).toBe("warning");
      expect(h.sent()).toEqual([]);
    }
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), failedRunsInARow: 2, outcome: "busy" }));
    await m.run();
    expect((await m.result("safety-copy"))?.result).toBe("ok");
  });

  it("a copy program that refuses to run, its count of bad runs growing: one 'needs a look' mail with the refusal's line, not one per run", async () => {
    const m = await setup({ checks: SAFETY });
    const line = "The copy program is refusing to run because one of its storage settings does not match its setup.";
    for (let n = 1; n <= 5; n++) {
      await m.putStatus(status({ at: m.now(), outcome: "misconfigured", failedRunsInARow: n }));
      await m.run();
      expect(await m.result("safety-copy"), `run ${n}`).toEqual({ result: "failed", text: line, level: "urgent" });
      m.tick(HOUR);
    }
    expect(m.sent()).toEqual([{ to: OPS, subject: NEEDS_LOOK, text: line + "\n" }]);
  });

  it("a failed restore test: mail 1 in the approved words; both sides in one mail; a second side failing later is a new mail at once", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), pub: { step: "failed", error: "the copy differs from the test file", lastPassedDay: "2026-11-21" } }));
    await m.run();
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot safety copy: restore test FAILED",
        text: [
          "The daily restore test failed on 23 Nov 2026.",
          "Side: public",
          "Step: after copying it",
          "What happened: the copy differs from the test file",
          "Last test that passed: 21 Nov 2026",
          "The copy program last ran: 23 Nov 2026 09:00 UTC",
          "",
        ].join("\n"),
      },
    ]);
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "The daily restore test failed on 23 Nov 2026.", level: "urgent" });
    // An hour later the private side fails too: a mail at once naming both.
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now(), priv: { step: "failed", lastPassedDay: null }, pub: { step: "failed", error: "<b>a reason the Worker never writes</b>", lastPassedDay: "2026-11-21" } }));
    await m.run();
    expect(m.sent()).toHaveLength(2);
    expect(m.sent()[1].text).toBe(
      [
        "The daily restore test failed on 23 Nov 2026.",
        "Side: private",
        "Step: not known",
        "What happened: the copy program gave no reason",
        "Last test that passed: never",
        "Side: public",
        "Step: not known",
        "What happened: the copy program gave a reason the monitor does not know",
        "Last test that passed: 21 Nov 2026",
        "The copy program last ran: 23 Nov 2026 10:00 UTC",
        "",
      ].join("\n"),
    );
    // The same two sides an hour later: nothing new.
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now(), priv: { step: "failed", lastPassedDay: null }, pub: { step: "failed", error: "<b>a reason the Worker never writes</b>", lastPassedDay: "2026-11-21" } }));
    await m.run();
    expect(m.sent()).toHaveLength(2);
  });

  it("the Worker's reasons for a failed test in fixed words; anything else never relayed", async () => {
    const { testFailureWords } = await import("../src/monitor-mail.ts");
    expect(testFailureWords("not passed within 6 hours, at step copied: could not read the copy back")).toEqual({ step: "after copying it", error: "not passed within 6 hours, at step copied: could not read the copy back" });
    expect(testFailureWords("not passed within 6 hours, at step planted")).toEqual({ step: "after planting the test file", error: "not passed within 6 hours, at step planted" });
    expect(testFailureWords("not passed within 6 hours, at step copied: my own text")).toEqual({ step: "not known", error: "the copy program gave a reason the monitor does not know" });
    expect(testFailureWords("the restore was answered failed")).toEqual({ step: "while bringing it back", error: "the restore was answered failed" });
    expect(testFailureWords("the restore was answered https://evil.example.test")).toEqual({ step: "not known", error: "the copy program gave a reason the monitor does not know" });
    expect(testFailureWords("not finished before its UTC day ended")).toEqual({ step: "not known", error: "not finished before its UTC day ended" });
    expect(testFailureWords(null)).toEqual({ step: "not known", error: "the copy program gave no reason" });
  });

  it("a side whose last pass is more than 36 hours old fails the restore test, only after 24 healthy hours, said as no pass rather than a failure", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    const passed = m.now();
    // From then on the tests stop passing.
    for (let i = 1; i <= 36; i++) {
      m.tick(HOUR);
      await m.putStatus(status({ at: m.now(), priv: { day: day(m.now()), step: "planted", lastPassedDay: day(passed) }, pub: { day: day(m.now()), step: "planted", lastPassedDay: day(passed) } }));
      await m.run();
    }
    // Exactly 36 hours after the pass the test itself timed: still ok; an hour later, not.
    expect((await m.result("restore-test"))?.result).toBe("ok");
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now(), priv: { day: day(m.now()), step: "planted", lastPassedDay: day(passed) }, pub: { day: day(m.now()), step: "planted", lastPassedDay: day(passed) } }));
    await m.run();
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "No restore test has passed since 23 Nov 2026 09:00 UTC.", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: NEEDS_LOOK, text: "No restore test has passed since 23 Nov 2026 09:00 UTC.\n" }]);
  });

  it("a side with no test recorded (null) is no failure by itself, and is said once the file has been healthy for 24 hours", async () => {
    const m = await setup({ checks: SAFETY });
    for (let i = 0; i < 24; i++) {
      await m.putStatus(status({ at: m.now(), priv: null, copies: [null, 45] }));
      await m.run();
      expect(await m.result("restore-test"), `hour ${i}`).toEqual({ result: "ok", text: "waiting for the first restore test", level: "urgent" });
      m.tick(HOUR);
    }
    await m.putStatus(status({ at: m.now(), priv: null }));
    await m.run();
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "No restore test has passed yet.", level: "urgent" });
  });

  it("a written 'busy' outcome is accepted as healthy, and a side's copies may be null until its first pass", async () => {
    const at = MONDAY + 9 * HOUR;
    const parsed = parseSafetyStatus(new TextEncoder().encode(JSON.stringify(status({ at, outcome: "busy", copies: [null, null], pub: null }))), at);
    expect(parsed?.run.outcome).toBe("busy");
    expect(parsed?.run.copies).toEqual({ private: null, public: null });
    expect(parsed?.tests.public).toBeNull();
  });

  it("one bad read is a warning, not an alarm; the second in a row, or one long after the last good read, is", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    await m.deps.drafts.delete([STATUS_KEY]);
    m.tick(HOUR);
    await m.run();
    expect(await m.result("safety-copy")).toEqual({ result: "warning", text: "the status file could not be read this time; it is read again at the next run", level: "urgent" });
    expect(m.sent()).toEqual([]);
    // Back: no mail; then one bad read again: a warning again.
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    m.tick(HOUR);
    await m.putStatus("garbage");
    await m.run();
    expect((await m.result("safety-copy"))?.result).toBe("warning");
    m.tick(HOUR);
    await m.run();
    expect(await m.result("safety-copy")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: NEEDS_LOOK, text: "the status file could not be read\n" }]);
    // The first bad read 3 hours after the last good one is an alarm at once.
    const n = await setup({ checks: SAFETY });
    await n.putStatus(status({ at: n.now() }));
    await n.run();
    await n.deps.drafts.delete([STATUS_KEY]);
    n.tick(3 * HOUR);
    await n.run();
    expect((await n.result("safety-copy"))?.result).toBe("failed");
  });

  it("never seen, the install marker makes a missing file an alarm after 6 hours; forgetting the safety copy makes it 'not set up' again", async () => {
    const m = await setup({ checks: SAFETY });
    await m.deps.drafts.put(MARKER_KEY, new TextEncoder().encode(`demo-platform safety private ${"a".repeat(32)}\n`), { contentType: "text/plain" });
    await m.run();
    expect((await m.result("safety-copy"))?.text).toBe("set up, waiting for its first report");
    m.tick(6 * HOUR);
    await m.run();
    expect(await m.result("safety-copy")).toEqual({ result: "failed", text: "The copy program has not reported since its setup was found on 23 Nov 2026 09:00 UTC.", level: "urgent" });
    // Retired on purpose: the marker removed, the notes forgotten.
    await m.deps.drafts.delete([MARKER_KEY]);
    expect(await forgetSafetyCopy(m.deps.db)).toBeGreaterThan(0);
    m.tick(HOUR);
    await m.run();
    expect((await m.result("safety-copy"))?.text).toBe("not set up");
    // A marker the safety copy never writes counts for nothing.
    const o = await setup({ checks: SAFETY });
    await o.deps.drafts.put(MARKER_KEY, new TextEncoder().encode("something else\n"), { contentType: "text/plain" });
    o.tick(7 * HOUR);
    await o.run();
    expect((await o.result("safety-copy"))?.text).toBe("not set up");
  });

  it("a hostile status file is 'the status file could not be read', never a crash", async () => {
    const at = MONDAY + 9 * HOUR;
    const good = status({ at });
    const run = good.run as Record<string, unknown>;
    const tests = good.tests as Record<string, unknown>;
    const variants: unknown[] = [
      "",
      "not json",
      "[]",
      "null",
      new Uint8Array([0xff, 0xfe, 0x00]),
      new Uint8Array(STATUS_MAX_BYTES + 1).fill(0x20),
      { ...good, v: 2 },
      { ...good, extra: 1 },
      { ...good, at: "yesterday" },
      { ...good, at: iso(at + 2 * HOUR) },
      { ...good, run: { ...run, outcome: "fine" } },
      { ...good, run: { ...run, held: ["private", "private"] } },
      { ...good, run: { ...run, held: "private" } },
      { ...good, run: { ...run, extra: 1 } },
      { ...good, run: { ...run, failedRunsInARow: -1 } },
      { ...good, run: { ...run, failed: 1.5 } },
      { ...good, run: { ...run, copies: { private: 1 } } },
      { ...good, run: { ...run, copies: { private: null, public: "45" } } },
      { ...good, run: { ...run, suspicious: ["p/abc.png"] } },
      { ...good, run: { ...run, suspicious: [{ side: "both", why: "x" }] } },
      { ...good, run: { ...run, suspicious: [{ why: "" }] } },
      { ...good, run: { ...run, suspicious: [{ why: "​‎" }] } },
      { ...good, run: { ...run, suspicious: [{ why: "x".repeat(201) }] } },
      { ...good, run: { ...run, suspicious: [{ side: "private" }] } },
      { ...good, tests: { private: tests.private } },
      { ...good, tests: { ...tests, public: { day: "2026-02-30", step: "passed", at: iso(at), lastPassedDay: null } } },
      { ...good, tests: { ...tests, public: { day: day(at), step: "passed", at: iso(at), lastPassedDay: "2027-01-01" } } },
      { ...good, tests: { ...tests, public: { day: day(at), step: "exploded", at: iso(at), lastPassedDay: null } } },
      { ...good, tests: { ...tests, public: { day: day(at), step: "failed", at: iso(at), lastPassedDay: null, error: 5 } } },
      { ...good, tests: { ...tests, public: { day: day(at), step: "failed", at: iso(at), lastPassedDay: null, error: "x".repeat(1001) } } },
      { ...good, tests: { ...tests, public: { day: day(at), step: "passed", at: iso(at), lastPassedDay: null, extra: 1 } } },
    ];
    for (const [i, v] of variants.entries()) {
      const bytes = v instanceof Uint8Array ? v : new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
      expect(parseSafetyStatus(bytes, at), `variant ${i}`).toBeNull();
    }
    // What is kept, a suspicion's keys of its own allowed, every string stripped of hidden characters.
    const kept = parseSafetyStatus(
      new TextEncoder().encode(JSON.stringify({ ...good, run: { ...run, suspicious: [{ side: "public", why: "held‮", count: 3, since: "x" }] }, tests: { ...tests, public: { day: day(at), step: "failed", at: iso(at), lastPassedDay: null, error: "a⁦b\u0007c" } } })),
      at,
    );
    expect(kept?.run.suspicious).toEqual([{ side: "public", why: "held" }]);
    expect(kept?.tests.public?.error).toBe("ab c");
    // Through runs: two bad reads in a row on a site that had seen a good one.
    const m = await setup({ checks: SAFETY });
    await m.putStatus(good);
    await m.run();
    for (const v of [variants[10], variants[5]]) {
      m.tick(HOUR);
      await m.putStatus(v);
      expect((await m.run()).silent).toEqual([]);
    }
    expect(await m.result("safety-copy")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: NEEDS_LOOK, text: "the status file could not be read\n" }]);
  });
});

describe("the weekly all-clear", () => {
  /** Runs once a day at 10:00 for the days given, each with both sides passed that day. */
  async function week(m: Awaited<ReturnType<typeof setup>>, days: number[], copies: [number | null, number | null] = [100, 23]) {
    for (const d of days) {
      m.at(MONDAY + d * DAY + 10 * HOUR);
      await m.putStatus(status({ at: m.now(), copies }));
      await m.run();
    }
  }

  it("on the Monday after a week of passes on both sides, once, in the approved words", async () => {
    const m = await setup({ checks: SAFETY });
    await week(m, [0, 1, 2, 3, 4, 5, 6]);
    expect(m.sent()).toEqual([]);
    await week(m, [7], [100, null]);
    m.tick(HOUR);
    await m.run();
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot safety copy: all 7 daily tests passed",
        text: "Week of 23 Nov 2026: 7 of 7 restore tests passed on both sides. 100 files are in the copy.\nIf this mail ever fails to arrive on a Monday, treat that as an alarm.\n",
      },
    ]);
  });

  it("not when one day of the week has no pass, and not on another weekday", async () => {
    const m = await setup({ checks: SAFETY });
    await week(m, [0, 1, 2, 4, 5, 6, 7]);
    expect(m.sent()).toEqual([]);
    await week(m, [8]);
    expect(m.sent()).toEqual([]);
  });
});

describe("timer jobs and outgoing mail", () => {
  it("timer-jobs: a configured job that has not run within twice its interval, and a gap in the monitor's own runs", async () => {
    const m = await setup({ billing: true, checks: [timerJobsCheck] });
    await m.run();
    expect(await m.result("timer-jobs")).toEqual({ result: "ok", text: "every timer job ran in time", level: "urgent" });
    m.tick(2 * DAY + 1);
    await m.run();
    expect((await m.result("timer-jobs"))?.text).toBe(
      "The billing sweep has not run since the monitor began watching it on 23 Nov 2026 09:00 UTC. The storage sweep has not run since the monitor began watching it on 23 Nov 2026 09:00 UTC. The monitor did not run from 23 Nov 2026 09:00 UTC to 25 Nov 2026 09:00 UTC.",
    );
    expect(m.subjects()).toEqual(["Mythicshot timer jobs: needs a look"]);
    const note = async (job: "billing-sweep" | "storage-sweep", ended: boolean) => {
      for (const st of [jobRanStatement(job, m.now()), ...(ended ? [jobEndedStatement(job, m.now())] : [])]) await m.deps.db.run(st.sql, st.params);
    };
    await note("billing-sweep", true);
    await note("storage-sweep", true);
    for (let i = 0; i < 2; i++) {
      m.tick(HOUR);
      await m.run();
    }
    expect(m.sent()[1]).toEqual({ to: OPS, subject: "Mythicshot timer jobs: back to normal", text: "The problem reported on 25 Nov 2026 is over. Every timer job ran in time.\n" });
  });

  it("timer-jobs: a sweep that starts every day but stops on an error every time alarms as not finished", async () => {
    const m = await setup({ billing: true, checks: [timerJobsCheck] });
    const started = m.now();
    for (let d = 0; d <= 2; d++) {
      for (const job of ["billing-sweep", "storage-sweep"] as const) {
        const st = jobRanStatement(job, m.now());
        await m.deps.db.run(st.sql, st.params);
      }
      // The storage sweep ends each time; the billing sweep never does.
      const end = jobEndedStatement("storage-sweep", m.now());
      await m.deps.db.run(end.sql, end.params);
      for (let h = 0; h < 24; h++) {
        await m.run();
        m.tick(HOUR);
      }
    }
    expect((await m.result("timer-jobs"))?.text).toBe(`The billing sweep has not finished since 23 Nov 2026 09:00 UTC.`);
    expect(started).toBe(MONDAY + 9 * HOUR);
  });

  it("timer-jobs: a job not configured to exist is not watched; on a learned interval a schedule that is not hourly does not alarm", async () => {
    const m = await setup({ mail: false, checks: [timerJobsCheck] });
    await m.run();
    m.tick(5 * DAY);
    await m.run();
    expect((await m.result("timer-jobs"))?.text).toBe("The monitor did not run from 23 Nov 2026 09:00 UTC to 28 Nov 2026 09:00 UTC.");
    // Every 6 hours, as a Worker's cron trigger might be: no alarm, and one once a gap is longer than twice the shortest.
    const n = await setup({ mail: false, checks: [timerJobsCheck] });
    for (let i = 0; i < 6; i++) {
      await n.run({ interval: "learned" });
      expect((await n.result("timer-jobs"))?.result, `run ${i}`).toBe("ok");
      n.tick(6 * HOUR);
    }
    n.tick(7 * HOUR);
    await n.run({ interval: "learned" });
    expect((await n.result("timer-jobs"))?.text).toMatch(/^The monitor did not run from /);
  });

  it("the sweeps note when they start and when they end", async () => {
    const { billingSweep } = await import("../src/billing-sweep.ts");
    const { storageSweep } = await import("../src/storage-alert.ts");
    const m = await setup({ billing: true });
    await storageSweep(m.deps);
    await billingSweep(m.deps, { removal: false });
    expect(await m.deps.db.all("SELECT job, last_ran_at, last_ended_at FROM job_run ORDER BY job")).toEqual([
      { job: "billing-sweep", last_ran_at: m.now(), last_ended_at: m.now() },
      { job: "storage-sweep", last_ran_at: m.now(), last_ended_at: m.now() },
    ]);
    m.tick(HOUR);
    await storageSweep(m.deps, { dryRun: true });
    await billingSweep(m.deps, { removal: false, dryRun: true });
    expect((await m.deps.db.all<{ last_ran_at: number }>("SELECT last_ran_at FROM job_run")).every((r) => r.last_ran_at === m.now() - HOUR)).toBe(true);
  });

  it("outgoing-mail counts failures to connect, sign in or complete, not a refused recipient nor the monitor's own sends", async () => {
    const m = await setup({ checks: [] });
    const deps: Deps = { ...m.deps, mail: recordingMailer(m.deps.mail!, m.deps.db, () => m.now()) };
    const run = () => runMonitor(deps, { operatorTo: null, store: "disk" });
    await run();
    expect((await m.result("outgoing-mail"))?.text).toBe("no mail was sent yet");
    const failing = (failedAt?: string) => recordingMailer({ send: () => Promise.reject(Object.assign(new Error("x"), failedAt === undefined ? {} : { failedAt })) }, m.deps.db, () => m.now());
    for (const at of ["recipient", "check", "recipient"]) await failing(at).send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    m.tick(HOUR);
    await runMonitor(deps, { operatorTo: null, store: "disk", checks: [(await import("../src/monitor-checks.ts")).outgoingMailCheck] });
    expect((await m.result("outgoing-mail"))?.text).toBe("no mail has gone out yet");
    for (let i = 0; i < 3; i++) {
      m.tick(1000);
      await failing("data").send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    }
    m.tick(HOUR);
    const { outgoingMailCheck } = await import("../src/monitor-checks.ts");
    await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [outgoingMailCheck] });
    expect(await m.result("outgoing-mail")).toEqual({ result: "failed", text: "The last 3 mails the site tried to send all failed. The last one failed at 23 Nov 2026 10:00 UTC.", level: "urgent" });
    expect(m.subjects()).toEqual(["Mythicshot outgoing mail: needs a look"]);
    // The monitor's own send above went through `deps.mail`, which the test wrapped: on a site the
    // admin command hands the monitor the mailer unwrapped (test/node-monitor-command.test.ts).
    const ok = mailOutcomeStatement("ok", m.now());
    await m.deps.db.run(ok.sql, ok.params);
    for (let i = 0; i < 2; i++) {
      m.tick(HOUR);
      await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [outgoingMailCheck] });
    }
    expect(m.subjects()[1]).toBe("Mythicshot outgoing mail: back to normal");
  });

  it("the monitor's own mail that goes clears nothing while the site's mail is failing; on a quiet site, six hours after its last failure, it does", async () => {
    const m = await setup({ checks: [] });
    const deps: Deps = { ...m.deps, mail: recordingMailer(m.deps.mail!, m.deps.db, () => m.now(), { failures: false }) };
    const siteFails = () => recordingMailer({ send: () => Promise.reject(Object.assign(new Error("x"), { failedAt: null })) }, m.deps.db, () => m.now()).send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    const { outgoingMailCheck } = await import("../src/monitor-checks.ts");
    const run = () => runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [outgoingMailCheck] });
    for (let i = 0; i < 3; i++) await siteFails();
    await run();
    expect(m.subjects()).toEqual(["Mythicshot outgoing mail: needs a look"]);
    // The site's mail goes on failing while the monitor's own mail goes: still failed, no "back to normal".
    for (let h = 0; h < 4; h++) {
      m.tick(HOUR);
      await siteFails();
      await run();
      expect((await m.result("outgoing-mail"))?.result, `hour ${h}`).toBe("failed");
    }
    expect(m.subjects()).not.toContain("Mythicshot outgoing mail: back to normal");
    // Fixed, and quiet: no mail of the site's own. The monitor's next mail (its reminder after 24 hours),
    // more than six hours after the last failure, proves mail works: over, and said so.
    for (let h = 0; h < 26; h++) {
      m.tick(HOUR);
      await run();
    }
    expect((await m.result("outgoing-mail"))?.result).toBe("ok");
    expect(m.subjects()).toContain("Mythicshot outgoing mail: back to normal");
  });

  it("two failing mails of the site a day, with the monitor's daily mail going between them: the count still reaches the alarm", async () => {
    const m = await setup({ checks: [] });
    const siteFails = () => recordingMailer({ send: () => Promise.reject(new Error("x")) }, m.deps.db, () => m.now()).send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    const monitorMail = () => recordingMailer(m.deps.mail!, m.deps.db, () => m.now(), { failures: false }).send({ to: OPS, subject: "digest", text: "t\n" });
    const count = async () => (await m.deps.db.first<{ failed_in_a_row: number }>("SELECT failed_in_a_row FROM mail_outcome"))?.failed_in_a_row;
    await siteFails();
    m.tick(8 * HOUR);
    await monitorMail();
    expect(await count()).toBe(1);
    m.tick(8 * HOUR);
    await siteFails();
    m.tick(8 * HOUR);
    await monitorMail();
    expect(await count()).toBe(2);
    m.tick(8 * HOUR);
    await siteFails();
    expect(await count()).toBe(3);
    const { outgoingMailCheck } = await import("../src/monitor-checks.ts");
    await runMonitor(m.deps, { operatorTo: OPS, store: "disk", checks: [outgoingMailCheck] });
    expect((await m.result("outgoing-mail"))?.result).toBe("failed");
    // At the alarm, the monitor's mail clears it only after six quiet hours.
    m.tick(HOUR);
    await monitorMail();
    expect(await count()).toBe(3);
    m.tick(PROOF_QUIET_MS);
    await monitorMail();
    expect(await count()).toBe(0);
  });

  it("the monitor's own mail proves that mail works when it goes, and never counts against it; a full queue counts only once nothing went out for an hour", async () => {
    const m = await setup({ checks: [] });
    const fail = (failedAt: string) => recordingMailer({ send: () => Promise.reject(Object.assign(new Error("x"), { failedAt })) }, m.deps.db, () => m.now());
    for (let i = 0; i < 3; i++) await fail("connect").send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    const state = async () => m.deps.db.first<{ failed_in_a_row: number; last_ok_at: number | null }>("SELECT failed_in_a_row, last_ok_at FROM mail_outcome");
    expect((await state())?.failed_in_a_row).toBe(3);
    // The monitor's own mail, as the admin command wraps it: a failure changes nothing; a success right
    // after the site's failures clears nothing either; six hours after the last of them, it does.
    const own = (mailer: { send(mail: unknown): Promise<void> }) => recordingMailer(mailer as never, m.deps.db, () => m.now(), { failures: false });
    await own({ send: () => Promise.reject(new Error("down")) }).send({ to: OPS, subject: "s", text: "t\n" }).catch(() => {});
    expect((await state())?.failed_in_a_row).toBe(3);
    await own(m.deps.mail!).send({ to: OPS, subject: "s", text: "t\n" });
    expect(await state()).toEqual({ failed_in_a_row: 3, last_ok_at: null });
    m.tick(PROOF_QUIET_MS + 1);
    await own(m.deps.mail!).send({ to: OPS, subject: "s", text: "t\n" });
    expect(await state()).toEqual({ failed_in_a_row: 0, last_ok_at: m.now() });
    // A full queue right after a mail went: not counted. An hour later with nothing gone: counted.
    await fail("queue").send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    expect((await state())?.failed_in_a_row).toBe(0);
    m.tick(HOUR + 1);
    await fail("queue").send({ to: "x@example.test", subject: "s", text: "t\n" }).catch(() => {});
    expect((await state())?.failed_in_a_row).toBe(1);
  });
});

describe("the daily watch summary", () => {
  it("collects the watch results of a day into one mail the next day, and sends none on a day with none", async () => {
    const m = await setup();
    let state: "ok" | "warning" = "ok";
    const disk: Check = { name: "disk-space", level: "watch", intervalMs: HOUR, run: async () => ({ result: state, text: state === "ok" ? "plenty" : "90% used" }) };
    const run = () => m.run({ checks: [disk] });
    await run();
    m.at(MONDAY + DAY + HOUR);
    await run();
    expect(m.sent()).toEqual([]);
    state = "warning";
    m.at(MONDAY + DAY + 15 * HOUR);
    await run();
    expect(m.sent()).toEqual([]);
    state = "ok";
    m.at(MONDAY + DAY + 18 * HOUR);
    await run();
    m.at(MONDAY + 2 * DAY + 2 * HOUR);
    await run();
    m.tick(HOUR);
    await run();
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot: 1 check to watch on 24 Nov 2026", text: "These checks did not pass on 24 Nov 2026:\n- disk-space: warning, 90% used\n" }]);
    m.at(MONDAY + 3 * DAY + 2 * HOUR);
    await run();
    expect(m.sent()).toHaveLength(1);
  });
});

describe("the sign-up digest", () => {
  /** An account made at `at` with an example.test address; its workspace's billing columns as given. */
  async function account(m: Awaited<ReturnType<typeof setup>>, email: string, at: number, ws: { status?: string; trial?: 0 | 1; cancelAt?: number; plan?: "monthly" | "yearly" } = {}) {
    const d: Deps = { ...m.deps, now: () => at };
    const made = await workspaceStatements(d, "W", email);
    await m.deps.db.batch(made.stmts);
    await m.deps.db.run("UPDATE workspace SET billing_trial = ?, subscription_status = ?, subscription_cancel_at = ?, stripe_subscription_id = ?, subscription_plan = ? WHERE id = ?", [
      ws.trial ?? 1,
      ws.status ?? null,
      ws.cancelAt ?? null,
      ws.status === undefined ? null : `sub_${made.workspaceId.slice(3)}`,
      ws.plan ?? null,
      made.workspaceId,
    ]);
    return made;
  }
  async function changed(m: Awaited<ReturnType<typeof setup>>, workspaceId: string, at: number, detail: { status: string; was: string; cancelling: 0 | 1; plan?: string; plan_was?: string }) {
    await m.deps.db.batch([auditStatement({ ...m.deps, now: () => at }, { event: "billing_changed", workspaceId, detail: { ...detail, linked: 0 } })]);
  }

  it("the yearly plan: named as billing stores it, a switch from monthly named from the audit row, and the totals split", async () => {
    const m = await setup({ checks: [] });
    m.at(MONDAY - DAY);
    await m.run({ store: "disk" });
    await account(m, "year@example.test", MONDAY + HOUR, { status: "active", plan: "yearly" });
    const switched = (await account(m, "switch@example.test", MONDAY - 40 * DAY, { status: "active", plan: "yearly" })).workspaceId;
    await changed(m, switched, MONDAY + 2 * HOUR, { status: "active", was: "active", cancelling: 0, plan: "yearly", plan_was: "monthly" });
    // A row written before the plan was recorded: no switch can be told from it.
    const old = (await account(m, "old@example.test", MONDAY - 40 * DAY, { status: "active", plan: "yearly" })).workspaceId;
    await changed(m, old, MONDAY + 3 * HOUR, { status: "active", was: "active", cancelling: 0 });
    await account(m, "month@example.test", MONDAY - 40 * DAY, { status: "active", plan: "monthly" });
    m.at(MONDAY + DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot: 1 new sign-ups on 23 Nov 2026",
        text: "New accounts\n- year@example.test, yearly\n\nPlan changes\n- switch@example.test: monthly to yearly\n\nTotals: 4 accounts, 4 paying (3 yearly, 1 monthly)\n",
      },
    ]);
  });

  it("with the yearly price on sale but nobody on it, the totals still split", async () => {
    const m = await setup({ checks: [] });
    m.deps.config = { ...m.deps.config, billing: { ...BILLING, priceIdYearly: "price_y" } };
    m.at(MONDAY - DAY);
    await m.run({ store: "disk" });
    await account(m, "month@example.test", MONDAY + HOUR, { status: "active", plan: "monthly" });
    m.at(MONDAY + DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()[0].text).toContain("Totals: 1 accounts, 1 paying (0 yearly, 1 monthly)\n");
  });

  it("for the previous UTC day: new accounts, plan changes and cancellations, and the totals, in the approved words, once", async () => {
    const m = await setup({ checks: [] });
    const sunday = MONDAY - DAY;
    m.at(sunday + 5 * HOUR);
    await m.run({ store: "disk" });
    await account(m, "first@example.test", MONDAY);
    const paid = (await account(m, "paid@example.test", MONDAY + DAY - 1, { status: "active" })).workspaceId;
    await account(m, "tuesday@example.test", MONDAY + DAY);
    const old = (await account(m, "old@example.test", MONDAY - 40 * DAY, { status: "active", cancelAt: Date.parse("2026-12-20T00:00:00Z") })).workspaceId;
    await changed(m, old, MONDAY - 30 * DAY, { status: "active", was: "none", cancelling: 0 });
    await changed(m, paid, MONDAY + DAY - 1, { status: "active", was: "none", cancelling: 0 });
    await changed(m, old, MONDAY + 12 * HOUR, { status: "active", was: "active", cancelling: 1 });
    m.at(MONDAY + DAY + 30 * 60_000);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot: 2 new sign-ups on 23 Nov 2026",
        text: [
          "New accounts",
          "- first@example.test, trial",
          "- paid@example.test, monthly",
          "",
          "Plan changes",
          "- old@example.test: cancelled, runs until 20 Dec 2026",
          "- paid@example.test: trial to monthly",
          "",
          "Totals: 4 accounts, 2 paying",
          "",
        ].join("\n"),
      },
    ]);
    expect(await m.result("sign-up-digest")).toEqual({ result: "ok", text: "the digest for 23 Nov 2026 was sent", level: "info" });
    for (let i = 0; i < 5; i++) {
      m.tick(HOUR);
      await m.run({ store: "disk" });
    }
    expect(m.sent()).toHaveLength(1);
    m.at(MONDAY + 2 * DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()[1].subject).toBe("Mythicshot: 1 new sign-ups on 24 Nov 2026");
  });

  it("a day with nothing sends nothing; a day with plan changes only gets the subject on account changes", async () => {
    const m = await setup({ checks: [] });
    m.at(MONDAY - DAY);
    await m.run({ store: "disk" });
    m.at(MONDAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([]);
    expect((await m.result("sign-up-digest"))?.text).toBe("nothing to report for 22 Nov 2026");
    const ws = (await account(m, "x@example.test", MONDAY - 20 * DAY, { status: "canceled" })).workspaceId;
    await changed(m, ws, MONDAY + 3 * HOUR, { status: "canceled", was: "active", cancelling: 0 });
    m.at(MONDAY + DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot: account changes on 23 Nov 2026", text: "Plan changes\n- x@example.test: monthly to ended\n\nTotals: 1 accounts, 0 paying\n" }]);
  });

  it("counts every sign-up in the subject, lists at most 200, and a member of someone else's workspace once, as a member", async () => {
    const m = await setup({ checks: [] });
    m.at(MONDAY - DAY);
    await m.run({ store: "disk" });
    const owner = await account(m, "owner@example.test", MONDAY + 1);
    // A second account in the owner's workspace.
    const member = "usr_" + "9".repeat(24);
    await m.deps.db.batch([
      { sql: "INSERT INTO user (id, workspace_id, email, created_at) VALUES (?, ?, 'member@example.test', ?)", params: [member, owner.workspaceId, MONDAY + 2] },
      { sql: "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", params: [owner.workspaceId, member, MONDAY + 2] },
    ]);
    const stmts = [];
    for (let i = 0; i < 205; i++) stmts.push(...(await workspaceStatements({ ...m.deps, now: () => MONDAY + 10 + i }, "W", `u${i}@example.test`)).stmts);
    await m.deps.db.batch(stmts);
    m.at(MONDAY + DAY + HOUR);
    await m.run({ store: "disk" });
    const mail = m.sent()[0];
    expect(mail.subject).toBe("Mythicshot: 207 new sign-ups on 23 Nov 2026");
    const lines = mail.text.split("\n");
    expect(lines.slice(1, 3)).toEqual(["- owner@example.test, trial", "- member@example.test, member"]);
    expect(lines.filter((l) => l.startsWith("- ")).length).toBe(200);
    expect(lines).toContain("… and 7 more");
    expect(lines.filter((l) => l.includes("member@")).length).toBe(1);
  });

  it("catches up on missed days, oldest first, never back-fills the days before its first run, and names the days not covered after a longer gap", async () => {
    const m = await setup({ checks: [] });
    await account(m, "before@example.test", MONDAY - 3 * DAY);
    m.at(MONDAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([]);
    await account(m, "a@example.test", MONDAY + HOUR);
    await account(m, "b@example.test", MONDAY + DAY + HOUR);
    m.at(MONDAY + 2 * DAY + 5 * HOUR);
    await m.run({ store: "disk" });
    expect(m.subjects()).toEqual(["Mythicshot: 1 new sign-ups on 23 Nov 2026", "Mythicshot: 1 new sign-ups on 24 Nov 2026"]);
    expect(m.sent().map((x) => x.text).join("")).not.toContain("before@");
    // Ten days without a run: the last three are covered, the first mail after the gap names the rest.
    await account(m, "late@example.test", MONDAY + 11 * DAY + HOUR);
    m.at(MONDAY + 12 * DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toHaveLength(4);
    expect(m.sent()[2].subject).toBe("Mythicshot: account changes on 2 Dec 2026");
    expect(m.sent()[2].text).toContain("No digest covers 25 Nov 2026 to 1 Dec 2026: the monitor did not run then.");
    expect(m.sent()[2].text).toContain("Totals: ");
    expect(m.subjects()[3]).toBe("Mythicshot: 1 new sign-ups on 4 Dec 2026");
    expect(m.sent()[3].text).not.toContain("No digest covers");
  });

  it("a digest whose send failed is tried at the next run; one handed over and then failed is never sent again and says it may not have arrived", async () => {
    const m = await setup({ checks: [] });
    m.at(MONDAY - DAY);
    await m.run({ store: "disk" });
    await account(m, "a@example.test", MONDAY + HOUR);
    m.at(MONDAY + DAY + HOUR);
    m.mail.failNext();
    await m.run({ store: "disk" });
    expect(await m.result("sign-up-digest")).toEqual({ result: "warning", text: "the digest for 23 Nov 2026 could not be sent; it is tried again at the next run", level: "info" });
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toHaveLength(1);

    const n = await setup({ checks: [] });
    n.at(MONDAY - DAY);
    await n.run({ store: "disk" });
    await account(n, "a@example.test", MONDAY + HOUR);
    n.at(MONDAY + DAY + HOUR);
    const real = n.deps.mail!;
    let fail = true;
    const deps: Deps = { ...n.deps, mail: { send: async (mail) => {
      if (fail) {
        fail = false;
        throw Object.assign(new Error("cut off"), { bodyWritten: true });
      }
      await real.send(mail);
    } } };
    const s = await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [] });
    expect(s.mailsUnconfirmed).toBe(1);
    expect(await n.result("sign-up-digest")).toEqual({ result: "ok", text: "the digest for 23 Nov 2026 may not have arrived", level: "info" });
    n.tick(HOUR);
    await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [] });
    expect(n.sent()).toEqual([]);
    expect((await n.result("sign-up-digest"))?.text).toBe("the digest for 23 Nov 2026 may not have arrived");
  });

  it("names plans through one function: trial, monthly, yearly, ended and no plan", () => {
    const base = { trial: 1, admin: 0, own_allowance: null, subscription: null, sub_plan: null };
    expect(planName({ ...base, status: null })).toBe("trial");
    expect(planName({ ...base, status: "active" })).toBe("monthly");
    expect(planName({ ...base, status: "active", sub_plan: "monthly" })).toBe("monthly");
    expect(planName({ ...base, status: "active", sub_plan: "yearly" })).toBe("yearly");
    expect(planName({ ...base, status: "active", sub_plan: "something" })).toBe("monthly");
    expect(planName({ ...base, status: "canceled", sub_plan: "yearly" })).toBe("ended");
    expect(planName({ ...base, status: "past_due" })).toBe("monthly");
    expect(planName({ ...base, status: "canceled" })).toBe("ended");
    expect(planName({ ...base, trial: 0, status: null })).toBe("no plan");
    expect(planName({ ...base, admin: 1, status: null })).toBe("no plan");
    expect(planName({ ...base, own_allowance: 5, status: null })).toBe("no plan");
  });
});

describe("the call budget", () => {
  it("a monitor run on its own meter stays under the budget", async () => {
    const m = await setup({ mail: false, billing: true });
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const lines: string[] = [];
    const first = await monitorWithinBudget(m.deps, { operatorTo: OPS, store: "r2" }, (l) => lines.push(l));
    expect(first.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(lines[0]).toBe("Monitor run done.");
  });

  it("the Worker's three scheduled jobs share one meter: the monitor first, the whole invocation within the budget", async () => {
    const m = await setup({ billing: true });
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    // Many workspaces with storage mails due, so the storage sweep would use far more than the budget alone.
    const stmts = [];
    for (let i = 0; i < 40; i++) {
      const w = await workspaceStatements(m.deps, "W", `w${i}@example.test`);
      stmts.push(...w.stmts, { sql: "UPDATE workspace SET storage_allowance_bytes = 1000 WHERE id = ?", params: [w.workspaceId] });
      stmts.push({
        sql: "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', 950, 1, 1, 1, 'online', 1, 1)",
        params: ["med_" + String(i).padStart(24, "0"), w.workspaceId, "a".repeat(18) + "abcdefghijklmnopqrstuvwxyz234567"[i >> 5] + "abcdefghijklmnopqrstuvwxyz234567"[i & 31]],
      });
    }
    await m.deps.db.batch(stmts);
    const before = m.calls();
    const lines: string[] = [];
    const errors: string[] = [];
    const r = await eachOnItsOwnTick(m.deps, m.calls, { removalSetting: undefined, operatorTo: OPS, billingSweep: true }, (l) => lines.push(l), (l) => errors.push(l));
    expect(r.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    // The storage and database calls the harness itself counted for each tick, too.
    expect(r.counted).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(m.calls() - before).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect(lines[0]).toBe("Monitor run done.");
    expect(lines, lines.join(" | ")).toContain("The sweep stopped at its call budget; the next sweep goes on.");
    // With the Worker's mailer the monitor mails the operator, and the run's sends are recorded on the same meter.
    expect(m.subjects()).toContain(NEEDS_LOOK);
    expect((await m.deps.db.first<{ last_tried_at: number | null }>("SELECT last_tried_at FROM mail_outcome"))?.last_tried_at).toBe(m.now());
    // The audit trim, on a tick of its own too, reads nothing while it is off and stays within the budget when on.
    const { auditTrimWithinBudget } = await import("../src/audit-trim.ts");
    const off = await auditTrimWithinBudget(m.deps, { keep: "365", trim: undefined }, () => {}, 0);
    expect(off.calls).toBe(0);
    const on = await auditTrimWithinBudget(m.deps, { keep: "365", trim: "on" }, () => {}, 0);
    expect(on.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });

  it("the same with the safety group sending two mails (mail 1 and needs a look): still within the budget", async () => {
    const m = await setup({ billing: true });
    await m.putStatus(status({ at: m.now(), outcome: "misconfigured", pub: { step: "failed", error: "the copy differs from the test file", lastPassedDay: "2026-11-21" } }));
    // Many workspaces with storage mails due, so the storage sweep would use far more than the budget alone.
    const stmts = [];
    for (let i = 0; i < 40; i++) {
      const w = await workspaceStatements(m.deps, "W", `w${i}@example.test`);
      stmts.push(...w.stmts, { sql: "UPDATE workspace SET storage_allowance_bytes = 1000 WHERE id = ?", params: [w.workspaceId] });
      stmts.push({
        sql: "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', 950, 1, 1, 1, 'online', 1, 1)",
        params: ["med_" + String(i).padStart(24, "0"), w.workspaceId, "a".repeat(18) + "abcdefghijklmnopqrstuvwxyz234567"[i >> 5] + "abcdefghijklmnopqrstuvwxyz234567"[i & 31]],
      });
    }
    await m.deps.db.batch(stmts);
    const before = m.calls();
    const lines: string[] = [];
    const errors: string[] = [];
    const r = await eachOnItsOwnTick(m.deps, m.calls, { removalSetting: undefined, operatorTo: OPS, billingSweep: true }, (l) => lines.push(l), (l) => errors.push(l));
    expect(r.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    // The storage and database calls the harness itself counted for each tick, too.
    expect(r.counted).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(m.calls() - before).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect(lines[0]).toBe("Monitor run done.");
    expect(lines, lines.join(" | ")).toContain("The sweep stopped at its call budget; the next sweep goes on.");
    // With the Worker's mailer the monitor mails the operator, and the run's sends are recorded on the same meter.
    expect(m.subjects()).toContain(NEEDS_LOOK);
    expect(m.subjects()).toContain("Mythicshot safety copy: restore test FAILED");
    expect((await m.deps.db.first<{ last_tried_at: number | null }>("SELECT last_tried_at FROM mail_outcome"))?.last_tried_at).toBe(m.now());
  });
});

describe("the monitor on Workers", () => {
  it("the tick's runner of the monitor refuses settings it cannot use with its one line; the operator's address is read strictly", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as {
      operatorMailFromWorkerEnv(env: Record<string, unknown>): string | null;
      workerRunners(env: Record<string, unknown>, usable: boolean): Record<string, (ctx: { deps: never; trial: boolean; calls: undefined; log: (l: string) => void }) => Promise<unknown>>;
    };
    const untouchable = new Proxy({}, { get: () => {
      throw new Error("the database was used");
    } });
    const env = { DB: untouchable, DRAFTS: untouchable, PUB: untouchable, OPERATOR_MAIL_TO: OPS };
    const errors: string[] = [];
    const logged: string[] = [];
    const error = console.error;
    const log = console.log;
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
    console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    try {
      await expect(entry.workerRunners({ ...env, TOURS_HOST: "tours.example.com" }, false).monitor({ deps: env as never, trial: false, calls: undefined, log: () => {} })).rejects.toThrow("monitor: a setting cannot be used; nothing was checked");
    } finally {
      console.error = error;
      console.log = log;
    }
    expect(errors).toEqual(["monitor: a setting cannot be used; nothing was checked"]);
    for (const line of [...errors, ...logged]) expect(line).not.toContain("example.test");
    expect(entry.operatorMailFromWorkerEnv({ OPERATOR_MAIL_TO: " Ops@Example.test " })).toBe(OPS);
    expect(entry.operatorMailFromWorkerEnv({ OPERATOR_MAIL_TO: "not an address" })).toBeNull();
    expect(entry.operatorMailFromWorkerEnv({ OPERATOR_MAIL_TO: 5 })).toBeNull();
    expect(entry.operatorMailFromWorkerEnv({})).toBeNull();
  });
});

describe("data isolation", () => {
  it("no route or page names the monitor's tables: only the monitor, its records and the two entry points do", async () => {
    const files = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default" });
    const allowed = new Set(["../src/monitor.ts", "../src/monitor-checks.ts", "../src/monitor-digest.ts", "../src/monitor-mail.ts", "../src/job-runs.ts", "../src/mail-record.ts"]);
    const seen: string[] = [];
    for (const [path, read] of Object.entries(files)) {
      const text = (await read()) as string;
      if (/\b(monitor_check|monitor_history|monitor_alert|monitor_mail|monitor_note|job_run|mail_outcome)\b/.test(text)) seen.push(path);
    }
    expect(seen.filter((p) => !allowed.has(p))).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
  });
});
