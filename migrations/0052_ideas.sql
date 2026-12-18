-- The ideas board (Plan 22, src/ideas.ts): ideas people suggest, their votes, and the text an admin's change
-- replaced. Three new tables and their indexes, nothing else: rows written before this migration stay valid and
-- the statements of the versions before it, which name none of them, still run. Nothing is dropped, renamed or
-- rebuilt, and no existing row is changed. A site without IDEAS_BOARD=on never reads or writes them.
--
-- Ideas belong to the whole install, never to a workspace: the first rows people write that are not inside a
-- workspace. An idea keeps the account that posted it (author_id) only so the author can see the idea's state and
-- so limits can be kept; no answer ever names it. When that account is removed its votes are deleted and its
-- ideas stay, with author_id set to NULL (src/account-removal.ts, finalStatements). author_id and user_id refer to
-- the account's row, so a removal that forgot either would fail rather than leave an id that names nobody (both
-- targets enforce foreign keys). Ideas are never deleted: declining, hiding and merging only change the state.
--
-- The first statement fails on a database that already has this migration, so a second application stops before
-- it changes anything.

-- One idea. `id` is "idea_" and 24 lowercase hex characters (96 random bits): the public id and the row id.
-- `state` is who may see it: waiting (its author and admins, until an admin approves it), public, declined (its
-- author and admins, with the optional reason only its author is shown), hidden (admins only; it was public),
-- merged (merged_into names the idea it was merged into, never a merged one). `status` is where it is on the
-- roadmap, `version` the release it is planned for or shipped in (digits and dots, or NULL for none yet).
CREATE TABLE idea (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(id AS BLOB)) = 29 AND substr(id, 1, 5) = 'idea_' AND substr(id, 6) NOT GLOB '*[^0-9a-f]*'),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  area TEXT NOT NULL CHECK (area IN ('windows_app', 'dashboard', 'tours', 'images', 'gifs', 'other')),
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'public', 'declined', 'hidden', 'merged')),
  status TEXT NOT NULL DEFAULT 'under_review' CHECK (status IN ('under_review', 'planned', 'in_progress', 'shipped')),
  version TEXT CHECK (version IS NULL OR (length(version) BETWEEN 1 AND 20 AND version GLOB '[0-9]*' AND version GLOB '*[0-9]' AND version NOT GLOB '*[^0-9.]*' AND version NOT GLOB '*..*')),
  author_id TEXT REFERENCES user (id),
  decline_reason TEXT CHECK (decline_reason IS NULL OR length(decline_reason) BETWEEN 1 AND 300),
  merged_into TEXT REFERENCES idea (id),
  created_at INTEGER NOT NULL CHECK (created_at > 0),
  updated_at INTEGER NOT NULL CHECK (updated_at > 0),
  CHECK ((state = 'merged') = (merged_into IS NOT NULL)),
  CHECK (merged_into IS NULL OR merged_into <> id)
) STRICT;
CREATE INDEX idea_state_created ON idea (state, created_at);
CREATE INDEX idea_author ON idea (author_id);
CREATE INDEX idea_merged_into ON idea (merged_into);

-- One vote: one account, one idea, once. The author's own vote is the first, written with the idea.
CREATE TABLE idea_vote (
  idea_id TEXT NOT NULL REFERENCES idea (id),
  user_id TEXT NOT NULL REFERENCES user (id),
  at INTEGER NOT NULL CHECK (at > 0),
  PRIMARY KEY (idea_id, user_id)
) STRICT;
CREATE INDEX idea_vote_user ON idea_vote (user_id);

-- The text an admin's change of an idea replaced, and what replaced it: a title, a description or a decline
-- reason is longer than the audit record's detail may be, so its audit row (`idea_edited`, `idea_declined`,
-- `idea_approved`) records which fields changed, and these rows, named by that audit row's id, hold the text
-- before and after. Written in the same batch as the change and its audit row. Deleted only with that audit
-- row, by the audit trim (src/audit-trim.ts), in the same write; no account id: who acted is in the audit row.
CREATE TABLE idea_change (
  audit_id TEXT NOT NULL CHECK (length(CAST(audit_id AS BLOB)) = 28 AND substr(audit_id, 1, 4) = 'aud_' AND substr(audit_id, 5) NOT GLOB '*[^0-9a-f]*'),
  idea_id TEXT NOT NULL REFERENCES idea (id),
  field TEXT NOT NULL CHECK (field IN ('title', 'body', 'decline_reason')),
  before TEXT CHECK (before IS NULL OR length(before) <= 2000),
  after TEXT CHECK (after IS NULL OR length(after) <= 2000),
  at INTEGER NOT NULL CHECK (at > 0),
  PRIMARY KEY (audit_id, field)
) STRICT;
CREATE INDEX idea_change_idea ON idea_change (idea_id, at);
