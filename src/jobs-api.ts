// The routes of the Admin page's "Scheduled jobs" card (Plan 7c, src/jobs.ts). No platform API.
//
//   GET   /api/v1/admin/jobs               every job as the card shows it
//   PATCH /api/v1/admin/jobs/:job          on or off, how often, at (UTC minute of the day)
//   POST  /api/v1/admin/jobs/:job/run      Run now ({"trial": false}) or Trial run ({"trial": true})
//   GET   /api/v1/admin/jobs/:job/runs     the job's newest runs
//   POST  /api/v1/admin/jobs/start         start the scheduled jobs (once a timer ticks)
//
// Until an admin starts the scheduled jobs, the card shows them with their last runs and a Start button,
// and the changes and Run now are refused (409 not_started): the hosting's separate commands still run
// each job then. Start is refused (409 no_tick) unless the last two ticks were both noted within 40
// minutes and at least 4 minutes apart, so nobody can start jobs that no timer will run.
//
// What holds for every route here is what holds for every admin route (src/admin-api.ts): the caller
// is learnt from `requireAuth(..., { admin: true })` alone, so only the session of a site admin
// passes, and a member's session, any token, no credential, a session on the tours address, and a
// change without the anti-forgery header or from another origin all get the one 404 `not_found`,
// with nothing changed; they answer on the app address only; every answer is `cache-control:
// no-store`. Every change counts against the admin's own limit (LIMITS_ADMIN_JOBS), and every
// change, pause, Run now and trial run is written to the audit record with the admin's id in the
// same batch as the change itself (src/jobs.ts).
//
// Run now and Trial run never run a job inside the request: no job's worst case fits a request's
// call budget beside the route's own calls, and the settings the jobs read (BILLING_REMOVAL, the
// audit trim's, the operator's address) are the scheduled run's alone. So they are queued for the
// next tick (at most 15 minutes), which claims them like any other run: never beside a run of the
// same job. The answer is 202 with the time of that tick.
import type { Hono } from "hono";
import { requireAuth } from "./auth.ts";
import { apiError, json, readCapped } from "./http.ts";
import { changeProblem, hasTrial, isBeforeJobs, isScheduledJob, jobsView, nextTick, pastRuns, queueRun, setSchedule, startJobs, type ScheduledJob } from "./jobs.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { accountKey, hitLimit, type Limit } from "./rate.ts";

/** Changes, pauses, Run now and trial runs by one admin, keyed by `accountKey`. Over: 429. */
export const LIMITS_ADMIN_JOBS = { bucket: "admin_jobs", windowMs: 3_600_000, most: 60 } as const satisfies Limit;

/**
 * The worst case of each route's database calls (test/jobs-api.test.ts): the session (one read and
 * its touch, as every admin route), then the list's three reads (the jobs, their runs and the monitor's notices); a change's limit, its read and its
 * batch, and when other admins' changes land between them twice, two reads and batches more
 * (`changeContended`); Run now's limit, its read and its batch; the runs' one read; Start's limit, its
 * read and its batch.
 */
export const JOBS_CALLS = { list: 5, change: 5, changeContended: 9, run: 5, runs: 3, start: 5 } as const;

/** The longest body a change reads: the three fields fit in 100 bytes. */
const MAX_BODY_BYTES = 1024;

const NEEDS_CHANGE = 'the body must be JSON such as {"enabled": true, "every_minutes": 1440, "at_minute": 555}, with those three fields and nothing else';
const NEEDS_RUN = 'the body must be JSON such as {"trial": false}, with that one field and nothing else';

function notFound(): Response {
  return json(404, { error: "not_found" });
}

function notStarted(): Response {
  return apiError(409, "not_started", "the scheduled jobs are not started yet; start them first");
}

function notReady(): Response {
  return apiError(409, "not_ready", "the site's database does not have the schedule yet; update the site first");
}

function tooMany(retryAfterSeconds: number): Response {
  const r = apiError(429, "rate_limited", "too many changes to the scheduled jobs in a short time; try again later");
  r.headers.set("retry-after", String(retryAfterSeconds));
  return r;
}

/** The body as one flat JSON object with exactly `keys`, or the answer that refuses it. */
async function bodyWith(req: Request, keys: readonly string[], needs: string): Promise<Record<string, unknown> | Response> {
  const raw = await readCapped(req, MAX_BODY_BYTES);
  if (raw === "too_large") return apiError(400, "bad_request", needs);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return apiError(400, "bad_request", needs);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return apiError(400, "bad_request", needs);
  const got = Object.keys(body);
  if (got.length !== keys.length || got.some((k) => !keys.includes(k))) return apiError(400, "bad_request", needs);
  return body as Record<string, unknown>;
}

/** The job a path names, or null: one of SCHEDULED_JOBS exactly. */
function jobOf(name: string): ScheduledJob | null {
  return isScheduledJob(name) ? name : null;
}

export function jobsRoutes(app: Hono, deps: Deps): void {
  /** Every job as the card shows it, and when the tick last ran. On a database before migration 0037: no jobs, `ready: false`. It only reads. */
  app.get("/api/v1/admin/jobs", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const view = await jobsView(deps);
    if (view === null) return json(200, { ready: false, now: deps.now(), tick_at: null, started_at: null, jobs: [], notices: [] });
    return json(200, { ready: true, ...view });
  });

  /**
   * Changes one job: `{"enabled": …, "every_minutes": …, "at_minute": …}`, all three, nothing else. The
   * Monitor cannot be turned off; how often must be one of the job's choices; at must be a quarter hour
   * of the UTC day (0 for the Monitor and the upload clean-up). The change takes effect from the next
   * slot. Answers the job's new values and whether anything changed.
   */
  app.patch("/api/v1/admin/jobs/:job", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    // requireAuth with admin passes only a session; without one there is nobody to record.
    if (auth.session === undefined) return notFound();
    const adminId = auth.session.userId;
    const job = jobOf(c.req.param("job"));
    if (job === null) return notFound();
    const body = await bodyWith(c.req.raw, ["enabled", "every_minutes", "at_minute"], NEEDS_CHANGE);
    if (body instanceof Response) return body;
    const { enabled, every_minutes, at_minute } = body;
    if (typeof enabled !== "boolean" || typeof every_minutes !== "number" || !Number.isSafeInteger(every_minutes) || typeof at_minute !== "number" || !Number.isSafeInteger(at_minute)) {
      return apiError(400, "bad_request", NEEDS_CHANGE);
    }
    const change = { enabled, every_minutes: every_minutes + 0, at_minute: at_minute + 0 };
    const problem = changeProblem(job, change);
    if (problem === "cannot_pause") return apiError(400, "cannot_pause", "the monitor cannot be turned off");
    if (problem === "bad_every") return apiError(400, "bad_every", "every_minutes must be one of this job's choices");
    if (problem === "bad_at") return apiError(400, "bad_at", "at_minute must be a quarter hour of the UTC day, from 0 to 1425, and 0 for a job that has no time of day");
    const limit = await hitLimit(deps, LIMITS_ADMIN_JOBS, await accountKey(adminId));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    try {
      // Another admin's change landing between the read and the write undoes this batch: read again.
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await setSchedule(deps, adminId, job, change);
          if (r === null) return notReady();
          if (r === "not_started") return notStarted();
          return json(200, { job, ...change, changed: r.changed });
        } catch (err) {
          if (!isNotNullViolation(err) || attempt >= 3) throw err;
        }
      }
    } catch (err) {
      if (isBeforeJobs(err)) return notReady();
      throw err;
    }
  });

  /** Run now (`{"trial": false}`) or Trial run (`{"trial": true}`): queued for the next tick, which claims it like any other run. The Monitor has no trial run. Answers 202 with when that tick is. */
  app.post("/api/v1/admin/jobs/:job/run", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return notFound();
    const adminId = auth.session.userId;
    const job = jobOf(c.req.param("job"));
    if (job === null) return notFound();
    const body = await bodyWith(c.req.raw, ["trial"], NEEDS_RUN);
    if (body instanceof Response) return body;
    if (typeof body.trial !== "boolean") return apiError(400, "bad_request", NEEDS_RUN);
    if (body.trial && !hasTrial(job)) return apiError(400, "no_trial", "the monitor has no trial run");
    const limit = await hitLimit(deps, LIMITS_ADMIN_JOBS, await accountKey(adminId));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    const kind = body.trial ? "trial" : "run";
    let r;
    try {
      r = await queueRun(deps, adminId, job, kind);
    } catch (err) {
      if (isBeforeJobs(err)) return notReady();
      throw err;
    }
    if (r === "missing") return notReady();
    if (r === "not_started") return notStarted();
    if (r === "paused") return apiError(409, "paused", "the job is off; turn it on first, or ask for a trial run, which changes nothing");
    return json(202, { job, queued: kind, runs_at: nextTick(deps.now()) });
  });

  /**
   * Starts the scheduled jobs: from now on the tick runs them and the hosting's separate commands do not.
   * Refused (409 no_tick) unless a timer ticks (src/jobs.ts, startJobs). A job's slot in progress counts
   * as taken once half its period has passed. Audited as jobs_started. Already started: 200,
   * nothing written. It reads no body.
   */
  app.post("/api/v1/admin/jobs/start", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return notFound();
    const adminId = auth.session.userId;
    const limit = await hitLimit(deps, LIMITS_ADMIN_JOBS, await accountKey(adminId));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    let r;
    try {
      r = await startJobs(deps, adminId);
    } catch (err) {
      if (isBeforeJobs(err)) return notReady();
      throw err;
    }
    if (r === "no_tick") return apiError(409, "no_tick", "The timer has not ticked twice yet. Add the timer, wait for two ticks, then start.");
    return json(200, { started: true, changed: r === "started" });
  });

  /** The job's newest runs, trials included, newest first. It only reads. */
  app.get("/api/v1/admin/jobs/:job/runs", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const job = jobOf(c.req.param("job"));
    if (job === null) return notFound();
    const runs = await pastRuns(deps, job);
    if (runs === null) return notReady();
    return json(200, { job, runs });
  });
}
