// A notice to an account when a lot is deleted from it (the owner's decision of 2026-12-01), so a
// person finds out about deletions they did not make: a stolen session, a computer connected by
// someone else. No platform API.
//
// What holds:
// - Counted per item a person recognises: a tour, or a shared image or clip, once each, when a
//   member's dashboard session or a connected computer's token deletes it through its delete route
//   (src/tours.ts, src/media.ts). The operator's removal of an account, the billing sweep's removal
//   and every automatic clean-up (publish retirement, sweeps) never go through those routes, so they
//   are never counted; they send their own warnings, or none.
// - It never changes the delete's answer, nor delays it: everything here runs in one job handed to
//   the target (Deps.defer) after the answer. A site without a mailer records nothing, defers
//   nothing and makes no call at all.
// - The notice goes when the workspace's deletions within NOTICE_WINDOW_MS reach the larger of
//   NOTICE_AT_LEAST and half of the items it had before them (those left plus those deleted), at most
//   once in NOTICE_EVERY_MS per workspace, claimed before it is handed over (deletion_notice). It goes
//   to the workspace's owner as their address is when the job runs, and to no one else, never to a
//   viewer. It names counts, times and how they were signed in (a dashboard sign-in, or the connected
//   computer by the name the Connections page shows), never anything of another workspace.
// - The site's own cap (LIMITS_DELETION_MAIL) holds it back past so many notices an hour. A notice
//   that is not sent (over the cap, no usable address, a mailer that refuses or throws) is one audit
//   row, `deletion_notice_not_sent`, with a fixed word for why, and is not tried again that day.
// - At most NOTICE_CALLS calls, after the answer, counted against the request's budget: the delete
//   routes keep them in hand (src/media.ts).
import { parseEmail } from "./accounts.ts";
import { auditStatement } from "./audit.ts";
import { NO_MAIL, deletionNoticeMail, linkOrigin } from "./mail.ts";
import { deferOf, mailOf, type Deps } from "./ports.ts";
import { LIMITS_DELETION_MAIL, SITE_KEY, hitLimit } from "./rate.ts";
import { MAIL_REASONS, afterTheAnswer } from "./signin.ts";
import { inviteContactFrom } from "./signin/invite.ts";

/** SUPPORT_CONTACT as the notice names it: the address, or the https address, or null when unset or unusable (the rules of INVITE_CONTACT). */
export function supportContactFrom(raw: unknown): string | null {
  const c = inviteContactFrom(raw);
  return c === null ? null : c.kind === "email" ? c.address : c.href;
}
import type { Auth } from "./auth.ts";

/** The window the deletions are counted in. */
export const NOTICE_WINDOW_MS = 3_600_000;
/** The fewest deletions in the window that send a notice, whatever the workspace's size. */
export const NOTICE_AT_LEAST = 20;
/** At most one notice per workspace in this long. */
export const NOTICE_EVERY_MS = 86_400_000;
/** Rows older than this are removed, by the scheduled storage step (pruneItemDeletions). */
const KEEP_MS = 86_400_000;
/** Rows one prune removes at most. */
export const PRUNE_ROWS = 1000;

/** Removes up to PRUNE_ROWS rows older than a day, of every workspace (src/scheduled.ts, the storage step): the rows it removed. One call; never throws. */
export async function pruneItemDeletions(deps: Pick<Deps, "db" | "now">): Promise<number> {
  try {
    return (await deps.db.run("DELETE FROM item_deletion WHERE rowid IN (SELECT rowid FROM item_deletion WHERE at < ? ORDER BY at LIMIT ?)", [deps.now() - KEEP_MS, PRUNE_ROWS])).changes;
  } catch (err) {
    if (!isBeforeDeletionNotice(err)) console.error(DELETION_NOTICE_LINES.failed);
    return 0;
  }
}
/**
 * The most calls the job makes: the record (one), the count (one read), how they were signed in (one
 * read), the claim (one), the site's cap (one), then the mail (one) and the audit row when it was not
 * sent (one), or over the cap the claim given back (one), the look for an earlier refusal (one) and
 * its audit row (one).
 */
export const NOTICE_CALLS = 8;

/** The fixed log line. It holds no address, name or id. */
export const DELETION_NOTICE_LINES = {
  notRecorded: "delete: a deletion notice was not sent, and that could not be recorded",
  failed: "delete: a deletion could not be counted for the account's notice",
} as const;

/** The calls a delete route keeps for the job: none on a site without mail, which records nothing. */
export function noticeCalls(deps: Deps): number {
  return mailOf(deps) === NO_MAIL ? 0 : NOTICE_CALLS;
}

function reasonOf(err: unknown): string {
  const reason = (err as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && MAIL_REASONS.includes(reason) ? reason : "failed";
}

/**
 * Counts one item deleted by `auth` (a member's session or a token of the workspace) and, when that
 * reaches the threshold, sends the notice. Call it once per item, after the delete has taken effect.
 * Returns at once and never throws; with no mailer it does nothing.
 */
export function itemDeleted(deps: Deps, auth: Auth, kind: "tour" | "media", itemId: string): void {
  try {
    if (mailOf(deps) === NO_MAIL) return;
    deferOf(deps)(noticeJob(deps, auth.workspaceId, auth.session === undefined ? auth.tokenId : null, kind, itemId));
  } catch {
    // Nothing of the notice may reach the answer.
  }
}

/** The threshold for a workspace with `left` items now, after `deleted` in the window: the larger of NOTICE_AT_LEAST and half of what it had. */
export function noticeDue(deleted: number, left: number): boolean {
  return deleted >= Math.max(NOTICE_AT_LEAST, Math.ceil((left + deleted) / 2));
}

async function noticeJob(deps: Deps, ws: string, byToken: string | null, kind: "tour" | "media", itemId: string): Promise<void> {
  await afterTheAnswer();
  const now = deps.now();
  let reason: string;
  try {
    // Once per item: a second DELETE of it at the same moment changes nothing and goes no further.
    const counted = await deps.db.run("INSERT INTO item_deletion (workspace_id, at, kind, item_id, by_token) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, item_id) DO NOTHING", [ws, now, kind, itemId, byToken]);
    if (counted.changes !== 1) return;
    const since = now - NOTICE_WINDOW_MS;
    // The count, the items left (tours, and items not closing and not a replace's), the last notice and the owner's address now.
    const row = await deps.db.first<{ n: number; first_at: number | null; left: number; last: number | null; email: string | null; user_id: string | null }>(
      "SELECT (SELECT count(*) FROM item_deletion WHERE workspace_id = ? AND at > ?) AS n," +
        " (SELECT min(at) FROM item_deletion WHERE workspace_id = ? AND at > ?) AS first_at," +
        " (SELECT count(*) FROM tour WHERE workspace_id = ?) + (SELECT count(*) FROM media WHERE workspace_id = ? AND state <> 'closing' AND replaces IS NULL) AS left," +
        " (SELECT sent_at FROM deletion_notice WHERE workspace_id = ?) AS last," +
        " (SELECT u.email FROM membership m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.role = 'owner' ORDER BY m.created_at, u.id LIMIT 1) AS email," +
        " (SELECT m.user_id FROM membership m WHERE m.workspace_id = ? AND m.role = 'owner' ORDER BY m.created_at, m.user_id LIMIT 1) AS user_id",
      [ws, since, ws, since, ws, ws, ws, ws, ws],
    );
    if (row === null || !noticeDue(row.n, row.left) || (row.last !== null && now - row.last < NOTICE_EVERY_MS)) return;
    // How they were signed in: dashboard sessions, and each token of this workspace by its name.
    const by = await deps.db.all<{ by_token: string | null; name: string | null; n: number }>(
      "SELECT d.by_token AS by_token, t.name AS name, count(*) AS n FROM item_deletion d LEFT JOIN api_token t ON t.id = d.by_token AND t.workspace_id = d.workspace_id" +
        " WHERE d.workspace_id = ? AND d.at > ? GROUP BY d.by_token ORDER BY n DESC, d.by_token LIMIT 20",
      [ws, since],
    );
    // The day's claim first, whatever follows: a notice that cannot go (no address, the site's cap) is
    // one audit row a day, never one for every later delete.
    const claimed = await deps.db.run(
      "INSERT INTO deletion_notice (workspace_id, sent_at) VALUES (?, ?) ON CONFLICT (workspace_id) DO UPDATE SET sent_at = excluded.sent_at WHERE deletion_notice.sent_at <= ?",
      [ws, now, now - NOTICE_EVERY_MS],
    );
    if (claimed.changes !== 1) return;
    const to = parseEmail(row.email);
    if (to === null) reason = "no_address";
    else if ((await hitLimit(deps, LIMITS_DELETION_MAIL.mailSite, SITE_KEY)).over) {
      // Over the site's cap: the day's claim is given back, so a later delete tries again once the cap has
      // room (a full cap never burns a workspace's notice for the day), and only the first refusal of the
      // cap's window is recorded.
      if (row.last === null) await deps.db.run("DELETE FROM deletion_notice WHERE workspace_id = ? AND sent_at = ?", [ws, now]);
      else await deps.db.run("UPDATE deletion_notice SET sent_at = ? WHERE workspace_id = ? AND sent_at = ?", [row.last, ws, now]);
      const windowStart = now - (now % LIMITS_DELETION_MAIL.mailSite.windowMs);
      const before = await deps.db.first("SELECT 1 FROM audit WHERE event = 'deletion_notice_not_sent' AND workspace_id = ? AND at >= ? AND detail LIKE '%limit_site%' LIMIT 1", [ws, windowStart]);
      if (before !== null && before !== undefined) return;
      reason = "limit_site";
    } else {
      try {
        const sessions = by.some((b) => b.by_token === null);
        const computers = by.filter((b) => b.by_token !== null).map((b) => b.name);
        await mailOf(deps).send(deletionNoticeMail(to, { count: row.n, from: row.first_at ?? now, until: now, sessions, computers }, linkOrigin(deps.config), supportContactFrom(deps.config.supportContact)));
        return;
      } catch (err) {
        reason = reasonOf(err);
      }
    }
    try {
      await deps.db.batch([auditStatement(deps, { event: "deletion_notice_not_sent", userId: row.user_id, workspaceId: ws, detail: { reason, count: row.n } })]);
    } catch {
      console.error(DELETION_NOTICE_LINES.notRecorded);
    }
  } catch {
    console.error(DELETION_NOTICE_LINES.failed);
  }
}

/** True for the error of a database migration 0049 has not reached: it has neither table. */
export function isBeforeDeletionNotice(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such table: (?:main\.)?(?:item_deletion|deletion_notice)(?:$|:| at offset )/.test(e.message)) return true;
  }
  return false;
}
