// The "about to do this" row (Alex's yes, 9 Dec 2026), on both targets: before a delete acts at Stripe it writes an
// `action_started` row, and its result row after, so a crash between the two leaves proof the act was started; no row,
// no act. Also the guard branch of the subscription's cancel without its read. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import { SWEEP_ACTOR } from "../src/removal-rules.ts";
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

/** Makes every batch that writes `event` fail: before it is committed, or after ("after": done, then reported failed). */
function failing(s: Site, event: string, times: number, when: "before" | "after" = "before", message = "disk I/O error") {
  const db = s.deps.db;
  const real = db.batch.bind(db);
  let left = times;
  db.batch = async (stmts: Stmt[]) => {
    if (left > 0 && stmts.some((x) => (x.params ?? []).includes(event))) {
      left -= 1;
      if (when === "after") await real(stmts);
      throw new Error(message);
    }
    return real(stmts);
  };
  return () => void (db.batch = real);
}
/** Makes the first try of every write of `event` fail and its retry go through: each record takes its retry (recordTwice). */
function failingEachFirstTry(s: Site, event: string) {
  const db = s.deps.db;
  const real = db.batch.bind(db);
  let fail = true;
  db.batch = async (stmts: Stmt[]) => {
    if (stmts.some((x) => (x.params ?? []).includes(event))) {
      const now = fail;
      fail = !fail;
      if (now) throw new Error("disk I/O error");
    }
    return real(stmts);
  };
  return () => void (db.batch = real);
}
async function withInvoiceAndCheckout(s: Site) {
  s.stripe.invoice("in_1Intentbbbbbbbbbbbbbbb", "sub_A", "open");
  const cs = "cs_test_intentrework";
  s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "open" });
  await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
  return cs;
}

describe("0.1.119 rework: a cancel whose record was already written goes on to the voids and the checkouts", () => {
  it("the cancel's result write committed but reported failed: the invoice is voided and the checkout expired all the same", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    const cs = await withInvoiceAndCheckout(s);
    const restore = failing(s, "billing_cancelled_for_deletion", 1, "after");
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
    restore();
    expect([...s.stripe.invoices.values()].map((i) => i.status)).toEqual(["void"]);
    expect(s.stripe.sessions.get(cs)!.status).toBe("expired");
    expect((await rowsOf(s)).filter((r) => r[0] === "billing_cancelled_for_deletion")).toHaveLength(1);
  });

  it("the guard branch, its first try committed after all: the same, the voids and the checkout follow", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    const cs = await withInvoiceAndCheckout(s);
    // The first try commits and reports failed; its retry finds the state stored (the guard), and the act's row is there.
    const restore = failing(s, "billing_cancelled_for_deletion", 1, "after");
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
    restore();
    expect([...s.stripe.invoices.values()].map((i) => i.status)).toEqual(["void"]);
    expect(s.stripe.sessions.get(cs)!.status).toBe("expired");
  });
});

describe("0.1.119 rework: a UNIQUE failure on anything but the row's own id is no row written", () => {
  it("the started row fails on audit.seq: not taken as written, so nothing is asked of Stripe to change", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    const restore = failing(s, "action_started", Number.POSITIVE_INFINITY, "before", "UNIQUE constraint failed: audit.seq");
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    restore();
    expect(s.stripe.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

describe("0.1.119 rework: the started rows the review asked for", () => {
  it("the voids' started row cannot be written: no invoice is voided, the step fails", SLOW, async () => {
    const s = await site();
    s.stripe.subscription("sub_A", "cus_A", "canceled", { endedAt: 1_800_000_000 });
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'canceled' WHERE id = ?", [s.a.workspaceId]);
    s.stripe.invoice("in_1Intentcccccccccccccccc", "sub_A", "open");
    const restore = failing(s, "action_started", Number.POSITIVE_INFINITY);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    restore();
    expect(s.stripe.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect([...s.stripe.invoices.values()].map((i) => i.status)).toEqual(["open"]);
  });

  it("the expire's started row cannot be written: the checkout is not expired, the step fails", SLOW, async () => {
    const s = await site();
    const cs = "cs_test_intentnoexpire";
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "open" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    const restore = failing(s, "action_started", Number.POSITIVE_INFINITY);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    restore();
    expect(s.stripe.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(s.stripe.sessions.get(cs)!.status).toBe("open");
  });

  it("a paid checkout's own subscription: its started row says checkout 1, before its cancel row", SLOW, async () => {
    const s = await site();
    const cs = "cs_test_intentpaid";
    s.stripe.subscription("sub_P", "cus_A", "active");
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "complete", customer: "cus_A", subscription: "sub_P" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("ok");
    expect(await rowsOf(s)).toEqual([
      ["action_started", { action: "checkout_expire", actor: "siteadmin" }],
      ["action_started", { action: "subscription_cancel", checkout: 1, actor: "siteadmin" }],
      ["billing_cancelled_for_deletion", { checkout: 1, actor: "siteadmin" }],
    ]);
  });

  it("the billing sweep's own delete: every started and result row says by billing_sweep", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    await withInvoiceAndCheckout(s);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, SWEEP_ACTOR, all, false)).toBe("ok");
    const rows = await rowsOf(s);
    expect(rows.length).toBe(6);
    for (const [, d] of rows) expect(d).toMatchObject({ by: "billing_sweep" });
    for (const [, d] of rows) expect(d).not.toHaveProperty("actor");
  });
});

describe("0.1.119 rework: the delete never spends more calls than its room approved", () => {
  /** Counts every database and Stripe call, and checks each step spends no more than the room it asked for. */
  function metered(s: Site) {
    let calls = 0;
    let approvedTo = 0;
    let worst = 0;
    const db = s.deps.db;
    for (const k of ["first", "all", "run", "batch"] as const) {
      const real = (db as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[k]!.bind(db);
      (db as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => (calls++, real(...a));
    }
    const stripe = s.stripe;
    const realCall = stripe.call.bind(stripe);
    stripe.call = async (...a: Parameters<typeof realCall>) => (calls++, realCall(...a));
    // The workspace's billing row is read before the first room() (the caller's own count holds it): the first step is
    // checked from there on.
    let first = true;
    const room = (cost: number) => {
      worst = Math.max(worst, calls - approvedTo);
      if (!first) expect(calls, "a step spent more than its room").toBeLessThanOrEqual(approvedTo);
      first = false;
      // What room() approves is a total, as the delete route's meter counts it: the calls so far and this step's cost.
      approvedTo = Math.max(approvedTo, calls + cost);
      return true;
    };
    return { room, end: () => (expect(calls, "the last step spent more than its room").toBeLessThanOrEqual(approvedTo), { calls, approvedTo }) };
  }

  it("the cancel (with a retry), the voids and a paid checkout with both its started rows: within what each room() approved", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    s.stripe.invoice("in_1Intentdddddddddddddddd", "sub_A", "open");
    s.stripe.invoice("in_1Intenteeeeeeeeeeeeeeee", "sub_A", "open");
    const cs = "cs_test_intentmetered";
    s.stripe.subscription("sub_P", "cus_A", "active");
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "complete", customer: "cus_A", subscription: "sub_P" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    // Each record's first write fails once: every step takes its retries.
    const restores = ["action_started", "billing_cancelled_for_deletion", "billing_invoices_voided", "billing_checkout_expired"].map((e) => failing(s, e, 1));
    const m = metered(s);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, m.room, true)).toBe("ok");
    const { calls, approvedTo } = m.end();
    for (const r of restores) r();
    console.log(`metered delete: ${calls} calls, room approved up to ${approvedTo}`);
  });

  // 0.1.119 review leftover: a subscription read whose answer is refused for its shape writes a billing_answer_refused
  // row (one call more per read). The worst of each path, with every refusal and retry it can take, stays in its room.
  it("the cancel with a refused read, a started row retried, its record retried into the guard and the guard's row retried: within room(12)", SLOW, async () => {
    const s = await site();
    await subscribed(s);
    // Stripe's answer to the read before the cancel is of a status not known: refused, and recorded.
    s.stripe.subscriptions.get("sub_A")!.status = "bogus";
    s.stripe.hook = async (call) => {
      if (call.method === "DELETE") {
        s.stripe.hook = null;
        // A notice stores another subscription meanwhile: the record's guard fails.
        await s.deps.db.run("UPDATE workspace SET stripe_subscription_id = 'sub_B', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
      }
    };
    const restores = [failingEachFirstTry(s, "action_started"), failingEachFirstTry(s, "billing_cancelled_for_deletion")];
    const m = metered(s);
    await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, m.room, true);
    const { calls, approvedTo } = m.end();
    for (const r of restores) r();
    expect(await s.deps.db.all("SELECT 1 FROM audit WHERE event = 'billing_answer_refused'")).toHaveLength(1);
    console.log(`metered cancel with a refused read: ${calls} calls, room approved up to ${approvedTo}`);
  });

  it("the cancel whose DELETE gives no answer, with both reads refused or the second read final: within room(12)", SLOW, async () => {
    for (const second of ["bogus", "canceled"]) {
      const s = await site();
      await subscribed(s);
      s.stripe.subscriptions.get("sub_A")!.status = "bogus";
      s.stripe.hook = async (call) => {
        if (call.method === "DELETE") {
          s.stripe.hook = null;
          s.stripe.subscriptions.get("sub_A")!.status = second;
          throw new Error("connection reset");
        }
      };
      const restores = [failingEachFirstTry(s, "action_started"), failingEachFirstTry(s, "billing_cancelled_for_deletion")];
      const m = metered(s);
      await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, m.room, true);
      m.end();
      for (const r of restores) r();
      expect(await s.deps.db.all("SELECT 1 FROM audit WHERE event = 'billing_answer_refused'")).toHaveLength(second === "bogus" ? 2 : 1);
    }
  });

  it("a paid checkout whose subscription read is refused, with every started row and record retried: within CALLS_PER_CHECKOUT", SLOW, async () => {
    for (const deleteAnswers of [true, false]) {
      const s = await site();
      const cs = "cs_test_intentrefused";
      s.stripe.subscription("sub_P", "cus_A", "bogus");
      s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "complete", customer: "cus_A", subscription: "sub_P" });
      await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
      if (!deleteAnswers) {
        s.stripe.hook = async (call) => {
          if (call.method === "DELETE") {
            s.stripe.hook = null;
            s.stripe.subscriptions.get("sub_P")!.status = "bogus";
            throw new Error("connection reset");
          }
        };
      }
      const restores = [failingEachFirstTry(s, "action_started"), failingEachFirstTry(s, "billing_cancelled_for_deletion")];
      const m = metered(s);
      await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, m.room, true);
      const { calls, approvedTo } = m.end();
      for (const r of restores) r();
      console.log(`metered paid checkout with refused reads (${deleteAnswers ? "DELETE answered" : "no answer"}): ${calls} calls, room approved up to ${approvedTo}`);
    }
  });

  it("six paid checkouts, each with its own subscription (the review's measure): within what room() approved", SLOW, async () => {
    const s = await site();
    for (let i = 1; i <= 6; i++) {
      const cs = `cs_test_intentsix${i}`;
      s.stripe.subscription(`sub_P${i}`, "cus_A", "active");
      s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "complete", customer: "cus_A", subscription: `sub_P${i}` });
      await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    }
    const m = metered(s);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, m.room, true)).toBe("ok");
    const { calls, approvedTo } = m.end();
    console.log(`metered six checkouts: ${calls} calls, room approved up to ${approvedTo}`);
  });
});
