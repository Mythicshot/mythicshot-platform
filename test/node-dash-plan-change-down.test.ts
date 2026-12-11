// What the Billing card's script does for Plan 14 step 3 when it runs (rework round 1, item 18 and M1): the Account
// page's document, the shared /dash/dash.js and /dash/billing.js run in one fresh Node `vm` context against the stand-in
// document of test/pages-dom.ts, with a fetch the test answers. The days of a scheduled move are written in the
// viewer's own time (the process's time zone, set here to one west of UTC). Node only.
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_HTML } from "../src/dash/account.ts";
import { billingScript } from "../src/dash/billing.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { OFFER_PERSONAL } from "./fake-stripe.ts";
import { FakeDocument, type FakeElement } from "./pages-dom.ts";

const TZ = process.env.TZ;
beforeAll(() => void (process.env.TZ = "America/Los_Angeles"));
afterAll(() => void (process.env.TZ = TZ));

/** The move's moment: 20 January 2027 at 05:00 UTC, which is the evening of 19 January in Los Angeles. */
const ENDS = Date.UTC(2027, 0, 20, 5);
const NOW = Date.UTC(2026, 11, 10, 18);

type Answer = { status: number; json?: unknown } | "network";
type Req = { method: string; path: string; body: string | undefined };

function page(respond: (r: Req) => Answer) {
  const doc = new FakeDocument(ACCOUNT_HTML);
  const fetched: Req[] = [];
  const pending: Promise<unknown>[] = [];
  const fetch = (path: string, init: Record<string, unknown> = {}) => {
    const req = { method: String(init.method ?? "GET"), path, body: init.body as string | undefined };
    fetched.push(req);
    const p = Promise.resolve(respond(req)).then((a) => {
      if (a === "network") throw new TypeError("Failed to fetch");
      return new Response(a.json === undefined ? null : JSON.stringify(a.json), { status: a.status, headers: { "content-type": "application/json" } });
    });
    pending.push(p.catch(() => {}));
    return p;
  };
  const ctx = vm.createContext({ document: doc, location: { pathname: "/account", hash: "", search: "", origin: "https://app.example.com", replace() {}, assign() {} }, fetch, setTimeout: () => 0 });
  vm.runInContext(`(function () { var Real = Date; Date = function (v) { return arguments.length === 0 ? new Real(${NOW}) : new Real(v); }; Date.now = function () { return ${NOW}; }; Date.prototype = Real.prototype; })();`, ctx);
  vm.runInContext(DASH_JS, ctx);
  vm.runInContext(billingScript(OFFER_PERSONAL), ctx);
  const $ = (id: string) => doc.root.all().find((e) => e.id === id) ?? null;
  return {
    doc,
    fetched,
    $,
    text: (id: string) => $(id)?.textContent ?? null,
    async settle() {
      for (let i = 0; i < 30; i++) {
        await Promise.race([Promise.all(pending), new Promise((r) => globalThis.setTimeout(r, 1))]);
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

const essentials = (more: Record<string, unknown> = {}) => ({ state: "subscribed", plan: "Mythicshot Essentials", interval: "year", price: "$70 a year", next_payment_at: ENDS, allowance_bytes: 5 * 1024 ** 3, used_bytes: 0, manage: true, ...more });
const scheduledState = (undo = true) => essentials({ scheduled_change: { plan: "Mythicshot Personal", at: ENDS, undo } });
const PREVIEW = { token: "a".repeat(32), plan: "personal", ends: ENDS, title: "Move to Mythicshot Personal", lines: [["You keep Mythicshot Essentials until", "20 January 2027"], ["Then Mythicshot Personal, one year", "$36.00"]], total: ["Charged today", "$0.00"], foot: "Nothing is sent back for the time already paid. You can undo this until 20 January 2027.", go: "Change on 20 January 2027", warn: null };

describe("the Billing card's scheduled move", () => {
  it("writes the day in the viewer's own time, and offers Keep my current plan, which keeps the plan and says so", async () => {
    let n = 0;
    const p = page((r) => {
      if (r.method === "GET" && r.path === "/api/v1/billing") return { status: 200, json: n++ === 0 ? scheduledState() : essentials({ change_plan: ["personal"] }) };
      if (r.method === "POST" && r.path === "/api/v1/billing/plan-change/undo") return { status: 200, json: { outcome: "kept" } };
      throw new Error(`unexpected ${r.method} ${r.path}`);
    });
    await p.settle();
    expect(p.text("bc-sched-text")).toBe("Changes to Mythicshot Personal on 19 January 2027.");
    expect(p.$("bc-change")).toBeNull();
    p.$("bc-undo")!.click();
    await p.settle();
    expect(p.fetched.map((f) => `${f.method} ${f.path}`)).toEqual(["GET /api/v1/billing", "POST /api/v1/billing/plan-change/undo", "GET /api/v1/billing"]);
    expect(p.$("bc-sched")).toBeNull();
    expect(p.doc.root.all().some((e) => e.textContent === "You keep your current plan.")).toBe(true);
    expect(p.$("bc-change")).not.toBeNull();
  });

  it("shows the move without the undo while a confirmation is still in hand", async () => {
    const p = page(() => ({ status: 200, json: scheduledState(false) }));
    await p.settle();
    expect(p.text("bc-sched-text")).toBe("Changes to Mythicshot Personal on 19 January 2027.");
    expect(p.$("bc-undo")).toBeNull();
  });

  it("a state request that fails after the undo says what happened and gives the button back; never a disabled button with no words", async () => {
    let n = 0;
    const p = page((r) => {
      if (r.method === "GET") return n++ === 0 ? { status: 200, json: scheduledState() } : "network";
      return { status: 200, json: { outcome: "kept" } };
    });
    await p.settle();
    const u = p.$("bc-undo")!;
    u.click();
    await p.settle();
    const line = p.doc.root.all().find((e) => e.getAttribute("role") === "status" && e.closest("div") !== null && !e.hidden);
    expect(line?.textContent).toBe("You keep your current plan.");
    expect(u.disabled).toBe(false);
  });

  it("a dropped move is said on the card", async () => {
    const p = page(() => ({ status: 200, json: essentials({ plan_change_dropped: true, change_plan: ["personal"] }) }));
    await p.settle();
    expect(p.doc.root.all().some((e) => e.textContent === "Your move to Mythicshot Personal is no longer scheduled. Your plan stays as it is.")).toBe(true);
  });
});

describe("the box, moving down", () => {
  async function toConfirm(after: Answer) {
    let gets = 0;
    const p = page((r) => {
      if (r.method === "GET") return { status: 200, json: gets++ === 0 ? essentials({ change_plan: ["personal"] }) : scheduledState() };
      if (r.path === "/api/v1/billing/plan-change/preview") return { status: 200, json: PREVIEW };
      if (r.path === "/api/v1/billing/plan-change") return after;
      throw new Error(`unexpected ${r.method} ${r.path}`);
    });
    await p.settle();
    p.$("bc-change")!.click();
    const personal = p.doc.root.all().find((e) => e.tagName === "input" && e.value === "personal") as FakeElement;
    personal.click();
    p.$("pc-next")!.click();
    await p.settle();
    return p;
  }

  it("the confirmation step writes both days in the viewer's own time, the undo's the last whole day before the change", async () => {
    const p = await toConfirm({ status: 200, json: { outcome: "scheduled", plan: "personal", at: ENDS } });
    const lines = p.$("pc-lines")!.all().filter((e) => e.tagName === "dd").map((e) => e.textContent);
    expect(lines[0]).toBe("19 January 2027");
    expect(p.text("pc-foot")).toBe("Nothing is sent back for the time already paid. You can undo this until 18 January 2027.");
    expect(p.text("pc-go")).toBe("Change on 19 January 2027");
    p.$("pc-go")!.click();
    await p.settle();
    expect(p.$("pc-dialog")).toBeNull();
    expect(p.text("bc-sched-text")).toBe("Changes to Mythicshot Personal on 19 January 2027.");
  });

  it("409 plan_change_scheduled closes the box and draws the card again", async () => {
    const p = await toConfirm({ status: 409, json: { error: "plan_change_scheduled" } });
    p.$("pc-go")!.click();
    await p.settle();
    expect(p.$("pc-dialog")).toBeNull();
    expect(p.text("bc-sched-text")).toBe("Changes to Mythicshot Personal on 19 January 2027.");
  });

  it("502 stripe_unavailable goes back to the plans and says so", async () => {
    const p = await toConfirm({ status: 502, json: { error: "stripe_unavailable" } });
    p.$("pc-go")!.click();
    await p.settle();
    expect(p.$("pc-pick")!.hidden).toBe(false);
    expect(p.$("pc-message")!.hidden).toBe(false);
  });
});
