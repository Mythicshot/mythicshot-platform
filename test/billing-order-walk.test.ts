// Every order of the admin's edits against the removal clocks (rework round 3, E5). Ten starting states,
// each held by many workspaces of one site, one workspace per sequence of one, two or three edits from
// nine (the regular run walks the sequences of one and two, WALK_DEPTH=3 all three). After each
// edit that leaves the workspace writable the customer uploads; then the sweep runs daily, and later
// every few days, long enough to reach every clock. Five invariants are checked for every workspace:
// (1) a content removal follows three warnings sent after the last edit that could reset its clock, the
//     first at least 29 days and the last at least 20 hours before it;
// (2) an account removal follows its four dormant warnings, sent after the content's removal and the
//     last such edit, the first at least 364 days before it;
// (3) every last (1-day) warning of the content is followed by its removal within a sweep or two, or an
//     edit or a subscription came between;
// (4) no second content removal without the workspace having been writable in between;
// (5) a workspace left read-only, with no subscription, no free plan and no allowance, on an active
//     account, ends up on a clock (or removed): nothing is immortal.
// Disable and enable change no clock, so they count as edits only for (3); a disabled account is kept
// off the clock by design (the sweep's "kept, not on the clock"), so (5) leaves it out. Fake Stripe and
// the fake mailer only.
import { describe, expect, it } from "vitest";
import { seedAccount } from "#harness";
import { DAY, billingColumnsSql, standingOf, trialEndToo, type BillingRow } from "../src/billing-rules.ts";
import { auditStatement } from "../src/audit.ts";
import type { Deps } from "../src/ports.ts";
import { DORMANT_MS, DORMANT_STAGES, anyClockOf, contentRemovedOf, removalDayOf, type ClockRow } from "../src/removal-rules.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { T0, site, type Site } from "./removal-world.ts";

const EDITS = ["grant_end", "grant_forever", "take_back", "trial_end", "allowance_set", "allowance_clear", "disable", "enable", "subscribe_lapse"] as const;
type Edit = (typeof EDITS)[number];
const STATES = ["on_trial", "trial_over_links_up", "links_down", "warned_held", "removed_1d", "removed_729d", "ended_present", "ended_removed", "exempt_allowance", "dormant_started"] as const;
type State = (typeof STATES)[number];

// Sequences of up to two edits in the regular run on both targets (about a minute on Node); all three with WALK_DEPTH=3 (about ten minutes on Node).
const DEPTH = Number((typeof process !== "undefined" && process.env?.WALK_DEPTH) || 2);
/** Edits that can reset a clock; disable and enable change none. */
const RESETS: ReadonlySet<Edit> = new Set(["grant_end", "grant_forever", "take_back", "trial_end", "allowance_set", "allowance_clear", "subscribe_lapse"]);
const HEX = "a".repeat(64);

function sequences(depth: number): Edit[][] {
  const out: Edit[][] = [];
  const walk = (prefix: Edit[]) => {
    if (prefix.length > 0) out.push(prefix);
    if (prefix.length === depth) return;
    for (const e of EDITS) walk([...prefix, e]);
  };
  walk([]);
  return out;
}

type Lane = { seq: Edit[]; ws: string; userId: string; email: string; n: number; edits: { at: number; edit: Edit; accepted: boolean }[]; uploads: number[]; writable: number[] };

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const at3 = (ms: number) => Math.floor(ms / DAY) * DAY + 3 * 3_600_000;

async function rowOf(deps: Deps, ws: string): Promise<(ClockRow & { status_user: string | null; removing: number; site: number; shared: number }) | null> {
  return trialEndToo((withEnd) =>
    deps.db.first(
      `SELECT ${billingColumnsSql(deps.config, withEnd)}, workspace.content_removed_at AS content_removed_at, (SELECT u.status FROM membership m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = workspace.id LIMIT 1) AS status_user,` +
        " EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id) AS removing, 0 AS site, 0 AS shared FROM workspace WHERE workspace.id = ?",
      [ws],
    ),
  );
}

/** Writable now, by the server's own standing: not read-only, its content not removed, its account active, no removal under way. */
async function writable(deps: Deps, ws: string, account = true): Promise<boolean> {
  const r = await rowOf(deps, ws);
  // The mark as the server reads it (contentRemovedOf): a plan given since, or a live subscription, makes it count for nothing.
  // `account` false: the workspace's own standing, whatever the admin did to its account (invariant 4 is about the workspace).
  if (r === null || contentRemovedOf(r) !== null || r.removing === 1 || (account && r.status_user !== "active")) return false;
  const s = standingOf(r as BillingRow, deps.now());
  return s.kind === "trial" || s.kind === "granted" || s.kind === "exempt" || (s.kind === "subscribed" && !s.stale);
}

let mediaN = 0;
async function upload(deps: Deps, ws: string) {
  const n = ++mediaN;
  const ABC = "abcdefghijklmnopqrstuvwxyz234567";
  let link = "";
  for (let v = n, i = 0; i < 20; i++, v = Math.floor(v / 32)) link = ABC[v % 32] + link;
  await deps.db.run(
    "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', 300, 1, 8, 8, NULL, NULL, 'online', ?, ?)",
    [`med_${n.toString(16).padStart(24, "0")}`, ws, link, deps.now(), deps.now()],
  );
}

async function warnedOnTime(s: Site, lane: Lane, removalAt: number) {
  const sha = await emailSha256(lane.email);
  for (const stage of [30, 7, 1] as const) {
    const sent = removalAt - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [lane.ws, removalAt, stage, sha, sent, sent, removalAt]);
    const st = auditStatement({ ...s.deps, now: () => sent }, { event: "billing_warning_sent", workspaceId: lane.ws, subject: lane.userId, detail: { stage, kind: "trial" } });
    await s.deps.db.run(st.sql, st.params);
  }
}

async function dormantWarnedOnTime(s: Site, lane: Lane, removalAt: number) {
  const sha = await emailSha256(lane.email);
  for (const stage of DORMANT_STAGES) {
    const sent = removalAt - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [lane.ws, removalAt, stage, sha, sent, sent, removalAt]);
    const st = auditStatement({ ...s.deps, now: () => sent }, { event: "billing_warning_sent", workspaceId: lane.ws, subject: lane.userId, detail: { stage, kind: "dormant" } });
    await s.deps.db.run(st.sql, st.params);
  }
}

const sweepOpts = { removal: true, perRun: 100_000, perDay: 100_000, mailsPerRun: 100_000 };

/** Puts every lane of the site in `state` and answers the time the walk starts. */
async function setUp(s: Site, lanes: Lane[], state: State): Promise<number> {
  const { billingSweep } = await import("../src/billing-sweep.ts");
  const TRIAL_END = T0 + 90 * DAY;
  const each = async (f: (l: Lane) => Promise<void>) => {
    for (const l of lanes) await f(l);
  };
  await each(async (l) => upload(s.deps, l.ws));
  switch (state) {
    case "on_trial":
      s.at(T0 + 10 * DAY);
      return s.now();
    case "trial_over_links_up":
      // A free plan that ended after the trial: the ended clock, its links up 30 days.
      await each(async (l) => void (await s.deps.db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = ?, granted_at = ? WHERE id = ?", [TRIAL_END + 10 * DAY, T0, l.ws])));
      s.at(TRIAL_END + 15 * DAY);
      return s.now();
    case "links_down":
      s.at(TRIAL_END + 20 * DAY);
      return s.now();
    case "warned_held": {
      const day = removalDayOf(TRIAL_END);
      await each((l) => warnedOnTime(s, l, day));
      s.at(day + DAY + 12 * 3_600_000);
      return s.now();
    }
    case "removed_1d":
    case "removed_729d":
    case "ended_removed":
    case "dormant_started": {
      const day = removalDayOf(TRIAL_END);
      if (state === "ended_removed") {
        await each(async (l) => {
          await s.deps.db.run("UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [`cus_${l.n}`, `sub_${l.n}`, T0 + 20 * DAY, T0 + 20 * DAY, l.ws]);
          s.stripe.subscription(`sub_${l.n}`, `cus_${l.n}`, "canceled", { endedAt: Math.floor((T0 + 20 * DAY) / 1000), periodEnd: Math.floor((T0 + 20 * DAY) / 1000) });
        });
      }
      const removalDay = state === "ended_removed" ? removalDayOf(T0 + 20 * DAY + 90 * DAY) : day;
      await each((l) => warnedOnTime(s, l, removalDay));
      s.at(removalDay + 3 * 3_600_000);
      await billingSweep(s.deps, sweepOpts);
      const mark = s.now();
      if (state === "removed_1d" || state === "ended_removed") {
        s.at(mark + DAY + 9 * 3_600_000);
        return s.now();
      }
      const accountDay = removalDayOf(mark + DORMANT_MS);
      await each((l) => dormantWarnedOnTime(s, l, accountDay));
      if (state === "removed_729d") {
        s.at(mark + 729 * DAY + 9 * 3_600_000);
        return s.now();
      }
      // The dormant removal starts on its day and is held by an export on its next pass.
      s.at(accountDay + 3 * 3_600_000);
      let passes = 0;
      await billingSweep(s.deps, { ...sweepOpts, exportInProgress: async () => ++passes > lanes.length });
      s.at(accountDay + 9 * 3_600_000);
      return s.now();
    }
    case "ended_present":
      await each(async (l) => {
        await s.deps.db.run("UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [`cus_${l.n}`, `sub_${l.n}`, T0 + 20 * DAY, T0 + 20 * DAY, l.ws]);
        s.stripe.subscription(`sub_${l.n}`, `cus_${l.n}`, "canceled", { endedAt: Math.floor((T0 + 20 * DAY) / 1000), periodEnd: Math.floor((T0 + 20 * DAY) / 1000) });
      });
      s.at(T0 + 30 * DAY);
      return s.now();
    case "exempt_allowance":
      await each(async (l) => void (await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = 50000000 WHERE id = ?", [l.ws])));
      s.at(TRIAL_END + 20 * DAY);
      return s.now();
  }
}

async function apply(s: Site, h: Record<string, string>, lane: Lane, edit: Edit): Promise<boolean> {
  const json = { ...h, "content-type": "application/json" };
  const wsPath = `/api/v1/admin/workspaces/${lane.ws}`;
  const ok = (r: { status: number; json?: { changed?: boolean } | null }) => r.status >= 200 && r.status < 300 && (r.json === null || r.json === undefined || r.json.changed !== false);
  switch (edit) {
    case "grant_end":
      return ok(await send(s.deps, "PUT", `${wsPath}/plan`, { headers: json, body: JSON.stringify({ plan: "essentials", until: isoDay(s.now() + 20 * DAY) }) }));
    case "grant_forever":
      return ok(await send(s.deps, "PUT", `${wsPath}/plan`, { headers: json, body: JSON.stringify({ plan: "personal", until: null }) }));
    case "take_back":
      return ok(await send(s.deps, "PUT", `${wsPath}/plan`, { headers: json, body: JSON.stringify({ plan: null, until: null }) }));
    case "trial_end":
      return ok(await send(s.deps, "PUT", `${wsPath}/trial-end`, { headers: json, body: JSON.stringify({ ends: isoDay(s.now() + 60 * DAY) }) }));
    case "allowance_set":
      return ok(await send(s.deps, "PATCH", wsPath, { headers: json, body: JSON.stringify({ storage_allowance_bytes: 50_000_000 }) }));
    case "allowance_clear":
      return ok(await send(s.deps, "PATCH", wsPath, { headers: json, body: JSON.stringify({ storage_allowance_bytes: null }) }));
    case "disable":
      return ok(await send(s.deps, "POST", `/api/v1/admin/accounts/${lane.userId}/disable`, { headers: h }));
    case "enable":
      return ok(await send(s.deps, "POST", `/api/v1/admin/accounts/${lane.userId}/enable`, { headers: h }));
    case "subscribe_lapse": {
      // Paid at Stripe and cancelled at once (its notices as the webhook stores them): never while a removal is under way.
      const r = await rowOf(s.deps, lane.ws);
      if (r === null || r.removing === 1) return false;
      const sub = `sub_${lane.n}_${lane.edits.length}`;
      const now = s.now();
      await s.deps.db.run("UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'active', subscription_period_end = ?, subscription_ended_at = NULL WHERE id = ?", [`cus_${lane.n}`, sub, now + 30 * DAY, lane.ws]);
      if (await writable(s.deps, lane.ws, false)) lane.writable.push(now);
      if (await writable(s.deps, lane.ws)) {
        await upload(s.deps, lane.ws);
        lane.uploads.push(now);
      }
      s.at(now + 60_000);
      await s.deps.db.run("UPDATE workspace SET subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [now + 60_000, now + 60_000, lane.ws]);
      s.stripe.subscription(sub, `cus_${lane.n}`, "canceled", { endedAt: Math.floor((now + 60_000) / 1000), periodEnd: Math.floor((now + 60_000) / 1000) });
      return true;
    }
  }
}

type Row = { event: string; at: number; detail: string | null; workspace_id: string | null };

function check(lane: Lane, rows: Row[], end: { row: Awaited<ReturnType<typeof rowOf>>; now: number }): string[] {
  const problems: string[] = [];
  const mine = rows.filter((r) => r.workspace_id === lane.ws);
  const d = (r: Row) => (r.detail === null ? {} : (JSON.parse(r.detail) as Record<string, unknown>));
  const resets = lane.edits.filter((e) => e.accepted && RESETS.has(e.edit)).map((e) => e.at);
  const allEdits = lane.edits.filter((e) => e.accepted).map((e) => e.at);
  const lastBefore = (list: number[], t: number) => Math.max(Number.NEGATIVE_INFINITY, ...list.filter((x) => x < t));
  const warnings = mine.filter((r) => r.event === "billing_warning_sent").map((r) => ({ at: r.at, ...d(r) })) as { at: number; stage: number; kind: string }[];
  const content = warnings.filter((w) => w.kind !== "dormant");
  const dormant = warnings.filter((w) => w.kind === "dormant");
  const removals = mine.filter((r) => r.event === "billing_content_removed").map((r) => r.at);
  const deleted = mine.filter((r) => r.event === "account_deleted").map((r) => r.at);
  // (1)
  for (const at of removals) {
    const since = lastBefore(resets, at);
    const w = content.filter((x) => x.at > since && x.at < at);
    const first = w.find((x) => x.stage === 30);
    const last = [...w].reverse().find((x) => x.stage === 1);
    if (first === undefined || last === undefined || !w.some((x) => x.stage === 7) || at - first.at < 29 * DAY || at - last.at < 20 * 3_600_000) problems.push(`(1) content removed at ${isoDay(at)} without its three warnings after ${since === Number.NEGATIVE_INFINITY ? "the start" : isoDay(since)}`);
  }
  // (2)
  for (const at of deleted) {
    const since = Math.max(lastBefore(resets, at), lastBefore(removals, at));
    const w = dormant.filter((x) => x.at >= since - 730 * DAY && x.at < at && x.at > lastBefore(resets, at));
    const stages = DORMANT_STAGES.every((st) => w.some((x) => x.stage === st));
    const first = w.find((x) => x.stage === 365);
    if (!stages || first === undefined || at - first.at < 364 * DAY) problems.push(`(2) account removed at ${isoDay(at)} without its four dormant warnings`);
  }
  // (3)
  for (const w of content.filter((x) => x.stage === 1)) {
    const removed = removals.some((r) => r >= w.at && r <= w.at + 9 * DAY);
    const between = allEdits.some((t) => t > w.at && t <= w.at + 9 * DAY);
    const tooLate = w.at + 9 * DAY > end.now;
    if (!removed && !between && !tooLate) problems.push(`(3) last warning on ${isoDay(w.at)} with no removal after it`);
  }
  // (4)
  for (let i = 1; i < removals.length; i++) {
    if (!lane.writable.some((t) => t > removals[i - 1]! && t < removals[i]!)) problems.push(`(4) a second content removal on ${isoDay(removals[i]!)} without the workspace writable since ${isoDay(removals[i - 1]!)}`);
  }
  // (5)
  const r = end.row;
  if (r !== null && r.status_user === "active" && r.removing === 0) {
    const s = standingOf(r as BillingRow, end.now);
    const readOnly = r.content_removed_at !== null || s.kind === "trial_over" || s.kind === "ended";
    if (readOnly && r.own_allowance === null && (s.kind === "trial_over" || s.kind === "ended") && anyClockOf(r, false, end.now, false) === null) problems.push(`(5) read-only with nothing to keep it, on no clock at the end`);
  }
  return problems;
}

async function walkState(state: State, depth: number): Promise<{ paths: number; refused: number; problems: string[] }> {
  const s = await site();
  await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id IN (?, ?)", [s.a.workspaceId, s.b.workspaceId]);
  const seqs = sequences(depth);
  const lanes: Lane[] = [];
  for (const [i, seq] of seqs.entries()) {
    const acct = await seedAccount(s.deps, { username: `walk${i}` });
    lanes.push({ seq, ws: acct.workspaceId, userId: acct.userId, email: acct.email, n: i, edits: [], uploads: [], writable: [] });
  }
  const start = await setUp(s, lanes, state);
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  const { billingSweep } = await import("../src/billing-sweep.ts");
  // The edits on days 1, 8 and 15, at noon; the sweep each morning between.
  const editDays = [1, 8, 15];
  let refused = 0;
  let t = at3(start) + DAY;
  const endAt = start + 1_000 * DAY;
  for (let day = 1; t <= endAt; day++) {
    s.at(t);
    await billingSweep(s.deps, sweepOpts);
    const k = editDays.indexOf(day);
    if (k !== -1) {
      s.at(t + 9 * 3_600_000);
      for (const lane of lanes) {
        const edit = lane.seq[k];
        if (edit === undefined) continue;
        const accepted = await apply(s, h, lane, edit);
        if (!accepted) refused += 1;
        lane.edits.push({ at: s.now(), edit, accepted });
        if (await writable(s.deps, lane.ws, false)) lane.writable.push(s.now());
        if (await writable(s.deps, lane.ws)) {
          await upload(s.deps, lane.ws);
          lane.uploads.push(s.now());
        }
        s.at(t + 9 * 3_600_000);
      }
    }
    // Daily for 200 days, then every 5 days: late sweeps only move a removal later.
    t += day < 200 ? DAY : 5 * DAY;
  }
  const rows = await s.deps.db.all<Row>("SELECT event, at, detail, workspace_id FROM audit WHERE event IN ('billing_warning_sent', 'billing_content_removed', 'account_deleted') ORDER BY at, id");
  const problems: string[] = [];
  for (const lane of lanes) {
    for (const p of check(lane, rows, { row: await rowOf(s.deps, lane.ws), now: s.now() })) problems.push(`${state} [${lane.seq.join(", ")}]: ${p}`);
  }
  return { paths: lanes.length, refused, problems };
}

describe("every order of the admin's edits keeps the removal clocks' promises (rework round 3, E5)", () => {
  for (const state of STATES) {
    it(`${state}: sequences of 1 to ${DEPTH} edits`, { timeout: 3_600_000 }, async () => {
      const r = await walkState(state, DEPTH);
      console.log(`walk ${state}: ${r.paths} paths, ${r.refused} edits refused, ${r.problems.length} problems`);
      for (const p of r.problems.slice(0, 40)) console.log("PROBLEM " + p);
      expect(r.problems.slice(0, 40)).toEqual([]);
    });
  }
});
