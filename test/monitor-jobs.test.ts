// The monitor and the scheduled jobs (Plan 7c, src/monitor.ts, src/monitor-checks.ts) on both
// targets: a paused job is never alarmed as a job that did not run, and the monitor mail names it
// once a week while it stays paused; once the tick runs, a job late by its schedule is named in the
// timer jobs' mail; before the tick has ever run, and on a database without the schedule, the
// monitor says exactly what it said before. Every test runs on an injected clock.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore } from "#harness";
import { jobEndedStatement, jobRanStatement } from "../src/job-runs.ts";
import { runMonitor, type Check, type MonitorOptions } from "../src/monitor.ts";
import { timerJobsCheck } from "../src/monitor-checks.ts";
import type { Deps } from "../src/ports.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = "ops@example.test";
/** Monday 30 Nov 2026, 10:00 UTC. */
const MONDAY = Date.UTC(2026, 10, 30, 10, 0);
const CHECKS: readonly Check[] = [timerJobsCheck];

async function setup(make: () => Promise<Awaited<ReturnType<typeof makeDeps>>> = () => makeDeps()) {
  const made = await make();
  let t = MONDAY;
  const deps: Deps = { ...made.deps, now: () => t };
  // The monitor's own run an hour ago, ended, so its own interval raises nothing.
  for (const st of [jobRanStatement("monitor", t - HOUR), jobEndedStatement("monitor", t - HOUR)]) await deps.db.run(st.sql, st.params);
  const run = (o: Partial<MonitorOptions> = {}) => runMonitor(deps, { operatorTo: OPS, store: "disk", checks: CHECKS, ...o });
  const result = async () => deps.db.first<{ result: string; text: string }>("SELECT result, text FROM monitor_check WHERE name = 'timer-jobs'");
  return { ...made, deps, run, result, at: (ms: number) => void (t = ms), now: () => t, sent: () => made.mail.sent.map((m) => ({ subject: m.subject, text: m.text })) };
}

describe("the monitor and the scheduled jobs", () => {
  it("a job paused on the Admin page is not alarmed as a job that did not run", async () => {
    const m = await setup();
    // Mail is on, so the storage sweep is expected; it has not run for three days.
    for (const st of [jobRanStatement("storage-sweep", m.now() - 3 * DAY), jobEndedStatement("storage-sweep", m.now() - 3 * DAY)]) await m.deps.db.run(st.sql, st.params);
    await m.run();
    expect((await m.result())!.text).toBe(`The storage sweep has not run since 27 Nov 2026 10:00 UTC.`);
    await m.deps.db.run("UPDATE job_schedule SET enabled = 0, paused_at = ? WHERE job = 'storage-sweep'", [m.now()]);
    await m.deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?)", [m.now(), m.now()]);
    // Started; the other jobs took their slots, so none is late by its schedule.
    await m.deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job <> 'storage-sweep'", [m.now() + 2 * DAY]);
    m.at(m.now() + HOUR);
    await m.run();
    expect(await m.result()).toEqual({ result: "ok", text: "every timer job ran in time" });
  });

  it("the monitor mail names a paused job once a week while it stays paused, in one sentence each", async () => {
    const m = await setup();
    // The trim was paused on the 28th; its schedule was changed later, on the 30th, which leaves since when it is paused as it was.
    await m.deps.db.run("UPDATE job_schedule SET enabled = 0, paused_at = ?, changed_at = ? WHERE job = 'audit-trim'", [Date.UTC(2026, 10, 28, 14, 0), Date.UTC(2026, 10, 30, 8, 0)]);
    await m.deps.db.run("UPDATE job_schedule SET enabled = 0, paused_at = ? WHERE job = 'billing-sweep'", [Date.UTC(2026, 10, 29, 8, 30)]);
    await m.deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?)", [m.now(), m.now()]);
    await m.run();
    const paused = (all: { subject: string; text: string }[]) => all.filter((x) => x.subject === "Mythicshot timer jobs: paused");
    expect(paused(m.sent())).toEqual([
      { subject: "Mythicshot timer jobs: paused", text: "The billing sweep is paused since 29 Nov 2026 08:30 UTC.\nThe audit trim is paused since 28 Nov 2026 14:00 UTC.\n" },
    ]);
    // Every hour until the week ends (Sunday, midnight UTC): no second mail.
    for (let h = 1; MONDAY + h * HOUR < MONDAY - 10 * HOUR + 7 * DAY; h++) {
      m.at(MONDAY + h * HOUR);
      await m.run();
    }
    expect(paused(m.sent()).length).toBe(1);
    // The next Monday: again, while one is still paused.
    await m.deps.db.run("UPDATE job_schedule SET enabled = 1, paused_at = NULL WHERE job = 'billing-sweep'");
    m.at(MONDAY + 7 * DAY);
    await m.run();
    expect(paused(m.sent()).map((x) => x.text)).toEqual([expect.any(String), "The audit trim is paused since 28 Nov 2026 14:00 UTC.\n"]);
    // Nothing paused: no mail.
    await m.deps.db.run("UPDATE job_schedule SET enabled = 1, paused_at = NULL");
    m.at(MONDAY + 14 * DAY);
    await m.run();
    expect(paused(m.sent()).length).toBe(2);
  });

  it("once the jobs are started and the tick runs, a job late by its schedule is named in the timer jobs' mail; before that, nothing changes", async () => {
    const m = await setup();
    // The audit trim last took yesterday's 09:45 slot; today's was due at 09:45.
    await m.deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job = 'audit-trim'", [Date.UTC(2026, 10, 29, 9, 45)]);
    for (const job of ["billing-sweep", "storage-sweep", "direct-sweep", "monitor"]) await m.deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job = ?", [MONDAY + DAY, job]);
    for (const st of [jobRanStatement("storage-sweep", m.now() - HOUR), jobEndedStatement("storage-sweep", m.now() - HOUR)]) await m.deps.db.run(st.sql, st.params);
    // No tick yet: the old rules alone.
    m.at(Date.UTC(2026, 10, 30, 10, 30));
    await m.run();
    expect(await m.result()).toEqual({ result: "ok", text: "every timer job ran in time" });
    // The tick ran a few minutes ago, but the jobs are not started: still the old rules alone.
    await m.deps.db.run("INSERT INTO job_tick (id, last_at) VALUES (1, ?)", [m.now() - 5 * 60_000]);
    await m.run();
    expect(await m.result()).toEqual({ result: "ok", text: "every timer job ran in time" });
    // Started: the trim is late.
    await m.deps.db.run("UPDATE job_tick SET started_at = ?", [m.now() - 4 * 60_000]);
    m.at(Date.UTC(2026, 10, 30, 10, 31));
    await m.run();
    expect(await m.result()).toEqual({ result: "failed", text: "The audit trim should have run at 30 Nov 2026 09:45 UTC and has not." });
    expect(m.sent().some((x) => x.text.includes("The audit trim should have run at 30 Nov 2026 09:45 UTC and has not."))).toBe(true);
    // It ran: over.
    await m.deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job = 'audit-trim'", [Date.UTC(2026, 10, 30, 9, 45)]);
    m.at(Date.UTC(2026, 10, 30, 11, 31));
    await m.run();
    expect(await m.result()).toEqual({ result: "ok", text: "every timer job ran in time" });
  });

  it("after jobs-stop (not started), a job paused earlier is watched again and named in no paused mail; the paused flag stays for a new Start", async () => {
    const m = await setup();
    await m.deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, NULL)", [m.now()]);
    await m.deps.db.run("UPDATE job_schedule SET enabled = 0, paused_at = ? WHERE job = 'storage-sweep'", [m.now() - DAY]);
    for (const st of [jobRanStatement("storage-sweep", m.now() - 3 * DAY), jobEndedStatement("storage-sweep", m.now() - 3 * DAY)]) await m.deps.db.run(st.sql, st.params);
    await m.run();
    expect((await m.result())!.text).toBe("The storage sweep has not run since 27 Nov 2026 10:00 UTC.");
    expect(m.sent().filter((x) => x.subject === "Mythicshot timer jobs: paused")).toEqual([]);
    expect((await m.deps.db.first<{ enabled: number }>("SELECT enabled FROM job_schedule WHERE job = 'storage-sweep'"))!.enabled).toBe(0);
  });

  it("on a database without the schedule, the monitor runs and says what it said before", async () => {
    const m = await setup(() => makeDepsBefore((f) => f < "0037"));
    const s = await m.run();
    expect(s.errors).toEqual([]);
    expect(await m.result()).toEqual({ result: "ok", text: "every timer job ran in time" });
  });
});
