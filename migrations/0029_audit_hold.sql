-- The audit trim (0.1.78): the workspaces whose audit rows are held. Additive only: one new
-- table, so rows written before this migration stay valid and the statements of the versions
-- before it, which name none of this, still run. Nothing is dropped, renamed or rebuilt, and no
-- existing row is changed. (Numbered 0029: 0027 and 0028 are taken by work on other branches.)
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.

-- One row per workspace an operator has put on hold (the admin command `audit-hold`, for a
-- dispute): while its row is here, the audit trim (src/audit-trim.ts) deletes none of the audit
-- rows whose workspace_id is this id, however old. `held_since` is when the hold began.
--
-- The id has no reference to the workspace table, on purpose: audit rows outlive the deletion of
-- their account and workspace (they name the workspace by its id as text), so a hold must
-- outlive it too, and may be set on the id of a workspace that is already gone. Deleting an
-- account never touches this table; only `audit-hold --workspace <id> off` removes a row. No
-- route of the app reads or writes it.
CREATE TABLE audit_hold (
  workspace_id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) = 27 AND substr(workspace_id, 1, 3) = 'ws_' AND substr(workspace_id, 4) NOT GLOB '*[^0-9a-f]*'),
  held_since INTEGER NOT NULL CHECK (held_since > 0)
) STRICT;
