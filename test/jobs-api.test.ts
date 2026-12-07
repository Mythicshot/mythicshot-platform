// The routes of the Admin page's "Scheduled jobs" card (Plan 7c, src/jobs-api.ts) on both
// configurations: the admin's session alone (everyone else gets the one 404 every admin route gives,
// with nothing changed), the anti-forgery header and the origin on every change, strict validation of
// every field, the Monitor that cannot be turned off, every change, pause, Run now and trial run in
// the audit record with who did it, the admin's rate limit, Run now and Trial run queued for the next
// tick and claimed like any other run, a database before migration 0037, and the worst case of each
// request's database calls, pinned.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { JOB_CHOICES, RUNS_KEPT, RUNS_LISTED, SCHEDULED_JOBS, TICK_MS, endStatements, readSchedule, startStatement } from "../src/jobs.ts";
import { JOBS_CALLS, LIMITS_ADMIN_JOBS } from "../src/jobs-api.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, SESSION_TOUCH_MS, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { runTick, type JobRunner } from "../src/tick.ts";
import { ORIGIN, send, type Call } from "./bundle.ts";

const JOBS = "/api/v1/admin/jobs";
const T0 = Date.UTC(2026, 10, 30, 9, 0);

/** A new session of the account, made as completing a sign-in makes one: its cookie and anti-forgery value. */
async function signInAs(deps: Deps, userId: string): Promise<{ cookie: string; csrf: string }> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, csrf: await csrfFor(made.secret) };
}

/** The headers the site's own page sends with a session. */
const page = (s: { cookie: string; csrf: string }, origin = ORIGIN) => ({ cookie: s.cookie, "x-csrf-token": s.csrf, origin, "sec-fetch-site": "same-origin" });

async function site(make: () => Promise<{ deps: Deps }> = () => makeDeps(), started = true) {
  const { deps } = await make();
  let now = T0;
  deps.now = () => now;
  // The scheduled jobs started, as by an admin's Start (unless the test is about the start).
  if (started) await deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?)", [T0 - 1, T0 - 1]).catch(() => {});
  const admin = await seedAccount(deps, { username: "cowfee", admin: true });
  const member = await seedAccount(deps, { username: "member" });
  const a = await signInAs(deps, admin.userId);
  const m = await signInAs(deps, member.userId);
  const ask = (method: string, path: string, opts: { as?: { cookie: string; csrf: string } | null; json?: unknown; body?: string; headers?: Record<string, string>; token?: string } = {}): Promise<Call> => {
    const body = opts.body ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json));
    const who = opts.as === undefined ? a : opts.as;
    const headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who === null ? {} : page(who)), ...opts.headers };
    return send(deps, method, path, { token: opts.token ?? null, body, headers });
  };
  return { deps, admin, member, a, m, ask, set: (t: number) => (now = t) };
}

/** Everything a client can see of an answer. */
const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: c.text });

const audits = (deps: Deps) => deps.db.all<{ event: string; user_id: string | null; workspace_id: string | null; detail: string | null }>("SELECT event, user_id, workspace_id, detail FROM audit WHERE event LIKE 'job%' ORDER BY rowid");

const CHANGE = { enabled: true, every_minutes: 720, at_minute: 600 };

describe("who may use the card's routes", () => {
  it("a signed-out caller, a member's session, a token (the admin's own too), and a change without the anti-forgery header or from another origin get exactly what GET /api/v1/admin/summary gives them, and nothing changes", async () => {
    const s = await site();
    const before = await readSchedule(s.deps.db);
    const asks: [string, string, unknown?][] = [["GET", JOBS], ["PATCH", `${JOBS}/billing-sweep`, CHANGE], ["POST", `${JOBS}/billing-sweep/run`, { trial: false }], ["GET", `${JOBS}/billing-sweep/runs`], ["POST", `${JOBS}/start`]];
    for (const [method, path, json] of asks) {
      for (const [name, opts, summary] of [
        ["signed out", { as: null }, { as: null }],
        ["a member", { as: s.m }, { as: s.m }],
        ["the admin's token", { as: null, token: s.admin.token }, { as: null, token: s.admin.token }],
      ] as const) {
        const refused = await s.ask(method, path, { ...opts, json });
        const theirs = await s.ask("GET", "/api/v1/admin/summary", summary);
        expect(seen(refused), `${method} ${path}, ${name}`).toEqual(seen(theirs));
      }
    }
    for (const [method, path, json] of asks.filter(([m]) => m !== "GET")) {
      const noCsrf = await s.ask(method, path, { json, headers: { "x-csrf-token": "" } });
      const elsewhere = await s.ask(method, path, { json, headers: { origin: "https://evil.example.com", "sec-fetch-site": "cross-site" } });
      for (const r of [noCsrf, elsewhere]) expect(seen(r), `${method} ${path}`).toEqual(seen(await s.ask("GET", "/api/v1/admin/summary", { as: null })));
    }
    expect(await readSchedule(s.deps.db)).toEqual(before);
    expect(await audits(s.deps)).toEqual([]);
  });
});

describe("GET /api/v1/admin/jobs", () => {
  it("lists every job as the card shows it, the last run's counts only, and who changed it by username", async () => {
    const s = await site();
    // A run of the billing sweep yesterday and a failed run of the storage sweep.
    for (const st of [startStatement("billing-sweep", T0 - 86_400_000, "timer"), ...endStatements("billing-sweep", T0 - 86_400_000, { outcome: "ok", counts: { warned: 2 }, at: T0 - 86_400_000 + 1000 })]) await s.deps.db.run(st.sql, st.params);
    for (const st of [startStatement("storage-sweep", T0 - 3_600_000, "timer"), ...endStatements("storage-sweep", T0 - 3_600_000, { outcome: "failed", counts: null, at: T0 - 3_600_000 })]) await s.deps.db.run(st.sql, st.params);
    expect((await s.ask("PATCH", `${JOBS}/audit-trim`, { json: { enabled: false, every_minutes: 1440, at_minute: 585 } })).status).toBe(200);
    const r = await s.ask("GET", JOBS);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(r.json).sort()).toEqual(["jobs", "notices", "now", "ready", "started_at", "tick_at"]);
    expect(r.json.ready).toBe(true);
    expect(r.json.now).toBe(T0);
    expect(r.json.jobs.map((j: { job: string }) => j.job)).toEqual([...SCHEDULED_JOBS]);
    const keys = ["at_minute", "can_pause", "changed_at", "changed_by", "choices", "due_since", "enabled", "every_minutes", "has_at", "has_trial", "job", "last_run", "last_trial", "late", "next_at", "paused_at", "paused_by", "run_queued", "running", "trial_queued"];
    for (const j of r.json.jobs) expect(Object.keys(j).sort()).toEqual(keys);
    const [monitor, billing, storage, trim, direct] = r.json.jobs;
    expect(monitor).toMatchObject({ can_pause: false, has_trial: false, has_at: false, choices: JOB_CHOICES.monitor, enabled: true });
    expect(billing).toMatchObject({ last_run: { outcome: "ok", started_by: "timer", summary: { warned: 2 } }, every_minutes: 1440, at_minute: 555, has_at: true });
    expect(storage.last_run).toMatchObject({ outcome: "failed", summary: null });
    expect(trim).toMatchObject({ enabled: false, changed_by: "cowfee", changed_at: T0, paused_by: "cowfee", paused_at: T0, next_at: null, late: false });
    expect(direct).toMatchObject({ has_at: false, choices: [15, 30, 60] });
    // Nothing of any workspace, account or address.
    expect(r.text).not.toMatch(/ws_|usr_|@/);
  });
});

describe("PATCH /api/v1/admin/jobs/:job", () => {
  it("takes on, how often and at, exactly, and refuses everything else; the Monitor cannot be turned off; an unknown job is the one 404", async () => {
    const s = await site();
    const before = await readSchedule(s.deps.db);
    const patch = (job: string, body: unknown) => s.ask("PATCH", `${JOBS}/${job}`, typeof body === "string" ? { body } : { json: body });
    const bad: [string, unknown, number, string][] = [
      ["billing-sweep", "not json", 400, "bad_request"],
      ["billing-sweep", [], 400, "bad_request"],
      ["billing-sweep", null, 400, "bad_request"],
      ["billing-sweep", { enabled: true, every_minutes: 1440 }, 400, "bad_request"],
      ["billing-sweep", { ...CHANGE, by: "someone" }, 400, "bad_request"],
      ["billing-sweep", { ...CHANGE, enabled: "yes" }, 400, "bad_request"],
      ["billing-sweep", { ...CHANGE, every_minutes: "720" }, 400, "bad_request"],
      ["billing-sweep", { ...CHANGE, every_minutes: 60 }, 400, "bad_every"],
      ["billing-sweep", { ...CHANGE, every_minutes: 720.5 }, 400, "bad_request"],
      ["billing-sweep", { ...CHANGE, at_minute: 601 }, 400, "bad_at"],
      ["billing-sweep", { ...CHANGE, at_minute: 1440 }, 400, "bad_at"],
      ["billing-sweep", { ...CHANGE, at_minute: -15 }, 400, "bad_at"],
      ["direct-sweep", { enabled: true, every_minutes: 15, at_minute: 15 }, 400, "bad_at"],
      ["monitor", { enabled: false, every_minutes: 60, at_minute: 0 }, 400, "cannot_pause"],
      ["monitor", { enabled: true, every_minutes: 1440, at_minute: 0 }, 400, "bad_every"],
      ["backup", CHANGE, 404, "not_found"],
      ["BILLING-SWEEP", CHANGE, 404, "not_found"],
    ];
    for (const [job, body, status, error] of bad) {
      const r = await patch(job, body);
      expect([r.status, r.json?.error], `${job} ${JSON.stringify(body)}`).toEqual([status, error]);
    }
    expect((await patch("billing-sweep", "x".repeat(2000))).status).toBe(400);
    expect(await readSchedule(s.deps.db)).toEqual(before);
    expect(await audits(s.deps)).toEqual([]);
    // Each choice of each job is taken.
    for (const job of SCHEDULED_JOBS) for (const every of JOB_CHOICES[job]) expect((await patch(job, { enabled: true, every_minutes: every, at_minute: job === "monitor" || job === "direct-sweep" ? 0 : 45 })).status, `${job} ${every}`).toBe(200);
  });

  it("a change takes effect from the next slot, is written with who made it, and is audited with the admin's id and the job's numbers; pausing and turning on are their own events; a change to nothing writes nothing", async () => {
    const s = await site();
    s.set(T0 + 50 * 60_000);
    const r = await s.ask("PATCH", `${JOBS}/billing-sweep`, { json: CHANGE });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ job: "billing-sweep", enabled: true, every_minutes: 720, at_minute: 600, changed: true });
    const row = (await readSchedule(s.deps.db)).find((x) => x.job === "billing-sweep")!;
    // 10:00 and 22:00: the slot of now (10:00 today... not yet: 09:50 is in yesterday's 22:00) counts as taken.
    expect(row).toMatchObject({ every_minutes: 720, at_minute: 600, changed_by: s.admin.userId, changed_at: T0 + 50 * 60_000, claimed_slot: Date.UTC(2026, 10, 29, 22, 0) });
    expect((await s.ask("PATCH", `${JOBS}/billing-sweep`, { json: CHANGE })).json.changed).toBe(false);
    expect((await s.ask("PATCH", `${JOBS}/billing-sweep`, { json: { ...CHANGE, enabled: false } })).status).toBe(200);
    expect((await s.ask("PATCH", `${JOBS}/billing-sweep`, { json: CHANGE })).status).toBe(200);
    const rows = await audits(s.deps);
    expect(rows.map((x) => [x.event, x.user_id, x.workspace_id])).toEqual([
      ["job_schedule_changed", s.admin.userId, null],
      ["job_paused", s.admin.userId, null],
      ["job_resumed", s.admin.userId, null],
    ]);
    expect(JSON.parse(rows[0].detail!)).toEqual({ job: "billing_sweep", on: 1, every_minutes: 720, at_minute: 600, was_every_minutes: 1440, was_at_minute: 555, actor: "cowfee" });
  });
});

describe("POST /api/v1/admin/jobs/:job/run", () => {
  it("Run now and Trial run are queued for the next tick and audited; the tick runs them, claimed like any other run, never beside a run of the same job; the Monitor has no trial run", async () => {
    const s = await site();
    for (const job of SCHEDULED_JOBS) await s.deps.db.run("UPDATE job_schedule SET claimed_slot = ? WHERE job = ?", [T0 + 86_400_000, job]);
    s.set(T0 + 3 * 60_000);
    const run = await s.ask("POST", `${JOBS}/storage-sweep/run`, { json: { trial: false } });
    expect(run.status).toBe(202);
    expect(run.json).toEqual({ job: "storage-sweep", queued: "run", runs_at: T0 + TICK_MS });
    const trial = await s.ask("POST", `${JOBS}/audit-trim/run`, { json: { trial: true } });
    expect(trial.json).toEqual({ job: "audit-trim", queued: "trial", runs_at: T0 + TICK_MS });
    for (const [body, error] of [[{ trial: true }, "no_trial"], [{ trial: "yes" }, "bad_request"], [{}, "bad_request"], [{ trial: false, now: 1 }, "bad_request"]] as const) {
      const r = await s.ask("POST", `${JOBS}/${error === "no_trial" ? "monitor" : "storage-sweep"}/run`, { json: body });
      expect([r.status, r.json.error], JSON.stringify(body)).toEqual([400, error]);
    }
    expect((await audits(s.deps)).map((x) => [x.event, x.user_id, JSON.parse(x.detail!).job])).toEqual([
      ["job_run_queued", s.admin.userId, "storage_sweep"],
      ["job_trial_queued", s.admin.userId, "audit_trim"],
    ]);
    // The list says what waits.
    const listed = (await s.ask("GET", JOBS)).json.jobs;
    expect(listed.find((j: { job: string }) => j.job === "storage-sweep")).toMatchObject({ run_queued: true, next_at: T0 + TICK_MS });
    expect(listed.find((j: { job: string }) => j.job === "audit-trim")).toMatchObject({ trial_queued: true });
    // While a run of the storage sweep goes on, the next tick does not start the queued one; once it ended, the tick after does.
    await s.deps.db.run("UPDATE job_schedule SET running_since = ? WHERE job = 'storage-sweep'", [T0 + 4 * 60_000]);
    const ran: string[] = [];
    const runners: Record<string, JobRunner> = Object.fromEntries(SCHEDULED_JOBS.map((j) => [j, async ({ trial }: { trial: boolean }) => (ran.push(`${j}${trial ? " trial" : ""}`), {})]));
    s.set(T0 + TICK_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, log: () => {}, error: () => {} });
    expect(ran).toEqual(["audit-trim trial"]);
    await s.deps.db.run("UPDATE job_schedule SET running_since = NULL WHERE job = 'storage-sweep'");
    s.set(T0 + 2 * TICK_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, log: () => {}, error: () => {} });
    expect(ran).toEqual(["audit-trim trial", "storage-sweep"]);
    expect(await s.deps.db.all("SELECT job, started_by FROM job_history ORDER BY id")).toEqual([{ job: "audit-trim", started_by: "trial" }, { job: "storage-sweep", started_by: "manual" }]);
  });
});

describe("GET /api/v1/admin/jobs/:job/runs", () => {
  it("answers the job's newest runs first, trials included, at most RUNS_LISTED, counts only", async () => {
    const s = await site();
    for (let i = 0; i < 12; i++) {
      const at = T0 - (12 - i) * 3_600_000;
      for (const st of [startStatement("monitor", at, i === 5 ? "manual" : "timer"), ...endStatements("monitor", at, { outcome: "ok", counts: { checks: 4, failed: i % 2 }, at })]) await s.deps.db.run(st.sql, st.params);
    }
    const r = await s.ask("GET", `${JOBS}/monitor/runs`);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(["job", "runs"]);
    expect(r.json.runs.length).toBe(RUNS_LISTED);
    expect(r.json.runs[0]).toEqual({ started_at: T0 - 3_600_000, ended_at: T0 - 3_600_000, outcome: "ok", started_by: "timer", summary: { checks: 4, failed: 1 } });
    expect((await s.ask("GET", `${JOBS}/backup/runs`)).status).toBe(404);
    expect(RUNS_LISTED).toBeLessThan(RUNS_KEPT);
  });
});

describe("the admin's rate limit on changes", () => {
  it("counts every change, pause, Run now and trial run of one admin; the one over the limit is 429 with a retry-after, and changes nothing", async () => {
    const s = await site();
    for (let i = 0; i < LIMITS_ADMIN_JOBS.most; i++) {
      const r = i % 2 === 0 ? await s.ask("POST", `${JOBS}/direct-sweep/run`, { json: { trial: false } }) : await s.ask("PATCH", `${JOBS}/direct-sweep`, { json: { enabled: true, every_minutes: i % 4 === 1 ? 30 : 15, at_minute: 0 } });
      expect(r.status, String(i)).toBeLessThan(300);
    }
    const before = (await audits(s.deps)).length;
    const over = await s.ask("PATCH", `${JOBS}/direct-sweep`, { json: { enabled: true, every_minutes: 60, at_minute: 0 } });
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await audits(s.deps)).length).toBe(before);
    // Reading is not counted.
    expect((await s.ask("GET", JOBS)).status).toBe(200);
  });
});

describe("a database migration 0037 has not reached", () => {
  it("the list answers that there are no jobs yet, the changes answer 409 not_ready, and nothing fails", async () => {
    const s = await site(() => makeDepsBefore((f) => f < "0037"));
    const r = await s.ask("GET", JOBS);
    expect([r.status, r.json]).toEqual([200, { ready: false, now: T0, tick_at: null, started_at: null, jobs: [], notices: [] }]);
    for (const [method, path, json] of [["PATCH", `${JOBS}/billing-sweep`, CHANGE], ["POST", `${JOBS}/billing-sweep/run`, { trial: false }], ["GET", `${JOBS}/billing-sweep/runs`, undefined], ["POST", `${JOBS}/start`, undefined]] as const) {
      const x = await s.ask(method, path, { json });
      expect([x.status, x.json.error], `${method} ${path}`).toEqual([409, "not_ready"]);
    }
  });
});

describe("the worst case of each request's database calls", () => {
  it("is pinned, with margin under the budget", async () => {
    const s = await site();
    // Every job with a run and a trial, and a queued run, so the list reads everything it can.
    for (const job of SCHEDULED_JOBS) {
      for (const by of ["timer", "trial"] as const) {
        for (const st of [startStatement(job, T0 - 1000, by), ...endStatements(job, T0 - 1000, { outcome: by === "trial" ? "trial" : "ok", counts: {}, at: T0 })]) await s.deps.db.run(st.sql, st.params);
      }
    }
    // Each request an hour after the one before, so the session is touched every time, its worst case.
    let at = T0;
    const later = <T>(work: () => Promise<T>) => (s.set((at += SESSION_TOUCH_MS)), work());
    const calls = {
      list: (await later(() => s.ask("GET", JOBS))).calls,
      change: (await later(() => s.ask("PATCH", `${JOBS}/billing-sweep`, { json: CHANGE }))).calls,
      unchanged: (await later(() => s.ask("PATCH", `${JOBS}/billing-sweep`, { json: CHANGE }))).calls,
      run: (await later(() => s.ask("POST", `${JOBS}/billing-sweep/run`, { json: { trial: true } }))).calls,
      runs: (await later(() => s.ask("GET", `${JOBS}/billing-sweep/runs`))).calls,
    };
    // Contended: another admin's change lands between the read and the batch twice; the third try holds.
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    let contended = 0;
    s.deps.db.batch = async (stmts) => {
      if (contended < 2 && stmts.some((x) => x.sql.startsWith("UPDATE job_schedule SET enabled"))) {
        contended += 1;
        await s.deps.db.run("UPDATE job_schedule SET every_minutes = ? WHERE job = 'billing-sweep'", [contended === 1 ? 360 : 720]);
      }
      return realBatch(stmts);
    };
    const hard = await later(() => s.ask("PATCH", `${JOBS}/billing-sweep`, { json: { enabled: true, every_minutes: 1440, at_minute: 600 } }));
    s.deps.db.batch = realBatch;
    expect([hard.status, contended]).toEqual([200, 2]);
    // Start, with a tick a minute ago on a site not started yet.
    await s.deps.db.run("UPDATE job_tick SET started_at = NULL, last_at = ?, prev_at = ?", [at + SESSION_TOUCH_MS - 60_000, at + SESSION_TOUCH_MS - 16 * 60_000]);
    const start = await later(() => s.ask("POST", `${JOBS}/start`));
    expect(start.status).toBe(200);
    expect(calls).toEqual({ list: JOBS_CALLS.list, change: JOBS_CALLS.change, unchanged: JOBS_CALLS.change - 1, run: JOBS_CALLS.run, runs: JOBS_CALLS.runs });
    expect([hard.calls, start.calls]).toEqual([JOBS_CALLS.changeContended, JOBS_CALLS.start]);
    expect(JOBS_CALLS).toEqual({ list: 5, change: 5, changeContended: 9, run: 5, runs: 3, start: 5 });
    for (const n of Object.values(JOBS_CALLS)) expect(n).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 30);
  });
});

describe("before the scheduled jobs are started", () => {
  it("the list has no next run, no late job and no start time; a change and Run now are refused with 409 not_started", async () => {
    const s = await site(undefined, false);
    const r = await s.ask("GET", JOBS);
    expect(r.json.started_at).toBeNull();
    for (const j of r.json.jobs) expect([j.next_at, j.late, j.due_since], j.job).toEqual([null, false, null]);
    for (const [method, path, json] of [["PATCH", `${JOBS}/billing-sweep`, CHANGE], ["POST", `${JOBS}/billing-sweep/run`, { trial: false }], ["POST", `${JOBS}/billing-sweep/run`, { trial: true }]] as const) {
      const x = await s.ask(method, path, { json });
      expect([x.status, x.json.error], `${method} ${path}`).toEqual([409, "not_started"]);
    }
    expect(await audits(s.deps)).toEqual([]);
  });

  it("POST /api/v1/admin/jobs/start is refused with 409 no_tick unless a tick was noted in the last 20 minutes; then it starts them once, audited with who", async () => {
    const s = await site(undefined, false);
    const none = await s.ask("POST", `${JOBS}/start`);
    expect([none.status, none.json.error]).toEqual([409, "no_tick"]);
    // One tick only: no timer yet.
    await s.deps.db.run("INSERT INTO job_tick (id, last_at) VALUES (1, ?)", [T0 - 5 * 60_000]);
    expect((await s.ask("POST", `${JOBS}/start`)).json.error).toBe("no_tick");
    // Two ticks a timer apart, both recent.
    await s.deps.db.run("UPDATE job_tick SET prev_at = ?", [T0 - 20 * 60_000]);
    const ok = await s.ask("POST", `${JOBS}/start`);
    expect([ok.status, ok.json]).toEqual([200, { started: true, changed: true }]);
    expect((await s.ask("POST", `${JOBS}/start`)).json).toEqual({ started: true, changed: false });
    expect((await s.ask("GET", JOBS)).json.started_at).toBe(T0);
    expect((await audits(s.deps)).map((x) => [x.event, x.user_id, x.detail])).toEqual([["jobs_started", s.admin.userId, '{"actor":"cowfee"}']]);
  });
});

describe("a paused job and a missing row", () => {
  it("Run now of a paused job is 409 paused; its trial run is taken; a job the database has no row of is 409 not_ready", async () => {
    const s = await site();
    expect((await s.ask("PATCH", `${JOBS}/storage-sweep`, { json: { enabled: false, every_minutes: 1440, at_minute: 570 } })).status).toBe(200);
    const run = await s.ask("POST", `${JOBS}/storage-sweep/run`, { json: { trial: false } });
    expect([run.status, run.json.error]).toEqual([409, "paused"]);
    expect((await s.ask("POST", `${JOBS}/storage-sweep/run`, { json: { trial: true } })).status).toBe(202);
    await s.deps.db.run("DELETE FROM job_schedule WHERE job = 'direct-sweep'");
    for (const [method, path, json] of [["POST", `${JOBS}/direct-sweep/run`, { trial: false }], ["PATCH", `${JOBS}/direct-sweep`, { enabled: true, every_minutes: 15, at_minute: 0 }]] as const) {
      const x = await s.ask(method, path, { json });
      expect([x.status, x.json.error], `${method} ${path}`).toEqual([409, "not_ready"]);
    }
  });
});
