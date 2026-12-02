// Migration 0049 (the revision a chapter's upload made, chapter.uploaded_version, src/uploads.ts) on a
// database at the version before it, holding a tour with a chapter (Node only: the shared harness
// always applies every migration to an empty database). One nullable column of chapter: every row keeps
// what it had and reads null in it, the version before's statements still run, the column takes only a
// whole number from 1, and a second application stops at its first statement.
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
const NAME = "0049_chapter_uploaded_version.sql";

describe("migration 0049", () => {
  it("adds the chapter's uploaded revision, null on every row, changes no row, holds its rule, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0049-"));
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
        const tour = "tour_" + "a".repeat(24);
        await db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at, draft_version) VALUES (?, ?, 'T', 'abcdefghij', 'draft', 1, 1, 1)", [tour, ws.workspaceId]);
        await db.run("INSERT INTO chapter (id, tour_id, title, position) VALUES (?, ?, 'C', 0)", ["ch_" + "b".repeat(24), tour]);
        const old = await db.all<Record<string, unknown>>("SELECT * FROM chapter ORDER BY id");
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await db.all<Record<string, unknown>>("SELECT * FROM chapter ORDER BY id");
        expect(after).toEqual(old.map((r) => ({ ...r, uploaded_version: null })));
        // The version before's statement, which never names the column, still runs.
        await db.run("INSERT INTO chapter (id, tour_id, title, position) VALUES (?, ?, 'D', 1)", ["ch_" + "c".repeat(24), tour]);
        await db.run("UPDATE chapter SET uploaded_version = 2 WHERE id = ?", ["ch_" + "c".repeat(24)]);
        await expect(db.run("UPDATE chapter SET uploaded_version = 0 WHERE id = ?", ["ch_" + "c".repeat(24)])).rejects.toThrow(/CHECK/);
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
