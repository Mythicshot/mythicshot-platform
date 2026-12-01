-- Replacing the file of a shared item (Plan 7d, card P7; src/media.ts, POST /api/v1/media/:id/replace).
-- A replace is an upload of its own: a media row in state 'uploading' that names the online item it
-- replaces, with its parts, preview, checks, limits, storage count and sweep exactly as any item's.
-- Its commit swaps the item's files in one batch: the item's current claims stop being current (from
-- then on no address serves them, and they are removed as any replaced claim), the replacement's
-- claim rows move onto the item, and the replacement's row goes. The item keeps its id, link, title,
-- who may view it and its date.
--
-- media.replaces: on a replacement, the id of the item it replaces; null on every other row. A
-- replacement is never online (the CHECK), so no serving route can ever find it: only its commit
-- puts its files online, and then on the item it names.
-- media_object.home: the item whose id a claim's object key carries (m/<home>/...), when that is not
-- the row the claim belongs to now: a claim moved by a replace keeps its object where it was written,
-- since an object is never renamed. Null on every claim that was never moved. Indexed, as a send still
-- under way for a replace finds its own claim by it after the swap moved it.
-- media_object.retired_at: when a replace's commit took the claim out of current. Such an object is
-- served by no address from that moment, and is kept a short grace (src/media.ts, SWAP_GRACE_MS) so a
-- download already under way can finish, then removed. Null on every other claim.
-- media.last_replace: on an item, the id of the replace last swapped into it, so a commit sent again
-- after a lost answer answers the item again. Null until the item's first replace.
--
-- Columns with no default but null, so every row written before this migration reads null (no
-- replacement, no moved claim) and the statements of the versions before it, which never name them,
-- still run. Nothing is dropped or rebuilt.
--
-- Rollback: once any replace exists, finished or not, do not go back to a version before this one.
-- Such a version still answers a replaced item's page, but its file, download and preview are broken
-- (it looks for a moved claim's object under the item's own id); an open replace can never be
-- committed and is not closed by its item's delete; and its clean-ups leave moved and swapped-out
-- files in storage. Both must be 0 before going back:
--   SELECT count(*) FROM media WHERE replaces IS NOT NULL
--   SELECT count(*) FROM media_object WHERE home IS NOT NULL
--
-- The first statement fails on a database that already has this migration (a duplicate column), so a
-- second application stops before it changes anything.
ALTER TABLE media ADD COLUMN replaces TEXT CHECK (replaces IS NULL OR (length(replaces) = 28 AND length(CAST(replaces AS BLOB)) = 28 AND substr(replaces, 1, 4) = 'med_' AND substr(replaces, 5) NOT GLOB '*[^0-9a-f]*' AND replaces <> id AND state <> 'online'));
ALTER TABLE media_object ADD COLUMN home TEXT CHECK (home IS NULL OR (length(home) = 28 AND length(CAST(home AS BLOB)) = 28 AND substr(home, 1, 4) = 'med_' AND substr(home, 5) NOT GLOB '*[^0-9a-f]*' AND home <> media_id));
ALTER TABLE media_object ADD COLUMN retired_at INTEGER CHECK (retired_at IS NULL OR (retired_at >= 0 AND current = 0));
ALTER TABLE media ADD COLUMN last_replace TEXT CHECK (last_replace IS NULL OR (length(last_replace) = 28 AND length(CAST(last_replace AS BLOB)) = 28 AND substr(last_replace, 1, 4) = 'med_' AND substr(last_replace, 5) NOT GLOB '*[^0-9a-f]*' AND last_replace <> id));
CREATE INDEX media_replaces ON media (workspace_id, replaces) WHERE replaces IS NOT NULL;
CREATE INDEX media_object_home ON media_object (home) WHERE home IS NOT NULL;
