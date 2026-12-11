// The shared world of the Plan 14 step 3 tests (a move down to Personal): Essentials subscriptions for A or B, a
// scheduled move, a lost phases answer, and the requests and reads the tests use. Fake Stripe only.
import { expect } from "vitest";
import { BILLING_PATHS } from "../src/billing.ts";
import { PLAN_CHANGE_PATHS } from "../src/plan-change.ts";
import { type Json } from "./bundle.ts";
import { BILLING, YEARLY_PRICE, eventOf, notify, withShownPrice } from "./fake-stripe.ts";
import { A, S0, confirm, post, previewFor, type Site, type Who } from "./plan-change-world.ts";

export const END = S0 + 200 * 86_400;
export const MONTHLY = BILLING.priceId!;
export const B = { customer: "cus_B", subscription: "sub_B" };
export const MIN = 60_000;
export const undo = (s: Site, who: Who = s.sa) => post(s, PLAN_CHANGE_PATHS.undo, {}, who);
export const releases = (s: Site) => s.stripe.calls.filter((c) => c.method === "POST" && c.path.endsWith("/release"));
export const schedOf = (s: Site, sub = A.subscription) => s.stripe.schedules.get(s.stripe.subscriptions.get(sub)!.schedule) as Json | undefined;
export const only = (s: Site) => [...s.stripe.schedules.values()] as Json[];
export const undone = async (s: Site) => (await s.deps.db.all("SELECT 1 FROM audit WHERE event = 'plan_change_undone'")).length;

let mediaN = 0;
export async function item(s: Site, ws: string, bytes: number) {
  mediaN += 1;
  const id = "med_" + mediaN.toString(16).padStart(24, "0");
  const link = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");
  await s.deps.db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', ?, 1, 1, 1, NULL, 'online', 1, 1)", [id, ws, link, bytes]);
}

/** An Essentials subscription (yearly unless said) for A (or B), its period ending at `end` (seconds). */
export async function essentials(s: Site, o: { plan?: "yearly" | "monthly"; end?: number; who?: "a" | "b" } = {}) {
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

export async function scheduled(s: Site, who: Who = s.sa, end = END) {
  const p = await previewFor(s, "personal", who);
  expect(p.status, p.text).toBe(200);
  const c = await confirm(s, p.json.token, who);
  expect(c.json, c.text).toEqual({ outcome: "scheduled", plan: "personal", at: end * 1000 });
  return p;
}

/** The phases' update answers no definite answer (thrown after the schedule was made): the record holds the schedule's id. */
export function losePhases(s: Site) {
  s.stripe.hook = async (call) => {
    if (call.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(call.path)) {
      s.stripe.hook = null;
      throw new Error("connection reset");
    }
  };
}

