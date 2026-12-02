-- Content removed, account kept (the owner's decision of 2026-12-01). With BILLING_REMOVAL=on the
-- billing sweep no longer deletes a workspace and its account on the removal day: it removes what
-- the customer made (tours, images, clips and their files, the brand logo) and keeps the account,
-- the workspace row with its name and settings, and its billing history. The workspace is marked
-- with the time its content was removed. A dormant account (no subscription since) is warned from
-- 12 months after that and removed completely, with the admin's delete's own steps, 24 months after
-- it (src/removal-rules.ts, src/billing-sweep.ts).
--
-- Nullable columns, a column with a default, and one new table, so rows written before this
-- migration stay valid and the statements of the versions before it, which name none of them, still
-- run. Nothing is dropped, renamed or rebuilt, and no row is changed. A site without the Stripe
-- settings never reads or writes them.
--
-- The first statement fails on a database that already has this migration, so a second application
-- stops before it changes anything.

-- When the sweep removed the workspace's content. Null for every workspace whose content was never
-- removed, and again once it subscribes (the next sweep clears it; the mark counts for nothing from
-- the moment a subscription is live or ended after it).
ALTER TABLE workspace ADD COLUMN content_removed_at INTEGER CHECK (content_removed_at IS NULL OR content_removed_at > 0);

-- 1 for a removal that keeps the account and the workspace row (the sweep's content removal), 0 for
-- one that deletes them (an admin's delete, and the sweep's removal of a dormant account). Every row
-- written before this migration was a delete.
ALTER TABLE account_removal ADD COLUMN keeps_account INTEGER NOT NULL DEFAULT 0 CHECK (keeps_account IN (0, 1));

-- The warning mails before a dormant account is removed: 365, 183, 30 and 7 days before its removal
-- day, in the shape of billing_warning (migration 0024): which mail, for which removal day, under the
-- SHA-256 of the address (never the address), claimed before sending and marked sent once the mail
-- server took it, with the day it named. Deleted with the account.
CREATE TABLE dormant_warning (
  workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) = 27 AND substr(workspace_id, 1, 3) = 'ws_' AND substr(workspace_id, 4) NOT GLOB '*[^0-9a-f]*'),
  removal_at INTEGER NOT NULL CHECK (removal_at > 0),
  stage INTEGER NOT NULL CHECK (stage IN (365, 183, 30, 7)),
  email_sha256 TEXT NOT NULL CHECK (length(CAST(email_sha256 AS BLOB)) = 64 AND email_sha256 NOT GLOB '*[^0-9a-f]*'),
  claimed_at INTEGER NOT NULL CHECK (claimed_at > 0),
  sent_at INTEGER CHECK (sent_at IS NULL OR sent_at > 0),
  named_at INTEGER NOT NULL CHECK (named_at > 0),
  PRIMARY KEY (workspace_id, removal_at, stage, email_sha256)
) STRICT;
