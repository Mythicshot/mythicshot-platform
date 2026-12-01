-- A step keeps where the recording's click was (Plan 18, the web editor, src/draft.ts).
--
-- The editor moves a step's pulse by changing step.click_x and click_y, which the player reads.
-- Its "Pulse: where I clicked" needs the click as it was recorded, so each step also keeps that,
-- in two columns nothing but this trigger writes: recorded_x and recorded_y, in percent, both null
-- for a step whose recording had no click.
--
-- The trigger: every step inserted from now on records its own click, in the statement that
-- inserts it. Steps are inserted only by an upload's commit and a chapter replace's commit (of
-- this build or of any version before it, which never name these columns), and the editor never
-- inserts one; it only updates click_x and click_y, which this trigger does not follow. So the
-- recorded click is always the click the uploaded manifest gave. The trigger writes the very row
-- being inserted, never another row, so it can reach nothing of another tour or workspace.
--
-- Rows written before this migration take their click as it is now: no version before this one
-- could move a step's click (the web editor comes with this migration), so it is the click the
-- upload gave. The publish never reads these columns, so a snapshot is the text of before.
--
-- Nothing is dropped, renamed or rebuilt, and the statements of the version before still run.
-- The first statement fails on a database that already has this migration (a duplicate column),
-- so a second application stops before it changes anything.
ALTER TABLE step ADD COLUMN recorded_x REAL;
ALTER TABLE step ADD COLUMN recorded_y REAL;
UPDATE step SET recorded_x = click_x, recorded_y = click_y;
CREATE TRIGGER step_records_click AFTER INSERT ON step BEGIN UPDATE step SET recorded_x = NEW.click_x, recorded_y = NEW.click_y WHERE rowid = NEW.rowid; END;
