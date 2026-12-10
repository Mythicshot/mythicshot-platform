// The Personal plan's storage, after review, on both targets: a row with both plan columns set
// (an older version wrote subscription_plan while the Personal mark stayed) reads as the larger
// allowance and is put right by the next read-back, notice or heal; the plan of a price the site
// does not know is decided by the price's lookup key, then the paid checkout's plan, then the plan
// stored (never by an amount), and a price of another period than the plan stored is stored as
// Essentials of its period with one fixed line in the log; an exempt workspace is never lowered by
// subscribing to Personal; and migration 0030 on a database that already holds billing rows.
// Stripe is the fake of test/fake-stripe.ts: no test reaches any network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { BILLING_PATHS, PRICE_UNKNOWN_PLAN } from "../src/billing.ts";
import { BILLING_COLUMNS_SQL, LOOKUP_KEYS, PERSONAL_BYTES, PERSONAL_PLAN_NAME, PLAN_BYTES, PLAN_NAME, type BillingSettings } from "../src/billing-rules.ts";
import type { Deps } from "../src/ports.ts";
import { usageOf } from "../src/usage.ts";
import { BILLING, BILLING_ALL, BILLING_YEARLY, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, sessionOf, withBilling, type FakeStripe, withShownPrice } from "./fake-stripe.ts";
import { send, type Json } from "./bundle.ts";
import { AFTER_0043 } from "./migration-names.ts";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const GB = 1024 * 1024 * 1024;
const A = { customer: "cus_A", subscription: "sub_A" };

afterEach(() => vi.restoreAllMocks());

async function site(billing: BillingSettings = BILLING_ALL, config: Record<string, unknown> = {}) {
  const ctx = await makeDeps({ siteHost: "tours.example.com", ...config });
  ctx.deps.now = () => T0;
  const stripe = withBilling(ctx.deps, billing);
  await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const b = await seedAccount(ctx.deps, { username: "bravo" });
  const sa = await sessionOf(ctx.deps, a.userId);
  return { ...ctx, stripe: stripe as FakeStripe, a, b, sa };
}
type Site = Awaited<ReturnType<typeof site>>;

const state = (s: Site) => send(s.deps, "GET", BILLING_PATHS.state, { headers: s.sa.headers });
const columns = async (deps: Deps, ws: string) => {
  const r = (await deps.db.first<Json>("SELECT subscription_plan AS plan, subscription_plan_personal AS mark FROM workspace WHERE id = ?", [ws]))!;
  return [r.plan, r.mark];
};
type Price = string | { id: string } | { id: string; interval: "month" | "year"; amount: number | null; lookupKey?: string | null };

/** A checkout of `plan`, and Stripe's completed notice for a live subscription of `price`. */
async function subscribe(s: Site, plan: string, price: Price, period = T0 + 300 * DAY) {
  const r = await send(s.deps, "POST", BILLING_PATHS.checkout, { headers: { ...s.sa.headers, "content-type": "application/json" }, body: withShownPrice(JSON.stringify({ plan })) });
  expect(r.status, r.text).toBe(200);
  const cs = (await s.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [s.a.workspaceId]))!.checkout_session_id as string;
  s.stripe.subscription(A.subscription, A.customer, "active", { price, periodEnd: period / 1000 });
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: s.a.workspaceId, customer: A.customer, subscription: A.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
}

/** Stripe now says `price` (and `status`), and a notice comes. */
async function stripeSays(s: Site, price: Price, opts: { status?: string; period?: number; type?: string; endedAt?: number } = {}) {
  s.stripe.subscription(A.subscription, A.customer, opts.status ?? "active", { price, periodEnd: (opts.period ?? T0 + 300 * DAY) / 1000, ...(opts.endedAt === undefined ? {} : { endedAt: opts.endedAt / 1000 }) });
  const type = opts.type ?? "customer.subscription.updated";
  const n = await notify(s.deps, eventOf(type, type.startsWith("invoice.") ? { customer: A.customer } : { id: A.subscription, customer: A.customer }));
  return n.status;
}

/** What an older version leaves after a rollback: it wrote subscription_plan on a row whose Personal mark it does not know. */
async function rolledBack(s: Site, plan: "monthly" | "yearly") {
  await s.deps.db.run("UPDATE workspace SET subscription_plan = ? WHERE id = ?", [plan, s.a.workspaceId]);
  expect(await columns(s.deps, s.a.workspaceId)).toEqual([plan, 1]);
}

describe("a row with both plan columns set (after a rollback)", () => {
  it("reads as the larger allowance and as Essentials until Stripe's next word: never holds a possible Essentials payer to 1 GB", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    await rolledBack(s, "yearly");
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
    expect((await state(s)).json).toMatchObject({ plan: PLAN_NAME, interval: "year", allowance_bytes: PLAN_BYTES });
    const row = await s.deps.db.first<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?`, [s.a.workspaceId]);
    expect([row!.plan, row!.plan_column, row!.plan_personal]).toEqual(["yearly", "yearly", 1]);
  });

  it("a renewal, a switch either way and a cancellation are each stored, never a conflict, and the row is left with one column set", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    // A renewal on the yearly price (switched to during the rollback): yearly, the mark cleared.
    await rolledBack(s, "monthly");
    expect(await stripeSays(s, YEARLY_PRICE, { type: "invoice.paid", period: T0 + 400 * DAY })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["yearly", null]);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
    // Back to Personal at Stripe, then a rollback writes monthly again: Stripe says Personal, so Personal, 1 GB.
    expect(await stripeSays(s, PERSONAL_PRICE)).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    await rolledBack(s, "monthly");
    expect(await stripeSays(s, PERSONAL_PRICE)).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
    // A switch to monthly in that state.
    await rolledBack(s, "yearly");
    expect(await stripeSays(s, "price_FAKE")).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["monthly", null]);
    // A cancellation of a Personal subscription in that state.
    expect(await stripeSays(s, PERSONAL_PRICE)).toBe(200);
    await rolledBack(s, "yearly");
    expect(await stripeSays(s, PERSONAL_PRICE, { status: "canceled", type: "customer.subscription.deleted", endedAt: T0 })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect((await state(s)).json).toMatchObject({ state: "ended", allowance_bytes: PERSONAL_BYTES });
    // Every notice was taken: none left for Stripe to send again.
    expect(await s.deps.db.all("SELECT event FROM audit WHERE event = 'billing_answer_refused'")).toEqual([]);
  });

  it("a read-back that changes nothing else still puts the row right", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    await rolledBack(s, "yearly");
    expect(await stripeSays(s, YEARLY_PRICE)).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["yearly", null]);
  });

  it("the heal of a stale row reads it back and puts it right", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE, T0 - 10 * DAY);
    await rolledBack(s, "yearly");
    s.stripe.subscription(A.subscription, A.customer, "active", { price: PERSONAL_PRICE, periodEnd: (T0 + 300 * DAY) / 1000 });
    const r = await state(s);
    expect(r.json).toMatchObject({ state: "subscribed", plan: PERSONAL_PLAN_NAME, allowance_bytes: PERSONAL_BYTES });
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
  });
});

describe("the plan of a price the settings do not name", () => {
  it("a Personal checkout paid after the setting was removed is Personal, from the checkout's own plan", async () => {
    const s = await site();
    const r = await send(s.deps, "POST", BILLING_PATHS.checkout, { headers: { ...s.sa.headers, "content-type": "application/json" }, body: withShownPrice('{"plan":"personal"}') });
    expect(r.status).toBe(200);
    s.deps.config = { ...s.deps.config, billing: BILLING_YEARLY };
    const cs = (await s.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [s.a.workspaceId]))!.checkout_session_id;
    s.stripe.subscription(A.subscription, A.customer, "active", { price: PERSONAL_PRICE, periodEnd: (T0 + 300 * DAY) / 1000 });
    expect((await notify(s.deps, eventOf("checkout.session.completed", { id: cs, client_reference_id: s.a.workspaceId, customer: A.customer, subscription: A.subscription, payment_status: "paid" }))).status).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
  });

  it("with the setting pointed at another price: the old Personal price stays Personal; a paid checkout whose price gives no facts takes the checkout's own plan", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    s.deps.config = { ...s.deps.config, billing: { ...BILLING_ALL, priceIdPersonal: "price_FAKE_PERSONAL_2027" } };
    expect(await stripeSays(s, PERSONAL_PRICE, { type: "invoice.paid" })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    // B's Personal checkout, then the setting changed, then paid with an answer that names the price by id alone.
    const t = await site();
    const r = await send(t.deps, "POST", BILLING_PATHS.checkout, { headers: { ...t.sa.headers, "content-type": "application/json" }, body: withShownPrice('{"plan":"personal"}') });
    expect(r.status).toBe(200);
    t.deps.config = { ...t.deps.config, billing: { ...BILLING_ALL, priceIdPersonal: "price_FAKE_PERSONAL_2027" } };
    const cs = (await t.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [t.a.workspaceId]))!.checkout_session_id;
    t.stripe.subscription(A.subscription, A.customer, "active", { price: { id: PERSONAL_PRICE }, periodEnd: (T0 + 300 * DAY) / 1000 });
    expect((await notify(t.deps, eventOf("checkout.session.completed", { id: cs, client_reference_id: t.a.workspaceId, customer: A.customer, subscription: A.subscription, payment_status: "paid" }))).status).toBe(200);
    expect(await columns(t.deps, t.a.workspaceId)).toEqual([null, 1]);
  });

  it("a switch at Stripe to a price the site does not know is decided by its lookup key, each way, and never by its amount", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    // Essentials' old yearly amount, without a key: the plan stored stands, Personal (a year either way).
    expect(await stripeSays(s, { id: "price_OTHER_YEAR", interval: "year", amount: 7000, lookupKey: null })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect(await stripeSays(s, { id: "price_OTHER_ESSENTIALS_YEAR", interval: "year", amount: 3600, lookupKey: LOOKUP_KEYS.yearly })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["yearly", null]);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
    expect(await stripeSays(s, { id: "price_OTHER_PERSONAL", interval: "year", amount: 9900, lookupKey: LOOKUP_KEYS.personal })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect(await stripeSays(s, { id: "price_OTHER_MONTHLY", interval: "month", amount: 700, lookupKey: LOOKUP_KEYS.monthly })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["monthly", null]);
  });

  it("a price of no key and another period than the plan stored is stored as Essentials of its period, with one fixed line in the log and no value in it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    expect(await stripeSays(s, { id: "price_ODD_MONTH", interval: "month", amount: 900 })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["monthly", null]);
    expect(await stripeSays(s, { id: "price_ODD_AMOUNT", interval: "year", amount: 4200 })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["yearly", null]);
    // The same period as the plan stored: kept, with no line.
    expect(await stripeSays(s, { id: "price_ODD_AMOUNT_2", interval: "year", amount: 4300 })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["yearly", null]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => l === PRICE_UNKNOWN_PLAN)).toHaveLength(2);
    expect(lines.join("\n")).not.toMatch(/price_ODD|4200|900|cus_|sub_|ws_/);
    expect(PRICE_UNKNOWN_PLAN).toBe("billing: a subscription's price is none the site sells and has no plan's lookup key, and its billing period is not the one of the plan stored, so it is stored as Mythicshot Essentials of its period. Look at the subscription's price in Stripe.");
  });

  it("a price object with no usable amount (tiered, or a decimal amount only) is decided as any other: no amount is read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site(BILLING_YEARLY);
    await subscribe(s, "yearly", YEARLY_PRICE);
    await s.deps.db.run("UPDATE workspace SET subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", [s.a.workspaceId]);
    // Tiered (Stripe gives unit_amount null), of the stored Personal plan's period: kept.
    expect(await stripeSays(s, { id: "price_TIERED_YEAR", interval: "year", amount: null })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
    // A decimal amount only, on a monthly price: a month is never Personal.
    s.stripe.subscription(A.subscription, A.customer, "active", { price: { id: "price_DECIMAL_MONTH", interval: "month", amount: null }, periodEnd: (T0 + 300 * DAY) / 1000 });
    (s.stripe.subscriptions.get(A.subscription)!.items.data[0].price as Json).unit_amount_decimal = "699.5";
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: A.subscription, customer: A.customer }))).status).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual(["monthly", null]);
    expect(logged.mock.calls.map((c) => c.join(" ")).filter((l) => l === PRICE_UNKNOWN_PLAN)).toHaveLength(1);
    // The price by its id alone still keeps the stored Personal.
    await s.deps.db.run("UPDATE workspace SET subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", [s.a.workspaceId]);
    expect(await stripeSays(s, { id: "price_ONLY_ID" })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
  });

  it("an answer that names no price, or the price by id alone, keeps the plan stored, as before", async () => {
    const s = await site();
    await subscribe(s, "personal", PERSONAL_PRICE);
    s.stripe.subscription(A.subscription, A.customer, "active", { periodEnd: (T0 + 300 * DAY) / 1000 });
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: A.customer }))).status).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
    expect(await stripeSays(s, { id: "price_UNNAMED" })).toBe(200);
    expect(await columns(s.deps, s.a.workspaceId)).toEqual([null, 1]);
  });
});

describe("an exempt workspace that subscribes", () => {
  it("is never lowered by the Personal plan: the larger of the site's default and 1 GB; Essentials as before", async () => {
    for (const [allowance, personal, essentials] of [[10 * GB, 10 * GB, PLAN_BYTES], [500 * 1024 * 1024, PERSONAL_BYTES, PLAN_BYTES], [null, null, PLAN_BYTES]] as const) {
      const s = await site(BILLING_ALL, allowance === null ? {} : { storageAllowanceBytes: allowance });
      await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.a.workspaceId]);
      expect((await usageOf(s.deps, s.a.workspaceId)).allowance, String(allowance)).toBe(allowance);
      await subscribe(s, "personal", PERSONAL_PRICE);
      expect((await usageOf(s.deps, s.a.workspaceId)).allowance, String(allowance)).toBe(personal);
      expect(await stripeSays(s, YEARLY_PRICE)).toBe(200);
      expect((await usageOf(s.deps, s.a.workspaceId)).allowance, String(allowance)).toBe(essentials);
    }
  });
});

describe("migration 0030 on a database with billing rows", () => {
  it("keeps every row, and billing reads them as before: a yearly subscriber 5 GiB, a pending checkout its own plan", async () => {
    const before = await makeDepsBefore((n) => n < "0030", { siteHost: "tours.example.com" });
    withBilling(before.deps, BILLING);
    const ws = "ws_" + "a".repeat(24);
    await before.deps.db.run(
      "INSERT INTO workspace (id, name, created_at, billing_trial, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_period_end, subscription_plan) VALUES (?, 'Old', 1, 1, 'cus_OLD', 'sub_OLD', 'active', ?, 'yearly')",
      [ws, T0 + DAY],
    );
    const ws2 = "ws_" + "d".repeat(24);
    const cs = "cs_test_" + "c".repeat(20);
    await before.deps.db.run("INSERT INTO workspace (id, name, created_at, billing_trial, checkout_session_id, checkout_created_at) VALUES (?, 'Trial', 1, 1, ?, 2)", [ws2, cs]);
    await before.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES (?, ?, 2, ?, 'monthly')", [cs, ws2, T0 + DAY]);
    const old = await before.deps.db.all<Json>("SELECT * FROM workspace ORDER BY id");
    // 0031 (the credit line's switch, one nullable column too) follows it, then 0032 (the brand) and 0033 (the own stamp), whose columns are null on every row, 0034 (the record of upload addresses), an empty table, and 0035 (the own stamp's shape), 'pill' on every row.
    expect(await before.migrate()).toEqual(["0030_personal_plan.sql", "0031_credit_line.sql", "0032_brand.sql", "0033_brand_stamp.sql", "0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    const after = await before.deps.db.all<Json>("SELECT * FROM workspace ORDER BY id");
    // The brand's nine columns (migration 0032, src/workspace-brand.ts) are null on every row too, and the own stamp's shape (0035) its default, 'pill'. So is the trial end of open sign-up (0043).
    const withoutBrand = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k, v]) => !(k.startsWith("brand_") && (k === "brand_stamp_shape" ? expect(v, k).toBe("pill") : expect(v, k).toBeNull(), true)) && !((/^subscription_(?:price_id|product_id|amount|currency|interval|price_checked_at)$/.test(k) || k === "content_removed_at" || k === "granted_plan" || k === "granted_until" || k === "granted_at" || k === "plan_change") && (expect(v, k).toBeNull(), true))));
    expect(after.map(({ subscription_plan_personal, credit_line_off, trial_ends_at, ...rest }) => (expect(subscription_plan_personal).toBeNull(), expect(credit_line_off).toBeNull(), expect(trial_ends_at).toBeNull(), withoutBrand(rest)))).toEqual(old);
    before.deps.now = () => T0;
    expect((await usageOf(before.deps, ws)).allowance).toBe(PLAN_BYTES);
    const rows = await before.deps.db.all<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace ORDER BY workspace.id`);
    expect(rows.map((r) => [r.id, r.plan, r.checkout_plan])).toEqual([[ws, "yearly", null], [ws2, null, "monthly"]]);
  });
});
