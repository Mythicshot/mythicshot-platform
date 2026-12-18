// What the Subscribe page's script (SUBSCRIBE_JS, src/dash/billing.ts) does to the box Stripe's
// form mounts in: run in a fresh Node `vm` context against a stand-in Stripe and Dash, the box
// is framed (class "mounted": a light card with the page's border) only once Stripe's form is
// mounted in it, and never while the page waits or when it shows the failure sentence instead.
// Node only: the Workers runtime runs no code from a string.
//
// What this leaves unproven: Stripe's real iframe inside the card (its height, its single
// column at the card's width, its own expired screen), which only a browser with Stripe shows.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { PRICES_AGAIN, PRICES_UNKNOWN, SUBSCRIBE_JS, TRY_AGAIN, subscribeHtml } from "../src/dash/billing.ts";

const SUBSCRIBE_HTML = subscribeHtml({ monthly: "$7 a month", ids: { monthly: "price_FAKE" } });
import { DASH_CSS } from "../src/dash/style.ts";

type Box = { classes: Set<string>; mountedAt: number | null };

/** Runs the Subscribe page's script with Stripe answering as `stripe` says and the server as `answer`. */
async function run(opts: { stripe: "missing" | "mounts" | "rejects" | "throws"; answer: "ok" | "error" | "network" | "unknown" | "changed" | "bad"; noBox?: boolean; changedPage?: boolean }) {
  const box: Box = { classes: new Set(["checkout"]), mountedAt: null };
  // The elements the script may add after the message line (the "Try again" button), in order.
  const added: { id: string; textContent: string; disabled: boolean; click: () => void }[] = [];
  const line = { textContent: "", hidden: true, nextSibling: null, parentNode: { insertBefore: (el: { id: string; textContent: string; disabled: boolean; click: () => void }) => added.push(el) } };
  const events: string[] = [];
  const classList = {
    add: (c: string) => { box.classes.add(c); events.push(`add ${c}`); },
    remove: (c: string) => { box.classes.delete(c); events.push(`remove ${c}`); },
    contains: (c: string) => box.classes.has(c),
  };
  // A page of one plan: the box carries its plan and the price the page shows.
  const checkoutEl = { id: "checkout", classList, getAttribute: (n: string) => (n === "data-plan" ? "monthly" : n === "data-price" ? "price_FAKE" : null) };
  const changedEl = { id: "subscribe-changed" };
  const document = {
    getElementById: (id: string) =>
      id === "checkout" ? (opts.noBox === true ? null : checkoutEl) : id === "subscribe-message" ? line : id === "subscribe-changed" && opts.changedPage === true ? changedEl : id === "subscribe-again" ? (added[0] ?? null) : null,
    createElement: () => {
      const listeners: (() => void)[] = [];
      const el = { id: "", type: "", className: "", textContent: "", disabled: false, addEventListener: (_t: string, f: () => void) => listeners.push(f), click: () => listeners.forEach((f) => f()) };
      return el;
    },
  };
  const went: string[] = [];
  const location = { replace: (to: string) => went.push(`replace ${to}`), reload: () => went.push("reload") };
  let asked = 0;
  const bodies: unknown[] = [];
  const window: Record<string, unknown> = { addEventListener: () => {} };
  if (opts.stripe !== "missing") {
    window.Stripe = () => ({
      createEmbeddedCheckoutPage: () => {
        if (opts.stripe === "throws") throw new Error("no");
        if (opts.stripe === "rejects") return Promise.reject(new Error("no"));
        return Promise.resolve({ mount: (sel: string) => { events.push(`mount ${sel}`); box.mountedAt = events.length; } });
      },
    });
  }
  const Dash = {
    start: (fn: () => void) => fn(),
    failure: () => "FAILED",
    api: (_m: string, _p: string, body: unknown) => {
      asked += 1;
      bodies.push(body);
      return opts.answer === "network"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(
            opts.answer === "ok"
              ? { status: 200, data: { client_secret: "cs_x_secret_y", publishable_key: "pk_x" } }
              : opts.answer === "unknown"
                ? { status: 503, data: { error: "prices_unknown", detail: "x" } }
                : opts.answer === "changed"
                  ? { status: 409, data: { error: "prices_changed", detail: "x" } }
                  : opts.answer === "bad"
                    ? { status: 400, data: { error: "bad_request", detail: "x" } }
                    : { status: 500, data: { error: "internal" } },
          );
    },
  };
  const ctx = vm.createContext({ window, document, Dash, Promise, location });
  vm.runInContext(SUBSCRIBE_JS, ctx);
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  return { box, line, events, asked, bodies, went, added };
}

describe("the Subscribe page's box for Stripe's form", () => {
  it("is not framed in the page as served: no light card before the script runs", () => {
    expect(SUBSCRIBE_HTML).toContain('<div class="checkout" id="checkout" data-plan="monthly" data-price="price_FAKE"></div>');
    expect(SUBSCRIBE_HTML).not.toMatch(/\bmounted\b/);
  });

  it("is framed only right after Stripe's form is mounted in it", async () => {
    const { box, line, events } = await run({ stripe: "mounts", answer: "ok" });
    // Before asking, the box is cleared (unframed); framed only once the form is mounted.
    expect(events).toEqual(["remove mounted", "mount #checkout", "add mounted"]);
    expect([...box.classes]).toEqual(["checkout", "mounted"]);
    expect(line.hidden).toBe(true);
  });

  it("asks for the checkout of the plan and the price the page carries", async () => {
    const { bodies } = await run({ stripe: "mounts", answer: "ok" });
    expect(bodies).toEqual([{ plan: "monthly", price: "price_FAKE", scheme: "light" }]);
  });

  it("stays unframed when the failure sentence shows instead of the form", async () => {
    for (const opts of [
      { stripe: "missing", answer: "ok" },
      { stripe: "mounts", answer: "error" },
      { stripe: "mounts", answer: "network" },
      { stripe: "rejects", answer: "ok" },
      { stripe: "throws", answer: "ok" },
    ] as const) {
      const { box, line, events } = await run(opts);
      expect([...box.classes], JSON.stringify(opts)).toEqual(["checkout"]);
      expect(events, JSON.stringify(opts)).not.toContain("add mounted");
      expect([line.hidden, line.textContent], JSON.stringify(opts)).toEqual([false, "FAILED"]);
    }
  });

  it("a checkout refused while the prices are not known shows the page's plain sentence; a page with no box asks nothing", async () => {
    const unknown = await run({ stripe: "mounts", answer: "unknown" });
    expect([unknown.line.hidden, unknown.line.textContent]).toEqual([false, PRICES_UNKNOWN]);
    expect([...unknown.box.classes]).toEqual(["checkout"]);
    const none = await run({ stripe: "mounts", answer: "ok", noBox: true });
    expect(none.asked).toBe(0);
    expect(none.events).toEqual([]);
  });

  it("a price that changed opens the page again once; on the page opened again, the same answer shows its sentence and a Try again button that reloads once", async () => {
    const first = await run({ stripe: "mounts", answer: "changed" });
    expect(first.went).toEqual(["replace /billing/subscribe?changed=1"]);
    const again = await run({ stripe: "mounts", answer: "changed", changedPage: true });
    expect(again.went).toEqual([]);
    expect([again.line.hidden, again.line.textContent]).toEqual([false, PRICES_AGAIN]);
    expect(again.added.map((b) => [b.id, b.textContent])).toEqual([["subscribe-again", TRY_AGAIN]]);
    again.added[0].click();
    again.added[0].click();
    expect(again.went).toEqual(["reload"]);
  });

  it("a 400 (a page older than its script) opens the page again once, and on the page opened again shows the sentence", async () => {
    expect((await run({ stripe: "mounts", answer: "bad" })).went).toEqual(["replace /billing/subscribe?changed=1"]);
    const again = await run({ stripe: "mounts", answer: "bad", changedPage: true });
    expect(again.went).toEqual([]);
    expect(again.line.textContent).toBe(PRICES_AGAIN);
  });

  it("the stylesheet draws the card only on the framed box: centred, 480px at most, the page's border, white inside", () => {
    const rule = (sel: string) => {
      const m = DASH_CSS.match(new RegExp(`^${sel.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`, "m"));
      return m === null ? null : m[1];
    };
    const base = rule(".checkout");
    expect(base).not.toBeNull();
    // Before the form mounts the box paints nothing: no background and no border of its own.
    expect(base).not.toMatch(/background|border/);
    const framed = rule(".checkout.mounted");
    expect(framed).not.toBeNull();
    for (const d of ["max-width: 480px", "margin-inline: auto", "border: 1px solid var(--border)", "border-radius: var(--radius-lg)", "overflow: hidden"]) expect(framed, d).toContain(d);
    // No fill of its own: Stripe's form paints the box, dark or light.
    expect(framed).not.toMatch(/background/);
    // The card never sets a height of its own, so Stripe's form grows it with no inner scrollbar.
    expect(framed).not.toMatch(/(?:^|[\s;])(?:height|max-height|overflow-y|overflow:\s*(?:auto|scroll))/);
  });
});
