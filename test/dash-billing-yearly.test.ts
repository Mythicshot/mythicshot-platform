// The dashboard's billing screens on a site that sells the yearly price too (0.1.76): the
// Subscribe page with its choice of plan, its script, and the billing script's card, in the
// owner's approved words only; and without the setting every page and script as before, byte
// for byte. Under the same loosened policy as before, with no style attribute, no inline script
// and nothing loaded from anywhere new.
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { PRICES_UNKNOWN, RETURN_HTML, SUBSCRIBE_JS, SUBSCRIBE_YEARLY_WORDS, billingScript, monthsFreeWords, subscribeHtml, subscribeSummary, trialTextOf } from "../src/dash/billing.ts";
import { SUBSCRIBE_CSP } from "../src/dash/routes.ts";
import { DASH_CSS } from "../src/dash/style.ts";
import { ACCOUNT_PAGE_HEADERS } from "../src/pages.ts";
import { send } from "./bundle.ts";
import { withoutSourceLine } from "./dash-checks.ts";
import { BILLING, BILLING_YEARLY, OFFER_MONTHLY, OFFER_YEARLY, YEARLY_PRICE, withBilling } from "./fake-stripe.ts";

// The pages and scripts as a site serves them for the fake's prices: made from what Stripe gives, never a constant.
const SUBSCRIBE_HTML = subscribeHtml(OFFER_MONTHLY);
const SUBSCRIBE_YEARLY_HTML = subscribeHtml(OFFER_YEARLY);
const BILLING_JS = billingScript(OFFER_MONTHLY);
const BILLING_YEARLY_JS = billingScript(OFFER_YEARLY);
const MONTHLY_SUMMARY = subscribeSummary(OFFER_MONTHLY);
const YEARLY_SUMMARY = subscribeSummary(OFFER_YEARLY);
const YEARLY_CARD_WORDS = { trialText: trialTextOf(OFFER_YEARLY), planTitleYearly: "Mythicshot Essentials, yearly" };

/** The text a page shows: every text between tags, trimmed, in order. */
const texts = (html: string) => [...(html.includes("source") ? withoutSourceLine(html) : html).replace(/<script[\s\S]*?<\/script>/g, "").matchAll(/>([^<]+)</g)].map((m) => m[1].trim()).filter((t) => t !== "");

describe("the Subscribe page with the yearly price", () => {
  it("holds the approved words exactly", () => {
    expect(SUBSCRIBE_YEARLY_WORDS).toEqual({ yearly: "Yearly", monthly: "Monthly" });
    // The words that name a price, with the fake's prices as Stripe gives them.
    expect(YEARLY_SUMMARY).toBe("$7 a month or $70 a year, plus tax where it applies. 5 GB for tours, images and clips. Cancel any time.");
    expect(monthsFreeWords(2)).toBe("2 months free");
    expect(YEARLY_CARD_WORDS).toEqual({
      trialText: "Subscribe for $7 a month or $70 a year to get 5 GB and keep everything.",
      planTitleYearly: "Mythicshot Essentials, yearly",
    });
  });

  it("shows only the approved new words: the summary in place of today's, and the choice's five, nothing else changed", () => {
    const before = texts(SUBSCRIBE_HTML);
    const now = texts(SUBSCRIBE_YEARLY_HTML);
    const replaced = before.map((t) => (t === MONTHLY_SUMMARY ? YEARLY_SUMMARY : t));
    const added = now.filter((t) => !replaced.includes(t));
    expect(added).toEqual(["Yearly", "$70 a year", "2 months free", "Monthly", "$7 a month"]);
    expect(now.filter((t) => !added.includes(t))).toEqual(replaced);
    expect(now).not.toContain(MONTHLY_SUMMARY);
  });

  it("the choice is a group of two real radio inputs named by the page's heading, yearly first and chosen, above the box", () => {
    const html = SUBSCRIBE_YEARLY_HTML;
    const group = html.match(/<fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">([\s\S]*?)<\/fieldset>/);
    expect(group).not.toBeNull();
    expect(html).toContain('<h1 id="h-page" tabindex="-1">Subscribe to Mythicshot Essentials</h1>');
    const inputs = [...group![1].matchAll(/<input [^>]*>/g)].map((m) => m[0]);
    // Each carries the price id stated beside it, which the checkout names.
    expect(inputs).toEqual(['<input type="radio" name="plan" id="plan-yearly" value="yearly" data-price="price_FAKE_YEARLY" checked>', '<input type="radio" name="plan" id="plan-monthly" value="monthly" data-price="price_FAKE">']);
    // Each input is inside its own label, so the whole option is its name and its target.
    const labels = [...group![1].matchAll(/<label class="plan-option">([\s\S]*?)<\/label>/g)].map((m) => m[1]);
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain(inputs[0]);
    expect(labels[1]).toContain(inputs[1]);
    expect(texts(`<p>${labels[0]}</p>`)).toEqual(["Yearly", "$70 a year", "2 months free"]);
    expect(texts(`<p>${labels[1]}</p>`)).toEqual(["Monthly", "$7 a month"]);
    // Above the box Stripe's form mounts in, below the message line.
    expect(html.indexOf('id="subscribe-message"')).toBeLessThan(html.indexOf('id="plan-choice"'));
    expect(html.indexOf('id="plan-choice"')).toBeLessThan(html.indexOf('<div class="checkout" id="checkout"></div>'));
  });

  it("is otherwise the page of before: the same scripts in the same order, no style attribute, no inline script or handler, no key, nothing from elsewhere", () => {
    // The page of one plan carries its plan and price on the box; the page with the choice on each option.
    expect(SUBSCRIBE_YEARLY_HTML.replace(/  <fieldset class="plan-choice"[\s\S]*?<\/fieldset>\n/, "").replace(YEARLY_SUMMARY, MONTHLY_SUMMARY).replace('<div class="checkout" id="checkout"></div>', '<div class="checkout" id="checkout" data-plan="monthly" data-price="price_FAKE"></div>')).toBe(SUBSCRIBE_HTML);
    for (const [name, text] of Object.entries({ SUBSCRIBE_YEARLY_HTML, SUBSCRIBE_JS, BILLING_YEARLY_JS })) {
      // Price ids appear only as the page's data-price values, never a key or a secret.
      expect(text.replace(/ data-price="price_[A-Za-z0-9_]+"/g, ""), name).not.toMatch(/\b(?:pk|rk|sk)_(?:test|live)|whsec_|price_/);
      expect(text, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
      if (name.endsWith("_HTML")) {
        expect(text, name).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
        expect(text, name).not.toMatch(/style="/);
        for (const tag of text.match(/<script[^>]*>/g) ?? []) expect(tag).toMatch(/ src="/);
      } else {
        expect(text, name).not.toMatch(/\.on[a-z]+\s*=[^=]|setAttribute\(\s*"on/);
      }
    }
    expect([...SUBSCRIBE_YEARLY_HTML.matchAll(/(?:src|href)="(https?:[^"]*)"/g)].map((m) => m[1])).toEqual([...SUBSCRIBE_HTML.matchAll(/(?:src|href)="(https?:[^"]*)"/g)].map((m) => m[1]));
  });

  it("its one script asks for the plan chosen and the price the page shows for it, and writes no text but the page's sentence for prices not known", () => {
    expect(SUBSCRIBE_JS).toContain('Dash.api("POST", "/api/v1/billing/checkout", { plan: c.plan, price: c.price, scheme: c.scheme })');
    expect(SUBSCRIBE_JS).toContain('input.getAttribute("data-price")');
    expect(SUBSCRIBE_JS).toContain("createEmbeddedCheckoutPage({ clientSecret: secret })");
    expect(SUBSCRIBE_JS).toContain('checkout.mount("#checkout")');
    expect(SUBSCRIBE_JS).not.toMatch(/\.value\b|textContent\s*=\s*"|createTextNode|innerText/);
    // The navigations: to the Account page when the workspace is subscribed already, the page again when the price changed, and a reload from the browser's cache.
    expect(SUBSCRIBE_JS.match(/location\.[a-z]+\([^)]*\)/g)).toEqual(["location.reload()", 'location.replace("/account")', "location.replace(CHANGED)", "location.reload()"]);
    expect(SUBSCRIBE_JS).toContain('var CHANGED = "/billing/subscribe?changed=1";');
    expect(SUBSCRIBE_JS).not.toMatch(/localStorage|sessionStorage|history|location\.(?:href|search|hash)/);
  });

  it("without the yearly price the billing script differs from the yearly one only in the trial's sentence", () => {
    const enc = (w: string) => JSON.stringify(w).slice(1, -1);
    expect(BILLING_JS).toContain(enc("Subscribe for $7 a month to get 5 GB and keep everything."));
    expect(BILLING_JS).not.toContain(enc(YEARLY_CARD_WORDS.trialText));
    // Since the Personal plan, a Personal subscription's title comes first (test/dash-billing-personal.test.ts).
    expect(BILLING_JS.match(/title\.textContent = typeof s\.price === "string" && typeof s\.plan === "string" \? s\.plan \+ ", " \+ s\.price : s\.plan === W\.personalName \? W\.planTitlePersonal : s\.interval === "year" \? W\.planTitleYearly : W\.planTitle;/g)).toHaveLength(2);
    expect(BILLING_JS).toContain(enc("Mythicshot Essentials, yearly"));
  });

  it("the billing script's card takes the trial sentence naming both prices and the title of the subscription's own plan", () => {
    const enc = (w: string) => JSON.stringify(w).slice(1, -1);
    expect(BILLING_YEARLY_JS).toContain(enc("Subscribe for $7 a month or $70 a year to get 5 GB and keep everything."));
    expect(BILLING_YEARLY_JS).not.toContain(enc("Subscribe for $7 a month to get 5 GB and keep everything."));
    expect(BILLING_YEARLY_JS).toContain(enc("Mythicshot Essentials, monthly"));
    expect(BILLING_YEARLY_JS).toContain(enc("Mythicshot Essentials, yearly"));
    expect(BILLING_YEARLY_JS.match(/title\.textContent = typeof s\.price === "string" && typeof s\.plan === "string" \? s\.plan \+ ", " \+ s\.price : s\.plan === W\.personalName \? W\.planTitlePersonal : s\.interval === "year" \? W\.planTitleYearly : W\.planTitle;/g)).toHaveLength(2);
    // Nothing else of the script differs from the one without the setting.
    expect(BILLING_YEARLY_JS.replace(enc(YEARLY_CARD_WORDS.trialText), enc("Subscribe for $7 a month to get 5 GB and keep everything."))).toBe(BILLING_JS);
  });

  it("the stylesheet draws the choice with the brand's tokens only, wrapping to one above the other on a phone", () => {
    const rules = [...DASH_CSS.matchAll(/^(\.plan-[a-z-]+(?:[: ][^{]*)?) \{([^}]*)\}/gm)];
    expect(rules.map((r) => r[1].trim())).toEqual([".plan-choice", ".plan-option", ".plan-option:has(input:checked)", ".plan-option input", ".plan-option:has(input:focus-visible)", ".plan-text", ".plan-name", ".plan-price", ".plan-note"]);
    // The option holding the focused radio is outlined with the focus token; the radio keeps the page's own :focus-visible outline where :has is not supported.
    expect(rules[4][2].trim()).toBe("outline: 2px solid var(--focus); outline-offset: 2px;");
    expect(DASH_CSS).toMatch(/^:focus-visible \{ outline: 2px solid var\(--focus\);/m);
    for (const [, sel, body] of rules) {
      expect(body, sel).not.toMatch(/#[0-9a-f]{3,8}\b|rgb|hsl|url\(|px solid (?!var)/i);
      expect(body, sel).not.toMatch(/overflow-x|100vw|min-width: [1-9]/);
    }
    expect(rules[0][2]).toContain("flex-wrap: wrap");
    expect(rules[1][2]).toContain("flex: 1 1 180px");
  });
});

describe("the routes with the yearly price", () => {
  it("serve the yearly page, its script and the yearly billing script at the same paths, the page under the same policy", async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_YEARLY);
    const page = await send(deps, "GET", "/billing/subscribe");
    expect(page.status).toBe(200);
    expect(Object.fromEntries(page.headers.entries())).toEqual({ ...ACCOUNT_PAGE_HEADERS, "content-security-policy": SUBSCRIBE_CSP, "content-type": "text/html; charset=utf-8" });
    expect(page.text).toContain(YEARLY_SUMMARY);
    expect(page.text).toContain('id="plan-choice"');
    expect(page.text).toContain(`data-price="${YEARLY_PRICE}"`);
    expect((await send(deps, "GET", "/dash/billing-subscribe.js")).text).toBe(SUBSCRIBE_JS);
    expect((await send(deps, "GET", "/dash/billing.js")).text).toBe(BILLING_YEARLY_JS);
    expect(withoutSourceLine((await send(deps, "GET", "/billing/return")).text)).toBe(withoutSourceLine(RETURN_HTML));
  });

  it("without the yearly price serve the monthly page and scripts, made from the monthly price Stripe gives", async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING);
    expect(withoutSourceLine((await send(deps, "GET", "/billing/subscribe")).text)).toBe(withoutSourceLine(SUBSCRIBE_HTML));
    expect((await send(deps, "GET", "/dash/billing-subscribe.js")).text).toBe(SUBSCRIBE_JS);
    expect((await send(deps, "GET", "/dash/billing.js")).text).toBe(BILLING_JS);
  });
});
