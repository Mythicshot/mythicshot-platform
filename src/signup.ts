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
//   (migration 0044) with the address, and works once and for 15 minutes, as a sign-in code. That row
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
//   (the page's answer stays the same), and a link mailed earlier answers 409 signup_paused. A limit of
//   0 closes sign-up: no mail at all to a new address, and the page's two requests answer 409
//   signup_closed. Existing accounts sign in as always.
// - A sign-up mail goes only to a caller whose network the site knows (the client address the entries
//   trust: CLIENT_ADDRESS_HEADER or the socket on Node, the connecting address on Workers), so the
//   per-network limits always hold for it; the page's two requests refuse an unknown network too.
// - When billing is on, an address whose account was removed while its workspace was on a trial gets
//   an account whose trial is already over, by sign-up and by an invite alike (trial_used, migration
//   0044; trialAddressHash below).
//
// The two requests take no credential, must come from a page of the app address as JSON, are counted
// per network (LIMITS_SIGNUP), and refuse a browser that is signed in, exactly as an invite's two do.
import type { Hono } from "hono";
import { auditStatement } from "./audit.ts";
import { billingConfigured, isBeforeOpenSignup, newWorkspaceStatement } from "./billing-rules.ts";
import { hashToken, newId } from "./auth.ts";
import { clientAddressOf } from "./client.ts";
import { apiError, json, ownJsonBody, withHeader } from "./http.ts";
import { isNotNullViolation, isUniqueViolation, type Config, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_SIGNUP, SITE_KEY, hitLimit, hitLimitRefundable, limitReached, refundStatement, wideNetworkKey, type Limit } from "./rate.ts";
import { SIGNIN_CODE_MS, firstEnd, isBeforeTerms, resolveSession, sessionCookie, sessionCookiePresent, sessionLabel } from "./sessions.ts";
import { SIGNUP_LIMIT_UNUSABLE, SIGNUP_NEXT_MAX, SIGNUP_NEXT_UNUSABLE, SIGNUP_SAYS, SIGNUP_UNUSABLE } from "./signup-words.ts";
import { httpsAddressFrom, localHttpAddressFrom } from "./https-address.ts";
import { PLAIN_TAKEN_SQL, isPlainUsernameTaken, parseUsername } from "./usernames.ts";

/** The site setting that opens sign-up, and the one that caps new accounts a day. */
export const SIGNUP_SETTING = "SIGNUP";
export const SIGNUP_LIMIT_SETTING = "SIGNUP_DAILY_LIMIT";
/** New accounts a day when SIGNUP_DAILY_LIMIT is unset or cannot be used. */
export const SIGNUP_DAILY_DEFAULT = 200;
/** The highest SIGNUP_DAILY_LIMIT taken. */
export const SIGNUP_DAILY_MAX = 100_000;

/** The form of a sign-up code. */
export const SIGNUP_CODE_PATTERN = /^dpn_[0-9a-f]{40}$/;

/** How long a used trial is remembered after the account's removal: 12 months. */
export const TRIAL_USED_KEPT_MS = 365 * 86_400_000;

const NEEDS_CODE = 'the body must be JSON such as {"code": "…"}';
const NEEDS_COMPLETE = 'the body must be JSON such as {"code": "…", "username": "mara"}';

/**
 * SIGNUP and SIGNUP_DAILY_LIMIT: only the exact text `open` opens sign-up. Unset, empty and `invite`
 * are invite-only and say nothing; anything else is invite-only too, never open, with SIGNUP_UNUSABLE
 * as the line to write. With sign-up open, SIGNUP_DAILY_LIMIT is a whole number from 0 (sign-up
 * closed) to SIGNUP_DAILY_MAX, as digits or as a number (a Worker's var keeps the JSON type it was
 * written with); unset or empty is SIGNUP_DAILY_DEFAULT, and anything else is the default with
 * SIGNUP_LIMIT_UNUSABLE as its line. On an invite-only site the limit is not read, so it says nothing.
 * Neither ever stops the start: invite-only is the safe side.
 */
export function signupSetting(raw: unknown, rawLimit: unknown): { signup: { dailyLimit: number } | null; problems: string[] } {
  if (raw !== "open") {
    const quiet = raw === undefined || raw === null || raw === "" || raw === "invite";
    return { signup: null, problems: quiet ? [] : [SIGNUP_UNUSABLE] };
  }
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") return { signup: { dailyLimit: SIGNUP_DAILY_DEFAULT }, problems: [] };
  if (typeof rawLimit === "number" && Number.isSafeInteger(rawLimit) && rawLimit >= 0 && rawLimit <= SIGNUP_DAILY_MAX) return { signup: { dailyLimit: rawLimit }, problems: [] };
  if (typeof rawLimit === "string" && /^[0-9]{1,6}$/.test(rawLimit) && Number(rawLimit) <= SIGNUP_DAILY_MAX) return { signup: { dailyLimit: Number(rawLimit) }, problems: [] };
  return { signup: { dailyLimit: SIGNUP_DAILY_DEFAULT }, problems: [SIGNUP_LIMIT_UNUSABLE] };
}

export { SIGNUP_NEXT_MAX, SIGNUP_NEXT_UNUSABLE };

/**
 * SIGNUP_NEXT_URL: where a brand-new account made by open sign-up lands once (src/signup.ts above
 * signupRoutes, and POST /api/v1/terms/agree in src/terms.ts). An https address of the strict shape
 * DOWNLOAD_URL takes (no user name or password, no fragment), or an http one on localhost, of at most
 * SIGNUP_NEXT_MAX characters, trimmed. Unset or empty: none, said nothing. Anything else: none, with
 * SIGNUP_NEXT_UNUSABLE as the line to write; it never stops the start.
 */
export function signupNextUrlSetting(raw: unknown): { url: string | null; problem: string | null } {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return { url: null, problem: null };
  if (typeof raw !== "string") return { url: null, problem: SIGNUP_NEXT_UNUSABLE };
  const text = raw.trim();
  const url = /^http:\/\//i.test(text)
    ? text.length <= SIGNUP_NEXT_MAX && /^[\x21-\x7e]+$/.test(text)
      ? localHttpAddressFrom(text, SIGNUP_NEXT_MAX)
      : null
    : httpsAddressFrom(text, { maxChars: SIGNUP_NEXT_MAX, strict: true });
  return url === null ? { url: null, problem: SIGNUP_NEXT_UNUSABLE } : { url, problem: null };
}

/** True on a site whose open sign-up takes no new account at all (SIGNUP_DAILY_LIMIT=0). */
export function signupClosed(config: Config): boolean {
  return config.signup !== undefined && config.signup.dailyLimit === 0;
}

/** The site's ceiling of new accounts a day, as a limit counted under SITE_KEY when an account is made. */
export function accountsDayLimit(config: Config): Limit {
  return { bucket: "signup_accounts_day", windowMs: 86_400_000, most: config.signup?.dailyLimit ?? 0 };
}

/**
 * The very large public mail providers, whose addresses are counted in a bucket of their own with a
 * far higher number (LIMITS_SIGNUP.bigDomainDay): one company's or school's domain must not take more
 * than a few sign-up mails a day, while one of these is shared by many of the people signing up. Kept
 * short on purpose: a domain not here is held to the small number, which is the safe side.
 */
export const BIG_MAIL_DOMAINS: readonly string[] = ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com"];

/** The domain limit an address is counted against, and its key: a digest of the domain alone. */
export async function domainCount(email: string): Promise<{ limit: Limit; key: string }> {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  const big = BIG_MAIL_DOMAINS.includes(domain);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("rate mail domain\n" + domain)));
  return { limit: big ? LIMITS_SIGNUP.bigDomainDay : LIMITS_SIGNUP.domainDay, key: hex(digest) };
}

function hex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/**
 * The form of an address its used trial is remembered by, and never anything else (never an account's
 * address, a mail's recipient or a comparison of identity): lower case, a "+tag" dropped from before
 * the @, and for Gmail (gmail.com and googlemail.com, one mailbox) the dots dropped too and the domain
 * written gmail.com, so the forms one mailbox takes count once.
 */
export function trialFingerprint(email: string): string {
  const text = email.trim().toLowerCase();
  const at = text.lastIndexOf("@");
  let local = text.slice(0, at);
  let domain = text.slice(at + 1);
  // A "+tag" goes, unless nothing would be left before the @ (an address that starts with "+").
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/**
 * The key an address's used trial is stored under (trial_used, migration 0044), or null without
 * billing: an HMAC-SHA256 of a fixed prefix and the address's trialFingerprint, in 64 hex characters,
 * keyed by a key of its own derived from the site's STRIPE_WEBHOOK_SECRET (HMAC of the secret over
 * "dp trial-used key v1"), so the secret itself keys nothing else here. Trials exist only while billing
 * is on, and that secret is the one every billing site has and no database holds, so a copy of the
 * database alone cannot test a guessed address against the table. Changing the secret (a new listener
 * at Stripe) forgets which addresses had a trial; nothing else breaks.
 */
export async function trialAddressHash(config: Config, email: string): Promise<string | null> {
  if (!billingConfigured(config) || config.billing === null || config.billing === undefined) return null;
  const enc = new TextEncoder();
  const secret = await crypto.subtle.importKey("raw", enc.encode(config.billing.webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sub = await crypto.subtle.sign("HMAC", secret, enc.encode("dp trial-used key v1"));
  const key = await crypto.subtle.importKey("raw", sub, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode("trial address\n" + trialFingerprint(email)));
  return hex(new Uint8Array(mac));
}

/**
 * True when billing is on and the address had a trial before (an unexpired trial_used row), for a new
 * account by sign-up or by an invite; false on a database before migration 0044, which has no record.
 * One call with billing, none without.
 */
export async function hadTrial(deps: Deps, email: string): Promise<boolean> {
  const hash = await trialAddressHash(deps.config, email);
  if (hash === null) return false;
  try {
    return (await deps.db.first("SELECT 1 AS x FROM trial_used WHERE address_hash = ? AND expires_at > ?", [hash, deps.now()])) !== null;
  } catch (err) {
    if (!isBeforeOpenSignup(err)) throw err;
    return false;
  }
}

/**
 * The statement that records the trial of the workspace `ws` for the address hash `hash`, for the
 * last batch of an account's removal (src/account-removal.ts): only when the workspace was made on a
 * trial (billing_trial 1), kept TRIAL_USED_KEPT_MS from `now`, keeping the earliest start and the
 * latest end when the address has a row already.
 */
export function trialUsedStatement(hash: string, ws: string, now: number): Stmt {
  return {
    sql: "INSERT INTO trial_used (address_hash, trial_started_at, expires_at) SELECT ?, created_at, max(?, created_at + 1) FROM workspace WHERE id = ? AND billing_trial = 1 ON CONFLICT (address_hash) DO UPDATE SET trial_started_at = min(trial_started_at, excluded.trial_started_at), expires_at = max(expires_at, excluded.expires_at)",
    params: [hash, now + TRIAL_USED_KEPT_MS, ws],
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

/**
 * What stands in front of both requests, as for an invite's (src/invites.ts personRequest), with
 * sign-up's own count per network. A caller whose network the site does not know is refused (403
 * network_unknown) before anything is counted: no bucket is shared by every such caller, so no single
 * machine can use one up for everyone.
 */
async function personRequest(req: Request, deps: Deps, needs: string): Promise<Record<string, unknown> | Response> {
  const body = await ownJsonBody(req, deps, needs);
  if (body instanceof Response) return body;
  if (req.headers.get("authorization") !== null) return apiError(400, "credentials_not_allowed", SIGNUP_SAYS.credentials);
  const key = await wideNetworkKey(clientAddressOf(req));
  if (key === null) return apiError(403, "network_unknown", SIGNUP_SAYS.networkUnknown);
  const counted = await hitLimit(deps, LIMITS_SIGNUP.codeNetwork, key);
  if (counted.over) return tooMany(counted.retryAfterSeconds);
  if (sessionCookiePresent(req) && (await resolveSession(req, deps)) !== null) return apiError(409, "signed_in", SIGNUP_SAYS.signedIn);
  return body;
}

/** The one read both requests make of a code: its address while it is unused and unexpired on a site with an admin, whether that address has an account by now, and whether the username is taken (hyphens aside). */
const CODE_READ = `SELECT s.email, s.expires_at, (SELECT 1 FROM user u WHERE u.email = s.email) AS account, ${PLAIN_TAKEN_SQL} AS taken
                     FROM signup_code s
                    WHERE s.hash = ? AND s.used_at IS NULL AND s.expires_at > ? AND EXISTS (SELECT 1 FROM user a WHERE a.is_admin = 1)`;

export function signupRoutes(app: Hono, deps: Deps): void {
  // Invite-only (the default): no route of sign-up exists.
  if (deps.config.signup === undefined) return;

  /**
   * What the page shows before the account is made: the address and when the link stops working.
   * Changes nothing. A link the site could not take an account for now answers as making one would:
   * the address has an account by now, sign-up is closed, or the day's accounts are used up.
   */
  app.post("/api/v1/signup/check", async (c) => {
    const req = c.req.raw;
    const body = await personRequest(req, deps, NEEDS_CODE);
    if (body instanceof Response) return body;
    const code = body.code;
    if (typeof code !== "string" || !SIGNUP_CODE_PATTERN.test(code)) return invalid();
    const found = await deps.db.first<{ email: string; expires_at: number; account: number | null }>(CODE_READ, [null, await hashToken(code), deps.now()]);
    if (found === null) return invalid();
    if (found.account !== null) return apiError(409, "has_account", SIGNUP_SAYS.hasAccount);
    if (signupClosed(deps.config)) return apiError(409, "signup_closed", SIGNUP_SAYS.closed);
    if (await limitReached(deps, accountsDayLimit(deps.config), SITE_KEY)) return apiError(409, "signup_paused", SIGNUP_SAYS.paused);
    return json(200, { email: found.email, expires_at: found.expires_at });
  });

  /**
   * Makes the account with the username chosen: the account, its workspace and a session, and the
   * session cookie, as accepting an invite does. In this order: a code that cannot be used (whatever
   * the username), the address that has an account by now, the username, sign-up closed, the site's
   * ceiling for the day; then one batch, which uses the code only while it is still unused and
   * unexpired, and removes any open invite to the address (the account exists now). Of two requests for
   * one address (two links, or one link twice) only one makes an account: the code is used once, and
   * the account table takes an address once.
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
    if (signupClosed(deps.config)) return apiError(409, "signup_closed", SIGNUP_SAYS.closed);

    // A returning address (billing on, a trial used before a removal): its trial is over at once.
    const returning = await hadTrial(deps, found.email);

    // Where the new account lands first (SIGNUP_NEXT_URL): with terms to agree to, its session is marked
    // and agreeing answers the address once (src/terms.ts); without, this answer gives it. Unset: nothing read.
    const next = deps.config.signupNextUrl;
    const termsFirst = next !== undefined && (await hasTerms(deps));

    // The site's ceiling: counted now, given back below when no account was made after all.
    const day = await hitLimitRefundable(deps, accountsDayLimit(deps.config), SITE_KEY);
    if (day.over) return apiError(409, "signup_paused", SIGNUP_SAYS.paused);

    const workspaceId = newId("ws");
    const userId = newId("usr");
    const sessionId = newId("ses");
    const secret = "dps_" + hex(crypto.getRandomValues(new Uint8Array(32)));
    // The batch, with the session marked for its first landing or not (a database before migration 0046
    // has no such column: then the plain insert, and this answer names where to go instead).
    const statements = async (marked: boolean) => [
        { sql: "UPDATE signup_code SET used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?", params: [now, hash, now] },
        // Right after it: unless exactly that one row changed, this fails and undoes the batch.
        auditStatement(deps, { event: "signup_completed", userId, workspaceId }, { onlyAfterOneChange: true }),
        // An open invite to the address can no longer be used: the address has an account now.
        { sql: "DELETE FROM invite WHERE email = ?", params: [found.email] },
        // As an invite's: no allowance of its own, so the workspace follows the site's standard.
        newWorkspaceStatement(deps, workspaceId, username, now, { trialOver: returning }),
        {
          sql: "INSERT INTO user (id, workspace_id, email, created_at, username, status, is_admin) VALUES (?, ?, ?, ?, ?, 'active', 0)",
          params: [userId, workspaceId, found.email, now, username],
        },
        { sql: "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", params: [workspaceId, userId, now] },
        { sql: "INSERT INTO signin_method (user_id, kind, created_at) VALUES (?, 'email_link', ?)", params: [userId, now] },
        marked
          ? {
              sql: "INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at, first_landing) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
              params: [sessionId, userId, await hashToken(secret), sessionLabel(req.headers.get("user-agent")), now, now, firstEnd(deps, now)],
            }
          : {
              sql: "INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
              params: [sessionId, userId, await hashToken(secret), sessionLabel(req.headers.get("user-agent")), now, now, firstEnd(deps, now)],
            },
        auditStatement(deps, { event: "signin", userId, workspaceId, subject: sessionId }),
    ];
    let marked = termsFirst;
    try {
      try {
        await deps.db.batch(await statements(marked));
      } catch (err) {
        if (!marked || !isBeforeFirstLanding(err)) throw err;
        marked = false;
        await deps.db.batch(await statements(false));
      }
    } catch (err) {
      if (!isNotNullViolation(err) && !isUniqueViolation(err) && !isPlainUsernameTaken(err)) throw err;
      // Nothing was made: the day's count goes back.
      await deps.db.run(refundStatement(day).sql, refundStatement(day).params).catch(() => {});
      // The code was used, or ran out, since the read.
      if (isNotNullViolation(err)) return invalid();
      // The address or the username was taken since the read: read again to say which.
      const again = await deps.db.first<{ account: number | null; taken: number | null }>(`SELECT (SELECT 1 FROM user WHERE email = ?) AS account, ${PLAIN_TAKEN_SQL} AS taken`, [found.email, username]);
      if (again?.account != null) return apiError(409, "has_account", SIGNUP_SAYS.hasAccount);
      if (again?.taken != null) return apiError(409, "username_taken", SIGNUP_SAYS.usernameTaken);
      throw err;
    }
    // The cookie comes with this answer, so the session is the browser's before it goes anywhere.
    return withHeader(json(200, next !== undefined && !marked ? { ok: true, next } : { ok: true }), "set-cookie", sessionCookie(secret));
  });
}

/** True when the site has terms to agree to (src/terms.ts); false on a database before them. One call. */
async function hasTerms(deps: Deps): Promise<boolean> {
  try {
    return (await deps.db.first("SELECT 1 AS x FROM terms_version LIMIT 1")) !== null;
  } catch (err) {
    if (!isBeforeTerms(err)) throw err;
    return false;
  }
}

/**
 * True for the error of a database open sign-up's first landing (migration 0046) has not reached: the
 * session has no first_landing column, in the words each target uses for a read or an update (`no such
 * column: first_landing`) and for an insert (`table session has no column named first_landing`).
 */
export function isBeforeFirstLanding(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:no such column: (?:[a-z_]+\.)?first_landing|has no column named first_landing)(?:$|:|\b)/.test(e.message)) return true;
  }
  return false;
}

/**
 * After an agreement to the site's terms is on record for the account (POST /api/v1/terms/agree,
 * src/terms.ts): the configured SIGNUP_NEXT_URL once, only when THIS session is the one a sign-up marked
 * (session.first_landing, migration 0046) and this is the account's first agreement; then every mark of
 * the account's sessions is cleared, so a mark left on another device never fires later. Of two calls
 * at once, only the one whose update clears this session's mark answers the address. Null otherwise,
 * also on a database before 0046, and the agreement answers as it always did. Nothing of the request is
 * read: the address is only ever the setting. No call when the setting is unset.
 */
export async function firstLanding(deps: Deps, sessionId: string, userId: string): Promise<string | null> {
  const next = deps.config.signupNextUrl;
  if (next === undefined) return null;
  try {
    const mine = await deps.db.run(
      "UPDATE session SET first_landing = NULL WHERE id = ? AND user_id = ? AND first_landing = 1 AND (SELECT count(*) FROM terms_agreement WHERE user_id = ?) = 1",
      [sessionId, userId, userId],
    );
    await deps.db.run("UPDATE session SET first_landing = NULL WHERE user_id = ? AND first_landing = 1", [userId]);
    return mine.changes === 1 ? next : null;
  } catch (err) {
    if (!isBeforeFirstLanding(err)) throw err;
    return null;
  }
}
