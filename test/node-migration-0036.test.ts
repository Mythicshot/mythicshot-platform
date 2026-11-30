// Migration 0036 (the short lease on an upload address while its file is looked at,
// src/media-direct.ts) on a database at the migration before it that holds a workspace and an address row (Node only:
// the shared harness always applies every migration to an empty database). One column, added: every
// row keeps what it had, the statements of the version before still run beside it (they never name
// the column), the column takes only what its check allows, and a second application stops at its
// one statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import { partKey } from "../src/object-keys.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0036_direct_checking.sql";
const WS = "ws_" + "a".repeat(24);
const MED = "med_" + "d".repeat(24);
const CLAIM = "e".repeat(24);
const PUT = "put_" + "1".repeat(24);

describe("migration 0036 on an install at the migration before it", () => {
  it("adds the one column, changes no row, and lets the version before run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    // The one before is 0034 on this branch; whatever lands between them on main changes nothing here.
    expect(at).toBeGreaterThan(0);
    expect(files[at - 1] < NAME).toBe(true);
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run("INSERT INTO workspace (id, name, created_at, storage_allowance_bytes) VALUES (?, 'Old', 1, 1000)", [WS]);
      await db.run(
        "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'media', ?, 0, ?, ?, 1000, ?, 'image/png', 10, 200)",
        [PUT, WS, MED, CLAIM, partKey(MED, 0, CLAIM), "f".repeat(64)],
      );
      const old = await db.all<Record<string, unknown>>("SELECT * FROM direct_put");

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const after = await db.all<Record<string, unknown>>("SELECT * FROM direct_put");
      expect(after).toEqual(old.map((r) => ({ ...r, checking_until: null })));

      // The version before's statements, which never name the column, run on as they did.
      await db.run("UPDATE direct_put SET deleted_at = 30 WHERE id = ? AND workspace_id = ? AND landed_at IS NULL", [PUT, WS]);
      await db.run("UPDATE direct_put SET removed_at = 31 WHERE id = ? AND workspace_id = ?", [PUT, WS]);
      await db.run("DELETE FROM direct_put WHERE id = ? AND workspace_id = ?", [PUT, WS]);
      expect(await db.all("SELECT id FROM direct_put")).toEqual([]);

      // The column takes a time or nothing.
      await db.run(
        "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at, checking_until) VALUES (?, ?, 'media', ?, 0, ?, ?, 1000, ?, 'image/png', 10, 200, 300)",
        [PUT, WS, MED, CLAIM, partKey(MED, 0, CLAIM), "f".repeat(64)],
      );
      await expect(db.run("UPDATE direct_put SET checking_until = 0 WHERE id = ?", [PUT])).rejects.toThrow(/constraint failed/);
      await expect(db.run("UPDATE direct_put SET checking_until = 'soon' WHERE id = ?", [PUT])).rejects.toThrow(/constraint failed|cannot store/);

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await db.all("SELECT * FROM direct_put");
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
      expect(await db.all("SELECT * FROM direct_put")).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: one ALTER TABLE ... ADD COLUMN and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|TRIGGER|VIEW|CREATE)\b/i);
    expect([...sql.matchAll(/\bALTER TABLE direct_put ADD COLUMN\b/g)]).toHaveLength(1);
    expect([...sql.matchAll(/;/g)]).toHaveLength(1);
  });
});
