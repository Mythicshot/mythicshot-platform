// The limit on connected computers per workspace (CONNECTIONS_BY_PLAN and connectionLimitOf in
// src/billing.ts decide the number; this file counts against it).
//
// A connected computer is a token of kind `sign_in` (made when the app collects it after a
// person confirmed its code, src/connect.ts) that is not revoked and not past the site's
// connection lifetimes (CONNECTION_IDLE_DAYS, CONNECTION_MAX_DAYS: tokenLifeSql,
// src/lifetimes.ts). A setup token (kind `setup`, made by the setup wizard or with a new
// account) is no computer and never counts. Confirming a code also holds a slot until the app
// collects its token or the request expires: so the rule at confirm counts the connected
// computers and the confirmed requests not yet collected, in the one statement that confirms,
// and two confirms for the last slot cannot both be made. Every count is of one workspace,
// named by the caller's own session or the request it confirmed, never by anything else.
import { json } from "./http.ts";
import { tokenLifeSql, tokenParams } from "./lifetimes.ts";
import type { Deps } from "./ports.ts";

/**
 * The connected computers of the workspace `workspace` names (an SQL expression: `?` for a
 * parameter, or a column such as `r.workspace_id`), as a subquery. Its parameters, in order:
 * the workspace when it is `?`, then liveComputersParams.
 */
export function liveComputersSql(workspace: string): string {
  return `(SELECT count(*) FROM api_token lc WHERE lc.workspace_id = ${workspace} AND lc.kind = 'sign_in' AND lc.revoked_at IS NULL AND ${tokenLifeSql("lc")})`;
}

/** The parameters of liveComputersSql after its workspace: the lifetimes at `now`. */
export function liveComputersParams(deps: Deps, now: number): (number | null)[] {
  return tokenParams(deps.config, now);
}

/** The confirmed requests of a workspace (a parameter) that the app has not collected yet and that have not expired; its parameters are the workspace and `now`. */
export const HELD_SLOTS_SQL = "(SELECT count(*) FROM connect_request hs WHERE hs.workspace_id = ? AND hs.confirmed_at IS NOT NULL AND hs.collected_at IS NULL AND hs.refused_at IS NULL AND hs.expires_at > ?)";

/** How many computers the workspace has connected now. One database call. */
export async function connectedComputers(deps: Deps, workspaceId: string): Promise<number> {
  const now = deps.now();
  const row = await deps.db.first<{ n: number }>(`SELECT ${liveComputersSql("?")} AS n`, [workspaceId, ...liveComputersParams(deps, now)]);
  return row?.n ?? 0;
}

/** The workspace's confirmed requests the app has not collected yet (still connecting), which hold a slot until collected or expired. One database call. */
export async function heldSlots(deps: Deps, workspaceId: string): Promise<number> {
  const row = await deps.db.first<{ n: number }>(`SELECT ${HELD_SLOTS_SQL} AS n`, [workspaceId, deps.now()]);
  return row?.n ?? 0;
}

/** Slots in use at confirm: the connected computers and the confirmed requests not yet collected. One database call. */
export async function slotsInUse(deps: Deps, workspaceId: string, now: number): Promise<number> {
  const row = await deps.db.first<{ n: number }>(`SELECT ${liveComputersSql("?")} + ${HELD_SLOTS_SQL} AS n`, [workspaceId, ...liveComputersParams(deps, now), workspaceId, now]);
  return row?.n ?? 0;
}

/** The refusal of a confirm over the limit: 409 `connection_limit`, with the limit. Fixed text but the number. */
export function connectionLimitRefusal(limit: number): Response {
  const detail = `this workspace has reached the most computers its plan allows (${limit}), counting any that are still connecting; disconnect one, or wait a minute, then confirm again (the code works until it expires)`;
  return json(409, { error: "connection_limit", detail, limit });
}
