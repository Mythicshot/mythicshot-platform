// Changing plan, Plan 14 step 3, rework round 3, on both targets: the attached retry kept and escalated, a stuck record
// kept through the changeover with its own outcome, the retry's rows, credit used shown, the paid own invoice, the
// preview's refusal write, clear on attached, busy and settling, failing releases escalated, the resend after Personal,
// the phase without the price, no moves while a move is open, and the documented outcomes. Fake Stripe only.
import { describe, expect, it } from "vitest";
import README from "../README.md?raw";
import CLOUDFLARE from "../docs/runbook-cloudflare.md?raw";
import DOCKER from "../docs/runbook-docker.md?raw";
import { billingSweep } from "../src/billing-sweep.ts";
import { prepareDeletion } from "../src/billing.ts";
import { DOWN_OUTCOMES } from "../src/plan-change-down-rules.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
import { CLAIM_STALE_MS } from "../src/plan-change-rules.ts";
import { type Json } from "./bundle.ts";
import { MONTHLY_PRICE } from "./plan-change-world.ts";
import { A, DAY, audits, confirm, personal, previewFor, record, site, state, updated, yearly, type Site } from "./plan-change-world.ts";
import { END, MIN, essentials, releases, schedOf, scheduled, undo } from "./plan-change-down-world.ts";

const rows = async (s: Site, action: string) => (await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'action_started' AND workspace_id = ?", [s.a.workspaceId])).filter((r) => JSON.parse(r.detail).action === action).length;

/** Scheduled, then the day: Stripe changes the price, the notice comes, and the day's release keeps failing. */
async function doneAttached(s: Site) {
  await essentials(s);
  await scheduled(s);
  const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
  s.stripe.applyScheduleOn(A.subscription);
  s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
  await updated(s);
  return id;
}

describe("M1: the day's release that keeps failing", () => {
  it("is retried with no new rows, kept by the weekly clearing even with its preview months old, and mailed once two days have passed", async () => {
    const s = await site();
    await doneAttached(s);
    expect(await rows(s, "schedule_release")).toBe(1);
    // The preview's time months back, as it usually is by the day of the move.
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, at: r.at - 200 * DAY }), s.a.workspaceId]);
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect(await rows(s, "schedule_release")).toBe(1);
    expect((await record(s, s.a.workspaceId))!.attached).toBe(1);
    s.tick(2 * DAY);
    await billingSweep(s.deps, { removal: false });
    const after = (await record(s, s.a.workspaceId))!;
    expect([after.attached, after.stuck]).toEqual([1, 1]);
    const report = await billingPricesCheck.run({ deps: s.deps, now: s.deps.now(), billing: true } as unknown as CheckContext);
    expect(report.key).toContain(`plan_change:${s.a.workspaceId}`);
    expect((await audits(s, s.a.workspaceId)).filter((a) => (a[1] as Json).outcome === "released_after_change")).toEqual([]);
  });

  it("3: the schedule gone by itself: attached dropped with schedule_gone_after_change, never released_after_change", async () => {
    const s = await site();
    await doneAttached(s);
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect(r.attached).toBeUndefined();
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "schedule_gone_after_change" })]);
  });
});

describe("M2: a stuck record through the changeover", () => {
  it("an undo refused as unavailable writes its own outcome row; the changeover keeps the stuck mark with changed_while_stuck", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.subscriptions.get(A.subscription)!.items.data[0].price = { ...s.stripe.subscriptions.get(A.subscription)!.items.data[0].price, id: MONTHLY_PRICE };
    expect((await undo(s)).json.error).toBe("plan_change_undo_unavailable");
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "undo_unavailable" })]);
    s.stripe.applyScheduleOn(A.subscription);
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck]).toEqual(["down_done", 1]);
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "changed_while_stuck" })]);
  });
});

describe("money, minor", () => {
  it("4: a delete finding a change invoice paid from credit records the credit used", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    const i = [...s.stripe.invoices.values()].find((x) => x.id.startsWith("in_1Change"))!;
    Object.assign(i, { status: "paid", amount_paid: 0, total: 5200, starting_balance: -5200, ending_balance: 0 });
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, () => true, true)).toBe("ok");
    const row = await s.deps.db.first<{ detail: string }>("SELECT detail FROM audit WHERE event = 'plan_change_outcome' AND json_extract(detail, '$.at_deletion') = 1");
    expect(JSON.parse(row!.detail)).toMatchObject({ amount: 0, credit_used: 5200 });
  });

  it("6: the preview's refusal never writes over a dropped move", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(id)!.status = "released";
    // Released in Stripe with no schedule left: said dropped (activation rework 2 m4: never while another is attached).
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    await updated(s);
    // Then a schedule made in Stripe, before the next preview.
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Foreignzzzzzzzz";
    s.stripe.schedules.set("sub_sched_1Foreignzzzzzzzz", { id: "sub_sched_1Foreignzzzzzzzz", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    const before = (await record(s, s.a.workspaceId))!;
    expect(before.dropped).toBe(1);
    expect((await previewFor(s, "personal")).json.error).toBe("plan_change_not_offered");
    expect(await record(s, s.a.workspaceId)).toEqual(before);
  });

  it("8: the attached retry leaves another settler's fresh claim alone", async () => {
    const s = await site();
    await doneAttached(s);
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, settling: 1, claimed: s.deps.now(), claim: "f".repeat(32) }), s.a.workspaceId]);
    const n = releases(s).length;
    s.stripe.failing.clear();
    await updated(s);
    expect(releases(s).length).toBe(n);
  });

  it("9: undo while a settler's claim is fresh is busy; the settling mark never outlives its claim", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, settling: 1, claimed: s.deps.now(), claim: "f".repeat(32) }), s.a.workspaceId]);
    expect((await undo(s)).json.error).toBe("plan_change_busy");
    s.tick(6 * MIN);
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    expect((await record(s, s.a.workspaceId))!.settling).toBeUndefined();
  });

  it("10: a release that keeps failing on a cancelling subscription is marked stuck after a day, and checked every time", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    const first = (await record(s, s.a.workspaceId))!;
    expect(first.checked).toBe(s.deps.now());
    expect(first.stuck).toBeUndefined();
    s.tick(DAY + MIN);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });

  it("11: an undo resent after its release was lost, Personal found before the day's end: undo_late and stuck", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    expect((await undo(s)).json.error).toBe("plan_change_no_answer");
    s.stripe.failing.clear();
    s.stripe.applyScheduleOn(A.subscription);
    s.tick(31_000);
    expect((await undo(s)).json.error).toBe("plan_change_too_late");
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck]).toEqual(["down_done", 1]);
    expect((await audits(s, s.a.workspaceId)).some((a) => (a[1] as Json).outcome === "undo_late")).toBe(true);
  });

  it("12: the schedule's Personal phase running while the price is still the old one: nothing released, looked at again", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(call.path)) {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    await confirm(s, p.json.token);
    const sch = schedOf(s)!;
    sch.current_phase = { start_date: END, end_date: END + 365 * 86_400 };
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect(releases(s)).toEqual([]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_scheduling");
  });
});

describe("page facts", () => {
  it("14: from the move's moment until the row is on Personal, no move is offered", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 86_400;
    await essentials(s, { end });
    await scheduled(s, s.sa, end);
    s.tick(DAY + MIN);
    const st = (await state(s)).json;
    expect(st).not.toHaveProperty("scheduled_change");
    expect(st).not.toHaveProperty("change_plan");
  });

  it("15: a stuck record says held: on the scheduled line after an undo refused, plan_change_held for a stuck claim", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.subscriptions.get(A.subscription)!.items.data[0].price = { ...s.stripe.subscriptions.get(A.subscription)!.items.data[0].price, id: MONTHLY_PRICE };
    await undo(s);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: false, held: true });
    const t = await site();
    await essentials(t);
    const p = await previewFor(t, "personal");
    t.stripe.down = true;
    await confirm(t, p.json.token);
    t.tick(25 * 60 * MIN);
    await billingSweep(t.deps, { removal: false });
    expect((await state(t)).json.plan_change_held).toBe(true);
  });

  it("19: after a lost undo answer, the card offers the undo again when the route takes it (from 30 seconds)", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await undo(s);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: false });
    s.tick(31_000);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: true });
  });
});

describe("21: the documented outcomes are the ones the code writes", () => {
  it("the move-down outcomes listed in the README's section, the Docker runbook's audit row and the Cloudflare runbook are exactly the ones the code writes (rework 4 item 18)", () => {
    const listed = (text: string, from: string, to: string) => {
      const i = text.indexOf(from);
      const part = text.slice(i, text.indexOf(to, i + from.length));
      return new Set([...part.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((w) => (DOWN_OUTCOMES as readonly string[]).includes(w) || /^(undo_|changed_|released_|schedule_gone)/.test(w)));
    };
    const all = new Set<string>(DOWN_OUTCOMES);
    expect(listed(README, "A move down's outcomes:", "\n")).toEqual(all);
    // The Docker row lists refused and stripe_refused once, in step 2's part of the same row.
    expect(listed(DOCKER, "for a move down to Personal (Plan 14 step 3)", "|")).toEqual(new Set([...all].filter((o) => o !== "refused" && o !== "stripe_refused")));
    expect(listed(CLOUDFLARE, "Move-down outcomes:", "\n")).toEqual(all);
    expect(DOCKER).toContain("`paid_handled`");
    expect(CLOUDFLARE).toContain("--paid-handled");
  });
});

void CLAIM_STALE_MS;
