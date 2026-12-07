-- A plan given for free by the site's admin (docs/admin-edits-design.md, "Granted plans"): the
-- plan, until when, and since when. While it lasts the workspace has that plan exactly as a
-- subscriber of it has it (src/billing-rules.ts, standingOf's "granted"); a live subscription wins
-- and the grant waits underneath. Taking it back sets its end to that moment, so a grant that ran
-- out and one taken back are one case. Who gave it, when and the values before and after are in
-- the audit record (`plan_granted`), so there is no note or label column.
--
-- Nullable columns of workspace only (and three indexes of the audit record, at the end), so rows written before this migration stay valid and the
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

-- The audit record's two filters on the Admin page (src/audit-view.ts): one workspace's rows (those that
-- name it as their workspace or their subject) and the admin actions (their events), each newest first.
-- Indexes only: no row is changed.
CREATE INDEX audit_workspace_at ON audit (workspace_id, at, id);
CREATE INDEX audit_subject_at ON audit (subject, at, id);
CREATE INDEX audit_event_at ON audit (event, at, id);
