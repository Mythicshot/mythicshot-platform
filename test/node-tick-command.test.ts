// The server command's tick (Plan 7c, src/node/admin.ts), run in this process on a database file in
// a scratch folder, as `cpanel.sh admin tick` runs it from the hosting's one cron line every 15
// minutes: it runs what the schedule says is due, every due job, once per slot, prints each job's own
// lines and one closing line, and records each run with counts only. The separate commands keep
// printing what they printed and record their run as their slot's run, so a hosting that still has
// the old cron lines neither runs a job twice nor shows it late. Node only. No mail is sent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SCHEDULED_JOBS, readSchedule, slotAtOrBefore, stateOf } from "../src/jobs.ts";
import { TICK_SAID, runAdmin } from "../src/node/admin.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import { FakeMailer } from "./fake-mail.ts";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const BASE_ENV = { SETUP_CODE: "made-up-setup-code-0123456789abcdef", SITE_HOST: "app.example.com" };
/** Monday 30 Nov 2026 09:00 UTC. */
const T0 = Date.UTC(2026, 10, 30, 9, 0);
const MIN = 60_000;

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A data folder with a migrated database; with `before`, only the migrations before it. */
async function site(before?: string) {
  const dir = mkdtempSync(join(tmpdir(), "demo-platform-test-tick-"));
  made.push(dir);
  let from = MIGRATIONS_DIR;
  if (before !== undefined) {
    from = join(dir, "migrations");
    mkdirSync(from);
    for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith(".sql") && f < before) copyFileSync(join(MIGRATIONS_DIR, f), join(from, f));
  }
  const db = new NodeDb(join(dir, "db.sqlite"));
  await migrate(db, from);
  db.close();
  return { dir, env: { DATA_DIR: dir, ...BASE_ENV } as NodeJS.ProcessEnv };
}

async function run(env: NodeJS.ProcessEnv, argv: string[], now?: number) {
  const lines: string[] = [];
  const code = await runAdmin(argv, env, (line) => lines.push(line), { makeMailer: () => new FakeMailer(), ...(now === undefined ? {} : { now: () => now }) });
  return { code, lines };
}

function rowsOf<T>(dir: string, sql: string, params: (string | number)[] = []): T[] {
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    return db.raw.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function exec(dir: string, sql: string, params: (string | number | null)[] = []): void {
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    db.raw.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

/** The scheduled jobs started, as by an admin's Start. */
function start(dir: string, at = T0 - 60_000): void {
  exec(dir, "INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at", [at, at]);
}

async function schedule(dir: string) {
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    return await readSchedule(db);
  } finally {
    db.close();
  }
}

describe("tick", () => {
  it("is in the usage, takes nothing after it, and on a database before migration 0037 says to update first and runs nothing", async () => {
    const s = await site();
    const help = (await run(s.env, ["--help"])).lines.join("\n");
    expect(help).toContain("  tick\n");
    expect(help).toContain("  billing-sweep [--dry-run | --force]");
    expect(help).toContain("  monitor [--force]");
    expect(help).toContain("Run it every 15 minutes");
    expect((await run(s.env, ["tick", "now"])).code).toBe(2);
    const old = await site("0037");
    expect(await run(old.env, ["tick"])).toEqual({ code: 1, lines: ["The database is from an older version. Update the site first."] });
  });

  it("until the jobs are started it only notes that it ticked, runs nothing and says so", async () => {
    const s = await site();
    expect(await run(s.env, ["tick"], T0)).toEqual({ code: 0, lines: ["Tick noted. The scheduled jobs are not started yet: start them on the Admin page."] });
    expect(rowsOf(s.dir, "SELECT last_at, started_at FROM job_tick")).toEqual([{ last_at: T0, started_at: null }]);
    expect(rowsOf(s.dir, "SELECT * FROM job_history")).toEqual([]);
  });

  it("run as its own file where process 1 is not the app, it refuses at once and runs nothing", async () => {
    const s = await site();
    start(s.dir);
    const lines: string[] = [];
    const code = await runAdmin(["tick"], s.env, (l) => lines.push(l), { auditTrim: { source: "process-one-unknown" } });
    expect([code, lines]).toEqual([1, [TICK_SAID.unknown]]);
    expect(rowsOf(s.dir, "SELECT * FROM job_history")).toEqual([]);
  });

  it("runs every job that is due once, prints its lines and one closing line, and records each run with counts only; the same tick again, or another in the same slot, runs nothing", async () => {
    const s = await site();
    start(s.dir);
    const first = await run(s.env, ["tick"], T0);
    expect(first.code).toBe(0);
    // Mail off, billing off, files on disk: each job's own lines, then the tick's.
    expect(first.lines).toContain("Billing is off on this site, so there is nothing to sweep. Nothing was changed.");
    expect(first.lines).toContain("Mail is off, so no storage mail was sent. Nothing was changed.");
    expect(first.lines).toContain("Monitor run done.");
    expect(first.lines.at(-1)).toBe("Tick done. Jobs run: 5. Failed: 0.");
    const runs = rowsOf<{ job: string; outcome: string; started_by: string; summary: string }>(s.dir, "SELECT job, outcome, started_by, summary FROM job_history ORDER BY id");
    expect(runs.map((r) => [r.job, r.outcome, r.started_by])).toEqual([
      ["monitor", "ok", "timer"],
      ["billing-sweep", "ok", "timer"],
      ["storage-sweep", "ok", "timer"],
      ["audit-trim", "ok", "timer"],
      ["direct-sweep", "ok", "timer"],
    ]);
    // With AUDIT_TRIM off the trim counts nothing in the record and says so, as on the Worker.
    expect(first.lines).toContain("Audit trim is off (AUDIT_TRIM is not on): nothing was read or deleted.");
    expect(runs.find((r) => r.job === "billing-sweep")!.summary).toBe('{"billing_off":1}');
    expect(runs.find((r) => r.job === "storage-sweep")!.summary).toBe('{"mail_off":1}');
    expect(runs.find((r) => r.job === "audit-trim")!.summary).toBe('{"off":1}');
    for (const r of runs) expect(r.summary).toMatch(/^\{("[a-z_]+":\d+,?)*\}$/);
    expect(await run(s.env, ["tick"], T0)).toEqual({ code: 0, lines: ["Tick done. Nothing was due."] });
    expect((await run(s.env, ["tick"], T0 + 14 * MIN)).lines).toEqual(["Tick done. Nothing was due."]);
    // At 09:15: the billing sweep's own slot. The Monitor's is 10:00, the clean-up's every quarter hour.
    const next = await run(s.env, ["tick"], T0 + 15 * MIN);
    expect(next.lines.at(-1)).toBe("Tick done. Jobs run: 2. Failed: 0.");
    expect(rowsOf<{ job: string }>(s.dir, "SELECT job FROM job_history ORDER BY id").slice(5).map((r) => r.job)).toEqual(["direct-sweep", "billing-sweep"]);
  });

  it("a job that fails is recorded as failed, the others still run, and the tick ends with exit code 1", async () => {
    const s = await site();
    start(s.dir);
    // A file store setting that cannot be used stops the jobs that need the files; the trim needs only the database.
    const env = { ...s.env, FILE_STORE: "r2" };
    const r = await run(env, ["tick"], T0);
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe("Tick done. Jobs run: 5. Failed: 4.");
    const runs = rowsOf<{ job: string; outcome: string }>(s.dir, "SELECT job, outcome FROM job_history ORDER BY id");
    expect(Object.fromEntries(runs.map((x) => [x.job, x.outcome]))).toEqual({ "billing-sweep": "failed", "storage-sweep": "failed", "audit-trim": "ok", monitor: "failed", "direct-sweep": "failed" });
    for (const line of r.lines) expect(line).not.toContain(BASE_ENV.SETUP_CODE);
  });

  it("a trial run queued from the Admin page is the job's dry run: nothing changes, and it is recorded as a trial", async () => {
    const s = await site();
    start(s.dir);
    for (const job of SCHEDULED_JOBS) exec(s.dir, "UPDATE job_schedule SET claimed_slot = ? WHERE job = ?", [T0 + 86_400_000, job]);
    exec(s.dir, "UPDATE job_schedule SET trial_queued_at = ? WHERE job = 'storage-sweep'", [T0 - MIN]);
    const r = await run(s.env, ["tick"], T0);
    expect(r.code).toBe(0);
    expect(rowsOf(s.dir, "SELECT job, outcome, started_by FROM job_history")).toEqual([{ job: "storage-sweep", outcome: "trial", started_by: "trial" }]);
    expect((await schedule(s.dir)).find((x) => x.job === "storage-sweep")!.trial_queued_at).toBeNull();
  });
});

describe("the separate commands, still run by their own cron lines", () => {
  it("print what they printed, record their run started by the timer, and count as their slot's run: a tick after them does not run them again and none is late", async () => {
    const s = await site();
    const storage = await run(s.env, ["storage-sweep"]);
    expect(storage).toEqual({ code: 0, lines: ["Mail is off, so no storage mail was sent. Nothing was changed."] });
    const billing = await run(s.env, ["billing-sweep"]);
    expect(billing).toEqual({ code: 0, lines: ["Billing is off on this site, so there is nothing to sweep. Nothing was changed."] });
    expect((await run(s.env, ["audit-trim"])).code).toBe(0);
    expect((await run(s.env, ["monitor"])).code).toBe(0);
    const runs = rowsOf<{ job: string; outcome: string; started_by: string; ended_at: number | null }>(s.dir, "SELECT job, outcome, started_by, ended_at FROM job_history ORDER BY id");
    expect(runs.map((r) => [r.job, r.outcome, r.started_by])).toEqual([
      ["storage-sweep", "ok", "timer"],
      ["billing-sweep", "ok", "timer"],
      ["audit-trim", "ok", "timer"],
      ["monitor", "ok", "timer"],
    ]);
    expect(runs.every((r) => r.ended_at !== null)).toBe(true);
    const rows = await schedule(s.dir);
    const now = Date.now();
    for (const job of ["storage-sweep", "billing-sweep", "audit-trim", "monitor"] as const) {
      const row = rows.find((r) => r.job === job)!;
      // Its run counts for the slot nearest to it: the one it ran in, or the next when that is less than half a period away.
      expect(row.claimed_slot!, job).toBeGreaterThanOrEqual(slotAtOrBefore(now, row.every_minutes, row.at_minute));
      expect(stateOf(row, now), job).toMatchObject({ due: false, late: false, running: false });
    }
    // A tick meanwhile (before an admin starts the scheduled jobs) only notes that it ticked.
    const tick = await run(s.env, ["tick"]);
    expect(tick.lines).toEqual([TICK_SAID.notStarted]);
  });

  it("once the jobs are started, each runs nothing without a flag and says the scheduled jobs run it now; --dry-run works as before; --force runs it by hand, recorded as such, never beside a run of the same job", async () => {
    const s = await site();
    start(s.dir, Date.now() - 60_000);
    for (const [argv, word] of [[["billing-sweep"], "The billing sweep"], [["storage-sweep"], "The storage sweep"], [["audit-trim"], "The audit trim"], [["monitor"], "The monitor"]] as const) {
      expect(await run(s.env, [...argv]), argv[0]).toEqual({ code: 0, lines: [`${word} is run by the scheduled jobs now; this line can be removed. Use --force to run it by hand.`] });
    }
    expect(rowsOf(s.dir, "SELECT * FROM job_history")).toEqual([]);
    expect((await run(s.env, ["storage-sweep", "--dry-run"])).lines).toEqual(["Mail is off, so no storage mail was sent. Nothing was changed."]);
    expect(await run(s.env, ["storage-sweep", "--force"])).toEqual({ code: 0, lines: ["Mail is off, so no storage mail was sent. Nothing was changed."] });
    expect(rowsOf(s.dir, "SELECT job, outcome, started_by FROM job_history")).toEqual([{ job: "storage-sweep", outcome: "ok", started_by: "manual" }]);
    // While a run of the monitor holds its mark, --force does nothing and says so.
    exec(s.dir, "UPDATE job_schedule SET running_since = ? WHERE job = 'monitor'", [Date.now() - 60_000]);
    expect(await run(s.env, ["monitor", "--force"])).toEqual({ code: 1, lines: ["The monitor is running just now. Nothing was done; run this again in a minute."] });
    for (const argv of [["audit-trim", "--dry-run", "--force"], ["billing-sweep", "--force", "--dry-run"], ["monitor", "--force", "--force"]]) expect((await run(s.env, argv)).code, argv.join(" ")).toBe(2);
  });

  it("an audit trim stopped by a safety limit exits 1 as before and is recorded as a run that said why", async () => {
    const s = await site();
    // Every row due: the trim refuses.
    for (let i = 0; i < 3; i++) exec(s.dir, "INSERT INTO audit (id, at, event) VALUES (?, ?, 'signin')", [`aud_${String(i).repeat(24)}`, Date.now() - 400 * 86_400_000]);
    const r = await run({ ...s.env, AUDIT_TRIM: "on" }, ["audit-trim"]);
    expect(r.code).toBe(1);
    expect(rowsOf(s.dir, "SELECT outcome, summary FROM job_history WHERE job = 'audit-trim'")).toEqual([{ outcome: "ok", summary: '{"would_remove":3,"refused":1,"keep_days":365,"admin_keep_days":2555}' }]); // with the days it keeps rows: the trim was on (src/audit-view.ts reads them)
  });

  it("after Start, with no tick for 45 minutes, a separate command runs its job after all, with the normal claim, and says so", async () => {
    const s = await site();
    // Started an hour ago; the last tick an hour ago too.
    start(s.dir, Date.now() - 3_600_000);
    expect(await run(s.env, ["billing-sweep"])).toEqual({ code: 0, lines: ["The billing sweep: the timer has not ticked for 45 minutes, so this line ran it.", "Billing is off on this site, so there is nothing to sweep. Nothing was changed."] });
    expect(await run(s.env, ["storage-sweep"])).toEqual({ code: 0, lines: ["The storage sweep: the timer has not ticked for 45 minutes, so this line ran it.", "Mail is off, so no storage mail was sent. Nothing was changed."] });
    expect(rowsOf(s.dir, "SELECT job, started_by FROM job_history ORDER BY id")).toEqual([{ job: "billing-sweep", started_by: "timer" }, { job: "storage-sweep", started_by: "timer" }]);
  });

  it("jobs-stop is the way back: it clears the start, is audited under the operator, and the separate commands run their jobs again", async () => {
    const s = await site();
    start(s.dir, Date.now() - 60_000);
    expect((await run(s.env, ["monitor"])).lines[0]).toMatch(/is run by the scheduled jobs now/);
    expect(await run(s.env, ["jobs-stop"])).toEqual({ code: 0, lines: ["The scheduled jobs are stopped: the tick only notes that it ran, and the separate commands run their jobs again."] });
    expect(rowsOf(s.dir, "SELECT started_at, started_by FROM job_tick")).toEqual([{ started_at: null, started_by: null }]);
    expect(rowsOf(s.dir, "SELECT event, user_id FROM audit WHERE event = 'jobs_stopped'")).toEqual([{ event: "jobs_stopped", user_id: "usr_000000000000000000000000" }]);
    expect(await run(s.env, ["jobs-stop"])).toEqual({ code: 0, lines: ["The scheduled jobs were not started. Nothing was changed."] });
    expect((await run(s.env, ["storage-sweep"])).lines).toEqual(["Mail is off, so no storage mail was sent. Nothing was changed."]);
    expect((await run(s.env, ["tick"])).lines).toEqual([TICK_SAID.notStarted]);
    expect((await run(s.env, ["jobs-stop", "now"])).code).toBe(2);
  });

  it("when the start cannot be read for any reason but a missing table, a separate command runs nothing, says so and exits 1, never started or started", async () => {
    const { commandState } = await import("../src/jobs.ts");
    const broken = { first: async () => { throw new Error("database is locked"); } };
    expect(await commandState(broken, Date.now())).toEqual({ started: false, timerStopped: false, unreadable: true });
    const missing = { first: async () => { throw new Error("no such table: job_tick"); } };
    expect(await commandState(missing, Date.now())).toEqual({ started: false, timerStopped: false, unreadable: false });
    for (const started of [false, true]) {
      const s = await site();
      if (started) start(s.dir, Date.now() - 60_000);
      // The read of the start fails (here a column it reads is gone, as any read error but a missing table would).
      exec(s.dir, "ALTER TABLE job_tick RENAME COLUMN started_at TO started_at_gone");
      expect(await run(s.env, ["billing-sweep"]), String(started)).toEqual({ code: 1, lines: ["Could not tell whether the scheduled jobs are started. Nothing was run."] });
      expect(rowsOf(s.dir, "SELECT * FROM job_history")).toEqual([]);
    }
  });

  it("after Start, with no tick for 45 minutes, an old line runs nothing for a job paused on the card, and says so", async () => {
    const s = await site();
    start(s.dir, Date.now() - 3_600_000);
    exec(s.dir, "UPDATE job_schedule SET enabled = 0, paused_at = ? WHERE job = 'billing-sweep'", [Date.now() - 3_600_000]);
    expect(await run(s.env, ["billing-sweep"])).toEqual({ code: 0, lines: ["The billing sweep is paused on the Admin page, so this line did not run it."] });
    expect(rowsOf(s.dir, "SELECT * FROM job_history")).toEqual([]);
  });

  it("the 45-minute fallback takes a real claim: when the tick comes back and runs the slot first, the old line runs nothing; and the other way round", async () => {
    const s = await site();
    start(s.dir, Date.now() - 3_600_000);
    // The tick comes back and takes the storage sweep's nearest slot; then the old line runs nothing.
    const { slotAtOrBefore, slotAfter } = await import("../src/jobs.ts");
    const now = Date.now();
    const row = (await schedule(s.dir)).find((r) => r.job === "storage-sweep")!;
    const after = slotAfter(now, row.every_minutes, row.at_minute);
    const nearest = after - now < (row.every_minutes * MIN) / 2 ? after : slotAtOrBefore(now, row.every_minutes, row.at_minute);
    exec(s.dir, "UPDATE job_schedule SET claimed_slot = ? WHERE job = 'storage-sweep'", [nearest]);
    expect(await run(s.env, ["storage-sweep"])).toEqual({ code: 0, lines: ["The storage sweep ran in its slot already. Nothing was run."] });
    // A run that holds the mark: nothing either.
    exec(s.dir, "UPDATE job_schedule SET claimed_slot = NULL, running_since = ? WHERE job = 'storage-sweep'", [Date.now() - 60_000]);
    expect((await run(s.env, ["storage-sweep"])).lines).toEqual(["The storage sweep ran in its slot already. Nothing was run."]);
    // The old line first: it takes the slot, and the tick that comes back does not run the job for it.
    exec(s.dir, "UPDATE job_schedule SET running_since = NULL WHERE job = 'storage-sweep'");
    expect((await run(s.env, ["storage-sweep"])).lines[0]).toBe("The storage sweep: the timer has not ticked for 45 minutes, so this line ran it.");
    expect((await schedule(s.dir)).find((r) => r.job === "storage-sweep")!.claimed_slot).toBe(nearest);
    const tick = await run(s.env, ["tick"]);
    expect(tick.lines.filter((l) => l.startsWith("Mail is off, so no storage mail"))).toEqual([]);
  });

  it("a trim stopped by its safety limit from the tick keeps its record ok with its reason, and the tick exits 1 as the command does", async () => {
    const s = await site();
    start(s.dir);
    for (const job of SCHEDULED_JOBS) exec(s.dir, "UPDATE job_schedule SET claimed_slot = ? WHERE job = ?", [job === "audit-trim" ? 0 : T0 + 86_400_000, job]);
    for (let i = 0; i < 3; i++) exec(s.dir, "INSERT INTO audit (id, at, event) VALUES (?, ?, 'signin')", [`aud_${String(i).repeat(24)}`, Date.now() - 400 * 86_400_000]);
    const r = await run({ ...s.env, AUDIT_TRIM: "on" }, ["tick"], T0);
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe("Tick done. Jobs run: 1. Failed: 0.");
    expect(rowsOf(s.dir, "SELECT outcome, summary FROM job_history WHERE job = 'audit-trim'")).toEqual([{ outcome: "ok", summary: '{"would_remove":3,"refused":1,"keep_days":365,"admin_keep_days":2555}' }]); // with the days it keeps rows: the trim was on (src/audit-view.ts reads them)
  });

  it("a dry run records nothing and claims nothing", async () => {
    const s = await site();
    for (const argv of [["billing-sweep", "--dry-run"], ["storage-sweep", "--dry-run"], ["audit-trim", "--dry-run"]]) expect((await run(s.env, argv)).code, argv.join(" ")).toBe(0);
    expect(rowsOf(s.dir, "SELECT * FROM job_history")).toEqual([]);
    expect((await schedule(s.dir)).every((r) => r.claimed_slot === null)).toBe(true);
  });

  it("on a database before migration 0037 they work as before and record nothing", async () => {
    const s = await site("0037");
    expect(await run(s.env, ["storage-sweep"])).toEqual({ code: 0, lines: ["Mail is off, so no storage mail was sent. Nothing was changed."] });
    expect((await run(s.env, ["monitor"])).code).toBe(0);
  });
});
