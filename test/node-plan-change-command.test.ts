// The server command's plan-change (src/node/admin.ts), run in this process on a database file in a scratch folder,
// as `cpanel.sh admin plan-change` runs it: show prints a workspace's plan change in hand (its state, amounts and
// Stripe ids, never a secret); clear removes it so the subscriber can preview again, refusing while Stripe still holds
// the change, and writes one plan_change_cleared row under the operator's fixed id with by "cli". Fake Stripe. Node only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATOR_ACTOR } from "../src/jobs.ts";
import { PLAN_CHANGE_SAID, runAdmin } from "../src/node/admin.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";
import { FakeStripe } from "./fake-stripe.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const BASE_ENV = { SETUP_CODE: "made-up-setup-code-0123456789abcdef", SITE_HOST: "app.example.com" };
const BILLING_ENV = { STRIPE_API_KEY: "rk_test_made_up", STRIPE_WEBHOOK_SECRET: "whsec_made_up", STRIPE_PUBLISHABLE_KEY: "pk_test_made_up" };
const none = { put: async () => {}, get: async () => null, delete: async () => {} };
const NOW = Date.UTC(2027, 0, 10, 12);
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const record = (state: string, more: Record<string, unknown> = {}) => JSON.stringify({ v: 1, token: "a".repeat(32), state, target: "yearly", price: "price_FAKE_YEARLY", from: "price_FAKE_PERSONAL", sub: "sub_A", item: "si_TfftB3cKAPe0Zr", customer: "cus_A", due: 5200, cur: "usd", fig: { total: 5200, tax: 0, left: 0, plus: 7000, minus: 1800, card: "pm_1Fake", start: "10 January 2027", end: "10 January 2028" }, at: NOW - 3_600_000, first: NOW - 3_000_000, ...more });

async function site(state: string, more: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dp-plan-change-cli-"));
  made.push(dir);
  const db = new NodeDb(join(dir, "db.sqlite"));
  await migrate(db, MIGRATIONS_DIR);
  const deps: Deps = { db, drafts: none, pub: none, config: { publicImageBase: "", setupCode: null }, now: () => NOW };
  const a = await workspaceStatements(deps, "Alpha", "alpha@example.com");
  await db.batch([...a.stmts, { sql: "UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active', subscription_plan_personal = 1, plan_change = ? WHERE id = ?", params: [record(state, more), a.workspaceId] }]);
  const stripe = new FakeStripe();
  stripe.subscription("sub_A", "cus_A", "active", { price: "price_FAKE_PERSONAL" });
  return { dir, db, ws: a.workspaceId, stripe };
}

async function run(s: { dir: string; stripe: FakeStripe }, args: string[]) {
  const lines: string[] = [];
  const code = await runAdmin(args, { ...BASE_ENV, ...BILLING_ENV, DATA_DIR: s.dir }, (l) => lines.push(l), { now: () => NOW, makeStripe: () => s.stripe });
  return { code, lines };
}

describe("plan-change", () => {
  it("show prints the state, amounts and Stripe ids; clear removes a paid-without-the-change record with its row", async () => {
    const s = await site("paid_unapplied", { invoice: "in_1Changeaaaaaaaaaaaaaaa", charged: 5200 });
    try {
      const shown = await run(s, ["plan-change", "show", s.ws]);
      expect(shown.code).toBe(0);
      expect(shown.lines).toEqual(PLAN_CHANGE_SAID.show(s.ws, JSON.parse(record("paid_unapplied", { invoice: "in_1Changeaaaaaaaaaaaaaaa", charged: 5200 }))));
      expect(shown.lines.join("\n")).not.toMatch(/rk_|whsec_|@/);
      // Money taken without the change: cleared only with --paid-handled (rework 4 item 7).
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.paidTaken] });
      expect(await run(s, ["plan-change", "clear", s.ws, "--paid-handled"])).toEqual({ code: 0, lines: [PLAN_CHANGE_SAID.cleared(s.ws, "paid_unapplied")] });
      expect(await s.db.first("SELECT plan_change FROM workspace WHERE id = ?", [s.ws])).toEqual({ plan_change: null });
      const rows = await s.db.all<{ user_id: string; detail: string }>("SELECT user_id, detail FROM audit WHERE event = 'plan_change_cleared'");
      expect(rows.map((r) => [r.user_id, JSON.parse(r.detail)])).toEqual([[OPERATOR_ACTOR, { state: "paid_unapplied", by: "cli", paid_handled: 1 }]]);
      expect(await run(s, ["plan-change", "show", s.ws])).toEqual({ code: 0, lines: [PLAN_CHANGE_SAID.none] });
    } finally {
      s.db.close();
    }
  });

  it("clear refuses while Stripe still holds the change, and goes once it does not", async () => {
    const s = await site("bank", { invoice: "in_1Changeaaaaaaaaaaaaaaa", url: "https://invoice.stripe.com/i/x" });
    try {
      s.stripe.subscriptions.get("sub_A")!.pending_update = { expires_at: Math.floor(NOW / 1000) + 3600 };
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.held] });
      s.stripe.down = true;
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.noStripe] });
      s.stripe.down = false;
      s.stripe.subscriptions.get("sub_A")!.pending_update = null;
      expect((await run(s, ["plan-change", "clear", s.ws])).code).toBe(0);
    } finally {
      s.db.close();
    }
  });

  it("merge gate B1, B2: show names an overcharge over the cap; clear refuses while the change's invoice may still be paid or a credit is owed; a subscription Stripe no longer has holds nothing", async () => {
    const over = await site("changed", { overDue: 150, charged: 5350 });
    try {
      expect((await run(over, ["plan-change", "show", over.ws])).lines.join("\n")).toContain("150 usd over the cap");
    } finally {
      over.db.close();
    }
    const open = await site("void_due", { invoice: "in_1Changeaaaaaaaaaaaaaaa" });
    try {
      open.stripe.invoices.set("in_1Changeaaaaaaaaaaaaaaa", { id: "in_1Changeaaaaaaaaaaaaaaa", object: "invoice", status: "open" });
      expect(await run(open, ["plan-change", "clear", open.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.invoiceOpen] });
      open.stripe.invoices.get("in_1Changeaaaaaaaaaaaaaaa")!.status = "void";
      expect((await run(open, ["plan-change", "clear", open.ws])).code).toBe(0);
    } finally {
      open.db.close();
    }
    const owed = await site("changed", { creditDue: 100, charged: 5300 });
    try {
      expect(await run(owed, ["plan-change", "clear", owed.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.creditOwed] });
    } finally {
      owed.db.close();
    }
    const gone = await site("unknown");
    try {
      gone.stripe.subscriptions.delete("sub_A");
      expect((await run(gone, ["plan-change", "clear", gone.ws])).code).toBe(0);
    } finally {
      gone.db.close();
    }
  });

  it("Plan 14 step 3: show prints a scheduled move to Personal; clear refuses while Stripe still holds a schedule on the subscription, and goes once released", async () => {
    const down = { v: 1, kind: "down", token: "b".repeat(32), state: "down_scheduled", plan_was: "yearly", sub: "sub_A", customer: "cus_A", from: "price_FAKE_YEARLY", to: "price_FAKE_PERSONAL", ends: NOW + 30 * 86_400_000, amount: 3600, cur: "usd", at: NOW - 3_600_000, first: NOW - 3_000_000, claimed: NOW - 3_000_000, schedule: "sub_sched_1Aaaaaaaaaaaaaaa" };
    const s = await site("unknown");
    try {
      await s.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), s.ws]);
      s.stripe.subscriptions.get("sub_A")!.schedule = down.schedule;
      const shown = await run(s, ["plan-change", "show", s.ws]);
      expect(shown.lines).toEqual([...PLAN_CHANGE_SAID.showDown(s.ws, down as never), PLAN_CHANGE_SAID.downFlags(down as never)]);
      expect(shown.lines[0]).toContain("to Mythicshot Personal on ");
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.scheduleHeld] });
      s.stripe.subscriptions.get("sub_A")!.schedule = null;
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 0, lines: [PLAN_CHANGE_SAID.cleared(s.ws, "down_scheduled")] });
      expect(await s.db.first("SELECT plan_change FROM workspace WHERE id = ?", [s.ws])).toEqual({ plan_change: null });
    } finally {
      s.db.close();
    }
  });

  it("rework 10: with no invoice known, clear refuses on a PAID change invoice in the window too, also on a later page of Stripe's list", async () => {
    const s = await site("unknown");
    try {
      const inv = (id: string, status: string, reason: string) => ({ id, object: "invoice", status, billing_reason: reason, customer: "cus_A", subscription: "sub_A", parent: { subscription_details: { subscription: "sub_A" } }, created: Math.floor((NOW - 3_000_000) / 1000), amount_paid: 5200 });
      for (let n = 0; n < 120; n++) s.stripe.invoices.set(`in_1Cycle${String(n).padStart(16, "0")}`, inv(`in_1Cycle${String(n).padStart(16, "0")}`, "paid", "subscription_cycle"));
      s.stripe.invoices.set("in_1Paidzzzzzzzzzzzzzzzz", { ...inv("in_1Paidzzzzzzzzzzzzzzzz", "paid", "subscription_update"), created: Math.floor((NOW - 3_600_000) / 1000) });
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.paidTaken] });
    } finally {
      s.db.close();
    }
  });

  it("rework 2 S6: a PAID change invoice (also one paid from credit) has its own refusal, and --paid-handled clears it, saying so in the audit row", async () => {
    const s = await site("unknown");
    try {
      s.stripe.invoices.set("in_1Paidcreditzzzzzzzzzz", { id: "in_1Paidcreditzzzzzzzzzz", object: "invoice", status: "paid", billing_reason: "subscription_update", customer: "cus_A", subscription: "sub_A", parent: { subscription_details: { subscription: "sub_A" } }, created: Math.floor((NOW - 3_000_000) / 1000), amount_paid: 0, total: 5200, starting_balance: -5200, ending_balance: 0 });
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.paidTaken] });
      expect(await run(s, ["plan-change", "clear", s.ws, "--paid-handled"])).toEqual({ code: 0, lines: [PLAN_CHANGE_SAID.cleared(s.ws, "unknown")] });
      const rows = await s.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'plan_change_cleared'");
      expect(rows.map((r) => JSON.parse(r.detail))).toEqual([{ state: "unknown", by: "cli", paid_handled: 1 }]);
    } finally {
      s.db.close();
    }
  });

  it("rework 2 P8: show prints a move down's flags", async () => {
    const down = { v: 1, kind: "down", token: "b".repeat(32), state: "down_failed", plan_was: "yearly", sub: "sub_A", customer: "cus_A", from: "price_FAKE_YEARLY", to: "price_FAKE_PERSONAL", ends: NOW + 30 * 86_400_000, amount: 3600, cur: "usd", at: NOW - 3_600_000, stuck: 1, foreign: 1, dropped: 1 };
    const s = await site("unknown");
    try {
      await s.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), s.ws]);
      expect((await run(s, ["plan-change", "show", s.ws])).lines).toContain("Flags: stuck (the operator was told), foreign (a schedule made or edited in Stripe is on the subscription), dropped (the card says the move is no longer scheduled).");
    } finally {
      s.db.close();
    }
  });

  it("rework 3: show prints the credit used; a paid own invoice needs --paid-handled; clear on a done move still attached checks Stripe", async () => {
    const paid = await site("paid_unapplied", { invoice: "in_1Changeaaaaaaaaaaaaaaa", charged: 0, creditUsed: 5200 });
    try {
      expect((await run(paid, ["plan-change", "show", paid.ws])).lines.join("\n")).toContain(" Credit used: 5200 usd.");
    } finally {
      paid.db.close();
    }
    const own = await site("void_due", { invoice: "in_1Changeaaaaaaaaaaaaaaa" });
    try {
      own.stripe.invoices.set("in_1Changeaaaaaaaaaaaaaaa", { id: "in_1Changeaaaaaaaaaaaaaaa", object: "invoice", status: "paid", amount_paid: 5200, total: 5200 });
      expect(await run(own, ["plan-change", "clear", own.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.paidTaken] });
      expect((await run(own, ["plan-change", "clear", own.ws, "--paid-handled"])).code).toBe(0);
    } finally {
      own.db.close();
    }
    const done = { v: 1, kind: "down", token: "b".repeat(32), state: "down_done", plan_was: "yearly", sub: "sub_A", customer: "cus_A", from: "price_FAKE_YEARLY", to: "price_FAKE_PERSONAL", ends: NOW - 86_400_000, amount: 3600, cur: "usd", at: NOW - 200 * 86_400_000, schedule: "sub_sched_1Aaaaaaaaaaaaaaa", attached: 1 };
    const att = await site("unknown");
    try {
      await att.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(done), att.ws]);
      att.stripe.subscriptions.get("sub_A")!.schedule = done.schedule;
      expect(await run(att, ["plan-change", "clear", att.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.attachedHeld] });
    } finally {
      att.db.close();
    }
  });

  it("rework 4: --paid-handled where nothing paid is involved is refused with the usage; clear on a done move still attached has its own words; show names where a stuck mark came from", async () => {
    const down = { v: 1, kind: "down", token: "b".repeat(32), state: "down_done", plan_was: "yearly", sub: "sub_A", customer: "cus_A", from: "price_FAKE_YEARLY", to: "price_FAKE_PERSONAL", ends: NOW - 86_400_000, amount: 3600, cur: "usd", at: NOW - 200 * 86_400_000, schedule: "sub_sched_1Aaaaaaaaaaaaaaa", attached: 1, stuck: 1, stuckFrom: "release" };
    const s = await site("unknown");
    try {
      await s.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), s.ws]);
      s.stripe.subscriptions.get("sub_A")!.schedule = down.schedule;
      expect((await run(s, ["plan-change", "clear", s.ws, "--paid-handled"])).code).toBe(2);
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.attachedHeld] });
      expect(PLAN_CHANGE_SAID.attachedHeld).toBe("Stripe still holds the site's schedule on this subscription after the move, so nothing was cleared. Release it in Stripe first (the plan stays Mythicshot Personal), then run this again.");
      expect((await run(s, ["plan-change", "show", s.ws])).lines.at(-1)).toContain("stuck (the operator was told; from a release that keeps failing)");
    } finally {
      s.db.close();
    }
  });

  it("round 5: --paid-handled with no record is the usage; an overcharge over the cap needs --paid-handled; the flag and usage words", async () => {
    const none = await site("unknown");
    try {
      await none.db.run("UPDATE workspace SET plan_change = NULL WHERE id = ?", [none.ws]);
      expect((await run(none, ["plan-change", "clear", none.ws, "--paid-handled"])).code).toBe(2);
    } finally {
      none.db.close();
    }
    const over = await site("changed", { overDue: 150, charged: 5350 });
    try {
      expect(await run(over, ["plan-change", "clear", over.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.paidTaken] });
      expect((await run(over, ["plan-change", "clear", over.ws, "--paid-handled"])).code).toBe(0);
    } finally {
      over.db.close();
    }
    const help = await run(none, ["help"]).catch(() => ({ code: 0, lines: [] as string[] }));
    expect(help.lines.join("\n")).toContain("(a move between Mythicshot Personal and Essentials)");
    expect(PLAN_CHANGE_SAID.downFlags({ foreign: 1 } as never)).toContain("foreign (a schedule made or edited in Stripe is on the subscription)");
  });

  it("activation rework 1 item 4: clear on a gone move still attached reads Stripe and refuses; the over-cap sentence names --paid-handled", async () => {
    const gone = { v: 1, kind: "down", token: "b".repeat(32), state: "down_gone", plan_was: "yearly", sub: "sub_A", customer: "cus_A", from: "price_FAKE_YEARLY", to: "price_FAKE_PERSONAL", ends: NOW + 86_400_000, amount: 3600, cur: "usd", at: NOW - 200 * 86_400_000, schedule: "sub_sched_1Aaaaaaaaaaaaaaa", attached: 1, stuck: 1, stuckFrom: "foreign", foreign: 1 };
    const s = await site("unknown");
    try {
      await s.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(gone), s.ws]);
      s.stripe.subscriptions.get("sub_A")!.schedule = gone.schedule;
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.scheduleHeld] });
      s.stripe.subscriptions.get("sub_A")!.schedule = null;
      expect((await run(s, ["plan-change", "clear", s.ws])).code).toBe(0);
    } finally {
      s.db.close();
    }
    const over = await site("changed", { overDue: 150, charged: 5350 });
    try {
      expect((await run(over, ["plan-change", "show", over.ws])).lines.join("\n")).toContain("Charged 150 usd over the cap: credit it by hand in Stripe, then clear this with --paid-handled.");
    } finally {
      over.db.close();
    }
  });

  it("sandbox fixes 2: on the day of a move down, the day's own Personal invoice (made before this change's preview) never blocks a clear", async () => {
    const s = await site("unknown", { st: Math.floor((NOW - 3_000_000) / 1000) });
    try {
      s.stripe.invoices.set("in_1Dayofmovezzzzzzzzzzzz", { id: "in_1Dayofmovezzzzzzzzzzzz", object: "invoice", status: "paid", billing_reason: "subscription_update", customer: "cus_A", subscription: "sub_A", parent: { subscription_details: { subscription: "sub_A" } }, created: Math.floor((NOW - 3_000_000) / 1000) - 120, amount_paid: 3600, total: 3600, lines: { object: "list", has_more: false, data: [{ amount: 3600, pricing: { price_details: { price: "price_FAKE_PERSONAL" } } }] } });
      expect((await run(s, ["plan-change", "clear", s.ws])).code).toBe(0);
    } finally {
      s.db.close();
    }
  });

  it("sandbox fixes rework 3: a move done without the amount check says so in the flags line", async () => {
    const down = { v: 1, kind: "down", token: "b".repeat(32), state: "down_done", plan_was: "monthly", sub: "sub_A", customer: "cus_A", from: "price_FAKE", to: "price_FAKE_PERSONAL", ends: NOW - 86_400_000, amount: 3600, cur: "usd", at: NOW - 30 * 86_400_000, stuck: 1, stuckFrom: "unchecked" };
    const s = await site("unknown");
    try {
      await s.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(down), s.ws]);
      expect((await run(s, ["plan-change", "show", s.ws])).lines.at(-1)).toBe("Flags: stuck (the operator was told), unchecked (the plan changed on the day without the amount check; compare the day's invoice with the price shown).");
    } finally {
      s.db.close();
    }
  });

  it("takes exactly a workspace id", async () => {
    const s = await site("unknown", { stuck: 1 });
    try {
      expect((await run(s, ["plan-change", "show"])).code).toBe(2);
      expect((await run(s, ["plan-change", "drop", s.ws])).code).toBe(2);
      expect(await run(s, ["plan-change", "show", "ws_" + "0".repeat(24)])).toEqual({ code: 0, lines: [PLAN_CHANGE_SAID.none] });
    } finally {
      s.db.close();
    }
  });
});
