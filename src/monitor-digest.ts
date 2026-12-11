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
//   to end (`cancelling`), and, from this version on, the plan after (`plan`) and before
//   (`plan_was`). These rows exist since billing did (0.1.5x), so past days are covered as far as
//   the audit record goes. The day a cancelled subscription runs until is the workspace's stored
//   end as it stands when the digest is made. A change of a workspace whose account is gone since
//   is not listed.
// - A switch between paid plans (monthly and yearly) is named from `plan_was` and `plan` of rows
//   written from this version on. Not knowable: such a switch before it (those rows name no plan;
//   the plan stored on the workspace, `subscription_plan`, is today's, so it stands for both ends),
//   and a switch that changed the plan alone, with nothing else of the subscription, which billing
//   records without an audit row (src/billing.ts, storeSubscription) and so leaves no trace of when.
//
// Only an address and a plan name go into the digest: no name, username, payment detail, file
// or tour.
import { GRANTED_COLUMNS_SQL, PLANS, PLAN_SQL, WORKSPACE_IS_ADMIN_SQL, grantActive, grantOf, grantedPlanToo, isLapsed, isLive, trialEndSql, LIVE_STATUSES } from "./billing-rules.ts";
import { plansSold } from "./billing-prices.ts";
import { isBeforePlanChange } from "./plan-change-rules.ts";
import { needsSql } from "./plan-change-down-rules.ts";
import { paidWords } from "./billing-rules.ts";
import { ACCOUNTED_DAY_AT_LEAST, ACCOUNTED_DAY_SHARE, DIGEST_LINES_AT_MOST, MEMBER_PLAN, type DigestLines } from "./monitor-mail.ts";
import type { Deps } from "./ports.ts";

const DAY_MS = 86_400_000;
/** The most rows a section reads for one day. */
const ROWS_AT_MOST = 1000;

/** What a plan name is read from: the workspace's billing columns, as PLAN_COLUMNS_SQL reads them. */
export type PlanRow = { status: string | null; trial: number; admin: number; own_allowance: number | null; subscription: string | null; sub_plan: string | null; granted_plan?: string | null; granted_until?: number | null; trial_end?: number | null };

/** The columns of PlanRow, over the row `workspace` in scope. They take no parameter. */
export const PLAN_COLUMNS_SQL =
  "workspace.subscription_status AS status, workspace.billing_trial AS trial, " +
  `${WORKSPACE_IS_ADMIN_SQL} AS admin, workspace.storage_allowance_bytes AS own_allowance, workspace.stripe_subscription_id AS subscription, ` +
  `${PLAN_SQL} AS sub_plan`;

/** The paid plan of a stored plan name: one of billing's PLANS, else the first of them (a subscription stored before plans were, 0.1.76, was monthly). */
function paidPlanOf(stored: unknown): string {
  return typeof stored === "string" && (PLANS as readonly string[]).includes(stored) ? stored : PLANS[0];
}

/**
 * The plan a workspace is on, as the digest names it: its paid plan while its subscription is live
 * (`monthly`, `yearly` or `personal`, as billing stores it: PLAN_SQL), `ended` once one ended,
 * `trial` while it is on the trial's clock, and `no plan` for one billing does not apply to (a site
 * without billing, the admin's, one with an allowance set by hand).
 *
 * A NEW PAID PLAN IS ONE CHANGE, IN BILLING: add its name to PLANS (src/billing-rules.ts), which
 * billing needs for its own column check and types anyway. The digest names it as billing stores
 * it, counts it in the totals and names a switch to or from it, with no change here.
 */
export function planName(row: PlanRow, now?: number): string {
  if (isLive(row.status)) return paidPlanOf(row.sub_plan);
  // A workspace that has everything (the admin's, made before billing, or an allowance set by hand with no
  // subscription) is that, a plan given for free or not, as standingOf treats it (rework round 2, D12).
  // An allowance set by hand, whatever the subscription's state but live (rework round 6, M6), as standingOf says.
  const exempt = row.trial !== 1 || row.admin === 1 || row.own_allowance !== null;
  if (exempt) return "no plan";
  // A plan the admin gave for free, while it lasts at `now` (migration 0050): "granted essentials" or "granted personal".
  const g = grantOf(row);
  if (now !== undefined && g !== null && grantActive(row, now)) return `granted ${g.plan}`;
  // A free plan that ended once the trial was over is ended, as standingOf says (rework round 4, G5).
  if (now !== undefined && g !== null && typeof row.trial_end === "number" && now >= row.trial_end) return "ended";
  // Ended as standingOf says it (rework round 3, E6): a cancelled or unpaid subscription; one that never began (incomplete_expired) leaves the trial.
  if (isLapsed(row.status)) return "ended";
  return "trial";
}

/**
 * The paid plans the totals line splits the paying ones by, in its order: billing's PLANS, the
 * first of them last ("<p> personal, <y> yearly, <m> monthly"). The split is there once the site
 * sells more than one price, or anyone is on a plan other than the first; else the line has none,
 * as with one plan. It names each plan the site sells or anyone is on, so a site that sells no
 * Personal plan and has no Personal subscriber gets the line of before.
 */
export function paidPlanNames(): string[] {
  return [...PLANS.slice(1)].reverse().concat(PLANS[0]);
}
function splitTotals(sold: readonly string[], paying: PlanRow[]): boolean {
  return sold.length > 1 || paying.some((p) => planName(p) !== PLANS[0]);
}

/** A detail of a billing_price_mismatch row (src/billing.ts, mismatchStatement). */
type PriceDetail = { kind?: unknown; amount?: unknown; currency?: unknown; interval?: unknown; amount_was?: unknown; currency_was?: unknown; interval_was?: unknown };
const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const str = (v: unknown) => (typeof v === "string" ? v : null);

/**
 * The price differences recorded in [since, until): each a workspace's id, its subscription's id
 * (read from the workspace now), which check found it, and the amounts now and before in words. Ids
 * and amounts only, never an address. At most DIGEST_LINES_AT_MOST.
 */
export async function priceMismatches(deps: Deps, since: number, until: number): Promise<DigestLines["prices"]> {
  const rows = await deps.db.all<{ workspace_id: string | null; detail: string | null; subscription: string | null }>(
    "SELECT a.workspace_id AS workspace_id, a.detail AS detail, (SELECT w.stripe_subscription_id FROM workspace w WHERE w.id = a.workspace_id) AS subscription" +
      ` FROM audit a WHERE a.event = 'billing_price_mismatch' AND a.at >= ? AND a.at < ? AND a.workspace_id IS NOT NULL ORDER BY a.at, a.id LIMIT ${ROWS_AT_MOST}`,
    [since, until],
  );
  return rows.map((r) => {
    const d = detailOf(r.detail) as PriceDetail;
    return {
      workspace: r.workspace_id as string,
      subscription: r.subscription ?? "none",
      kind: d.kind === "checkout" ? ("checkout" as const) : ("changed" as const),
      now: paidWords(num(d.amount), str(d.currency), str(d.interval)) ?? "an amount not known",
      was: paidWords(num(d.amount_was), str(d.currency_was), str(d.interval_was)) ?? "an amount not known",
    };
  });
}

/**
 * The billing-prices check's one read (Plan 14 kept it at one call): the price differences of [since, until) as
 * priceMismatches gives them, and the workspaces whose plan change needs a person NOW (G2: from what workspace.plan_change
 * holds, whenever it was recorded: money taken without the change, stuck at Stripe, or a credit still to give). On a
 * database before migration 0051, the price differences alone (a second call). Ids and amounts only.
 */
export async function priceAndPlanProblems(deps: Deps, since: number, until: number): Promise<{ prices: DigestLines["prices"]; plan: string[] }> {
  type Row = { kind: string; workspace_id: string | null; detail: string | null; subscription: string | null };
  const prices = "SELECT 'price' AS kind, a.workspace_id AS workspace_id, a.detail AS detail, (SELECT w.stripe_subscription_id FROM workspace w WHERE w.id = a.workspace_id) AS subscription, a.at AS at, a.id AS id" +
    " FROM audit a WHERE a.event = 'billing_price_mismatch' AND a.at >= ? AND a.at < ? AND a.workspace_id IS NOT NULL";
  const plan = " UNION ALL SELECT 'plan' AS kind, w.id AS workspace_id, NULL AS detail, NULL AS subscription, 0 AS at, w.id AS id FROM workspace w WHERE w.plan_change IS NOT NULL" +
    // The one predicate of a record that needs a person (src/plan-change-down-rules.ts, needsSql); a retry that keeps
    // failing for two days becomes stuck and is mailed then (Plan 14 step 3, rework 3).
    ` AND ${needsSql("w.plan_change", { retry: false })}`;
  let rows: Row[];
  try {
    rows = await deps.db.all<Row>(`SELECT kind, workspace_id, detail, subscription FROM (${prices}${plan}) ORDER BY at, id LIMIT ${ROWS_AT_MOST}`, [since, until]);
  } catch (err) {
    if (!isBeforePlanChange(err)) throw err;
    rows = await deps.db.all<Row>(`SELECT kind, workspace_id, detail, subscription FROM (${prices}) ORDER BY at, id LIMIT ${ROWS_AT_MOST}`, [since, until]);
  }
  return {
    prices: rows.filter((r) => r.kind === "price").map((r) => {
      const d = detailOf(r.detail) as PriceDetail;
      return {
        workspace: r.workspace_id as string,
        subscription: r.subscription ?? "none",
        kind: d.kind === "checkout" ? ("checkout" as const) : ("changed" as const),
        now: paidWords(num(d.amount), str(d.currency), str(d.interval)) ?? "an amount not known",
        was: paidWords(num(d.amount_was), str(d.currency_was), str(d.interval_was)) ?? "an amount not known",
      };
    }),
    plan: [...new Set(rows.filter((r) => r.kind === "plan").map((r) => r.workspace_id as string))].sort(),
  };
}

/** A stored address as it may stand on one line of the digest: nothing that could end or hide in a line. */
function lineAddress(email: string): string {
  return email.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/gu, "�");
}

type Detail = { status?: unknown; was?: unknown; cancelling?: unknown; plan?: unknown; plan_was?: unknown };
/** The plan a row of the audit names, or the workspace's stored one when the row names none (rows before this version). */
const planIn = (v: unknown, stored: string | null): string | null => (typeof v === "string" && v !== "none" ? v : v === "none" ? null : stored);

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
 * Nine reads at most. Nothing is written.
 */
export async function digestLines(deps: Deps, dayStart: number): Promise<DigestLines> {
  const end = dayStart + DAY_MS;
  const total = await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM user WHERE created_at >= ? AND created_at < ?", [dayStart, end]);
  // Its own workspace: the one whose oldest member it is. LEFT JOIN, so an account without a membership is listed too.
  // With a plan given for free (migration 0050); on a database before it, as before (grantedPlanToo).
  const fresh = await grantedPlanToo((grant) => deps.db.all<PlanRow & { email: string; own: number | null }>(
    `SELECT u.email AS email, ${PLAN_COLUMNS_SQL},${grant ? ` ${GRANTED_COLUMNS_SQL}, ${trialEndSql("workspace", true)} AS trial_end,` : ""}` +
      " (SELECT o.user_id FROM membership o WHERE o.workspace_id = m.workspace_id ORDER BY o.created_at, o.user_id LIMIT 1) = u.id AS own" +
      " FROM user u LEFT JOIN membership m ON m.user_id = u.id LEFT JOIN workspace ON workspace.id = m.workspace_id" +
      ` WHERE u.created_at >= ? AND u.created_at < ? ORDER BY u.created_at, u.id LIMIT ${DIGEST_LINES_AT_MOST}`,
    [dayStart, end],
  ));
  // Each named as of the day the digest covers, its last moment (D12): a free plan that ended since is still that day's.
  const newAccounts = fresh.map((r) => ({ address: lineAddress(r.email), plan: r.own === 0 ? MEMBER_PLAN : planName(r, end - 1) }));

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
      const from = planName({ ...w, status: statusOf(first.was), sub_plan: planIn(first.plan_was, w.sub_plan) });
      const to = planName({ ...w, status: statusOf(last.status), sub_plan: planIn(last.plan, w.sub_plan) });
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
  const sold: string[] = deps.config.billing ? await plansSold(deps) : ["monthly"];
  const prices = deps.config.billing ? await priceMismatches(deps, dayStart, end) : [];
  const byPlan = paidPlanNames()
    .map((plan) => ({ plan, n: paying.filter((p) => planName(p) === plan).length }))
    .filter((p) => p.n > 0 || sold.includes(p.plan));
  // The safety copy's holds the monitor first saw that day (src/monitor-checks.ts, heldNotes): each once.
  const day = new Date(dayStart).toISOString().slice(0, 10);
  const held = await deps.db.all<{ key: string; value: string }>("SELECT key, value FROM monitor_note WHERE key IN (?, ?) ORDER BY key", [`safety:heldday:private:${day}`, `safety:heldday:public:${day}`]);
  const safetyHolds = held.map((h) => ({ side: h.key.split(":")[2], files: /^\d{1,12}$/.test(h.value) ? Number(h.value) : null }));
  // Files deleted on purpose that day, past the larger of 10% of the side's copies and 500 (src/monitor-checks.ts, accountedNotes).
  const acc = await deps.db.all<{ key: string; value: string }>("SELECT key, value FROM monitor_note WHERE key IN (?, ?) ORDER BY key", [`safety:accounted:private:${day}`, `safety:accounted:public:${day}`]);
  const accountedDay = acc
    .map((a) => {
      const [n, copies] = a.value.split("/").map((x) => (/^\d{1,12}$/.test(x) ? Number(x) : 0));
      return { side: a.key.split(":")[2], files: n, copies };
    })
    .filter((a) => a.files > Math.max(ACCOUNTED_DAY_SHARE * a.copies, ACCOUNTED_DAY_AT_LEAST))
    .map(({ side, files }) => ({ side, files }));
  return { newAccounts, newAccountsTotal: total?.n ?? newAccounts.length, changes, totals: { accounts: counts?.accounts ?? 0, paying: paying.length, byPlan: splitTotals(sold, paying) ? byPlan : null }, prices, ...(safetyHolds.length > 0 ? { safetyHolds } : {}), ...(accountedDay.length > 0 ? { accountedDay } : {}) };
}

/** True when the digest has at least one line besides the totals: only then is it sent. */
export function digestHasLines(d: DigestLines): boolean {
  return d.newAccounts.length > 0 || d.changes.length > 0 || d.prices.length > 0 || (d.safetyHolds?.length ?? 0) > 0 || (d.accountedDay?.length ?? 0) > 0 || d.billingRemovalOff === true;
}
