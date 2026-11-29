-- The monitor (src/monitor.ts): the operator's checks of the service, each with a level and
-- a result, a short history of the results, the record of its own mails to the operator, a
-- few facts it keeps between runs, when each timer job last ran, and how the last mails the
-- site tried to send went. Everything is additive: new tables only, so rows written before
-- this migration stay valid and the statements of the versions before it, which name none of
-- this, still run. Nothing is dropped, renamed or rebuilt, and no existing row is changed.
--
-- This is operator-only data. No table here names a workspace, an account or an address, no
-- route of the app reads or writes any of them, and nothing of them reaches a workspace's
-- session or API token: only the admin command `monitor` (Node) and the Worker's scheduled
-- handler (Cloudflare) do.
--
-- It follows 0027 (0.1.76, the subscription's plan).
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.

-- The latest result of each check. `since` is when this result began (a run with the same
-- result keeps it), `logged_at` when the check last wrote a row of history.
CREATE TABLE monitor_check (
  name TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(name AS BLOB)) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*'),
  level TEXT NOT NULL CHECK (level IN ('urgent', 'watch', 'info')),
  interval_ms INTEGER NOT NULL CHECK (interval_ms > 0),
  result TEXT NOT NULL CHECK (result IN ('ok', 'warning', 'failed')),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 400),
  at INTEGER NOT NULL CHECK (at > 0),
  since INTEGER NOT NULL CHECK (since > 0),
  logged_at INTEGER NOT NULL CHECK (logged_at > 0)
) STRICT;

-- The history of the results: a row when a check's result changes, else at most one an hour
-- per check. Each run deletes the rows older than 30 days.
CREATE TABLE monitor_history (
  name TEXT NOT NULL CHECK (length(CAST(name AS BLOB)) BETWEEN 1 AND 40 AND name NOT GLOB '*[^a-z0-9-]*'),
  result TEXT NOT NULL CHECK (result IN ('ok', 'warning', 'failed')),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 400),
  at INTEGER NOT NULL CHECK (at > 0)
) STRICT;
CREATE INDEX monitor_history_name_at ON monitor_history (name, at);
CREATE INDEX monitor_history_at ON monitor_history (at);

-- One row per group of urgent checks (such as the two safety copy checks): its present incident,
-- and what the operator was last told of the group.
-- - The incident: opened when the group fails while none is open, closed after two runs in a row
--   that pass (`opened_at`, `closed_at`, `ok_runs`); `mails` counts its failure mails the mail
--   server took, `tried` those that could not be sent, `line` is the last line that said what was
--   wrong. `recovery` is the mail still owed for its end: 1 "back to normal" (the operator was told
--   it is down), 2 "was down" (no failure mail of it could ever be sent), 0 none.
-- - What the operator was told: `told` ('none', 'down', 'up'), since when it is 'down'
--   (`first_mail_at`), the last failure mail (`last_mail_at`, for the reminder every 24 hours), the
--   problems the failure mails named since the last "back to normal" (`mailed_key`, so a new one is
--   mailed at once), and the times of the last mails that changed what the operator was told
--   (`flips`, at most FLIPS_PER_DAY a day, src/monitor.ts).
CREATE TABLE monitor_alert (
  grp TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(grp AS BLOB)) BETWEEN 1 AND 40 AND grp NOT GLOB '*[^a-z0-9-]*'),
  opened_at INTEGER NOT NULL CHECK (opened_at > 0),
  mails INTEGER NOT NULL CHECK (mails >= 0),
  first_mail_at INTEGER CHECK (first_mail_at IS NULL OR first_mail_at > 0),
  last_mail_at INTEGER CHECK (last_mail_at IS NULL OR last_mail_at > 0),
  closed_at INTEGER CHECK (closed_at IS NULL OR closed_at > 0),
  recovery INTEGER NOT NULL CHECK (recovery IN (0, 1, 2)),
  tried INTEGER NOT NULL CHECK (tried >= 0),
  ok_runs INTEGER NOT NULL CHECK (ok_runs >= 0),
  line TEXT NOT NULL CHECK (length(line) BETWEEN 1 AND 400),
  mailed_key TEXT NOT NULL CHECK (length(mailed_key) <= 1000),
  told TEXT NOT NULL CHECK (told IN ('none', 'down', 'up')),
  flips TEXT NOT NULL CHECK (length(flips) <= 100 AND flips NOT GLOB '*[^0-9,]*')
) STRICT;

-- One row per mail to the operator, by a key that names what it is about and never an
-- address: `digest:<day>`, `weekly:<monday>`, `watch:<day>`, `alert:<group>:<opened>:<n>:<code of its problems>`,
-- `over:<group>:<closed>`. A row is written BEFORE the mail is handed to the mail server
-- (a claim), so two runs never send the same mail; it gets `sent_at` once the mail server took
-- it. A send that failed gives the claim back, counts the failure and is tried again at the
-- next run.
CREATE TABLE monitor_mail (
  key TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(key AS BLOB)) BETWEEN 1 AND 100 AND key NOT GLOB '*[^a-z0-9:-]*'),
  claimed_at INTEGER CHECK (claimed_at IS NULL OR claimed_at > 0),
  sent_at INTEGER CHECK (sent_at IS NULL OR sent_at > 0),
  failures INTEGER NOT NULL CHECK (failures >= 0),
  failed_at INTEGER CHECK (failed_at IS NULL OR failed_at > 0)
) STRICT;

-- Small facts the monitor keeps between runs: its run lock, when it first ran, when it first
-- saw the safety copy's status file or install marker, the days a restore test passed. Never
-- an address. Each run deletes the facts it no longer needs.
CREATE TABLE monitor_note (
  key TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(key AS BLOB)) BETWEEN 1 AND 100 AND key NOT GLOB '*[^a-z0-9:-]*'),
  value TEXT NOT NULL CHECK (length(value) <= 100),
  at INTEGER NOT NULL CHECK (at > 0)
) STRICT;

-- When each timer job last started and last ended without an error: the billing sweep, the
-- storage sweep and the monitor. A name of its shape, so a new job needs no change here.
CREATE TABLE job_run (
  job TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(job AS BLOB)) BETWEEN 1 AND 40 AND job NOT GLOB '*[^a-z0-9-]*'),
  last_ran_at INTEGER NOT NULL CHECK (last_ran_at > 0),
  last_ended_at INTEGER CHECK (last_ended_at IS NULL OR last_ended_at > 0)
) STRICT;

-- How the site's last mails went, as the mailer saw them (src/mail-record.ts): one row, the
-- time of the last send tried, of the last mail the mail server took, of the last one that
-- failed to connect, sign in or complete, and how many failed so in a row since the last that
-- went. A recipient the server refused is no failure here. No recipient, subject or text is
-- ever stored.
CREATE TABLE mail_outcome (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  last_tried_at INTEGER CHECK (last_tried_at IS NULL OR last_tried_at > 0),
  last_ok_at INTEGER CHECK (last_ok_at IS NULL OR last_ok_at > 0),
  last_failed_at INTEGER CHECK (last_failed_at IS NULL OR last_failed_at > 0),
  failed_in_a_row INTEGER NOT NULL CHECK (failed_in_a_row >= 0)
) STRICT;
