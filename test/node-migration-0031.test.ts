// Migration 0031 (the workspace's switch for the credit line, src/credit.ts) on a database at
// 0.1.83, which has 0030 and a few workspaces (Node only: the shared harness always applies every
// migration to an empty database). One nullable column: every row keeps what it had and the new
// column is null (the line shows), the statements of 0.1.83 still run beside it, which is the
// roll back to 0.1.83 (it never names the column, so it ignores it, and a switch set before the
// roll back is still there going forward again), the column takes only 1 or null, and a second
// application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0031_credit_line.sql";
const WS = "ws_" + "a".repeat(24);
const WS2 = "ws_" + "d".repeat(24);
const WS3 = "ws_" + "e".repeat(24);

describe("migration 0031 on an install of 0.1.83", () => {
  it("adds the one column, null on every row, changes no row, and lets 0.1.83 run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0030_personal_plan.sql");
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
      // 0.1.83's own statement for a workspace of a site without billing.
      await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, ?, ?)", [WS3, "Exempt", 2]);
      const dump = () => db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      // Every old column of every row as it was; the new one null: the line shows.
      expect((await dump()).map(({ credit_line_off, ...rest }) => (expect(credit_line_off).toBeNull(), rest))).toEqual(old);

      // A workspace switches its line off (this build's statement), then the site goes back to
      // 0.1.83, whose statements never name the column: they still run, and change nothing of it.
      await db.run("UPDATE workspace SET credit_line_off = ? WHERE id = ? AND credit_line_off IS NOT ?", [1, WS3, 1]);
      await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, ?, ?, 1)", ["ws_" + "f".repeat(24), "Made by 0.1.83", 3]);
      expect(
        await db.run(
          "UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ?, subscription_period_end = ?, subscription_cancel_at = ?, subscription_cancel_at_period_end = ?, subscription_ended_at = ?, subscription_plan = ?, subscription_plan_personal = ? WHERE id = ? AND stripe_customer_id IS ? AND stripe_subscription_id IS ? AND subscription_status IS ? AND subscription_plan IS ? AND subscription_plan_personal IS ?",
          ["cus_OLD", "sub_OLD", "past_due", 6, null, 0, null, "yearly", null, WS, "cus_OLD", "sub_OLD", "active", "yearly", null],
        ),
      ).toEqual({ changes: 1 });
      await db.run("UPDATE workspace SET name = ? WHERE id = ?", ["Renamed", WS3]);
      // Forward again: nothing more to apply, and the switch is as it was left.
      expect(await migrate(db, upTo)).toEqual([]);
      const rows = await db.all<{ id: string; credit_line_off: number | null }>("SELECT id, credit_line_off FROM workspace ORDER BY id");
      expect(rows).toEqual([
        { id: WS, credit_line_off: null },
        { id: WS2, credit_line_off: null },
        { id: WS3, credit_line_off: 1 },
        { id: "ws_" + "f".repeat(24), credit_line_off: null },
      ]);

      // 1 and null, nothing else.
      for (const v of [1, null]) await db.run("UPDATE workspace SET credit_line_off = ? WHERE id = ?", [v, WS]);
      for (const v of [0, 2, -1, "off", "", 1.5]) {
        await expect(db.run("UPDATE workspace SET credit_line_off = ? WHERE id = ?", [v, WS]), String(v)).rejects.toThrow(/constraint failed|cannot store/);
      }

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await dump();
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
      expect(await dump()).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: one ADD COLUMN and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|CREATE)\b/i);
    expect([...sql.matchAll(/\bALTER TABLE workspace ADD COLUMN credit_line_off\b/g)]).toHaveLength(1);
    expect([...sql.matchAll(/\bALTER TABLE\b/g)]).toHaveLength(1);
    expect(sql).not.toMatch(/NOT NULL|DEFAULT|REFERENCES/);
  });
});
