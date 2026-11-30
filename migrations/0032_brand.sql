-- The workspace's brand on its shared pages (src/workspace-brand.ts): its own logo, where the logo
-- leads, and whether one colour replaces each tour's own. Nullable columns and one index, so rows
-- written before this migration stay valid and the statements of the versions before it, which
-- never name them, still run: a site rolled back to the version before keeps the columns and
-- ignores them (no page shows a brand; an account it deletes leaves its logo file behind), and going forward again finds every brand as it was left.
-- Nothing is dropped, renamed or rebuilt, and no row is changed.
--
-- The logo: its key in the private store (chosen by the server), its type as read from its bytes,
-- its size in bytes (counted toward the storage allowance), its width and height in pixels, and
-- the name its address carries (32 hex characters of a hash over its bytes and a random part, new
-- at every upload, so a replaced or removed logo's address finds nothing at once). The server
-- writes the six together or clears them together. Null: no logo.
--
-- The link: an https address the server has checked and normalised (at most 2,000 characters).
-- Null: the logo is shown alone. The colour mode: 'own' or null keeps each tour's own colour,
-- 'one' puts brand_color, a lowercase #rrggbb, in its place on the pages.
--
-- Every statement fails on a database that already has this migration (a duplicate column, then
-- the index's name), so a second application stops at its first statement before it changes
-- anything.
ALTER TABLE workspace ADD COLUMN brand_logo_key TEXT CHECK (brand_logo_key IS NULL OR (length(brand_logo_key) BETWEEN 10 AND 200 AND substr(brand_logo_key, 1, 6) = 'brand/' AND brand_logo_key NOT GLOB '*[^a-z0-9._/-]*'));
ALTER TABLE workspace ADD COLUMN brand_logo_type TEXT CHECK (brand_logo_type IS NULL OR brand_logo_type IN ('png', 'jpg'));
ALTER TABLE workspace ADD COLUMN brand_logo_bytes INTEGER CHECK (brand_logo_bytes IS NULL OR brand_logo_bytes BETWEEN 1 AND 200000);
ALTER TABLE workspace ADD COLUMN brand_logo_width INTEGER CHECK (brand_logo_width IS NULL OR brand_logo_width BETWEEN 1 AND 2048);
ALTER TABLE workspace ADD COLUMN brand_logo_height INTEGER CHECK (brand_logo_height IS NULL OR brand_logo_height BETWEEN 1 AND 1024);
ALTER TABLE workspace ADD COLUMN brand_logo_hash TEXT CHECK (brand_logo_hash IS NULL OR (length(brand_logo_hash) = 32 AND brand_logo_hash NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE workspace ADD COLUMN brand_link TEXT CHECK (brand_link IS NULL OR (length(brand_link) BETWEEN 12 AND 2000 AND substr(brand_link, 1, 8) = 'https://'));
ALTER TABLE workspace ADD COLUMN brand_color_mode TEXT CHECK (brand_color_mode IS NULL OR brand_color_mode IN ('own', 'one'));
ALTER TABLE workspace ADD COLUMN brand_color TEXT CHECK (brand_color IS NULL OR (length(brand_color) = 7 AND substr(brand_color, 1, 1) = '#' AND substr(brand_color, 2) NOT GLOB '*[^0-9a-f]*'));
-- A viewer's request for a logo finds its workspace by the name in its address.
CREATE UNIQUE INDEX workspace_brand_logo_hash ON workspace (brand_logo_hash);
