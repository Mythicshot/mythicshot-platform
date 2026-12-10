-- A plan given for free by the site's admin (docs/admin-edits-design.md, "Granted plans"): the
-- plan, until when, and since when. While it lasts the workspace has that plan exactly as a
-- subscriber of it has it (src/billing-rules.ts, standingOf's "granted"); a live subscription wins
-- and the grant waits underneath. Taking it back sets its end to that moment, so a grant that ran
-- out and one taken back are one case. Who gave it, when and the values before and after are in
-- the audit record (`plan_granted`), so there is no note or label column.
--
-- Nullable columns of workspace only (and, at the end, the audit record's own order and its indexes), so rows written before this migration stay valid and the
-- statements of the versions before it, which name none of them, still run. Nothing is dropped,
-- renamed or rebuilt, and no row is changed. A site without the Stripe settings never reads or
-- writes them; they are here for when billing is switched on later.
--
-- The first statement fails on a database that already has this migration, so a second application
-- stops before it changes anything.

-- The plan given: 'essentials' (Mythicshot Essentials) or 'personal' (Mythicshot Personal). Null for a
-- workspace that was never given one.
ALTER TABLE workspace ADD COLUMN granted_plan TEXT CHECK (granted_plan IS NULL OR granted_plan IN ('essentials', 'personal'));

-- When it ends (ms, the start of the UTC day after the last free day the admin chose, or the moment it
-- was taken back). Null for no end.
ALTER TABLE workspace ADD COLUMN granted_until INTEGER CHECK (granted_until IS NULL OR granted_until > 0);

-- When it was given (ms), for the Admin page's "since".
ALTER TABLE workspace ADD COLUMN granted_at INTEGER CHECK (granted_at IS NULL OR granted_at > 0);

-- The removal day the billing sweep's start of a removal was guarded on (rework round 6, M4): each later pass
-- goes on only while the warnings of that day, to that address, are all still recorded. Null for an admin's
-- delete and for a removal started before this migration.
ALTER TABLE account_removal ADD COLUMN removal_day INTEGER CHECK (removal_day IS NULL OR removal_day > 0);


-- The audit record's own order (rework round 4, I1), for the CSV file's parts: `seq` numbers every row in
-- the order it was written, 1, 2, 3 and on, never reused and never changed. A row's `at` is the time its
-- statement was built and its id is random, so neither orders rows by when they were written; the table's
-- rowid can be reused once the highest row is deleted, and changed by a VACUUM. The rows already here are
-- numbered in (at, id) order; every row after them takes the next number, given by a trigger in the
-- statement that writes it, from the one-row table audit_seq, which only grows. No row may bring a number
-- of its own, a number once given cannot change, and with the counter's row missing no row is written at all
-- (rework round 5, K7): never a row without its number. A part of the file is a range of these numbers: a row
-- written later always has a larger one, so it is in a later part, never in the gap between two.
ALTER TABLE audit ADD COLUMN seq INTEGER CHECK (seq IS NULL OR seq > 0);
UPDATE audit SET seq = o.n FROM (SELECT id, row_number() OVER (ORDER BY at, id) AS n FROM audit) AS o WHERE o.id = audit.id;
CREATE TABLE audit_seq (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next INTEGER NOT NULL CHECK (next > 0)
) STRICT;
INSERT INTO audit_seq (id, next) SELECT 1, coalesce(max(seq), 0) + 1 FROM audit;
CREATE UNIQUE INDEX audit_seq_order ON audit (seq);
-- The audit record's two filters on the Admin page (src/audit-view.ts): one workspace's rows (those that
-- name it as their workspace or their subject) and the admin actions (their events), for the viewer's pages
-- and the CSV file's parts alike.
CREATE INDEX audit_workspace_seq ON audit (workspace_id, seq);
CREATE INDEX audit_subject_seq ON audit (subject, seq);
CREATE INDEX audit_event_seq ON audit (event, seq);
CREATE TRIGGER audit_seq_given BEFORE INSERT ON audit WHEN NEW.seq IS NOT NULL BEGIN SELECT RAISE(ABORT, 'audit_seq_given'); END;
CREATE TRIGGER audit_seq_counter BEFORE INSERT ON audit WHEN NOT EXISTS (SELECT 1 FROM audit_seq WHERE id = 1) BEGIN SELECT RAISE(ABORT, 'audit_seq_missing'); END;
CREATE TRIGGER audit_seq_fill AFTER INSERT ON audit BEGIN UPDATE audit SET seq = (SELECT next FROM audit_seq WHERE id = 1) WHERE id = NEW.id; UPDATE audit_seq SET next = next + 1 WHERE id = 1; END;
CREATE TRIGGER audit_seq_kept BEFORE UPDATE OF seq ON audit WHEN OLD.seq IS NOT NULL BEGIN SELECT RAISE(ABORT, 'audit_seq_kept'); END;
-- The counter itself only grows (rework round 8, R3): an update that does not move it on is refused, and so is
-- deleting its row. Its only writer is audit_seq_fill above (next + 1). These triggers do not stop someone with direct
-- access to the database from replacing the row (INSERT OR REPLACE runs no delete trigger unless recursive triggers
-- are on), nor from dropping the triggers: they guard against the app's own mistakes, not against that access.
CREATE TRIGGER audit_seq_grows BEFORE UPDATE ON audit_seq WHEN NEW.next <= OLD.next OR NEW.id IS NOT OLD.id BEGIN SELECT RAISE(ABORT, 'audit_seq_grows'); END;
CREATE TRIGGER audit_seq_kept_row BEFORE DELETE ON audit_seq BEGIN SELECT RAISE(ABORT, 'audit_seq_kept_row'); END;
-- Nothing changes a row once written (rework round 6, N6): no code updates the audit table, so a change of any of its
-- own columns is refused here, and of its number by audit_seq_kept above (only its insert's trigger gives it one, once).
-- Deleting stays possible: the audit trim deletes old rows, and records each run.
CREATE TRIGGER audit_unchanged BEFORE UPDATE ON audit WHEN NOT (NEW.id IS OLD.id AND NEW.at IS OLD.at AND NEW.event IS OLD.event AND NEW.user_id IS OLD.user_id AND NEW.workspace_id IS OLD.workspace_id AND NEW.subject IS OLD.subject AND NEW.detail IS OLD.detail) BEGIN SELECT RAISE(ABORT, 'audit_unchanged'); END;
