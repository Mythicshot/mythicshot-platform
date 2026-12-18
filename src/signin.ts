// The sign-in and session API: asking for a sign-in link, completing a sign-in, the
// session, the list of sessions, ending one, and the two sign-outs. No platform API.
//
// What holds for every route here:
// - Each answers on the app address only (in one-address mode: on the one address). The
//   host gate keeps them there, and the two routes that sign someone in check it again.
// - A sign-in code arrives in a JSON body and nowhere else: never in a path or a query.
//   Nothing here logs, echoes, records or redirects with a code, a session secret, a
//   cookie or an email address; log lines are fixed text.
// - Only completing a sign-in, the session answer and the two sign-outs set or clear the
//   session cookie, and no refusal ever does.
//
// The two requests that have no session yet (asking for a link, completing a sign-in) are
// protected by the origin check alone: they must come from a page of this address
// (`sameOriginChange`) and carry `application/json`, which no form on another page can
// send. Without that, another site could sign a visitor in as someone else.
//
// Asking for a link answers the same whether or not the address has an account: the same
// status, body and headers, after the same database calls in the same order. Everything
// only an account gets (its code, the audit row, the mail) is one job handed to the target
// to run after the answer, so nothing an account costs can be timed from outside.
import { billingConfigured } from "./billing-rules.ts";
import type { Hono } from "hono";
import { parseEmail } from "./accounts.ts";
import { auditStatement } from "./audit.ts";
import { requireAuth } from "./auth.ts";
import { clientAddressOf } from "./client.ts";
import { apiError, json, noContent, ownJsonBody, withHeader } from "./http.ts";
import { downloadUrlSetting, helpUrlSetting } from "./https-address.ts";
import { ideasLinkOf } from "./ideas-settings.ts";
import { SESSION_AGE_SQL, lifetimesOf, sessionEndsAt, sessionParams } from "./lifetimes.ts";
import { NO_MAIL, linkOrigin, signInLink, signInMail, signupLink, signupMail, signupPausedMail } from "./mail.ts";
import { recordMailNotSent } from "./audit.ts";
import { canMailLinks, deferOf, mailOf, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_SIGNIN, LIMITS_SIGNUP, SITE_KEY, SITE_QUIET_KEY, hitLimit, limitReached, networkKey, recipientKey, sweepCounters, wideNetworkKey, type Limit } from "./rate.ts";
import { accountsDayLimit, createSignupCode, domainCount, signupClosed } from "./signup.ts";
import { SIGNUP_LINES } from "./signup-words.ts";
import { clearedCookie, createSignInCodeFor, csrfFor, isBeforeTerms, readSessionCookie, redeemSignInCode, revokeAll, revokeSession, sameOriginChange, sessionCookie, sessionHost, sweepSessions } from "./sessions.ts";

export { MAX_BODY_BYTES } from "./http.ts";
/** The most sessions the list answers. The caller's own is always among them. */
const MAX_SESSIONS_LISTED = 100;

const CODE_PATTERN = /^dpl_[0-9a-f]{40}$/;
/** What a mail client says went wrong: the only words of a failure that reach a log line. */
export const MAIL_REASONS: readonly string[] = ["connect", "tls", "auth", "refused", "timeout"];

const NEEDS_EMAIL = 'the body must be JSON such as {"email": "name@example.com"}';
const NEEDS_CODE = 'the body must be JSON such as {"code": "…"}';

/** The fixed log lines of asking for a link. None holds an address, a code or a count. */
export const SIGNIN_LINES = {
  recipient: "signin: an address asked for more sign-in links than its limit; none was sent",
  hour: "signin: the hourly limit of sign-in mails was reached; none was sent",
  notMade: "signin: a sign-in link could not be made; none was sent",
} as const;

/** The 401 of `requireAuth`, for a session that ended between being resolved and being read. */
function unauthorized(): Response {
  return new Response('{"error":"unauthorized"}', { status: 401, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * The counter the job of a link request adds to when it makes no link, so that it writes as
 * much as a job that does: one row of `rate_counter` per hour. No limit reads it, and the
 * counter sweep removes old rows as it removes every other counter's.
 */
export const PAD_BUCKET = "signin_pad";
export const PAD_KEY = "pad";
const PAD_WINDOW_MS = 3_600_000;

/**
 * The statement that adds one to this hour's pad counter: it always changes one row.
 *
 * It is written here, against `rate_counter` directly, and not through src/rate.ts: the
 * pad is no limit, so `hitLimit` (which pairs a count with a limit's number) does not fit
 * it, and a counter row costs no new table. No limit reads the pad bucket; it is in no
 * entry of LIMITS_SIGNIN, and `sweepCounters` removes its old rows with every other counter's.
 */
export function padStatement(deps: Deps): Stmt {
  const now = deps.now();
  return {
    sql: "INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, 1) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = count + 1",
    params: [PAD_BUCKET, PAD_KEY, now - (now % PAD_WINDOW_MS)],
  };
}

/** Resolves once the current task is over, so work started now runs only after the answer has been handed back. */
export function afterTheAnswer(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// withHeader and ownJsonBody live in src/http.ts (so open sign-up, src/signup.ts, needs no import of
// this file); they are named here too for the modules that take them from here.
export { ownJsonBody, withHeader } from "./http.ts";

/**
 * Counts one request of the caller's network against `limit`, and answers 429 with
 * `retry-after` when it is over. A caller whose network is unknown (no address, or a
 * private one that every visitor behind a proxy would share) has no count of its own and
 * is never refused here.
 */
export async function networkLimit(req: Request, deps: Deps, limit: Limit): Promise<Response | null> {
  const key = await networkKey(clientAddressOf(req));
  if (key === null) return null;
  const counted = await hitLimit(deps, limit, key);
  return counted.over ? withHeader(json(429, { error: "rate_limited" }), "retry-after", String(counted.retryAfterSeconds)) : null;
}

/** What the job after a link request does: write lines, and for an account that may get a link, make it and mail it. */
type LinkJob = {
  overRecipient: boolean;
  overHour: boolean;
  link: { userId: string; workspaceId: string; to: string; origin: string } | null;
  /** Open sign-up only (src/signup.ts): an address with no account that is sent a sign-up link, or the paused notice. */
  signup?: { to: string; origin: string; paused: boolean } | null;
  /** Open sign-up only: the network was over its limit, a new address's mail domain over its own, its network not known, or the sign-up mails' hourly cap reached. */
  overNetwork?: boolean;
  overDomain?: boolean;
  unknownNetwork?: boolean;
  overSignupHour?: boolean;
};

/** A mail client's own fixed word for why a mail failed, or "failed": never an error's text. */
function mailWordOf(err: unknown): string {
  const reason = (err as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && MAIL_REASONS.includes(reason) ? reason : "failed";
}

/**
 * The job of a request for an address with no account on a site with open sign-up, after the
 * answer: the same database work as every other job (one write, then one batch), then one mail.
 * With a link: its code is the write (stored only while the address still has no account), and the
 * batch adds to the pad counter, as a job without an audit row does. Paused: the two pad writes, and
 * the mail that says sign-up is paused, with no link. Nothing is tried twice.
 */
async function signupJob(deps: Deps, job: { to: string; origin: string; paused: boolean }): Promise<void> {
  let mail;
  try {
    if (job.paused) {
      await crypto.subtle.digest("SHA-256", crypto.getRandomValues(new Uint8Array(24)));
      const pad = padStatement(deps);
      await deps.db.run(pad.sql, pad.params);
      await deps.db.batch([padStatement(deps)]);
      mail = signupPausedMail(job.to);
    } else {
      const code = await createSignupCode(deps, job.to);
      await deps.db.batch([padStatement(deps)]);
      // The address got an account between the request and this job: nothing to send.
      if (code === null) return;
      mail = signupMail(job.to, signupLink(job.origin, code));
    }
  } catch {
    console.error(SIGNIN_LINES.notMade);
    return;
  }
  try {
    await mailOf(deps).send(mail);
  } catch (err) {
    const word = mailWordOf(err);
    console.error(`${SIGNUP_LINES.mailFailed} (${word})`);
    await recordMailNotSent(deps, "signup_link", word);
  }
}

/**
 * The work of a link request that runs after the answer, in one job: the fixed lines, and
 * for an account that gets a link its code, the audit row and one mail. A code or audit row
 * that cannot be written is one fixed line and no mail; a mail that fails is one fixed line.
 * Nothing is ever tried twice: a mail that failed after its text was sent may have arrived.
 *
 * Every job makes the same database work up to its mail: one write and then one batch, each
 * changing one row. Without a link they add twice to the pad counter. On a target whose
 * database blocks (Node), a job that wrote for an account alone would delay the next request,
 * whatever it is, and so tell who has an account. One write is not matched: when the mail
 * server does not take the mail, one more batch records it (mail_not_sent). It comes only after
 * the mail server failed, which takes from a moment to the client's longest wait, not at a time
 * a request can tie to the address, and nothing of the answer changes; matching it with a pad
 * write after every job would cost a write for every request and still not match its time.
 */
async function linkJob(deps: Deps, job: LinkJob): Promise<void> {
  await afterTheAnswer();
  if (job.overRecipient) console.error(SIGNIN_LINES.recipient);
  if (job.overHour) console.error(SIGNIN_LINES.hour);
  if (job.overNetwork === true) console.error(SIGNUP_LINES.network);
  if (job.overDomain === true) console.error(SIGNUP_LINES.domain);
  if (job.unknownNetwork === true) console.error(SIGNUP_LINES.unknownNetwork);
  if (job.overSignupHour === true) console.error(SIGNUP_LINES.hour);
  if (job.signup !== undefined && job.signup !== null) return signupJob(deps, job.signup);
  if (job.link === null) {
    try {
      // Making a code waits once for its digest before the write; so does this, so both
      // jobs write at the same moment after the answer.
      await crypto.subtle.digest("SHA-256", crypto.getRandomValues(new Uint8Array(24)));
      const pad = padStatement(deps);
      await deps.db.run(pad.sql, pad.params);
      await deps.db.batch([padStatement(deps)]);
    } catch {
      // A pad that could not be written changes nothing anyone asked for.
    }
    return;
  }
  const { userId, workspaceId, to, origin } = job.link;
  let link: string;
  try {
    // Stored only while `to` is still the account's address: an email change may have
    // committed since the request read the account.
    const code = await createSignInCodeFor(deps, userId, to);
    if (code === null) {
      // No link, and the same one batch the job always writes: one more pad row.
      await deps.db.batch([padStatement(deps)]);
      return;
    }
    await deps.db.batch([auditStatement(deps, { event: "signin_link_sent", userId, workspaceId })]);
    link = signInLink(origin, code);
  } catch {
    console.error(SIGNIN_LINES.notMade);
    return;
  }
  try {
    await mailOf(deps).send(signInMail(to, link));
  } catch (err) {
    // Only a mail client's own fixed word is repeated: an error's text could hold
    // anything a mail server said, and the address.
    const reason = (err as { reason?: unknown } | null)?.reason;
    const word = typeof reason === "string" && MAIL_REASONS.includes(reason) ? reason : "failed";
    console.error(`mail: a sign-in mail could not be sent (${word})`);
    // The person was told a link is on its way: the failure is kept where a log may not last.
    await recordMailNotSent(deps, "signin_link", word, { userId, workspaceId, subject: userId });
  }
}

/**
 * The one read of a link request on a site with open sign-up: the account that may be sent a sign-in
 * link (as invite-only's read finds it), whether the address has no account of any status at all,
 * and whether the site has an admin. One row, whatever the address.
 */
const OPEN_LOOKUP = `SELECT a.id, a.workspace_id,
                            NOT EXISTS (SELECT 1 FROM user x WHERE x.email = ?) AS free,
                            EXISTS (SELECT 1 FROM user y WHERE y.is_admin = 1) AS admin
                       FROM (SELECT 1) AS one
                       LEFT JOIN (SELECT u.id, m.workspace_id
                                    FROM user u
                                    JOIN membership m ON m.user_id = u.id
                                   WHERE u.email = ? AND u.status = 'active'
                                     AND EXISTS (SELECT 1 FROM signin_method s WHERE s.user_id = u.id AND s.kind = 'email_link')) AS a ON 1`;

/** When this isolate or process last wrote SIGNUP_LINES.unknownNetwork: once an hour at most, so a flood writes one line. */
let unknownSaidAt = Number.NEGATIVE_INFINITY;
export const UNKNOWN_SAY_EVERY_MS = 3_600_000;

/** Forgets when SIGNUP_LINES.unknownNetwork was last written, as a new process would. Exported for tests. */
export function forgetUnknownNetworkLine(): void {
  unknownSaidAt = Number.NEGATIVE_INFINITY;
}

/**
 * Asking for a link on a site with open sign-up, once the network's count of link requests has let
 * it through (sign-in's own limit, with its 429). Before the answer, the same database calls, moving
 * the same counters, for every well-formed address whatever it has: the two counts per recipient
 * (sign-in's), the one read, with a known network its two counts (LIMITS_SIGNUP.newNetwork and
 * newNetworkDay, under the network's key), the count of the address's mail domain (under the domain's
 * key), the read of the day's new accounts, the one cap of link mails (counted under SITE_KEY for a
 * mail of either kind about to go), and the two sweeps. Then one job for every request. The network's
 * and the domain's counts hold back only a sign-up mail. A new address gets no sign-up mail when the
 * network is not known (one line, at most once an hour per process), either count is over, or
 * sign-up is closed (SIGNUP_DAILY_LIMIT=0).
 */
async function openRequest(req: Request, deps: Deps, email: string): Promise<Response> {
  const recipient = await recipientKey(email);
  const quarter = await hitLimit(deps, LIMITS_SIGNIN.linkRecipient, recipient);
  const day = await hitLimit(deps, LIMITS_SIGNIN.linkRecipientDay, recipient);

  const found = await deps.db.first<{ id: string | null; workspace_id: string | null; free: number; admin: number }>(OPEN_LOOKUP, [email, email]);
  const admin = found !== null && found.admin === 1;
  const account = admin && found.id !== null && found.workspace_id !== null ? { id: found.id, workspace_id: found.workspace_id } : null;
  const isNew = admin && found !== null && found.free === 1;

  // Every request of a known network is counted under that network, whatever the address has; over,
  // only a sign-up mail is held back (a sign-in link keeps invite-only's limits, and its 429).
  const net = await wideNetworkKey(clientAddressOf(req));
  let netOver = false;
  if (net !== null) {
    const hour = await hitLimit(deps, LIMITS_SIGNUP.newNetwork, net);
    const netDay = await hitLimit(deps, LIMITS_SIGNUP.newNetworkDay, net);
    netOver = hour.over || netDay.over;
  }
  const overNetwork = isNew && netOver;
  // Every request is counted under its address's mail domain too, whatever the address has; over,
  // only a sign-up mail is held back.
  const domain = await domainCount(email);
  const domainHit = await hitLimit(deps, domain.limit, domain.key);
  const overDomain = isNew && domainHit.over;
  // Whether the day's new accounts are used up: read for every request, nothing counted.
  const paused = await limitReached(deps, accountsDayLimit(deps.config), SITE_KEY);

  const origin = linkOrigin(deps.config);
  const canMail = origin !== null && mailOf(deps) !== NO_MAIL && !quarter.over && !day.over;
  const wanted = account !== null && canMail;
  const wantedNew = isNew && canMail && net !== null && !overNetwork && !overDomain && !signupClosed(deps.config);
  // One cap for both kinds of link mail, counted alike for a sign-in link and a sign-up mail about to go.
  const cap = await hitLimit(deps, LIMITS_SIGNUP.linkMailSite, wanted || wantedNew ? SITE_KEY : SITE_QUIET_KEY);

  await sweepSessions(deps).catch(() => {});
  await sweepCounters(deps);

  const link = wanted && !cap.over && account !== null && origin !== null ? { userId: account.id, workspaceId: account.workspace_id, to: email, origin } : null;
  const signup = wantedNew && !cap.over && origin !== null ? { to: email, origin, paused } : null;
  let unknownNetwork = false;
  if (isNew && net === null && deps.now() - unknownSaidAt >= UNKNOWN_SAY_EVERY_MS) {
    unknownSaidAt = deps.now();
    unknownNetwork = true;
  }
  deferOf(deps)(linkJob(deps, { overRecipient: quarter.over || day.over, overHour: false, link, signup, overNetwork, overDomain, unknownNetwork, overSignupHour: (wanted || wantedNew) && cap.over }));
  return json(200, { ok: true });
}

/** The session answer's one read; `/*terms*\/` is where the agreement's two columns go, or nothing. */
const SESSION_ANSWER = `SELECT u.username, u.email, u.is_admin, w.name, s.created_at, s.expires_at/*terms*/
         FROM session s
         JOIN user u ON u.id = s.user_id
         JOIN membership m ON m.user_id = u.id
         JOIN workspace w ON w.id = m.workspace_id
        WHERE s.id = ? AND s.user_id = ? AND w.id = ?`;

/**
 * The account's newest agreement to the site's terms (src/terms.ts): the version's label and
 * when, both null for none. Both pick the same row: by the time, then by the version's order.
 */
const AGREED_COLUMNS = `,
              (SELECT t.version_label FROM terms_agreement a JOIN terms_version t ON t.id = a.terms_id WHERE a.user_id = s.user_id ORDER BY a.agreed_at DESC, t.seq DESC LIMIT 1) AS terms_version,
              (SELECT a.agreed_at FROM terms_agreement a JOIN terms_version t ON t.id = a.terms_id WHERE a.user_id = s.user_id ORDER BY a.agreed_at DESC, t.seq DESC LIMIT 1) AS terms_agreed_at`;

/** The site's three sign-in lifetimes, in days, null where a limit is off, as the session answer gives them. */
function limitsAnswer(deps: Deps): { session_max_days: number | null; connection_idle_days: number | null; connection_max_days: number | null } {
  const l = lifetimesOf(deps.config);
  return { session_max_days: l.sessionMaxDays, connection_idle_days: l.connectionIdleDays, connection_max_days: l.connectionMaxDays };
}

export function signinRoutes(app: Hono, deps: Deps): void {
  /**
   * Asks for a sign-in link. A well-formed address always answers 200 `{"ok":true}`; a
   * link is mailed only to an active account that signs in by mail, on a site that has an
   * admin, a configured address for links and a mailer, and only while the limits allow.
   *
   * Before the answer, the same database calls for every well-formed address: the two
   * counts per recipient, the account lookup, the count of the site's mails (under the
   * quiet key when nothing will be sent) and the two sweeps; with a known network, its
   * count comes first. Then one job is handed to the target for every request; it waits
   * until the answer is out, and only for an account that gets a link does it write the
   * code and the audit row and send the mail.
   */
  app.post("/api/v1/signin/request", async (c) => {
    const req = c.req.raw;
    const body = await ownJsonBody(req, deps, NEEDS_EMAIL);
    if (body instanceof Response) return body;
    const email = parseEmail(body.email);
    if (email === null) return json(400, { error: "bad_email" });

    const limited = await networkLimit(req, deps, LIMITS_SIGNIN.linkNetwork);
    if (limited !== null) return limited;

    // Open sign-up (src/signup.ts): its own path. Invite-only, the default, goes on exactly as before.
    if (deps.config.signup !== undefined) return openRequest(req, deps, email);

    // Both limits per recipient are counted for every request, whatever the first says.
    const recipient = await recipientKey(email);
    const quarter = await hitLimit(deps, LIMITS_SIGNIN.linkRecipient, recipient);
    const day = await hitLimit(deps, LIMITS_SIGNIN.linkRecipientDay, recipient);

    // One read says whether this address may be sent a link at all. Nothing of the
    // answer depends on it.
    const account = await deps.db.first<{ id: string; workspace_id: string }>(
      `SELECT u.id, m.workspace_id
         FROM user u
         JOIN membership m ON m.user_id = u.id
        WHERE u.email = ? AND u.status = 'active'
          AND EXISTS (SELECT 1 FROM signin_method s WHERE s.user_id = u.id AND s.kind = 'email_link')
          AND EXISTS (SELECT 1 FROM user a WHERE a.is_admin = 1)`,
      [email],
    );
    // The link's address comes from the settings alone, never from this request.
    const origin = linkOrigin(deps.config);
    const wanted = account !== null && origin !== null && mailOf(deps) !== NO_MAIL && !quarter.over && !day.over;

    // The site's cap counts only mails that are about to be sent. A request that sends
    // nothing makes the same call under the quiet key, and what that answers is not read.
    const cap = await hitLimit(deps, LIMITS_SIGNIN.mailSite, wanted ? SITE_KEY : SITE_QUIET_KEY);

    // Housekeeping rides on this request: sessions and codes that are over, old counters.
    // Bounded, the same for every request, and never a reason to fail it.
    await sweepSessions(deps).catch(() => {});
    await sweepCounters(deps);

    // One job for every request, whatever it holds; it starts only after the answer.
    const link = wanted && !cap.over && account !== null && origin !== null ? { userId: account.id, workspaceId: account.workspace_id, to: email, origin } : null;
    deferOf(deps)(linkJob(deps, { overRecipient: quarter.over || day.over, overHour: wanted && cap.over, link }));
    return json(200, { ok: true });
  });

  /**
   * Completes a sign-in: the code of a link, once, becomes a session and its cookie. A
   * code that is unknown, used, expired or of an account that may not sign in gets the one
   * refusal. The answer never repeats the code.
   */
  app.post("/api/v1/signin/complete", async (c) => {
    const req = c.req.raw;
    const body = await ownJsonBody(req, deps, NEEDS_CODE);
    if (body instanceof Response) return body;
    const code = body.code;
    if (typeof code !== "string" || !CODE_PATTERN.test(code)) return json(400, { error: "bad_code" });

    const limited = await networkLimit(req, deps, LIMITS_SIGNIN.codeNetwork);
    if (limited !== null) return limited;

    // The session the browser already has, if any, ends when the new one is made.
    const made = await redeemSignInCode(deps, code, req.headers.get("user-agent"), readSessionCookie(req));
    if (made === null) return apiError(403, "link_invalid", "this sign-in link has expired or was already used");
    return withHeader(json(200, { ok: true }), "set-cookie", sessionCookie(made.secret));
  });

  /**
   * Who the session is: the account, its workspace, this session, the anti-forgery value a
   * change needs, and whether the email address can be changed. Sets the cookie again. With
   * an agreement to the site's terms on record, also `terms_agreed`: the version's label and
   * when, for the Account page's line (read in the same one query); an account that has agreed
   * to none, and so every account of a site without terms, gets the answer as before.
   */
  app.get("/api/v1/session", async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    // The cookie requireAuth accepted: exactly one, well formed.
    const secret = readSessionCookie(req);
    if (auth.session === undefined || secret === null) return unauthorized();
    type Row = { username: string | null; email: string; is_admin: number; name: string; created_at: number; expires_at: number; terms_version?: string | null; terms_agreed_at?: number | null };
    const params = [auth.session.id, auth.session.userId, auth.workspaceId];
    let row: Row | null;
    try {
      row = await deps.db.first<Row>(SESSION_ANSWER.replace("/*terms*/", AGREED_COLUMNS), params);
    } catch (err) {
      // A database before the terms migration (0018) has no agreement to name.
      if (!isBeforeTerms(err)) throw err;
      row = await deps.db.first<Row>(SESSION_ANSWER.replace("/*terms*/", ""), params);
    }
    if (row === null) return unauthorized();
    const agreed = typeof row.terms_version === "string" && typeof row.terms_agreed_at === "number" ? { terms_agreed: { version: row.terms_version, agreed_at: row.terms_agreed_at } } : {};
    const answer = json(200, {
      account: { id: auth.session.userId, username: row.username, email: row.email, admin: row.is_admin === 1 },
      workspace: { id: auth.workspaceId, name: row.name },
      session: { id: auth.session.id, created_at: row.created_at, expires_at: row.expires_at, ends_at: sessionEndsAt(deps.config, row.created_at) },
      csrf: await csrfFor(secret),
      // Whether the account page may offer to change the email address: only a site that
      // can mail the link to the new address can.
      email_change: canMailLinks(deps),
      // Where the desktop app is downloaded from, for the dashboard's link: the configured
      // address, checked again here as the setting is, or null.
      download_url: downloadUrlSetting(deps.config.downloadUrl ?? undefined).url,
      // The site's help page for the account menu's Help item, checked again as the setting is; only when set.
      ...(helpUrlSetting(deps.config.helpUrl).url === null ? {} : { help_url: helpUrlSetting(deps.config.helpUrl).url }),
      // The site's sign-in lifetimes in days (null: off), so the dashboard can say when a
      // connection ends without a request more.
      limits: limitsAnswer(deps),
      ...agreed,
      // Only on a site with billing switched on: the dashboard then loads its billing screens.
      // Without the settings the answer is as before, with no such key.
      ...(billingConfigured(deps.config) ? { billing: true } : {}),
      // The ideas board (src/ideas.ts, Plan 22): `ideas_board` only on an install that runs it; `ideas_url`, the link
      // the dashboard shows to a board (the product's own unless IDEAS_URL names another), unless IDEAS_URL is off.
      ...(deps.config.ideasBoard === true ? { ideas_board: true } : {}),
      ...(ideasLinkOf(deps.config) === null ? {} : { ideas_url: ideasLinkOf(deps.config) }),
    });
    return withHeader(answer, "set-cookie", sessionCookie(secret));
  });

  /** The caller's own sessions that are not over, the current one first and marked. */
  app.get("/api/v1/sessions", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    const current = auth.session.id;
    const now = deps.now();
    const rows = await deps.db.all<{ id: string; label: string; created_at: number; last_used_at: number; expires_at: number }>(
      `SELECT id, label, created_at, last_used_at, expires_at
         FROM session s
        WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND ${SESSION_AGE_SQL}
        ORDER BY (id = ?) DESC, last_used_at DESC, id
        LIMIT ?`,
      [auth.session.userId, now, ...sessionParams(deps.config, now), current, MAX_SESSIONS_LISTED],
    );
    return json(200, {
      sessions: rows.map((r) => ({ id: r.id, label: r.label, created_at: r.created_at, last_used_at: r.last_used_at, expires_at: r.expires_at, ends_at: sessionEndsAt(deps.config, r.created_at), current: r.id === current })),
    });
  });

  /**
   * Ends one of the caller's own sessions. Another account's id answers as one that never
   * existed. Touches no cookie: ending the caller's own current session this way leaves its
   * cookie in the browser (it then names no session), and the site's page treats a 204 for
   * its own session's id as a sign-out.
   */
  app.delete("/api/v1/sessions/:id", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    const id = c.req.param("id");
    const ended = await revokeSession(deps, auth.session.userId, id, id === auth.session.id ? "signout" : "session_revoked");
    return ended ? noContent() : apiError(404, "not_found", "no such session");
  });

  /** Ends this session and clears the cookie. Open before the site's terms are agreed to (the terms screen's "Sign out"). */
  app.post("/api/v1/signout", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session", terms: "open" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    // False when another request ended it a moment ago: signed out all the same.
    await revokeSession(deps, auth.session.userId, auth.session.id, "signout");
    return withHeader(noContent(), "set-cookie", clearedCookie());
  });

  /** Ends every session of the caller's account and clears the cookie. Tokens are untouched. Open before the site's terms are agreed to, as signing out is. */
  app.post("/api/v1/signout/everywhere", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session", terms: "open" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return unauthorized();
    await revokeAll(deps, auth.session.userId);
    return withHeader(noContent(), "set-cookie", clearedCookie());
  });
}
