// Rework round 8, on both targets: what a delete did at Stripe is recorded although a write fails once (R1), and the
// admin delete route never answers an unhandled 500 (R2); the audit counter only grows (R3). Fake Stripe only.
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { prepareDeletion } from "../src/billing.ts";
import type { Stmt } from "../src/ports.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { site, type Site } from "./removal-world.ts";

const SLOW = { timeout: 600_000 };
const all = () => true;
const rowsOf = async (s: Site, event: string) => (await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE workspace_id = ? AND event = ? ORDER BY seq", [s.a.workspaceId, event])).map((r) => JSON.parse(r.detail));

/**
 * Makes the database's batch fail for every batch that writes `event`: `times` of them (Infinity: every one), before or
 * after it is committed ("after": the write is done, then reported as failed, as a connection lost on its answer).
 */
function failing(s: Site, event: string, times: number, when: "before" | "after" = "before") {
  const db = s.deps.db;
  const real = db.batch.bind(db);
  let left = times;
  db.batch = async (stmts: Stmt[]) => {
    if (left > 0 && stmts.some((x) => (x.params ?? []).includes(event))) {
      left -= 1;
      if (when === "after") await real(stmts);
      throw new Error("disk I/O error");
    }
    return real(stmts);
  };
  return () => void (db.batch = real);
}

async function subscribed(s: Site) {
  s.stripe.subscription("sub_A", "cus_A", "active");
  await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
}
async function openCheckout(s: Site) {
  const cs = "cs_test_round8open";
  s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "open" });
  await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
}

describe("R1: a delete's own act at Stripe is recorded although its write fails once", () => {
  for (const when of ["before", "after"] as const) {
    it(`the subscription's cancel: its write fails once (${when} it was committed): exactly one row, and the step goes on`, SLOW, async () => {
      const s = await site();
      await subscribed(s);
      const restore = failing(s, "billing_cancelled_for_deletion", 1, when);
      expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
      restore();
      expect(await rowsOf(s, "billing_cancelled_for_deletion")).toEqual([{ actor: "siteadmin" }]);
      expect(await s.deps.db.first("SELECT subscription_status FROM workspace WHERE id = ?", [s.a.workspaceId])).toEqual({ subscription_status: "canceled" });
    });

    it(`the checkout's expire: its write fails once (${when} it was committed): exactly one row`, SLOW, async () => {
      const s = await site();
      await openCheckout(s);
      const restore = failing(s, "billing_checkout_expired", 1, when);
      expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
      restore();
      expect(await rowsOf(s, "billing_checkout_expired")).toEqual([{ actor: "siteadmin" }]);
    });
  }

  it("the subscription's cancel: its write fails every time: \"failed\", never a throw; the next call stores the state and claims no act it cannot know it did", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    const restore = failing(s, "billing_cancelled_for_deletion", Number.POSITIVE_INFINITY);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    restore();
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
    expect(await rowsOf(s, "billing_cancelled_for_deletion")).toEqual([]);
    expect(await s.deps.db.first("SELECT subscription_status FROM workspace WHERE id = ?", [s.a.workspaceId])).toEqual({ subscription_status: "canceled" });
  });

  it("the checkout's expire: its write fails every time: \"failed\", never a throw; the next call settles it and claims no act", SLOW, async () => {
    const s = await site();
    await openCheckout(s);
    const restore = failing(s, "billing_checkout_expired", Number.POSITIVE_INFINITY);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    restore();
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
    expect(await rowsOf(s, "billing_checkout_expired")).toEqual([]);
  });
});

describe("R2: the admin delete route ends a failure of its preparation as cleanup_pending", () => {
  it("a throw while preparing at Stripe answers 500 cleanup_pending, never an unhandled error", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    const h = (await sessionOf(s.deps, s.admin.userId)).headers;
    expect((await send(s.deps, "POST", `/api/v1/admin/accounts/${s.a.userId}/disable`, { headers: h })).status).toBe(204);
    // The workspace's billing row cannot be read: the preparation throws.
    const db = s.deps.db;
    const real = db.first.bind(db);
    db.first = async (sql: string, params?: unknown[]) => {
      if (sql.includes("stripe_subscription_id") && sql.includes("FROM workspace")) throw new Error("database is locked");
      return real(sql, params as never);
    };
    const r = await send(s.deps, "DELETE", `/api/v1/admin/accounts/${s.a.userId}`, { headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ username: "alpha" }) });
    db.first = real;
    expect([r.status, r.json?.error]).toEqual([500, "cleanup_pending"]);
  });
});

describe("R3: the audit counter only grows", () => {
  it("its row cannot be moved back, kept or deleted; each insert still moves it on by one", SLOW, async () => {
    const { deps } = await makeDeps();
    const before = (await deps.db.first<{ next: number }>("SELECT next FROM audit_seq WHERE id = 1"))!.next;
    for (const sql of ["UPDATE audit_seq SET next = next - 1 WHERE id = 1", "UPDATE audit_seq SET next = next WHERE id = 1", "DELETE FROM audit_seq WHERE id = 1"]) await expect(deps.db.run(sql), sql).rejects.toThrow();
    await deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES ('aud_" + "8".repeat(24) + "', 1, 'signout', NULL, NULL, NULL, NULL)");
    expect((await deps.db.first<{ next: number }>("SELECT next FROM audit_seq WHERE id = 1"))!.next).toBe(before + 1);
    expect(await deps.db.first("SELECT seq FROM audit WHERE id = ?", ["aud_" + "8".repeat(24)])).toEqual({ seq: before });
  });
});
