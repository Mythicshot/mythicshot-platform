// The payment box's loading line on the Subscribe page (p5): run in a fresh Node `vm` context
// against a stand-in page, Stripe and Dash, as test/node-billing-subscribe-yearly.test.ts runs the
// script. The line (CHECKOUT_LOADING, the owner's words) shows the moment a plan is chosen (at the
// start, and at once on every change, before the choice has rested), stays while the checkout is
// asked for and Stripe's form is made, and goes when the form is mounted and on every other
// outcome. After every step: never beside the failure sentence, never beside a mounted form. On the
// page of one plan and on the page of three options. Node only: the Workers runtime runs no code
// from a string.
//
// What this leaves unproven: how a screen reader voices it, and Stripe's real iframe drawing after
// mount (the line goes at mount: the code has no ready signal of Stripe's to wait for).
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CHECKOUT_LOADING, PRICES_AGAIN, PRICES_CHANGED, SUBSCRIBE_JS, TRY_AGAIN, subscribeHtml } from "../src/dash/billing.ts";
import { SUBSCRIBE_CSP } from "../src/dash/routes.ts";
import { DASH_CSS } from "../src/dash/style.ts";
import { OFFER_MONTHLY, OFFER_PERSONAL } from "./fake-stripe.ts";

type Listener = () => void;
type Answer = "ok" | "error" | "subscribed" | "changed" | "unknown" | "network";
type StripeHow = "mounts" | "rejects" | "throws" | "mount-throws";

function page(opts: { options?: string[]; stripe?: StripeHow; answer?: (plan: string) => Answer; changedPage?: boolean } = {}) {
  const options = opts.options ?? [];
  const log: string[] = [];
  const box = { classes: new Set(["checkout"]), mounted: false };
  // The elements stuck() adds after the message line (its Try again button), as the page holds them.
  type Added = { id: string; type: string; className: string; textContent: string; disabled: boolean; hidden: boolean; click: () => void; addEventListener: (t: string, f: Listener) => void };
  const added: Added[] = [];
  const message = { textContent: "", hidden: true, nextSibling: null, parentNode: { insertBefore: (el: Added) => { added.push(el); } } };
  // The page opened again for a changed price holds its notice, shown, from the server (subscribeHtml's `changed`).
  const changedNotice = { id: "subscribe-changed", hidden: false, textContent: PRICES_CHANGED };
  const line = { textContent: "", hidden: true };
  const radios: Record<string, { checked: boolean; listeners: Listener[]; addEventListener: (t: string, f: Listener) => void; getAttribute: (n: string) => string | null }> = {};
  // Chosen at the start as the pages choose: yearly where it is offered.
  options.forEach((id, i) => {
    const r = { checked: options.includes("plan-yearly") ? id === "plan-yearly" : i === 0, listeners: [] as Listener[], addEventListener: (t: string, f: Listener) => { if (t === "change") r.listeners.push(f); }, getAttribute: (n: string) => (n === "data-price" ? `price_${id.slice(5)}` : null) };
    radios[id] = r;
  });
  const checkoutEl = {
    getAttribute: (n: string) => (options.length > 0 ? null : n === "data-plan" ? "monthly" : n === "data-price" ? "price_FAKE" : null),
    classList: { add: (c: string) => box.classes.add(c), remove: (c: string) => box.classes.delete(c) },
  };
  const document = {
    getElementById: (id: string) =>
      id === "checkout" ? checkoutEl : id === "checkout-loading" ? line : id === "subscribe-message" ? message : id === "subscribe-changed" ? (opts.changedPage === true ? changedNotice : null) : id === "subscribe-again" ? (added.find((e) => e.id === "subscribe-again") ?? null) : (radios[id] ?? null),
    createElement: () => {
      const listeners: Listener[] = [];
      const el: Added = { id: "", type: "", className: "", textContent: "", disabled: false, hidden: false, click: () => listeners.forEach((f) => f()), addEventListener: (_t: string, f: Listener) => { listeners.push(f); } };
      return el;
    },
  };
  const window: Record<string, unknown> = { addEventListener: () => {} };
  const how = opts.stripe ?? "mounts";
  window.Stripe = () => ({
    createEmbeddedCheckoutPage: ({ clientSecret }: { clientSecret: string }) => {
      if (how === "throws") throw new Error("no");
      if (how === "rejects") return Promise.reject(new Error("no"));
      return Promise.resolve({
        mount: () => {
          if (how === "mount-throws") throw new Error("no");
          box.mounted = true;
          log.push(`mount ${clientSecret}`);
        },
        destroy: () => { box.mounted = false; log.push(`destroy ${clientSecret}`); },
      });
    },
  });
  const pending: { resolve: () => void }[] = [];
  const asked: string[] = [];
  const Dash = {
    start: (fn: () => void) => fn(),
    failure: () => "FAILED",
    api: (_m: string, _p: string, body: { plan: string }) => {
      asked.push(body.plan);
      return new Promise((resolve, reject) => {
        pending.push({
          resolve: () => {
            const a = opts.answer?.(body.plan) ?? "ok";
            if (a === "network") return reject(new Error("offline"));
            resolve(
              a === "ok" ? { status: 200, data: { client_secret: `secret_${body.plan}_${asked.length}`, publishable_key: "pk_x" } }
              : a === "subscribed" ? { status: 409, data: { error: "already_subscribed" } }
              : a === "changed" ? { status: 409, data: { error: "prices_changed" } }
              : a === "unknown" ? { status: 503, data: { error: "prices_unknown" } }
              : { status: 500, data: { error: "internal" } },
            );
          },
        });
      });
    },
  };
  // A clock of its own: the page's timers fire when the test moves it.
  let clock = 0;
  let timers: { fn: () => void; at: number }[] = [];
  const setTimeoutFake = (fn: () => void, ms: number) => { const t = { fn, at: clock + ms }; timers.push(t); return t; };
  const clearTimeoutFake = (t: unknown) => { timers = timers.filter((x) => x !== t); };
  const went: string[] = [];
  const location = { replace: (to: string) => went.push(to), reload: () => went.push("reload") };
  // What must hold after every step.
  const check = (where: string) => {
    if (!line.hidden) {
      expect(line.textContent, where).toBe(CHECKOUT_LOADING);
      expect(message.hidden, `${where}: the line beside the failure sentence`).toBe(true);
      expect(box.mounted || box.classes.has("mounted"), `${where}: the line beside the form`).toBe(false);
    }
  };
  vm.runInContext(SUBSCRIBE_JS, vm.createContext({ window, document, Dash, Promise, setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, location }));
  check("at the start");
  const ticks = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const wait = async (ms: number) => {
    const until = clock + ms;
    for (;;) {
      const next = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      clock = next.at;
      timers = timers.filter((t) => t !== next);
      next.fn();
      check(`timer at ${clock}`);
      await ticks();
      check(`after timer at ${clock}`);
    }
    clock = until;
  };
  return {
    line, message, box, asked, went, log, pending, added, changedNotice,
    showing: () => !line.hidden,
    choose: (id: string) => {
      for (const k of Object.keys(radios)) radios[k].checked = k === id;
      for (const f of radios[id].listeners) f();
      check(`chose ${id}`);
    },
    answerNext: async () => { pending.shift()!.resolve(); await ticks(); check("answered"); },
    wait,
  };
}

describe("the payment box's loading line", () => {
  it("the page serves it empty and hidden, as a polite status just above the box, on both pages; the words only in the script; no style attribute; the policy unchanged", () => {
    for (const offer of [OFFER_MONTHLY, OFFER_PERSONAL]) {
      const html = subscribeHtml(offer);
      const tag = '<p class="checkout-loading" id="checkout-loading" role="status" aria-live="polite" hidden></p>\n  <div class="checkout" id="checkout"';
      expect(html).toContain(tag);
      expect(html).not.toContain(CHECKOUT_LOADING);
      expect(html).not.toMatch(/style="/);
    }
    // The prices not known: no box, so no line.
    expect(subscribeHtml(null)).not.toContain("checkout-loading");
    expect(CHECKOUT_LOADING).toBe("Loading the payment form…");
    expect(SUBSCRIBE_JS).toContain(`var LOADING = ${JSON.stringify(CHECKOUT_LOADING)};`);
    expect(SUBSCRIBE_JS.split(CHECKOUT_LOADING)).toHaveLength(2);
    expect(SUBSCRIBE_CSP).toBe(
      "default-src 'none'; img-src 'self' https://*.stripe.com; style-src 'self'; font-src 'self'; script-src 'self' https://js.stripe.com https://checkout.stripe.com; frame-src https://js.stripe.com https://checkout.stripe.com; connect-src 'self' https://api.stripe.com https://checkout.stripe.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    // Drawn by the page's own stylesheet in its tokens, nothing animated.
    const rule = DASH_CSS.match(/\.checkout-loading \{[^}]*\}/)![0];
    expect(rule).toMatch(/color: var\(--text-muted\)/);
    expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b|rgb|hsl|animation|transition/i);
  });

  for (const [name, options] of [["the page of one plan", []], ["the page of three options", ["plan-personal", "plan-yearly", "plan-monthly"]]] as const) {
    describe(name, () => {
      it("shows at once at the start, stays while the checkout is asked for, and goes when the form is mounted", async () => {
        const p = page({ options: [...options] });
        expect(p.showing()).toBe(true);
        expect(p.line.textContent).toBe(CHECKOUT_LOADING);
        expect(p.asked).toHaveLength(1);
        await p.answerNext();
        expect(p.log).toHaveLength(1);
        expect(p.showing()).toBe(false);
        expect([...p.box.classes]).toEqual(["checkout", "mounted"]);
      });

      it("goes on every other outcome: the failure sentence, prices not known, a network failure, Stripe's form refused or not mountable, subscribed already, prices changed", async () => {
        const outcomes: { answer?: Answer; stripe?: StripeHow; changedPage?: boolean; sentence?: string; went?: string[] }[] = [
          { answer: "error", sentence: "FAILED" },
          { answer: "unknown" },
          { answer: "network", sentence: "FAILED" },
          { stripe: "rejects", sentence: "FAILED" },
          { stripe: "throws", sentence: "FAILED" },
          { stripe: "mount-throws", sentence: "FAILED" },
          { answer: "subscribed", went: ["/account"] },
          { answer: "changed", went: ["/billing/subscribe?changed=1"] },
          { answer: "changed", changedPage: true, sentence: PRICES_AGAIN },
        ];
        for (const o of outcomes) {
          const p = page({ options: [...options], answer: () => o.answer ?? "ok", stripe: o.stripe, changedPage: o.changedPage });
          expect(p.showing(), JSON.stringify(o)).toBe(true);
          await p.answerNext();
          expect(p.showing(), JSON.stringify(o)).toBe(false);
          if (o.sentence !== undefined) expect([p.message.hidden, p.message.textContent], JSON.stringify(o)).toEqual([false, o.sentence]);
          if (o.went !== undefined) expect(p.went, JSON.stringify(o)).toEqual(o.went);
          expect([...p.box.classes], JSON.stringify(o)).toEqual(["checkout"]);
        }
      });
    });
  }

  it("a change shows it at once, before the choice has rested, in place of the form and of a failure sentence", async () => {
    let fail = true;
    const p = page({ options: ["plan-yearly", "plan-monthly"], answer: () => (fail ? "error" : "ok") });
    await p.answerNext();
    expect([p.showing(), p.message.hidden]).toEqual([false, false]);
    fail = false;
    p.choose("plan-yearly");
    // No time has passed: the request waits for the rest, the line is already there and the sentence gone.
    expect(p.asked).toHaveLength(1);
    expect([p.showing(), p.message.hidden]).toEqual([true, true]);
    await p.wait(400);
    expect(p.asked).toHaveLength(2);
    await p.answerNext();
    expect(p.showing()).toBe(false);
    expect(p.box.mounted).toBe(true);
    // A change away from a mounted form: the form out, the line in, at once.
    p.choose("plan-monthly");
    expect([p.box.mounted, p.showing()]).toEqual([false, true]);
    await p.wait(400);
    await p.answerNext();
    expect([p.box.mounted, p.showing()]).toEqual([true, false]);
  });

  it("changes made while a checkout is asked for keep it showing until the form of the plan chosen last is mounted; a form of a plan no longer chosen never takes it away", async () => {
    const p = page({ options: ["plan-personal", "plan-yearly", "plan-monthly"] });
    p.choose("plan-monthly");
    await p.wait(400);
    p.choose("plan-personal");
    await p.wait(400);
    // The first answer (yearly) comes while personal is chosen: not mounted, the line stays, personal is asked for.
    await p.answerNext();
    expect(p.log.filter((e) => e.startsWith("mount"))).toEqual([]);
    expect(p.showing()).toBe(true);
    await p.wait(400);
    expect(p.asked).toEqual(["yearly", "personal"]);
    await p.answerNext();
    expect(p.log).toEqual(["mount secret_personal_2"]);
    expect(p.showing()).toBe(false);
  });

  it("going back to the plan whose form is shown leaves the form and shows no line", async () => {
    const p = page({ options: ["plan-yearly", "plan-monthly"] });
    await p.answerNext();
    p.choose("plan-monthly");
    expect(p.showing()).toBe(true);
    p.choose("plan-monthly");
    expect(p.showing()).toBe(true);
    await p.wait(400);
    await p.answerNext();
    p.choose("plan-monthly");
    expect([p.box.mounted, p.showing()]).toEqual([true, false]);
    expect(p.asked).toHaveLength(2);
  });
});

describe("what the line may show beside (review m2): the parts of the page it leaves as they were", () => {
  it("on the page opened again for a changed price, the notice stays shown beside the line and beside the mounted form, as it did beside the form before", async () => {
    const p = page({ options: ["plan-yearly", "plan-monthly"], changedPage: true });
    expect([p.showing(), p.changedNotice.hidden, p.changedNotice.textContent]).toEqual([true, false, PRICES_CHANGED]);
    await p.answerNext();
    expect([p.box.mounted, p.showing(), p.changedNotice.hidden]).toEqual([true, false, false]);
    p.choose("plan-monthly");
    expect([p.showing(), p.message.hidden, p.changedNotice.hidden]).toEqual([true, true, false]);
  });

  it("the Try again button stuck() leaves stays when the plan is changed afterwards, now beside the line; the sentence above it is hidden", async () => {
    let refuse = true;
    const p = page({ options: ["plan-yearly", "plan-monthly"], changedPage: true, answer: () => (refuse ? "changed" : "ok") });
    await p.answerNext();
    expect([p.showing(), p.message.hidden, p.message.textContent]).toEqual([false, false, PRICES_AGAIN]);
    expect(p.added.map((b) => [b.id, b.textContent, b.hidden, b.disabled])).toEqual([["subscribe-again", TRY_AGAIN, false, false]]);
    refuse = false;
    p.choose("plan-monthly");
    // The line in place of the sentence; the button as it was (it stayed on a change before p5 too).
    expect([p.showing(), p.message.hidden]).toEqual([true, true]);
    expect(p.added.map((b) => [b.id, b.hidden])).toEqual([["subscribe-again", false]]);
    await p.wait(400);
    await p.answerNext();
    expect([p.box.mounted, p.showing()]).toEqual([true, false]);
    expect(p.added).toHaveLength(1);
    expect(p.went).toEqual([]);
  });
});

describe("SETTLE_MS kept at 400 (p5)", () => {
  it("clicking through three plans quickly (300 ms apart) after a form is shown asks one checkout, for the plan it rests on", async () => {
    const p = page({ options: ["plan-personal", "plan-yearly", "plan-monthly"] });
    await p.answerNext();
    for (const id of ["plan-personal", "plan-monthly", "plan-yearly"]) {
      p.choose(id);
      expect(p.showing()).toBe(true);
      await p.wait(300);
    }
    await p.wait(400);
    expect(p.asked).toEqual(["yearly", "yearly"]);
  });

  it("clicking through them while the first checkout is still asked for asks one more, for the plan it rests on", async () => {
    const p = page({ options: ["plan-personal", "plan-yearly", "plan-monthly"] });
    for (const id of ["plan-personal", "plan-monthly", "plan-yearly", "plan-personal"]) {
      p.choose(id);
      await p.wait(300);
    }
    await p.wait(400);
    await p.answerNext();
    await p.wait(400);
    expect(p.asked).toEqual(["yearly", "personal"]);
    await p.answerNext();
    expect([p.log, p.showing()]).toEqual([["mount secret_personal_2"], false]);
  });
});
