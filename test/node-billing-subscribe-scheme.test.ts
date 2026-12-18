// The Subscribe page in the page's colour scheme (d1): run in a fresh Node `vm` context against a
// stand-in page, Stripe, Dash and DashTheme (src/dash/theme.ts), as
// test/node-billing-subscribe-loading.test.ts runs the script. The checkout is asked for in the scheme
// the page is in ({ plan, price, scheme }). A form on its way follows every change of the scheme. A
// form mounted (someone may be typing in it) is replaced only by this page's own Appearance switch
// (DashTheme's cause "choice"): taken out and asked for again in the new scheme, through the page's
// own loading line and failure sentence, never two forms at once; the system's scheme under System
// ("system") and a choice from another tab ("storage") leave it as it is. A change while nothing was
// started starts nothing. Node only: the Workers
// runtime runs no code from a string.
//
// What this leaves unproven: Stripe's real iframe in the dark colours, which the owner checks in the
// test environment.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CHECKOUT_LOADING, SUBSCRIBE_JS } from "../src/dash/billing.ts";

type Listener = () => void;
type Answer = "ok" | "error";

function page(opts: { options?: string[]; scheme?: "light" | "dark"; theme?: boolean; answer?: () => Answer; stripeScript?: boolean } = {}) {
  const options = opts.options ?? [];
  const box = { classes: new Set(["checkout"]), mounted: 0 };
  const message = { textContent: "", hidden: true, nextSibling: null, parentNode: { insertBefore: () => {} } };
  const line = { textContent: "", hidden: true };
  const radios: Record<string, { checked: boolean; listeners: Listener[]; addEventListener: (t: string, f: Listener) => void; getAttribute: (n: string) => string | null }> = {};
  options.forEach((id) => {
    const r = { checked: id === "plan-yearly", listeners: [] as Listener[], addEventListener: (t: string, f: Listener) => { if (t === "change") r.listeners.push(f); }, getAttribute: (n: string) => (n === "data-price" ? `price_${id.slice(5)}` : null) };
    radios[id] = r;
  });
  const checkoutEl = {
    getAttribute: (n: string) => (options.length > 0 ? null : n === "data-plan" ? "monthly" : n === "data-price" ? "price_FAKE" : null),
    classList: { add: (c: string) => box.classes.add(c), remove: (c: string) => box.classes.delete(c) },
  };
  const document = {
    getElementById: (id: string) => (id === "checkout" ? checkoutEl : id === "checkout-loading" ? line : id === "subscribe-message" ? message : id === "subscribe-changed" ? null : (radios[id] ?? null)),
    createElement: () => ({}),
  };
  const log: string[] = [];
  const window: Record<string, unknown> = { addEventListener: () => {} };
  if (opts.stripeScript !== false) {
    window.Stripe = () => ({
      createEmbeddedCheckoutPage: ({ clientSecret }: { clientSecret: string }) =>
        Promise.resolve({
          mount: () => {
            box.mounted += 1;
            log.push(`mount ${clientSecret}`);
          },
          destroy: () => {
            log.push(`destroy ${clientSecret}`);
          },
        }),
    });
  }
  // The page's scheme and who listens to it, as /dash/theme.js keeps them.
  let scheme = opts.scheme ?? "light";
  const themeListeners: ((s: string, cause: string) => void)[] = [];
  const DashTheme = { choice: () => scheme, scheme: () => scheme, set: () => {}, onChange: (fn: (s: string, cause: string) => void) => themeListeners.push(fn) };
  const pending: { resolve: () => void }[] = [];
  const bodies: Record<string, unknown>[] = [];
  const Dash = {
    start: (fn: () => void) => fn(),
    failure: () => "FAILED",
    api: (_m: string, _p: string, body: Record<string, unknown>) => {
      bodies.push(body);
      const n = bodies.length;
      return new Promise((resolve) => {
        pending.push({
          resolve: () => {
            const a = opts.answer?.() ?? "ok";
            resolve(a === "ok" ? { status: 200, data: { client_secret: `secret_${n}_${String(body.scheme)}`, publishable_key: "pk_x" } } : { status: 500, data: { error: "internal" } });
          },
        });
      });
    },
  };
  let clock = 0;
  let timers: { fn: () => void; at: number }[] = [];
  const setTimeoutFake = (fn: () => void, ms: number) => { const t = { fn, at: clock + ms }; timers.push(t); return t; };
  const clearTimeoutFake = (t: unknown) => { timers = timers.filter((x) => x !== t); };
  const location = { replace: () => {}, reload: () => {} };
  // What must hold after every step: never two forms; the line never beside the sentence or a form.
  const live = () => {
    const mounted = log.filter((l) => l.startsWith("mount ")).map((l) => l.slice(6));
    const destroyed = new Set(log.filter((l) => l.startsWith("destroy ")).map((l) => l.slice(8)));
    return mounted.filter((s) => !destroyed.has(s));
  };
  const check = (where: string) => {
    expect(live().length, `${where}: two forms`).toBeLessThanOrEqual(1);
    if (!line.hidden) {
      expect(line.textContent, where).toBe(CHECKOUT_LOADING);
      expect(message.hidden, where).toBe(true);
      expect(box.classes.has("mounted"), where).toBe(false);
    }
  };
  const context: Record<string, unknown> = { window, document, Dash, Promise, setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, location };
  if (opts.theme !== false) context.DashTheme = DashTheme;
  vm.runInContext(SUBSCRIBE_JS, vm.createContext(context));
  check("at the start");
  const ticks = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  return {
    line, message, box, log, bodies, pending, live,
    listeners: () => themeListeners.length,
    /** The page's scheme changes: by this page's switch ("choice", the default), the system's scheme ("system") or another tab ("storage"). */
    async to(s: "light" | "dark", cause: "choice" | "system" | "storage" = "choice") {
      scheme = s;
      for (const f of themeListeners) f(s, cause);
      check(`to ${s} (${cause})`);
      await ticks();
    },
    choose(id: string) {
      for (const k of Object.keys(radios)) radios[k].checked = k === id;
      for (const f of radios[id].listeners) f();
      check(`chose ${id}`);
    },
    async answerNext() { pending.shift()!.resolve(); await ticks(); check("answered"); },
    async wait(ms: number) {
      const until = clock + ms;
      for (;;) {
        const next = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        clock = next.at;
        timers = timers.filter((t) => t !== next);
        next.fn();
        check(`timer at ${clock}`);
        await ticks();
      }
      clock = until;
    },
  };
}

describe("the Subscribe page asks in the page's scheme", () => {
  it("the first checkout names the page's scheme with the plan and the price, light or dark", async () => {
    for (const scheme of ["light", "dark"] as const) {
      const p = page({ scheme });
      expect(p.bodies, scheme).toEqual([{ plan: "monthly", price: "price_FAKE", scheme }]);
      await p.answerNext();
      expect(p.live(), scheme).toEqual([`secret_1_${scheme}`]);
    }
  });

  it("without the theme script, light (the form of before)", async () => {
    const p = page({ theme: false });
    expect(p.bodies).toEqual([{ plan: "monthly", price: "price_FAKE", scheme: "light" }]);
  });

  it("the scheme changes with the form open: the form taken out at once, the line shown, then the form asked again in the new scheme and mounted; one form at a time", async () => {
    const p = page({ scheme: "light" });
    await p.answerNext();
    expect(p.live()).toEqual(["secret_1_light"]);
    await p.to("dark");
    expect(p.live()).toEqual([]);
    expect(p.log.at(-1)).toBe("destroy secret_1_light");
    expect([p.line.hidden, p.box.classes.has("mounted")]).toEqual([false, false]);
    await p.wait(400);
    expect(p.bodies.at(-1)).toEqual({ plan: "monthly", price: "price_FAKE", scheme: "dark" });
    await p.answerNext();
    expect(p.live()).toEqual(["secret_2_dark"]);
    expect([p.line.hidden, p.box.classes.has("mounted")]).toEqual([true, true]);
    // And back.
    await p.to("light");
    await p.wait(400);
    await p.answerNext();
    expect(p.live()).toEqual(["secret_3_light"]);
    expect(p.bodies.map((b) => b.scheme)).toEqual(["light", "dark", "light"]);
  });

  it("a mounted form is left as it is when the system's scheme changes or another tab chooses: no teardown, no request; the next request is in the page's scheme", async () => {
    for (const cause of ["system", "storage"] as const) {
      const p = page({ scheme: "light", options: ["plan-personal", "plan-yearly", "plan-monthly"] });
      await p.answerNext();
      expect(p.live(), cause).toEqual(["secret_1_light"]);
      const logged = p.log.length;
      await p.to("dark", cause);
      await p.wait(1000);
      await p.to("light", cause);
      await p.to("dark", cause);
      await p.wait(1000);
      expect([p.log.length, p.bodies.length, p.live()], cause).toEqual([logged, 1, ["secret_1_light"]]);
      expect([p.line.hidden, p.box.classes.has("mounted")], cause).toEqual([true, true]);
      // A change of plan afterwards asks in the scheme the page is in now.
      p.choose("plan-monthly");
      await p.wait(400);
      expect(p.bodies.at(-1), cause).toEqual({ plan: "monthly", price: "price_monthly", scheme: "dark" });
      await p.answerNext();
      expect(p.live(), cause).toEqual(["secret_2_dark"]);
    }
  });

  it("a mounted form and this page's switch: one teardown, one request, never two forms", async () => {
    const p = page({ scheme: "light" });
    await p.answerNext();
    await p.to("dark", "choice");
    expect(p.log.filter((l) => l.startsWith("destroy "))).toEqual(["destroy secret_1_light"]);
    await p.wait(1000);
    expect(p.bodies.map((b) => b.scheme)).toEqual(["light", "dark"]);
    await p.answerNext();
    expect(p.live()).toEqual(["secret_2_dark"]);
    expect(p.log.filter((l) => l.startsWith("destroy "))).toHaveLength(1);
  });

  it("a form on its way follows every change of the scheme, whatever its cause (nothing is mounted to keep)", async () => {
    for (const cause of ["system", "storage"] as const) {
      const p = page({ scheme: "light" });
      await p.to("dark", cause);
      await p.answerNext();
      expect(p.live(), cause).toEqual([]);
      await p.wait(400);
      expect(p.bodies.map((b) => b.scheme), cause).toEqual(["light", "dark"]);
      await p.answerNext();
      expect(p.live(), cause).toEqual(["secret_2_dark"]);
    }
  });

  it("nothing started, or a failure: no change of any cause starts a checkout", async () => {
    for (const cause of ["choice", "system", "storage"] as const) {
      const p = page({ scheme: "light", answer: () => "error" });
      await p.answerNext();
      await p.to("dark", cause);
      await p.wait(1000);
      expect(p.bodies, cause).toHaveLength(1);
      const q = page({ stripeScript: false });
      await q.to("dark", cause);
      await q.wait(1000);
      expect(q.bodies, cause).toHaveLength(0);
    }
  });

  it("changes back and forth quickly make one request for the scheme the page settles in", async () => {
    const p = page({ scheme: "light" });
    await p.answerNext();
    await p.to("dark");
    await p.to("light");
    await p.to("dark");
    await p.wait(400);
    expect(p.bodies.map((b) => b.scheme)).toEqual(["light", "dark"]);
    await p.answerNext();
    expect(p.live()).toEqual(["secret_2_dark"]);
  });

  it("back to the scheme of the form still open before it was taken out: nothing asked, the form shown is the right one", async () => {
    const p = page({ scheme: "dark" });
    await p.answerNext();
    await p.to("dark");
    expect(p.live()).toEqual(["secret_1_dark"]);
    await p.wait(1000);
    expect(p.bodies).toHaveLength(1);
  });

  it("the scheme changes while the checkout is being asked for: the answer of the old scheme is never mounted; the new scheme's is", async () => {
    const p = page({ scheme: "light" });
    await p.to("dark");
    await p.answerNext();
    expect(p.live()).toEqual([]);
    expect(p.line.hidden).toBe(false);
    await p.wait(400);
    expect(p.bodies.map((b) => b.scheme)).toEqual(["light", "dark"]);
    await p.answerNext();
    expect(p.live()).toEqual(["secret_2_dark"]);
  });

  it("with the plan choice: the plan and the scheme both followed, one request per settled state", async () => {
    const p = page({ scheme: "light", options: ["plan-personal", "plan-yearly", "plan-monthly"] });
    expect(p.bodies).toEqual([{ plan: "yearly", price: "price_yearly", scheme: "light" }]);
    await p.answerNext();
    p.choose("plan-monthly");
    await p.to("dark");
    await p.wait(400);
    expect(p.bodies.at(-1)).toEqual({ plan: "monthly", price: "price_monthly", scheme: "dark" });
    await p.answerNext();
    expect(p.live()).toEqual(["secret_2_dark"]);
  });

  it("a failure, then a scheme change: nothing is started (only a form open or on its way follows the scheme)", async () => {
    const p = page({ scheme: "light", answer: () => "error" });
    await p.answerNext();
    expect([p.message.hidden, p.message.textContent]).toEqual([false, "FAILED"]);
    await p.to("dark");
    await p.wait(1000);
    expect(p.bodies).toHaveLength(1);
    expect([p.message.hidden, p.line.hidden]).toEqual([false, true]);
  });

  it("a failure of the new scheme's checkout shows the failure sentence, with no form", async () => {
    let n = 0;
    const p = page({ scheme: "light", answer: () => (++n === 1 ? "ok" : "error") });
    await p.answerNext();
    await p.to("dark");
    await p.wait(400);
    await p.answerNext();
    expect(p.live()).toEqual([]);
    expect([p.message.hidden, p.line.hidden, p.box.classes.has("mounted")]).toEqual([false, true, false]);
  });

  it("no checkout started, nothing started by a scheme change: Stripe's script missing", async () => {
    const p = page({ stripeScript: false });
    expect(p.bodies).toHaveLength(0);
    await p.to("dark");
    await p.wait(1000);
    expect(p.bodies).toHaveLength(0);
  });

  it("the script sends only the word of the scheme, from DashTheme, and keeps nothing itself", () => {
    expect(SUBSCRIBE_JS).toContain('{ plan: c.plan, price: c.price, scheme: c.scheme }');
    expect(SUBSCRIBE_JS).not.toMatch(/localStorage|sessionStorage|matchMedia|data-theme|#[0-9a-f]{6}/i);
  });
});
