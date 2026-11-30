// The tick on the Worker (Plan 7c, src/cloudflare/entry.ts): ONE Cron Trigger every 15 minutes in
// wrangler.jsonc, and a scheduled handler that runs the tick, one job per invocation, the longest
// overdue first, each job on its own budget within one SUBREQUEST_BUDGET, a trial run as the job's dry
// run, a failed run failing the invocation with one fixed line, and nothing on a database without the
// schedule. The database is the harness's behind a stand-in for a D1 binding; the file stores refuse
// every use. Nothing is deployed and no call leaves the test runtime.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore } from "#harness";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { SCHEDULED_JOBS, readSchedule, slotAtOrBefore, type ScheduledJob } from "../src/jobs.ts";
import type { Db, Deps } from "../src/ports.ts";
import { TICK_NOT_READY } from "../src/tick.ts";

const WRANGLER = import.meta.glob("../wrangler.jsonc", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

type Entry = {
  WORKER_JOBS_PER_TICK: number;
  TICK_FAILED: string;
  default: { scheduled(c: unknown, env: Record<string, unknown>, ctx: unknown): Promise<void> };
};
const load = import.meta.glob("../src/cloudflare/entry.ts");
const entryOf = async () => (await load["../src/cloudflare/entry.ts"]()) as Entry;

const DAY = 24 * 3_600_000;
const untouchable = new Proxy({}, { get: () => { throw new Error("a file store was used"); } });

/** A stand-in for a D1 binding over the harness's database, counting every call the Worker makes. */
function d1Over(db: Db) {
  let calls = 0;
  const stmt = (sql: string, params: (string | number | null)[] = []) => ({
    sql,
    params,
    bind: (...p: (string | number | null)[]) => stmt(sql, p),
    all: async () => (calls++, { results: await db.all(sql, params) }),
    first: async () => (calls++, db.first(sql, params)),
    run: async () => (calls++, { meta: { changes: (await db.run(sql, params)).changes } }),
  });
  return {
    binding: { prepare: (sql: string) => stmt(sql), batch: async (list: { sql: string; params: (string | number | null)[] }[]) => (calls++, db.batch(list.map((s) => ({ sql: s.sql, params: s.params })))) },
    calls: () => calls,
  };
}

afterEach(() => vi.restoreAllMocks());

async function quietly<T>(work: () => Promise<T>): Promise<{ result: T | Error; logged: string[]; errors: string[] }> {
  const logged: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
  try {
    return { result: await work(), logged, errors };
  } catch (err) {
    return { result: err as Error, logged, errors };
  } finally {
    vi.restoreAllMocks();
  }
}

/** The jobs started; every job taken for a day ahead, except those given, which last took the slot `ago` before now. */
async function onlyDue(deps: Deps, due: Partial<Record<ScheduledJob, number>>): Promise<void> {
  await deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING", [Date.now(), Date.now()]);
  for (const job of SCHEDULED_JOBS) {
    const ago = due[job];
    await deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job = ?", [ago === undefined ? Date.now() + DAY : Date.now() - ago, job]);
  }
}

const history = (deps: Deps) => deps.db.all<{ job: string; outcome: string | null; started_by: string; summary: string | null }>("SELECT job, outcome, started_by, summary FROM job_history ORDER BY id");

describe("the Worker's one Cron Trigger", () => {
  it("wrangler.jsonc holds exactly one trigger, every 5 minutes, and the handler starts one job per tick", async () => {
    const text = WRANGLER["../wrangler.jsonc"];
    expect(text.match(/"crons"\s*:\s*\[[^\]]*\]/g)).toEqual(['"crons": ["*/5 * * * *"]']);
    expect((await entryOf()).WORKER_JOBS_PER_TICK).toBe(1);
  });
});

describe("the scheduled handler runs the tick", () => {
  it("one job per tick, the longest overdue first; recorded with its counts, within the call budget; the job left runs at the next tick", async () => {
    const { deps } = await makeDeps();
    // The Monitor missed its slots for three days, the upload clean-up for an hour.
    await onlyDue(deps, { monitor: 3 * DAY, "direct-sweep": 3_600_000 });
    const d1 = d1Over(deps.db);
    const entry = await entryOf();
    const env = { DB: d1.binding, DRAFTS: untouchable, PUB: untouchable };
    const first = await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, env, {}));
    expect(first.result).toBeUndefined();
    expect(d1.calls()).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    const runs = await history(deps);
    expect(runs.map((r) => [r.job, r.outcome, r.started_by])).toEqual([["monitor", "ok", "timer"]]);
    // Counts only: the checks it made, none failed (the safety copy is not set up here).
    expect(JSON.parse(runs[0].summary!)).toEqual(expect.objectContaining({ checks: expect.any(Number) }));
    expect(runs[0].summary).toMatch(/^\{("[a-z_]+":\d+,?)*\}$/);
    // The next tick: the clean-up, which waited.
    const before = d1.calls();
    await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, env, {}));
    expect(d1.calls() - before).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect((await history(deps)).map((r) => r.job)).toEqual(["monitor", "direct-sweep"]);
    // And then nothing is due: two calls, the read and the tick's note.
    const idle = d1.calls();
    await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, env, {}));
    expect(d1.calls() - idle).toBe(2);
    expect((await readSchedule(deps.db)).every((r) => r.running_since === null)).toBe(true);
  });

  it("a trial run is the job's dry run: the audit trim counts what it would remove whatever AUDIT_TRIM says, removes nothing, and is recorded as a trial", async () => {
    const { deps } = await makeDeps();
    await onlyDue(deps, {});
    const old = Date.now() - 400 * DAY;
    for (let i = 0; i < 3; i++) await deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'signin', NULL, NULL, NULL, NULL)", [`aud_${String(i).repeat(24)}`, old]);
    await deps.db.run("UPDATE job_schedule SET trial_queued_at = ? WHERE job = 'audit-trim'", [Date.now() - 60_000]);
    const entry = await entryOf();
    const r = await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, { DB: d1Over(deps.db).binding, DRAFTS: untouchable, PUB: untouchable }, {}));
    expect(r.result).toBeUndefined();
    expect(await history(deps)).toEqual([{ job: "audit-trim", outcome: "trial", started_by: "trial", summary: '{"would_remove":3}' }]);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit WHERE event = 'signin'"))!.n).toBe(3);
    expect(r.logged).toContain("Audit trim, dry run: nothing was deleted.");
  });

  it("a run that fails is recorded as failed and fails the invocation with one fixed line; the trim, which needs the database alone, still runs where settings cannot be used", async () => {
    const { deps } = await makeDeps();
    await onlyDue(deps, { "billing-sweep": 2 * DAY, "audit-trim": DAY });
    const entry = await entryOf();
    const env = { DB: d1Over(deps.db).binding, DRAFTS: untouchable, PUB: untouchable, STRIPE_API_KEY: "rk_test_FAKE" };
    const r = await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, env, {}));
    expect((r.result as Error).message).toBe(entry.TICK_FAILED);
    expect(r.errors).toEqual(["billing sweep: a setting cannot be used; nothing was swept", "tick: billing-sweep stopped on an unexpected error"]);
    for (const line of [...r.logged, ...r.errors]) expect(line).not.toContain("rk_test_FAKE");
    // The next tick: the trim, with AUDIT_TRIM off, says so and reads nothing.
    const next = await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, env, {}));
    expect(next.result).toBeUndefined();
    expect((await history(deps)).map((h) => [h.job, h.outcome, h.summary])).toEqual([["billing-sweep", "failed", null], ["audit-trim", "ok", '{"off":1}']]);
  });

  it("on a database migration 0037 has not reached, nothing runs and the invocation fails with the line that says to apply the migrations", async () => {
    const made = await makeDepsBefore((f) => f < "0037");
    const entry = await entryOf();
    const r = await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *" }, { DB: d1Over(made.deps.db).binding, DRAFTS: untouchable, PUB: untouchable }, {}));
    expect((r.result as Error).message).toBe(entry.TICK_FAILED);
    expect(r.errors).toEqual([TICK_NOT_READY]);
    expect(r.logged).toEqual([]);
  });

  it("before an admin starts the scheduled jobs, the handler notes that it ticked and runs nothing", async () => {
    const { deps } = await makeDeps();
    const d1 = d1Over(deps.db);
    const entry = await entryOf();
    const r = await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, { DB: d1.binding, DRAFTS: untouchable, PUB: untouchable }, {}));
    expect(r.result).toBeUndefined();
    expect(d1.calls()).toBe(2);
    expect(await history(deps)).toEqual([]);
    expect((await deps.db.first<{ started_at: number | null }>("SELECT started_at FROM job_tick"))!.started_at).toBeNull();
  });

  it("reads the slot at the trigger's scheduled time, not at the clock", async () => {
    const { deps } = await makeDeps();
    // Every job took its slot of now; at the scheduled time a day on, the daily jobs are due again.
    await onlyDue(deps, {});
    for (const row of await readSchedule(deps.db)) await deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job = ?", [slotAtOrBefore(Date.now(), row.every_minutes, row.at_minute), row.job]);
    const entry = await entryOf();
    const env = { DB: d1Over(deps.db).binding, DRAFTS: untouchable, PUB: untouchable };
    await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env, {}));
    const atNow = (await history(deps)).length;
    await quietly(() => entry.default.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() + DAY }, env, {}));
    expect((await history(deps)).length).toBe(atNow + 1);
  });
});
