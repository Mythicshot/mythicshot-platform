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

function page(opts: { stripe?: "missing" | "mounts"; answer?: (plan: string) => "ok" | "error" | "subscribed" } = {}) {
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
          resolve: () => {
            const how = opts.answer?.(body.plan) ?? "ok";
            resolve(how === "ok" ? { status: 200, data: { client_secret: `secret_${body.plan}_${asked.length}`, publishable_key: "pk_x" } } : how === "subscribed" ? { status: 409, data: { error: "already_subscribed" } } : { status: 500, data: { error: "internal" } });
          },
        });
      });
    },
  };
  // The page's timers run when the test says (settle), so the choice's rest is not waited for in real time.
  let timers: { fn: () => void; ms: number }[] = [];
  const setTimeoutFake = (fn: () => void, ms: number) => { const t = { fn, ms }; timers.push(t); return t; };
  const clearTimeoutFake = (t: unknown) => { timers = timers.filter((x) => x !== t); };
  const went: string[] = [];
  const location = { assign: (to: string) => went.push(to) };
  vm.runInContext(SUBSCRIBE_YEARLY_JS, vm.createContext({ window, document, Dash, Promise, setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, location }));
  const ticks = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  const settle = async () => {
    await ticks();
    while (timers.length > 0) {
      const due = timers;
      timers = [];
      for (const t of due) t.fn();
      await ticks();
    }
  };
  return {
    events, box, line, asked, pending, went,
    stripes: () => stripes,
    timers: () => timers.map((t) => t.ms),
    // A change of the radio: the request follows once the choice has rested (settle).
    choose: async (plan: "yearly" | "monthly", rest = true) => {
      radios["plan-yearly"].checked = plan === "yearly";
      radios["plan-monthly"].checked = plan === "monthly";
      for (const f of radios[`plan-${plan}`].listeners) f();
      if (rest) await settle();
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
    await p.choose("monthly");
    expect(p.asked.at(-1)).toEqual(["POST", "/api/v1/billing/checkout", { plan: "monthly" }]);
    expect(p.events.at(-1)).toBe("destroy secret_yearly_1");
    expect([...p.box.classes]).toEqual(["checkout"]);
    await p.answerNext();
    expect(p.events.slice(-2)).toEqual(["mount secret_monthly_2 #checkout", "add mounted"]);
    await p.choose("monthly");
    expect(p.asked).toHaveLength(2);
    // One Stripe object for the page.
    expect(p.stripes()).toBe(1);
  });

  it("one request at a time: changes made meanwhile are asked for once it is answered, and a form of a plan no longer chosen is never mounted", async () => {
    const p = page();
    await p.choose("monthly");
    await p.choose("yearly");
    await p.choose("monthly");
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
    await p.choose("monthly");
    expect(p.line.hidden).toBe(true);
    await p.answerNext();
    expect(p.events).toEqual(["mount secret_monthly_2 #checkout", "add mounted"]);
  });

  it("moving through the options with the arrow keys asks once, for the option it rests on, after SETTLE_MS", async () => {
    const p = page();
    await p.answerNext();
    for (const plan of ["monthly", "yearly", "monthly", "yearly", "monthly"] as const) await p.choose(plan, false);
    expect(p.asked).toHaveLength(1);
    expect(p.timers()).toEqual([400]);
    await p.settle();
    expect(p.asked.slice(1)).toEqual([["POST", "/api/v1/billing/checkout", { plan: "monthly" }]]);
  });

  it("when the server says the workspace is subscribed already (a payment completed just before a change) it goes to the Account page, with no failure sentence", async () => {
    const p = page({ answer: (plan) => (plan === "monthly" ? "subscribed" : "ok") });
    await p.answerNext();
    await p.choose("monthly");
    await p.answerNext();
    expect(p.went).toEqual(["/account"]);
    expect(p.line.hidden).toBe(true);
    expect(p.events.filter((e) => e.startsWith("mount"))).toEqual(["mount secret_yearly_1 #checkout"]);
  });

  it("without Stripe's script nothing is asked of the server", async () => {
    const p = page({ stripe: "missing" });
    await p.settle();
    expect(p.asked).toEqual([]);
    expect([p.line.hidden, p.line.textContent]).toEqual([false, "FAILED"]);
  });
});
