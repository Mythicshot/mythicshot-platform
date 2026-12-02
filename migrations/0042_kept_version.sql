-- The last published version is kept for 30 days, so a publish can be undone (Plan 18, decision 3,
-- piece W5; src/kept.ts). A publish that replaces a live version keeps that version here instead of
-- retiring its files, and a signed-in owner can put it live again ("go back") or remove it at once.
--
-- kept_version: the version a publish (or a go-back) took out of the live snapshot, as its snapshot
-- row was: its text (data, and for a restricted tour private_data with the stub in data), when it was
-- published, its publish id, its step count and the draft version it was built from. kept_at is when
-- it stopped being live and keep_until when it goes (kept_at plus 30 days). verified counts how many of
-- its own files (those the live version does not use, in key order) a go-back has found in storage so
-- far: a go-back checks them in steps and swaps only once every one is there. One row per tour at most:
-- every statement that writes one first removes the tour's other, and a go-back writes the version it
-- takes out in the same batch that removes the one it puts back, so two rows exist only inside that
-- batch. That is why the key is (tour_id, publish_id).
--
-- kept_object: every file the kept version names (each step's picture and the cover's logo), with where
-- it was copied from as snapshot_object has it. A file both the live and the kept version use (a picture
-- the unchanged-picture reuse kept, migration 0040) is named in snapshot_object AND here: the live
-- version owns it, and no clean-up of the kept version touches a key snapshot_object names. A file only
-- the kept version names is owned here: no address serves it (every picture route and page reads the
-- live snapshot and snapshot_object, or a retired row inside its grace, never these tables), and it is
-- deleted from storage only by moving it to public_object as retired and due at once, in the same batch
-- that removes its row here, so every file is named by a row until it is gone.
--
-- publish_forget: a step whose earlier pictures must not be kept (card W3: a picture hidden or cropped in
-- the browser, whose original must leave the tour once the hidden one is published). Keyed by the tour
-- and the step's id, not joined to the step row, so removing the step from the draft does not lose it.
-- mark is a random positive number set with it. A publish recorded while the tour has any mark keeps
-- nothing (keep_previous 0) and remembers the marks it saw (forget_marks); its commit removes the
-- version that was kept and clears exactly those marks, so a mark set later holds for the next publish.
--
-- publish_job.keep_previous: 0 for a publish that must keep nothing (asked by keep_previous false in a
-- request, or a mark); 1 or NULL (a job an older build recorded) to keep. Only ever set to 0 once the job
-- exists. publish_job.forget_marks: the marks the job saw, as a JSON list of [step id, mark].
--
-- Additive only: two new tables and two columns with no default but null, so the version before this
-- one, which never names them, still runs on a database that has them. That version never serves a kept
-- version (it does not know these tables) but neither does it remove one: its unpublish, delete and
-- account removal leave kept rows and their files, and its delete of a tour that has any is refused by
-- the foreign keys. Before going back to it, count them, and remove every kept version as the runbooks
-- say (docs/runbook-cloudflare.md, docs/runbook-docker.md). The first statement fails on a database that
-- already has this migration, so a second application stops before it changes anything.
CREATE TABLE kept_version (
  tour_id TEXT NOT NULL REFERENCES tour (id),
  publish_id TEXT NOT NULL CHECK (length(publish_id) = 28 AND length(CAST(publish_id AS BLOB)) = 28 AND substr(publish_id, 1, 4) = 'pub_' AND substr(publish_id, 5) NOT GLOB '*[^0-9a-f]*'),
  data TEXT NOT NULL,
  private_data TEXT,
  published_at INTEGER NOT NULL,
  steps INTEGER,
  draft_version INTEGER,
  kept_at INTEGER NOT NULL,
  keep_until INTEGER NOT NULL CHECK (keep_until >= kept_at),
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified >= 0),
  PRIMARY KEY (tour_id, publish_id)
) STRICT;
CREATE INDEX kept_version_due ON kept_version (keep_until);

CREATE TABLE kept_object (
  tour_id TEXT NOT NULL REFERENCES tour (id),
  publish_id TEXT NOT NULL,
  image_key TEXT NOT NULL,
  source_key TEXT,
  source_sha256 TEXT CHECK (source_sha256 IS NULL OR (length(CAST(source_sha256 AS BLOB)) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*')),
  PRIMARY KEY (tour_id, publish_id, image_key)
) STRICT;
CREATE INDEX kept_object_key ON kept_object (image_key);

CREATE TABLE publish_forget (
  tour_id TEXT NOT NULL REFERENCES tour (id),
  step_id TEXT NOT NULL,
  mark INTEGER NOT NULL CHECK (mark > 0),
  PRIMARY KEY (tour_id, step_id)
) STRICT;

ALTER TABLE publish_job ADD COLUMN keep_previous INTEGER CHECK (keep_previous IS NULL OR keep_previous IN (0, 1));
ALTER TABLE publish_job ADD COLUMN forget_marks TEXT CHECK (forget_marks IS NULL OR json_valid(forget_marks));
