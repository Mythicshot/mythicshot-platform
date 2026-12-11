// Plan 14 step 3, sandbox fixes rework 5, on both targets: the monitor's run (hourly by default, on the tick of both
// targets) also settles the move down's stale claims, so a claim whose day check never answered is released before
// the day even though the billing sweep runs at most every 6 hours. Only claims; a small cap, oldest first; nothing
// with billing off; no Stripe call when there is none. Fake Stripe only.
import { describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { monitorWithinBudget, runMonitor } from "../src/monitor.ts";
import { DOWN_CLAIMS_PER_RUN, DOWN_CLAIMS_UNREAD, PLAN_CHANGES_UNREAD, billingAddressProblem, settleDownClaims } from "../src/billing.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { jobEndedStatement, jobRanStatement } from "../src/job-runs.ts";
import { DOWN_CLAIMS_SQL } from "../src/plan-change-down-rules.ts";
import type { Deps } from "../src/ports.ts";
import { type Json } from "./bundle.ts";
import { A, DAY, confirm, personal, previewFor, record, site, yearly, type Site } from "./plan-change-world.ts";
import { MIN, essentials, scheduled, undo } from "./plan-change-down-world.ts";

const monitor = (s: { deps: Site["deps"] }) => runMonitor(s.deps, { operatorTo: null, store: "r2", checks: [] });
const stripeCalls = (s: Site) => s.stripe.calls.length;

/** A claim whose day check never answered: the confirmation's preview of the day refused with a 500. */
async function unchecked(s: Site, plan: "monthly" | "yearly" = "monthly", end?: number) {
  await essentials(s, { plan, ...(end === undefined ? {} : { end }) });
  const p = await previewFor(s, "personal");
  expect(p.status, p.text).toBe(200);
  s.stripe.failing.add("/v1/invoices/create_preview");
  expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
}

describe("the monitor's run settles the move down's stale claims", () => {
  it("a stale unchecked claim is settled by the monitor, without the sweep", async () => {
    const s = await site();
    await unchecked(s);
    s.stripe.failing.clear();
    s.tick(6 * MIN);
    await monitor(s);
    expect((await record(s, s.a.workspaceId))!).toMatchObject({ state: "down_scheduled", dayChecked: 1 });
  });

  it("scheduled, decided and move-up records are left alone: no Stripe call", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.tick(6 * MIN);
    let before = stripeCalls(s);
    await monitor(s);
    expect(stripeCalls(s)).toBe(before);
    const t = await site();
    await personal(t);
    yearly(t);
    t.stripe.change = "fails";
    const p = await previewFor(t, "yearly");
    t.stripe.down = true;
    await confirm(t, p.json.token);
    t.stripe.down = false;
    t.tick(6 * MIN);
    before = stripeCalls(t);
    await monitor(t);
    expect(stripeCalls(t)).toBe(before);
  });

  it("no record: no Stripe call; a fresh claim: not touched", async () => {
    const s = await site();
    await essentials(s);
    const before = stripeCalls(s);
    await monitor(s);
    expect(stripeCalls(s)).toBe(before);
    const t = await site();
    await unchecked(t);
    const was = await record(t, t.a.workspaceId);
    await monitor(t);
    expect(await record(t, t.a.workspaceId)).toEqual(was);
  });

  it("billing off: not run", async () => {
    const { deps } = await makeDeps({ siteHost: "tours.example.com" });
    const a = await seedAccount(deps, { username: "alpha" });
    const down = { v: 1, kind: "down", token: "b".repeat(32), state: "down_scheduling", plan_was: "monthly", sub: "sub_A", customer: "cus_A", from: "price_FAKE", to: "price_FAKE_PERSONAL", ends: deps.now() + DAY, amount: 3600, cur: "usd", at: deps.now() - DAY, first: deps.now() - DAY, claimed: deps.now() - DAY };
    await deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), a.workspaceId]);
    await runMonitor(deps, { operatorTo: null, store: "r2", checks: [] });
    const r = await deps.db.first<{ plan_change: string }>("SELECT plan_change FROM workspace WHERE id = ?", [a.workspaceId]);
    expect(JSON.parse(r!.plan_change)).toEqual(down);
  });

  it("a cap per run, the oldest looked-at first", async () => {
    const s = await site();
    const ids: string[] = [];
    for (let i = 0; i < DOWN_CLAIMS_PER_RUN + 1; i++) {
      const w = await seedAccount(s.deps, { username: `work${"abcdefgh"[i]}` });
      ids.push(w.workspaceId);
      const down = { v: 1, kind: "down", token: String(i).repeat(32).slice(0, 32).replace(/[^0-9a-f]/g, "a"), state: "down_scheduling", plan_was: "monthly", sub: A.subscription, customer: A.customer, from: "price_FAKE", to: "price_FAKE_PERSONAL", ends: s.deps.now() + 30 * DAY, amount: 3600, cur: "usd", at: s.deps.now() - DAY, first: s.deps.now() - DAY, claimed: s.deps.now() - DAY, checked: s.deps.now() - DAY + (DOWN_CLAIMS_PER_RUN - i) * MIN };
      await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), w.workspaceId]);
    }
    await monitor(s);
    const states = await Promise.all(ids.map(async (id) => ((await record(s, id)) as Json).state));
    // The first (the newest looked at) is left for the next run; the others are settled (no schedule: failed).
    expect(states).toEqual(["down_scheduling", ...Array(DOWN_CLAIMS_PER_RUN).fill("down_failed")]);
  });

  it("the worst case: a claim made just outside the window, its check never answering, is released before the day by hourly runs", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 3 * 3600 + 60;
    await unchecked(s, "monthly", end);
    for (let i = 0; i < 3; i++) {
      s.tick(60 * MIN);
      if (s.deps.now() >= end * 1000) break;
      await monitor(s);
    }
    expect(s.deps.now()).toBeLessThan(end * 1000);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
  });
});

// ---- Sandbox fixes rework 6 ----

const OPS = "ops@example.test";
const HOUR = 60 * MIN;

/** `n` stale move-down claims on workspaces of their own, oldest looked-at first. */
async function staleClaims(s: Site, n: number, more: Record<string, unknown> = {}): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const w = await seedAccount(s.deps, { username: `claim${"abcdefgh"[i]}` });
    ids.push(w.workspaceId);
    const down = { v: 1, kind: "down", token: "c".repeat(31) + "abcdefgh"[i], state: "down_scheduling", plan_was: "monthly", sub: A.subscription, customer: A.customer, from: "price_FAKE", to: "price_FAKE_PERSONAL", ends: s.deps.now() + 30 * DAY, amount: 3600, cur: "usd", at: s.deps.now() - DAY, first: s.deps.now() - DAY, claimed: s.deps.now() - DAY, checked: s.deps.now() - DAY + i * MIN, ...more };
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), w.workspaceId]);
  }
  return ids;
}

/** An urgent alert due: the billing sweep last ran three days ago (the real timer-jobs check). */
async function alertDue(s: Site) {
  for (const st of [jobRanStatement("billing-sweep", s.deps.now() - 3 * DAY), jobEndedStatement("billing-sweep", s.deps.now() - 3 * DAY)]) await s.deps.db.run(st.sql, st.params);
}

/** A metered run, as on the Worker (SUBREQUEST_BUDGET), with the real checks and the operator's address. */
async function meteredRun(s: Site, deps: Deps = s.deps) {
  return monitorWithinBudget(deps, { operatorTo: OPS, store: "r2" }, () => {});
}

async function monitorOwn(s: Site) {
  const timer = await s.deps.db.first<{ result: string; at: number }>("SELECT result, at FROM monitor_check WHERE name = 'timer-jobs'");
  const job = await s.deps.db.first<{ last_ran_at: number; last_ended_at: number | null }>("SELECT last_ran_at, last_ended_at FROM job_run WHERE job = 'monitor'");
  return { timer, job, mailed: s.mail.sent.some((m) => m.text.startsWith("The billing sweep has not run since")) };
}

describe("rework 6: the claims step runs last, never at the monitor's own cost", () => {
  it("(a) metered, with stale claims Stripe does not answer and an alert due: the alert goes out, the results are stored, the job ends", async () => {
    const s = await site();
    await alertDue(s);
    await staleClaims(s, DOWN_CLAIMS_PER_RUN);
    s.stripe.failing.add(`/v1/subscriptions/${A.subscription}`);
    const { summary, calls } = await meteredRun(s);
    expect(calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(summary.errors).toEqual([]);
    expect(summary.stoppedEarly).toBe(false);
    expect(await monitorOwn(s)).toEqual({ timer: { result: "failed", at: s.deps.now() }, job: { last_ran_at: s.deps.now(), last_ended_at: s.deps.now() }, mailed: true });
  });

  it("(b) the step's database error: its own line, the results stored, the alert sent, the job ended", async () => {
    const s = await site();
    await alertDue(s);
    await staleClaims(s, 2);
    const failing: Deps = { ...s.deps, db: { ...s.deps.db, all: (sql, params) => (sql === DOWN_CLAIMS_SQL ? Promise.reject(new Error("disk I/O error")) : s.deps.db.all(sql, params)) } };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { summary } = await meteredRun(s, failing);
      expect(summary.errors).toEqual([]);
      expect(err.mock.calls.map((c) => c[0])).toContain(DOWN_CLAIMS_UNREAD);
      expect(err.mock.calls.map((c) => c[0])).not.toContain(PLAN_CHANGES_UNREAD);
    } finally {
      err.mockRestore();
    }
    expect(DOWN_CLAIMS_UNREAD).toBe("monitor: the move-down claims could not be read, so none was settled this run.");
    expect(await monitorOwn(s)).toEqual({ timer: { result: "failed", at: s.deps.now() }, job: { last_ran_at: s.deps.now(), last_ended_at: s.deps.now() }, mailed: true });
  });

  it("(b) Stripe unreachable (a hung call ends in the client's timeout, an error): the results stored, the alert sent, the job ended", async () => {
    const s = await site();
    await alertDue(s);
    const ids = await staleClaims(s, 2);
    const was = await record(s, ids[0]!);
    s.stripe.down = true;
    const { summary } = await meteredRun(s);
    s.stripe.down = false;
    expect(summary.errors).toEqual([]);
    expect(await monitorOwn(s)).toEqual({ timer: { result: "failed", at: s.deps.now() }, job: { last_ran_at: s.deps.now(), last_ended_at: s.deps.now() }, mailed: true });
    expect((await record(s, ids[0]!))!.state).toBe(was!.state);
  });

  it("6: the billing sweep paused on the Admin page (jobs started): the step does not run", async () => {
    const s = await site();
    const [id] = await staleClaims(s, 1);
    const was = await record(s, id!);
    await s.deps.db.run("UPDATE job_schedule SET enabled = 0, paused_at = ? WHERE job = 'billing-sweep'", [s.deps.now()]);
    await s.deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?)", [s.deps.now(), s.deps.now()]);
    const before = stripeCalls(s);
    await monitor(s);
    expect(await record(s, id!)).toEqual(was);
    expect(stripeCalls(s)).toBe(before);
    // Unpaused: settled at the next run.
    await s.deps.db.run("UPDATE job_schedule SET enabled = 1, paused_at = NULL WHERE job = 'billing-sweep'");
    s.tick(HOUR);
    await monitor(s);
    expect((await record(s, id!))!.state).toBe("down_failed");
  });

  it("6: billing's address problem (the sweep dropped on the Worker): the step does not run", async () => {
    const s = await site();
    const [id] = await staleClaims(s, 1);
    const was = await record(s, id!);
    const deps = { ...s.deps, config: { ...s.deps.config, siteHost: undefined, hosts: undefined } } as unknown as Deps;
    expect(billingAddressProblem(deps.config)).not.toBeNull();
    const before = stripeCalls(s);
    await runMonitor(deps, { operatorTo: null, store: "r2", checks: [] });
    expect(await record(s, id!)).toEqual(was);
    expect(stripeCalls(s)).toBe(before);
  });

  it("7: a stuck claim is looked at again no more often than every 6 hours", async () => {
    const s = await site();
    const [id] = await staleClaims(s, 1, { stuck: 1, stuckFrom: "unsure", checked: s.deps.now() - HOUR });
    const was = await record(s, id!);
    const before = stripeCalls(s);
    await monitor(s);
    expect(await record(s, id!)).toEqual(was);
    expect(stripeCalls(s)).toBe(before);
    s.tick(4 * HOUR);
    await monitor(s);
    expect(await record(s, id!)).toEqual(was);
    // 6 hours after its last look: looked at again.
    s.tick(HOUR + MIN);
    await monitor(s);
    expect(stripeCalls(s)).toBeGreaterThan(before);
    expect((await record(s, id!))!.checked).toBe(s.deps.now());
  });

  it("8: billing off is the billing guard's own answer, with a Stripe client present: no query, no call", async () => {
    const s = await site();
    await staleClaims(s, 1);
    const seen: string[] = [];
    const deps = { ...s.deps, config: { ...s.deps.config, billing: undefined }, db: { ...s.deps.db, all: (sql: string, params?: unknown[]) => (seen.push(sql), s.deps.db.all(sql, params as never)) } } as unknown as Deps;
    expect(deps.stripe).toBeDefined();
    const before = stripeCalls(s);
    expect(await settleDownClaims(deps, () => true)).toBe(0);
    expect(seen).toEqual([]);
    expect(stripeCalls(s)).toBe(before);
  });

  it("8: keptIfSo's no-answer branch: a stale undo settled to released, Stripe's read after it not answering, answers no answer", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.hook = async (call) => {
      if (call.path.endsWith("/release")) {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    expect((await undo(s)).json.error).toBe("plan_change_no_answer");
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_releasing");
    s.tick(6 * MIN);
    s.stripe.hook = async (call) => {
      if (call.method === "GET" && call.path === `/v1/subscriptions/${A.subscription}` && (await record(s, s.a.workspaceId))?.state === "down_released") throw new Error("connection reset");
    };
    expect((await undo(s)).json.error).toBe("plan_change_no_answer");
    s.stripe.hook = null;
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_released");
  });
});
