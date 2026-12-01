// The last published version, kept for 30 days so a publish can be undone (Plan 18, decision 3,
// piece W5; migration 0042):
//
//   POST   /api/v1/tours/:id/go-back   {"version": "pub_..."} -> 200 the tour as live now | 202 checking its pictures
//   DELETE /api/v1/tours/:id/previous                           -> 204 | 202 files still to remove
//   GET    /api/v1/tours/:id/changes                            -> its `previous` (src/draft-view.ts)
//
// What is kept. When a publish commits, the version it replaces (its snapshot row, and every file it
// names) is copied into kept_version and kept_object in the same batch, before the new snapshot goes
// in. Its files that the new version keeps (the unchanged-picture reuse, migration 0040) stay live
// and are named in both places; its own files are named by kept_object alone and are no longer
// retired. Only one version is kept per tour: every commit first removes the version that was kept.
// A publish that says not to keep (keep_previous false on any of its requests, or a step marked in
// publish_forget, which card W3 sets for a hidden or cropped picture) removes the version that was
// kept and keeps none, and its replaced files retire as before this version.
//
// It is never served. Every page and picture route reads the live snapshot and snapshot_object, or a
// retired public_object row inside its grace (src/publish.ts, src/restricted.ts, src/page.ts,
// src/access.ts tourForServing); none reads these tables. So a kept version's own files stop being
// reachable at the commit that takes them out of the live version, with no grace, and stay so until
// they are deleted or a go-back puts them live again.
//
// Going back. A signed-in owner's session (a token cannot; the same paid-plan rule as the editor,
// src/draft.ts planRefusal) names the kept version's id, which GET .../changes gives. First its own
// files are looked for in storage, at most GO_BACK_CHECKS per request, in key order, and how many were
// found is recorded (kept_version.verified); the client sends the same request again while it answers
// 202. A file that is missing refuses the go-back (409 previous_incomplete) and changes nothing. Then
// ONE batch swaps: guarded (the kept version is still that one and unexpired, every one of its own
// files was found, the live version is still the one read, the tour is still published and the
// workspace's, no publish job and no access switch exist, and every file of the kept version is of the
// store the tour's setting says), it copies the live version into kept_version and kept_object (kept
// for 30 days from now, so going back can itself be undone), puts the kept version's text into the
// snapshot with the tour's title as it is now, makes snapshot_object name exactly the kept version's
// files, and removes the rows of the version put back. No file is copied, written or deleted, and no
// row of the draft is touched: the draft keeps its newer edits, which then show as unpublished.
//
// When it goes. After KEEP_MS (30 days from when it stopped being live): by the workspace's next
// housekeeping (src/publish.ts, on publish, unpublish, the tour list, an upload's create, a delete)
// and by the scheduled pass (publishedHousekeeping, in the storage step on both runtimes), which also
// removes due files of workspaces that make no request (a disabled one). At once: with unpublish,
// delete, every change of who may view the tour (its setting or its list, src/access.ts), an
// account's disable (by the admin or the billing sweep) or removal, a publish that keeps nothing, and
// DELETE .../previous. Removing it moves each of its own files (one no snapshot_object row names) into
// public_object as retired and due at once, in the batch that removes its rows, and the due files are
// deleted from storage by the clean-up that already deletes retired ones (clearDuePage). A file the
// live version uses is never touched, whichever way it is shared.
//
// Counting. Kept files are not counted against the storage allowance, as live copies are not
// (src/usage.ts): the plan prices them as the company's cost. They are bounded: one version per tour,
// of at most a published version's files (MAX_PUBLISH_STEPS pictures and a logo), for at most 30 days
// from when it stopped being live.
//
// On a database migration 0042 has not reached, nothing is kept and every statement naming its tables
// is left out (batchWithKept), at the cost of one call that fails first.
//
// This module holds the statements and the rules, and imports no route module, so publish, access,
// delete and the docs can load it in any order (test/node-import-order.test.ts); the routes and the
// scheduled pass are in src/go-back.ts.
import type { Deps, Stmt, Value } from "./ports.ts";

/** Random hex, as src/publish.ts makes its ids (kept here so this module imports none). */
function randomHex(bytes: number): string {
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) s += b.toString(16).padStart(2, "0");
  return s;
}

/** How long a version that stopped being live is kept: 30 days (the owner's decision 3, Plan 18). */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** The most of a kept version's own files one go-back request looks for in storage. */
export const GO_BACK_CHECKS = 24;
/** Workspaces one scheduled pass cleans, at most. */
export const KEPT_SWEEP_LIMIT = 4;

const NO_SUCH_TABLE = /(?:^|: )no such table: (?:main\.)?(?:kept_version|kept_object|publish_forget)(?:$|:| at offset )/;
const NO_SUCH_COLUMN = /(?:(?:^|: )no such column: (?:[a-z]{1,9}\.)?(?:keep_previous|forget_marks)|has no column named (?:keep_previous|forget_marks))(?:$|:| at offset )/;

/** True for the failure of a statement on a database migration 0042 has not reached, as the two runtimes word it. */
export function isBeforeKept(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (NO_SUCH_TABLE.test(e.message) || NO_SUCH_COLUMN.test(e.message)) return true;
  }
  return false;
}

const KEPT_ONLY = new WeakSet<Stmt>();
/** Marks a statement that names migration 0042's tables or columns, so batchWithKept can leave it out on a database before it. */
export function keptOnly(s: Stmt): Stmt {
  KEPT_ONLY.add(s);
  return s;
}
/**
 * One batch; on a database migration 0042 has not reached (a marked statement failed so), the same
 * batch once more without the marked statements. Any other failure is thrown as it is.
 */
export async function batchWithKept(deps: Deps, stmts: Stmt[]): Promise<void> {
  try {
    await deps.db.batch(stmts);
  } catch (err) {
    if (!isBeforeKept(err) || !stmts.some((s) => KEPT_ONLY.has(s))) throw err;
    const rest = stmts.filter((s) => !KEPT_ONLY.has(s));
    if (rest.length > 0) await deps.db.batch(rest);
  }
}

/**
 * Removes the kept version of every tour `scope` selects (a SELECT of tour ids, `params` its values):
 * each of its own files (one no snapshot_object row names, and no public_object row yet) becomes a
 * retired public_object row due at once, so no address serves it and the next clean-up deletes it, and
 * its rows go. A file the live version uses is left to the live version. Three statements, all marked.
 */
export function discardKeptStatements(scope: string, params: Value[], now: number): Stmt[] {
  return [
    keptOnly({
      sql: `INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, delete_after)
            SELECT k.image_key, k.tour_id, ?, 'retired', ?, ? FROM kept_object k
             WHERE k.tour_id IN (${scope})
               AND NOT EXISTS (SELECT 1 FROM snapshot_object s WHERE s.image_key = k.image_key)
               AND NOT EXISTS (SELECT 1 FROM public_object p WHERE p.image_key = k.image_key)
             GROUP BY k.image_key`,
      params: ["kept_" + randomHex(12), now, now, ...params],
    }),
    keptOnly({ sql: `DELETE FROM kept_object WHERE tour_id IN (${scope})`, params }),
    keptOnly({ sql: `DELETE FROM kept_version WHERE tour_id IN (${scope})`, params }),
  ];
}

/** The kept versions of a workspace that are past their 30 days, removed as discardKeptStatements removes one: for housekeeping's first batch. */
export function expireKeptStatements(workspaceId: string, now: number): Stmt[] {
  return discardKeptStatements("SELECT v.tour_id FROM kept_version v WHERE v.keep_until <= ? AND v.tour_id IN (SELECT id FROM tour WHERE workspace_id = ?)", [now, workspaceId], now);
}

/** A publish id of the shape kept_version takes; older snapshots without one are not kept. */
const KEEPABLE = "length(publish_id) = 28 AND substr(publish_id, 1, 4) = 'pub_' AND substr(publish_id, 5) NOT GLOB '*[^0-9a-f]*'";

/**
 * The statements a publish commit (src/publish.ts) runs BEFORE its snapshot statement, while the
 * snapshot is still the version it replaces: the version that was kept is removed (a newer publish
 * replaces it), and unless the job keeps nothing (keep_previous 0), the live version is copied into
 * kept_version and kept_object, kept for KEEP_MS from now. If the commit's guard fails, the batch,
 * and these with it, is undone.
 */
export function keepOnCommitStatements(tourId: string, publishId: string, now: number): Stmt[] {
  const keeps = "(SELECT coalesce(keep_previous, 1) FROM publish_job WHERE publish_id = ? AND tour_id = ?) = 1";
  return [
    ...discardKeptStatements("SELECT id FROM tour WHERE id = ?", [tourId], now),
    keptOnly({
      sql: `INSERT INTO kept_version (tour_id, publish_id, data, private_data, published_at, steps, draft_version, kept_at, keep_until)
            SELECT tour_id, publish_id, data, private_data, published_at, steps, draft_version, ?, ? FROM snapshot
             WHERE tour_id = ? AND publish_id IS NOT NULL AND ${KEEPABLE} AND ${keeps}`,
      params: [now, now + KEEP_MS, tourId, publishId, tourId],
    }),
    keptOnly({
      sql: `INSERT INTO kept_object (tour_id, publish_id, image_key, source_key, source_sha256)
            SELECT o.tour_id, v.publish_id, o.image_key, o.source_key, o.source_sha256 FROM snapshot_object o JOIN kept_version v ON v.tour_id = o.tour_id WHERE o.tour_id = ?`,
      params: [tourId],
    }),
  ];
}

/** The commit's condition for retiring a file of the replaced version: none the kept version names (src/publish.ts appends it). */
export const NOT_KEPT_SQL = "NOT EXISTS (SELECT 1 FROM kept_object k WHERE k.tour_id = snapshot_object.tour_id AND k.image_key = snapshot_object.image_key)";

/** Clears, at a commit, exactly the marks the job saw when it was recorded (a mark set later holds for the next publish). Before the job's row goes. */
export function clearMarksStatement(tourId: string, publishId: string): Stmt {
  return keptOnly({
    sql: `DELETE FROM publish_forget WHERE tour_id = ?
            AND EXISTS (SELECT 1 FROM json_each(coalesce((SELECT forget_marks FROM publish_job WHERE publish_id = ? AND tour_id = ?), '[]')) j
                         WHERE json_extract(j.value, '$[0]') = publish_forget.step_id AND json_extract(j.value, '$[1]') = publish_forget.mark)`,
    params: [tourId, publishId, tourId],
  });
}

/**
 * Card W3's mark: this step's earlier pictures must not be kept (a picture hidden or cropped in the
 * browser, whose original must leave the tour once the hidden one is published). The next publish
 * recorded while any mark exists keeps nothing and removes the version that was kept; its commit
 * clears the marks it saw. Kept with the tour, not the step row, so removing the step keeps it. Put
 * it in the same batch as the draft change that hides the picture. A new random mark each time, so
 * one set while a publish is running is not cleared by that publish.
 */
export function forgetStatement(tourId: string, stepId: string): Stmt {
  const mark = parseInt(randomHex(6), 16) + 1;
  return keptOnly({
    sql: `INSERT INTO publish_forget (tour_id, step_id, mark) SELECT id, ?, ? FROM tour WHERE id = ?
          ON CONFLICT (tour_id, step_id) DO UPDATE SET mark = excluded.mark`,
    params: [stepId, mark, tourId],
  });
}

/** What the editor is told of a tour's kept version: its id, when it was published, and until when it is kept. */
export type Previous = { version: string; published_at: number; until: number };

/** The SQL of `previous` for a tour row aliased `t` (one parameter: now), as JSON text or null. */
export const PREVIOUS_SQL = `(SELECT json_object('version', k.publish_id, 'published_at', k.published_at, 'until', k.keep_until) FROM kept_version k
                               WHERE k.tour_id = t.id AND k.keep_until > ? ORDER BY k.kept_at DESC LIMIT 1)`;

export function previousOf(text: unknown): Previous | null {
  if (typeof text !== "string") return null;
  try {
    const p = JSON.parse(text) as Previous;
    return typeof p.version === "string" && Number.isSafeInteger(p.published_at) && Number.isSafeInteger(p.until) ? p : null;
  } catch {
    return null;
  }
}
