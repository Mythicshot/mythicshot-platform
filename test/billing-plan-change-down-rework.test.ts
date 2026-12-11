// Changing plan, Plan 14 step 3, rework round 1, on both targets: undo after the changeover, the "ours" rule's bounds,
// release keys per attempt against a fake that replays saved answers, settling under its own claim, and the minor
// items (unpaid, a stale claim's undo, the restated phase, stuck timed from the undo, the resend's checks, the warning's
// allowance, no offer while Stripe names a schedule, a dropped move said on the card, isolation). Fake Stripe only.
import { describe, expect, it } from "vitest";
import { BILLING_PATHS } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { PLAN_CHANGE_PATHS } from "../src/plan-change.ts";
import { budgetSeen, send, type Json } from "./bundle.ts";
import { BILLING, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, withShownPrice } from "./fake-stripe.ts";
import { A, DAY, S0, confirm, post, previewFor, record, site, state, updated, type Site, type Who } from "./plan-change-world.ts";

const END = S0 + 200 * 86_400;
const MONTHLY = BILLING.priceId!;
const B = { customer: "cus_B", subscription: "sub_B" };
const MIN = 60_000;
const undo = (s: Site, who: Who = s.sa) => post(s, PLAN_CHANGE_PATHS.undo, {}, who);
const releases = (s: Site) => s.stripe.calls.filter((c) => c.method === "POST" && c.path.endsWith("/release"));
const schedOf = (s: Site, sub = A.subscription) => s.stripe.schedules.get(s.stripe.subscriptions.get(sub)!.schedule) as Json | undefined;
const only = (s: Site) => [...s.stripe.schedules.values()] as Json[];
const undone = async (s: Site) => (await s.deps.db.all("SELECT 1 FROM audit WHERE event = 'plan_change_undone'")).length;

let mediaN = 0;
async function item(s: Site, ws: string, bytes: number) {
  mediaN += 1;
  const id = "med_" + mediaN.toString(16).padStart(24, "0");
  const link = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");
  await s.deps.db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', ?, 1, 1, 1, NULL, 'online', 1, 1)", [id, ws, link, bytes]);
}

/** An Essentials subscription (yearly unless said) for A (or B), its period ending at `end` (seconds). */
async function essentials(s: Site, o: { plan?: "yearly" | "monthly"; end?: number; who?: "a" | "b" } = {}) {
  const plan = o.plan ?? "yearly";
  const end = o.end ?? END;
  const ws = o.who === "b" ? s.b.workspaceId : s.a.workspaceId;
  const ids = o.who === "b" ? B : A;
  const r = await post(s, BILLING_PATHS.checkout, withShownPrice(JSON.stringify({ plan })), o.who === "b" ? s.sb : s.sa);
  expect(r.status, r.text).toBe(200);
  const cs = (await s.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [ws]))!.checkout_session_id as string;
  s.stripe.subscription(ids.subscription, ids.customer, "active", { price: plan === "yearly" ? YEARLY_PRICE : MONTHLY, periodEnd: end });
  s.stripe.subscriptions.get(ids.subscription)!.items.data[0].current_period_start = end - (plan === "yearly" ? 365 : 31) * 86_400;
  s.stripe.card(ids.subscription, "visa", "4242");
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: ws, customer: ids.customer, subscription: ids.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
}

async function scheduled(s: Site, who: Who = s.sa, end = END) {
  const p = await previewFor(s, "personal", who);
  expect(p.status, p.text).toBe(200);
  const c = await confirm(s, p.json.token, who);
  expect(c.json, c.text).toEqual({ outcome: "scheduled", plan: "personal", at: end * 1000 });
  return p;
}

/** The phases' update answers no definite answer (thrown after the schedule was made): the record holds the schedule's id. */
function losePhases(s: Site) {
  s.stripe.hook = async (call) => {
    if (call.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(call.path)) {
      s.stripe.hook = null;
      throw new Error("connection reset");
    }
  };
}

describe("M1: undo after the changeover", () => {
  it("Stripe moved the price on the day and its notice is late: undo is refused with its own code, the move is written done, nothing is released", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.applyScheduleOn(A.subscription);
    const u = await undo(s);
    expect([u.status, u.json.error]).toEqual([409, "plan_change_too_late"]);
    expect(releases(s)).toEqual([]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_done");
    expect(await undone(s)).toBe(0);
  });

  it("the day has come and Stripe has not acted yet: undo is refused, nothing released; the card offers no undo from then", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 2 * 86_400;
    await essentials(s, { end });
    await scheduled(s, s.sa, end);
    expect((await state(s)).json.scheduled_change).toEqual({ plan: "Mythicshot Personal", at: end * 1000, undo: true });
    s.tick(2 * DAY + MIN);
    const u = await undo(s);
    expect([u.status, u.json.error]).toEqual([409, "plan_change_too_late"]);
    expect(releases(s)).toEqual([]);
    expect(schedOf(s)!.status).toBe("active");
    expect((await state(s)).json).not.toHaveProperty("scheduled_change");
  });

  it("a release Stripe answers as ended (the schedule completed) is never \"kept\"", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    schedOf(s)!.status = "completed";
    const u = await undo(s);
    expect(u.json.outcome).toBeUndefined();
    expect([u.status, u.json.error]).toEqual([409, "plan_change_not_scheduled"]);
  });

  it("\"kept\" only after Stripe shows the subscription on its own price with the schedule released (read back after the release)", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const before = s.stripe.calls.length;
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    const after = s.stripe.calls.slice(before).map((c) => `${c.method} ${c.path.replace(/sub_sched_[A-Za-z0-9]+/, "<id>")}`);
    expect(after).toEqual([`GET /v1/subscriptions/${A.subscription}`, "POST /v1/subscription_schedules/<id>/release", `GET /v1/subscriptions/${A.subscription}`]);
  });

  it("the preview answers the moment of the change (ends), so the page can write the days in the viewer's own time", async () => {
    const s = await site();
    await essentials(s);
    expect((await previewFor(s, "personal")).json.ends).toBe(END * 1000);
  });
});

describe("M2: a schedule the record does not name is this change's only within the claim's own time, and only as from_subscription makes it", () => {
  it("one an operator made in Stripe an hour after a lost creation is left alone, and the record goes to a person", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    s.stripe.down = false;
    s.tick(60 * MIN);
    const now = Math.floor(s.deps.now() / 1000);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatoraaaaaaa";
    s.stripe.schedules.set("sub_sched_1Operatoraaaaaaa", { id: "sub_sched_1Operatoraaaaaaa", object: "subscription_schedule", created: now, status: "active", subscription: A.subscription, phases: [{ start_date: END - 365 * 86_400, end_date: END, items: [{ price: YEARLY_PRICE, quantity: 1 }] }] });
    s.tick(MIN);
    await billingSweep(s.deps, { removal: false });
    expect(s.stripe.schedules.get("sub_sched_1Operatoraaaaaaa")!.status).toBe("active");
    expect(releases(s)).toEqual([]);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck, r.foreign]).toEqual(["down_failed", 1, 1]);
    // Kept for the operator: the weekly clearing leaves a stuck record.
    s.tick(8 * DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });

  it("one made within the claim's time but of two phases (not what from_subscription makes) is left alone too", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await confirm(s, p.json.token);
    s.stripe.down = false;
    const now = Math.floor(s.deps.now() / 1000);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatorbbbbbbb";
    s.stripe.schedules.set("sub_sched_1Operatorbbbbbbb", { id: "sub_sched_1Operatorbbbbbbb", object: "subscription_schedule", created: now, status: "active", subscription: A.subscription, phases: [{ start_date: 1, end_date: 2, items: [{ price: YEARLY_PRICE, quantity: 1 }] }, { start_date: 2, end_date: 3, items: [{ price: MONTHLY, quantity: 1 }] }] });
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect(s.stripe.schedules.get("sub_sched_1Operatorbbbbbbb")!.status).toBe("active");
    expect(releases(s)).toEqual([]);
  });
});

describe("M3: a release's key carries its attempt; Stripe's saved answers never dead-end the customer", () => {
  it("an undo whose release Stripe answered 500 (saved for its key) succeeds when pressed again: a new key", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const path = `/v1/subscription_schedules/${s.stripe.subscriptions.get(A.subscription)!.schedule}/release`;
    s.stripe.failing.add(path);
    expect((await undo(s)).json.error).toBe("plan_change_no_answer");
    s.stripe.failing.clear();
    s.tick(31_000);
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    const keys = releases(s).map((c) => c.key);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("a creation Stripe answered 500 (saved and replayed for its key): the resend gets the same 500; a new preview gives a new token and goes through", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/subscription_schedules");
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    s.stripe.failing.clear();
    s.tick(31_000);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    expect(s.stripe.schedules.size).toBe(0);
    s.tick(5 * MIN);
    const q = await previewFor(s, "personal");
    expect(q.status, q.text).toBe(200);
    expect(q.json.token).not.toBe(p.json.token);
    expect((await confirm(s, q.json.token)).json.outcome).toBe("scheduled");
  });

  it("the fake refuses a key reused with another path or body, as Stripe does", async () => {
    const s = await site();
    await essentials(s);
    const a = await s.stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", A.subscription]], "k1");
    expect(a.status).toBe(200);
    const b = await s.stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", "sub_other"]], "k1");
    expect([b.status, ((b.body as Json).error as Json).type]).toEqual([400, "idempotency_error"]);
    const c = await s.stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", A.subscription]], "k1");
    expect((c.body as Json).id).toBe((a.body as Json).id);
  });
});

describe("M4: settling acts only under its own claim; a resend never overlaps it", () => {
  it("a claim stale enough for settling refuses the resend; the sweep settles it", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await confirm(s, p.json.token);
    s.stripe.down = false;
    s.tick(5 * MIN + 1000);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_stale");
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
  });

  it("a resend sent while the sweep settles (between its read and its release) is refused, and the record and Stripe agree after", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    losePhases(s);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    // As if Stripe had not set the phases before the answer was lost: the schedule is still the one phase it was made with.
    const made = only(s)[0]!;
    made.phases = (made.phases as Json[]).slice(0, 1);
    s.tick(5 * MIN + 1000);
    let during: { status: number; json: Json } | null = null;
    s.stripe.hook = async (call) => {
      if (call.method === "GET" && call.path.startsWith("/v1/subscription_schedules/") && during === null) {
        s.stripe.hook = null;
        during = await confirm(s, p.json.token);
      }
    };
    await billingSweep(s.deps, { removal: false });
    expect(during).not.toBeNull();
    expect(during!.json.outcome).toBeUndefined();
    const r = (await record(s, s.a.workspaceId))!;
    expect(r.state).toBe("down_failed");
    expect(only(s).every((x) => x.status !== "active")).toBe(true);
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
  });
});

describe("the minor items", () => {
  it("5: an unpaid subscription with the schedule attached: the schedule is released, the move gone", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.subscriptions.get(A.subscription)!.status = "unpaid";
    await updated(s);
    expect(s.stripe.schedules.get(id)!.status).toBe("released");
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_gone");
  });

  it("6: a fresh claim holding a schedule shows the move with no undo; once stale, the undo settles first and keeps the plan", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    losePhases(s);
    await confirm(s, p.json.token);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: false });
    expect((await undo(s)).json.error).toBe("plan_change_busy");
    s.tick(5 * MIN + 1000);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: true });
    budgetSeen.clear();
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
    // Metered: the heaviest undo, a stale claim settled first (its read, the schedule's read, the release) and the read after.
    expect(budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.undo}`)).toBe(15);
    expect(only(s).map((x) => x.status)).toEqual(["released"]);
  });

  it("7: the restated phase carries the discounts, tax rates and metadata the creation answered", async () => {
    const s = await site();
    await essentials(s);
    Object.assign(s.stripe.subscriptions.get(A.subscription)!, { discounts: ["di_1Fakeaaaaaaaa"], default_tax_rates: [{ id: "txr_1Fakeaaaaaaa" }], metadata: { source: "site" } });
    await scheduled(s);
    const f = Object.fromEntries(s.stripe.calls.filter((c) => /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(c.path) && c.method === "POST")[0]!.form!);
    expect(f).toMatchObject({ "phases[0][discounts][0][discount]": "di_1Fakeaaaaaaaa", "phases[0][default_tax_rates][0]": "txr_1Fakeaaaaaaa", "phases[1][default_tax_rates][0]": "txr_1Fakeaaaaaaa", "phases[0][metadata][source]": "site" });
  });

  it("11: an undo whose answer was lost is marked stuck a day after the undo, not a day after the first confirmation", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.tick(2 * DAY);
    s.stripe.hook = async (call) => {
      if (call.path.endsWith("/release")) throw new Error("connection reset");
    };
    expect((await undo(s)).json.error).toBe("plan_change_no_answer");
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_releasing");
    s.stripe.hook = null;
    s.stripe.down = true;
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBeUndefined();
    s.tick(25 * 60 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });

  it("12: a resend that finds its own schedule but the subscription cancelling since: refused, the schedule released", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    losePhases(s);
    await confirm(s, p.json.token);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    s.tick(31_000);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
    expect(only(s).map((x) => x.status)).toEqual(["released"]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_refused");
  });

  it("13: the warning is worked out per workspace from the allowance after the move; an allowance of its own is kept, so no warning", async () => {
    const s = await site();
    await essentials(s);
    await essentials(s, { who: "b" });
    await item(s, s.a.workspaceId, Math.round(2.4 * 1024 ** 3));
    expect((await previewFor(s, "personal")).json.warn).toBe("You are using 2.4 GB and Mythicshot Personal has 1 GB. Nothing is deleted, but new uploads are refused until you make room.");
    expect((await previewFor(s, "personal", s.sb)).json.warn).toBeNull();
    await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [10 * 1024 ** 3, s.a.workspaceId]);
    expect((await previewFor(s, "personal")).json.warn).toBeNull();
  });

  it("16: a move gone while the subscription names another schedule (edited in Stripe): Personal is not offered", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const ours = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(ours)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatorccccccc";
    s.stripe.schedules.set("sub_sched_1Operatorccccccc", { id: "sub_sched_1Operatorccccccc", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_gone");
    expect((await state(s)).json).not.toHaveProperty("change_plan");
  });

  it("17: a move dropped without the customer's undo is said on the card, until a new preview or 30 days; not after an undo, nor when the subscription is cancelling", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(id)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    await updated(s);
    expect((await state(s)).json.plan_change_dropped).toBe(true);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    expect((await state(s)).json).not.toHaveProperty("plan_change_dropped");
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = false;
    await updated(s);
    expect((await state(s)).json.plan_change_dropped).toBe(true);
    s.tick(31 * DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await state(s)).json).not.toHaveProperty("plan_change_dropped");
    // After the customer's own undo: nothing said.
    const t = await site();
    await essentials(t);
    await scheduled(t);
    await undo(t);
    expect((await state(t)).json).not.toHaveProperty("plan_change_dropped");
    // A new preview replaces it.
    const v = await site();
    await essentials(v);
    await scheduled(v);
    v.stripe.schedules.get(v.stripe.subscriptions.get(A.subscription)!.schedule as string)!.status = "released";
    v.stripe.subscriptions.get(A.subscription)!.schedule = null;
    await updated(v);
    expect((await previewFor(v, "personal")).status).toBe(200);
    expect((await state(v)).json).not.toHaveProperty("plan_change_dropped");
  });
});

describe("18: isolation, the codes, and the card's states", () => {
  it("an API token is refused on the down preview, the confirmation and the undo", async () => {
    const s = await site();
    await essentials(s);
    for (const [path, body] of [[PLAN_CHANGE_PATHS.preview, '{"plan":"personal"}'], [PLAN_CHANGE_PATHS.confirm, `{"token":"${"0".repeat(32)}"}`], [PLAN_CHANGE_PATHS.undo, "{}"]] as const) {
      const r = await send(s.deps, "POST", path, { token: s.a.token, headers: { "content-type": "application/json" }, body });
      expect(r.status, path).toBe(401);
    }
  });

  it("B with its own scheduled move cannot use A's token, and B's undo releases only B's schedule", async () => {
    const s = await site();
    await essentials(s);
    await essentials(s, { who: "b" });
    const pa = await scheduled(s);
    await scheduled(s, s.sb);
    expect((await confirm(s, pa.json.token, s.sb)).json.error).toBe("plan_change_stale");
    expect((await undo(s, s.sb)).json).toEqual({ outcome: "kept" });
    expect(schedOf(s, B.subscription)).toBeUndefined();
    expect(schedOf(s, A.subscription)!.status).toBe("active");
    expect((await state(s)).json.scheduled_change).toMatchObject({ plan: "Mythicshot Personal" });
  });

  it("plan_change_scheduled while a move stands; plan_change_not_scheduled with none", async () => {
    const s = await site();
    await essentials(s);
    expect((await undo(s)).json.error).toBe("plan_change_not_scheduled");
    await scheduled(s);
    for (const plan of ["personal", "yearly", "monthly"]) {
      const r = await previewFor(s, plan);
      expect([r.status, r.json.error], plan).toEqual([409, "plan_change_scheduled"]);
    }
  });

  it("the card's state after a failed scheduling and a refused one: Personal offered again, nothing scheduled, nothing said", async () => {
    const s = await site();
    await essentials(s);
    let p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(call.path)) {
        s.stripe.hook = null;
        answer.status = 400;
        answer.body = { error: { type: "invalid_request_error" } };
      }
    };
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
    let st = (await state(s)).json;
    expect([st.change_plan, st.scheduled_change, st.plan_change_dropped]).toEqual([["personal"], undefined, undefined]);
    p = await previewFor(s, "personal");
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = false;
    st = (await state(s)).json;
    expect([st.scheduled_change, st.plan_change_dropped]).toEqual([undefined, undefined]);
  });
});

void PERSONAL_PRICE;
