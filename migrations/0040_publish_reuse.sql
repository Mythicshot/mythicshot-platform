-- A publish that leaves unchanged pictures alone (src/publish.ts): a picture of the draft that is
-- the same as one the tour's live version already has keeps that live file and its address, and
-- only the others are copied. "The same" is decided from what the server holds, never by reading
-- the pictures: the draft key a live file was copied from, and the draft picture's confirmed
-- SHA-256 at that moment. A draft key alone does not prove the bytes (a late resend can rewrite
-- one, after which the step's hash is made unknown, src/uploads.ts), so both must match, and a
-- picture whose hash is unknown is always copied.
--
-- snapshot_object.source_key, source_sha256: where a live file was copied from, written by the
-- publish that put it live. NULL for every row from before this migration, for a row an access
-- switch wrote (its files are copies of live files, not of draft pictures) and for a picture
-- whose hash was not known: such a file is never reused, and the next publish copies it as before.
-- public_object.source_sha256: the hash read with a pending row's source_key, carried into
-- snapshot_object by the commit.
-- publish_job.reused: the live keys a publish keeps, as a JSON list (NULL: none). The job's total
-- still counts every picture of the tour, so its commit takes effect only while every one of
-- these keys is still in the tour's live version, in the store its setting says. A build before
-- this one, which knows no such list, never commits such a job: its pending rows fall short of
-- the total.
--
-- Additive only: nothing is dropped, renamed or rebuilt, and no existing row is changed, so the
-- version before it, which never names these columns, still runs on a database that has them,
-- and going forward again finds them as they were left. The first statement fails on a database
-- that already has this migration, so a second application stops before it changes anything.
ALTER TABLE snapshot_object ADD COLUMN source_key TEXT;
ALTER TABLE snapshot_object ADD COLUMN source_sha256 TEXT CHECK (source_sha256 IS NULL OR (length(CAST(source_sha256 AS BLOB)) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE public_object ADD COLUMN source_sha256 TEXT CHECK (source_sha256 IS NULL OR (length(CAST(source_sha256 AS BLOB)) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE publish_job ADD COLUMN reused TEXT CHECK (reused IS NULL OR json_valid(reused));
