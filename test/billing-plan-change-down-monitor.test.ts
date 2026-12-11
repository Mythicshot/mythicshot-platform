// Plan 14 step 3, sandbox fixes rework 5, on both targets: the monitor's run (hourly by default, on the tick of both
// targets) also settles the move down's stale claims, so a claim whose day check never answered is released before
// the day even though the billing sweep runs at most every 6 hours. Only claims; a small cap, oldest first; nothing
// with billing off; no Stripe call when there is none. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { runMonitor } from "../src/monitor.ts";
import { DOWN_CLAIMS_PER_RUN } from "../src/billing.ts";
import { type Json } from "./bundle.ts";
import { A, DAY, confirm, personal, previewFor, record, site, yearly, type Site } from "./plan-change-world.ts";
import { MIN, essentials, scheduled } from "./plan-change-down-world.ts";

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
