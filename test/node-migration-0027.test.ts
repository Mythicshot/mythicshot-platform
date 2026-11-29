// Migration 0027 (the subscription's plan, and the plan of a checkout) on a database at 0.1.73,
// which has 0026 and a workspace with a monthly subscription and a checkout (Node only: the
// shared harness always applies every migration to an empty database). Two nullable columns:
// every row keeps what it had, the new columns are null (a subscription of before reads as the
// monthly plan), the statements of 0.1.73 still run, the columns take only their two words, and
// a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0027_subscription_plan.sql";
const WS = "ws_" + "a".repeat(24);
const WS2 = "ws_" + "d".repeat(24);
const CS = "cs_test_" + "c".repeat(20);

describe("migration 0027 on an install of 0.1.73", () => {
  it("adds the two columns, null on every row, and changes no row", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0026_storage_mail.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run(
        "INSERT INTO workspace (id, name, created_at, billing_trial, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_period_end) VALUES (?, 'Old', 1, 1, 'cus_OLD', 'sub_OLD', 'active', 5)",
        [WS],
      );
      await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, 'Trial', 1, 1)", [WS2]);
      // 0.1.73's own statement for a new checkout.
      await db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [CS, WS2, 2, 3]);
      const dump = async () => ({ workspace: await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id"), stripe_checkout: await db.all<Record<string, unknown>>("SELECT * FROM stripe_checkout") });
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const after = await dump();
      // Every old column of every row as it was; the new ones null.
      expect(after.workspace.map((r: Record<string, unknown>) => { const { subscription_plan, ...rest } = r; expect(subscription_plan).toBeNull(); return rest; })).toEqual(old.workspace);
      expect(after.stripe_checkout.map((r: Record<string, unknown>) => { const { plan, ...rest } = r; expect(plan).toBeNull(); return rest; })).toEqual(old.stripe_checkout);

      // 0.1.73's statements still run: its checkout record, and its guarded store of a subscription.
      await db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", ["cs_test_" + "e".repeat(20), WS2, 4, 5]);
      expect(
        await db.run(
          "UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ?, subscription_period_end = ?, subscription_cancel_at = ?, subscription_cancel_at_period_end = ?, subscription_ended_at = ? WHERE id = ? AND stripe_customer_id IS ? AND stripe_subscription_id IS ? AND subscription_status IS ?",
          ["cus_OLD", "sub_OLD", "past_due", 6, null, 0, null, WS, "cus_OLD", "sub_OLD", "active"],
        ),
      ).toEqual({ changes: 1 });

      // The two words and null, nothing else.
      for (const v of ["monthly", "yearly", null]) {
        await db.run("UPDATE workspace SET subscription_plan = ? WHERE id = ?", [v, WS]);
        await db.run("UPDATE stripe_checkout SET plan = ? WHERE id = ?", [v, CS]);
      }
      for (const v of ["annual", "Yearly", "", "price_FAKE", 1]) {
        await expect(db.run("UPDATE workspace SET subscription_plan = ? WHERE id = ?", [v, WS]), String(v)).rejects.toThrow(/constraint failed|cannot store/);
        await expect(db.run("UPDATE stripe_checkout SET plan = ? WHERE id = ?", [v, CS]), String(v)).rejects.toThrow(/constraint failed|cannot store/);
      }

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
