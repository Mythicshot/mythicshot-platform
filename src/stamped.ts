// Uploads that already carry the Mythicshot stamp (Plan 7d, migration 0038). The app draws the
// trial stamp into the files a workspace uploads when GET /api/v1/me says to (`stamp_uploads`,
// src/tours.ts: the pages' own rule, creditSql in src/credit.ts), and says so on the create
// (`stamped: true`) of an image or a clip (POST /api/v1/media) or of a tour's pictures (POST
// /api/v1/uploads: a new tour, a new chapter, a replace). It is stored true only while the
// workspace's pages show the trial stamp at that moment: the same creditSql, inside the create's
// own insert, with no call more; otherwise false, and the answer says what was stored. The page
// then draws no stamp at all over that item: neither the trial stamp (creditFor, src/credit.ts)
// nor, after the workspace subscribes, its own (brandFor, src/workspace-brand.ts), since the file
// carries a stamp already.
//
// Where it is kept: media.stamped per item (a replace of its file, POST /api/v1/media/:id/replace,
// stores the flag on its own row by the same rule, and its commit gives the item that flag with the
// file, absent being false); upload.stamped until the commit copies it to the
// chapter it makes or replaces (chapter.stamped). A replace sets the chapter's flag to what it
// stored, absent being false, so clean pictures over stamped ones clear it; and a replace whose
// flag differs from the chapter's reuses none of its pictures (src/uploads.ts), so a flag never
// goes with files uploaded under the other one. A tour carries the stamp while it has a chapter
// and every one of its chapters does (tourStampedSql); a tour with chapters of both kinds has the
// page's stamp drawn over all of them. A publish writes that into the snapshot (`stamped: true`,
// src/publish.ts), and the tour's pages read it from there, so the live page changes only
// together with the pictures it shows.
//
// The server cannot check that a file really carries the stamp: the flag is the uploader's word
// for its own workspace's files, and every statement that reads or writes it is scoped by the
// workspace of the credential, as the rest of the item's row is.
//
// On a database migration 0038 has not reached (the code started before its migrations ran),
// each statement is made again without the column (beforeStampedToo): the field is taken and
// nothing of it is stored, every answer says false, and every page draws the stamp as before.

/** The column migration 0038 adds to media, upload and chapter. */
export const STAMPED_COLUMNS = ["stamped"] as const;

const BEFORE_STAMPED = /(?:(?:^|: )no such column: (?:[a-z]{1,9}\.)?stamped|has no column named stamped)(?:$|:| at offset )/;

/**
 * True for the failure of a statement on a database migration 0038 has not reached: the column by
 * its name, read (`no such column: m.stamped`) or written (`table media has no column named
 * stamped`), as the two runtimes write it (the same after `D1_ERROR: ` and before ` at offset ` or
 * `: SQLITE_ERROR` on Workers). Any other failure, another missing name included, is a real failure.
 */
export function isBeforeStamped(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_STAMPED.test(e.message)) return true;
  }
  return false;
}

/**
 * A statement with the flag, and on a database migration 0038 has not reached the same statement
 * without it. One call, or two only on such a database. `also`: another failure that means the
 * same, for a statement that reads more than the flag (a create's check of the trial reads the
 * credit line's column of migration 0031, which such a database lacks too). Any other failure is
 * a failure.
 */
export async function beforeStampedToo<T>(withColumn: () => Promise<T>, without: () => Promise<T>, also?: (err: unknown) => boolean): Promise<T> {
  try {
    return await withColumn();
  } catch (err) {
    if (!isBeforeStamped(err) && !(also?.(err) ?? false)) throw err;
    return without();
  }
}

/** The answer a refused `stamped` field gets: fixed text. */
export const STAMPED_NEEDS = "stamped must be true or false";

/**
 * The optional `stamped` field of a create's body: absent is false, true or false as given, and
 * anything else (null, a number, a string, a list, an object) is refused (null).
 */
export function stampedField(body: Record<string, unknown>): { stated: boolean; value: boolean } | null {
  if (!Object.hasOwn(body, "stamped")) return { stated: false, value: false };
  const v = body.stamped;
  return typeof v === "boolean" ? { stated: true, value: v } : null;
}

/**
 * Whether the tour `t` in scope (a column of the query, such as `t.id`) carries the stamp: it has
 * at least one chapter and every one of them does. No parameter; on a database migration 0038 has
 * not reached (`column` false), 0.
 */
export function tourStampedSql(tourId: string, column = true): string {
  if (!/^[a-z]{1,2}\.id$/.test(tourId)) throw new Error("not a tour column");
  if (!column) return "0";
  return `(EXISTS (SELECT 1 FROM chapter sc WHERE sc.tour_id = ${tourId}) AND NOT EXISTS (SELECT 1 FROM chapter sc WHERE sc.tour_id = ${tourId} AND sc.stamped = 0))`;
}
