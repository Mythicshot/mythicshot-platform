// Migration 0051 on a database at the version before it, holding workspaces (Node only: the shared harness always
// applies every migration to an empty database; test/billing-plan-change.test.ts serves pages from a database before
// it on both targets). One nullable column of workspace, plan_change (src/plan-change.ts, Plan 14): every row keeps
// what it had and reads null in it, the version before's statements still run, the column takes only small valid
// JSON, and a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { createWorkspace } from "../src/workspaces.ts";
import { LAST_MIGRATION } from "./migration-names.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0051_plan_change.sql";

describe("migration 0051", () => {
  it("adds plan_change, null on every row, changes no row, holds its rule, and cannot run twice", async () => {
    expect(LAST_MIGRATION).toBe(NAME);
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0051-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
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
        const deps: Deps = { db, drafts: new NodeFileStore(join(root, "drafts")), pub: new NodeFileStore(join(root, "public")), config: { publicImageBase: "", setupCode: null }, now: () => 1_800_000_000_000 };
        const ws = await createWorkspace(deps, "Acme", "owner@example.com");
        await createWorkspace(deps, "Other", "other@example.com");
        await db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active', subscription_plan_personal = 1 WHERE id = ?", [ws.workspaceId]);
        const old = await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
        expect(await migrate(db, upTo)).toEqual([NAME]);
        expect(await db.all("SELECT * FROM workspace ORDER BY id")).toEqual(old.map((r) => ({ ...r, plan_change: null })));
        // The version before's statement, which never names the column, still runs.
        await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Older', 1)", ["ws_" + "c".repeat(24)]);
        await db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", ['{"v":1,"state":"previewed"}', ws.workspaceId]);
        await db.run("UPDATE workspace SET plan_change = NULL WHERE id = ?", [ws.workspaceId]);
        for (const value of ["not json", "{", "x".repeat(10), `{"a":"${"x".repeat(5000)}"}`]) {
          await expect(db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [value, ws.workspaceId]), value.slice(0, 20)).rejects.toThrow(/CHECK/);
        }
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/duplicate column/);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
