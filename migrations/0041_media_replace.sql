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
-- since an object is never renamed. Null on every claim that was never moved.
--
-- Columns with no default but null, so every row written before this migration reads null (no
-- replacement, no moved claim) and the statements of the versions before it, which never name them,
-- still run. A site rolled back keeps the columns: no row of the version before is a replacement,
-- and a moved claim's object would be looked for under the item's own id and not found, so such an
-- item answers as gone there rather than serving anything else. Nothing is dropped or rebuilt.
--
-- The first statement fails on a database that already has this migration (a duplicate column), so a
-- second application stops before it changes anything.
ALTER TABLE media ADD COLUMN replaces TEXT CHECK (replaces IS NULL OR (length(replaces) = 28 AND length(CAST(replaces AS BLOB)) = 28 AND substr(replaces, 1, 4) = 'med_' AND substr(replaces, 5) NOT GLOB '*[^0-9a-f]*' AND replaces <> id AND state <> 'online'));
ALTER TABLE media_object ADD COLUMN home TEXT CHECK (home IS NULL OR (length(home) = 28 AND length(CAST(home AS BLOB)) = 28 AND substr(home, 1, 4) = 'med_' AND substr(home, 5) NOT GLOB '*[^0-9a-f]*' AND home <> media_id));
CREATE INDEX media_replaces ON media (workspace_id, replaces) WHERE replaces IS NOT NULL;
