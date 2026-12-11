// The shared world of the plan change tests (Plan 14): a site with billing and the fake Stripe, A's Personal
// subscription through a checkout and Stripe's notice, the mockup's figures as Stripe's preview, and the requests.
import { expect } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS } from "../src/billing.ts";
import type { BillingSettings } from "../src/billing-rules.ts";
import { PLAN_CHANGE_PATHS } from "../src/plan-change.ts";
import type { Deps } from "../src/ports.ts";
import { send, type Json } from "./bundle.ts";
import { BILLING, BILLING_ALL, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, previewOf, sessionOf, withBilling, withShownPrice, type FakeStripe } from "./fake-stripe.ts";

export const T0 = 1_800_000_000_000;
export const S0 = T0 / 1000;
export const DAY = 86_400_000;
export const MONTHLY_PRICE = BILLING.priceId!;
export const A = { customer: "cus_A", subscription: "sub_A" };

export async function site(billing: BillingSettings = BILLING_ALL) {
  const ctx = await makeDeps({ siteHost: "tours.example.com" });
  let now = T0;
  ctx.deps.now = () => now;
  const stripe = withBilling(ctx.deps, billing);
  await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const b = await seedAccount(ctx.deps, { username: "bravo" });
  const sa = await sessionOf(ctx.deps, a.userId);
  const sb = await sessionOf(ctx.deps, b.userId);
  return { ...ctx, stripe: stripe as FakeStripe, a, b, sa, sb, tick: (ms: number) => void (now += ms) };
}
export type Site = Awaited<ReturnType<typeof site>>;
export type Who = { headers: Record<string, string> };

export const post = (s: Site, path: string, body: unknown, who: Who = s.sa) => send(s.deps, "POST", path, { headers: { ...who.headers, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
export const previewFor = (s: Site, plan: string, who: Who = s.sa) => post(s, PLAN_CHANGE_PATHS.preview, { plan }, who);
export const confirm = (s: Site, token: string, who: Who = s.sa) => post(s, PLAN_CHANGE_PATHS.confirm, { token }, who);
export const state = (s: Site, who: Who = s.sa) => send(s.deps, "GET", BILLING_PATHS.state, { headers: who.headers });
export const planOf = async (deps: Deps, ws: string) => (await deps.db.first<{ plan: string | null; mark: number | null }>("SELECT subscription_plan AS plan, subscription_plan_personal AS mark FROM workspace WHERE id = ?", [ws]))!;
export const changes = (s: Site) => s.stripe.calls.filter((c) => c.method === "POST" && /^\/v1\/subscriptions\/sub_/.test(c.path));
export const audits = async (s: Site, ws: string) => (await s.deps.db.all<{ event: string; detail: string | null; user_id: string | null }>("SELECT event, detail, user_id FROM audit WHERE workspace_id = ? AND event IN ('plan_change_requested', 'plan_change_outcome') ORDER BY seq", [ws])).map((r) => [r.event, JSON.parse(r.detail ?? "null")]);
export const record = async (s: Site, ws: string) => {
  const r = await s.deps.db.first<{ plan_change: string | null }>("SELECT plan_change FROM workspace WHERE id = ?", [ws]);
  return r?.plan_change === null || r === null ? null : (JSON.parse(r.plan_change) as Json);
};

/** A's Personal subscription, through a checkout and Stripe's notice, with a card on it. */
export async function personal(s: Site, ws = s.a.workspaceId, who: Who = s.sa, ids = A) {
  const r = await post(s, BILLING_PATHS.checkout, withShownPrice('{"plan":"personal"}'), who);
  expect(r.status, r.text).toBe(200);
  const cs = (await s.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [ws]))!.checkout_session_id as string;
  s.stripe.subscription(ids.subscription, ids.customer, "active", { price: PERSONAL_PRICE, periodEnd: S0 + 180 * 86_400 });
  s.stripe.card(ids.subscription, "visa", "4242");
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: ws, customer: ids.customer, subscription: ids.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
  expect(await planOf(s.deps, ws)).toEqual({ plan: null, mark: 1 });
}

/** The mockup's yearly figures: $70 for the year, $18 unused, $52 today; a new year from now. */
export function yearly(s: Site, more: Partial<Parameters<typeof previewOf>[0]> = {}) {
  s.stripe.preview = previewOf({ price: YEARLY_PRICE, from: PERSONAL_PRICE, plus: 7000, minus: 1800, due: 5200, start: S0, end: S0 + 365 * 86_400, ...more });
}
/** The mockup's monthly figures: $7 a month, $18 unused kept as credit, nothing today, $11 credit left. */
export function monthly(s: Site) {
  s.stripe.preview = previewOf({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 1800, due: 0, start: S0, end: S0 + 31 * 86_400 });
}
/** Stripe's notice that the subscription changed (it is read back, as every notice is). */
export const updated = (s: Site, sub = A.subscription, customer = A.customer) => notify(s.deps, eventOf("customer.subscription.updated", { id: sub, customer }));

