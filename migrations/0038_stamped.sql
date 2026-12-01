-- Uploads that already carry the Mythicshot stamp (Plan 7d, src/stamped.ts). The app draws the
-- stamp into the files a trial workspace uploads (GET /api/v1/me says when: stamp_uploads), and
-- says so on the create (`stamped: true`), so the page draws no stamp over them. It is stored true
-- only while the workspace's pages show the trial stamp. The server cannot check that a file
-- really carries the stamp; the flag is the uploader's word for its own files, and only ever takes
-- a stamp away from its own workspace's pages.
--
-- One column with a default on each of three tables, so every row written before this migration
-- reads 0 (not stamped: the page draws the stamp as it always did), and the statements of the
-- versions before it, which never name the column, still run: a site rolled back to the version
-- before keeps the columns and ignores them (every page draws the stamp as before), and going
-- forward again finds every flag as it was left. Nothing is dropped, renamed or rebuilt, and no
-- row is changed but for the default it reads.
--
-- media.stamped: an image's or a clip's file carries the stamp, as its create said. An item's
-- file never changes once it is online, so neither does its flag.
-- upload.stamped: what an upload of a tour's pictures said on its create, until its commit
-- copies it to the chapter it makes or replaces.
-- chapter.stamped: the chapter's pictures carry the stamp. A tour carries it while every one of
-- its chapters does; a publish writes that into the snapshot (src/publish.ts), and the page
-- reads it from there, so the live page changes only with the pictures it shows.
--
-- Each is 0 or 1, never null, so each answer has exactly one way to be stored.
--
-- The trigger: a replace of a chapter gives it a new revision (the id of its upload, as for
-- migration 0020's trigger), and its pictures are then the replace's. When revision changes the
-- flag is cleared in the same statement, and this build sets it again in a later statement of
-- the same batch from what the replace said (src/replace.ts). So a replace by a version before
-- this one, which knows no flag, leaves clean pictures with no flag, and the stamp drawn over
-- them, never stamped-looking pictures without one. The trigger writes one column of the very row
-- being changed, never another row, so it can reach nothing of another tour or workspace.
--
-- The first statement fails on a database that already has this migration (a duplicate column),
-- so a second application stops before it changes anything.
ALTER TABLE media ADD COLUMN stamped INTEGER NOT NULL DEFAULT 0 CHECK (stamped IN (0, 1));
ALTER TABLE upload ADD COLUMN stamped INTEGER NOT NULL DEFAULT 0 CHECK (stamped IN (0, 1));
ALTER TABLE chapter ADD COLUMN stamped INTEGER NOT NULL DEFAULT 0 CHECK (stamped IN (0, 1));
CREATE TRIGGER chapter_stamped_follows_revision AFTER UPDATE OF revision ON chapter WHEN NEW.revision IS NOT OLD.revision BEGIN UPDATE chapter SET stamped = 0 WHERE id = NEW.id; END;
