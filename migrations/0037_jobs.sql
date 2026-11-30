-- The scheduled jobs (Plan 7c, src/jobs.ts): what the service runs by the clock, when, and what
-- each run did, so the Admin page can show them and an admin can change how often each runs,
-- pause it, try it and run it now. One timer ticks every 15 minutes on both runtimes (the Worker's
-- Cron Trigger, the hosting's one cron line running the `tick` command) and runs what this
-- schedule says is due (src/tick.ts).
--
-- Three new tables. Everything is additive: nothing is dropped, renamed or rebuilt, and no
-- existing row is changed, so the version before it, which names none of this, still runs on a
-- database that has it (a site rolled back keeps the tables and ignores them), and going forward
-- again finds every row as it was left.
--
-- job_schedule: one row per job, seeded below with the defaults of Plan 7c. Times are UTC:
-- every_minutes is how often it runs, at_minute the minute of the UTC day its slots are counted
-- from (a quarter hour; 0 for the jobs that have no "At"). Its slots are every time
-- at_minute + k * every_minutes minutes after a UTC midnight; every choice divides a day, so the
-- slots are the same every day. claimed_slot is the newest slot a run has taken (a run claims its
-- slot in one statement, so two ticks never run one slot twice); running_since is set while a run
-- goes on; run_queued_at and trial_queued_at are "Run now" and "Trial run" waiting for the next
-- tick, with the admin who asked (NULL: the tick itself, for a run cut off by its budget). The
-- Monitor can never be off, and each job takes only its own choices of how often.
--
-- job_history: one row per run, the newest 50 per job kept (src/jobs.ts prunes): when it started
-- and ended, how it ended (ok, failed, or trial for a trial run that changed nothing), how it was
-- started (timer: the tick or the hosting's cron; manual: Run now; trial: Trial run) and a summary
-- of counts only: a JSON object of whole numbers, never a workspace's name or id, an address or a
-- file key. The checks below allow only the characters such a summary has.
--
-- job_tick: one row, when the tick last ran and the time before (so Start can tell a timer from one
-- tick typed by hand), and when an admin started the scheduled jobs and who.
-- Until they are started the tick only notes that it ran and runs nothing, and the hosting's separate
-- commands run their jobs as before; once started, the tick runs them and the separate commands do not.
--
-- paused_at and paused_by say since when and by whom a job is off; a later change of how often or
-- when it runs leaves them as they are.
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.
CREATE TABLE job_schedule (
  job TEXT PRIMARY KEY NOT NULL CHECK (job IN ('monitor', 'billing-sweep', 'storage-sweep', 'audit-trim', 'direct-sweep')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  every_minutes INTEGER NOT NULL,
  at_minute INTEGER NOT NULL CHECK (at_minute BETWEEN 0 AND 1425 AND at_minute % 15 = 0),
  changed_by TEXT CHECK (changed_by IS NULL OR (length(CAST(changed_by AS BLOB)) = 28 AND substr(changed_by, 1, 4) = 'usr_' AND substr(changed_by, 5) NOT GLOB '*[^0-9a-f]*')),
  changed_at INTEGER CHECK (changed_at IS NULL OR changed_at > 0),
  paused_at INTEGER CHECK (paused_at IS NULL OR (paused_at > 0 AND enabled = 0)),
  paused_by TEXT CHECK (paused_by IS NULL OR (paused_at IS NOT NULL AND (length(CAST(paused_by AS BLOB)) = 28 AND substr(paused_by, 1, 4) = 'usr_' AND substr(paused_by, 5) NOT GLOB '*[^0-9a-f]*'))),
  claimed_slot INTEGER CHECK (claimed_slot IS NULL OR claimed_slot >= 0),
  running_since INTEGER CHECK (running_since IS NULL OR running_since > 0),
  run_queued_at INTEGER CHECK (run_queued_at IS NULL OR run_queued_at > 0),
  run_queued_by TEXT CHECK (run_queued_by IS NULL OR (run_queued_at IS NOT NULL AND length(CAST(run_queued_by AS BLOB)) = 28 AND substr(run_queued_by, 1, 4) = 'usr_' AND substr(run_queued_by, 5) NOT GLOB '*[^0-9a-f]*')),
  trial_queued_at INTEGER CHECK (trial_queued_at IS NULL OR trial_queued_at > 0),
  trial_queued_by TEXT CHECK (trial_queued_by IS NULL OR (trial_queued_at IS NOT NULL AND length(CAST(trial_queued_by AS BLOB)) = 28 AND substr(trial_queued_by, 1, 4) = 'usr_' AND substr(trial_queued_by, 5) NOT GLOB '*[^0-9a-f]*')),
  -- The Monitor is never off and has no trial run; each job only its own choices of how often.
  CHECK (job <> 'monitor' OR (enabled = 1 AND trial_queued_at IS NULL)),
  CHECK (
    (job = 'monitor' AND every_minutes IN (15, 30, 60, 180, 360) AND at_minute = 0)
    OR (job = 'direct-sweep' AND every_minutes IN (15, 30, 60) AND at_minute = 0)
    OR (job IN ('billing-sweep', 'storage-sweep', 'audit-trim') AND every_minutes IN (360, 720, 1440))
  )
) STRICT;

CREATE TABLE job_history (
  id INTEGER PRIMARY KEY NOT NULL,
  job TEXT NOT NULL CHECK (job IN ('monitor', 'billing-sweep', 'storage-sweep', 'audit-trim', 'direct-sweep')),
  started_at INTEGER NOT NULL CHECK (started_at > 0),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at >= started_at),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('ok', 'failed', 'trial')),
  started_by TEXT NOT NULL CHECK (started_by IN ('timer', 'manual', 'trial')),
  summary TEXT CHECK (summary IS NULL OR (length(CAST(summary AS BLOB)) <= 600 AND json_valid(summary) AND json_type(summary) = 'object' AND summary NOT GLOB '*[^a-z0-9_{}":,]*')),
  CHECK ((outcome = 'trial') = (started_by = 'trial') OR outcome IS NULL OR outcome = 'failed')
) STRICT;
CREATE INDEX job_history_by_job ON job_history (job, started_at DESC, id DESC);

CREATE TABLE job_tick (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  last_at INTEGER NOT NULL CHECK (last_at > 0),
  prev_at INTEGER CHECK (prev_at IS NULL OR (prev_at > 0 AND prev_at <= last_at)),
  started_at INTEGER CHECK (started_at IS NULL OR started_at > 0),
  started_by TEXT CHECK (started_by IS NULL OR (started_at IS NOT NULL AND (length(CAST(started_by AS BLOB)) = 28 AND substr(started_by, 1, 4) = 'usr_' AND substr(started_by, 5) NOT GLOB '*[^0-9a-f]*')))
) STRICT;

-- The defaults of Plan 7c: the Monitor every hour, the two sweeps and the audit trim every day at
-- 09:15, 09:30 and 09:45 UTC (4:15, 4:30 and 4:45 AM in the US Eastern winter, as the approved
-- mockup shows them), the upload clean-up every 15 minutes. Nothing has run yet.
INSERT INTO job_schedule (job, enabled, every_minutes, at_minute) VALUES
  ('monitor', 1, 60, 0),
  ('billing-sweep', 1, 1440, 555),
  ('storage-sweep', 1, 1440, 570),
  ('audit-trim', 1, 1440, 585),
  ('direct-sweep', 1, 15, 0);
