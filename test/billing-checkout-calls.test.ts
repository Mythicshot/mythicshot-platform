// The calls POST /api/v1/billing/checkout makes to Stripe, counted and in order, for each state the
// workspace's stored checkout can be in (p5): (a) none stored; (b) the same plan asked again while
// its checkout is open (offered again); (c) another plan chosen while the first plan's checkout is
// open; (d) the stored checkout already expired at Stripe; (e) the stored checkout paid. Each case
// also checks what must hold whatever the calls: never two open checkouts for one workspace, a new
// checkout only after Stripe said the stored one expired, a paid one linked and no new one made.
// The prices are read once beforehand, as the Subscribe page's own load reads them, so the lists
// hold only what the checkout itself asks. On both targets. Stripe is the fake of
// test/fake-stripe.ts: no test reaches any network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS, CHECKOUT_LIFE_S } from "../src/billing.ts";
import { pricesOf } from "../src/billing-prices.ts";
import { BILLING_YEARLY, CS, YEARLY_PRICE, checkoutBody, sessionOf, withBilling, type FakeStripe } from "./fake-stripe.ts";
import { send, type Json } from "./bundle.ts";

const T0 = 1_800_000_000_000;
const SUB = "sub_1Uf7540x7W4K5JLaCkq7gjtQ";
const CUS = "cus_VgU3x5KqziV0vO";

afterEach(() => vi.restoreAllMocks());

async function site() {
  const ctx = await makeDeps({});
  let now = T0;
  ctx.deps.now = () => now;
  const stripe = withBilling(ctx.deps, BILLING_YEARLY);
  await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const sa = await sessionOf(ctx.deps, a.userId);
  // The Subscribe page's own load reads the prices; the checkout then finds them kept.
  await pricesOf(ctx.deps);
  const ask = (plan: "monthly" | "yearly") => send(ctx.deps, "POST", BILLING_PATHS.checkout, { headers: { ...sa.headers, "content-type": "application/json" }, body: checkoutBody(plan) });
  const row = () => ctx.deps.db.first<Json>("SELECT checkout_session_id, stripe_subscription_id, subscription_status FROM workspace WHERE id = ?", [a.workspaceId]);
  return { ...ctx, stripe: stripe as FakeStripe, a, ask, row, advance: (ms: number) => (now += ms) };
}

/** The calls made since `from`, each as "METHOD path" with the fake's checkout ids as cs1, cs2. */
function listed(stripe: FakeStripe, from: number): string[] {
  return stripe.calls.slice(from).map((c) => `${c.method} ${c.path.replace(/cs_test_a1[A-Za-z0-9]{56}/g, (id) => `cs${[1, 2, 3, 4].find((n) => CS(n) === id) ?? "?"}`)}`);
}

/** How many checkouts Stripe holds open for the workspace. */
function openCount(stripe: FakeStripe, workspaceId: string): number {
  return [...stripe.sessions.values()].filter((s) => s.status === "open" && s.form?.client_reference_id === workspaceId).length;
}

/** A first checkout of the yearly plan, made and stored (cs1); the call count from after it. */
async function withStored() {
  const s = await site();
  const r = await s.ask("yearly");
  expect(r.status, r.text).toBe(200);
  expect((await s.row())!.checkout_session_id).toBe(CS(1));
  return { ...s, from: s.stripe.calls.length };
}

/** The checkout's life over by the site's clock (two minutes past it), with the prices read again as the page opened again reads them; the call count from after. */
async function lifeOver(s: Awaited<ReturnType<typeof withStored>>) {
  s.advance((CHECKOUT_LIFE_S + 120) * 1000);
  await pricesOf(s.deps);
  s.from = s.stripe.calls.length;
}

describe("the checkout's calls to Stripe, per case", () => {
  it("(a) nothing stored: one call, the new checkout", async () => {
    const s = await site();
    const from = s.stripe.calls.length;
    const r = await s.ask("yearly");
    expect(r.status, r.text).toBe(200);
    expect(listed(s.stripe, from)).toEqual(["POST /v1/checkout/sessions"]);
    expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
  });

  it("(b) the same plan again while its checkout is open: one read, offered again", async () => {
    const s = await withStored();
    const r = await s.ask("yearly");
    expect(r.status, r.text).toBe(200);
    expect(listed(s.stripe, s.from)).toEqual([`GET /v1/checkout/sessions/cs1`]);
    expect((await s.row())!.checkout_session_id).toBe(CS(1));
    expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
  });

  it("(c) another plan while the first plan's checkout is open: the expire (its answer says expired), then the new checkout", async () => {
    const s = await withStored();
    const r = await s.ask("monthly");
    expect(r.status, r.text).toBe(200);
    expect(listed(s.stripe, s.from)).toEqual(["POST /v1/checkout/sessions/cs1/expire", "POST /v1/checkout/sessions"]);
    expect((await s.row())!.checkout_session_id).toBe(CS(2));
    expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
  });

  describe("(d) the stored checkout already expired at Stripe", () => {
    it("its life over by the site's clock, the same plan asked", async () => {
      const s = await withStored();
      s.stripe.sessions.get(CS(1))!.status = "expired";
      await lifeOver(s);
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(200);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_D_LIFE_OVER);
      expect((await s.row())!.checkout_session_id).toBe(CS(2));
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("expired early (life left by the site's clock), the same plan asked: the read that would offer it again says expired", async () => {
      const s = await withStored();
      s.stripe.sessions.get(CS(1))!.status = "expired";
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(200);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_D_EARLY_SAME);
      expect((await s.row())!.checkout_session_id).toBe(CS(2));
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("expired early, another plan asked", async () => {
      const s = await withStored();
      s.stripe.sessions.get(CS(1))!.status = "expired";
      const r = await s.ask("monthly");
      expect(r.status, r.text).toBe(200);
      expect(listed(s.stripe, s.from)).toEqual(["POST /v1/checkout/sessions/cs1/expire", "GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"]);
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("its life over by the site's clock but Stripe still holds it open: expired first, then the new checkout", async () => {
      const s = await withStored();
      await lifeOver(s);
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(200);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_D_STILL_OPEN);
      expect(s.stripe.sessions.get(CS(1))!.status).toBe("expired");
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });
  });

  it("with its life over, no definite answer from Stripe makes no new checkout: 502, the stored one kept", async () => {
    for (const how of ["read fails, expired at Stripe", "read fails, open at Stripe", "read open, expire fails", "Stripe down"] as const) {
      const s = await withStored();
      await lifeOver(s);
      const path = `/v1/checkout/sessions/${CS(1)}`;
      if (how === "read fails, expired at Stripe") {
        s.stripe.sessions.get(CS(1))!.status = "expired";
        s.stripe.failing.add(path);
      }
      if (how === "read fails, open at Stripe") s.stripe.failing.add(path);
      if (how === "read open, expire fails") s.stripe.failing.add(`${path}/expire`);
      if (how === "Stripe down") s.stripe.down = true;
      const r = await s.ask("yearly");
      if (how === "read fails, open at Stripe") {
        // The expire's own answer says expired: replaced, as before.
        expect(r.status, how).toBe(200);
        expect(openCount(s.stripe, s.a.workspaceId), how).toBe(1);
        continue;
      }
      expect(r.status, `${how}: ${r.text}`).toBe(502);
      expect(s.stripe.to("/v1/checkout/sessions"), how).toHaveLength(1);
      expect((await s.row())!.checkout_session_id, how).toBe(CS(1));
    }
  });

  describe("(e) the stored checkout paid (its notice not yet here)", () => {
    async function paid() {
      const s = await withStored();
      s.stripe.subscription(SUB, CUS, "active", { price: YEARLY_PRICE });
      s.stripe.complete(CS(1), CUS, SUB);
      return s;
    }
    async function linkedNoNew(s: Awaited<ReturnType<typeof paid>>, r: { status: number; text: string; json: Json }) {
      expect(r.status, r.text).toBe(409);
      expect(r.json.error).toBe("already_subscribed");
      expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
      const row = (await s.row())!;
      expect([row.stripe_subscription_id, row.subscription_status]).toEqual([SUB, "active"]);
    }

    it("another plan asked", async () => {
      const s = await paid();
      const r = await s.ask("monthly");
      expect(listed(s.stripe, s.from)).toEqual(["POST /v1/checkout/sessions/cs1/expire", "GET /v1/checkout/sessions/cs1", `GET /v1/subscriptions/${SUB}`]);
      await linkedNoNew(s, r);
    });

    it("the same plan asked while its life is left: the read that would offer it again says complete", async () => {
      const s = await paid();
      const r = await s.ask("yearly");
      expect(listed(s.stripe, s.from)).toEqual(AFTER_E_SAME);
      await linkedNoNew(s, r);
    });

    it("its life over by the site's clock", async () => {
      const s = await paid();
      await lifeOver(s);
      const r = await s.ask("yearly");
      expect(listed(s.stripe, s.from)).toEqual(AFTER_E_LIFE_OVER);
      await linkedNoNew(s, r);
    });
  });
});

// The lists of the cases p5 changed. After: what is asserted above. Before p5 they were:
//   (d) life over, same plan:     POST cs1/expire (refused), GET cs1, POST sessions
//   (d) expired early, same plan: GET cs1, POST cs1/expire (refused), GET cs1, POST sessions
//   (d) life over, still open:    POST cs1/expire, POST sessions
//   (e) same plan, life left:     GET cs1, POST cs1/expire (refused), GET cs1, GET subscription
//   (e) life over:                POST cs1/expire (refused), GET cs1, GET subscription
// The read already said expired or complete (both final at Stripe), so it is taken as Stripe's answer; with the life
// over by the site's clock the read comes first, and the expire only when it still says open (one call more, there).
const AFTER_D_LIFE_OVER = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"];
const AFTER_D_EARLY_SAME = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"];
const AFTER_D_STILL_OPEN = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "POST /v1/checkout/sessions"];
const AFTER_E_SAME = ["GET /v1/checkout/sessions/cs1", `GET /v1/subscriptions/${SUB}`];
const AFTER_E_LIFE_OVER = ["GET /v1/checkout/sessions/cs1", `GET /v1/subscriptions/${SUB}`];
