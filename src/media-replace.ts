// Replacing the file of a shared item (Plan 7d, card P7, migration 0041): what the item code in
// src/media.ts needs to run on a database the migration has not reached. Imports nothing, so any file
// may import it in any order.
//
// A replace is an upload of its own (a media row naming the item in `replaces`), and its commit moves
// its claim rows onto the item, each keeping its object where it was written (`home`, the id its key
// carries). On a database before 0041 neither column exists: no replace can be started (the create's
// insert names `replaces` and fails, answered replace_unavailable), and no claim was ever moved, so
// every read that names `home` is made again with null in its place.

/** The columns migration 0041 adds: media.replaces and media_object.home. */
export const REPLACE_COLUMNS = ["replaces", "home", "retired_at", "last_replace"] as const;

/**
 * A column of migration 0041 by name, with exactly the aliases this build reads it under (o and mv for
 * a claim row, m, r, rp and o for an item row), read or written, as the two runtimes write it.
 */
const BEFORE_REPLACE =
  /(?:(?:^|: )no such column: (?:(?:(?:o|mv)\.)?(?:home|retired_at)|(?:(?:m|r|rp|o)\.)?replaces|(?:m\.)?last_replace)|has no column named (?:replaces|home|retired_at|last_replace))(?:$|:| at offset )/;

/**
 * True for the failure of a statement on a database migration 0041 has not reached: one of its
 * columns by name, read (`no such column: o.home`) or written (`table media has no column named
 * replaces`), as the two runtimes write it. Any other failure is a real failure.
 */
export function isBeforeReplace(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_REPLACE.test(e.message)) return true;
  }
  return false;
}

/**
 * Runs `run` with the column of a claim's home (`o.home` for the claim rows aliased `o`), and on a
 * database migration 0041 has not reached once more with NULL in its place: no claim was moved there.
 */
export async function withHome<T>(run: (home: string) => Promise<T>, alias = "o"): Promise<T> {
  try {
    return await run(`${alias}.home`);
  } catch (err) {
    if (!isBeforeReplace(err)) throw err;
    return run("NULL");
  }
}

/**
 * Runs `run` with true, and on a database migration 0041 has not reached once more with false: a
 * statement that names its columns in more than its select list builds both forms from the flag.
 */
export async function at0041<T>(run: (has: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (err) {
    if (!isBeforeReplace(err)) throw err;
    return run(false);
  }
}

/** The answer of a replace on a database migration 0041 has not reached: fixed text. */
export const REPLACE_UNAVAILABLE = "this server cannot replace an item's file until its database is upgraded; try again later";
