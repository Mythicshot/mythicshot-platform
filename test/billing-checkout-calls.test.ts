// The calls POST /api/v1/billing/checkout makes to Stripe, counted and in order, for each state the
// workspace's stored checkout can be in (p5): (a) none stored; (b) the same plan asked again while
// its checkout is open (offered again); (c) another plan chosen while the first plan's checkout is
// open; (d) the stored checkout already expired at Stripe; (e) the stored checkout paid; (f, d1) the
// page's colour scheme: the form of a dark checkout, and a stored checkout of the other scheme. Each case
// also checks what must hold whatever the calls: never two open checkouts for one workspace, a new
// checkout only after Stripe said the stored one expired, a paid one linked and no new one made.
// The prices are read once beforehand, as the Subscribe page's own load reads them, so the lists
// hold only what the checkout itself asks. On both targets. Stripe is the fake of
// test/fake-stripe.ts: no test reaches any network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS, CHECKOUT_LIFE_S } from "../src/billing.ts";
import { COLOR_TOKENS } from "../src/brand-tokens.ts";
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
  const askBody = (body: string) => send(ctx.deps, "POST", BILLING_PATHS.checkout, { headers: { ...sa.headers, "content-type": "application/json" }, body });
  const ask = (plan: "monthly" | "yearly") => askBody(checkoutBody(plan));
  // As the Subscribe page of d1 asks: the plan, the price shown, and the page's scheme.
  const askIn = (plan: "monthly" | "yearly", scheme: unknown) => askBody(JSON.stringify({ ...(JSON.parse(checkoutBody(plan)) as object), scheme }));
  const row = () => ctx.deps.db.first<Json>("SELECT checkout_session_id, stripe_subscription_id, subscription_status FROM workspace WHERE id = ?", [a.workspaceId]);
  // The audit rows written since the last mark, each as "event detail", sorted: what the checkout recorded.
  let marked = new Set<string>();
  const ids = async () => new Set((await ctx.deps.db.all<{ id: string }>("SELECT id FROM audit", [])).map((r) => r.id));
  const mark = async () => { marked = await ids(); };
  const audit = async () => (await ctx.deps.db.all<{ id: string; event: string; detail: string | null }>("SELECT id, event, detail FROM audit", [])).filter((r) => !marked.has(r.id)).map((r) => `${r.event} ${r.detail ?? ""}`.trim()).sort();
  await mark();
  return { ...ctx, stripe: stripe as FakeStripe, a, ask, askIn, askBody, row, mark, audit, advance: (ms: number) => (now += ms) };
}

const STARTED = "billing_checkout_started";
const SECRET_REFUSED = 'billing_answer_refused {"call":"checkout_read","field":"client_secret"}';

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
  await s.mark();
  return { ...s, from: s.stripe.calls.length };
}

/** The checkout's life over by the site's clock (two minutes past it), with the prices read again as the page opened again reads them; the call count from after. */
async function lifeOver(s: Awaited<ReturnType<typeof withStored>>) {
  s.advance((CHECKOUT_LIFE_S + 120) * 1000);
  await pricesOf(s.deps);
  await s.mark();
  s.from = s.stripe.calls.length;
}

describe("the checkout's calls to Stripe, per case", () => {
  it("(a) nothing stored: one call, the new checkout", async () => {
    const s = await site();
    const from = s.stripe.calls.length;
    const r = await s.ask("yearly");
    expect(r.status, r.text).toBe(200);
    expect(await s.audit(), "audit rows").toEqual([STARTED]);
    expect(listed(s.stripe, from)).toEqual(["POST /v1/checkout/sessions"]);
    expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
  });

  it("(b) the same plan again while its checkout is open: one read, offered again", async () => {
    const s = await withStored();
    const r = await s.ask("yearly");
    expect(r.status, r.text).toBe(200);
    expect(await s.audit(), "audit rows").toEqual([]);
    expect(listed(s.stripe, s.from)).toEqual([`GET /v1/checkout/sessions/cs1`]);
    expect((await s.row())!.checkout_session_id).toBe(CS(1));
    expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
  });

  it("(c) another plan while the first plan's checkout is open: the expire (its answer says expired), then the new checkout", async () => {
    const s = await withStored();
    const r = await s.ask("monthly");
    expect(r.status, r.text).toBe(200);
    expect(await s.audit(), "audit rows").toEqual([STARTED]);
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
      expect(await s.audit(), "audit rows").toEqual([STARTED]);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_D_LIFE_OVER);
      expect((await s.row())!.checkout_session_id).toBe(CS(2));
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("expired early (life left by the site's clock), the same plan asked: the read that would offer it again says expired", async () => {
      const s = await withStored();
      s.stripe.sessions.get(CS(1))!.status = "expired";
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(200);
      expect(await s.audit(), "audit rows").toEqual([STARTED]);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_D_EARLY_SAME);
      expect((await s.row())!.checkout_session_id).toBe(CS(2));
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("expired early, another plan asked", async () => {
      const s = await withStored();
      s.stripe.sessions.get(CS(1))!.status = "expired";
      const r = await s.ask("monthly");
      expect(r.status, r.text).toBe(200);
      expect(await s.audit(), "audit rows").toEqual([STARTED]);
      expect(listed(s.stripe, s.from)).toEqual(["POST /v1/checkout/sessions/cs1/expire", "GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"]);
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("its life over by the site's clock but Stripe still holds it open: expired first, then the new checkout", async () => {
      const s = await withStored();
      await lifeOver(s);
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(200);
      expect(await s.audit(), "audit rows").toEqual([STARTED]);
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
        expect(await s.audit(), how).toEqual([STARTED]);
        expect(openCount(s.stripe, s.a.workspaceId), how).toBe(1);
        continue;
      }
      expect(r.status, `${how}: ${r.text}`).toBe(502);
      expect(await s.audit(), how).toEqual([]);
      expect(s.stripe.to("/v1/checkout/sessions"), how).toHaveLength(1);
      expect((await s.row())!.checkout_session_id, how).toBe(CS(1));
    }
  });

  describe("its life over by the site's clock and the first read gives no definite answer: the expire, then the read again if the expire did not say expired (one or two calls more than before)", () => {
    for (const odd of ["500", "odd status"] as const) {
      for (const atStripe of ["open", "expired"] as const) {
        it(`first read ${odd}, ${atStripe} at Stripe`, async () => {
          const s = await withStored();
          await lifeOver(s);
          if (atStripe === "expired") s.stripe.sessions.get(CS(1))!.status = "expired";
          let first = true;
          s.stripe.hook = async (call, answer) => {
            if (!first || call.method !== "GET" || call.path !== `/v1/checkout/sessions/${CS(1)}`) return;
            first = false;
            if (odd === "500") Object.assign(answer, { status: 500, body: { error: { type: "api_error" } } });
            else (answer.body as Json).status = "processing";
          };
          const r = await s.ask("yearly");
          expect(r.status, r.text).toBe(200);
          expect(await s.audit(), "audit rows").toEqual([STARTED]);
          expect(listed(s.stripe, s.from)).toEqual(atStripe === "open" ? AFTER_D_NO_ANSWER_OPEN : AFTER_D_NO_ANSWER_EXPIRED);
          expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
        });
      }
    }
  });

  describe("review M1: with its life over and Stripe still holding it open with a client secret of a refused shape, the refusal rows are those of before", () => {
    it("the expire answers expired: no refusal row (the read first only learns the status), the new checkout made", async () => {
      const s = await withStored();
      await lifeOver(s);
      s.stripe.sessions.get(CS(1))!.client_secret = "bad secret with spaces";
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(200);
      expect(await s.audit(), "audit rows").toEqual([STARTED]);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_D_STILL_OPEN);
    });

    it("the expire answers 500: one refusal row, from the read after the expire, as before; no new checkout", async () => {
      const s = await withStored();
      await lifeOver(s);
      s.stripe.sessions.get(CS(1))!.client_secret = "bad secret with spaces";
      s.stripe.failing.add(`/v1/checkout/sessions/${CS(1)}/expire`);
      const r = await s.ask("yearly");
      expect(r.status, r.text).toBe(502);
      expect(await s.audit(), "audit rows").toEqual([SECRET_REFUSED]);
      expect(listed(s.stripe, s.from)).toEqual(["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "GET /v1/checkout/sessions/cs1"]);
      expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
    });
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
      expect(await s.audit(), "audit rows").toEqual(PAID_ROWS);
      expect(listed(s.stripe, s.from)).toEqual(["POST /v1/checkout/sessions/cs1/expire", "GET /v1/checkout/sessions/cs1", `GET /v1/subscriptions/${SUB}`]);
      await linkedNoNew(s, r);
    });

    it("the same plan asked while its life is left: the read that would offer it again says complete", async () => {
      const s = await paid();
      const r = await s.ask("yearly");
      expect(await s.audit(), "audit rows").toEqual(PAID_ROWS);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_E_SAME);
      await linkedNoNew(s, r);
    });

    it("its life over by the site's clock", async () => {
      const s = await paid();
      await lifeOver(s);
      const r = await s.ask("yearly");
      expect(await s.audit(), "audit rows").toEqual(PAID_ROWS);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_E_LIFE_OVER);
      await linkedNoNew(s, r);
    });
  });
});

describe("(f, d1) the page's colour scheme", () => {
  const token = (name: string) => COLOR_TOKENS.find((t) => t.name === name)!.dark;
  /** What a dark checkout's form has more than a light one's, at its end: the brand's fixed dark ground and button colour, and the mark the read finds it by. */
  const DARK_MORE: [string, string][] = [
    ["branding_settings[background_color]", token("ground")],
    ["branding_settings[button_color]", token("primary")],
    ["metadata[appearance]", "dark"],
  ];
  const lastCreate = (s: { stripe: FakeStripe }) => s.stripe.calls.filter((c) => c.method === "POST" && c.path === "/v1/checkout/sessions").at(-1)!;
  /** A form with its workspace's own values (each site seeds its own) put as placeholders, to compare two sites' forms. */
  const plain = (form: [string, string][]) => form.map(([k, v]) => [k, k === "client_reference_id" ? "WS" : k === "customer_email" ? "EMAIL" : v]);
  /** The Idempotency-Key the code of before makes for a form (src/billing.ts, make): the workspace, the stored checkout, the form's hash. */
  const keyOf = async (ws: string, stored: string, form: [string, string][]) => {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(form))));
    return `checkout_${ws}_${stored}_${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}`;
  };

  it("the dark values are the tokens' own: the dark ground and the dark primary", () => {
    expect(DARK_MORE.slice(0, 2).map(([, v]) => v)).toEqual(["#16121c", "#7352ea"]);
  });

  it("light, no scheme, or anything but exactly \"dark\": the form and its key are those of before, byte for byte, with no branding", async () => {
    const before = await site();
    expect((await before.ask("yearly")).status).toBe(200);
    const was = lastCreate(before);
    expect(was.form!.some(([k]) => k.startsWith("branding_settings") || k.startsWith("metadata"))).toBe(false);
    for (const scheme of ["light", "Dark", "DARK", " dark", "dark ", "#000000", "", 1, 0, true, null, {}, ["dark"], { dark: true }]) {
      const s = await site();
      const r = await s.askIn("yearly", scheme);
      expect(r.status, `${JSON.stringify(scheme)}: ${r.text}`).toBe(200);
      const c = lastCreate(s);
      expect(plain(c.form!), JSON.stringify(scheme)).toEqual(plain(was.form!));
      expect(c.key, JSON.stringify(scheme)).toBe(await keyOf(s.a.workspaceId, "none", c.form!));
    }
  });

  it("dark: the light form with the brand's fixed dark ground and button colour and the mark, so another key; one call, as ever", async () => {
    const light = await site();
    await light.askIn("yearly", "light");
    const was = lastCreate(light);
    const s = await site();
    const from = s.stripe.calls.length;
    const r = await s.askIn("yearly", "dark");
    expect(r.status, r.text).toBe(200);
    expect(await s.audit(), "audit rows").toEqual([STARTED]);
    expect(listed(s.stripe, from)).toEqual(["POST /v1/checkout/sessions"]);
    const c = lastCreate(s);
    expect(plain(c.form!)).toEqual(plain([...was.form!, ...DARK_MORE]));
    expect(c.form!.slice(-3)).toEqual(DARK_MORE);
    // The key hashes the form, so a dark checkout's is another than the light one's of the same moment.
    expect(c.key).toBe(await keyOf(s.a.workspaceId, "none", c.form!));
    expect(c.key).not.toBe(await keyOf(s.a.workspaceId, "none", c.form!.slice(0, -3)));
  });

  it("no colour from the request is ever sent: the only branding values are the two tokens", async () => {
    const s = await site();
    const r = await s.askBody(JSON.stringify({ ...(JSON.parse(checkoutBody("yearly")) as object), scheme: "dark", background_color: "#ff0000" }));
    // Another key than plan, price and scheme is refused as before, and nothing is asked of Stripe.
    expect(r.status).toBe(400);
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(0);
  });

  it("a body of before (plan and price only) is light, and one with scheme as its third key is taken; any other third key is refused", async () => {
    for (const [body, status] of [
      [JSON.stringify({ plan: "yearly", price: "price_FAKE_YEARLY" }), 200],
      [JSON.stringify({ plan: "yearly", price: "price_FAKE_YEARLY", scheme: "dark" }), 200],
      [JSON.stringify({ plan: "yearly", price: "price_FAKE_YEARLY", theme: "dark" }), 400],
      [JSON.stringify({ plan: "yearly", scheme: "dark" }), 400],
      [JSON.stringify({ plan: "yearly", price: "price_FAKE_YEARLY", scheme: "dark", x: 1 }), 400],
    ] as const) {
      const s = await site();
      expect((await s.askBody(body)).status, body).toBe(status);
    }
  });

  describe("a stored checkout open, the same plan asked from a page in the other scheme: never handed back, closed by the safe path and made again in the page's scheme", () => {
    async function storedIn(scheme: "light" | "dark") {
      const s = await site();
      expect((await s.askIn("yearly", scheme)).status).toBe(200);
      await s.mark();
      return { ...s, from: s.stripe.calls.length };
    }

    for (const [was, now] of [["light", "dark"], ["dark", "light"]] as const) {
      it(`${was} open, ${now} asked: the read (as before), the expire, the new checkout`, async () => {
        const s = await storedIn(was);
        const r = await s.askIn("yearly", now);
        expect(r.status, r.text).toBe(200);
        expect(r.json.client_secret).not.toBe(s.stripe.sessions.get(CS(1))!.client_secret);
        expect(await s.audit(), "audit rows").toEqual([STARTED]);
        // Before d1 the same plan asked again was ["GET cs1"], offered again whatever the page's scheme.
        expect(listed(s.stripe, s.from)).toEqual(["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "POST /v1/checkout/sessions"]);
        expect(s.stripe.sessions.get(CS(1))!.status).toBe("expired");
        expect((await s.row())!.checkout_session_id).toBe(CS(2));
        expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
        const made = lastCreate(s).form!;
        expect(made.filter(([k]) => k.startsWith("branding_settings") || k.startsWith("metadata")), now).toEqual(now === "dark" ? DARK_MORE : []);
      });

      it(`${was} open, ${was} asked: offered again with one read, as before`, async () => {
        const s = await storedIn(was);
        const r = await s.askIn("yearly", was);
        expect(r.status, r.text).toBe(200);
        expect(r.json.client_secret).toBe(s.stripe.sessions.get(CS(1))!.client_secret);
        expect(await s.audit(), "audit rows").toEqual([]);
        expect(listed(s.stripe, s.from)).toEqual(["GET /v1/checkout/sessions/cs1"]);
        expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
      });
    }

    it("a light checkout of before (no scheme sent) is light: offered again to a light page, replaced for a dark one", async () => {
      const s = await site();
      expect((await s.ask("yearly")).status).toBe(200);
      await s.mark();
      let from = s.stripe.calls.length;
      expect((await s.ask("yearly")).status).toBe(200);
      expect(listed(s.stripe, from)).toEqual(["GET /v1/checkout/sessions/cs1"]);
      from = s.stripe.calls.length;
      expect((await s.askIn("yearly", "dark")).status).toBe(200);
      expect(listed(s.stripe, from)).toEqual(["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "POST /v1/checkout/sessions"]);
    });

    it("the expire gives no definite answer: 502, no new checkout, the stored one kept (never two open)", async () => {
      const s = await storedIn("light");
      s.stripe.failing.add(`/v1/checkout/sessions/${CS(1)}/expire`);
      const r = await s.askIn("yearly", "dark");
      expect(r.status, r.text).toBe(502);
      expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
      expect((await s.row())!.checkout_session_id).toBe(CS(1));
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
    });

    it("paid meanwhile (its notice not yet here): linked and answered already_subscribed, no new checkout, as before", async () => {
      const s = await storedIn("dark");
      s.stripe.subscription(SUB, CUS, "active", { price: YEARLY_PRICE });
      s.stripe.complete(CS(1), CUS, SUB);
      const r = await s.askIn("yearly", "light");
      expect(r.status, r.text).toBe(409);
      expect(r.json.error).toBe("already_subscribed");
      expect(await s.audit(), "audit rows").toEqual(PAID_ROWS);
      expect(listed(s.stripe, s.from)).toEqual(AFTER_E_SAME);
      expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
    });

    it("the switch is counted as any new checkout (LIMITS_BILLING.checkout), the read as a reuse", async () => {
      const s = await storedIn("light");
      let last = 0;
      for (let i = 0; i < 40; i++) {
        const r = await s.askIn("yearly", i % 2 === 0 ? "dark" : "light");
        last = r.status;
        if (r.status === 429) break;
      }
      expect(last).toBe(429);
      expect(openCount(s.stripe, s.a.workspaceId)).toBe(1);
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
// over by the site's clock the read comes first, and the expire only when it does not say expired or complete. Slower
// than before in two cases, both after the life is over: Stripe still holds it open (one call more), and the first read
// gives no definite answer (one call more when the expire then says expired, else the read after it too: one more).
// The read first only learns the status: it records no refusal row (review M1), so every audit row is as before.
const AFTER_D_LIFE_OVER = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"];
const AFTER_D_EARLY_SAME = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"];
const AFTER_D_STILL_OPEN = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "POST /v1/checkout/sessions"];
const AFTER_E_SAME = ["GET /v1/checkout/sessions/cs1", `GET /v1/subscriptions/${SUB}`];
const AFTER_E_LIFE_OVER = ["GET /v1/checkout/sessions/cs1", `GET /v1/subscriptions/${SUB}`];
const AFTER_D_NO_ANSWER_OPEN = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "POST /v1/checkout/sessions"];
const AFTER_D_NO_ANSWER_EXPIRED = ["GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions/cs1/expire", "GET /v1/checkout/sessions/cs1", "POST /v1/checkout/sessions"];
// The rows a paid checkout's link writes (as its notice would), the same in every (e) case.
const PAID_ROWS = ['billing_changed {"status":"active","was":"none","cancelling":0,"linked":1,"plan":"yearly","plan_was":"none"}'];
