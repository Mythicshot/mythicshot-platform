// Going back to the previous published version, removing it, and the scheduled clean-up of
// published files (Plan 18, piece W5): the routes and the pass that carry out src/kept.ts, which
// holds the statements and says what is kept, where, and why it is never served.
import type { Hono } from "hono";
import { requireAuth, type Auth } from "./auth.ts";
import { metered, SUBREQUEST_BUDGET } from "./budget.ts";
import { planRefusal } from "./draft.ts";
import { apiError, json, noContent, readCapped } from "./http.ts";
import { GO_BACK_CHECKS, KEEP_MS, KEPT_SWEEP_LIMIT, PREVIOUS_SQL, batchWithKept, beforeKeptToo, discardKeptStatements, isBeforeKept, previousOf, type Previous } from "./kept.ts";
import { isNotNullViolation, type Deps, type Stmt } from "./ports.ts";
import { clearDuePage, housekeeping, randomHex, storeOfKey } from "./publish.ts";
import { noDisabledAccount } from "./accounts.ts";
import { LIMITS_KEPT, hitLimit, workspaceKey } from "./rate.ts";

const TOUR_ID = /^tour_[0-9a-f]{24}$/;
const VERSION = /^pub_[0-9a-f]{24}$/;
const GO_BACK_BODY_BYTES = 1024;
/** The calls a go-back request keeps in hand after its checks: the swap's batch, a look after a failed one. */
const CALLS_AFTER_CHECKS = 3;

// ---- The routes ----

const notFound = () => apiError(404, "not_found", "no such tour");
const noPrevious = () => apiError(409, "no_previous_version", "this tour keeps no such previous version (it was removed, has expired, or a later publish replaced it); nothing was changed");
const incomplete = () => apiError(409, "previous_incomplete", "a picture of the previous version is missing from storage, so it cannot be put back; nothing was changed");
const busy = () => apiError(409, "publish_busy", "this tour is being published, or changed while going back; nothing was changed; try again");
const switching = () => apiError(409, "access_switching", "who may view this tour is being changed; send that change again until it is done, then go back");

async function readVersion(req: Request): Promise<string | Response> {
  const bad = () => apiError(400, "bad_request", 'the body must be {"version": "<the previous version\'s id from GET /api/v1/tours/{id}/changes>"}');
  const raw = await readCapped(req, GO_BACK_BODY_BYTES);
  if (raw === "too_large") return apiError(413, "too_large", `the request is over ${GO_BACK_BODY_BYTES} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return bad();
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return bad();
  const keys = Object.keys(body);
  const v = (body as Record<string, unknown>).version;
  if (keys.length !== 1 || typeof v !== "string" || !VERSION.test(v)) return bad();
  return v;
}

type State = {
  slug: string;
  access: "public" | "people" | "me";
  viewers: number;
  switching: number;
  busy: number;
  live_id: string | null;
  live_steps: number | null;
  live_published_at: number | null;
  kept_steps: number | null;
  verified: number | null;
  /** The kept version's own files (none the live version names), in key order, as JSON; null when that version is not kept. */
  own: string | null;
  previous: string | null;
  /** 1 when an account of the workspace is disabled, which hides all of it (src/accounts.ts): nothing may be put live then. */
  hidden: number;
};

/** The tour as a go-back sees it, in one read; null for a tour not of this workspace. On a database before 0042, as one that keeps nothing. */
async function readState(deps: Deps, auth: Auth, id: string, version: string): Promise<State | null> {
  const now = deps.now();
  const head = `SELECT t.slug, t.access, (SELECT count(*) FROM tour_viewer v WHERE v.tour_id = t.id) AS viewers,
                       EXISTS (SELECT 1 FROM access_switch w WHERE w.tour_id = t.id) AS switching,
                       EXISTS (SELECT 1 FROM publish_job j WHERE j.tour_id = t.id) AS busy,
                       CASE WHEN t.status = 'published' THEN s.publish_id END AS live_id, s.steps AS live_steps, s.published_at AS live_published_at,
                       NOT (${noDisabledAccount("t.workspace_id")}) AS hidden`;
  try {
    return await deps.db.first<State>(
      `${head}, k.steps AS kept_steps, k.verified,
              CASE WHEN k.publish_id IS NULL THEN NULL ELSE
                (SELECT json_group_array(image_key) FROM (SELECT o.image_key FROM kept_object o WHERE o.tour_id = t.id AND o.publish_id = k.publish_id
                    AND NOT EXISTS (SELECT 1 FROM snapshot_object so WHERE so.image_key = o.image_key) ORDER BY o.image_key)) END AS own,
              ${PREVIOUS_SQL} AS previous
         FROM tour t LEFT JOIN snapshot s ON s.tour_id = t.id LEFT JOIN kept_version k ON k.tour_id = t.id AND k.publish_id = ? AND k.keep_until > ?
        WHERE t.id = ? AND t.workspace_id = ?`,
      [now, version, now, id, auth.workspaceId],
    );
  } catch (err) {
    if (!isBeforeKept(err)) throw err;
    const row = await deps.db.first<Omit<State, "kept_steps" | "verified" | "own" | "previous">>(`${head} FROM tour t LEFT JOIN snapshot s ON s.tour_id = t.id WHERE t.id = ? AND t.workspace_id = ?`, [id, auth.workspaceId]);
    return row === null ? null : { ...row, kept_steps: null, verified: null, own: null, previous: null };
  }
}

/** The answer of a go-back that is done, as a finished publish answers, with the version now kept. */
function liveAnswer(st: State, steps: number, previous: Previous | null): Response {
  return json(200, { slug: st.slug, url: `/t/${st.slug}`, steps, access: st.access, viewers: st.viewers, previous });
}

/**
 * The swap, one batch (see the top of this file). Its guard is the first statement, which changes
 * the kept version's row only while every condition holds, and the second, which makes the tour's
 * status NULL (refused, so the whole batch is undone) unless the first changed exactly one row.
 */
function swapStatements(auth: Auth, id: string, version: string, live: string, oldVerified: number, verified: number, now: number): Stmt[] {
  const ws = auth.workspaceId;
  const own = `(SELECT count(*) FROM kept_object o WHERE o.tour_id = ? AND o.publish_id = ? AND NOT EXISTS (SELECT 1 FROM snapshot_object so WHERE so.image_key = o.image_key))`;
  const text = (column: "data" | "private_data") =>
    `(SELECT CASE WHEN k.private_data IS NULL THEN ${column === "data" ? "json_set(k.data, '$.title', t.title)" : "NULL"}
                  ELSE ${column === "data" ? "k.data" : "json_set(k.private_data, '$.title', t.title)"} END
        FROM kept_version k JOIN tour t ON t.id = k.tour_id WHERE k.tour_id = ? AND k.publish_id = ?)`;
  const kept = (column: string) => `(SELECT ${column} FROM kept_version WHERE tour_id = ? AND publish_id = ?)`;
  return [
    {
      sql: `UPDATE kept_version SET verified = ?
             WHERE tour_id = ? AND publish_id = ? AND keep_until > ? AND verified = ? AND ${own} <= ?
               AND EXISTS (SELECT 1 FROM tour t JOIN snapshot s ON s.tour_id = t.id WHERE t.id = ? AND t.workspace_id = ? AND t.status = 'published' AND s.publish_id = ?)
               AND NOT EXISTS (SELECT 1 FROM publish_job j WHERE j.tour_id = ?)
               AND NOT EXISTS (SELECT 1 FROM access_switch w WHERE w.tour_id = ?)
               AND NOT EXISTS (SELECT 1 FROM kept_object o JOIN tour t ON t.id = o.tour_id
                                WHERE o.tour_id = ? AND o.publish_id = ? AND (substr(o.image_key, 1, 2) = 'p/') <> (t.access = 'public'))`,
      params: [verified, id, version, now, oldVerified, id, version, verified, id, ws, live, id, id, id, version],
    },
    { sql: "UPDATE tour SET status = CASE WHEN changes() = 1 THEN 'published' END, published_at = ? WHERE id = ? AND workspace_id = ?", params: [now, id, ws] },
    // The live version becomes the kept one, for 30 days from now, with every file it names.
    {
      sql: `INSERT INTO kept_version (tour_id, publish_id, data, private_data, published_at, steps, draft_version, kept_at, keep_until)
            SELECT tour_id, publish_id, data, private_data, published_at, steps, draft_version, ?, ? FROM snapshot WHERE tour_id = ? AND publish_id = ?`,
      params: [now, now + KEEP_MS, id, live],
    },
    {
      sql: "INSERT INTO kept_object (tour_id, publish_id, image_key, source_key, source_sha256) SELECT tour_id, ?, image_key, source_key, source_sha256 FROM snapshot_object WHERE tour_id = ?",
      params: [live, id],
    },
    // The kept version goes live, with the tour's title as it is now.
    {
      sql: `UPDATE snapshot SET data = ${text("data")}, private_data = ${text("private_data")}, published_at = ${kept("published_at")}, publish_id = ?,
                                steps = ${kept("steps")}, draft_version = ${kept("draft_version")}
             WHERE tour_id = ?`,
      params: [id, version, id, version, id, version, version, id, version, id, version, id],
    },
    // snapshot_object names exactly the kept version's files: those it shares with the version that was live stay as they are.
    {
      sql: `INSERT INTO snapshot_object (tour_id, image_key, source_key, source_sha256)
            SELECT tour_id, image_key, source_key, source_sha256 FROM kept_object
             WHERE tour_id = ? AND publish_id = ? AND image_key NOT IN (SELECT image_key FROM snapshot_object WHERE tour_id = ?)`,
      params: [id, version, id],
    },
    { sql: "DELETE FROM snapshot_object WHERE tour_id = ? AND image_key NOT IN (SELECT image_key FROM kept_object WHERE tour_id = ? AND publish_id = ?)", params: [id, id, version] },
    { sql: "DELETE FROM kept_object WHERE tour_id = ? AND publish_id = ?", params: [id, version] },
    { sql: "DELETE FROM kept_version WHERE tour_id = ? AND publish_id = ?", params: [id, version] },
  ];
}

/** Whether a stored file is there: one read, its body let go unread. */
async function present(deps: Deps, key: string): Promise<boolean> {
  const file = await storeOfKey(deps, key).get(key);
  if (file === null) return false;
  await file.body.cancel().catch(() => {});
  return true;
}

/** The workspace's limit on these two routes (LIMITS_KEPT): 429 rate_limited with retry-after once it is reached. One call. */
async function rateLimited(deps: Deps, workspaceId: string): Promise<Response | null> {
  const hit = await hitLimit(deps, LIMITS_KEPT.request, await workspaceKey(workspaceId));
  if (!hit.over) return null;
  const res = apiError(429, "rate_limited", `this workspace went back to or removed previous versions ${LIMITS_KEPT.request.most} times in the last hour; try again later`);
  res.headers.set("retry-after", String(hit.retryAfterSeconds));
  return res;
}

export function keptRoutes(app: Hono, deps: Deps): void {
  // Go back. 2 calls for the session, 4 housekeeping, 1 read, the plan (0 without billing, else 1 to
  // 3), up to GO_BACK_CHECKS store reads, then 1 write (202) or the swap's batch, and after a failed
  // swap 1 read: within SUBREQUEST_BUDGET, the checks sized from what is left.
  app.post("/api/v1/tours/:id/go-back", async (c) => {
    const meter = metered(deps);
    const d = meter.deps;
    const auth = await requireAuth(c.req.raw, d, { only: "session" });
    if (auth instanceof Response) return auth;
    const version = await readVersion(c.req.raw);
    if (version instanceof Response) return version;
    const id = c.req.param("id");
    if (!TOUR_ID.test(id)) return notFound();
    // Housekeeping first, as a publish does: a kept version past its 30 days is removed, and an
    // abandoned publish of this workspace no longer counts as one in progress.
    await housekeeping(d, auth.workspaceId, id, 1);
    let st = await readState(d, auth, id, version);
    // A workspace a disabled account hides answers as the public routes answer it: as no such tour.
    if (st === null || st.hidden === 1) return notFound();
    // Counted only for the workspace's own tour, so a request naming another's writes nothing at all.
    const limited = await rateLimited(d, auth.workspaceId);
    if (limited !== null) return limited;
    const refused = await planRefusal(d, auth, true);
    if (refused !== null) return refused;

    // What the state says, before anything is checked or changed; a go-back sent again after a lost
    // answer finds its version live and answers as it did.
    const decide = (s: State): Response | null => {
      if (s.live_id === version) return liveAnswer(s, s.live_steps ?? 0, previousOf(s.previous));
      // On a site with PUBLIC_IMAGE_BASE a public tour keeps nothing (src/kept.ts): what is left of one is removed by housekeeping.
      if (s.own === null || s.live_id === null || (s.access === "public" && d.config.publicImageBase !== "")) return noPrevious();
      if (s.busy === 1) return busy();
      if (s.switching === 1) return switching();
      return null;
    };
    const early = decide(st);
    if (early !== null) return early;

    const own = (JSON.parse(st.own as string) as string[]).sort();
    const from = Math.min(st.verified ?? 0, own.length);
    const room = Math.max(1, Math.min(GO_BACK_CHECKS, SUBREQUEST_BUDGET - meter.calls() - CALLS_AFTER_CHECKS));
    const batch = own.slice(from, from + room);
    for (const key of batch) if (!(await present(d, key))) return incomplete();
    const verified = from + batch.length;
    if (verified < own.length) {
      await d.db.run("UPDATE kept_version SET verified = ? WHERE tour_id = ? AND publish_id = ? AND verified = ?", [verified, id, version, st.verified ?? 0]);
      return json(202, { status: "in_progress", done: verified, total: own.length });
    }

    const now = d.now();
    const live = st.live_id as string;
    try {
      await d.db.batch(swapStatements(auth, id, version, live, st.verified ?? 0, verified, now));
    } catch (err) {
      if (!isNotNullViolation(err)) throw err;
      // Something changed since the read (another go-back, a publish, a switch, the version removed): say what.
      st = await readState(d, auth, id, version);
      if (st === null || st.hidden === 1) return notFound();
      return decide(st) ?? busy();
    }
    return liveAnswer(st, st.kept_steps ?? 0, { version: live, published_at: st.live_published_at ?? 0, until: now + KEEP_MS });
  });

  // Remove the previous version now. 2 calls for the session, 1 read, 1 batch, then up to 2 pages of
  // due files (3 calls each). Never refused for the plan: removing is always allowed.
  app.delete("/api/v1/tours/:id/previous", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!TOUR_ID.test(id)) return notFound();
    const ws = auth.workspaceId;
    const tour = await deps.db.first<{ id: string }>("SELECT id FROM tour WHERE id = ? AND workspace_id = ?", [id, ws]);
    if (tour === null) return notFound();
    const limited = await rateLimited(deps, ws);
    if (limited !== null) return limited;
    await batchWithKept(deps, discardKeptStatements("SELECT id FROM tour WHERE id = ? AND workspace_id = ?", [id, ws], deps.now()));
    try {
      for (let page = 0; page < 2; page++) {
        if (!(await clearDuePage(deps, ws, id, 0)).more) return noContent();
      }
    } catch {
      console.error("previous: could not remove the files of a previous version yet; will retry later");
      return apiError(500, "cleanup_pending", "the previous version is removed, but some of its files could not be deleted yet; send this again to retry");
    }
    return json(202, { status: "in_progress", detail: "the previous version is removed; some of its files are still to be deleted; send this again to finish" });
  });
}

/**
 * The scheduled share of the clean-up of published files (src/scheduled.ts on the Worker and its
 * tick, storage-sweep on Node), across every workspace, so nothing waits for a workspace's next
 * request: up to `max` workspaces that have a kept version due to go (past its 30 days, or of a public
 * tour on a site with PUBLIC_IMAGE_BASE) or a retired file past its grace, each through that
 * workspace's own housekeeping (src/publish.ts: its batch, the expiry's batch, one page of due files).
 * The order starts at a random workspace id and wraps round, so a workspace whose clean-up keeps
 * failing never takes the first place every run; each is tried once a run, and one that failed is
 * left for the next. `room(cost)` says whether `cost` more calls fit: the budget, not a count, decides
 * how many are cleaned, and what is left waits for the next pass. Idempotent: what is done is not
 * found again. Answers how many workspaces it cleaned. `start` is where the rotation starts: random
 * unless given (a test gives it, to fix the order).
 */
export async function publishedHousekeeping(deps: Deps, room: (cost: number) => boolean, max = KEPT_SWEEP_LIMIT, start = "ws_" + randomHex(12)): Promise<number> {
  if (!room(1)) return 0;
  const now = deps.now();
  const retired = "SELECT t.workspace_id AS ws FROM public_object o JOIN tour t ON t.id = o.tour_id WHERE o.state = 'retired' AND o.delete_after <= ?";
  // A workspace with an account removal recorded is left alone (any state), so nothing changes under an undo.
  const pick = (parts: string) => `SELECT DISTINCT ws FROM (${parts}) WHERE ws NOT IN (SELECT a.workspace_id FROM account_removal a) ORDER BY CASE WHEN ws >= ? THEN 0 ELSE 1 END, ws LIMIT ?`;
  const rows = await beforeKeptToo(
    () =>
      deps.db.all<{ ws: string }>(
        pick(`SELECT t.workspace_id AS ws FROM kept_version k JOIN tour t ON t.id = k.tour_id WHERE k.keep_until <= ? OR (? = 1 AND t.access = 'public') UNION ALL ${retired}`),
        [now, deps.config.publicImageBase !== "" ? 1 : 0, now, start, max],
      ),
    () => deps.db.all<{ ws: string }>(pick(retired), [now, start, max]),
  );
  let done = 0;
  for (const r of rows) {
    // Housekeeping: its batch, the expiry's batch, and one page of due files (3 calls).
    if (!room(HOUSEKEEPING_CALLS)) break;
    if ((await housekeeping(deps, r.ws, null, 1)) !== "failed") done += 1;
  }
  return done;
}

/** The most calls one workspace's housekeeping of one page makes (src/publish.ts). */
const HOUSEKEEPING_CALLS = 5;
