// What the Billing card's script does for Plan 14 step 3 when it runs (rework round 1, item 18 and M1): the Account
// page's document, the shared /dash/dash.js and /dash/billing.js run in one fresh Node `vm` context against the stand-in
// document of test/pages-dom.ts, with a fetch the test answers. The days of a scheduled move are written in the
// viewer's own time (the process's time zone, set here to one west of UTC). Node only.
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_HTML } from "../src/dash/account.ts";
import { billingScript } from "../src/dash/billing.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { OFFER_PERSONAL, OFFER_YEARLY } from "./fake-stripe.ts";
import { BILLING_JS_BD76AF0 } from "./fixtures/billing-js-bd76af0.ts";
import { BILLING_JS_DB0A382_NULL, BILLING_JS_DB0A382_YEARLY } from "./fixtures/billing-js-db0a382.ts";
import { markupOf } from "./pages-dom.ts";
import { FakeDocument, type FakeElement } from "./pages-dom.ts";

const TZ = process.env.TZ;
beforeAll(() => void (process.env.TZ = "America/Los_Angeles"));
afterAll(() => void (process.env.TZ = TZ));

/** The move's moment: 20 January 2027 at 05:00 UTC, which is the evening of 19 January in Los Angeles. */
const ENDS = Date.UTC(2027, 0, 20, 5);
const NOW = Date.UTC(2026, 11, 10, 18);

type Answer = { status: number; json?: unknown } | "network";
type Req = { method: string; path: string; body: string | undefined };

function page(respond: (r: Req) => Answer, script: string = billingScript(OFFER_PERSONAL)) {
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
  vm.runInContext(script, ctx);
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
  async function toConfirm(after: Answer, later: Answer = { status: 200, json: scheduledState() }, ends = ENDS) {
    let gets = 0;
    const p = page((r) => {
      if (r.method === "GET") return gets++ === 0 ? { status: 200, json: essentials({ change_plan: ["personal"] }) } : later;
      if (r.path === "/api/v1/billing/plan-change/preview") return { status: 200, json: { ...PREVIEW, ends } };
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

  it("the confirmation step writes its days in the viewer's own time (the undo's a day before the move: rework 3 item 20)", async () => {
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

describe("rework round 2: the days (P3)", () => {
  async function days(tz: string, ends: number) {
    process.env.TZ = tz;
    try {
      let gets = 0;
      const p = page((r) => {
        if (r.method === "GET") return { status: 200, json: gets++ === 0 ? essentials({ change_plan: ["personal"] }) : essentials({ scheduled_change: { plan: "Mythicshot Personal", at: ends, undo: true }, next_payment_at: ends }) };
        if (r.path === "/api/v1/billing/plan-change/preview") return { status: 200, json: { ...PREVIEW, ends } };
        return { status: 200, json: { outcome: "scheduled", plan: "personal", at: ends } };
      });
      await p.settle();
      p.$("bc-change")!.click();
      (p.doc.root.all().find((e) => e.tagName === "input" && e.value === "personal") as FakeElement).click();
      p.$("pc-next")!.click();
      await p.settle();
      const keep = p.$("pc-lines")!.all().filter((e) => e.tagName === "dd")[0]!.textContent;
      const foot = p.text("pc-foot")!;
      const go = p.text("pc-go")!;
      p.$("pc-go")!.click();
      await p.settle();
      const card = p.text("bc-sched-text")!;
      const next = p.doc.root.all().find((e) => e.getAttribute("data-row") === "next-payment" || (e.tagName === "div" && e.textContent.startsWith("Next payment")))?.textContent ?? "";
      return { keep, until: foot.replace("Nothing is sent back for the time already paid. You can undo this until ", "").replace(/\.$/, ""), go: go.replace("Change on ", ""), card: card.replace("Changes to Mythicshot Personal on ", "").replace(/\.$/, ""), next };
    } finally {
      process.env.TZ = "America/Los_Angeles";
    }
  }

  it("Los Angeles: the evening before the UTC day, the same day in all places, the card's Next payment row included", async () => {
    const d = await days("America/Los_Angeles", ENDS);
    expect([d.keep, d.until, d.go, d.card]).toEqual(["19 January 2027", "18 January 2027", "19 January 2027", "19 January 2027"]);
    expect(d.next).toContain("19 January 2027");
  });

  it("UTC+13: the same UTC moment is already the 20th", async () => {
    const d = await days("Etc/GMT-13", ENDS);
    expect([d.keep, d.until, d.go, d.card]).toEqual(["20 January 2027", "19 January 2027", "20 January 2027", "20 January 2027"]);
  });

  it("exactly at local midnight: the change is on the 20th, the undo until the 19th", async () => {
    const d = await days("America/Los_Angeles", Date.UTC(2027, 0, 20, 8));
    expect([d.keep, d.until, d.go, d.card]).toEqual(["20 January 2027", "19 January 2027", "20 January 2027", "20 January 2027"]);
  });

  it("a day the clocks change: 03:00 on 14 March is that day; its midnight the day before for the undo", async () => {
    const at3 = await days("America/Los_Angeles", Date.UTC(2027, 2, 14, 10));
    expect([at3.keep, at3.until, at3.go]).toEqual(["14 March 2027", "13 March 2027", "14 March 2027"]);
    const atMidnight = await days("America/Los_Angeles", Date.UTC(2027, 2, 14, 8));
    expect([atMidnight.keep, atMidnight.until]).toEqual(["14 March 2027", "13 March 2027"]);
  });
});

describe("rework round 2: the undo's refusals (P2), P4 and P5", () => {
  const LINES: Record<string, string> = {
    plan_change_too_late: "It is too late to undo this here: your plan is changing to Mythicshot Personal now.",
    plan_change_not_scheduled: "No move to Mythicshot Personal is scheduled any more. Your plan stays as it is.",
    plan_change_undo_unavailable: "We could not undo this here. We have been told and are looking into it.",
    plan_change_no_answer: "Stripe did not answer in time. Press the button again.",
    plan_change_busy: "This is already being changed. Try again in a minute.",
  };
  for (const [error, said] of Object.entries(LINES)) {
    it(`${error}: its own line on the card, shown and focused`, async () => {
      const p = page((r) => (r.method === "GET" ? { status: 200, json: scheduledState() } : { status: error === "plan_change_no_answer" ? 502 : 409, json: { error } }));
      await p.settle();
      p.$("bc-undo")!.click();
      await p.settle();
      const line = p.doc.root.all().find((e) => e.getAttribute("role") === "status" && !e.hidden && e.textContent === said);
      expect(line, error).toBeDefined();
      expect(p.doc.activeElement).toBe(line);
    });
  }

  it("P4: the box's not-offered answer for an Essentials subscriber redraws the card with no \"Your plan is now\" claim", async () => {
    let gets = 0;
    const p = page((r) => {
      if (r.method === "GET") return { status: 200, json: gets++ === 0 ? essentials({ change_plan: ["personal"] }) : essentials({ change_plan: ["personal"] }) };
      return { status: 409, json: { error: "plan_change_not_offered" } };
    });
    await p.settle();
    p.$("bc-change")!.click();
    (p.doc.root.all().find((e) => e.tagName === "input" && e.value === "personal") as FakeElement).click();
    p.$("pc-next")!.click();
    await p.settle();
    expect(p.$("pc-dialog")).toBeNull();
    expect(p.doc.root.all().some((e) => e.textContent.startsWith("Your plan is now"))).toBe(false);
  });

  it("P5: scheduled, and the state cannot be read after: the card says the move from the confirmation's answer", async () => {
    const p = await toConfirmOutside({ status: 200, json: { outcome: "scheduled", plan: "personal", at: ENDS } }, "network");
    p.$("pc-go")!.click();
    await p.settle();
    expect(p.doc.root.all().some((e) => !e.hidden && e.textContent === "Changes to Mythicshot Personal on 19 January 2027.")).toBe(true);
  });
});

async function toConfirmOutside(after: Answer, later: Answer, ends = ENDS) {
  let gets = 0;
  const p = page((r) => {
    if (r.method === "GET") return gets++ === 0 ? { status: 200, json: essentials({ change_plan: ["personal"] }) } : later;
    if (r.path === "/api/v1/billing/plan-change/preview") return { status: 200, json: { ...PREVIEW, ends } };
    return after;
  });
  await p.settle();
  p.$("bc-change")!.click();
  (p.doc.root.all().find((e) => e.tagName === "input" && e.value === "personal") as FakeElement).click();
  p.$("pc-next")!.click();
  await p.settle();
  return p;
}

describe("rework round 3: the page", () => {
  async function untilIn(tz: string, ends: number) {
    process.env.TZ = tz;
    try {
      const p = await toConfirmOutside({ status: 200, json: { outcome: "scheduled", plan: "personal", at: ends } }, { status: 200, json: scheduledState() }, ends);
      return { until: p.text("pc-foot")!.replace("Nothing is sent back for the time already paid. You can undo this until ", "").replace(/\.$/, ""), go: p.text("pc-go")!.replace("Change on ", "") };
    } finally {
      process.env.TZ = "America/Los_Angeles";
    }
  }

  it("20: the undo's day is the viewer's day of a day before the move (Los Angeles, UTC+13), today with less than a day left, and the DST day", async () => {
    expect(await untilIn("America/Los_Angeles", ENDS)).toEqual({ until: "18 January 2027", go: "19 January 2027" });
    expect(await untilIn("Etc/GMT-13", ENDS)).toEqual({ until: "19 January 2027", go: "20 January 2027" });
    // 00:30 local on 20 January in Los Angeles: a day before is 00:30 on the 19th.
    expect(await untilIn("America/Los_Angeles", Date.UTC(2027, 0, 20, 8, 30))).toEqual({ until: "19 January 2027", go: "20 January 2027" });
    // Three hours away: today.
    expect(await untilIn("America/Los_Angeles", NOW + 3 * 3_600_000)).toEqual({ until: "10 December 2026", go: "10 December 2026" });
    // The DST day in Los Angeles: 03:00 on 14 March; a day before is 02:00 on the 13th.
    expect(await untilIn("America/Los_Angeles", Date.UTC(2027, 2, 14, 10))).toEqual({ until: "13 March 2027", go: "14 March 2027" });
  });

  it("13 and 22: not offered says the failure on the card for an Essentials subscriber; for Personal, the plan now if it changed", async () => {
    let gets = 0;
    const p = page((r) => {
      if (r.method === "GET") return { status: 200, json: essentials({ change_plan: ["personal"] }) };
      return { status: 409, json: { error: "plan_change_not_offered" } };
    });
    await p.settle();
    p.$("bc-change")!.click();
    (p.doc.root.all().find((e) => e.tagName === "input" && e.value === "personal") as FakeElement).click();
    p.$("pc-next")!.click();
    await p.settle();
    const shown = p.doc.root.all().find((e) => e.getAttribute("role") === "status" && !e.hidden && e.textContent === "Something went wrong. Try again in a moment.");
    expect(shown).toBeDefined();
    expect(p.doc.activeElement).toBe(shown);
    const q = page((r) => {
      if (r.method === "GET") return { status: 200, json: gets++ === 0 ? { state: "subscribed", plan: "Mythicshot Personal", interval: "year", price: "$36 a year", next_payment_at: ENDS, allowance_bytes: 1024 ** 3, used_bytes: 0, change_plan: ["yearly", "monthly"] } : essentials() };
      return { status: 409, json: { error: "plan_change_not_offered" } };
    });
    await q.settle();
    q.$("bc-change")!.click();
    (q.doc.root.all().find((e) => e.tagName === "input" && e.value === "yearly") as FakeElement).click();
    q.$("pc-next")!.click();
    await q.settle();
    expect(q.doc.root.all().some((e) => e.textContent === "Your plan is now Mythicshot Essentials, yearly.")).toBe(true);
  });

  it("15: held lines: after an undo refused, under the scheduled line; for a stuck claim, step 2's line", async () => {
    const p = page(() => ({ status: 200, json: essentials({ scheduled_change: { plan: "Mythicshot Personal", at: ENDS, undo: false, held: true } }) }));
    await p.settle();
    expect(p.text("bc-held")).toBe("We could not undo this here. We have been told and are looking into it.");
    const q = page(() => ({ status: 200, json: essentials({ plan_change_held: true }) }));
    await q.settle();
    expect(q.doc.root.all().some((e) => e.textContent === "Your last attempt to change plan is still being sorted out. We have been told and are looking into it.")).toBe(true);
  });

  it("16: the not-scheduled line takes the dropped hint's place", async () => {
    let n = 0;
    const p = page((r) => {
      if (r.method === "GET") return { status: 200, json: n++ === 0 ? scheduledState() : essentials({ plan_change_dropped: true, change_plan: ["personal"] }) };
      return { status: 409, json: { error: "plan_change_not_scheduled" } };
    });
    await p.settle();
    p.$("bc-undo")!.click();
    await p.settle();
    expect(p.doc.root.all().some((e) => !e.hidden && e.textContent === "No move to Mythicshot Personal is scheduled any more. Your plan stays as it is.")).toBe(true);
    expect(p.$("bc-dropped")).toBeNull();
  });

  it("18: the fallback after scheduling writes the Next payment row in the same local day", async () => {
    const p = await toConfirmOutside({ status: 200, json: { outcome: "scheduled", plan: "personal", at: ENDS } }, "network");
    p.$("pc-go")!.click();
    await p.settle();
    expect(p.text("bc-next")).toBe("19 January 2027");
  });
});

describe("rework round 4: the page", () => {
  it("12 and 19: held shows no undo button; after an undo refused as unavailable the held text is said once and focused", async () => {
    const p = page(() => ({ status: 200, json: essentials({ scheduled_change: { plan: "Mythicshot Personal", at: ENDS, undo: false, held: true } }) }));
    await p.settle();
    expect(p.$("bc-undo")).toBeNull();
    let n = 0;
    const q = page((r) => {
      if (r.method === "GET") return { status: 200, json: n++ === 0 ? scheduledState() : essentials({ scheduled_change: { plan: "Mythicshot Personal", at: ENDS, undo: false, held: true } }) };
      return { status: 409, json: { error: "plan_change_undo_unavailable" } };
    });
    await q.settle();
    q.$("bc-undo")!.click();
    await q.settle();
    const said = q.doc.root.all().filter((e) => !e.hidden && e.textContent === "We could not undo this here. We have been told and are looking into it.");
    expect(said.length).toBe(1);
    expect(q.doc.activeElement).toBe(said[0]);
  });

  it("19: a stale scheduling with no schedule offers Change plan again; a Personal row with a stuck record explains before the box", async () => {
    const p = page(() => ({ status: 200, json: essentials({ change_plan: ["personal"] }) }));
    await p.settle();
    expect(p.$("bc-change")).not.toBeNull();
    const q = page(() => ({ status: 200, json: { state: "subscribed", plan: "Mythicshot Personal", interval: "year", price: "$36 a year", next_payment_at: ENDS, allowance_bytes: 1024 ** 3, used_bytes: 0, plan_change_held: true } }));
    await q.settle();
    expect(q.doc.root.all().some((e) => e.textContent === "Your last attempt to change plan is still being sorted out. We have been told and are looking into it.")).toBe(true);
    expect(q.$("bc-change")).toBeNull();
  });

  it("15: the undo's day is never later than the move's own day, also with a viewer's clock ahead", async () => {
    // A clock ahead by two days: the move seems a day away already past; the undo's day is the move's own day at most.
    const p = await toConfirmOutside({ status: 200, json: { outcome: "scheduled", plan: "personal", at: NOW - DAY_MS } }, { status: 200, json: scheduledState() }, NOW - DAY_MS);
    const until = p.text("pc-foot")!.replace("Nothing is sent back for the time already paid. You can undo this until ", "").replace(/\.$/, "");
    const go = p.text("pc-go")!.replace("Change on ", "");
    expect(until).toBe(go);
  });

  it("17: under a free plan given meanwhile, the dropped and held lines are said on the card", async () => {
    const p = page(() => ({ status: 200, json: { state: "granted", plan: "Mythicshot Essentials", granted_until: null, allowance_bytes: 5 * 1024 ** 3, used_bytes: 0, plan_change_dropped: true, plan_change_held: true } }));
    await p.settle();
    expect(p.doc.root.all().some((e) => e.textContent === "Your move to Mythicshot Personal is no longer scheduled. Your plan stays as it is.")).toBe(true);
    expect(p.doc.root.all().some((e) => e.textContent === "Your last attempt to change plan is still being sorted out. We have been told and are looking into it.")).toBe(true);
  });
});

const DAY_MS = 86_400_000;

describe("round 5: the card's words whatever the prices kept (O1)", () => {
  for (const [name, script] of [["a cold cache (no prices kept)", () => billingScript(null)], ["Personal off sale", () => billingScript(OFFER_YEARLY)]] as const) {
    it(`${name}: the scheduled line and its undo are shown and work; held, dropped and checking lines are said`, async () => {
      let n = 0;
      const p = page((r) => {
        if (r.method === "GET") return { status: 200, json: n++ === 0 ? scheduledState() : essentials() };
        return { status: 200, json: { outcome: "kept" } };
      }, script());
      await p.settle();
      expect(p.text("bc-sched-text")).toBe("Changes to Mythicshot Personal on 19 January 2027.");
      p.$("bc-undo")!.click();
      await p.settle();
      expect(p.doc.root.all().some((e) => !e.hidden && e.textContent === "You keep your current plan.")).toBe(true);
      const q = page(() => ({ status: 200, json: essentials({ plan_change_dropped: true, plan_change_held: true }) }), script());
      await q.settle();
      expect(q.doc.root.all().some((e) => e.textContent === "Your move to Mythicshot Personal is no longer scheduled. Your plan stays as it is.")).toBe(true);
      expect(q.doc.root.all().some((e) => e.textContent === "Your last attempt to change plan is still being sorted out. We have been told and are looking into it.")).toBe(true);
      const c = page(() => ({ status: 200, json: essentials({ plan_change_checking: true }) }), script());
      await c.settle();
      expect(c.doc.root.all().some((e) => e.textContent === "Your move to Mythicshot Personal is being checked. We have been told and are looking into it.")).toBe(true);
    });
  }

  it("R5: a move held from a schedule edited in Stripe shows no date line, only its own held line", async () => {
    const p = page(() => ({ status: 200, json: essentials({ plan_change_checking: true }) }));
    await p.settle();
    expect(p.$("bc-sched")).toBeNull();
    expect(p.doc.root.all().filter((e) => e.textContent === "Your move to Mythicshot Personal is being checked. We have been told and are looking into it.").length).toBe(1);
  });

  it("the subscribed and the granted cards are as built at bd76af0 when the state has no plan change (apart from the Next payment row's id)", async () => {
    const states = [
      { state: "subscribed", plan: "Mythicshot Essentials", interval: "year", price: "$70 a year", next_payment_at: ENDS, allowance_bytes: 5 * 1024 ** 3, used_bytes: 0, manage: true },
      { state: "granted", plan: "Mythicshot Essentials", granted_until: null, allowance_bytes: 5 * 1024 ** 3, used_bytes: 0 },
    ];
    for (const st of states) {
      const now = page(() => ({ status: 200, json: st }));
      const then = page(() => ({ status: 200, json: st }), BILLING_JS_BD76AF0);
      await now.settle();
      await then.settle();
      const card = (x: ReturnType<typeof page>) => markupOf(x.$("billing-card")!).replace(' id="bc-next"', "");
      expect(card(now), st.state).toBe(card(then));
    }
  });
});

describe("activation rework 1, item 8: the cards with no plan change are as built at db0a382", () => {
  const D = 86_400_000;
  const GB = 1024 ** 3;
  const STATES: Record<string, Record<string, unknown>> = {
    trial_plenty: { state: "trial", trial_ends_at: NOW + 20 * D, days_left: 20, allowance_bytes: GB, used_bytes: 0 },
    trial_warning: { state: "trial", trial_ends_at: NOW + 2 * D, days_left: 2, allowance_bytes: GB, used_bytes: GB / 2 },
    trial_over: { state: "trial_over", trial_ends_at: NOW - D, content_removed_at: NOW + 20 * D, account_removed_at: NOW + 40 * D, allowance_bytes: GB, used_bytes: 0 },
    monthly_priced: { state: "subscribed", plan: "Mythicshot Essentials", interval: "month", price: "$7 a month", next_payment_at: NOW + 10 * D, allowance_bytes: 5 * GB, used_bytes: 0, manage: true },
    monthly_unpriced: { state: "subscribed", plan: "Mythicshot Essentials", interval: "month", next_payment_at: NOW + 10 * D, allowance_bytes: 5 * GB, used_bytes: 0, manage: true },
    past_due: { state: "past_due", plan: "Mythicshot Essentials", interval: "month", price: "$7 a month", next_payment_at: NOW + 3 * D, allowance_bytes: 5 * GB, used_bytes: 0, manage: true },
    ending: { state: "ending", plan: "Mythicshot Essentials", interval: "year", price: "$70 a year", ends_at: NOW + 30 * D, allowance_bytes: 5 * GB, used_bytes: 0, manage: true },
    granted_end: { state: "granted", plan: "Mythicshot Essentials", granted_until: NOW + 60 * D, days_left: 60, allowance_bytes: 5 * GB, used_bytes: 0 },
    granted_soon: { state: "granted", plan: "Mythicshot Essentials", granted_until: NOW + 5 * D, days_left: 5, then: "trial_over", allowance_bytes: 5 * GB, used_bytes: 0 },
    granted_no_end: { state: "granted", plan: "Mythicshot Essentials", granted_until: null, allowance_bytes: 5 * GB, used_bytes: 0 },
    ended: { state: "ended", plan: "Mythicshot Essentials", ended_at: NOW - 3 * D, allowance_bytes: GB, used_bytes: 0 },
  };
  for (const [offer, now, then] of [["no prices kept", () => billingScript(null), BILLING_JS_DB0A382_NULL], ["Personal off sale", () => billingScript(OFFER_YEARLY), BILLING_JS_DB0A382_YEARLY]] as const) {
    for (const [name, st] of Object.entries(STATES)) {
      it(`${offer}: ${name}`, async () => {
        const a = page(() => ({ status: 200, json: st }), now());
        const b = page(() => ({ status: 200, json: st }), then);
        await a.settle();
        await b.settle();
        const body = (x: ReturnType<typeof page>) => markupOf(x.doc.body).replace(' id="bc-next"', "");
        expect(body(a)).toBe(body(b));
      });
    }
  }
});
