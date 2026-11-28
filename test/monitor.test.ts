// The monitor (src/monitor.ts), on both targets: the checks of round 1, the stored results and
// their history, the mail rules, the digest, overlapping and late runs, and a hostile status file.
// Every test runs on an injected clock; the made-up addresses are example.test ones.
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { auditStatement } from "../src/audit.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { jobRanStatement } from "../src/job-runs.ts";
import { mailOutcomeStatement } from "../src/mail-record.ts";
import { LOCK_MS, monitorLines, monitorWithinBudget, runMonitor, type Check, type MonitorOptions } from "../src/monitor.ts";
import { MARKER_KEY, STATUS_KEY, STATUS_MAX_BYTES, parseSafetyStatus, restoreTestCheck, safetyCopyCheck } from "../src/monitor-checks.ts";
import { planName } from "../src/monitor-digest.ts";
import type { Deps } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = "ops@example.test";
/** A Monday, 00:00 UTC. */
const MONDAY = Date.parse("2026-11-23T00:00:00Z");
const BILLING = { apiKey: "rk_test_x", webhookSecret: "whsec_x", priceId: "price_x", publishableKey: "pk_test_x" };

/** The two safety copy checks alone, so the other checks' alarms (a gap in the test's runs) stay out of these tests. */
const SAFETY: readonly Check[] = [safetyCopyCheck, restoreTestCheck];

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);

type SideOpts = { day?: string; step?: string; at?: number; error?: string | null; lastPassedDay?: string | null };
type StatusOpts = { at: number; outcome?: string; held?: string[]; suspicious?: { side?: string; why: string }[]; failedRunsInARow?: number; priv?: SideOpts | null; pub?: SideOpts | null; copies?: [number | null, number | null] };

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
  };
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
      ["sign-up-digest", "info", "ok"],
    ]);
    expect((await m.result("safety-copy"))?.text).toBe("not set up");
    expect((await m.result("restore-test"))?.text).toBe("not set up");
    expect(m.sent()).toEqual([]);
    // One history row per check, and the monitor noted its run.
    expect((await m.deps.db.all("SELECT name FROM monitor_history")).length).toBe(5);
    expect(await m.deps.db.first("SELECT last_ran_at FROM job_run WHERE job = 'monitor'")).toEqual({ last_ran_at: m.now() });
    expect(monitorLines(s)[0]).toBe("Monitor run done.");
  });

  it("on R2 without a status file or an install marker, ever, the safety checks are 'not set up' and never mail", async () => {
    const m = await setup();
    for (let i = 0; i < 30; i++) {
      await m.run();
      m.tick(HOUR);
    }
    expect((await m.result("safety-copy"))?.text).toBe("not set up");
    expect((await m.result("restore-test"))?.result).toBe("ok");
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
    expect(await n()).toBe(3);
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect(await m.deps.db.first("SELECT 1 AS x FROM monitor_history WHERE text = 'old'")).toBeNull();
  });

  it("is safe to run twice at once: one run works, the other does nothing, and a mail goes out once", async () => {
    const m = await setup();
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const [a, b] = await Promise.all([m.run(), m.run()]);
    expect([a.alreadyRunning, b.alreadyRunning].sort()).toEqual([false, true]);
    expect(monitorLines(a.alreadyRunning ? a : b)).toEqual(["The monitor is already running. Nothing was done."]);
    // A first sight of a stale file: the copy program is known, and late.
    expect(m.sent().map((x) => x.subject)).toEqual(["Mythicshot safety copy: needs a look"]);
    // The lock is let go: the next run works.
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
    const m = await setup();
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const s = await m.run({ operatorTo: null });
    expect(s.mail).toBe("no_address");
    expect((await m.result("safety-copy"))?.result).toBe("failed");
    expect((await m.result("sign-up-digest"))?.text).toBe("no operator address is set, so no digest is sent");
    expect(m.sent()).toEqual([]);
    expect(monitorLines(s)).toContain("No operator address is set (OPERATOR_MAIL_TO), so no monitor mail was sent.");
    // The address arrives: the open incident is mailed at once.
    m.tick(HOUR);
    await m.run();
    expect(m.sent()).toHaveLength(1);

    const off = await setup({ mail: false });
    await off.putStatus(status({ at: off.now() - 7 * HOUR }));
    const s2 = await off.run();
    expect(s2.mail).toBe("off");
    expect((await off.result("outgoing-mail"))?.text).toBe("mail is off");
    expect(monitorLines(s2)).toContain("Mail is off, so no monitor mail was sent.");
  });

  it("no line of what it says or stores holds the operator's address", async () => {
    const m = await setup();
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
    const flaky: Check = {
      name: "flaky",
      level: "urgent",
      intervalMs: HOUR,
      run: async () => {
        if (broken) throw new Error("x");
        return { result: "ok", text: "fine" };
      },
    };
    await m.run({ checks: [flaky] });
    const reported = m.now();
    broken = true;
    m.tick(HOUR);
    const s = await m.run({ checks: [flaky] });
    expect(s.silent).toEqual(["flaky"]);
    expect(await m.result("flaky")).toEqual({ result: "ok", text: "fine", level: "urgent" });
    m.tick(HOUR + 1);
    await m.run({ checks: [flaky] });
    expect(await m.result("flaky")).toEqual({ result: "failed", text: "flaky has not reported since 23 Nov 2026 09:00 UTC", level: "urgent" });
    expect(reported).toBe(MONDAY + 9 * HOUR);
    // Urgent: mailed at once, in the pattern of the other alerts.
    expect(m.sent().map((x) => x.text)).toEqual(["flaky has not reported since 23 Nov 2026 09:00 UTC\n"]);
  });
});

describe("urgent mails", () => {
  /** A check the test sets to fail or pass. */
  function switchable() {
    let failing = false;
    const check: Check = { name: "switch", level: "urgent", intervalMs: HOUR, run: async () => (failing ? { result: "failed", text: "it is down" } : { result: "ok", text: "it is up" }) };
    const group = { needsLook: (line: string) => ({ subject: "down", text: line + "\n" }), back: (on: number) => ({ subject: "up", text: `since ${day(on)}\n` }) };
    return { check, groups: { switch: group }, set: (v: boolean) => void (failing = v) };
  }

  it("mails a failure at once, again at most once per 24 hours while it lasts, and once when it is over", async () => {
    const m = await setup();
    const sw = switchable();
    const run = () => m.run({ checks: [sw.check], groups: sw.groups });
    await run();
    expect(m.sent()).toEqual([]);
    sw.set(true);
    m.tick(HOUR);
    await run();
    expect(m.sent().map((x) => x.subject)).toEqual(["down"]);
    // Every hour for a day: nothing more, until 24 hours have passed since the mail.
    for (let i = 0; i < 23; i++) {
      m.tick(HOUR);
      await run();
    }
    expect(m.sent()).toHaveLength(1);
    m.tick(HOUR);
    await run();
    expect(m.sent().map((x) => x.subject)).toEqual(["down", "down"]);
    // Over: one mail, which names the day of the first report, and nothing after.
    sw.set(false);
    m.tick(HOUR);
    await run();
    m.tick(HOUR);
    await run();
    expect(m.sent().map((x) => [x.subject, x.text])).toEqual([
      ["down", "it is down\n"],
      ["down", "it is down\n"],
      ["up", "since 2026-11-23\n"],
    ]);
    // A new failure is a new incident: mailed at once.
    sw.set(true);
    m.tick(HOUR);
    await run();
    expect(m.sent()).toHaveLength(4);
  });

  it("a failed send is recorded and tried at the next run, never thrown; nothing is said to be over that was never mailed", async () => {
    const m = await setup();
    const sw = switchable();
    const run = () => m.run({ checks: [sw.check], groups: sw.groups });
    sw.set(true);
    m.mail.failNext();
    const s = await run();
    expect(s.mailsFailed).toBe(1);
    expect(m.sent()).toEqual([]);
    expect(await m.deps.db.first("SELECT failures, sent_at, claimed_at FROM monitor_mail")).toEqual({ failures: 1, sent_at: null, claimed_at: null });
    m.tick(HOUR);
    expect((await run()).mailsSent).toBe(1);
    expect(m.sent()).toHaveLength(1);

    // An incident that was never mailed (no address all along) ends with no mail either.
    const q = await setup();
    const sw2 = switchable();
    sw2.set(true);
    await q.run({ checks: [sw2.check], groups: sw2.groups, operatorTo: null });
    sw2.set(false);
    q.tick(HOUR);
    await q.run({ checks: [sw2.check], groups: sw2.groups });
    expect(q.sent()).toEqual([]);
  });

  it("a failure mail confirmed by the mail server but not yet counted (a run that stopped) is not sent again", async () => {
    const m = await setup();
    const sw = switchable();
    sw.set(true);
    await m.run({ checks: [sw.check], groups: sw.groups });
    // As if the run had stopped right after the mail server's yes: the count was not written.
    await m.deps.db.run("UPDATE monitor_alert SET mails = 0, last_mail_at = NULL");
    m.tick(HOUR);
    await m.run({ checks: [sw.check], groups: sw.groups });
    expect(m.sent()).toHaveLength(1);
    expect(await m.deps.db.first("SELECT mails FROM monitor_alert")).toEqual({ mails: 1 });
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

  it("not reported for 6 hours: mail 2 at once in the approved words; back with today's tests passed: mail 3 once", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() - HOUR }));
    await m.run();
    m.tick(6 * HOUR);
    await m.run();
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot safety copy: needs a look", text: "The copy program has not reported for 6 hours. Its last run was 23 Nov 2026 08:00 UTC.\n" }]);
    expect((await m.result("safety-copy"))?.result).toBe("failed");
    // It reports again, today's tests passed on both sides: over, said once.
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now() - 60_000 }));
    await m.run();
    m.tick(HOUR);
    await m.run();
    expect(m.sent()[1]).toEqual({ to: OPS, subject: "Mythicshot safety copy: back to normal", text: "The problem reported on 23 Nov 2026 is over. Today's restore test passed on both sides.\n" });
    expect(m.sent()).toHaveLength(2);
  });

  it("back to normal waits for today's restore test on both sides", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), held: ["public"] }));
    await m.run();
    expect(m.sent()[0].text).toBe("The copy program is holding back the public side: more files went missing than it allows.\n");
    // Next day: the hold is gone, but today's tests have not passed yet.
    m.at(MONDAY + DAY + HOUR);
    const tuesday = day(m.now());
    await m.putStatus(status({ at: m.now(), priv: { day: tuesday, step: "planted", lastPassedDay: day(MONDAY) }, pub: { day: tuesday, step: "copied", lastPassedDay: day(MONDAY) } }));
    await m.run();
    expect(m.sent()).toHaveLength(1);
    expect((await m.result("safety-copy"))?.result).toBe("ok");
    m.tick(HOUR);
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    expect(m.sent().map((x) => x.subject)).toEqual(["Mythicshot safety copy: needs a look", "Mythicshot safety copy: back to normal"]);
  });

  it("each rule of the safety copy check fails it with its own line", async () => {
    const cases: [Partial<StatusOpts>, string][] = [
      [{ outcome: "misconfigured" }, "The copy program is refusing to run: a bucket setting does not match."],
      [{ outcome: "error" }, "The copy program's last run ended with an error."],
      [{ held: ["private", "public"] }, "The copy program is holding back the private and the public side: more files went missing than it allows."],
      [{ suspicious: [{ side: "public", why: "a picture changed size" }, { why: "<b>odd</b> & more" }] }, "The copy program found something suspicious and is waiting for a look: public: a picture changed size; <b>odd</b> & more."],
      // A held side is listed among the suspicions too: said once, by the hold's line.
      [{ held: ["private"], suspicious: [{ side: "private", why: "held" }] }, "The copy program is holding back the private side: more files went missing than it allows."],
      [{ failedRunsInARow: 3 }, "The copy program's last 3 runs failed."],
    ];
    for (const [o, line] of cases) {
      const m = await setup({ checks: SAFETY });
      await m.putStatus(status({ at: m.now(), ...o }));
      await m.run();
      expect(await m.result("safety-copy"), line).toEqual({ result: "failed", text: line, level: "urgent" });
      expect(m.sent(), line).toEqual([{ to: OPS, subject: "Mythicshot safety copy: needs a look", text: line + "\n" }]);
    }
    // Two runs in a row that failed, and a busy one: no alarm.
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), failedRunsInARow: 2, outcome: "busy" }));
    await m.run();
    expect((await m.result("safety-copy"))?.result).toBe("ok");
  });

  it("a copy program that refuses to run, its count of bad runs growing: one 'needs a look' mail with the refusal's line, not one per run", async () => {
    const m = await setup({ checks: SAFETY });
    for (let n = 1; n <= 5; n++) {
      await m.putStatus(status({ at: m.now(), outcome: "misconfigured", failedRunsInARow: n }));
      await m.run();
      expect(await m.result("safety-copy"), `run ${n}`).toEqual({ result: "failed", text: "The copy program is refusing to run: a bucket setting does not match.", level: "urgent" });
      m.tick(HOUR);
    }
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot safety copy: needs a look", text: "The copy program is refusing to run: a bucket setting does not match.\n" }]);
  });

  it("a failed restore test: mail 1 in the approved words, one mail for both checks", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), pub: { step: "failed", error: "the copy differs from the original", lastPassedDay: "2026-11-21" } }));
    await m.run();
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot safety copy: restore test FAILED",
        text: [
          "The daily restore test failed on 23 Nov 2026.",
          "Side: public",
          "Step: failed",
          "What happened: the copy differs from the original",
          "Last test that passed: 21 Nov 2026",
          "The copy program last ran: 23 Nov 2026 09:00 UTC",
          "",
        ].join("\n"),
      },
    ]);
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "The daily restore test failed on 23 Nov 2026.", level: "urgent" });
    // Never passed: "never".
    const n = await setup({ checks: SAFETY });
    await n.putStatus(status({ at: n.now(), priv: { step: "failed", lastPassedDay: null } }));
    await n.run();
    expect(n.sent()[0].text).toContain("Side: private\nStep: failed\nWhat happened: the copy program gave no reason\nLast test that passed: never\n");
  });

  it("no pass on the current or the previous UTC day fails the restore test, but only after 24 healthy hours", async () => {
    const m = await setup({ checks: SAFETY });
    // A fresh install: the test has not passed yet, for two days.
    const stuck = () => status({ at: m.now(), priv: { day: day(m.now()), step: "copied", lastPassedDay: null }, pub: { day: day(m.now()), step: "planted", lastPassedDay: null } });
    for (let i = 0; i < 24; i++) {
      await m.putStatus(stuck());
      await m.run();
      expect((await m.result("restore-test"))?.result, `hour ${i}`).toBe("ok");
      m.tick(HOUR);
    }
    await m.putStatus(stuck());
    await m.run();
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "The daily restore test failed on 23 Nov 2026.", level: "urgent" });
    expect(m.sent()[0].text).toContain("Side: private\nStep: the test file was copied\nWhat happened: no restore test passed on 23 Nov 2026 or 24 Nov 2026\nLast test that passed: never\n");
  });

  it("a pass seen yesterday keeps the restore test ok across the UTC day boundary", async () => {
    const m = await setup({ checks: SAFETY });
    m.at(MONDAY + 23 * HOUR + 59 * 60_000);
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    // A day later than the healthy start, before today's test has passed: yesterday's pass counts.
    m.at(MONDAY + DAY + 23 * HOUR + 59 * 60_000 + 1);
    await m.putStatus(status({ at: m.now(), priv: { day: day(m.now()), step: "planted", lastPassedDay: null }, pub: { day: day(m.now()), step: "planted", lastPassedDay: null } }));
    await m.run();
    expect((await m.result("restore-test"))?.result).toBe("ok");
    // Two days later with no pass since: failed.
    m.at(MONDAY + 2 * DAY + 12 * HOUR);
    await m.putStatus(status({ at: m.now(), priv: { day: day(m.now()), step: "planted", lastPassedDay: null }, pub: { day: day(m.now()), step: "planted", lastPassedDay: null } }));
    await m.run();
    expect((await m.result("restore-test"))?.result).toBe("failed");
  });

  it("a status file seen once and then gone is an alarm; never seen, the install marker makes it one after 6 hours", async () => {
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now() }));
    await m.run();
    await m.deps.drafts.delete([STATUS_KEY]);
    m.tick(HOUR);
    await m.run();
    expect(await m.result("safety-copy")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    m.tick(6 * HOUR);
    await m.run();
    expect((await m.result("safety-copy"))?.text).toBe("The copy program has not reported for 6 hours. Its last run was 23 Nov 2026 09:00 UTC.");

    const n = await setup({ checks: SAFETY });
    await n.deps.drafts.put(MARKER_KEY, new TextEncoder().encode(`demo-platform safety private ${"a".repeat(32)}\n`), { contentType: "text/plain" });
    await n.run();
    expect((await n.result("safety-copy"))?.text).toBe("set up, waiting for its first report");
    n.tick(6 * HOUR);
    await n.run();
    expect(await n.result("safety-copy")).toEqual({ result: "failed", text: "The copy program has not reported since its setup was found on 23 Nov 2026 09:00 UTC.", level: "urgent" });
    // A marker the safety copy never writes counts for nothing.
    const o = await setup({ checks: SAFETY });
    await o.deps.drafts.put(MARKER_KEY, new TextEncoder().encode("something else\n"), { contentType: "text/plain" });
    o.tick(7 * HOUR);
    await o.run();
    expect((await o.result("safety-copy"))?.text).toBe("not set up");
  });

  it("a side with no test recorded (null) is no failure by itself, and an alarm once the file has been healthy for 24 hours", async () => {
    const m = await setup({ checks: SAFETY });
    for (let i = 0; i < 24; i++) {
      await m.putStatus(status({ at: m.now(), priv: null, copies: [null, 45] }));
      await m.run();
      expect(await m.result("restore-test"), `hour ${i}`).toEqual({ result: "ok", text: "waiting for the first restore test", level: "urgent" });
      expect((await m.result("safety-copy"))?.result).toBe("ok");
      m.tick(HOUR);
    }
    await m.putStatus(status({ at: m.now(), priv: null }));
    await m.run();
    expect((await m.result("restore-test"))?.result).toBe("failed");
    expect(m.sent()[0].text).toContain("Side: private\nStep: no test recorded\nWhat happened: no restore test passed on 23 Nov 2026 or 24 Nov 2026\nLast test that passed: never\n");
  });

  it("a written 'busy' outcome is accepted as healthy, and a side's copies may be null until its first pass", async () => {
    const at = MONDAY + 9 * HOUR;
    const parsed = parseSafetyStatus(new TextEncoder().encode(JSON.stringify(status({ at, outcome: "busy", copies: [null, null], pub: null }))), at);
    expect(parsed?.run.outcome).toBe("busy");
    expect(parsed?.run.copies).toEqual({ private: null, public: null });
    expect(parsed?.tests.public).toBeNull();
    const m = await setup({ checks: SAFETY });
    await m.putStatus(status({ at: m.now(), outcome: "busy" }));
    await m.run();
    expect((await m.result("safety-copy"))?.result).toBe("ok");
  });

  it("a hostile status file is 'the status file could not be read', never a crash", async () => {
    const at = MONDAY + 9 * HOUR;
    const good = status({ at });
    const variants: unknown[] = [
      "",
      "not json",
      "[]",
      "null",
      new Uint8Array([0xff, 0xfe, 0x00]),
      new Uint8Array(STATUS_MAX_BYTES + 1).fill(0x20),
      JSON.stringify(good).replace("{", '{"__proto__":{},'),
      { ...good, v: 2 },
      { ...good, extra: 1 },
      { ...good, at: "yesterday" },
      { ...good, at: iso(at + 2 * HOUR) },
      { ...good, run: { ...(good.run as object), outcome: "fine" } },
      { ...good, run: { ...(good.run as object), held: ["private", "private"] } },
      { ...good, run: { ...(good.run as object), held: "private" } },
      { ...good, run: { ...(good.run as object), failedRunsInARow: -1 } },
      { ...good, run: { ...(good.run as object), failed: 1.5 } },
      { ...good, run: { ...(good.run as object), copies: { private: 1 } } },
      { ...good, tests: { private: (good.tests as Record<string, unknown>).private } },
      { ...good, tests: { ...(good.tests as object), public: { day: "2026-02-30", step: "passed", at: iso(at), lastPassedDay: null } } },
      { ...good, tests: { ...(good.tests as object), public: { day: day(at), step: "passed", at: iso(at), lastPassedDay: null, error: "line one\nline two" } } },
      { ...good, tests: { ...(good.tests as object), public: { day: day(at), step: "passed", at: iso(at), lastPassedDay: "2027-01-01" } } },
      { ...good, tests: { ...(good.tests as object), public: { day: day(at), step: "exploded", at: iso(at), lastPassedDay: null } } },
      // The suspicions are objects with a side and a short plain `why`; strings, other sides, long or multi-line text are refused.
      { ...good, run: { ...(good.run as object), suspicious: ["p/abc.png"] } },
      { ...good, run: { ...(good.run as object), suspicious: [{ side: "both", why: "x" }] } },
      { ...good, run: { ...(good.run as object), suspicious: [{ why: "" }] } },
      { ...good, run: { ...(good.run as object), suspicious: [{ why: "x".repeat(121) }] } },
      { ...good, run: { ...(good.run as object), suspicious: [{ why: "line\nbreak" }] } },
      { ...good, run: { ...(good.run as object), suspicious: [{ why: "hidden\u202emark" }] } },
      { ...good, run: { ...(good.run as object), suspicious: [{ why: "x", extra: 1 }] } },
      { ...good, run: { ...(good.run as object), copies: { private: null, public: "45" } } },
      { ...good, tests: { private: null, public: undefined } },
    ];
    for (const [i, v] of variants.entries()) {
      const bytes = v instanceof Uint8Array ? v : new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
      expect(parseSafetyStatus(bytes, at), `variant ${i}`).toBeNull();
    }
    expect(parseSafetyStatus(new TextEncoder().encode(JSON.stringify(good)), at)).not.toBeNull();
    // Through a run: one of them, on a site that had seen a good one.
    const m = await setup({ checks: SAFETY });
    await m.putStatus(good);
    await m.run();
    m.tick(HOUR);
    await m.putStatus(variants[11]);
    await m.run();
    expect(await m.result("safety-copy")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    expect(await m.result("restore-test")).toEqual({ result: "failed", text: "the status file could not be read", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot safety copy: needs a look", text: "the status file could not be read\n" }]);
    // Too large, read through the store: refused unread, the same line.
    m.tick(HOUR);
    await m.putStatus(variants[5]);
    expect((await m.run()).silent).toEqual([]);
    expect((await m.result("safety-copy"))?.text).toBe("the status file could not be read");
  });
});

describe("the weekly all-clear", () => {
  /** Runs once a day at 10:00 for the days given, each with both sides passed that day. */
  async function week(m: Awaited<ReturnType<typeof setup>>, days: number[]) {
    for (const d of days) {
      m.at(MONDAY + d * DAY + 10 * HOUR);
      await m.putStatus(status({ at: m.now(), copies: [100, 23] }));
      await m.run();
    }
  }

  it("on the Monday after a week of passes on both sides, once, in the approved words", async () => {
    const m = await setup({ checks: SAFETY });
    await week(m, [0, 1, 2, 3, 4, 5, 6]);
    expect(m.sent()).toEqual([]);
    await week(m, [7]);
    m.tick(HOUR);
    await m.run();
    expect(m.sent()).toEqual([
      {
        to: OPS,
        subject: "Mythicshot safety copy: all 7 daily tests passed",
        text: "Week of 23 Nov 2026: 7 of 7 restore tests passed on both sides. 123 files are in the copy.\nIf this mail ever fails to arrive on a Monday, treat that as an alarm.\n",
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
    const m = await setup({ billing: true });
    await m.run();
    expect(await m.result("timer-jobs")).toEqual({ result: "ok", text: "every timer job ran in time", level: "urgent" });
    // Billing on and mail on: both sweeps are expected, and neither has run for two days.
    m.tick(2 * DAY + 1);
    await m.run();
    expect((await m.result("timer-jobs"))?.text).toBe(
      "The billing sweep has not run since the monitor began watching it on 23 Nov 2026 09:00 UTC. The storage sweep has not run since the monitor began watching it on 23 Nov 2026 09:00 UTC. The monitor did not run from 23 Nov 2026 09:00 UTC to 25 Nov 2026 09:00 UTC.",
    );
    expect(m.sent()[0].subject).toBe("Mythicshot timer jobs: needs a look");
    for (const job of ["billing-sweep", "storage-sweep"] as const) {
      const st = jobRanStatement(job, m.now());
      await m.deps.db.run(st.sql, st.params);
    }
    m.tick(HOUR);
    await m.run();
    expect((await m.result("timer-jobs"))?.result).toBe("ok");
    expect(m.sent()[1]).toEqual({ to: OPS, subject: "Mythicshot timer jobs: back to normal", text: "The problem reported on 25 Nov 2026 is over. Every timer job ran in time.\n" });
    // Late: more than 48 hours since the billing sweep ran.
    m.tick(48 * HOUR);
    const st = jobRanStatement("storage-sweep", m.now());
    await m.deps.db.run(st.sql, st.params);
    await m.run();
    expect((await m.result("timer-jobs"))?.text).toMatch(/^The billing sweep has not run since 25 Nov 2026 09:00 UTC\. The monitor did not run/);
  });

  it("timer-jobs: a job not configured to exist is not watched", async () => {
    const m = await setup({ mail: false });
    await m.run();
    m.tick(5 * DAY);
    await m.run();
    // No billing and no mailer: neither sweep is expected; only the monitor's own gap is said.
    expect((await m.result("timer-jobs"))?.text).toBe("The monitor did not run from 23 Nov 2026 09:00 UTC to 28 Nov 2026 09:00 UTC.");
  });

  it("the sweeps note when they ran", async () => {
    const { billingSweep } = await import("../src/billing-sweep.ts");
    const { storageSweep } = await import("../src/storage-alert.ts");
    const m = await setup({ billing: true });
    await storageSweep(m.deps);
    await billingSweep(m.deps, { removal: false });
    expect(await m.deps.db.all("SELECT job, last_ran_at FROM job_run ORDER BY job")).toEqual([
      { job: "billing-sweep", last_ran_at: m.now() },
      { job: "storage-sweep", last_ran_at: m.now() },
    ]);
    // A dry run notes nothing.
    m.tick(HOUR);
    await storageSweep(m.deps, { dryRun: true });
    await billingSweep(m.deps, { removal: false, dryRun: true });
    expect((await m.deps.db.all<{ last_ran_at: number }>("SELECT last_ran_at FROM job_run")).every((r) => r.last_ran_at === m.now() - HOUR)).toBe(true);
  });

  it("outgoing-mail fails when the last three sends all failed, and is said to be over once a mail goes out again", async () => {
    const m = await setup();
    const record = async (ok: boolean) => {
      const st = mailOutcomeStatement(ok, m.now());
      await m.deps.db.run(st.sql, st.params);
    };
    await m.run({ store: "disk" });
    expect((await m.result("outgoing-mail"))?.text).toBe("no mail was sent yet");
    await record(true);
    await record(false);
    await record(false);
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect((await m.result("outgoing-mail"))?.result).toBe("ok");
    await record(false);
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect(await m.result("outgoing-mail")).toEqual({ result: "failed", text: "The last 3 mails the site tried to send all failed. The last one failed at 23 Nov 2026 10:00 UTC.", level: "urgent" });
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot outgoing mail: needs a look", text: "The last 3 mails the site tried to send all failed. The last one failed at 23 Nov 2026 10:00 UTC.\n" }]);
    await record(true);
    m.tick(HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()[1].subject).toBe("Mythicshot outgoing mail: back to normal");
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
    // A watch result is never mailed at once.
    expect(m.sent()).toEqual([]);
    state = "ok";
    m.at(MONDAY + DAY + 18 * HOUR);
    await run();
    m.at(MONDAY + 2 * DAY + 2 * HOUR);
    await run();
    m.tick(HOUR);
    await run();
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot: 1 check to watch on 24 Nov 2026", text: "These checks did not pass on 24 Nov 2026:\n- disk-space: warning, 90% used\n" }]);
    // The day after, with no watch result: none.
    m.at(MONDAY + 3 * DAY + 2 * HOUR);
    await run();
    expect(m.sent()).toHaveLength(1);
  });
});

describe("the sign-up digest", () => {
  /** An account made at `at` with an example.test address; its workspace's billing columns as given. */
  async function account(m: Awaited<ReturnType<typeof setup>>, email: string, at: number, ws: { status?: string; trial?: 0 | 1; cancelAt?: number } = {}) {
    const d: Deps = { ...m.deps, now: () => at };
    const made = await workspaceStatements(d, "W", email);
    await m.deps.db.batch(made.stmts);
    await m.deps.db.run("UPDATE workspace SET billing_trial = ?, subscription_status = ?, subscription_cancel_at = ?, stripe_subscription_id = ? WHERE id = ?", [
      ws.trial ?? 1,
      ws.status ?? null,
      ws.cancelAt ?? null,
      ws.status === undefined ? null : `sub_${made.workspaceId.slice(3)}`,
      made.workspaceId,
    ]);
    return made.workspaceId;
  }
  async function changed(m: Awaited<ReturnType<typeof setup>>, workspaceId: string, at: number, detail: { status: string; was: string; cancelling: 0 | 1 }) {
    await m.deps.db.batch([auditStatement({ ...m.deps, now: () => at }, { event: "billing_changed", workspaceId, detail: { ...detail, linked: 0 } })]);
  }

  it("for the previous UTC day: new accounts, plan changes and cancellations, and the totals, in the approved words, once", async () => {
    const m = await setup({ checks: [] });
    const sunday = MONDAY - DAY;
    m.at(sunday + 5 * HOUR);
    await m.run({ store: "disk" });
    // Monday's accounts: one at the first and one at the last millisecond of the day, one the next day.
    await account(m, "first@example.test", MONDAY);
    const paid = await account(m, "paid@example.test", MONDAY + DAY - 1, { status: "active" });
    await account(m, "tuesday@example.test", MONDAY + DAY);
    // Monday's changes: paid subscribed; an older one was set to end.
    const old = await account(m, "old@example.test", MONDAY - 40 * DAY, { status: "active", cancelAt: Date.parse("2026-12-20T00:00:00Z") });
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
    // Every run after that, that day and the next: never twice.
    for (let i = 0; i < 5; i++) {
      m.tick(HOUR);
      await m.run({ store: "disk" });
    }
    expect(m.sent()).toHaveLength(1);
    // The day with only "tuesday": its own digest on Wednesday.
    m.at(MONDAY + 2 * DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()[1].subject).toBe("Mythicshot: 1 new sign-ups on 24 Nov 2026");
  });

  it("a day with nothing sends nothing; a day with plan changes only gets the flagged subject", async () => {
    const m = await setup({ checks: [] });
    m.at(MONDAY - DAY);
    await m.run({ store: "disk" });
    m.at(MONDAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([]);
    expect((await m.result("sign-up-digest"))?.text).toBe("nothing to report for 22 Nov 2026");
    const ws = await account(m, "x@example.test", MONDAY - 20 * DAY, { status: "canceled" });
    await changed(m, ws, MONDAY + 3 * HOUR, { status: "canceled", was: "active", cancelling: 0 });
    m.at(MONDAY + DAY + HOUR);
    await m.run({ store: "disk" });
    expect(m.sent()).toEqual([{ to: OPS, subject: "Mythicshot: plan changes on 23 Nov 2026", text: "Plan changes\n- x@example.test: monthly to ended\n\nTotals: 1 accounts, 0 paying\n" }]);
  });

  it("catches up on missed days, oldest first, and never back-fills the days before its first run", async () => {
    const m = await setup({ checks: [] });
    await account(m, "before@example.test", MONDAY - 3 * DAY);
    m.at(MONDAY + HOUR);
    await m.run({ store: "disk" });
    // The first run covers the previous day only.
    expect(m.sent()).toEqual([]);
    await account(m, "a@example.test", MONDAY + HOUR);
    await account(m, "b@example.test", MONDAY + DAY + HOUR);
    // No run on Tuesday at all; Wednesday's first run sends Monday's and Tuesday's.
    m.at(MONDAY + 2 * DAY + 5 * HOUR);
    await m.run({ store: "disk" });
    expect(m.sent().map((x) => x.subject)).toEqual(["Mythicshot: 1 new sign-ups on 23 Nov 2026", "Mythicshot: 1 new sign-ups on 24 Nov 2026"]);
    expect(m.sent().map((x) => x.text).join("")).not.toContain("before@");
  });

  it("a digest whose send failed is tried at the next run; one handed over and then failed is never sent again", async () => {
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
    const deps: Deps = {
      ...n.deps,
      mail: {
        send: async (mail) => {
          if (fail) {
            fail = false;
            throw Object.assign(new Error("cut off"), { bodyWritten: true });
          }
          await real.send(mail);
        },
      },
    };
    const s = await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [] });
    expect(s.mailsUnconfirmed).toBe(1);
    n.tick(HOUR);
    await runMonitor(deps, { operatorTo: OPS, store: "disk", checks: [] });
    expect(n.sent()).toEqual([]);
  });

  it("names plans through one function: trial, monthly, ended and no plan", () => {
    const base = { trial: 1, admin: 0, own_allowance: null, subscription: null };
    expect(planName({ ...base, status: null })).toBe("trial");
    expect(planName({ ...base, status: "active" })).toBe("monthly");
    expect(planName({ ...base, status: "past_due" })).toBe("monthly");
    expect(planName({ ...base, status: "canceled" })).toBe("ended");
    expect(planName({ ...base, trial: 0, status: null })).toBe("no plan");
    expect(planName({ ...base, admin: 1, status: null })).toBe("no plan");
    expect(planName({ ...base, own_allowance: 5, status: null })).toBe("no plan");
  });
});

describe("the call budget", () => {
  it("a run within one invocation's budget stays under it, as the Worker's scheduled handler runs it", async () => {
    const m = await setup({ mail: false, billing: true });
    await m.putStatus(status({ at: m.now() - 7 * HOUR }));
    const lines: string[] = [];
    const first = await monitorWithinBudget(m.deps, { operatorTo: OPS, store: "r2" }, (l) => lines.push(l));
    expect(first.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(first.summary.stoppedEarly).toBe(false);
    expect(lines[0]).toBe("Monitor run done.");
    m.tick(DAY);
    const second = await monitorWithinBudget(m.deps, { operatorTo: OPS, store: "r2" }, () => {});
    expect(second.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });
});

describe("the monitor on Workers", () => {
  it("the scheduled handler runs it after the two sweeps, whatever they did; settings it cannot use make it do nothing", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as {
      scheduledMonitor(env: Record<string, unknown>): Promise<unknown>;
      operatorMailFromWorkerEnv(env: Record<string, unknown>): string | null;
      default: { scheduled(c: unknown, env: Record<string, unknown>, ctx: unknown): Promise<void> };
    };
    const untouchable = new Proxy(
      {},
      {
        get: () => {
          throw new Error("the database was used");
        },
      },
    );
    const env = { DB: untouchable, DRAFTS: untouchable, PUB: untouchable, OPERATOR_MAIL_TO: OPS };
    const errors: string[] = [];
    const logged: string[] = [];
    const error = console.error;
    const log = console.log;
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
    console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    try {
      expect(await entry.scheduledMonitor({ ...env, TOURS_HOST: "tours.example.com" })).toBeNull();
      await entry.default.scheduled({}, env, {});
    } finally {
      console.error = error;
      console.log = log;
    }
    expect(errors).toContain("monitor: a setting cannot be used; nothing was checked");
    // The database that cannot be used stops the monitor's run with one fixed line, after the sweeps had their turn.
    expect(errors).toContain("monitor: the scheduled run stopped on an unexpected error");
    expect(logged).toContain("Mail is off, so no storage mail was sent. Nothing was changed.");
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
