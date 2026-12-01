// Open sign-up: the SIGNUP setting, the sign-up link, its page's two requests, and the record that
// keeps an address from a second trial. No platform API.
//
// SIGNUP=invite (the default, also unset, empty and anything that is not `open`) keeps the site
// invite-only exactly as before the setting existed: config.signup is absent, nothing of this file is
// registered or reached, and every page and answer is the one of before. SIGNUP=open:
// - The sign-in page asks for an email address as before (src/signin.ts). An address that has an
//   account gets a sign-in link as before. An address that has no account at all (no account of any
//   status: a disabled or half-removed account keeps its address, so it never gets a second one) gets
//   a sign-up link instead, on a site that has an admin, an address for links and mail. Its code is
//   "dpn_" and 40 hex characters (160 random bits), stored only as its SHA-256 digest in signup_code
//   (migration 0043) with the address, and works once and for 15 minutes, as a sign-in code. That row
//   is all an unconfirmed address costs: no account, workspace or anything that counts against a limit.
// - The answer is the same for every well-formed address, whatever it has, and is reached after the
//   same database calls; everything that differs (the code, the mail) is the job after the answer.
// - The link opens /signup (src/signin/signup-page.ts), which looks the code up (POST
//   /api/v1/signup/check, which changes nothing, so a mail scanner that opens the link uses nothing up)
//   and makes the account with the username the person chooses (POST /api/v1/signup/complete): the
//   account, its workspace and a session in one batch, exactly as accepting an invite makes them
//   (src/invites.ts), and the page goes on as the invite page does, to the terms screen when the site
//   has terms.
// - At most config.signup.dailyLimit accounts are made this way a day (UTC), for the whole site. Once
//   they are, an address with no account is mailed that sign-up is paused for today instead of a link
//   (the page's answer stays the same), and a link mailed earlier answers 409 signup_paused. Existing
//   accounts sign in as always.
// - When billing is on, an address whose account was removed while its workspace was on a trial gets
//   an account whose trial is already over (trial_used, migration 0043; trialAddressHash below).
//
// The two requests take no credential, must come from a page of the app address as JSON, are counted
// per network (LIMITS_SIGNUP), and refuse a browser that is signed in, exactly as an invite's two do.
import type { Hono } from "hono";
import { auditStatement } from "./audit.ts";
import { billingConfigured, newWorkspaceStatement } from "./billing-rules.ts";
import { hashToken, newId } from "./auth.ts";
import { clientAddressOf } from "./client.ts";
import { apiError, json } from "./http.ts";
import { isNotNullViolation, isUniqueViolation, type Config, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_SIGNUP, SITE_KEY, hitLimit, hitLimitRefundable, networkKey, refundStatement, type Limit } from "./rate.ts";
import { SIGNIN_CODE_MS, firstEnd, resolveSession, sessionCookie, sessionCookiePresent, sessionLabel } from "./sessions.ts";
import { ownJsonBody, withHeader } from "./signin.ts";
import { SIGNUP_LIMIT_UNUSABLE, SIGNUP_SAYS, SIGNUP_UNUSABLE } from "./signup-words.ts";
import { parseUsername } from "./usernames.ts";

/** The site setting that opens sign-up, and the one that caps new accounts a day. */
export const SIGNUP_SETTING = "SIGNUP";
export const SIGNUP_LIMIT_SETTING = "SIGNUP_DAILY_LIMIT";
/** New accounts a day when SIGNUP_DAILY_LIMIT is unset or cannot be used. */
export const SIGNUP_DAILY_DEFAULT = 200;
/** The highest SIGNUP_DAILY_LIMIT taken. */
export const SIGNUP_DAILY_MAX = 100_000;

/** The form of a sign-up code. */
export const SIGNUP_CODE_PATTERN = /^dpn_[0-9a-f]{40}$/;

const NEEDS_CODE = 'the body must be JSON such as {"code": "…"}';
const NEEDS_COMPLETE = 'the body must be JSON such as {"code": "…", "username": "mara"}';

/**
 * SIGNUP and SIGNUP_DAILY_LIMIT: only the exact text `open` opens sign-up. Unset, empty and `invite`
 * are invite-only and say nothing; anything else is invite-only too, never open, with SIGNUP_UNUSABLE
 * as the line to write. With sign-up open, SIGNUP_DAILY_LIMIT is digits only from 0 (no new account)
 * to SIGNUP_DAILY_MAX; unset or empty is SIGNUP_DAILY_DEFAULT, and anything else is the default with
 * SIGNUP_LIMIT_UNUSABLE as its line. On an invite-only site the limit is not read, so it says nothing.
 * Neither ever stops the start: invite-only is the safe side.
 */
export function signupSetting(raw: unknown, rawLimit: unknown): { signup: { dailyLimit: number } | null; problems: string[] } {
  if (raw !== "open") {
    const quiet = raw === undefined || raw === null || raw === "" || raw === "invite";
    return { signup: null, problems: quiet ? [] : [SIGNUP_UNUSABLE] };
  }
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") return { signup: { dailyLimit: SIGNUP_DAILY_DEFAULT }, problems: [] };
  if (typeof rawLimit === "string" && /^[0-9]{1,6}$/.test(rawLimit) && Number(rawLimit) <= SIGNUP_DAILY_MAX) return { signup: { dailyLimit: Number(rawLimit) }, problems: [] };
  return { signup: { dailyLimit: SIGNUP_DAILY_DEFAULT }, problems: [SIGNUP_LIMIT_UNUSABLE] };
}

/** The site's ceiling of new accounts a day, as a limit counted under SITE_KEY when an account is made. */
export function accountsDayLimit(config: Config): Limit {
  return { bucket: "signup_accounts_day", windowMs: 86_400_000, most: config.signup?.dailyLimit ?? 0 };
}

function hex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/**
 * The key an address's used trial is stored under (trial_used, migration 0043), or null without
 * billing: the HMAC-SHA256 of a fixed prefix and the address as parseEmail stores it, in 64 hex
 * characters, keyed by the site's STRIPE_WEBHOOK_SECRET. Trials exist only while billing is on, and
 * that is the one server secret every billing site has and no database holds, so a copy of the
 * database alone cannot test a guessed address against the table. Changing the secret (a new
 * listener at Stripe) forgets which addresses had a trial; nothing else breaks.
 */
export async function trialAddressHash(config: Config, email: string): Promise<string | null> {
  if (!billingConfigured(config) || config.billing === null || config.billing === undefined) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(config.billing.webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("trial address\n" + email.trim().toLowerCase()));
  return hex(new Uint8Array(mac));
}

/**
 * The statement that records the trial of the workspace `ws` for the address hash `hash`, for the
 * last batch of an account's removal (src/account-removal.ts): only when the workspace was made on a
 * trial (billing_trial 1), keeping the earliest start when the address has a row already.
 */
export function trialUsedStatement(hash: string, ws: string): Stmt {
  return {
    sql: "INSERT INTO trial_used (address_hash, trial_started_at) SELECT ?, created_at FROM workspace WHERE id = ? AND billing_trial = 1 ON CONFLICT (address_hash) DO UPDATE SET trial_started_at = min(trial_started_at, excluded.trial_started_at)",
    params: [hash, ws],
  };
}

/**
 * Makes a sign-up code for `email` and returns it, while the address still has no account (decided
 * in the one statement that stores it); null, with nothing stored, once it has one. One call.
 */
export async function createSignupCode(deps: Deps, email: string): Promise<string | null> {
  const code = "dpn_" + hex(crypto.getRandomValues(new Uint8Array(20)));
  const now = deps.now();
  const stored = await deps.db.run("INSERT INTO signup_code (hash, email, created_at, expires_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM user WHERE email = ?)", [await hashToken(code), email, now, now + SIGNIN_CODE_MS, email]);
  return stored.changes === 1 ? code : null;
}

function tooMany(retryAfterSeconds: number): Response {
  return withHeader(apiError(429, "rate_limited", SIGNUP_SAYS.rateLimited), "retry-after", String(retryAfterSeconds));
}

/** The one answer for every code that cannot be used: unknown, malformed, used or expired. */
function invalid(): Response {
  return apiError(404, "signup_invalid", SIGNUP_SAYS.invalid);
}

/** What stands in front of both requests, as for an invite's (src/invites.ts personRequest), with sign-up's own counts. */
async function personRequest(req: Request, deps: Deps, needs: string): Promise<Record<string, unknown> | Response> {
  const body = await ownJsonBody(req, deps, needs);
  if (body instanceof Response) return body;
  if (req.headers.get("authorization") !== null) return apiError(400, "credentials_not_allowed", SIGNUP_SAYS.credentials);
  const key = await networkKey(clientAddressOf(req));
  const counted = key === null ? await hitLimit(deps, LIMITS_SIGNUP.codeUnknownNetwork, SITE_KEY) : await hitLimit(deps, LIMITS_SIGNUP.codeNetwork, key);
  if (counted.over) return tooMany(counted.retryAfterSeconds);
  if (sessionCookiePresent(req) && (await resolveSession(req, deps)) !== null) return apiError(409, "signed_in", SIGNUP_SAYS.signedIn);
  return body;
}

/** The one read both requests make of a code: its address while it is unused and unexpired on a site with an admin, and whether that address has an account by now. */
const CODE_READ = `SELECT s.email, s.expires_at, (SELECT 1 FROM user u WHERE u.email = s.email) AS account, (SELECT 1 FROM user t WHERE t.username = ?) AS taken
                     FROM signup_code s
                    WHERE s.hash = ? AND s.used_at IS NULL AND s.expires_at > ? AND EXISTS (SELECT 1 FROM user a WHERE a.is_admin = 1)`;

export function signupRoutes(app: Hono, deps: Deps): void {
  // Invite-only (the default): no route of sign-up exists.
  if (deps.config.signup === undefined) return;

  /** What the page shows before the account is made: the address and when the link stops working. Changes nothing. */
  app.post("/api/v1/signup/check", async (c) => {
    const req = c.req.raw;
    const body = await personRequest(req, deps, NEEDS_CODE);
    if (body instanceof Response) return body;
    const code = body.code;
    if (typeof code !== "string" || !SIGNUP_CODE_PATTERN.test(code)) return invalid();
    const found = await deps.db.first<{ email: string; expires_at: number; account: number | null }>(CODE_READ, [null, await hashToken(code), deps.now()]);
    if (found === null) return invalid();
    if (found.account !== null) return apiError(409, "has_account", SIGNUP_SAYS.hasAccount);
    return json(200, { email: found.email, expires_at: found.expires_at });
  });

  /**
   * Makes the account with the username chosen: the account, its workspace and a session, and the
   * session cookie, as accepting an invite does. In this order: a code that cannot be used (whatever
   * the username), the address that has an account by now, the username, the site's ceiling for the
   * day; then one batch, which uses the code only while it is still unused and unexpired. Of two
   * requests for one address (two links, or one link twice) only one makes an account: the code is
   * used once, and the account table takes an address once.
   */
  app.post("/api/v1/signup/complete", async (c) => {
    const req = c.req.raw;
    const body = await personRequest(req, deps, NEEDS_COMPLETE);
    if (body instanceof Response) return body;
    const code = body.code;
    if (typeof code !== "string" || !SIGNUP_CODE_PATTERN.test(code)) return invalid();
    const name = parseUsername(body.username);
    const hash = await hashToken(code);
    const now = deps.now();
    const found = await deps.db.first<{ email: string; account: number | null; taken: number | null }>(CODE_READ, [name.ok ? name.username : null, hash, now]);
    if (found === null) return invalid();
    if (found.account !== null) return apiError(409, "has_account", SIGNUP_SAYS.hasAccount);
    if (!name.ok) return name.problem === "reserved" ? apiError(400, "reserved_username", SIGNUP_SAYS.reservedUsername) : apiError(400, "bad_username", SIGNUP_SAYS.badUsername);
    const username = name.username;
    if (found.taken !== null) return apiError(409, "username_taken", SIGNUP_SAYS.usernameTaken);

    // A returning address (billing on, a trial used before a removal): its trial is over at once.
    const trialHash = await trialAddressHash(deps.config, found.email);
    const returning = trialHash !== null && (await deps.db.first("SELECT 1 AS x FROM trial_used WHERE address_hash = ?", [trialHash])) !== null;

    // The site's ceiling: counted now, given back below when no account was made after all.
    const day = await hitLimitRefundable(deps, accountsDayLimit(deps.config), SITE_KEY);
    if (day.over) return apiError(409, "signup_paused", SIGNUP_SAYS.paused);

    const workspaceId = newId("ws");
    const userId = newId("usr");
    const sessionId = newId("ses");
    const secret = "dps_" + hex(crypto.getRandomValues(new Uint8Array(32)));
    try {
      await deps.db.batch([
        // The code is used only while it is still unused and unexpired.
        { sql: "UPDATE signup_code SET used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?", params: [now, hash, now] },
        // Right after it: unless exactly that one row changed, this fails and undoes the batch.
        auditStatement(deps, { event: "signup_completed", userId, workspaceId }, { onlyAfterOneChange: true }),
        // As an invite's: no allowance of its own, so the workspace follows the site's standard.
        newWorkspaceStatement(deps, workspaceId, username, now, { trialOver: returning }),
        {
          sql: "INSERT INTO user (id, workspace_id, email, created_at, username, status, is_admin) VALUES (?, ?, ?, ?, ?, 'active', 0)",
          params: [userId, workspaceId, found.email, now, username],
        },
        { sql: "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", params: [workspaceId, userId, now] },
        { sql: "INSERT INTO signin_method (user_id, kind, created_at) VALUES (?, 'email_link', ?)", params: [userId, now] },
        {
          sql: "INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          params: [sessionId, userId, await hashToken(secret), sessionLabel(req.headers.get("user-agent")), now, now, firstEnd(deps, now)],
        },
        auditStatement(deps, { event: "signin", userId, workspaceId, subject: sessionId }),
      ]);
    } catch (err) {
      if (!isNotNullViolation(err) && !isUniqueViolation(err)) throw err;
      // Nothing was made: the day's count goes back.
      await deps.db.run(refundStatement(day).sql, refundStatement(day).params).catch(() => {});
      // The code was used, or ran out, since the read.
      if (isNotNullViolation(err)) return invalid();
      // The address or the username was taken since the read: read again to say which.
      const again = await deps.db.first<{ account: number | null; taken: number | null }>("SELECT (SELECT 1 FROM user WHERE email = ?) AS account, (SELECT 1 FROM user WHERE username = ?) AS taken", [found.email, username]);
      if (again?.account != null) return apiError(409, "has_account", SIGNUP_SAYS.hasAccount);
      if (again?.taken != null) return apiError(409, "username_taken", SIGNUP_SAYS.usernameTaken);
      throw err;
    }
    return withHeader(json(200, { ok: true }), "set-cookie", sessionCookie(secret));
  });
}
