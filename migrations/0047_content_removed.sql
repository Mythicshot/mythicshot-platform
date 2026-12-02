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

-- For a removal that keeps the account: 1 while the account is made active again at its end, 0 once an
-- admin disabled it during the removal (the disable sticks). Meaningless for a delete.
ALTER TABLE account_removal ADD COLUMN reenable INTEGER NOT NULL DEFAULT 1 CHECK (reenable IN (0, 1));

-- The removals the billing sweep had started and not stopped when this migration ran were deletes under
-- the rule before; from now on the sweep's removal on the content's clock keeps the account, so they
-- finish as content removals (the account active again at the end), never stopped half-way.
UPDATE account_removal SET keeps_account = 1 WHERE started_by = 'usr_000000000000000000000000' AND stopped_at IS NULL;

-- The warning mails before a dormant account is removed: 365, 183, 30 and 7 days before its removal
-- day, in the shape of billing_warning (migration 0024): which mail, for which removal day, under the
-- SHA-256 of the address (never the address), claimed before sending and marked sent once the mail
-- server took it, with the day it named. Deleted with the account.
-- A guard against an older version's sweep after going back: a delete the sweep starts (under its
-- all-zero id) for a workspace whose content was removed less than 730 days before is refused, so the
-- account kept is never deleted before its time. This version's own removal of a dormant account starts
-- on the day after the 730 days, and an admin's delete is never refused.
CREATE TRIGGER account_removal_content_kept BEFORE INSERT ON account_removal
WHEN NEW.started_by = 'usr_000000000000000000000000' AND NEW.keeps_account = 0
  AND EXISTS (SELECT 1 FROM workspace w WHERE w.id = NEW.workspace_id AND w.content_removed_at IS NOT NULL AND NEW.created_at - w.content_removed_at < 63072000000)
BEGIN SELECT RAISE(ABORT, 'content_kept_account'); END;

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
