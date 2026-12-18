// What removing an account does to the ideas board (Plan 22, migration 0052; the owner's approved rule): its votes
// are deleted, and its ideas stay on the board with no author. Imports nothing, so the account's removal
// (src/account-removal.ts, the one code that deletes an account: an admin's delete and the billing sweep's removal of
// a dormant account both end in its last batch) takes it without the board's routes.

/**
 * The statements of the account `uid`'s removal on the board, for the batch that deletes the account, before the
 * account's row: every vote of the account deleted, and every idea it posted kept with author_id NULL. Named by the
 * account's id alone, so nothing of another account is reached. Nothing else of an idea changes (not even its
 * updated_at: what the idea says is unchanged).
 */
export function ideaStatements(uid: string): { sql: string; params: string[] }[] {
  return [
    { sql: "DELETE FROM idea_vote WHERE user_id = ?", params: [uid] },
    { sql: "UPDATE idea SET author_id = NULL WHERE author_id = ?", params: [uid] },
  ];
}

/**
 * True for the error of a database migration 0052 has not reached: the board's tables are missing, in the words of
 * both targets (with D1's own prefix and suffix on Workers).
 */
export function isBeforeIdeas(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such table: (?:main\.)?(?:idea|idea_vote|idea_change)(?:$|:| at offset |\s)/.test(e.message)) return true;
  }
  return false;
}
