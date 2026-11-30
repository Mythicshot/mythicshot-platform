-- The workspace's own stamp on its shared pages (src/workspace-brand.ts, Plan 16): whether its
-- logo is drawn on a small dark chip in a corner of the picture, and which corner. Two nullable
-- columns, so rows written before this migration stay valid and the statements of the versions
-- before it, which never name them, still run: a site rolled back to the version before keeps the
-- columns and ignores them (no page shows an own stamp), and going forward again finds every
-- choice as it was left. Nothing is dropped, renamed or rebuilt, and no row is changed.
--
-- brand_stamp: 1 when the workspace chose "Your logo", null for "No stamp" (the default). The
-- stamp shows only while the brand is allowed for the workspace and a logo is set, so removing
-- the logo leaves the choice stored and shows nothing.
-- brand_stamp_corner: 'tl', 'tr' or 'bl'; null is the bottom right corner (the default), so each
-- corner has exactly one way to be stored.
--
-- Every statement fails on a database that already has this migration (a duplicate column), so a
-- second application stops at its first statement before it changes anything.
ALTER TABLE workspace ADD COLUMN brand_stamp INTEGER CHECK (brand_stamp IS NULL OR brand_stamp = 1);
ALTER TABLE workspace ADD COLUMN brand_stamp_corner TEXT CHECK (brand_stamp_corner IS NULL OR brand_stamp_corner IN ('tl', 'tr', 'bl'));
