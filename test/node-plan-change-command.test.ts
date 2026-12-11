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
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 0, lines: [PLAN_CHANGE_SAID.cleared(s.ws, "paid_unapplied")] });
      expect(await s.db.first("SELECT plan_change FROM workspace WHERE id = ?", [s.ws])).toEqual({ plan_change: null });
      const rows = await s.db.all<{ user_id: string; detail: string }>("SELECT user_id, detail FROM audit WHERE event = 'plan_change_cleared'");
      expect(rows.map((r) => [r.user_id, JSON.parse(r.detail)])).toEqual([[OPERATOR_ACTOR, { state: "paid_unapplied", by: "cli" }]]);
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
      expect(shown.lines).toEqual(PLAN_CHANGE_SAID.showDown(s.ws, down as never));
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
      expect(await run(s, ["plan-change", "clear", s.ws])).toEqual({ code: 1, lines: [PLAN_CHANGE_SAID.invoiceOpen] });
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
