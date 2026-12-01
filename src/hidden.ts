// Hidden means gone (Plan 18, card W3, migration 0042): the SQL by which a publish retires, with no
// grace, the live files that were copied from a picture the web editor changed to hide part of it,
// and keeps the tour's list of such pictures (tour.hidden_keys) down to what still matters. Imports
// nothing, so src/publish.ts and src/draft-picture.ts may both import it in any order.
//
// The list holds draft keys; '*' stands for every live file whose source is not known (put live
// before migration 0040, or moved by an access switch), one of which may show the original. The
// web editor's hiding change adds the original's key only when a live file, or one a running publish
// copies, came from it (and '*' only while the live version has a file of unknown source), so the
// list never holds more than the tour's live files.

/** The marker for every live file whose source is not known. */
export const UNKNOWN_SOURCE = "*";

/**
 * True for a row `alias` of snapshot_object (or public_object) whose file was copied from a hidden
 * picture of its tour, or whose source is not known while the tour's list says '*'.
 */
export function hiddenSourceSql(alias: string): string {
  return `EXISTS (SELECT 1 FROM tour ht, json_each(coalesce(ht.hidden_keys, '[]')) hj WHERE ht.id = ${alias}.tour_id AND (hj.value = ${alias}.source_key OR (hj.value = '${UNKNOWN_SOURCE}' AND ${alias}.source_key IS NULL)))`;
}

/**
 * The list of the tour `tour` (an expression naming its row, as `tour` in an UPDATE of it) with the
 * keys `?` added (one parameter, a JSON list of draft keys): each only while a live file of the tour,
 * or a pending one of a running publish, was copied from it, and '*' while the live version has a
 * file whose source is not known; NULL for an empty list. The keys already listed are kept as they
 * are (the publish prunes them).
 */
export const HIDDEN_ADD_SQL = `(SELECT CASE WHEN count(*) = 0 THEN NULL ELSE json_group_array(v) END FROM (
    SELECT hj.value AS v FROM json_each(coalesce(tour.hidden_keys, '[]')) hj
    UNION SELECT nk.value FROM json_each(?) nk
     WHERE EXISTS (SELECT 1 FROM snapshot_object so WHERE so.tour_id = tour.id AND so.source_key = nk.value)
        OR EXISTS (SELECT 1 FROM public_object po WHERE po.tour_id = tour.id AND po.state = 'pending' AND po.source_key = nk.value)
    UNION SELECT '${UNKNOWN_SOURCE}' WHERE EXISTS (SELECT 1 FROM snapshot_object so WHERE so.tour_id = tour.id AND so.source_key IS NULL)))`;

/**
 * The list of the tour `tour` kept to what still matters after a publish's commit: a key while a live
 * file of the new version or a pending one comes from it, '*' while a live file's source is not known.
 */
export const HIDDEN_PRUNE_SQL = `(SELECT CASE WHEN count(*) = 0 THEN NULL ELSE json_group_array(hj.value) END FROM json_each(coalesce(tour.hidden_keys, '[]')) hj
   WHERE (hj.value = '${UNKNOWN_SOURCE}' AND EXISTS (SELECT 1 FROM snapshot_object so WHERE so.tour_id = tour.id AND so.source_key IS NULL))
      OR EXISTS (SELECT 1 FROM snapshot_object so WHERE so.tour_id = tour.id AND so.source_key = hj.value)
      OR EXISTS (SELECT 1 FROM public_object po WHERE po.tour_id = tour.id AND po.state = 'pending' AND po.source_key = hj.value))`;

const BEFORE_HIDDEN = /(?:(?:^|: )no such column: (?:[a-z]{1,9}\.)?hidden_keys|has no column named hidden_keys)(?:$|:| at offset |\s)/;

/**
 * True for the failure of a statement on a database migration 0042 has not reached: tour.hidden_keys
 * by name, read or written, as the two runtimes word it. Any other failure is a real failure.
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
