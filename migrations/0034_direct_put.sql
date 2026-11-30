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
-- content type. expires_at is the latest moment the address can still be used; landed_at is set when
-- a route took the object as landed (adopt), and from then on the object is named by that route's own
-- row; deleted_at is set by the first pass of the clean-up (or a delete of the owner), once the
-- object was removed, and the second pass removes it once more and then the row. A row is never both
-- landed and deleted.
--
-- Bytes of rows neither landed nor deleted count toward the workspace's storage allowance
-- (src/usage.ts; a tour upload's only once it is closing or gone, as its reservation holds them
-- before that).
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
  id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(id AS BLOB)) = 27 AND substr(id, 1, 3) = 'dp_' AND substr(id, 4) NOT GLOB '*[^0-9a-f]*'),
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
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at > 0),
  CHECK (landed_at IS NULL OR deleted_at IS NULL)
) STRICT;
-- No two rows name one object.
CREATE UNIQUE INDEX direct_put_key ON direct_put (key);
-- An owner's rows (the cap of open addresses, adopt, forget), always with its workspace.
CREATE INDEX direct_put_owner ON direct_put (workspace_id, owner_kind, owner_id, n);
-- The clean-up across the site (the Worker's scheduled run, the Node storage-sweep), oldest first.
CREATE INDEX direct_put_expiry ON direct_put (expires_at);
-- The clean-up of one workspace (each create's sweep, a workspace's removal), oldest first.
CREATE INDEX direct_put_workspace_expiry ON direct_put (workspace_id, expires_at);
