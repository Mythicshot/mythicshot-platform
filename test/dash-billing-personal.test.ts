// The dashboard's billing screens with the Personal plan (STRIPE_PRICE_ID_PERSONAL): the Subscribe
// page of the approved mockup (.personal-subscribe-mockup.html, three options; two without the
// yearly price), its script that asks for the plan chosen by name, the Billing card's title of a
// Personal subscription and the trial's sentence, the return page's sentence for a Personal
// subscriber, and the routes that serve each variant. Without the setting every page and script
// is the one of before (test/billing-personal.test.ts pins them byte for byte).
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import {
  RETURN_HTML,
  RETURN_JS,
  RETURN_PERSONAL_DONE,
  RETURN_PERSONAL_JS,
  SUBSCRIBE_JS,
  SUBSCRIBE_PERSONAL_WORDS,
  SUBSCRIBE_WORDS,
  billingScript,
  monthsFreeWords,
  subscribeHtml,
  subscribeSummary,
  trialTextOf,
} from "../src/dash/billing.ts";
import { SUBSCRIBE_CSP } from "../src/dash/routes.ts";
import { ACCOUNT_PAGE_HEADERS } from "../src/pages.ts";
import { send } from "./bundle.ts";
import { withoutSourceLine } from "./dash-checks.ts";
import { vi } from "vitest";
import { BILLING_ALL, BILLING_PERSONAL, OFFER_MONTHLY, OFFER_PERSONAL, OFFER_PERSONAL_NO_YEARLY, OFFER_YEARLY, PERSONAL_PRICE, YEARLY_PRICE, withBilling } from "./fake-stripe.ts";

// The pages and scripts as a site serves them for the fake's prices: made from what Stripe gives, never a constant.
const SUBSCRIBE_HTML = subscribeHtml(OFFER_MONTHLY);
const SUBSCRIBE_PERSONAL_HTML = subscribeHtml(OFFER_PERSONAL);
const SUBSCRIBE_PERSONAL_NO_YEARLY_HTML = subscribeHtml(OFFER_PERSONAL_NO_YEARLY);
const BILLING_JS = billingScript(OFFER_MONTHLY);
const BILLING_YEARLY_JS = billingScript(OFFER_YEARLY);
const BILLING_PERSONAL_JS = billingScript(OFFER_PERSONAL);
const BILLING_PERSONAL_NO_YEARLY_JS = billingScript(OFFER_PERSONAL_NO_YEARLY);
const MONTHLY_SUMMARY = subscribeSummary(OFFER_MONTHLY);
import { FakeDocument, type FakeElement } from "./pages-dom.ts";

type Json = Record<string, any>;

/** The text a page shows: every text between tags, trimmed, in order. */
const texts = (html: string) => [...(html.includes("source") ? withoutSourceLine(html) : html).replace(/<script[\s\S]*?<\/script>/g, "").matchAll(/>([^<]+)</g)].map((m) => m[1].trim()).filter((t) => t !== "");

/**
 * The approved mockup's choice, exactly as it draws it (its one empty line left out). The mockup,
 * approved on 2026-11-28, is no longer in the worktree; these are its three option lines and its
 * summary sentence, pasted exactly as they were used:
 *
 *   <p class="sub" id="subscribe-summary">Choose a plan. Tax is added where it applies. Cancel any time.</p>
 *   <label class="plan-option"><input type="radio" name="plan" id="plan-personal" value="personal"><span class="plan-text"><span class="plan-name">Personal</span><span class="plan-price">$36 a year</span><span class="tag ok plan-note">1 GB</span></span></label>
 *   <label class="plan-option"><input type="radio" name="plan" id="plan-yearly" value="yearly" checked><span class="plan-text"><span class="plan-name">Essentials, yearly</span><span class="plan-price">$70 a year</span><span class="tag ok plan-note">5 GB</span> <span class="tag ok plan-note">2 months free</span></span></label>
 *   <label class="plan-option"><input type="radio" name="plan" id="plan-monthly" value="monthly"><span class="plan-text"><span class="plan-name">Essentials, monthly</span><span class="plan-price">$7 a month</span><span class="tag ok plan-note">5 GB</span></span></label>
 *
 * Its heading was "Subscribe to Mythicshot".
 */
const MOCKUP_CHOICE = `  <fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">
  <label class="plan-option"><input type="radio" name="plan" id="plan-personal" value="personal"><span class="plan-text"><span class="plan-name">Personal</span><span class="plan-price">$36 a year</span><span class="tag ok plan-note">1 GB</span></span></label>
  <label class="plan-option"><input type="radio" name="plan" id="plan-yearly" value="yearly" checked><span class="plan-text"><span class="plan-name">Essentials, yearly</span><span class="plan-price">$70 a year</span><span class="tag ok plan-note">5 GB</span> <span class="tag ok plan-note">2 months free</span></span></label>
  <label class="plan-option"><input type="radio" name="plan" id="plan-monthly" value="monthly"><span class="plan-text"><span class="plan-name">Essentials, monthly</span><span class="plan-price">$7 a month</span><span class="tag ok plan-note">5 GB</span></span></label>
  </fieldset>
`;
/** The mockup's choice as the page draws it now: each option carries the price id it states (the fake's), which the checkout names. */
const SHOWN_CHOICE = MOCKUP_CHOICE.replace('value="personal"', 'value="personal" data-price="price_FAKE_PERSONAL"').replace('value="yearly"', 'value="yearly" data-price="price_FAKE_YEARLY"').replace('value="monthly"', 'value="monthly" data-price="price_FAKE"');
/** The box of a page of one plan carries its plan and price. */
const ONE_PLAN_BOX = '<div class="checkout" id="checkout" data-plan="monthly" data-price="price_FAKE"></div>';

describe("the Subscribe page with the Personal plan", () => {
  it("holds the mockup's words exactly", () => {
    expect(SUBSCRIBE_PERSONAL_WORDS).toEqual({
      heading: "Subscribe to Mythicshot",
      summary: "Choose a plan. Tax is added where it applies. Cancel any time.",
      personal: "Personal",
      personalNote: "1 GB",
      yearly: "Essentials, yearly",
      essentialsNote: "5 GB",
      monthly: "Essentials, monthly",
    });
    // The prices beside them are Stripe's (here the fake's), and the yearly note says the months it saves.
    expect(monthsFreeWords(2)).toBe("2 months free");
  });

  it("is the mockup: its heading, its summary and its three options in its order, the yearly one chosen, above the box; otherwise the page of before", () => {
    const html = SUBSCRIBE_PERSONAL_HTML;
    expect(html).toContain('<h1 id="h-page" tabindex="-1">Subscribe to Mythicshot</h1>');
    expect(html).toContain('<p class="sub" id="subscribe-summary">Choose a plan. Tax is added where it applies. Cancel any time.</p>');
    expect(html).toContain(SHOWN_CHOICE);
    expect(html.indexOf('id="subscribe-message"')).toBeLessThan(html.indexOf('id="plan-choice"'));
    expect(html.indexOf('id="plan-choice"')).toBeLessThan(html.indexOf('<div class="checkout" id="checkout"></div>'));
    // Everything else is the page without the setting.
    expect(html.replace(SHOWN_CHOICE, "").replace(">Subscribe to Mythicshot<", `>${SUBSCRIBE_WORDS.heading}<`).replace(SUBSCRIBE_PERSONAL_WORDS.summary, MONTHLY_SUMMARY).replace('<div class="checkout" id="checkout"></div>', ONE_PLAN_BOX)).toBe(SUBSCRIBE_HTML);
    expect(texts(html)).not.toContain(MONTHLY_SUMMARY);
  });

  it("without the yearly price shows the two that exist, Personal and monthly, monthly chosen, in the mockup's words", () => {
    const html = SUBSCRIBE_PERSONAL_NO_YEARLY_HTML;
    const group = html.match(/<fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">([\s\S]*?)<\/fieldset>/)![1];
    expect([...group.matchAll(/<input [^>]*>/g)].map((m) => m[0])).toEqual(['<input type="radio" name="plan" id="plan-personal" value="personal" data-price="price_FAKE_PERSONAL">', '<input type="radio" name="plan" id="plan-monthly" value="monthly" data-price="price_FAKE" checked>']);
    const labels = [...group.matchAll(/<label class="plan-option">([\s\S]*?)<\/label>/g)].map((m) => texts(`<p>${m[1]}</p>`));
    expect(labels).toEqual([["Personal", "$36 a year", "1 GB"], ["Essentials, monthly", "$7 a month", "5 GB"]]);
    expect(html).toContain(">Subscribe to Mythicshot<");
    expect(html.replace(/  <fieldset[\s\S]*?<\/fieldset>\n/, "")).toBe(SUBSCRIBE_PERSONAL_HTML.replace(SHOWN_CHOICE, ""));
  });

  it("no style attribute, no inline script or handler, no key, no price but the ones the options carry, nothing from elsewhere", () => {
    for (const [name, text] of Object.entries({ SUBSCRIBE_PERSONAL_HTML, SUBSCRIBE_PERSONAL_NO_YEARLY_HTML, SUBSCRIBE_JS, RETURN_PERSONAL_JS, BILLING_PERSONAL_JS, BILLING_PERSONAL_NO_YEARLY_JS })) {
      expect(text.replace(/ data-price="price_[A-Za-z0-9_]+"/g, ""), name).not.toMatch(/\b(?:pk|rk|sk)_(?:test|live)|whsec_|price_/);
      expect(text, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      if (name.endsWith("_HTML")) {
        expect(text, name).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
        expect(text, name).not.toMatch(/style="/);
        for (const tag of text.match(/<script[^>]*>/g) ?? []) expect(tag).toMatch(/ src="/);
        expect([...text.matchAll(/(?:src|href)="(https?:[^"]*)"/g)].map((m) => m[1])).toEqual([...SUBSCRIBE_HTML.matchAll(/(?:src|href)="(https?:[^"]*)"/g)].map((m) => m[1]));
      } else {
        expect(text, name).not.toMatch(/\.on[a-z]+\s*=[^=]|setAttribute\(\s*"on/);
      }
    }
  });

  it("its one script's choice, run: the checked option's plan and price, by its id (never its value); none checked, the box's own (a page of one plan)", () => {
    const body = SUBSCRIBE_JS.match(/  var OPTIONS = [\s\S]*?\n  function chosen\(\) \{[\s\S]*?\n  }\n/)![0];
    const input = (id: string, checked: string | null) => ({ checked: id === checked, value: "price_WRONG", getAttribute: (n: string) => (n === "data-price" ? `price_${id.slice(5)}` : null) });
    const run = (ids: string[], checked: string | null, box: Record<string, string> = {}) =>
      new Function("$", `${body}\nreturn chosen();`)((id: string) => (id === "checkout" ? { getAttribute: (n: string) => box[n] ?? null } : ids.includes(id) ? input(id, checked) : null));
    const three = ["plan-personal", "plan-yearly", "plan-monthly"];
    expect([run(three, "plan-personal"), run(three, "plan-yearly"), run(three, "plan-monthly")]).toEqual([
      { plan: "personal", price: "price_personal" },
      { plan: "yearly", price: "price_yearly" },
      { plan: "monthly", price: "price_monthly" },
    ]);
    expect(run([], null, { "data-plan": "monthly", "data-price": "price_FAKE" })).toEqual({ plan: "monthly", price: "price_FAKE" });
    expect(run(three, null)).toBeNull();
    expect(SUBSCRIBE_JS).not.toMatch(/\.value\b|textContent\s*=\s*"|createTextNode|innerText/);
  });
});

/** Runs a billing script's Account page card against a fake page with this state: the card's text. */
async function cardText(js: string, state: Json): Promise<string> {
  const doc = new FakeDocument("<html><body></body></html>");
  let card: FakeElement | null = null;
  const make = (t: string) => {
    const e = doc.createElement(t);
    Object.defineProperty(e, "id", { get: () => e.getAttribute("id") ?? "", set: (v: string) => e.setAttribute("id", v) });
    return e;
  };
  const container = { insertBefore: (c: FakeElement) => void (card = c) };
  const details = { parentNode: { parentNode: container, nextSibling: null } };
  const shim = {
    createElement: make,
    createTextNode: (t: string) => doc.createTextNode(t),
    getElementById: (id: string) => (id === "h-details" ? details : null),
    querySelector: () => null,
    body: { getAttribute: () => "account" },
  };
  const dash = { api: async () => ({ status: 200, data: state }), formatBytes: (n: number) => `${Math.round(n / 1024 / 1024)} MB`, failure: () => "" };
  new Function("document", "location", "Dash", js)(shim, { pathname: "/account" }, dash);
  await new Promise((r) => setTimeout(r, 0));
  return card === null ? "" : (card as FakeElement).textContent;
}

describe("the Billing card", () => {
  const subscribed = { state: "subscribed", used_bytes: 10, allowance_bytes: 1_073_741_824, next_payment_at: Date.UTC(2027, 1, 21), manage: true };

  it("titles a Personal subscription with its own name and period on every site, and every other subscription by its plan and period, never an amount", async () => {
    for (const js of [BILLING_JS, BILLING_YEARLY_JS, BILLING_PERSONAL_JS, BILLING_PERSONAL_NO_YEARLY_JS, billingScript(null)]) {
      expect(await cardText(js, { ...subscribed, plan: "Mythicshot Personal", interval: "year" })).toMatch(/^Mythicshot Personal, yearly/);
      expect(await cardText(js, { ...subscribed, state: "ending", ends_at: Date.UTC(2027, 1, 21), plan: "Mythicshot Personal", interval: "year" })).toMatch(/^Mythicshot Personal, yearly/);
      expect(await cardText(js, { ...subscribed, plan: "Mythicshot Essentials", interval: "year" })).toMatch(/^Mythicshot Essentials, yearly/);
      expect(await cardText(js, { ...subscribed, plan: "Mythicshot Essentials", interval: "month" })).toMatch(/^Mythicshot Essentials, monthly/);
      expect(await cardText(js, { ...subscribed, plan: "Mythicshot Essentials" })).toMatch(/^Mythicshot Essentials, monthly/);
      expect(await cardText(js, { ...subscribed, plan: "Mythicshot Essentials" })).not.toMatch(/\$\d/);
    }
  });

  it("the trial card on a site that sells Personal names every plan on sale; without Personal it is the sentence of before", async () => {
    const trial = { state: "trial", plan: "Mythicshot Essentials", used_bytes: 10, allowance_bytes: 104_857_600, trial_ends_at: Date.UTC(2027, 1, 21), days_left: 40, removed_at: Date.UTC(2027, 1, 22) };
    expect(await cardText(BILLING_PERSONAL_JS, trial)).toContain("Subscribe to Mythicshot Personal for $36 a year (1 GB) or Mythicshot Essentials for $7 a month or $70 a year (5 GB) and keep everything.");
    expect(await cardText(BILLING_PERSONAL_NO_YEARLY_JS, trial)).toContain("Subscribe to Mythicshot Personal for $36 a year (1 GB) or Mythicshot Essentials for $7 a month (5 GB) and keep everything.");
    expect(await cardText(BILLING_YEARLY_JS, trial)).toContain("Subscribe for $7 a month or $70 a year to get 5 GB and keep everything.");
    expect(await cardText(BILLING_JS, trial)).toContain("Subscribe for $7 a month to get 5 GB and keep everything.");
    // The Personal scripts are the yearly and monthly ones with that sentence alone in place.
    const enc = (w: string) => JSON.stringify(w).slice(1, -1);
    // (Plan 14: and the Change plan box's words, null on a site without the Personal plan.)
    const box = (js: string) => js.replace(/\n  var CHANGE = [^\n]*;\n/, "\n  var CHANGE = null;\n");
    expect(box(BILLING_PERSONAL_JS.replace(enc(trialTextOf(OFFER_PERSONAL)), enc("Subscribe for $7 a month or $70 a year to get 5 GB and keep everything.")))).toBe(BILLING_YEARLY_JS);
    expect(box(BILLING_PERSONAL_NO_YEARLY_JS.replace(enc(trialTextOf(OFFER_PERSONAL_NO_YEARLY)), enc("Subscribe for $7 a month to get 5 GB and keep everything.")))).toBe(BILLING_JS);
    // With the prices not known right now, the sentence names no amount.
    expect(await cardText(billingScript(null), trial)).toContain("Subscribe to keep everything.");
  });
});

describe("the return page with the Personal plan", () => {
  /** Runs a return script against a fake page whose state answer is `state`: the done card's sentence and which card shows. */
  async function returned(js: string, state: Json) {
    const doc = new FakeDocument(withoutSourceLine(RETURN_HTML));
    const shim = { getElementById: (id: string) => doc.getElementById(id) };
    for (const card of ["return-waiting", "return-done", "return-left"]) {
      const el = doc.getElementById(card)!;
      (el as unknown as { querySelector: (s: string) => FakeElement | null }).querySelector = (sel: string) => (sel === "p.sub" ? (el.all().find((e) => e.tagName === "p" && e.className === "sub") ?? null) : null);
    }
    const dash = { api: async () => ({ status: 200, data: state }), failure: () => "", start: (f: () => void) => f() };
    new Function("document", "location", "Dash", "setTimeout", js)(shim, { search: "" }, dash, () => 0);
    await new Promise((r) => setTimeout(r, 0));
    const done = doc.getElementById("return-done")!;
    return { shown: !done.hidden, sentence: done.all().find((e) => e.tagName === "p" && e.className === "sub")!.textContent };
  }

  it("tells a Personal subscriber its own 1 GB, and everyone else the sentence of before", async () => {
    expect(RETURN_PERSONAL_DONE).toBe("You now have 1 GB. Your receipt is on its way by email from Link.");
    expect(await returned(RETURN_PERSONAL_JS, { state: "subscribed", plan: "Mythicshot Personal" })).toEqual({ shown: true, sentence: RETURN_PERSONAL_DONE });
    expect(await returned(RETURN_PERSONAL_JS, { state: "subscribed", plan: "Mythicshot Essentials" })).toEqual({ shown: true, sentence: "You now have 5 GB. Your receipt is on its way by email from Link." });
    expect(await returned(RETURN_JS, { state: "subscribed", plan: "Mythicshot Essentials" })).toEqual({ shown: true, sentence: "You now have 5 GB. Your receipt is on its way by email from Link." });
    // Nothing else of the script differs.
    expect(RETURN_PERSONAL_JS.replace(/\n  var PERSONAL = .*\n  var DONE_PERSONAL = .*/, "").replace(/\n        \/\/ A Personal subscriber[^\n]*\n[^\n]*\n[^\n]*/, "")).toBe(RETURN_JS);
  });
});

describe("the routes with the Personal plan", () => {
  it("serve the Personal pages and scripts at the same paths, the Subscribe page under the same policy", async () => {
    for (const [billing, page, script, billingJs] of [[BILLING_ALL, SUBSCRIBE_PERSONAL_HTML, SUBSCRIBE_JS, BILLING_PERSONAL_JS], [BILLING_PERSONAL, SUBSCRIBE_PERSONAL_NO_YEARLY_HTML, SUBSCRIBE_JS, BILLING_PERSONAL_NO_YEARLY_JS]] as const) {
      const { deps } = await makeDeps();
      withBilling(deps, billing);
      const res = await send(deps, "GET", "/billing/subscribe");
      expect(res.status).toBe(200);
      expect(Object.fromEntries(res.headers.entries())).toEqual({ ...ACCOUNT_PAGE_HEADERS, "content-security-policy": SUBSCRIBE_CSP, "content-type": "text/html; charset=utf-8" });
      expect(withoutSourceLine(res.text)).toBe(withoutSourceLine(page));
      // Price ids only as the options' data-price values.
      expect(res.text.replace(/ data-price="price_[A-Za-z0-9_]+"/g, "")).not.toMatch(/price_/);
      void [PERSONAL_PRICE, YEARLY_PRICE];
      expect((await send(deps, "GET", "/dash/billing-subscribe.js")).text).toBe(script);
      expect((await send(deps, "GET", "/dash/billing.js")).text).toBe(billingJs);
      expect(withoutSourceLine((await send(deps, "GET", "/billing/return")).text)).toBe(withoutSourceLine(RETURN_HTML));
      expect((await send(deps, "GET", "/dash/billing-return.js")).text).toBe(RETURN_PERSONAL_JS);
    }
  });

  it("a Personal price Stripe does not have serves the pages of a site without it; the return script still knows a Personal subscriber", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps } = await makeDeps();
    const stripe = withBilling(deps, BILLING_ALL);
    stripe.prices.set(PERSONAL_PRICE, "missing");
    // The Subscribe page reads the prices; the billing script answers from what is kept (it never waits for Stripe).
    expect((await send(deps, "GET", "/billing/subscribe")).text).not.toContain('id="plan-personal"');
    expect((await send(deps, "GET", "/dash/billing-subscribe.js")).text).toBe(SUBSCRIBE_JS);
    expect((await send(deps, "GET", "/dash/billing.js")).text).toBe(BILLING_YEARLY_JS);
    expect((await send(deps, "GET", "/dash/billing-return.js")).text).toBe(RETURN_PERSONAL_JS);
    vi.restoreAllMocks();
  });
});
