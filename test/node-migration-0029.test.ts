// Migration 0029 (the holds of the audit trim) on a database that has every migration before it,
// with a workspace, an account and audit rows (Node only: the shared harness always applies every
// migration to an empty database). One new table: every row keeps what it had, the new rows take
// only their shape, a workspace with a hold can still be deleted (no reference holds it), and a
// second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0029_audit_hold.sql";
const WS = "ws_" + "a".repeat(24);
const USR = "usr_" + "b".repeat(24);

describe("migration 0029 on an install of the version before it", () => {
  it("adds the table of holds and changes no row", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(at).toBeGreaterThan(0);
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run("INSERT INTO workspace (id, name, created_at, storage_allowance_bytes) VALUES (?, 'Old', 1, 1000)", [WS]);
      await db.run("INSERT INTO user (id, workspace_id, email, created_at, status) VALUES (?, ?, 'a@example.com', 1, 'active')", [USR, WS]);
      await db.run("INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", [WS, USR]);
      await db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, 5, 'signin', ?, ?, NULL, NULL)", ["aud_" + "c".repeat(24), USR, WS]);
      const dump = async () => ({ workspace: await db.all("SELECT * FROM workspace"), user: await db.all("SELECT * FROM user"), audit: await db.all("SELECT * FROM audit") });
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      expect(await dump()).toEqual(old);
      expect(await db.all("SELECT * FROM audit_hold")).toEqual([]);

      // A held workspace is deleted as before; the hold stays, naming the id.
      await db.run("INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, 7)", [WS]);
      await db.run("DELETE FROM membership WHERE user_id = ?", [USR]);
      await db.run("DELETE FROM user WHERE id = ?", [USR]);
      await db.run("DELETE FROM workspace WHERE id = ?", [WS]);
      expect(await db.all("SELECT * FROM audit_hold")).toEqual([{ workspace_id: WS, held_since: 7 }]);

      for (const [sql, params] of [
        ["INSERT INTO audit_hold (workspace_id, held_since) VALUES ('ws_1', 3)", []],
        ["INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, 3)", ["ws_" + "A".repeat(24)]],
        ["INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, 3)", ["usr_" + "a".repeat(23)]],
        ["INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, 0)", ["ws_" + "d".repeat(24)]],
        ["INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, 'x')", ["ws_" + "d".repeat(24)]],
        ["INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, NULL)", ["ws_" + "d".repeat(24)]],
      ] as [string, string[]][]) {
        await expect(db.run(sql, params), sql).rejects.toThrow(/constraint failed|cannot store/);
      }
      await expect(db.run("INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, 9)", [WS])).rejects.toThrow(/UNIQUE constraint failed|PRIMARY KEY/);

      expect(await migrate(db, upTo)).toEqual([]);
      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/already exists/);
      expect(await db.all("SELECT * FROM audit_hold")).toEqual([{ workspace_id: WS, held_since: 7 }]);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: one CREATE TABLE and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|ALTER|INDEX)\b/i);
    expect([...sql.matchAll(/\bCREATE TABLE\b/g)]).toHaveLength(1);
    expect(sql).not.toMatch(/REFERENCES/);
  });
});
