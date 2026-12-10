// The "about to do this" row (Alex's yes, 9 Dec 2026), on both targets: before a delete acts at Stripe it writes an
// `action_started` row, and its result row after, so a crash between the two leaves proof the act was started; no row,
// no act. Also the guard branch of the subscription's cancel without its read. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import type { Stmt } from "../src/ports.ts";
import { site, type Site } from "./removal-world.ts";

const SLOW = { timeout: 600_000 };
const all = () => true;
const rowsOf = async (s: Site) =>
  (await s.deps.db.all<{ event: string; detail: string | null }>("SELECT event, detail FROM audit WHERE workspace_id = ? AND event IN ('action_started', 'billing_cancelled_for_deletion', 'billing_invoices_voided', 'billing_checkout_expired') ORDER BY seq", [s.a.workspaceId])).map((r) => [r.event, r.detail === null ? null : JSON.parse(r.detail)]);

async function subscribed(s: Site) {
  s.stripe.subscription("sub_A", "cus_A", "active");
  await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
}

describe("action_started: the row before a delete acts at Stripe", () => {
  it("before the cancel, the voids and the expire, each its own row, each before its result row", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    s.stripe.invoice("in_1Intentaaaaaaaaaaaaaaa", "sub_A", "open");
    const cs = "cs_test_intentopen";
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "open" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
    expect(await rowsOf(s)).toEqual([
      ["action_started", { action: "subscription_cancel", actor: "siteadmin" }],
      ["billing_cancelled_for_deletion", { actor: "siteadmin" }],
      ["action_started", { action: "invoices_void", actor: "siteadmin" }],
      ["billing_invoices_voided", { count: 1, actor: "siteadmin" }],
      ["action_started", { action: "checkout_expire", actor: "siteadmin" }],
      ["billing_checkout_expired", { actor: "siteadmin" }],
    ]);
  });

  it("a crash between: the cancel happens at Stripe but its answer is lost: the started row is the proof, and no cancel is claimed", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    s.stripe.hook = async (call) => {
      if (call.method === "DELETE") {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true);
    expect(s.stripe.subscriptions.get("sub_A")!.status).toBe("canceled");
    expect(await rowsOf(s)).toEqual([["action_started", { action: "subscription_cancel", actor: "siteadmin" }]]);
  });

  it("the started row cannot be written: nothing is asked of Stripe to change, and the step fails", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    const db = s.deps.db;
    const real = db.batch.bind(db);
    db.batch = async (stmts: Stmt[]) => {
      if (stmts.some((x) => (x.params ?? []).includes("action_started"))) throw new Error("disk I/O error");
      return real(stmts);
    };
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    db.batch = real;
    expect(s.stripe.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(s.stripe.subscriptions.get("sub_A")!.status).toBe("active");
  });
});

describe("the subscription's cancel when its stored state changed: no read that can throw", () => {
  it("a notice stores another subscription meanwhile, and reading the audit table would fail: the cancel is recorded once, marked record_changed, never a throw", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    s.stripe.hook = async (call) => {
      if (call.method === "DELETE") {
        s.stripe.hook = null;
        await s.deps.db.run("UPDATE workspace SET stripe_subscription_id = 'sub_B', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
      }
    };
    const db = s.deps.db;
    const real = db.first.bind(db);
    db.first = async (sql: string, params?: unknown[]) => {
      if (/FROM audit WHERE id = \?/.test(sql)) throw new Error("database is locked");
      return real(sql, params as never);
    };
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    db.first = real;
    expect((await rowsOf(s)).filter((r) => r[0] === "billing_cancelled_for_deletion")).toEqual([["billing_cancelled_for_deletion", { actor: "siteadmin", record_changed: 1 }]]);
  });
});
