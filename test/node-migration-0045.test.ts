// Migration 0045 (what each subscriber pays, and the price a checkout was made for) on a database at
// the version before it, holding a live subscription and a pending checkout (Node only: the shared
// harness always applies every migration to an empty database). Nullable columns only: every row
// keeps what it had and reads null in them (a subscriber gets its price at its next read-back), the
// statements of the version before still run, the period takes only month or year and the amount
// no negative number, and a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0045_subscription_price.sql";
const WS = "ws_" + "a".repeat(24);
const CS = "cs_test_" + "c".repeat(20);
const NEW_WORKSPACE = ["subscription_price_id", "subscription_product_id", "subscription_amount", "subscription_currency", "subscription_interval", "subscription_price_checked_at"];
const NEW_CHECKOUT = ["price_id", "price_amount", "price_currency", "price_interval"];

describe("migration 0045", () => {
  it("adds the price columns, null on every row, changes no row, lets the version before run on, holds their rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      // The one before it, whatever lands between (0044 is another branch's).
      expect(at).toBeGreaterThan(0);
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        await db.run(
          "INSERT INTO workspace (id, name, created_at, billing_trial, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_period_end, subscription_plan) VALUES (?, 'Old', 1, 1, 'cus_OLD', 'sub_OLD', 'active', 5, 'yearly')",
          [WS],
        );
        await db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES (?, ?, ?, ?, ?)", [CS, WS, 2, 3, "yearly"]);
        const dump = async () => ({ workspace: await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id"), stripe_checkout: await db.all<Record<string, unknown>>("SELECT * FROM stripe_checkout") });
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        const without = (rows: Record<string, unknown>[], cols: string[]) =>
          rows.map((r) => {
            const rest = { ...r };
            for (const c of cols) {
              expect(rest[c], c).toBeNull();
              delete rest[c];
            }
            return rest;
          });
        expect(without(after.workspace, NEW_WORKSPACE)).toEqual(old.workspace);
        expect(without(after.stripe_checkout, NEW_CHECKOUT)).toEqual(old.stripe_checkout);
        // The version before's statements still run.
        await db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES (?, ?, ?, ?, ?)", ["cs_test_" + "e".repeat(20), WS, 4, 5, "monthly"]);
        await db.run("UPDATE workspace SET subscription_plan = 'monthly' WHERE id = ?", [WS]);
        // Their rules.
        await expect(db.run("UPDATE workspace SET subscription_interval = 'week' WHERE id = ?", [WS])).rejects.toThrow();
        await expect(db.run("UPDATE workspace SET subscription_amount = -1 WHERE id = ?", [WS])).rejects.toThrow();
        await expect(db.run("UPDATE stripe_checkout SET price_interval = 'day' WHERE id = ?", [CS])).rejects.toThrow();
        await db.run("UPDATE workspace SET subscription_amount = 7000, subscription_currency = 'usd', subscription_interval = 'year', subscription_price_id = 'price_X', subscription_product_id = 'prod_X' WHERE id = ?", [WS]);
        // A second application stops at its first statement.
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/duplicate column/);
        expect((await db.all<{ amount: number }>("SELECT subscription_amount AS amount FROM workspace WHERE id = ?", [WS]))[0].amount).toBe(7000);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
