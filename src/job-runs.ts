// When each timer job last started (migration 0028, `job_run`): the billing sweep, the storage
// sweep and the monitor note it at their start, and the monitor's timer-jobs check reads it
// (src/monitor-checks.ts). No platform API.

export const JOBS = ["billing-sweep", "storage-sweep", "monitor"] as const;
export type Job = (typeof JOBS)[number];

/** The statement that notes that `job` started at `at`. */
export function jobRanStatement(job: Job, at: number): { sql: string; params: (string | number)[] } {
  return {
    sql: "INSERT INTO job_run (job, last_ran_at) VALUES (?, ?) ON CONFLICT (job) DO UPDATE SET last_ran_at = max(job_run.last_ran_at, excluded.last_ran_at)",
    params: [job, at],
  };
}

/**
 * Notes that `job` started now: one database call. It never fails the job: a database that
 * has no such table yet (an admin command run before the app applied migration 0028), or any
 * other error, leaves the note out, and the monitor then says the job has not run.
 */
export async function noteJobRan(deps: { db: { run(sql: string, params?: (string | number | null)[]): Promise<unknown> }; now: () => number }, job: Job): Promise<void> {
  try {
    const s = jobRanStatement(job, deps.now());
    await deps.db.run(s.sql, s.params);
  } catch {
    // Fixed: the error itself is never written.
    console.error(`${job}: when it ran could not be noted; the monitor may say it has not run`);
  }
}
