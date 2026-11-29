// Migration 0030 (the Personal plan's mark on a subscription and on a checkout) on a database at
// 0.1.80, which has 0029 and a workspace with a yearly subscription and a checkout (Node only: the
// shared harness always applies every migration to an empty database). Two nullable columns:
// every row keeps what it had, the new columns are null (a subscription of before is on the plan
// subscription_plan names), the statements of 0.1.80 still run, the columns take only 1 or null,
// and a second application stops at its first statement.
//
// Why two new columns and not a third word in subscription_plan: migration 0027 put a CHECK on
// that column that takes 'monthly' and 'yearly' only, and SQLite (D1 too) cannot change a CHECK
// without rebuilding the table, which the workspace table, the one every other table points at,
// never is. Billing reads the plan as one value (BILLING_COLUMNS_SQL, src/billing-rules.ts).
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0030_personal_plan.sql";
const WS = "ws_" + "a".repeat(24);
const WS2 = "ws_" + "d".repeat(24);
const CS = "cs_test_" + "c".repeat(20);

describe("migration 0030 on an install of 0.1.80", () => {
  it("adds the two columns, null on every row, and changes no row", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0029_audit_hold.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run(
        "INSERT INTO workspace (id, name, created_at, billing_trial, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_period_end, subscription_plan) VALUES (?, 'Old', 1, 1, 'cus_OLD', 'sub_OLD', 'active', 5, 'yearly')",
        [WS],
      );
      await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, 'Trial', 1, 1)", [WS2]);
      // 0.1.80's own statement for a new checkout of a plan.
      await db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [CS, WS2, 2, 3, "yearly"]);
      const dump = async () => ({ workspace: await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id"), stripe_checkout: await db.all<Record<string, unknown>>("SELECT * FROM stripe_checkout") });
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const after = await dump();
      // Every old column of every row as it was; the new ones null.
      expect(after.workspace.map((r: Record<string, unknown>) => { const { subscription_plan_personal, ...rest } = r; expect(subscription_plan_personal).toBeNull(); return rest; })).toEqual(old.workspace);
      expect(after.stripe_checkout.map((r: Record<string, unknown>) => { const { plan_personal, ...rest } = r; expect(plan_personal).toBeNull(); return rest; })).toEqual(old.stripe_checkout);

      // 0.1.80's statements still run: its checkout record, and its guarded store of a subscription.
      await db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", ["cs_test_" + "e".repeat(20), WS2, 4, 5, "monthly"]);
      expect(
        await db.run(
          "UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ?, subscription_period_end = ?, subscription_cancel_at = ?, subscription_cancel_at_period_end = ?, subscription_ended_at = ?, subscription_plan = ? WHERE id = ? AND stripe_customer_id IS ? AND stripe_subscription_id IS ? AND subscription_status IS ? AND subscription_plan IS ?",
          ["cus_OLD", "sub_OLD", "past_due", 6, null, 0, null, "yearly", WS, "cus_OLD", "sub_OLD", "active", "yearly"],
        ),
      ).toEqual({ changes: 1 });

      // 1 and null, nothing else; the plan column keeps its own two words.
      for (const v of [1, null]) {
        await db.run("UPDATE workspace SET subscription_plan_personal = ? WHERE id = ?", [v, WS]);
        await db.run("UPDATE stripe_checkout SET plan_personal = ? WHERE id = ?", [v, CS]);
      }
      for (const v of [0, 2, -1, "personal", "", 1.5]) {
        await expect(db.run("UPDATE workspace SET subscription_plan_personal = ? WHERE id = ?", [v, WS]), String(v)).rejects.toThrow(/constraint failed|cannot store/);
        await expect(db.run("UPDATE stripe_checkout SET plan_personal = ? WHERE id = ?", [v, CS]), String(v)).rejects.toThrow(/constraint failed|cannot store/);
      }
      await expect(db.run("UPDATE workspace SET subscription_plan = 'personal' WHERE id = ?", [WS])).rejects.toThrow(/constraint failed/);

      expect(await migrate(db, upTo)).toEqual([]);
      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await dump();
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
      expect(await dump()).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: two ADD COLUMN and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|CREATE)\b/i);
    expect([...sql.matchAll(/\bALTER TABLE \w+ ADD COLUMN\b/g)]).toHaveLength(2);
    expect(sql).not.toMatch(/NOT NULL|DEFAULT|REFERENCES/);
  });
});
