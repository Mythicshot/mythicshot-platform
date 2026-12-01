// Migration 0046 (open sign-up's first landing, SIGNUP_NEXT_URL, src/signup.ts) on a database at the
// version before it, holding a session (Node only: the shared harness always applies every migration
// to an empty database). One nullable column of session: every row keeps what it had and reads null in
// it, the version before's statements still run, the column takes only 1 or null, and a second
// application stops at its first statement.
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
const NAME = "0046_first_landing.sql";

describe("migration 0046", () => {
  it("adds the session's first landing, null on every row, changes no row, holds its rule, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0046-"));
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
        await createWorkspace(deps, "Acme", "owner@example.com");
        const user = (await db.first<{ id: string }>("SELECT id FROM user"))!;
        await db.run("INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, 'Firefox', 1, 1, 2)", ["ses_" + "a".repeat(24), user.id, "b".repeat(64)]);
        const old = await db.all<Record<string, unknown>>("SELECT * FROM session ORDER BY id");
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await db.all<Record<string, unknown>>("SELECT * FROM session ORDER BY id");
        expect(after).toEqual(old.map((r) => ({ ...r, first_landing: null })));
        // The version before's statement, which never names the column, still runs.
        await db.run("INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, 'Firefox', 1, 1, 2)", ["ses_" + "c".repeat(24), user.id, "d".repeat(64)]);
        await db.run("UPDATE session SET first_landing = 1 WHERE id = ?", ["ses_" + "c".repeat(24)]);
        await expect(db.run("UPDATE session SET first_landing = 2 WHERE id = ?", ["ses_" + "c".repeat(24)])).rejects.toThrow(/CHECK/);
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
