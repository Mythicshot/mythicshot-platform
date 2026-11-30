// When each timer job last started and last ended without an error (migration 0028, `job_run`):
// the billing sweep, the storage sweep, the clean-up of unused upload addresses (src/direct-record.ts)
// and the monitor note both, and the monitor's timer-jobs
// check reads them (src/monitor-checks.ts). A job that starts but throws every run never notes
// an end, so it alarms. No platform API.

export const JOBS = ["billing-sweep", "storage-sweep", "monitor", "direct-sweep"] as const;
export type Job = (typeof JOBS)[number];

type Run = { run(sql: string, params?: (string | number | null)[]): Promise<unknown> };

/** The statement that notes that `job` started at `at`. */
export function jobRanStatement(job: Job, at: number): { sql: string; params: (string | number)[] } {
  return {
    sql: "INSERT INTO job_run (job, last_ran_at, last_ended_at) VALUES (?, ?, NULL) ON CONFLICT (job) DO UPDATE SET last_ran_at = max(job_run.last_ran_at, excluded.last_ran_at)",
    params: [job, at],
  };
}

/** The statement that notes that `job` ended without an error at `at` (after a start it noted). */
export function jobEndedStatement(job: Job, at: number): { sql: string; params: (string | number)[] } {
  return { sql: "UPDATE job_run SET last_ended_at = max(coalesce(last_ended_at, 0), ?) WHERE job = ?", params: [at, job] };
}

async function note(deps: { db: Run }, job: Job, s: { sql: string; params: (string | number)[] }): Promise<void> {
  try {
    await deps.db.run(s.sql, s.params);
  } catch {
    // Fixed: the error itself is never written.
    console.error(`${job}: when it ran could not be noted; the monitor may say it has not run`);
  }
}

/**
 * Notes that `job` started now: one database call. It never fails the job: a database that
 * has no such table yet (an admin command run before the app applied migration 0028), or any
 * other error, leaves the note out, and the monitor then says the job has not run.
 */
export function noteJobRan(deps: { db: Run; now: () => number }, job: Job): Promise<void> {
  return note(deps, job, jobRanStatement(job, deps.now()));
}

/** Notes that `job` ended without an error now: one database call, never a reason to fail. */
export function noteJobEnded(deps: { db: Run; now: () => number }, job: Job): Promise<void> {
  return note(deps, job, jobEndedStatement(job, deps.now()));
}
