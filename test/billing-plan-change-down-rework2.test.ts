// Changing plan, Plan 14 step 3, rework round 2, on both targets: the changeover reached while an undo or a settling is
// open (never "released" on a Personal subscription), our schedule released on the day so a move back up goes through,
// a stuck record never replaced, an applied undo found on resend, past due may undo, an undo Stripe cannot do is for a
// person, the warning's figure, and one writer between two settlings. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingSweep } from "../src/billing-sweep.ts";
import { downScreen } from "../src/plan-change-down.ts";
import { PERSONAL_BYTES } from "../src/billing-rules.ts";
import { budgetSeen, type Json } from "./bundle.ts";
import { PERSONAL_PRICE, YEARLY_PRICE } from "./fake-stripe.ts";
import { A, audits, confirm, previewFor, record, site, state, updated, yearly } from "./plan-change-world.ts";
import { END, MIN, MONTHLY, essentials, only, releases, schedOf, scheduled, undo } from "./plan-change-down-world.ts";
import { PLAN_CHANGE_PATHS } from "../src/plan-change.ts";

const started = async (s: Awaited<ReturnType<typeof site>>) => (await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'action_started' AND workspace_id = ?", [s.a.workspaceId])).map((r) => JSON.parse(r.detail).action);

describe("S1, S2: the changeover", () => {
  it("S1: an undo whose release did not land, then the changeover, then the sweep: the move is done, never \"released\", and a person is told (undo_late)", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    expect((await undo(s)).json.error).toBe("plan_change_no_answer");
    s.stripe.failing.clear();
    s.stripe.applyScheduleOn(A.subscription);
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck]).toEqual(["down_done", 1]);
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "undo_late" })]);
    expect(s.stripe.subscriptions.get(A.subscription)!.items.data[0].price.id).toBe(PERSONAL_PRICE);
  });

  it("S2: a full round trip: Essentials, scheduled, the changeover (our schedule released on the day, with its started row), Personal, and the move back up offered and made", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.applyScheduleOn(A.subscription);
    budgetSeen.clear();
    expect((await updated(s)).status).toBe(200);
    // Metered: the changeover's notice, with the day's release (R3).
    expect(budgetSeen.get("POST /api/v1/billing/webhook")).toBe(10);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_done");
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
    expect(only(s).map((x) => x.status)).toEqual(["released"]);
    expect(await started(s)).toContain("schedule_release");
    expect(s.stripe.subscriptions.get(A.subscription)!.items.data[0].price.id).toBe(PERSONAL_PRICE);
    expect((await state(s)).json.change_plan).toEqual(["yearly", "monthly"]);
    yearly(s);
    const p = await previewFor(s, "yearly");
    expect(p.status, p.text).toBe(200);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
  });

  it("S2: while the subscription still names our schedule after the day (its release not landed), no move up is offered", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.applyScheduleOn(A.subscription);
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_done");
    expect((await state(s)).json).not.toHaveProperty("change_plan");
    s.stripe.failing.clear();
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
    expect((await state(s)).json.change_plan).toEqual(["yearly", "monthly"]);
  });
});

describe("S3, S4, S5", () => {
  it("S3: a move-down record marked stuck is never replaced by a preview", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await confirm(s, p.json.token);
    s.stripe.down = false;
    s.tick(60 * MIN);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatoraaaaaaa";
    s.stripe.schedules.set("sub_sched_1Operatoraaaaaaa", { id: "sub_sched_1Operatoraaaaaaa", object: "subscription_schedule", created: Math.floor(s.deps.now() / 1000), status: "active", subscription: A.subscription, phases: [{ start_date: 1, end_date: 2, items: [{ price: YEARLY_PRICE, quantity: 1 }] }] });
    await billingSweep(s.deps, { removal: false });
    const held = await s.deps.db.first<{ plan_change: string }>("SELECT plan_change FROM workspace WHERE id = ?", [s.a.workspaceId]);
    expect(JSON.parse(held!.plan_change).stuck).toBe(1);
    const q = await previewFor(s, "personal");
    expect([q.status, q.json.error]).toEqual([409, "plan_change_stuck"]);
    expect((await s.deps.db.first<{ plan_change: string }>("SELECT plan_change FROM workspace WHERE id = ?", [s.a.workspaceId]))!.plan_change).toBe(held!.plan_change);
  });

  it("S4: an undo applied at Stripe whose answer was lost: pressed again, the plan is kept and written released", async () => {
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
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
    s.tick(31_000);
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_released");
  });

  it("S5: the state answer offers Personal by what the row knows; the preview, which reads Stripe, refuses while a schedule made in Stripe is there, and offers it again once it is gone", async () => {
    const s = await site();
    await essentials(s);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatorddddddd";
    s.stripe.schedules.set("sub_sched_1Operatorddddddd", { id: "sub_sched_1Operatorddddddd", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    expect((await previewFor(s, "personal")).json.error).toBe("plan_change_not_offered");
    expect((await state(s)).json.change_plan).toEqual(["personal"]);
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    const p = await previewFor(s, "personal");
    expect(p.status).toBe(200);
    expect((await record(s, s.a.workspaceId))!.foreign).toBeUndefined();
  });
});

describe("P1: a past-due subscriber may undo; an undo Stripe cannot do is for a person", () => {
  it("past due: the release goes through and the plan is kept", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.subscriptions.get(A.subscription)!.status = "past_due";
    await updated(s);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: true });
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    expect(only(s).map((x) => x.status)).toEqual(["released"]);
  });

  it("our schedule attached while the price is neither the old one nor Personal: plan_change_undo_unavailable, marked stuck, and no undo offered after", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.subscriptions.get(A.subscription)!.items.data[0].price = { ...s.stripe.subscriptions.get(A.subscription)!.items.data[0].price, id: MONTHLY };
    const u = await undo(s);
    expect([u.status, u.json.error]).toEqual([409, "plan_change_undo_unavailable"]);
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
    expect(schedOf(s)!.status).toBe("active");
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: false });
  });
});

describe("R2: one writer between two settlings", () => {
  it("a notice's settling that lands inside the sweep's (after its claim, before its release) acts on nothing: one release, one key, record and Stripe agree", async () => {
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
    const made = only(s)[0]!;
    made.phases = (made.phases as Json[]).slice(0, 1);
    s.tick(5 * MIN + 1000);
    let inner: unknown = null;
    s.stripe.hook = async (call) => {
      if (call.method === "GET" && call.path === `/v1/subscription_schedules/${made.id}` && inner === null) {
        s.stripe.hook = null;
        inner = (await updated(s)).status;
        // And the same confirmation sent again meanwhile: refused.
        expect((await confirm(s, p.json.token)).json.outcome).toBeUndefined();
      }
    };
    await billingSweep(s.deps, { removal: false });
    expect(inner).toBe(200);
    const keys = releases(s).map((c) => c.key);
    expect(keys.length).toBe(1);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
    expect(made.status).toBe("released");
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
  });
});

describe("P10 and R3", () => {
  it("P10: the warning names the allowance after the move: 1 GB for Personal, the real figure otherwise", () => {
    const used = Math.round(2.4 * 1024 ** 3);
    expect(downScreen({ ends: END * 1000, amount: 3600, cur: "usd", used, allowance: PERSONAL_BYTES }).warn).toBe("You are using 2.4 GB and Mythicshot Personal has 1 GB. Nothing is deleted, but new uploads are refused until you make room.");
    expect(downScreen({ ends: END * 1000, amount: 3600, cur: "usd", used, allowance: 2 * 1024 ** 3 }).warn).toBe("You are using 2.4 GB and Mythicshot Personal has 2 GB. Nothing is deleted, but new uploads are refused until you make room.");
  });

  it("R3: the heaviest undo, measured: a stale scheduling whose phases were set, settled to scheduled first, then the release and the read after", async () => {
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
    s.tick(5 * MIN + 1000);
    budgetSeen.clear();
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    // 16 since the settling also checks the day's amount (sandbox fixes rework 1 M1).
    expect(budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.undo}`)).toBe(16);
  });
});
