-- Open sign-up (the SIGNUP setting, src/signup.ts): with SIGNUP=open anyone can make an account from
-- the sign-in page with nothing but an email address. With SIGNUP=invite (the default) signup_code is
-- never written; trial_used and the trial end are written with billing on, whatever SIGNUP says.
--
-- signup_code: a link mailed to an address that has no account. It is the only thing an unconfirmed
-- address costs: no account, workspace or anything that counts against a limit exists until the link
-- is followed. The mailed link carries a single-use code, "dpn_" and 40 hex characters (160 random
-- bits), after the `#`; only its SHA-256 hex digest is stored (hash), with the CHECK of 0008's
-- signin_code. email holds what parseEmail in src/accounts.ts returned, with 0012's CHECK. A code
-- works once (used_at) and until expires_at, 15 minutes after it was made, as a sign-in code; the row
-- is swept a day after it expired, with the sign-in codes (sweepSessions in src/sessions.ts).
--
-- trial_used: one row per address whose workspace was on a trial when its account was removed, so the
-- address does not get a second trial when it signs up or is invited again. Never the address itself:
-- address_hash is an HMAC-SHA256 of the address in a fingerprint form (a "+tag" dropped, and for Gmail
-- the dots), keyed by a key derived from the site's STRIPE_WEBHOOK_SECRET (trials exist only while
-- billing is on), in 64 lowercase hex characters. trial_started_at is when that first trial started;
-- expires_at is 12 months after the removal, when the sweep deletes the row.
--
-- workspace.trial_ends_at: when the workspace's trial ends, for a workspace whose trial does not run
-- the usual 90 days from its creation. Null on every row but the workspace of an address that had a
-- trial before: its trial ends the moment it is made, so it can subscribe at once.
--
-- user_username_plain and its two guards: a new username, or a username changed, may not equal an
-- existing one once hyphens are removed ("mara" and "ma-ra"). Rows that already collide are left as
-- they are: the guards judge only the row being written, so this migration never fails on existing
-- data, and only names chosen from now on are held to the rule. The index is not unique for the same
-- reason; it only makes the guards' lookup quick. An exact repeat is left to the unique index of 0008,
-- so its refusal is the one it always was.
--
-- Additive only: two new tables, one column with no default but null, an index and two guards, so the
-- version before this one, which never names them, still runs on a database that has them (a username
-- it writes is held to the rule too). That version knows no open sign-up (it is invite-only) and reads
-- no trial end, so on it an account made after a removal would have a full trial from its creation.
-- The first statement fails on a database that already has this migration, so a second application
-- stops before it changes anything.
CREATE TABLE signup_code (
  hash TEXT PRIMARY KEY NOT NULL CHECK (length(hash) = 64 AND length(CAST(hash AS BLOB)) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
  email TEXT NOT NULL CHECK (email = lower(email) AND length(CAST(email AS BLOB)) = length(email) AND length(email) BETWEEN 3 AND 254 AND instr(email, '@') > 1 AND instr(substr(email, instr(email, '@') + 1), '@') = 0 AND email NOT GLOB '*[^!-~]*'),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  used_at INTEGER
) STRICT;
-- The sweep, oldest first.
CREATE INDEX signup_code_expires ON signup_code (expires_at);

CREATE TABLE trial_used (
  address_hash TEXT PRIMARY KEY NOT NULL CHECK (length(address_hash) = 64 AND length(CAST(address_hash AS BLOB)) = 64 AND address_hash NOT GLOB '*[^0-9a-f]*'),
  trial_started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > trial_started_at)
) STRICT;
-- The sweep, oldest first.
CREATE INDEX trial_used_expires ON trial_used (expires_at);

ALTER TABLE workspace ADD COLUMN trial_ends_at INTEGER;

CREATE INDEX user_username_plain ON user (replace(username, '-', '')) WHERE username IS NOT NULL;
CREATE TRIGGER user_username_plain_insert BEFORE INSERT ON user WHEN NEW.username IS NOT NULL AND EXISTS (SELECT 1 FROM user o WHERE o.username IS NOT NULL AND o.username <> NEW.username AND replace(o.username, '-', '') = replace(NEW.username, '-', '')) BEGIN SELECT RAISE(ABORT, 'username_plain_taken'); END;
CREATE TRIGGER user_username_plain_update BEFORE UPDATE OF username ON user WHEN NEW.username IS NOT NULL AND NEW.username IS NOT OLD.username AND EXISTS (SELECT 1 FROM user o WHERE o.id <> NEW.id AND o.username IS NOT NULL AND o.username <> NEW.username AND replace(o.username, '-', '') = replace(NEW.username, '-', '')) BEGIN SELECT RAISE(ABORT, 'username_plain_taken'); END;
