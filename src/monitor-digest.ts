// The sign-up digest's lines (src/monitor.ts sends it): for one UTC day, the accounts made that
// day, the plan changes and cancellations of that day, and the totals now. No platform API.
//
// What it can know, and from where:
// - New accounts: the account rows whose `created_at` falls in the day, each once (an account
//   has one membership), with its present address and the present plan of its own workspace; an
//   account that joined someone else's workspace is listed with the plan "member". The count in
//   the subject is every one of them; at most DIGEST_LINES_AT_MOST are listed. An account deleted
//   since is not listed.
// - Plan changes and cancellations: the audit rows `billing_changed` of the day, which billing
//   writes each time it stores a change of a workspace's subscription (src/billing.ts,
//   storeSubscription), with the status before (`was`), after (`status`) and whether it is set
//   to end (`cancelling`). These rows exist since billing did (0.1.5x), so past days are covered
//   as far as the audit record goes; no new record is needed for today's single plan. The day a
//   cancelled subscription runs until is the workspace's stored end as it stands when the digest
//   is made. A change of a workspace whose account is gone since is not listed.
// - Not knowable from what is stored: a switch between two paid plans (monthly and yearly),
//   since the audit row names no price. See planName for where the yearly plan plugs in.
//
// Only an address and a plan name go into the digest: no name, username, payment detail, file
// or tour.
import { WORKSPACE_IS_ADMIN_SQL, isEnded, isLive, LIVE_STATUSES } from "./billing-rules.ts";
import { DIGEST_LINES_AT_MOST, MEMBER_PLAN, type DigestLines } from "./monitor-mail.ts";
import type { Deps } from "./ports.ts";

const DAY_MS = 86_400_000;
/** The most rows a section reads for one day. */
const ROWS_AT_MOST = 1000;

/** What a plan name is read from: the workspace's billing columns, as PLAN_COLUMNS_SQL reads them. */
export type PlanRow = { status: string | null; trial: number; admin: number; own_allowance: number | null; subscription: string | null };

/** The columns of PlanRow, over the row `workspace` in scope. They take no parameter. */
export const PLAN_COLUMNS_SQL =
  "workspace.subscription_status AS status, workspace.billing_trial AS trial, " +
  `${WORKSPACE_IS_ADMIN_SQL} AS admin, workspace.storage_allowance_bytes AS own_allowance, workspace.stripe_subscription_id AS subscription`;

/**
 * The plan a workspace is on, as the digest names it: `monthly` while its subscription is live,
 * `ended` once one ended, `trial` while it is on the trial's clock, and `no plan` for one billing
 * does not apply to (a site without billing, the admin's, one with an allowance set by hand).
 *
 * THE YEARLY PLAN PLUGS IN HERE (and in paidPlanNames below): once a subscription can be on the
 * second configured price, add the column that tells which price it is on to PLAN_COLUMNS_SQL and
 * PlanRow, and return "yearly" for a live subscription on that price instead of "monthly". The
 * totals line then splits by itself. To make past switches between the two knowable as well,
 * billing's `billing_changed` audit row needs the plan too (a word such as `plan: "yearly"`).
 */
export function planName(row: PlanRow): string {
  if (isLive(row.status)) return "monthly";
  if (isEnded(row.status)) return "ended";
  if (row.trial === 1 && row.admin !== 1 && !(row.own_allowance !== null && row.subscription === null)) return "trial";
  return "no plan";
}

/**
 * The paid plans that exist on this site, in the order the totals line names them. One plan
 * today: the totals line then has no split. With the yearly price configured this becomes
 * ["yearly", "monthly"].
 */
export function paidPlanNames(_config: Deps["config"]): string[] {
  return ["monthly"];
}

/** A stored address as it may stand on one line of the digest: nothing that could end or hide in a line. */
function lineAddress(email: string): string {
  return email.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/gu, "�");
}

type Detail = { status?: unknown; was?: unknown; cancelling?: unknown };

function detailOf(text: string | null): Detail {
  try {
    const v: unknown = JSON.parse(text ?? "null");
    return v !== null && typeof v === "object" ? (v as Detail) : {};
  } catch {
    return {};
  }
}

const statusOf = (v: unknown): string | null => (typeof v === "string" && v !== "none" ? v : null);

/**
 * The digest's lines for the UTC day that starts at `dayStart`, with the totals as they are now.
 * Five reads at most. Nothing is written.
 */
export async function digestLines(deps: Deps, dayStart: number): Promise<DigestLines> {
  const end = dayStart + DAY_MS;
  const total = await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM user WHERE created_at >= ? AND created_at < ?", [dayStart, end]);
  // Its own workspace: the one whose oldest member it is. LEFT JOIN, so an account without a membership is listed too.
  const fresh = await deps.db.all<PlanRow & { email: string; own: number | null }>(
    `SELECT u.email AS email, ${PLAN_COLUMNS_SQL},` +
      " (SELECT o.user_id FROM membership o WHERE o.workspace_id = m.workspace_id ORDER BY o.created_at, o.user_id LIMIT 1) = u.id AS own" +
      " FROM user u LEFT JOIN membership m ON m.user_id = u.id LEFT JOIN workspace ON workspace.id = m.workspace_id" +
      ` WHERE u.created_at >= ? AND u.created_at < ? ORDER BY u.created_at, u.id LIMIT ${DIGEST_LINES_AT_MOST}`,
    [dayStart, end],
  );
  const newAccounts = fresh.map((r) => ({ address: lineAddress(r.email), plan: r.own === 0 ? MEMBER_PLAN : planName(r) }));

  const rows = await deps.db.all<{ workspace_id: string | null; detail: string | null }>(
    `SELECT workspace_id, detail FROM audit WHERE event = 'billing_changed' AND at >= ? AND at < ? AND workspace_id IS NOT NULL ORDER BY at, id LIMIT ${ROWS_AT_MOST}`,
    [dayStart, end],
  );
  const byWorkspace = new Map<string, Detail[]>();
  for (const r of rows) {
    if (r.workspace_id === null) continue;
    const list = byWorkspace.get(r.workspace_id) ?? [];
    list.push(detailOf(r.detail));
    byWorkspace.set(r.workspace_id, list);
  }
  const changes: DigestLines["changes"] = [];
  if (byWorkspace.size > 0) {
    const ids = JSON.stringify([...byWorkspace.keys()]);
    const before = await deps.db.all<{ workspace_id: string; detail: string | null }>(
      "SELECT workspace_id, detail FROM (SELECT workspace_id, detail, row_number() OVER (PARTITION BY workspace_id ORDER BY at DESC, id DESC) AS rn" +
        " FROM audit WHERE event = 'billing_changed' AND at < ? AND workspace_id IN (SELECT value FROM json_each(?))) WHERE rn = 1",
      [dayStart, ids],
    );
    const wasCancelling = new Map(before.map((b) => [b.workspace_id, detailOf(b.detail).cancelling === 1]));
    const now = await deps.db.all<PlanRow & { id: string; email: string | null; cancel_at: number | null; period_end: number | null }>(
      `SELECT workspace.id AS id, ${PLAN_COLUMNS_SQL}, workspace.subscription_cancel_at AS cancel_at, workspace.subscription_period_end AS period_end,` +
        " (SELECT u.email FROM membership m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = workspace.id ORDER BY m.created_at, u.id LIMIT 1) AS email" +
        " FROM workspace WHERE workspace.id IN (SELECT value FROM json_each(?)) ORDER BY workspace.id",
      [ids],
    );
    const rowOf = new Map(now.map((w) => [w.id, w]));
    for (const [id, list] of byWorkspace) {
      const w = rowOf.get(id);
      if (w === undefined || w.email === null) continue;
      const address = lineAddress(w.email);
      const first = list[0];
      const last = list[list.length - 1];
      const from = planName({ ...w, status: statusOf(first.was) });
      const to = planName({ ...w, status: statusOf(last.status) });
      if (from !== to) changes.push({ kind: "plan", address, from, to });
      const cancelling = last.cancelling === 1 && isLive(statusOf(last.status));
      // Set to end during this day: it was not set to end before the day's first change, or a change of the day set it.
      const newlySet = list.some((d, i) => d.cancelling === 1 && (i === 0 ? wasCancelling.get(id) !== true : list[i - 1].cancelling !== 1));
      const until = w.cancel_at ?? w.period_end;
      if (cancelling && newlySet && until !== null) changes.push({ kind: "cancelled", address, until });
    }
  }

  const counts = await deps.db.first<{ accounts: number }>("SELECT count(*) AS accounts FROM user");
  const paying = await deps.db.all<PlanRow>(
    `SELECT ${PLAN_COLUMNS_SQL} FROM workspace WHERE workspace.subscription_status IN (${LIVE_STATUSES.map((s) => `'${s}'`).join(", ")}) LIMIT 100000`,
  );
  const plans = paidPlanNames(deps.config);
  const byPlan = plans.map((plan) => ({ plan, n: paying.filter((p) => planName(p) === plan).length }));
  return { newAccounts, newAccountsTotal: total?.n ?? newAccounts.length, changes, totals: { accounts: counts?.accounts ?? 0, paying: paying.length, byPlan: plans.length > 1 ? byPlan : null } };
}

/** True when the digest has at least one line besides the totals: only then is it sent. */
export function digestHasLines(d: DigestLines): boolean {
  return d.newAccounts.length > 0 || d.changes.length > 0;
}
