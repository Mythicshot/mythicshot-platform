// Hidden means gone (Plan 18, card W3, migration 0042): the SQL by which a publish retires, with no
// grace, every old live file of a tour whose picture the web editor changed to hide part of it, and
// keeps the tour's list of hidden pictures (tour.hidden_keys) down to what still matters. Imports
// nothing, so src/publish.ts and src/draft-picture.ts may both import it in any order.
//
// The rule is deliberately over-inclusive (review of W3): while the tour's list holds anything, the
// publish that commits retires every live file of the previous version with no grace, and makes every
// file an earlier publish retired, still in its grace, due at once. So no older copy of the original
// can stay served, whatever its source is known as: copied by an earlier publish (and retired since,
// with a removed duplicate, say), moved by an access switch, or put live before migration 0040. The
// cost is that visitors still on the page for that one publish lose its other pictures a minute early.

/** True for the tour of id `tourIdSql` (an SQL expression) whose list of hidden pictures holds anything. */
export const tourHidesSql = (tourIdSql: string) => `(SELECT hidden_keys FROM tour WHERE id = ${tourIdSql}) IS NOT NULL`;

/**
 * The list of the tour `tour` (an expression naming its row, as `tour` in an UPDATE of it) with the
 * keys `?` added (one parameter, a JSON list of draft keys), whatever the tour has live: an unpublished
 * tour's list is cleared by its first publish.
 */
export const HIDDEN_ADD_SQL = `(SELECT json_group_array(v) FROM (
    SELECT hj.value AS v FROM json_each(coalesce(tour.hidden_keys, '[]')) hj
    UNION SELECT nk.value FROM json_each(?) nk))`;

/**
 * The list of the tour `tour` kept to what still matters after a publish's commit: a key while a live
 * file of the new version, or a pending one of a running publish, was copied from it; else NULL.
 */
export const HIDDEN_PRUNE_SQL = `(SELECT CASE WHEN count(*) = 0 THEN NULL ELSE json_group_array(hj.value) END FROM json_each(coalesce(tour.hidden_keys, '[]')) hj
   WHERE EXISTS (SELECT 1 FROM snapshot_object so WHERE so.tour_id = tour.id AND so.source_key = hj.value)
      OR EXISTS (SELECT 1 FROM public_object po WHERE po.tour_id = tour.id AND po.state = 'pending' AND po.source_key = hj.value))`;

const BEFORE_HIDDEN = /(?:(?:^|: )no such column: (?:[a-z]{1,9}\.)?(?:hidden_keys|pending_bytes)|has no column named (?:hidden_keys|pending_bytes))(?:$|:| at offset |\s)/;

/**
 * True for the failure of a statement on a database migration 0042 has not reached: tour.hidden_keys
 * or replaced_object.pending_bytes by name, read or written, as the two runtimes word it.
 */
export function isBeforeHidden(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) if (BEFORE_HIDDEN.test(e.message)) return true;
  return false;
}

/** Runs `run` with true, and on a database migration 0042 has not reached once more with false (nothing can have been hidden there). */
export async function hiddenToo<T>(run: (hidden: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (err) {
    if (!isBeforeHidden(err)) throw err;
    return run(false);
  }
}
