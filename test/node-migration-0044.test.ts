// Migration 0044 (open sign-up, src/signup.ts) on a database that holds accounts at the version before
// it (Node only: the shared harness always applies every migration to an empty database). Two new
// tables and one column of workspace with no default but null: every existing row keeps everything,
// a workspace on its trial stands where it stood, the version before's statements still run, the
// tables hold their rules, and a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BILLING_COLUMNS_SQL, standingOf, type BillingRow } from "../src/billing-rules.ts";
import { NodeDb } from "../src/node/db.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { createWorkspace } from "../src/workspaces.ts";
import { BILLING } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0044_open_signup.sql";
const T0 = 1_800_000_000_000;

describe("migration 0044", () => {
  it("adds open sign-up's two tables and an empty trial end, changes no row, keeps every trial where it stood, holds its rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0044-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0043_hidden_pictures.sql");
      expect(files.slice(at)).toEqual(AFTER_0043);
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        // A site with billing, whose workspace is on its trial, at the version before.
        const deps: Deps = { db, drafts: new NodeFileStore(join(root, "drafts")), pub: new NodeFileStore(join(root, "public")), config: { publicImageBase: "", setupCode: null, billing: BILLING }, now: () => T0 };
        const { workspaceId } = await createWorkspace(deps, "Acme", "owner@example.com");
        // Two names that collide once hyphens are removed, written before the rule existed: the migration keeps both.
        await createWorkspace(deps, "Beta", "beta@example.com");
        await db.run("UPDATE user SET username = 'mara' WHERE email = 'owner@example.com'");
        await db.run("UPDATE user SET username = 'ma-ra' WHERE email = 'beta@example.com'");

        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const n of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name)) out[n] = await db.all(`SELECT * FROM "${n}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        for (const n of Object.keys(old)) {
          if (n === "workspace") continue;
          expect(after[n], n).toEqual(old[n]);
        }
        // The workspace rows gain the one column, null, and nothing else changes.
        expect(after.workspace).toEqual(old.workspace.map((row) => ({ ...(row as object), trial_ends_at: null })));
        expect(Object.keys(after).filter((n) => !(n in old)).sort()).toEqual(["signup_code", "trial_used"]);
        for (const n of ["signup_code", "trial_used"]) expect(after[n], n).toEqual([]);

        // The trial stands where it stood: 90 days from the workspace's creation.
        const row = await db.first<BillingRow>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?`, [workspaceId]);
        expect(standingOf(row!, T0)).toEqual({ kind: "trial", endsAt: T0 + 90 * 86_400_000 });

        // The version before's statements, which never name the new column, still run, and it reads null.
        await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES ('ws_" + "1".repeat(24) + "', 'Older', ?, 1)", [T0]);
        expect(await db.first("SELECT trial_ends_at FROM workspace WHERE id = ?", ["ws_" + "1".repeat(24)])).toEqual({ trial_ends_at: null });

        // The rules.
        await expect(db.run("INSERT INTO signup_code (hash, email, created_at, expires_at) VALUES (?, 'A@example.com', 1, 2)", ["a".repeat(64)])).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO signup_code (hash, email, created_at, expires_at) VALUES ('dpn_x', 'a@example.com', 1, 2)")).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO signup_code (hash, email, created_at, expires_at) VALUES (?, 'a@example.com', 2, 2)", ["a".repeat(64)])).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO trial_used (address_hash, trial_started_at, expires_at) VALUES ('owner@example.com', 1, 2)")).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO trial_used (address_hash, trial_started_at, expires_at) VALUES (?, 2, 2)", ["a".repeat(64)])).rejects.toThrow(/CHECK/);
        // The username guards leave rows that already collide as they are, and refuse a new collision.
        expect(await db.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'user_username_plain_%' ORDER BY name")).toEqual([{ name: "user_username_plain_insert" }, { name: "user_username_plain_update" }]);

        // A second application stops at its first statement.
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/already exists/);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
