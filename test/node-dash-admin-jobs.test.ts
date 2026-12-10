// The Admin page's "Scheduled jobs" card (Plan 7c, src/dash/admin-jobs.ts), its scripts run under
// Node against the page's own HTML (test/node-admin-page.ts): the mockup's six states, all well, a
// job late, a job failed, a job paused, changing a job and past runs, in the viewer's own time zone;
// what each button sends; the Monitor without a switch, a trial run or an At; and no card on a site
// whose database does not have the schedule yet. Node only: the Workers runtime runs no code from a
// string. Times are read in this machine's zone, as a browser reads them in its own.
import { afterEach, describe, expect, it } from "vitest";
import { FakeElement } from "./pages-dom.ts";
import { NO_AUDIT, NO_JOBS, answers, checkTabs, drain, list, MOCKUP, openAdmin, session, summary, MOCKUP_USED, STANDARD, inviteList, type Answer, type Fetched } from "./node-admin-page.ts";

afterEach(checkTabs);

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The server's clock: today at 09:12 UTC. */
const NOW = Date.UTC(2026, 10, 30, 9, 12);
const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
/** Today's moment of a UTC minute of the day. */
const at = (minute: number) => Date.UTC(2026, 10, 30) + minute * MIN;

type Job = Record<string, unknown>;
const run = (started: number, summary: Record<string, number> | null, outcome = "ok", by = "timer") => ({ started_at: started, ended_at: started + 1000, outcome, started_by: by, summary });
const job = (name: string, over: Job): Job => ({
  job: name,
  enabled: true,
  every_minutes: 1440,
  at_minute: 0,
  choices: [1440, 720, 360],
  can_pause: true,
  has_at: true,
  has_trial: true,
  changed_at: null,
  changed_by: null,
  paused_at: null,
  paused_by: null,
  running: false,
  late: false,
  due_since: null,
  next_at: null,
  run_queued: false,
  trial_queued: false,
  last_run: null,
  last_trial: null,
  ...over,
});

/** The mockup's "All well": the Monitor 12 minutes ago, the sweeps and the trim this morning, the clean-up 4 minutes ago. */
function allWell(): Job[] {
  return [
    job("monitor", { every_minutes: 60, choices: [15, 30, 60, 180, 360], can_pause: false, has_at: false, has_trial: false, last_run: run(NOW - 12 * MIN, { checks: 4 }), next_at: at(600) }),
    job("billing-sweep", { at_minute: 555, last_run: run(at(555) - DAY, { warned: 2 }), next_at: at(555) }),
    job("storage-sweep", { at_minute: 570, last_run: run(at(570) - DAY, {}), next_at: at(570) }),
    job("audit-trim", { at_minute: 585, last_run: run(at(585) - DAY, { removed: 312 }), next_at: at(585) }),
    job("direct-sweep", { every_minutes: 15, choices: [15, 30, 60], has_at: false, last_run: run(NOW - 4 * MIN, { removed: 3 }), next_at: NOW + 3 * MIN }),
  ];
}

const jobsAnswer = (jobs: Job[], over: Record<string, unknown> = {}): Answer => ({ status: 200, json: { ready: true, now: NOW, tick_at: NOW - 2 * MIN, started_at: NOW - DAY, jobs, ...over } });

function page(jobs: Job[] | Answer[], extra: Record<string, Answer | Answer[] | ((req: Fetched) => Answer)> = {}) {
  const given = (jobs as unknown[])[0];
  const list0 = given === "network" || (typeof given === "object" && given !== null && "status" in given) ? (jobs as Answer[]) : jobsAnswer(jobs as Job[]);
  return openAdmin(answers({ "GET /api/v1/session": session(true), "GET /api/v1/admin/summary": summary(3, MOCKUP_USED, STANDARD), "GET /api/v1/admin/accounts": list(MOCKUP), "GET /api/v1/admin/invites": inviteList([]), "GET /api/v1/admin/audit*": NO_AUDIT, "GET /api/v1/admin/jobs": list0, ...extra }));
}

const elements = (e: FakeElement) => e.children.filter((c): c is FakeElement => c instanceof FakeElement);
const rowsOf = (tab: ReturnType<typeof page>) => elements(tab.$("jobs-rows"));
/** A row's cells as the eye reads them: each cell's texts, joined by " | ". */
const cellsOf = (row: FakeElement) => elements(row).map((td) => td.all().filter((e) => e.children.every((c) => !(c instanceof FakeElement))).map((e) => e.textContent).filter((t) => t !== "").join(" | ") || td.textContent);
const tags = (tab: ReturnType<typeof page>) => elements(tab.$("jobs-tags")).map((t) => [t.className, t.textContent]);
const notes = (tab: ReturnType<typeof page>) => elements(tab.$("jobs-notes")).map((n) => n.textContent);
const button = (row: FakeElement, text: string) => row.all().find((e) => e.tagName === "button" && e.textContent === text)!;

describe("the scheduled jobs card", () => {
  it("all well: every job with what it does, how often in the viewer's time, its last run and what it did, its next run; the intro names the viewer's zone", async () => {
    const tab = page(allWell());
    await drain(tab);
    expect(tab.$("jobs").shown).toBe(true);
    expect(tags(tab)).toEqual([["tag ok", "All running"]]);
    expect(notes(tab)).toEqual([]);
    expect(tab.$("jobs-zone").textContent).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const rows = rowsOf(tab).map(cellsOf);
    expect(rows[0]).toEqual(["Monitor | Checks the service and mails you when something is wrong", "Every hour", "12 minutes ago | All checks passed", "In 48 minutes", "Change"]);
    expect(rows[1][0]).toBe("Billing sweep | Warnings and removals after a subscription ends");
    expect(rows[1][1]).toBe(`Every day at ${clock(at(555))}`);
    expect(rows[1][2]).toMatch(/ \| 2 warnings sent, nothing removed$/);
    expect(rows[2][2]).toMatch(/ \| Nothing to do$/);
    expect(rows[3][2]).toMatch(/ \| 312 records removed$/);
    expect(rows[4]).toEqual(["Upload clean-up | Removes parts of uploads that were never finished", "Every 15 minutes", "4 minutes ago | 3 parts removed", "In 3 minutes", "Change"]);
  });

  it("a job late: its tag, its one-sentence note, Late by and Trying again in", async () => {
    const jobs = allWell();
    jobs[1] = job("billing-sweep", { at_minute: 555, late: true, due_since: NOW - 3 * HOUR, last_run: run(NOW - DAY - 3 * HOUR, { warned: 2 }), next_at: NOW + 3 * MIN });
    const tab = page(jobs);
    await drain(tab);
    expect(tags(tab)).toEqual([["tag warn", "1 late"]]);
    expect(notes(tab)).toEqual([`The billing sweep should have run at ${clock(NOW - 3 * HOUR)} and has not. It is tried again every 15 minutes. If it stays late, the next monitor mail says so.`]);
    const row = cellsOf(rowsOf(tab)[1]);
    expect(row[2]).toMatch(/ \| Late by 3 hours$/);
    expect(row[3]).toBe("Trying again in 3 minutes");
  });

  it("a job failed: its tag, its note, Failed, and Run now on its row, which queues it and says so", async () => {
    const jobs = allWell();
    jobs[2] = job("storage-sweep", { at_minute: 570, last_run: run(NOW - 30 * MIN, null, "failed"), next_at: at(570) + DAY });
    const tab = page(jobs, { "POST /api/v1/admin/jobs/storage-sweep/run": { status: 202, json: { job: "storage-sweep", queued: "run", runs_at: NOW + 3 * MIN } } });
    await drain(tab);
    expect(tags(tab)).toEqual([["tag warn", "1 failed"]]);
    expect(notes(tab)).toEqual([`The storage sweep stopped with an error at ${clock(NOW - 30 * MIN)}. It runs again tomorrow, or you can run it now.`]);
    const row = rowsOf(tab)[2];
    expect(cellsOf(row)[2]).toBe("30 minutes ago | Failed");
    button(row, "Run now").click();
    await drain(tab);
    const sent = tab.fetched.find((f) => f.method === "POST")!;
    expect([sent.path, sent.body]).toEqual(["/api/v1/admin/jobs/storage-sweep/run", '{"trial":false}']);
    expect(tab.$("jobs-message").textContent).toBe(`Run now is queued: it starts at the next tick, ${clock(NOW + 3 * MIN)}, within 15 minutes. Its result shows under Past runs.`);
  });

  it("a job paused: its tag, its note, Paused since and by whom, Not while paused, and Turn on, which sends the same schedule switched on", async () => {
    const jobs = allWell();
    jobs[3] = job("audit-trim", { at_minute: 585, enabled: false, paused_at: Date.UTC(2026, 10, 28, 14), paused_by: "cowfee", changed_at: NOW - HOUR, changed_by: "someone", last_run: run(at(585) - DAY, { removed: 312 }) });
    const tab = page(jobs, { "PATCH /api/v1/admin/jobs/audit-trim": { status: 200, json: { job: "audit-trim", enabled: true, every_minutes: 1440, at_minute: 585, changed: true } } });
    await drain(tab);
    expect(tags(tab)).toEqual([["tag", "1 paused"]]);
    expect(notes(tab)).toEqual(["The audit trim is paused, so old audit records are not being removed. The monitor mail reminds you once a week while a job is paused."]);
    const row = rowsOf(tab)[3];
    expect(cellsOf(row)[1]).toBe(`Paused | Since Nov ${new Date(Date.UTC(2026, 10, 28, 14)).getDate()} | , by  | cowfee`);
    expect(cellsOf(row)[3]).toBe("Not while paused");
    button(row, "Turn on").click();
    await drain(tab);
    const sent = tab.fetched.find((f) => f.method === "PATCH")!;
    expect([sent.path, JSON.parse(sent.body!)]).toEqual(["/api/v1/admin/jobs/audit-trim", { enabled: true, every_minutes: 1440, at_minute: 585 }]);
    // The list is read again after it.
    expect(tab.fetched.filter((f) => f.path === "/api/v1/admin/jobs").length).toBe(2);
  });

  it("changing a job: the dialog with On, How often and At in the viewer's time, Trial run, Run now and Past runs; Save sends the UTC minute; the Monitor has no switch, no trial run and no At", async () => {
    const tab = page(allWell(), {
      "PATCH /api/v1/admin/jobs/billing-sweep": { status: 200, json: { job: "billing-sweep", enabled: false, every_minutes: 720, at_minute: 600, changed: true } },
      "POST /api/v1/admin/jobs/billing-sweep/run": { status: 202, json: { job: "billing-sweep", queued: "trial", runs_at: NOW + 3 * MIN } },
      "PATCH /api/v1/admin/jobs/monitor": { status: 200, json: { job: "monitor", enabled: true, every_minutes: 60, at_minute: 0, changed: false } },
    });
    await drain(tab);
    button(rowsOf(tab)[1], "Change").click();
    expect(tab.$("job-dialog").shown).toBe(true);
    expect(tab.$("job-title").textContent).toBe("Billing sweep");
    expect(tab.$("job-what").textContent).toBe("Warnings and removals after a subscription ends.");
    expect([tab.$("job-switch").shown, tab.$("job-on").checked, tab.$("job-on-word").textContent, tab.$("job-off-hint").textContent]).toEqual([true, true, "On", "While it is off, no warnings go out and nothing is removed."]);
    expect(elements(tab.$("job-often")).map((o) => [o.value, o.textContent])).toEqual([["1440", "Every day"], ["720", "Every 12 hours"], ["360", "Every 6 hours"]]);
    expect(tab.$("job-often").value).toBe("1440");
    const times = elements(tab.$("job-at"));
    expect(times.length).toBe(96);
    expect(tab.$("job-at").value).toBe("555");
    // Each option is labelled with its own UTC quarter hour of today read in the viewer's zone (so right on a
    // day the clocks change), in the order of the viewer's day; every value is a quarter hour of the UTC day.
    const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    for (const o of times) expect(o.textContent, o.value).toBe(clock(today + Number(o.value) * MIN));
    const localOf = (o: FakeElement) => new Date(today + Number(o.value) * MIN).getHours() * 60 + new Date(today + Number(o.value) * MIN).getMinutes();
    for (let i = 1; i < times.length; i++) expect(localOf(times[i])).toBeGreaterThanOrEqual(localOf(times[i - 1]));
    for (const o of times) expect(Number(o.value) % 15).toBe(0);
    expect(new Set(times.map((o) => o.value)).size).toBe(96);
    expect([tab.$("job-trial").shown, tab.$("job-run").shown, tab.$("job-past").shown, tab.$("job-at-box").shown]).toEqual([true, true, true, true]);
    // Trial run: queued, said in the dialog.
    tab.$("job-trial").click();
    await drain(tab);
    expect(tab.$("job-message").textContent).toBe(`The trial run is queued: it runs at the next tick, ${clock(NOW + 3 * MIN)}, within 15 minutes. Its result shows under Past runs.`);
    // Off, every 12 hours, at 10:00 UTC.
    tab.$("job-on").click();
    expect(tab.$("job-on-word").textContent).toBe("Off");
    tab.$("job-often").value = "720";
    tab.$("job-at").value = "600";
    tab.$("job-save").click();
    await drain(tab);
    const patch = tab.fetched.find((f) => f.method === "PATCH")!;
    expect(JSON.parse(patch.body!)).toEqual({ enabled: false, every_minutes: 720, at_minute: 600 });
    expect(tab.$("job-dialog").shown).toBe(false);
    // The Monitor.
    button(rowsOf(tab)[0], "Change").click();
    expect([tab.$("job-switch").shown, tab.$("job-trial").shown, tab.$("job-trial-hint").shown, tab.$("job-at-box").shown, tab.$("job-at-hint").shown]).toEqual([false, false, false, false, false]);
    expect(elements(tab.$("job-often")).map((o) => o.textContent)).toEqual(["Every 15 minutes", "Every 30 minutes", "Every hour", "Every 3 hours", "Every 6 hours"]);
    tab.$("job-save").click();
    await drain(tab);
    expect(JSON.parse(tab.fetched.filter((f) => f.method === "PATCH").at(-1)!.body!)).toEqual({ enabled: true, every_minutes: 60, at_minute: 0 });
  });

  it("past runs: a row under the job, newest first, trials marked, and Hide past runs", async () => {
    const runs = [run(at(555), { warned: 2 }), run(at(555) - 2 * HOUR, { would_warn: 1 }, "trial", "trial"), run(at(555) - DAY, {}), run(at(555) - 2 * DAY, { removed: 1 }), run(at(555) - 3 * DAY, null, "failed")];
    const tab = page(allWell(), { "GET /api/v1/admin/jobs/billing-sweep/runs": { status: 200, json: { job: "billing-sweep", runs } } });
    await drain(tab);
    button(rowsOf(tab)[1], "Change").click();
    tab.$("job-past").click();
    await drain(tab);
    expect(tab.$("job-dialog").shown).toBe(false);
    const hist = rowsOf(tab)[2];
    expect(hist.className).toBe("hist-row");
    expect(hist.all().find((e) => e.tagName === "td")!.getAttribute("colspan")).toBe("5");
    const items = hist.all().filter((e) => e.tagName === "li").map((li) => elements(li).map((s) => s.textContent));
    expect(items.map((i) => i[1])).toEqual(["2 warnings sent, nothing removed", "Trial run Would send 1 warning", "Nothing to do", "1 workspace's files removed", "Failed"]);
    expect(items[0][0]).toBe(`Today, ${clock(at(555))}`);
    expect(items[2][0]).toBe(`Yesterday, ${clock(at(555) - DAY)}`);
    button(hist, "Hide past runs").click();
    expect(rowsOf(tab).length).toBe(5);
  });

  it("not started: the jobs with their last runs, no next run, no state, no controls, and the line with Start; Start refused without a tick says so, and once started the list is read again", async () => {
    const jobs = allWell();
    jobs[3] = job("audit-trim", { at_minute: 585, enabled: false, last_run: run(at(585) - DAY, { removed: 312 }) });
    const tab = page([jobsAnswer(jobs, { started_at: null }), jobsAnswer(allWell())], {
      "POST /api/v1/admin/jobs/start": [{ status: 409, json: { error: "no_tick", detail: "x" } }, { status: 200, json: { started: true, changed: true } }],
    });
    await drain(tab);
    expect(tab.$("jobs-start").shown).toBe(true);
    expect(tab.$("jobs-start").textContent).toContain("The scheduled jobs are not started yet. Until you start them, your existing cron lines keep running each job.");
    expect([tags(tab), notes(tab)]).toEqual([[], []]);
    const rows = rowsOf(tab).map(cellsOf);
    expect(rows.map((r) => r[3])).toEqual(["", "", "", "", ""]);
    expect(rowsOf(tab).every((r) => !r.all().some((e) => e.tagName === "button"))).toBe(true);
    expect(rows[0][2]).toBe("12 minutes ago | All checks passed");
    tab.$("jobs-start-go").click();
    await drain(tab);
    expect(tab.$("jobs-message").textContent).toBe("The timer has not ticked twice yet. Add the timer, wait for two ticks, then start.");
    tab.$("jobs-start-go").click();
    await drain(tab);
    expect(tab.$("jobs-start").shown).toBe(false);
    expect(tags(tab)).toEqual([["tag ok", "All running"]]);
  });

  it("started, but no tick for 45 minutes: a caution line says since when, and All running is not shown", async () => {
    const tab = page([jobsAnswer(allWell(), { tick_at: NOW - 50 * MIN })]);
    await drain(tab);
    expect(notes(tab)).toEqual([`The timer has not ticked since ${clock(NOW - 50 * MIN)}. Nothing runs until it does.`]);
    expect(tags(tab)).toEqual([]);
  });

  it("truthful summaries: mails not sent, removals waiting or held, and failed removals are named, never Nothing to do; a run that did not finish says so; a paused job has no Run now in its dialog", async () => {
    const jobs = allWell();
    jobs[1] = job("billing-sweep", { at_minute: 555, last_run: run(at(555) - DAY, { not_sent: 2, held: 1, in_progress: 1, removal_off: 2, unconfirmed: 1 }), next_at: at(555) });
    jobs[2] = job("storage-sweep", { at_minute: 570, enabled: false, last_run: run(at(570) - DAY, { waiting: 3 }) });
    jobs[4] = job("direct-sweep", { every_minutes: 15, choices: [15, 30, 60], has_at: false, last_run: run(NOW - 4 * MIN, { failed: 2 }), next_at: NOW + 3 * MIN });
    jobs[3] = job("audit-trim", { at_minute: 585, last_run: run(at(585) - DAY, { unfinished: 1 }, "failed"), next_at: at(585) });
    const tab = page(jobs);
    await drain(tab);
    const rows = rowsOf(tab).map(cellsOf);
    expect(rows[1][2]).toMatch(/ \| 2 warnings not sent, tried again next time, 1 removal still in progress, 1 removal held back, 2 removals wait: removal is switched off, 1 warning never confirmed$/);
    expect(rows[2][2]).toMatch(/ \| 3 mails wait for the next run$/);
    expect(rows[3][2]).toMatch(/ \| Failed \|  Did not finish$/);
    expect(rows[4][2]).toBe("4 minutes ago | 2 parts could not be removed, tried again next time");
    button(rowsOf(tab)[2], "Change").click();
    expect([tab.$("job-run").shown, tab.$("job-trial").shown]).toEqual([false, true]);
  });

  it("a trim that could not run names the setting it could not use: AUDIT_KEEP_DAYS, or AUDIT_ADMIN_KEEP_DAYS", async () => {
    for (const [counts, says] of [[{ bad_setting: 1 }, "Could not run: AUDIT_KEEP_DAYS cannot be used"], [{ bad_admin_setting: 1 }, "Could not run: AUDIT_ADMIN_KEEP_DAYS cannot be used"]] as const) {
      const jobs = allWell();
      jobs[3] = job("audit-trim", { at_minute: 585, last_run: run(at(585) - DAY, counts), next_at: at(585) });
      const tab = page(jobs);
      await drain(tab);
      expect(rowsOf(tab).map(cellsOf)[3]![2], says).toContain(says);
    }
  });

  it("stays hidden on a site whose database does not have the schedule yet, and when the list cannot be read", async () => {
    for (const answer of [NO_JOBS, { status: 500, json: { error: "internal" } }, "network" as const]) {
      const tab = page([answer as Answer]);
      await drain(tab);
      expect(tab.$("jobs").shown, JSON.stringify(answer)).toBe(false);
      expect(tab.$("admin").shown).toBe(true);
    }
  });
});
