// The workspace's tokens, for the dashboard: list them, rename one, revoke one.
//
// All three take a session and nothing else, with the anti-forgery header for a change, on
// the app address: a token is the one 401 here, so a token that was copied off a computer can
// neither list the workspace's other tokens, nor revoke them, nor rename itself. An answer
// never holds a token or its digest, nor any part of either: only its id, its name, when it
// was made and last used, when it expires (src/lifetimes.ts), and how it was made (`setup`: by the setup wizard or with a new
// account; `sign_in`: by connecting the app, src/connect.ts). The list also says how many
// computers the workspace has connected and its plan's limit (src/connection-limit.ts).
//
// One more route takes a token and nothing else: DELETE /api/v1/token, "the token that sent
// this request" ends itself. The desktop app holds only its token, so this is how it tells the
// site that a connection it drops should end. It revokes exactly the token requireAuth resolved
// (its id and workspace, never an id from the URL or a body, which is never read), with its
// record in one batch, guarded like the revoke. Only a connection (kind `sign_in`) can end
// itself: a setup token is an installation's first token, which scripts and older app profiles
// may share, so ending it from one computer would break the others. The kind is a condition of
// the guarded update itself, so a setup token is never revoked, not even for a moment; it is
// answered 409 `not_a_connection`. It only takes access away, so neither billing's read-only
// state nor the site's terms hold it back (a token is never held to the terms, and it does not
// ask readOnlyRefusal). It answers on both addresses, as every route a token calls does
// (src/host-gate.ts).
//
// Revoking sets revoked_at. requireAuth reads that column on every request a token makes, in
// the one lookup that resolves the token, so the first request whose lookup runs after the
// revoke has committed is refused (401). A request whose lookup ran before, and which is still
// being answered, is not stopped: it finishes as the caller it was resolved to. That is what
// "at once" means here.
import type { Hono } from "hono";
import { auditStatement } from "./audit.ts";
import { connectionLimitOf } from "./billing.ts";
import { connectedComputers, heldSlots } from "./connection-limit.ts";
import { isBeforeKinds, isBeforeTokenAccount, requireAuth, type Auth } from "./auth.ts";
import { isBeforeAccounts } from "./accounts.ts";
import { parseDeviceName } from "./connect.ts";
import { apiError, json, noContent } from "./http.ts";
import { tokenExpiry } from "./lifetimes.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { ownJsonBody } from "./signin.ts";

/** The most tokens the list answers, newest first. */
export const MAX_TOKENS_LISTED = 200;

const TOKEN_ID = /^tok_[0-9a-f]{24}$/;
const NEEDS_NAME = 'the body must be JSON such as {"name": "Work laptop"}';
const NAME_RULE = "the name must be 1 to 60 characters of text, without control or formatting characters";

type Row = { id: string; name: string; created_at: number; last_used_at: number | null; kind: string };
const COLUMNS = "id, name, created_at, last_used_at, kind";
/**
 * One token as the answers give it. `expires_at` is when it stops working unless something
 * changes (tokenExpiry, src/lifetimes.ts: for kind `sign_in`, the earlier of its idle and its
 * age end; null for kind `setup` and when neither limit is on), and `expired` is true from
 * then on. A lapsed connection is still listed, so its owner sees why that computer asks to
 * sign in again, and can disconnect it; it is never brought back by being listed.
 */
const entry = (deps: Deps, now: number, r: Row) => {
  const end = tokenExpiry(deps.config, r).at;
  return { id: r.id, name: r.name, created_at: r.created_at, last_used_at: r.last_used_at, kind: r.kind, expires_at: end, expired: end !== null && now >= end };
};

/** The 401 of `requireAuth`, for a session that resolved without its part (never, in practice). */
function unauthorized(): Response {
  return new Response('{"error":"unauthorized"}', { status: 401, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The 401 of requireAuth for a token, byte for byte: a token revoked between its lookup and its end. */
function endedMeanwhile(): Response {
  return new Response('{"error":"unauthorized"}', { status: 401, headers: { "content-type": "application/json" } });
}

/** A valid token that is no connection (a setup token, or any token before migration 0011): it cannot end itself. */
function notAConnection(): Response {
  return apiError(409, "not_a_connection", "only a connection made by signing in from the app can end itself; this token was made at setup");
}

/** Another workspace's token, a revoked one, one that never was and an id that is not one: the one 404. */
function noToken(): Response {
  return apiError(404, "not_found", "no such token");
}

/**
 * The account a token belongs to, for its record: the account its row names (migration 0025),
 * only while that account belongs to the token's own workspace, by its membership or, for a row
 * an older build wrote without one, its own row: the rule GET /api/v1/me reads it by
 * (src/tours.ts). Null for a token that names none, and on a database migration 0025 (or 0008,
 * before accounts) has not reached.
 */
async function accountOfToken(deps: Deps, auth: Auth): Promise<string | null> {
  try {
    const row = await deps.db.first<{ user_id: string }>(
      `SELECT k.user_id FROM api_token k
        WHERE k.id = ? AND k.workspace_id = ?
          AND k.user_id IN (SELECT u.id FROM user u WHERE u.workspace_id = k.workspace_id
                            UNION SELECT m.user_id FROM membership m WHERE m.workspace_id = k.workspace_id)`,
      [auth.tokenId, auth.workspaceId],
    );
    return row?.user_id ?? null;
  } catch (err) {
    if (isBeforeTokenAccount(err) || isBeforeAccounts(err)) return null;
    throw err;
  }
}

export function tokenRoutes(app: Hono, deps: Deps): void {
  /**
   * The token that sent the request ends itself: 204, and every request it makes from now on is
   * refused (401). A token alone (`only: "token"`): a session, or no credential, is the one 401
   * of requireAuth, and no cookie is read on either address. Its use is not recorded
   * (`touch: false`): it is ended, not used. Only a token of kind `sign_in` is revoked: the
   * update names the kind, so for any other token it changes nothing, its record's guard undoes
   * the batch, and a read after it tells the 409 of a token that is no connection from the 401
   * of a token revoked between its lookup and the batch. On a database the connections
   * migration (0011) has not reached there is no kind and no connection: every token is a setup
   * token there, and gets the 409.
   */
  app.delete("/api/v1/token", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "token", touch: false });
    if (auth instanceof Response) return auth;
    const userId = await accountOfToken(deps, auth);
    try {
      await deps.db.batch([
        { sql: "UPDATE api_token SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND kind = 'sign_in'", params: [deps.now(), auth.tokenId, auth.workspaceId] },
        // A connected app's action, as every other: by token, and the token's id, never its secret (rework round 5, K4).
        auditStatement(deps, { event: "token_ended_itself", userId, workspaceId: auth.workspaceId, subject: auth.tokenId, detail: { by: "token", token_id: auth.tokenId } }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (isBeforeKinds(err)) return notAConnection();
      if (!isNotNullViolation(err)) throw err;
      // Nothing changed: a token still live is of another kind; one gone was revoked meanwhile.
      const live = await deps.db.first<{ kind: string }>("SELECT kind FROM api_token WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL", [auth.tokenId, auth.workspaceId]);
      return live !== null && live.kind !== "sign_in" ? notAConnection() : endedMeanwhile();
    }
    return noContent();
  });

  /** The workspace's tokens that are not revoked, newest first, lapsed connections included and marked. */
  app.get("/api/v1/tokens", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    const rows = await deps.db.all<Row>(`SELECT ${COLUMNS} FROM api_token WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id LIMIT ?`, [auth.workspaceId, MAX_TOKENS_LISTED]);
    // One reading of the clock for the whole answer, so every entry is judged at the same time.
    const now = deps.now();
    // How many computers the workspace has connected, how many more are still connecting (confirmed,
    // not yet collected by the app: each holds a slot), and its plan's limit (null for none: a site
    // without billing, or a workspace billing exempts), for the page's count line.
    const computers = { connected: await connectedComputers(deps, auth.workspaceId), held: await heldSlots(deps, auth.workspaceId), limit: await connectionLimitOf(deps, auth.workspaceId) };
    return json(200, { tokens: rows.map((r) => entry(deps, now, r)), computers });
  });

  /**
   * Renames one of the workspace's tokens that is not revoked, and answers it. The change and
   * its record are one batch, and the record guards it: unless exactly one token of this
   * workspace was renamed, nothing is written.
   */
  app.patch("/api/v1/tokens/:id", async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    const id = c.req.param("id");
    if (!TOKEN_ID.test(id)) return noToken();
    const body = await ownJsonBody(req, deps, NEEDS_NAME);
    if (body instanceof Response) return body;
    const name = parseDeviceName(body.name);
    if (name === null) return apiError(400, "bad_name", NAME_RULE);
    try {
      await deps.db.batch([
        { sql: "UPDATE api_token SET name = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL", params: [name, id, auth.workspaceId] },
        auditStatement(deps, { event: "token_renamed", userId: auth.session.userId, workspaceId: auth.workspaceId, subject: id }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (isNotNullViolation(err)) return noToken();
      throw err;
    }
    const row = await deps.db.first<Row>(`SELECT ${COLUMNS} FROM api_token WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL`, [id, auth.workspaceId]);
    // Revoked between the two calls: it is gone, as it would be a moment later.
    return row === null ? noToken() : json(200, entry(deps, deps.now(), row));
  });

  /** Revokes one of the workspace's tokens, once: the change and its record are one batch, which the record guards. */
  app.delete("/api/v1/tokens/:id", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    const id = c.req.param("id");
    if (!TOKEN_ID.test(id)) return noToken();
    try {
      await deps.db.batch([
        { sql: "UPDATE api_token SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL", params: [deps.now(), id, auth.workspaceId] },
        auditStatement(deps, { event: "token_revoked", userId: auth.session.userId, workspaceId: auth.workspaceId, subject: id }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (isNotNullViolation(err)) return noToken();
      throw err;
    }
    return noContent();
  });
}
