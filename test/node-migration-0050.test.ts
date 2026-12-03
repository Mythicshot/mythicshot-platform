// Migration 0050 (the plan an admin gives for free, workspace.granted_plan, granted_until and
// granted_at, src/admin-edit.ts) on a database at the version before it, holding a workspace (Node
// only: the shared harness always applies every migration to an empty database). Three nullable
// columns of workspace: every row keeps what it had and reads null in them, the version before's
// statements still run, each column takes only what its rule says, and a second application stops
// at its first statement.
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

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0050_granted_plan.sql";

describe("migration 0050", () => {
  it("adds the granted plan's three columns, null on every row, changes no row, holds their rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0050-"));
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
        const old = await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
        expect(after).toEqual(old.map((r) => ({ ...r, granted_plan: null, granted_until: null, granted_at: null })));
        // The version before's statement, which never names the columns, still runs.
        await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Older', 1)", ["ws_" + "c".repeat(24)]);
        await db.run("UPDATE workspace SET granted_plan = 'personal', granted_until = 5, granted_at = 1 WHERE id = ?", [ws.workspaceId]);
        await db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = NULL WHERE id = ?", [ws.workspaceId]);
        for (const [column, value] of [["granted_plan", "teams"], ["granted_plan", "Essentials"], ["granted_until", 0], ["granted_at", -1]] as const) {
          await expect(db.run(`UPDATE workspace SET ${column} = ? WHERE id = ?`, [value, ws.workspaceId]), `${column} ${value}`).rejects.toThrow(/CHECK/);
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
