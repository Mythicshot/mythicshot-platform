// What the Subscribe page's script with the choice of plan (SUBSCRIBE_YEARLY_JS, 0.1.74) does:
// run in a fresh Node `vm` context against a stand-in Stripe, Dash and page, it asks for the
// yearly plan's checkout at the start (the plan chosen in the page), asks for the other plan's
// after a change and takes the first form out of the box before, sends one request at a time
// (a change made meanwhile is asked for once it is answered), never mounts a form of a plan no
// longer chosen, and frames the box only around a mounted form. Node only: the Workers runtime
// runs no code from a string.
//
// What this leaves unproven: Stripe's real embedded form, and whether its object's destroy()
// frees the box for the next form in a browser; only a browser against a Stripe sandbox shows it.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { SUBSCRIBE_YEARLY_JS } from "../src/dash/billing.ts";

type Listener = () => void;

function page(opts: { stripe?: "missing" | "mounts"; answer?: (plan: string) => "ok" | "error" } = {}) {
  const events: string[] = [];
  const box = { classes: new Set(["checkout"]) };
  const line = { textContent: "", hidden: true };
  const radios: Record<string, { checked: boolean; listeners: Listener[]; addEventListener: (t: string, f: Listener) => void }> = {};
  for (const [id, checked] of [["plan-yearly", true], ["plan-monthly", false]] as const) {
    const r = { checked: checked as boolean, listeners: [] as Listener[], addEventListener: (t: string, f: Listener) => { if (t === "change") r.listeners.push(f); } };
    radios[id] = r;
  }
  const checkoutEl = {
    classList: {
      add: (c: string) => { box.classes.add(c); events.push(`add ${c}`); },
      remove: (c: string) => { box.classes.delete(c); },
    },
  };
  const document = { getElementById: (id: string) => (id === "checkout" ? checkoutEl : id === "subscribe-message" ? line : radios[id] ?? null) };
  const window: Record<string, unknown> = {};
  let stripes = 0;
  if (opts.stripe !== "missing") {
    window.Stripe = () => {
      stripes += 1;
      return {
        createEmbeddedCheckoutPage: ({ clientSecret }: { clientSecret: string }) =>
          Promise.resolve({
            mount: (sel: string) => events.push(`mount ${clientSecret} ${sel}`),
            destroy: () => events.push(`destroy ${clientSecret}`),
          }),
      };
    };
  }
  // The server's answers wait until the test lets them go, in order.
  const pending: { plan: string; resolve: () => void }[] = [];
  const asked: unknown[] = [];
  const Dash = {
    start: (fn: () => void) => fn(),
    failure: () => "FAILED",
    api: (method: string, path: string, body: { plan: string }) => {
      asked.push([method, path, body]);
      return new Promise((resolve) => {
        pending.push({
          plan: body.plan,
          resolve: () => resolve((opts.answer?.(body.plan) ?? "ok") === "ok" ? { status: 200, data: { client_secret: `secret_${body.plan}_${asked.length}`, publishable_key: "pk_x" } } : { status: 500, data: { error: "internal" } }),
        });
      });
    },
  };
  vm.runInContext(SUBSCRIBE_YEARLY_JS, vm.createContext({ window, document, Dash, Promise }));
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  return {
    events, box, line, asked, pending,
    stripes: () => stripes,
    choose: (plan: "yearly" | "monthly") => {
      radios["plan-yearly"].checked = plan === "yearly";
      radios["plan-monthly"].checked = plan === "monthly";
      for (const f of radios[`plan-${plan}`].listeners) f();
    },
    answerNext: async () => { pending.shift()!.resolve(); await settle(); },
    settle,
  };
}

describe("the Subscribe page's choice of plan", () => {
  it("asks for the yearly plan at the start, by name only, and frames the box once its form is mounted", async () => {
    const p = page();
    expect(p.asked).toEqual([["POST", "/api/v1/billing/checkout", { plan: "yearly" }]]);
    await p.answerNext();
    expect(p.events).toEqual(["mount secret_yearly_1 #checkout", "add mounted"]);
    expect([...p.box.classes]).toEqual(["checkout", "mounted"]);
  });

  it("a change takes the form out of the box and asks for the other plan's; the same plan again asks nothing", async () => {
    const p = page();
    await p.answerNext();
    p.choose("monthly");
    expect(p.asked.at(-1)).toEqual(["POST", "/api/v1/billing/checkout", { plan: "monthly" }]);
    expect(p.events.at(-1)).toBe("destroy secret_yearly_1");
    expect([...p.box.classes]).toEqual(["checkout"]);
    await p.answerNext();
    expect(p.events.slice(-2)).toEqual(["mount secret_monthly_2 #checkout", "add mounted"]);
    p.choose("monthly");
    expect(p.asked).toHaveLength(2);
    // One Stripe object for the page.
    expect(p.stripes()).toBe(1);
  });

  it("one request at a time: changes made meanwhile are asked for once it is answered, and a form of a plan no longer chosen is never mounted", async () => {
    const p = page();
    p.choose("monthly");
    p.choose("yearly");
    p.choose("monthly");
    expect(p.asked).toHaveLength(1);
    // The yearly answer comes: monthly is chosen now, so it is not mounted and monthly is asked for.
    await p.answerNext();
    expect(p.events).toEqual([]);
    expect(p.asked.at(-1)).toEqual(["POST", "/api/v1/billing/checkout", { plan: "monthly" }]);
    await p.answerNext();
    expect(p.events).toEqual(["mount secret_monthly_2 #checkout", "add mounted"]);
    expect(p.asked).toHaveLength(2);
  });

  it("a refused request shows the failure sentence unframed; choosing again asks again and hides it", async () => {
    let fail = true;
    const p = page({ answer: () => (fail ? "error" : "ok") });
    await p.answerNext();
    expect([p.line.hidden, p.line.textContent]).toEqual([false, "FAILED"]);
    expect([...p.box.classes]).toEqual(["checkout"]);
    fail = false;
    p.choose("monthly");
    expect(p.line.hidden).toBe(true);
    await p.answerNext();
    expect(p.events).toEqual(["mount secret_monthly_2 #checkout", "add mounted"]);
  });

  it("without Stripe's script nothing is asked of the server", async () => {
    const p = page({ stripe: "missing" });
    await p.settle();
    expect(p.asked).toEqual([]);
    expect([p.line.hidden, p.line.textContent]).toEqual([false, "FAILED"]);
  });
});
