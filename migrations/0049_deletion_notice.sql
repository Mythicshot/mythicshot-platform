-- A notice to an account when a lot is deleted from it (src/deletion-notice.ts): two new tables; and
-- an index for the monitor's count of replaced pictures past due (src/monitor-checks.ts). Nothing
-- else, so rows written before this migration stay valid and the statements of the versions
-- before it, which name neither, still run. Nothing is dropped, renamed or rebuilt, and no existing
-- row is changed.
--
-- 0046, 0047 and 0048 are other slices' (open sign-up's first landing, content removed, a chapter's upload revision).
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.

-- One row per item (a tour, or a shared image or clip) a member's dashboard session or a connected
-- computer's token deleted, written after the answer, by the request that deleted it, once per item
-- (`item_id`, unique within its workspace, so two DELETEs of one item at once count it once).
-- Never for the operator's removal of an account, the billing sweep or any automatic clean-up: those
-- do not go through the two delete routes. `by_token` is the id of the token that deleted it, NULL
-- for a dashboard session. Rows older than a day are removed by the scheduled storage step, a page at
-- a time, and every row of a workspace with the workspace (src/account-removal.ts). No foreign key, so a build
-- before this one can still delete the workspace.
CREATE TABLE item_deletion (
  workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) = 27 AND substr(workspace_id, 1, 3) = 'ws_' AND substr(workspace_id, 4) NOT GLOB '*[^0-9a-f]*'),
  at INTEGER NOT NULL CHECK (at > 0),
  kind TEXT NOT NULL CHECK (kind IN ('tour', 'media')),
  item_id TEXT NOT NULL CHECK (length(CAST(item_id AS BLOB)) BETWEEN 1 AND 64),
  by_token TEXT CHECK (by_token IS NULL OR (length(CAST(by_token AS BLOB)) <= 64 AND substr(by_token, 1, 4) = 'tok_'))
) STRICT;
CREATE INDEX item_deletion_workspace ON item_deletion (workspace_id, at);
CREATE UNIQUE INDEX item_deletion_item ON item_deletion (workspace_id, item_id);
CREATE INDEX item_deletion_at ON item_deletion (at);

-- When the workspace's owner was last sent the notice: at most one a day. Written as the claim before
-- the mail is handed over, so two requests never send it twice; a mail that could not be sent keeps
-- its claim (it may have arrived) and is recorded as `deletion_notice_not_sent`.
CREATE TABLE deletion_notice (
  workspace_id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) = 27 AND substr(workspace_id, 1, 3) = 'ws_' AND substr(workspace_id, 4) NOT GLOB '*[^0-9a-f]*'),
  sent_at INTEGER NOT NULL CHECK (sent_at > 0)
) STRICT;

-- The monitor's kept-past-time check counts replaced pictures recorded more than 48 hours ago
-- (src/monitor-checks.ts, overdueCounts): a range on created_at, not a scan of the table.
CREATE INDEX replaced_object_created ON replaced_object (created_at);
