// The order walk's shared code (0.1.119: split into test/billing-order-walk-1.test.ts to -8.test.ts, each walking the
// states STATE_GROUPS gives it, so together the same paths as the one file before). Every order of the admin's edits against the removal clocks (rework round 3 E5, round 4 G2, round 5 J3, round 7 P2).
// Nineteen starting states, each held by many workspaces of one site, one workspace per sequence of one, two
// or three edits from ten (the admin's edits and two of the customer's: a payment and a cancel, a payment
// that failed), each sequence twice: its edits a week apart, and with long gaps (60 and 120 days). After
// each edit that leaves the workspace writable the customer uploads; then the sweep runs daily for 200
// days, then every 5 days to day 1000. The regular run walks the sequences of one and two; WALK_DEPTH=3
// all three. Each state is walked again (sequences of one and two) with gaps between sweeps of 13, 14 and
// 15 days (a sweep on day 10, the next G days later, and so on every 30 days of the daily part), around the
// 14 days after which a cycle is stale (round 5, J3e). Invariants checked for every workspace:
// (1) a content removal follows three warnings (30, 7 and 1 days) that all name one removal day, not after
//     the removal, sent after the last accepted edit (disable and enable too: someone who could not sign in
//     or download gets a full cycle), the first at least 29 days and the last at least 20 hours before it;
// (2) an account removal follows four dormant warnings that all name one removal day, sent after the
//     content's removal and after the last accepted edit that took the account off a clock or that it
//     could not act during (disable, enable, any edit that changed or ended its clock: round 5, J1 and J3a),
//     the first at least 364 days and the last at least 6 days and 20 hours before it;
// (3) every last (1-day) warning of the content is followed by its removal by the third sweep after it,
//     unless an edit that changed the workspace's clock (its removal day, or whether it is on one) or the
//     sweep's restart of a stale cycle came between;
// (4) no second content removal without the workspace having been writable in between;
// (5) at the end, by case, none skipped: an account gone needs nothing; a disabled account is kept off the
//     clock by design (the sweep's "kept, not on the clock"), so no warning, removal or account removal came
//     after it was last disabled; a removal still under way at the end is a problem; an allowance set by
//     hand makes the workspace usable whatever its subscription's state (exempt, or subscribed when live) and
//     on no clock (round 6, M6: the J4 exclusion is gone); any other workspace left read-only (trial over, or
//     ended) is on a clock: nothing is immortal;
// (7) no admin edit is accepted while a removal of the workspace is under way (round 6, M5d);
// (8) every warning mail names the removal day its record names, and a trial's mail that names the trial's end
//     names the end stored when it went (round 6, M3), in the right tense for when it went, and says the links
//     stop working only while they are still up (round 7, P2);
// (9) no removal before its policy's earliest moment, with hand-written constants: a trial's content not before
//     the day after the stored trial end, an ended one's not before 90 days after the stored end, an account not
//     before 730 days after its content's removal (round 7, P2).
// Not walked here, each covered by its own tests: an admin's undo of the sweep's removal, an admin's delete,
// --clear-claim, an address change, a shared workspace, a live subscription with an allowance that later lapses,
// a free plan ending earlier than it was given for, billing switched off and on, and notices stored through the
// real webhook (the walk writes the subscription's state directly).
// (6) at the end, no active account is on a clock whose removal day passed more than 60 days ago, the
//     allowance cases included.
// Every edit is accepted at least once from each starting state, except those NEVER_ACCEPTED names with
// the reason (round 5, J3b). Switching billing off and on is the whole site's setting, not one
// workspace's: it is not walked here (test/billing-stale-cycle.test.ts has it). Fake Stripe and the fake
// mailer only.
import { describe, expect, it } from "vitest";
import { seedAccount } from "#harness";
import { DAY, billingColumnsSql, standingOf, trialEndOf, trialEndToo, type BillingRow } from "../src/billing-rules.ts";
import { auditStatement } from "../src/audit.ts";
import type { Deps } from "../src/ports.ts";
import { DORMANT_MS, DORMANT_STAGES, anyClockOf, contentRemovedOf, removalDayOf, type ClockRow } from "../src/removal-rules.ts";
import { EXPORT_RUNNING_BUCKET, workspaceKey } from "../src/rate.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { T0, site, type Site } from "./removal-world.ts";

export const EDITS = ["grant_end", "grant_forever", "take_back", "trial_end", "allowance_set", "allowance_clear", "disable", "enable", "subscribe_lapse", "payment_failed"] as const;
type Edit = (typeof EDITS)[number];
export const STATES = ["on_trial", "trial_30_sent", "trial_30_7_sent", "trial_over_links_up", "links_down", "warned_held", "removed_1d", "removed_729d", "ended_present", "ended_30_7_sent", "ended_removed", "grant_ended_30_7_sent", "exempt_allowance", "dormant_started", "dormant_due_soon", "incomplete_expired", "incomplete_allowance", "paused_allowance", "content_removing"] as const;
export type State = (typeof STATES)[number];

// Sequences of up to two edits in the regular run on both targets; all three with WALK_DEPTH=3 (Node).
export const DEPTH = Number((typeof process !== "undefined" && process.env?.WALK_DEPTH) || 2);
/** The days after the start the first, second and third edit land on: a week apart, or with long gaps. */
export const SCHEDULES = { week: [1, 8, 15], long: [1, 61, 181] } as const;
type Schedule = keyof typeof SCHEDULES;
const HEX = "a".repeat(64);

export function sequences(depth: number): Edit[][] {
  const out: Edit[][] = [];
  const walk = (prefix: Edit[]) => {
    if (prefix.length > 0) out.push(prefix);
    if (prefix.length === depth) return;
    for (const e of EDITS) walk([...prefix, e]);
  };
  walk([]);
  return out;
}

type Lane = { seq: Edit[]; schedule: Schedule; ws: string; userId: string; email: string; n: number; edits: { at: number; edit: Edit; accepted: boolean; clockChanged: boolean; offOrHeld: boolean; removing: boolean }[]; uploads: number[]; writable: number[]; trialEnds: Snapshot[] };
/** What the walk notes of a lane's stored ends, at the start and after each edit (round 6 M3, round 7 P2). */
type Snapshot = { at: number; end: number | null; status: string | null; subEnd: number | null; grantEnd: number | null; granted: boolean };

/** Where the workspace stands on the clocks: its removal day (or none), and whether its account is kept off them. */
async function clockKey(deps: Deps, ws: string): Promise<string> {
  const r = await rowOf(deps, ws);
  if (r === null) return "gone";
  const clock = anyClockOf(r, false, deps.now(), false);
  return `${r.status_user}:${r.removing}:${clock === null ? "none" : `${clock.kind}:${clock.removalDay}`}`;
}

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

async function warnedOnTime(s: Site, lane: Lane, removalAt: number, stages: readonly number[] = [30, 7, 1]) {
  const sha = await emailSha256(lane.email);
  for (const stage of stages) {
    const sent = removalAt - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [lane.ws, removalAt, stage, sha, sent, sent, removalAt]);
    const st = auditStatement({ ...s.deps, now: () => sent }, { event: "billing_warning_sent", workspaceId: lane.ws, subject: lane.userId, detail: { stage, kind: "trial", named: removalAt } });
    await s.deps.db.run(st.sql, st.params);
  }
}

async function dormantWarnedOnTime(s: Site, lane: Lane, removalAt: number, stages: readonly number[] = DORMANT_STAGES) {
  const sha = await emailSha256(lane.email);
  for (const stage of stages) {
    const sent = removalAt - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [lane.ws, removalAt, stage, sha, sent, sent, removalAt]);
    const st = auditStatement({ ...s.deps, now: () => sent }, { event: "billing_warning_sent", workspaceId: lane.ws, subject: lane.userId, detail: { stage, kind: "dormant", named: removalAt } });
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
    case "trial_30_sent": {
      const day = removalDayOf(TRIAL_END);
      await each((l) => warnedOnTime(s, l, day, [30]));
      s.at(day - 25 * DAY + 9 * 3_600_000);
      return s.now();
    }
    case "trial_30_7_sent": {
      const day = removalDayOf(TRIAL_END);
      await each((l) => warnedOnTime(s, l, day, [30, 7]));
      s.at(day - 6 * DAY + 9 * 3_600_000);
      return s.now();
    }
    case "ended_30_7_sent": {
      const endedAt = T0 + 20 * DAY;
      await each(async (l) => {
        await s.deps.db.run("UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [`cus_${l.n}`, `sub_${l.n}`, endedAt, endedAt, l.ws]);
        s.stripe.subscription(`sub_${l.n}`, `cus_${l.n}`, "canceled", { endedAt: Math.floor(endedAt / 1000), periodEnd: Math.floor(endedAt / 1000) });
      });
      const day = removalDayOf(endedAt + 90 * DAY);
      await each((l) => warnedOnTime(s, l, day, [30, 7]));
      s.at(day - 6 * DAY + 9 * 3_600_000);
      return s.now();
    }
    case "grant_ended_30_7_sent": {
      // A free plan that ended after the trial: the ended clock from its end, two of its warnings sent.
      const until = TRIAL_END + 10 * DAY;
      await each(async (l) => void (await s.deps.db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = ?, granted_at = ? WHERE id = ?", [until, T0, l.ws])));
      const day = removalDayOf(until + 90 * DAY);
      await each((l) => warnedOnTime(s, l, day, [30, 7]));
      s.at(day - 6 * DAY + 9 * 3_600_000);
      return s.now();
    }
    case "incomplete_expired":
      // A first payment that never went through, the trial over (G4).
      await each(async (l) => {
        await s.deps.db.run("UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'incomplete_expired' WHERE id = ?", [`cus_${l.n}`, `sub_${l.n}`, l.ws]);
        // Stripe has it too, as it would: final, nothing to cancel before a removal.
        s.stripe.subscription(`sub_${l.n}`, `cus_${l.n}`, "incomplete_expired", { periodEnd: Math.floor((T0 + 5 * DAY) / 1000) });
      });
      s.at(TRIAL_END + 20 * DAY);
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
    case "dormant_started":
    case "dormant_due_soon": {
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
      if (state === "dormant_due_soon") {
        // Ten days before the account's removal day: three of its four warnings sent, the 7-day one still to come,
        // so the walk's first edits land before the removal starts (round 6, M5d).
        await each((l) => dormantWarnedOnTime(s, l, accountDay, [365, 183, 30]));
        s.at(accountDay - 10 * DAY + 9 * 3_600_000);
        return s.now();
      }
      await each((l) => dormantWarnedOnTime(s, l, accountDay));
      if (state === "removed_729d") {
        s.at(mark + 729 * DAY + 9 * 3_600_000);
        return s.now();
      }
      // The dormant removal starts on its day and is held by an export on its next pass, and the walk holds it
      // through the week's edit days (HELD_THROUGH), so those edits land while it is under way (round 6, M5d).
      s.at(accountDay + 3 * 3_600_000);
      // The start's own check of each workspace finds no export; every later look (its passes) finds one.
      const looked = new Set<string>();
      await billingSweep(s.deps, { ...sweepOpts, exportInProgress: async (_d, ws) => looked.has(ws) || (looked.add(ws), false) });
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
    case "incomplete_allowance":
    case "paused_allowance": {
      // A subscription incomplete or paused, with an allowance set by hand, the trial over (round 7, P2; M6: usable).
      const status = state === "incomplete_allowance" ? "incomplete" : "paused";
      await each(async (l) => {
        await s.deps.db.run("UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ?, subscription_period_end = ?, storage_allowance_bytes = 50000000 WHERE id = ?", [`cus_${l.n}`, `sub_${l.n}`, status, T0 + 30 * DAY, l.ws]);
        // Stripe resolves an incomplete first payment within a day (incomplete_expired), as the sweep's own check expects;
        // the stored status stays incomplete (its notice not stored). A paused one stays paused.
        s.stripe.subscription(`sub_${l.n}`, `cus_${l.n}`, status === "incomplete" ? "incomplete_expired" : status, { periodEnd: Math.floor((T0 + 30 * DAY) / 1000) });
      });
      s.at(TRIAL_END + 20 * DAY);
      return s.now();
    }
    case "content_removing": {
      // A content removal started on its day and held by an export through the week's edit days (CONTENT_HELD_THROUGH),
      // so the admin's edits, a disable among them, land while it is under way (round 7, P2).
      const day = removalDayOf(TRIAL_END);
      await each((l) => warnedOnTime(s, l, day));
      s.at(day + 3 * 3_600_000);
      const looked = new Set<string>();
      await billingSweep(s.deps, { ...sweepOpts, exportInProgress: async (_d, ws) => looked.has(ws) || (looked.add(ws), false) });
      s.at(day + 9 * 3_600_000);
      return s.now();
    }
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
    case "enable": {
      // An edit only when it changed the account (enabling an active account answers 204 and changes nothing), or was
      // recorded: an admin's disable during a removal keeps the account disabled after it (round 7, P2).
      const was = (await rowOf(s.deps, lane.ws))?.status_user ?? null;
      const rowsOf = async () => (await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit WHERE event = ? AND subject = ? AND user_id = ?", [edit === "disable" ? "account_disabled" : "account_enabled", lane.userId, s.admin.userId]))!.n;
      const before = await rowsOf();
      const r = await send(s.deps, "POST", `/api/v1/admin/accounts/${lane.userId}/${edit}`, { headers: h });
      return ok(r) && ((await rowOf(s.deps, lane.ws))?.status_user !== was || (await rowsOf()) > before);
    }
    case "subscribe_lapse":
    case "payment_failed": {
      // Paid at Stripe and cancelled at once, or its next payment failed (unpaid), as the webhook stores the
      // notices: never while a removal is under way.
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
      if (edit === "subscribe_lapse") {
        await s.deps.db.run("UPDATE workspace SET subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [now + 60_000, now + 60_000, lane.ws]);
        s.stripe.subscription(sub, `cus_${lane.n}`, "canceled", { endedAt: Math.floor((now + 60_000) / 1000), periodEnd: Math.floor((now + 60_000) / 1000) });
      } else {
        await s.deps.db.run("UPDATE workspace SET subscription_status = 'unpaid', subscription_period_end = ?, subscription_ended_at = NULL WHERE id = ?", [now + 60_000, lane.ws]);
        s.stripe.subscription(sub, `cus_${lane.n}`, "unpaid", { periodEnd: Math.floor((now + 60_000) / 1000) });
      }
      return true;
    }
  }
}

type Row = { event: string; at: number; detail: string | null; workspace_id: string | null };
type Warning = { at: number; stage: number; kind: string; named: unknown };

/**
 * True when `w` holds a full cycle before `at` (round 5, J3c; round 6, M5): the last warning of the last stage and,
 * before it, the latest of each earlier stage, all naming one removal day, not after `at`, the first and last sent on
 * time. The one exception is the sweep's own rule for a warning sent late (sweeps days apart): it names a later day,
 * so a day named may move later, never sooner, and only on a warning sent too late for the day named before it.
 * Each picked warning names a day at least its stage's days after the start of the UTC day it was sent (M5a); and
 * every warning in `w`, picked or not, names a day not after `at` (M5c).
 */
function fullCycle(w: Warning[], stages: readonly number[], at: number, firstAtLeast: number, lastAtLeast: number): boolean {
  if (w.some((x) => typeof x.named !== "number" || x.named > at)) return false;
  const picked: Warning[] = [];
  let before = Number.POSITIVE_INFINITY;
  for (let i = stages.length - 1; i >= 0; i--) {
    const x = [...w].reverse().find((y) => y.stage === stages[i] && y.at < before);
    if (x === undefined) return false;
    if ((x.named as number) < Math.floor(x.at / DAY) * DAY + stages[i]! * DAY) return false;
    picked.unshift(x);
    before = x.at;
  }
  for (let i = 1; i < picked.length; i++) {
    const was = picked[i - 1]!.named as number;
    const now = picked[i]!.named as number;
    if (now < was) return false;
    if (now > was && picked[i]!.at <= was - stages[i]! * DAY + 3 * 3_600_000) return false;
  }
  const last = picked[picked.length - 1]!;
  return at - picked[0]!.at >= firstAtLeast && at - last.at >= lastAtLeast;
}

/** How many removals a lane's cycles reached with every warning naming the same day, and how many with a day moved later by a late warning. */
const namedDays = { content_one_day: 0, content_moved_later: 0, dormant_one_day: 0, dormant_moved_later: 0 };
function countNamed(clock: "content" | "dormant", w: Warning[], stages: readonly number[], at: number) {
  const of = stages.map((st) => [...w].reverse().find((y) => y.stage === st && y.at < at));
  namedDays[`${clock}_${of.every((x) => x !== undefined && x.named === of[0]!.named) ? "one_day" : "moved_later"}`] += 1;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** A day as fullDate writes it ("11 February 2027") to its UTC midnight, or null. */
function dayIn(text: string): number | null {
  const m = /^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(text);
  return m === null || !MONTHS.includes(m[2]!) ? null : Date.UTC(Number(m[3]), MONTHS.indexOf(m[2]!), Number(m[1]));
}

/**
 * (8) Every warning mail states true days (round 6, M3): the removal day it names is the day its record names, and a
 * trial's mail that names the trial's end names the end stored when it went. Mails and their records pair in order.
 */
function mailTruth(lane: Lane, rows: Row[], mails: { subject: string; text: string }[]): string[] {
  const problems: string[] = [];
  // The records the setup wrote for warnings "sent" before the walk have no mail: only the walk's own are paired.
  const sent = rows.filter((r) => r.workspace_id === lane.ws && r.event === "billing_warning_sent" && r.at >= lane.trialEnds[0]!.at);
  if (sent.length !== mails.length) return [`(8) ${mails.length} warning mails for ${sent.length} records`];
  for (const [i, r] of sent.entries()) {
    const d = JSON.parse(r.detail!) as { stage: number; kind: string; named: number };
    const first = mails[i]!.text.split("\n")[0]!;
    const end = [...lane.trialEnds].reverse().find((t) => t.at <= r.at)?.end ?? null;
    const endDay = end === null ? null : Math.floor(end / DAY) * DAY;
    let removal: number | null = null;
    let trialEnd: number | null = null;
    let m: RegExpExecArray | null;
    if ((m = /^Your trial ends on (.+)\. If you haven't subscribed by then/.exec(first)) !== null) {
      trialEnd = dayIn(m[1]!);
      removal = trialEnd === null ? null : trialEnd + DAY;
    } else if ((m = /^Your trial end(?:s|ed) on (.+)\. On (.+) your tours/.exec(first)) !== null) {
      trialEnd = dayIn(m[1]!);
      removal = dayIn(m[2]!);
    } else if ((m = /On (\d{1,2} [A-Z][a-z]+ \d{4}) your (?:tours|account)/.exec(mails[i]!.text)) !== null) removal = dayIn(m[1]!);
    else if ((m = /Tomorrow, (.+?), your tours/.exec(first)) !== null) removal = dayIn(m[1]!);
    if (removal !== d.named) problems.push(`(8) the ${d.kind} ${d.stage}-day mail of ${isoDay(r.at)} names ${removal === null ? "no day" : isoDay(removal)}, its record ${isoDay(d.named)}`);
    // The tense against the time it went (round 7, P2): "ends" while the stored end is ahead, "ended" once past.
    if (end !== null && /^Your trial ends on /.test(first) && r.at > end) problems.push(`(8) the ${d.stage}-day mail of ${isoDay(r.at)} says the trial ends, past its end ${isoDay(end)}`);
    if (end !== null && /^Your trial ended on /.test(first) && r.at <= end) problems.push(`(8) the ${d.stage}-day mail of ${isoDay(r.at)} says the trial ended, before its end ${isoDay(end)}`);
    // The links' clause only while the links are still up when it goes: a trial's come down at its end.
    if (/the links to them stop working/.test(mails[i]!.text) && (end === null || r.at > end)) problems.push(`(8) the ${d.stage}-day mail of ${isoDay(r.at)} says the links stop working, after the trial's end`);
    if (trialEnd !== null && trialEnd !== endDay) problems.push(`(8) the ${d.stage}-day mail of ${isoDay(r.at)} names the trial's end ${isoDay(trialEnd)}, stored ${endDay === null ? "none" : isoDay(endDay)}`);
  }
  return problems;
}

/** Hand-written here, not read from src (round 7, P2): a day, the ended clock's 90 days, the dormant account's 730. */
const ONE_DAY_MS = 86_400_000;
const ENDED_DAYS = 90;
const DORMANT_DAYS = 730;

/**
 * (9) No removal before its policy's earliest moment, from the ends stored when it happened: a trial's content not
 * before the day after the stored trial end; an ended subscription's, or a free plan's that ended after the trial, not
 * before 90 days after that end; an account not before 730 days after its content's removal (round 7, P2).
 */
function notTooSoon(lane: Lane, rows: Row[]): string[] {
  const problems: string[] = [];
  const mine = rows.filter((r) => r.workspace_id === lane.ws);
  const removals = mine.filter((r) => r.event === "billing_content_removed").map((r) => r.at);
  for (const at of removals) {
    const snap = [...lane.trialEnds].reverse().find((t) => t.at <= at);
    if (snap === undefined || snap.end === null) continue;
    const lapsed = snap.status === "canceled" || snap.status === "unpaid";
    let earliest = Math.floor(snap.end / ONE_DAY_MS) * ONE_DAY_MS + ONE_DAY_MS;
    if (lapsed && snap.subEnd !== null) earliest = Math.max(earliest, snap.subEnd + ENDED_DAYS * ONE_DAY_MS);
    if (snap.granted && snap.grantEnd !== null && snap.grantEnd > snap.end) earliest = Math.max(earliest, snap.grantEnd + ENDED_DAYS * ONE_DAY_MS);
    if (at < earliest) problems.push(`(9) content removed at ${isoDay(at)}, before ${isoDay(earliest)}`);
  }
  for (const at of mine.filter((r) => r.event === "account_deleted").map((r) => r.at)) {
    const mark = Math.max(Number.NEGATIVE_INFINITY, ...removals.filter((x) => x < at));
    if (mark !== Number.NEGATIVE_INFINITY && at < mark + DORMANT_DAYS * ONE_DAY_MS) problems.push(`(9) account removed at ${isoDay(at)}, less than 730 days after its content on ${isoDay(mark)}`);
  }
  return problems;
}

/** What the end of one lane was, for the report. */
type EndCase = "gone" | "disabled" | "removing" | "allowance" | "checked";

function check(lane: Lane, rows: Row[], end: { row: Awaited<ReturnType<typeof rowOf>>; now: number }, sweeps: number[]): { problems: string[]; endCase: EndCase } {
  const problems: string[] = [];
  const mine = rows.filter((r) => r.workspace_id === lane.ws);
  const d = (r: Row) => (r.detail === null ? {} : (JSON.parse(r.detail) as Record<string, unknown>));
  // An admin's disable during a removal does not stop it (round 7, P2): that removal finishing is its own cycle's, so
  // such a disable is no boundary for (1).
  const accepted = lane.edits.filter((e) => e.accepted && !e.removing).map((e) => e.at);
  const clockEdits = lane.edits.filter((e) => e.accepted && e.clockChanged).map((e) => e.at);
  const offOrHeld = lane.edits.filter((e) => e.offOrHeld).map((e) => e.at);
  const lastBefore = (list: number[], t: number) => Math.max(Number.NEGATIVE_INFINITY, ...list.filter((x) => x < t));
  const warnings = mine.filter((r) => r.event === "billing_warning_sent").map((r) => ({ at: r.at, ...d(r) })) as Warning[];
  const content = warnings.filter((w) => w.kind !== "dormant");
  const dormant = warnings.filter((w) => w.kind === "dormant");
  const removals = mine.filter((r) => r.event === "billing_content_removed").map((r) => r.at);
  const deleted = mine.filter((r) => r.event === "account_deleted").map((r) => r.at);
  const restarts = mine.filter((r) => r.event === "warning_cycle_restarted").map((r) => r.at);
  // A restart of a stale cycle is a boundary like an accepted edit (round 6, M5b): an old cycle's warning never counts for a fresh one.
  // The fresh cycle's first warning can go in the same run, at the same millisecond: the boundary is just before the restart.
  const restartsOf = (clock: "content" | "dormant") => mine.filter((r) => r.event === "warning_cycle_restarted" && d(r).clock === clock).map((r) => r.at - 1);
  const day = (t: number) => (t === Number.NEGATIVE_INFINITY ? "the start" : isoDay(t));
  // (1)
  for (const at of removals) {
    const since = Math.max(lastBefore(accepted, at), lastBefore(restartsOf("content"), at));
    const w = content.filter((x) => x.at > since && x.at < at);
    if (!fullCycle(w, [30, 7, 1], at, 29 * DAY, 20 * 3_600_000)) problems.push(`(1) content removed at ${isoDay(at)} without three warnings naming one day after ${day(since)}`);
    else countNamed("content", w, [30, 7, 1], at);
  }
  // (2)
  for (const at of deleted) {
    const since = Math.max(lastBefore(removals, at), lastBefore(offOrHeld, at), lastBefore(restartsOf("dormant"), at));
    const w = dormant.filter((x) => x.at > since && x.at < at);
    if (!fullCycle(w, DORMANT_STAGES, at, 364 * DAY, 7 * DAY - 4 * 3_600_000)) problems.push(`(2) account removed at ${isoDay(at)} without four dormant warnings naming one day after ${day(since)}`);
    else countNamed("dormant", w, DORMANT_STAGES, at);
  }
  // (3)
  for (const w of content.filter((x) => x.stage === 1)) {
    const by = sweeps.filter((t) => t > w.at)[2];
    if (by === undefined) continue;
    const removed = removals.some((r) => r >= w.at && r <= by);
    const changed = clockEdits.some((t) => t > w.at && t <= by);
    const restarted = restarts.some((t) => t > w.at && t <= by);
    // A removal started in time and then held (an export still streaming) is no broken promise: it waits, removing nothing.
    const started = mine.some((r) => r.event === "billing_removal_started" && r.at >= w.at && r.at <= by);
    if (!removed && !changed && !restarted && !started) problems.push(`(3) last warning on ${isoDay(w.at)} with no removal by the third sweep after it, no edit that changed the clock and no restart`);
  }
  // (7) No admin edit is accepted while a removal is under way (round 6, M5d): each answers 409.
  // An admin's disable is the one exception: allowed during a removal, it keeps the account disabled after it.
  for (const e of lane.edits) if (e.removing && e.accepted && e.edit !== "disable") problems.push(`(7) ${e.edit} accepted on ${isoDay(e.at)} while a removal was under way`);
  // (4)
  for (let i = 1; i < removals.length; i++) {
    if (!lane.writable.some((t) => t > removals[i - 1]! && t < removals[i]!)) problems.push(`(4) a second content removal on ${isoDay(removals[i]!)} without the workspace writable since ${isoDay(removals[i - 1]!)}`);
  }
  // (5) and (6), every case named.
  const r = end.row;
  let endCase: EndCase = "checked";
  if (r === null) endCase = "gone";
  else if (r.status_user !== "active") {
    endCase = "disabled";
    const disables = lane.edits.filter((e) => e.accepted && e.edit === "disable");
    const last = disables[disables.length - 1];
    const since = last?.at ?? Number.NEGATIVE_INFINITY;
    // Disabled during a removal: that removal finishes, and nothing more is sent or removed after it.
    const finishing = last?.removing === true;
    if (since === Number.NEGATIVE_INFINITY) problems.push(`(5) not active at the end, never disabled`);
    else if (warnings.some((w) => w.at > since) || (!finishing && removals.some((t) => t > since)) || deleted.some((t) => t > since)) problems.push(`(5) a warning or removal after the account was disabled on ${isoDay(since)}`);
  } else if (r.removing === 1) {
    endCase = "removing";
    problems.push(`(5) a removal still under way at the end`);
  } else {
    const s = standingOf(r as BillingRow, end.now);
    const clock = anyClockOf(r, false, end.now, false);
    const readOnly = s.kind === "trial_over" || s.kind === "ended";
    if (r.own_allowance !== null) {
      // An allowance set by hand makes the workspace usable whatever its subscription's state, and keeps it off every
      // clock (round 6, M6: no exclusion any more); a live subscription is that.
      endCase = "allowance";
      if ((s.kind !== "exempt" && s.kind !== "subscribed") || clock !== null) problems.push(`(5) an allowance set by hand, yet ${s.kind}${clock === null ? "" : `, on the ${clock.kind} clock`}`);
    } else if (readOnly && clock === null) problems.push(`(5) read-only with nothing to keep it, on no clock at the end`);
    if (clock !== null && clock.removalDay < end.now - 60 * DAY) problems.push(`(6) on the ${clock.kind} clock whose removal day ${isoDay(clock.removalDay)} passed more than 60 days before the end`);
  }
  return { problems, endCase };
}

/** dormant_started: its removal is held by an export through this day of the walk, past the week schedule's edits (round 6, M5d). */
const HELD_THROUGH = 16;

/** The day a sweep runs on: every day, except with a gap of G days (round 5, J3e) a sweep on day 10, the next G days later, every 30 days of the daily part. */
function sweepsOn(day: number, gap: number): boolean {
  if (gap === 0 || day < 10 || day >= 200) return true;
  const k = (day - 10) % 30;
  return k === 0 || k >= gap;
}

async function walkState(state: State, depth: number, gap = 0): Promise<{ paths: number; refused: number; problems: string[]; acceptedEdits: Set<Edit>; ends: Record<EndCase, number>; whileRemoving: number }> {
  for (const k of Object.keys(namedDays) as (keyof typeof namedDays)[]) namedDays[k] = 0;
  const s = await site();
  await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id IN (?, ?)", [s.a.workspaceId, s.b.workspaceId]);
  const seqs = sequences(depth);
  const lanes: Lane[] = [];
  let i = 0;
  for (const schedule of Object.keys(SCHEDULES) as Schedule[]) {
    for (const seq of seqs) {
      // A schedule matters only from the second edit on: a single edit walks once.
      if (schedule === "long" && seq.length === 1) continue;
      const acct = await seedAccount(s.deps, { username: `walk${i}` });
      lanes.push({ seq, schedule, ws: acct.workspaceId, userId: acct.userId, email: acct.email, n: i, edits: [], uploads: [], writable: [], trialEnds: [] });
      i += 1;
    }
  }
  const start = await setUp(s, lanes, state);
  // The stored trial end of each lane, from the start and after each edit, for the mails' truth (round 6, M3).
  const noteTrialEnd = async (lane: Lane) => {
    const r = (await rowOf(s.deps, lane.ws)) as (BillingRow & { granted_plan?: string | null; granted_until?: number | null }) | null;
    lane.trialEnds.push({
      at: s.now(),
      end: r === null ? null : trialEndOf(r),
      status: r?.status ?? null,
      subEnd: r === null ? null : (r.ended_at ?? r.cancel_at ?? r.period_end ?? null),
      grantEnd: typeof r?.granted_until === "number" ? r.granted_until : null,
      granted: typeof r?.granted_plan === "string",
    });
  };
  for (const lane of lanes) await noteTrialEnd(lane);
  let h = (await sessionOf(s.deps, s.admin.userId)).headers;
  const { billingSweep } = await import("../src/billing-sweep.ts");
  // Each lane's edits on its schedule's days, at noon; the sweep each morning between.
  let refused = 0;
  let t = at3(start) + DAY;
  const endAt = start + 1_000 * DAY;
  const sweeps: number[] = [];
  for (let day = 1; t <= endAt; day++) {
    s.at(t);
    if (sweepsOn(day, gap)) {
      // A content removal's export hold lasts a day unless the download is still streaming (src/export.ts): each lane's
      // running marker (count 2, its bucket) is written fresh before each sweep of the held days.
      if (state === "content_removing" && day <= HELD_THROUGH) {
        for (const lane of lanes) await s.deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, 2) ON CONFLICT DO NOTHING", [EXPORT_RUNNING_BUCKET, await workspaceKey(lane.ws), s.now()]);
      }
      await billingSweep(s.deps, (state === "dormant_started" || state === "content_removing") && day <= HELD_THROUGH ? { ...sweepOpts, exportInProgress: async () => true } : sweepOpts);
      sweeps.push(t);
    }
    if (lanes.some((l) => (SCHEDULES[l.schedule] as readonly number[]).includes(day))) {
      s.at(t + 9 * 3_600_000);
      // A fresh admin session each edit day: one idle more than 30 days ends, as it does for a person (round 7, P2).
      h = (await sessionOf(s.deps, s.admin.userId)).headers;
      for (const lane of lanes) {
        const k = (SCHEDULES[lane.schedule] as readonly number[]).indexOf(day);
        const edit = k === -1 ? undefined : lane.seq[k];
        if (edit === undefined) continue;
        const before = await clockKey(s.deps, lane.ws);
        const removing = (await rowOf(s.deps, lane.ws))?.removing === 1;
        const accepted = await apply(s, h, lane, edit);
        if (!accepted) refused += 1;
        const after = await clockKey(s.deps, lane.ws);
        // Off a clock, or held: an edit that ended or moved the clock it was on, or one it could not act during (J1).
        const clockPart = (k: string) => k.split(":").slice(2).join(":");
        const offOrHeld = accepted && (edit === "disable" || edit === "enable" || (clockPart(before) !== "none" && clockPart(before) !== clockPart(after)));
        lane.edits.push({ at: s.now(), edit, accepted, clockChanged: accepted && before !== after, offOrHeld, removing });
        await noteTrialEnd(lane);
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
  const rows = await s.deps.db.all<Row>("SELECT event, at, detail, workspace_id FROM audit WHERE event IN ('billing_warning_sent', 'billing_content_removed', 'account_deleted', 'warning_cycle_restarted', 'billing_removal_started') ORDER BY at, id");
  const problems: string[] = [];
  const ends: Record<EndCase, number> = { gone: 0, disabled: 0, removing: 0, allowance: 0, checked: 0 };
  for (const lane of lanes) {
    const c = check(lane, rows, { row: await rowOf(s.deps, lane.ws), now: s.now() }, sweeps);
    c.problems.push(...mailTruth(lane, rows, s.mail.sent.filter((m) => m.to === lane.email)), ...notTooSoon(lane, rows));
    ends[c.endCase] += 1;
    for (const p of c.problems) problems.push(`${state}${gap === 0 ? "" : ` gap ${gap}`} ${lane.schedule} [${lane.seq.join(", ")}]: ${p}`);
  }
  const acceptedEdits = new Set(lanes.flatMap((l) => l.edits.filter((e) => e.accepted).map((e) => e.edit)));
  const whileRemoving = lanes.reduce((n, l) => n + l.edits.filter((e) => e.removing).length, 0);
  return { paths: lanes.length, refused, problems, acceptedEdits, ends, whileRemoving };
}

/**
 * The edits never accepted from a starting state, with the reason (round 5, J3b). Every other edit must be
 * accepted at least once from it, in some sequence.
 */
const NOT_ON_TRIAL = { trial_end: "the trial is over or a subscription ended, and no edit puts a workspace back on its trial: a trial end answers not_on_trial" };
const REMOVING = "every admin edit answers 409 while the removal is under way (held through the week's edit days), and the long schedule's later edits find the account gone; the customer's payments are not walked during a removal";
const NEVER_ACCEPTED: Partial<Record<State, Partial<Record<Edit, string>>>> = {
  trial_over_links_up: NOT_ON_TRIAL,
  ended_present: NOT_ON_TRIAL,
  ended_30_7_sent: NOT_ON_TRIAL,
  ended_removed: NOT_ON_TRIAL,
  grant_ended_30_7_sent: NOT_ON_TRIAL,
  dormant_started: Object.fromEntries(EDITS.map((e) => [e, REMOVING])),
  paused_allowance: { trial_end: "a paused subscription is on record: a trial end is set only on a workspace with no subscription that counts (not_on_trial)" },
  // In sequences of two only (round 7, P2): a third edit can give what the second then changes.
  ...(DEPTH === 2
    ? {
        incomplete_allowance: { take_back: "the allowance makes it exempt, so a free plan is refused, and in two edits there is never one to take back" },
        content_removing: {
          take_back: "every edit answers 409 while the removal is under way, so after it, in two edits, no free plan was given to take back",
          allowance_clear: "every edit answers 409 while the removal is under way, so after it, in two edits, no allowance was set to clear",
        },
      }
    : {}),
};

/**
 * The states each of the eight files walks: every state exactly once (test/billing-order-walk-groups.test.ts checks it),
 * grouped so the files take about the same time.
 */
export const STATE_GROUPS: readonly (readonly State[])[] = [
  ["on_trial", "trial_30_sent", "trial_30_7_sent"],
  ["trial_over_links_up", "links_down"],
  ["warned_held", "removed_1d"],
  ["removed_729d", "ended_present"],
  ["ended_30_7_sent", "ended_removed"],
  ["grant_ended_30_7_sent", "exempt_allowance", "dormant_due_soon"],
  ["dormant_started", "incomplete_expired", "incomplete_allowance"],
  ["paused_allowance", "content_removing"],
];

/** The gaps between sweeps each state is walked with again, at depth 2 (round 5, J3e). */
export const GAPS = [13, 14, 15] as const;

/**
 * The paths one state's tests walk at `depth` with the gaps: a lane per sequence and schedule (a single edit walks once),
 * at `depth` and again at depth 2 for each gap. Counted from sequences(), as walkState makes its lanes.
 */
export function pathsOfState(depth: number): number {
  const lanes = (d: number) => {
    const seqs = sequences(d);
    return seqs.length + seqs.filter((s) => s.length > 1).length;
  };
  return lanes(depth) + GAPS.length * lanes(2);
}

/** The walk's tests for these states, as the one file had them: the paths each walked are counted and checked. */
export function describeWalk(part: number, states: readonly State[]): void {
  let walked = 0;
  describe(`every order of the admin's edits keeps the removal clocks' promises, part ${part} of ${STATE_GROUPS.length} (rework round 3 E5, round 4 G2, round 5 J3)`, () => {
    for (const state of states) {
      it(`${state}: sequences of 1 to ${DEPTH} edits`, { timeout: 3_600_000 }, async () => {
        const r = await walkState(state, DEPTH);
        walked += r.paths;
        console.log(`walk ${state}: ${r.paths} paths, ${r.refused} edits refused, ${r.problems.length} problems, ends ${JSON.stringify(r.ends)}, ${r.whileRemoving} edits while removing, removals whose warnings named ${JSON.stringify(namedDays)}, never accepted ${JSON.stringify(EDITS.filter((e) => !r.acceptedEdits.has(e)))}`);
        for (const p of r.problems.slice(0, 40)) console.log("PROBLEM " + p);
        expect(r.problems.slice(0, 40)).toEqual([]);
        const never = EDITS.filter((e) => !r.acceptedEdits.has(e));
        expect(never, `never accepted from ${state}`).toEqual(Object.keys(NEVER_ACCEPTED[state] ?? {}));
        // dormant_started walks the edits that land while its removal is under way, each refused (invariant 7).
        if (state === "dormant_started") expect(r.whileRemoving).toBeGreaterThan(0);
      });
      for (const gap of GAPS) {
        it(`${state}: sequences of 1 to 2 edits, sweeps ${gap} days apart`, { timeout: 3_600_000 }, async () => {
          const r = await walkState(state, 2, gap);
          walked += r.paths;
          console.log(`walk ${state} gap ${gap}: ${r.paths} paths, ${r.refused} edits refused, ${r.problems.length} problems, ends ${JSON.stringify(r.ends)}, ${r.whileRemoving} edits while removing, removals whose warnings named ${JSON.stringify(namedDays)}`);
          for (const p of r.problems.slice(0, 40)) console.log("PROBLEM " + p);
          expect(r.problems.slice(0, 40)).toEqual([]);
        });
      }
    }
    // Last: the paths this file walked are the ones its states should give, with none dropped (0.1.119).
    it("walked every path of its states", () => {
      console.log(`walk part ${part}: ${walked} paths`);
      expect(walked).toBe(states.length * pathsOfState(DEPTH));
    });
  });
}
