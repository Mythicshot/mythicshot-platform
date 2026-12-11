// Rework round 7, on both targets: the billing sweep on a database before migration 0050 (P1). Fake Stripe and the fake
// mailer only.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { auditTrim } from "../src/audit-trim.ts";
import { auditPage, csvLine, terminalLine } from "../src/audit-view.ts";
import { DAY } from "../src/billing-rules.ts";
import { billingSweep, sweepLines } from "../src/billing-sweep.ts";
import { prepareDeletion } from "../src/billing.ts";
import { SWEEP_ACTOR } from "../src/removal-rules.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { site, type Site } from "./removal-world.ts";
import { withBilling } from "./fake-stripe.ts";

describe("P1: the billing sweep on a database before migration 0050", () => {
  it("one workspace due for removal and another due its first warning: no throw, nothing sent or removed, and it says so", { timeout: 600_000 }, async () => {
    const made = await makeDepsBefore((n) => n < "0050", { siteHost: "tours.example.com" }, { mail: true });
    const deps = made.deps;
    const T0 = Date.UTC(2027, 0, 10, 14);
    let now = T0;
    deps.now = () => now;
    withBilling(deps);
    await seedAccount(deps, { username: "boss", admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    const b = await seedAccount(deps, { username: "bravo" });
    // A: on its trial's clock, its three warnings sent on time, its removal day reached. B: its trial ends in 25 days.
    const removalDay = Date.UTC(2027, 3, 11);
    await deps.db.run("UPDATE workspace SET trial_ends_at = ? WHERE id = ?", [removalDay - 1, a.workspaceId]);
    await deps.db.run("UPDATE workspace SET trial_ends_at = ? WHERE id = ?", [removalDay + 25 * DAY - 1, b.workspaceId]);
    const sha = await emailSha256(a.email);
    for (const stage of [30, 7, 1]) {
      const sent = removalDay - stage * DAY + 3 * 3_600_000;
      await deps.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [a.workspaceId, removalDay, stage, sha, sent, sent, removalDay]);
    }
    now = removalDay + 3 * 3_600_000;
    const r = await billingSweep(deps, { removal: true });
    expect(r.beforeMigration).toBe(true);
    expect(sweepLines(r)).toEqual(["The database is before migration 0050, so no warning was sent and nothing was removed. Run the migrations."]);
    expect(made.mail.sent).toEqual([]);
    expect(await deps.db.first("SELECT count(*) AS n FROM account_removal")).toEqual({ n: 0 });
    expect(await deps.db.first("SELECT status FROM user WHERE id = ?", [a.userId])).toEqual({ status: "active" });
    expect(await deps.db.first("SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [b.workspaceId])).toEqual({ n: 0 });
  });
});

describe("Q5: rows the base build wrote for the sweep, under the all-zero id with no by, are no admin actions", () => {
  it("the viewer shows them as no admin action and leaves them out of kind=admin; the trim keeps them for the short period; an operator's own row under that id stays an admin action", { timeout: 600_000 }, async () => {
    const { deps } = await makeDeps();
    const keeper = await seedAccount(deps, { admin: true, username: "keeper" });
    const ws = keeper.workspaceId;
    const now = Date.UTC(2030, 0, 1);
    deps.now = () => now;
    const old = now - 400 * DAY;
    const ZERO = "usr_000000000000000000000000";
    const rows: [string, string, string | null][] = [
      ["aud_" + "1".repeat(24), "account_deleted", null],
      ["aud_" + "2".repeat(24), "billing_cancelled_for_deletion", null],
      ["aud_" + "3".repeat(24), "account_disabled", null],
      ["aud_" + "4".repeat(24), "account_enabled", null],
      // The command line's own rows under that id are the operator's: admin actions.
      ["aud_" + "5".repeat(24), "plan_granted", JSON.stringify({ by: "cli", plan: "essentials" })],
      ["aud_" + "6".repeat(24), "terms_published", JSON.stringify({ by: "cli" })],
    ];
    for (const [id, event, detail] of rows) await deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, ?, ?, NULL, ?)", [id, old, event, ZERO, ws, detail]);
    const page = await auditPage(deps, { workspace: ws, kind: "all", before: null, limit: 50 });
    expect(Object.fromEntries(page.rows.map((r) => [r.event, r.admin_action]))).toEqual({ account_deleted: false, billing_cancelled_for_deletion: false, account_disabled: false, account_enabled: false, plan_granted: true, terms_published: true });
    expect((await auditPage(deps, { workspace: ws, kind: "admin", before: null, limit: 50 })).rows.map((r) => r.event).sort()).toEqual(["plan_granted", "terms_published"]);
    await auditTrim(deps, { keepDays: 365, adminKeepDays: 3650, remove: true, allowLarge: true });
    expect((await deps.db.all<{ id: string }>("SELECT id FROM audit WHERE at = ? ORDER BY id", [old])).map((r) => r.id)).toEqual(["aud_" + "5".repeat(24), "aud_" + "6".repeat(24)]);
  });
});

describe("Q6: the viewer never shows which file a direct_put_unreadable row names", () => {
  it("its storage_key is shown as the store's kind alone (u/ or m/), in the viewer, the CSV file and the command's line; the stored row keeps it", { timeout: 600_000 }, async () => {
    const { deps } = await makeDeps();
    const a = await seedAccount(deps, { username: "keeper" });
    const key = "m/med_0123456789abcdef01234567/part-101.eeeeeeeeeeeeeeeeeeeeeeee";
    await deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, 1, 'direct_put_unreadable', NULL, ?, NULL, ?)", ["aud_" + "7".repeat(24), a.workspaceId, JSON.stringify({ storage_key: key })]);
    const r = (await auditPage(deps, { workspace: a.workspaceId, kind: "all", before: null, limit: 5 })).rows.find((x) => x.event === "direct_put_unreadable")!;
    expect(r.detail).toEqual({ storage_key: "m/" });
    expect(csvLine(r, 1)).not.toContain("part-101");
    expect(terminalLine(r)).not.toContain("part-101");
    expect(JSON.parse((await deps.db.first<{ detail: string }>("SELECT detail FROM audit WHERE event = 'direct_put_unreadable'"))!.detail).storage_key).toBe(key);
  });
});

describe("Q1, Q2, Q3 and Q9: two deletes at once record exactly what each did at Stripe", () => {
  const rowsOf = async (s: Site, events: string[]) =>
    (await s.deps.db.all<{ event: string; detail: string | null }>(`SELECT event, detail FROM audit WHERE workspace_id = ? AND event IN (${events.map(() => "?").join(", ")}) ORDER BY seq`, [s.a.workspaceId, ...events])).map((r) => [r.event, r.detail === null ? null : JSON.parse(r.detail)]);
  const all = () => true;
  const actors = (s: Site) => [
    { id: s.admin.userId, gone: true, who: { actor: "siteadmin" } },
    { id: SWEEP_ACTOR, gone: false, who: { by: "billing_sweep" } },
  ];

  for (const order of [0, 1]) {
    it(`an open checkout: the second delete runs inside the first's expire call (${order === 0 ? "admin first" : "sweep first"}); one row, naming the one whose call expired it`, { timeout: 600_000 }, async () => {
      const s = await site();
      const [first, second] = order === 0 ? actors(s) : actors(s).reverse();
      const cs = "cs_test_round7open";
      s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "open" });
      await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + DAY]);
      let inner: string | null = null;
      s.stripe.hook = async (call) => {
        if (inner === null && call.method === "POST" && call.path.endsWith("/expire")) {
          s.stripe.hook = null;
          inner = await prepareDeletion(s.deps, s.a.workspaceId, second!.id, all, second!.gone);
        }
      };
      expect(await prepareDeletion(s.deps, s.a.workspaceId, first!.id, all, first!.gone)).toBe("ok");
      expect(inner).toBe("ok");
      expect(await rowsOf(s, ["billing_checkout_expired"])).toEqual([["billing_checkout_expired", first!.who]]);
    });

    it(`the workspace's subscription: the second delete runs inside the first's cancel (${order === 0 ? "admin first" : "sweep first"}); one row, naming the one whose call cancelled it`, { timeout: 600_000 }, async () => {
      const s = await site();
      const [first, second] = order === 0 ? actors(s) : actors(s).reverse();
      s.stripe.subscription("sub_A", "cus_A", "active");
      await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
      let inner: string | null = null;
      s.stripe.hook = async (call) => {
        if (inner === null && call.method === "DELETE") {
          s.stripe.hook = null;
          inner = await prepareDeletion(s.deps, s.a.workspaceId, second!.id, all, second!.gone);
        }
      };
      await prepareDeletion(s.deps, s.a.workspaceId, first!.id, all, first!.gone);
      const got = await rowsOf(s, ["billing_cancelled_for_deletion"]);
      expect(got).toHaveLength(1);
      expect(got[0]![1]).toMatchObject(first!.who);
      expect(await s.deps.db.first("SELECT subscription_status FROM workspace WHERE id = ?", [s.a.workspaceId])).toEqual({ subscription_status: "canceled" });
    });
  }

  it("Q3: a notice stores another subscription between the cancel and its write: the cancel is recorded all the same, marked record_changed", { timeout: 600_000 }, async () => {
    const s = await site();
    s.stripe.subscription("sub_A", "cus_A", "active");
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
    s.stripe.hook = async (call) => {
      if (call.method === "DELETE") {
        s.stripe.hook = null;
        await s.deps.db.run("UPDATE workspace SET stripe_subscription_id = 'sub_B', subscription_status = 'active' WHERE id = ?", [s.a.workspaceId]);
      }
    };
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, all, true)).toBe("failed");
    expect(await rowsOf(s, ["billing_cancelled_for_deletion"])).toEqual([["billing_cancelled_for_deletion", { actor: "siteadmin", record_changed: 1 }]]);
  });
});

describe("Q4: the record of voided invoices survives a failed write", () => {
  for (const fails of [1, 2]) {
    it(`its write fails ${fails === 1 ? "once: written on the second try" : "twice: the step fails, never a throw"}`, { timeout: 600_000 }, async () => {
      const s = await site();
      s.stripe.subscription("sub_A", "cus_A", "canceled", { endedAt: 1_800_000_000 });
      await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'canceled' WHERE id = ?", [s.a.workspaceId]);
      s.stripe.invoice("in_1Round7aaaaaaaaaaaaaa", "sub_A", "open");
      const db = s.deps.db;
      const real = db.batch.bind(db);
      let left = fails;
      db.batch = async (stmts) => {
        if (left > 0 && stmts.some((x) => (x.params ?? []).includes("billing_invoices_voided"))) {
          left -= 1;
          throw new Error("disk I/O error");
        }
        return real(stmts);
      };
      const r = await prepareDeletion(s.deps, s.a.workspaceId, s.admin.userId, () => true, true);
      db.batch = real;
      expect(r).toBe(fails === 1 ? "ok" : "failed");
      expect((await db.all("SELECT detail FROM audit WHERE event = 'billing_invoices_voided'")).length).toBe(fails === 1 ? 1 : 0);
    });
  }
});
