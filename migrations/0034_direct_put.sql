-- The record of every upload address handed out for a write straight to the private store (Plan 7a,
-- card U3, src/direct-record.ts): one row per address, written BEFORE the address may be handed out,
-- so every object that could land under a direct key is named by a row until it has been removed.
-- One new table and its indexes. Everything is additive: nothing is dropped, renamed or rebuilt, and
-- no existing row is changed, so the version before it, which names none of this, still runs on a
-- database that has it (a site rolled back keeps the table and ignores it; no route of that version
-- hands out an address, so it writes no row), and going forward again finds every row as it was left.
--
-- A row belongs to one workspace and one owner: a tour's upload (`upload`, the upload's id) or a
-- shared item (`media`, the item's id), and names the step or part number, the claim, and the exact
-- key in the private store (src/object-keys.ts: `u/<upload id>/step-NNN.<claim>.<png|jpg>` or
-- `m/<item id>/part-NNN.<claim>`), with what was declared for it: its bytes, its SHA-256 and its
-- content type. expires_at is the latest moment the address can still be used.
--
-- A row moves one way only: live, then either landed (landed_at and landed_by: a route took the object,
-- in the batch whose random landed_by its own statements check, and from then on the object is named
-- by that route's own row), or claimed for removal (deleted_at: from then on it can never land), then
-- removed (removed_at: its object was removed at least once), then deleted, once the object has been
-- removed once more a late-landing window after that. A row is never both landed and claimed.
--
-- Bytes of rows neither landed nor removed count toward the workspace's storage allowance
-- (src/usage.ts; a tour upload's only once it is closing or gone, as its reservation holds them
-- before that). At most one row per owner and number is neither landed nor removed
-- (direct_put_live), so an open upload can never hold more objects than its reservation counts.
--
-- workspace_id names no foreign key, as storage_mail's (0026) does not: the version before deletes a
-- workspace without knowing this table, and a row left by a later version must not stop that delete.
-- Every statement of this version names the workspace itself, and a workspace's removal deletes its
-- rows before the workspace (src/account-removal.ts).
--
-- length() and GLOB read a text only up to its first NUL character, so every CHECK here that uses
-- them also compares the length in bytes, length(CAST(x AS BLOB)), as in 0008.
--
-- The first statement fails on a database that already has this migration, so a second application
-- stops before it changes anything.
CREATE TABLE direct_put (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(id AS BLOB)) = 28 AND substr(id, 1, 4) = 'put_' AND substr(id, 5) NOT GLOB '*[^0-9a-f]*'),
  workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) = 27 AND substr(workspace_id, 1, 3) = 'ws_' AND substr(workspace_id, 4) NOT GLOB '*[^0-9a-f]*'),
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('upload', 'media')),
  owner_id TEXT NOT NULL CHECK (
    (owner_kind = 'upload' AND length(CAST(owner_id AS BLOB)) = 27 AND substr(owner_id, 1, 3) = 'up_' AND substr(owner_id, 4) NOT GLOB '*[^0-9a-f]*')
    OR (owner_kind = 'media' AND length(CAST(owner_id AS BLOB)) = 28 AND substr(owner_id, 1, 4) = 'med_' AND substr(owner_id, 5) NOT GLOB '*[^0-9a-f]*')
  ),
  n INTEGER NOT NULL CHECK (n BETWEEN 0 AND 999),
  claim TEXT NOT NULL CHECK (length(CAST(claim AS BLOB)) = 24 AND claim NOT GLOB '*[^0-9a-f]*'),
  key TEXT NOT NULL CHECK (
    length(CAST(key AS BLOB)) BETWEEN 10 AND 200 AND key NOT GLOB '*[^a-z0-9._/-]*'
    AND ((owner_kind = 'upload' AND substr(key, 1, 2) = 'u/') OR (owner_kind = 'media' AND substr(key, 1, 2) = 'm/'))
  ),
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 2000000),
  sha256 TEXT NOT NULL CHECK (length(CAST(sha256 AS BLOB)) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/gif', 'video/mp4')),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  landed_at INTEGER CHECK (landed_at IS NULL OR landed_at > 0),
  landed_by TEXT CHECK (landed_by IS NULL OR (length(CAST(landed_by AS BLOB)) = 24 AND landed_by NOT GLOB '*[^0-9a-f]*')),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at > 0),
  removed_at INTEGER CHECK (removed_at IS NULL OR removed_at > 0),
  CHECK ((landed_at IS NULL) = (landed_by IS NULL)),
  CHECK (landed_at IS NULL OR deleted_at IS NULL),
  CHECK (removed_at IS NULL OR deleted_at IS NOT NULL)
) STRICT;
-- No two rows name one object.
CREATE UNIQUE INDEX direct_put_key ON direct_put (key);
-- At most one address per owner and number that is neither landed nor removed: a new one for the same
-- step or part waits until the last one's object has been removed.
CREATE UNIQUE INDEX direct_put_live ON direct_put (workspace_id, owner_kind, owner_id, n) WHERE landed_at IS NULL AND removed_at IS NULL;
-- An owner's rows (the cap of open addresses, adopt, forget), always with its workspace.
CREATE INDEX direct_put_owner ON direct_put (workspace_id, owner_kind, owner_id, n);
-- The clean-up across the site (the Worker's scheduled run, the Node storage-sweep), oldest first.
CREATE INDEX direct_put_expiry ON direct_put (expires_at);
-- The clean-up of one workspace (each create's sweep, a workspace's removal), oldest first.
CREATE INDEX direct_put_workspace_expiry ON direct_put (workspace_id, expires_at);
