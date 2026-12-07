// "Made with Mythicshot": the credit line under a public or restricted tour, and the footer of a
// shared image's or clip's page; and the trial stamp drawn over the picture (src/stamp.ts). Who
// sees what, as the owner decided it:
//
// | Workspace                                                    | Stamp | Credit line                                  |
// | on a trial (a site with billing)                             | yes   | always                                       |
// | Mythicshot Personal subscriber                               | no    | always                                       |
// | Mythicshot Essentials subscriber (monthly or yearly)         | no    | on by default, the workspace may switch it off |
// | exempt (made while billing was off, the admin's, an allowance |       |                                              |
// |   set by hand, every workspace of a site without billing)    | no    | on by default, the workspace may switch it off |
// | any workspace, with the site setting CREDIT_LINE=off          | as above | never                                     |
//
// "On a trial" is billing-rules' trial clock: billing on, no live subscription (Stripe's own
// `trialing` is live, so subscribed), not exempt and no lapsed subscription. A trial past its 90
// days whose links are still up (a workspace of several accounts, or the one the site was set up
// with) keeps the stamp. A lapsed subscription (canceled or unpaid, in its 30 days of grace) has
// no stamp and always the line. The workspace's switch is a stored flag (workspace.credit_line_off,
// migration 0031), honoured only while the workspace is in a row above that allows it: a trial or
// Personal workspace shows the line whatever the flag says, and the flag is kept, never cleared.
//
// The public pages decide it in the lookups they already make, never with a call more:
// creditSql is a scalar of the item's own workspace (a column of the query, never a value from a
// request), folded into PAGE_SQL (src/page.ts), the restricted tour's servedSql (src/access.ts) and
// onlineItemFiles (src/media.ts), as linksUpSql is. creditRuleOf is the same rule in TypeScript,
// over a billing row, for the dashboard's request; test/credit.test.ts holds the two together.
//
// The dashboard's request, GET and PUT /api/v1/workspace/credit-line (the Settings page,
// src/dash/settings.ts), reads and changes the caller's own workspace's flag only: the workspace
// is the session's, the body names none. Its answer says why the switch is locked (`locked`),
// from creditRuleOf's lock, so the page can say why without a rule of its own.
import type { Hono } from "hono";
import { requireAuth } from "./auth.ts";
import { auditStatement } from "./audit.ts";
import { LAPSED_STATUSES, NO_SUBSCRIPTION_SQL, billingColumnsSql, trialEndToo, LIVE_STATUSES, PLAN_SQL, WORKSPACE_IS_ADMIN_SQL, billingConfigured, grantClause, grantSql, grantTime, standingOf, type BillingRow, type BillingSettings, type GrantAt, type WithEnd } from "./billing-rules.ts";
import { apiError, json } from "./http.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { hitLimit, workspaceKey, type Limit } from "./rate.ts";
import { ownJsonBody } from "./signin.ts";

/** What a page shows: the credit line, and the trial stamp over the picture. */
export type Credit = { line: boolean; stamp: boolean };
/** Neither: a tour page as it was before this (the zip export has its own page, src/export.ts). */
export const NO_CREDIT: Credit = { line: false, stamp: false };

/** The site setting: CREDIT_LINE=off (any case, spaces around it) turns the line off for the whole site. */
export const CREDIT_LINE_SETTING = "CREDIT_LINE";

/** True unless the setting says off: unset, empty and anything else is on. */
export function creditLineSetting(raw: unknown): boolean {
  return !(typeof raw === "string" && raw.trim().toLowerCase() === "off");
}

/** The configuration the rule reads: billing, and the site setting (false only with CREDIT_LINE=off). */
type CreditConfig = { billing?: BillingSettings | null; creditLine?: false };

/** Bits of creditSql's value. */
const STAMP_BIT = 1;
const HIDDEN_BIT = 2;

const quoted = (list: readonly string[]) => list.map((s) => `'${s}'`).join(", ");

/**
 * A scalar expression of the workspace `ws` (a column of the query, such as `t.workspace_id`,
 * never a value from a request) that takes no parameter: 1 for the stamp, plus 2 when the
 * workspace's switch hides the line and its standing allows that, read on the workspace's own row
 * in the same statement. Without billing it reads the flag alone (every workspace is exempt);
 * with the site's line off and no billing it reads nothing at all.
 */
export function creditSql(config: CreditConfig, ws: string, column: boolean, at: GrantAt | null): string {
  if (!/^[a-z]{1,2}\.workspace_id$/.test(ws)) throw new Error("not a workspace column");
  // A database migration 0031 has not reached (beforeCreditLineToo): no switch to read, so no value.
  if (!column) return "NULL";
  if (!billingConfigured(config)) return config.creditLine === false ? "0" : `(SELECT ${HIDDEN_BIT} * coalesce(workspace.credit_line_off, 0) FROM workspace WHERE workspace.id = ${ws})`;
  const hidden = `${HIDDEN_BIT} * coalesce(workspace.credit_line_off, 0)`;
  // With a plan the admin gave (at a time, on a database with migration 0050), two clauses more
  // (grantClause): while it lasts, as a subscriber of that plan; once it ended, the trial's stamp
  // while the trial runs, else as a lapsed subscription.
  const now = grantTime(at);
  const g = now === null ? null : grantSql("workspace", now);
  return (
    "(SELECT CASE" +
    // Subscribed (a live status wins over everything, as standingOf says): Personal always shows it.
    ` WHEN workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}) THEN CASE WHEN ${PLAN_SQL} = 'personal' THEN 0 ELSE ${hidden} END` +
    // Exempt: made while billing was off, or the admin's; or an allowance set by hand, never a subscription. It wins over a grant.
    ` WHEN workspace.billing_trial = 0 OR ${WORKSPACE_IS_ADMIN_SQL} THEN ${hidden}` +
    ` WHEN workspace.storage_allowance_bytes IS NOT NULL AND ${NO_SUBSCRIPTION_SQL("workspace")} THEN ${hidden}` +
    (g === null ? "" : grantClause(` WHEN ${g.trialEnd} IS NOT NULL AND ${g.active} THEN CASE WHEN ${g.personal} THEN 0 ELSE ${hidden} END`)) +
    // A lapsed subscription: no stamp, the line always.
    ` WHEN workspace.subscription_status IN (${quoted([...LAPSED_STATUSES])}) THEN 0` +
    (g === null ? "" : grantClause(` WHEN ${g.given} THEN CASE WHEN ${g.trialEnd} > ${now} THEN ${STAMP_BIT} ELSE 0 END`)) +
    // The trial (also past its end): the stamp, the line always.
    ` ELSE ${STAMP_BIT} END FROM workspace WHERE workspace.id = ${ws})`
  );
}

/**
 * True for the failure of a lookup on a database migration 0031 has not reached: the switch's
 * column by its name, as the two runtimes write it (`no such column: workspace.credit_line_off`
 * on Node, the same after `D1_ERROR: ` and before ` at offset ` on Workers). Any other failure,
 * another missing name included, is a real failure.
 */
export function isBeforeCreditLine(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such column: (?:workspace\.)?credit_line_off(?:$|:| at offset )/.test(e.message)) return true;
  }
  return false;
}

/**
 * A public lookup with the credit folded in, and on a database migration 0031 has not reached
 * (the code deployed before its migrations) the same lookup without it (creditSql's `column`
 * false: the line, no stamp, as before the switch existed). One call, or two only on such a
 * database. Any other failure is a failure.
 */
export async function beforeCreditLineToo<T>(withColumn: () => Promise<T>, without: () => Promise<T>): Promise<T> {
  try {
    return await withColumn();
  } catch (err) {
    if (!isBeforeCreditLine(err)) throw err;
    return without();
  }
}

/**
 * What a page shows over an item whose file already carries the trial stamp (`stamped`, migration
 * 0038, src/stamped.ts): the same credit without the stamp, so the page draws no second one; the
 * line is untouched. Without the flag the credit itself, so the page is the one of before, byte
 * for byte. The workspace's own stamp is not a credit: brandFor (src/workspace-brand.ts) takes it
 * away over the same items, so such an item gets no stamp drawn at all.
 */
export function creditFor(credit: Credit, stamped: boolean): Credit {
  return stamped && credit.stamp ? { line: credit.line, stamp: false } : credit;
}

/** What a page shows for creditSql's value (null or anything not a whole number: no row, the line and no stamp). */
export function creditOf(config: CreditConfig, value: unknown): Credit {
  const code = typeof value === "number" && Number.isInteger(value) ? value : 0;
  return {
    line: config.creditLine !== false && (code & HIDDEN_BIT) === 0,
    stamp: billingConfigured(config) && (code & STAMP_BIT) !== 0,
  };
}

/**
 * Why a workspace's plan keeps its switch from hiding the line, by the rows of the owner's table:
 * "trial" (on its trial, running or past its days: the stamp, the line always), "personal" (a
 * Mythicshot Personal subscriber) or "lapsed" (a canceled or unpaid subscription in its grace).
 * Each needs billing: a site without it has none of them.
 */
export type CreditLock = "trial" | "personal" | "lapsed";

/** Where a workspace stands for the credit: the stamp, whether its switch may hide the line, and if not, why (null when it may). */
export type CreditRule = { stamp: boolean; mayHide: boolean; lock: CreditLock | null };

const ruleOf = (lock: CreditLock | null): CreditRule => ({ stamp: lock === "trial", mayHide: lock === null, lock });

/**
 * creditSql's rule over a billing row (BILLING_COLUMNS_SQL); every workspace of a site without
 * billing may hide it. The rule is the lock alone: the stamp is the trial's, and the switch may
 * hide the line exactly when nothing locks it, so the three can never disagree.
 */
export function creditRuleOf(config: CreditConfig, row: BillingRow | null, now: number): CreditRule {
  if (!billingConfigured(config)) return ruleOf(null);
  // No row: what creditOf shows for no row (the line, no stamp), as a lapsed subscription has it.
  // The dashboard's request never shows this to a page: with no row it answers 404 (rowOf, noWorkspace) first.
  if (row === null) return ruleOf("lapsed");
  const s = standingOf(row, now);
  if (s.kind === "subscribed") return ruleOf(row.plan === "personal" ? "personal" : null);
  if (s.kind === "granted") return ruleOf(s.plan === "personal" ? "personal" : null);
  if (s.kind === "exempt") return ruleOf(null);
  if (s.kind === "ended") return ruleOf("lapsed");
  return ruleOf("trial");
}

// ---- The dashboard's request ----

/** Where the Settings page reads and changes the switch. */
export const CREDIT_LINE_PATH = "/api/v1/workspace/credit-line";

/** Changes of the switch, counted per workspace (workspaceKey). */
export const LIMITS_CREDIT = {
  change: { bucket: "credit_line", windowMs: 3_600_000, most: 30 },
} as const satisfies Record<string, Limit>;

const NEEDS_BODY = 'the body must be a JSON object with exactly one field, "hidden": true or false';

type Row = { off: number | null } & Partial<BillingRow>;

/** The caller's own workspace's flag and, with billing on, its billing row: one call. */
async function rowOf(deps: Deps, workspaceId: string): Promise<{ off: boolean; rule: CreditRule } | null> {
  const billing = billingConfigured(deps.config);
  // With billing, the workspace's own trial end too (migration 0044); on a database before it, the text of before (trialEndToo).
  const sql = (withEnd: WithEnd) =>
    billing ? `SELECT workspace.credit_line_off AS off, ${billingColumnsSql(deps.config, withEnd)} FROM workspace WHERE workspace.id = ?` : "SELECT workspace.credit_line_off AS off FROM workspace WHERE workspace.id = ?";
  const row = await trialEndToo((withEnd) => deps.db.first<Row>(sql(withEnd), [workspaceId]));
  if (row === null) return null;
  return { off: row.off === 1, rule: creditRuleOf(deps.config, billing ? (row as BillingRow) : null, deps.now()) };
}

/** Why the switch is locked, in the answer: the plan's lock, or "site_off" while the site's CREDIT_LINE setting has the line off (which wins). */
export type CreditLocked = CreditLock | "site_off" | null;

/**
 * The answer of both requests: the stored switch, whether this workspace may use it, whether its
 * pages show the line now, whether the site has the line off, and why the switch is locked (null
 * exactly when may_hide is true). All of it is the session's own workspace's.
 */
function stateOf(deps: Deps, s: { off: boolean; rule: CreditRule }) {
  const siteOff = deps.config.creditLine === false;
  const locked: CreditLocked = siteOff ? "site_off" : s.rule.lock;
  return { hidden: s.off, may_hide: locked === null, shown: !siteOff && !(s.off && s.rule.mayHide), site_off: siteOff, locked };
}

const noWorkspace = () => apiError(404, "not_found", "no such workspace");

export function creditRoutes(app: Hono, deps: Deps): void {
  /** GET /api/v1/workspace/credit-line: the switch of the session's own workspace. A session alone. */
  app.get(CREDIT_LINE_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const s = await rowOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    return json(200, stateOf(deps, s));
  });

  /**
   * PUT /api/v1/workspace/credit-line {"hidden": true|false}: switches the line of the session's
   * own workspace off or on again. A session alone, from the site's own page (origin and
   * anti-forgery header, src/auth.ts), counted per workspace. Refused while the site has the line
   * off, and for a workspace whose plan always shows it (a trial, Personal, a lapsed
   * subscription). One audit row, with the ids and the new value of the switch only (detail hidden 0 or 1), when the stored value changed. The refusals that change nothing come before the count.
   */
  app.put(CREDIT_LINE_PATH, async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const body = await ownJsonBody(req, deps, NEEDS_BODY);
    if (body instanceof Response) return body;
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== "hidden" || typeof body.hidden !== "boolean") return apiError(400, "bad_request", NEEDS_BODY);
    const hidden = body.hidden;
    if (deps.config.creditLine === false) return apiError(409, "credit_line_site_off", "this site shows no credit line on any page, so there is nothing to switch");
    // The refusals that change nothing come before the count, so they never use it up.
    const s = await rowOf(deps, auth.workspaceId);
    if (s === null) return noWorkspace();
    if (!s.rule.mayHide) return apiError(409, "credit_line_required", "this workspace's plan always shows the credit line; Mythicshot Essentials can switch it off");
    const limit = await hitLimit(deps, LIMITS_CREDIT.change, await workspaceKey(auth.workspaceId));
    if (limit.over) {
      const res = apiError(429, "rate_limited", "this workspace changed the credit line too often in the last hour; try again later");
      res.headers.set("retry-after", String(limit.retryAfterSeconds));
      return res;
    }
    if (s.off !== hidden) {
      try {
        await deps.db.batch([
          { sql: "UPDATE workspace SET credit_line_off = ? WHERE id = ? AND credit_line_off IS NOT ?", params: [hidden ? 1 : null, auth.workspaceId, hidden ? 1 : null] },
          auditStatement(deps, { event: "credit_line_changed", userId: auth.session.userId, workspaceId: auth.workspaceId, detail: { hidden: hidden ? 1 : 0 } }, { onlyAfterOneChange: true }),
        ]);
      } catch (err) {
        // Another request set the same value meanwhile: nothing changed here, and no row is written.
        if (!isNotNullViolation(err)) throw err;
      }
    }
    return json(200, stateOf(deps, { off: hidden, rule: s.rule }));
  });
}
