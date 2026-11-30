// Migration 0034 (the record of handed-out upload addresses, src/direct-record.ts) on a database at
// 0033, which has a workspace with an account and an open upload (Node only: the shared harness
// always applies every migration to an empty database). One new table and its indexes: every row
// keeps what it had, the statements of the version before still run beside it, which is the roll
// back (it never names the table, and its workspace delete is not held by a row of it), each column
// takes only what its check allows, no two rows name one key, and a second application stops at its
// first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import { claimedStepKey, partKey } from "../src/object-keys.ts";
import { PART_BYTES } from "../src/limits.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0034_direct_put.sql";
const WS = "ws_" + "a".repeat(24);
const USR = "usr_" + "b".repeat(24);
const UP = "up_" + "c".repeat(24);
const MED = "med_" + "d".repeat(24);
const CLAIM = "e".repeat(24);
const SHA = "f".repeat(64);
const STEP_KEY = claimedStepKey(UP, 1, CLAIM, "png");

const INSERT = "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at, landed_at, landed_by, deleted_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
type Row = (string | number | null)[];
const good = (over: Partial<Record<number, string | number | null>> = {}): Row => {
  const row: Row = ["put_" + "1".repeat(24), WS, "upload", UP, 1, CLAIM, STEP_KEY, 1000, SHA, "image/png", 10, 200, null, null, null, null];
  for (const [i, v] of Object.entries(over)) row[Number(i)] = v ?? null;
  return row;
};

describe("migration 0034 on an install at 0033", () => {
  it("adds the table and its indexes, changes no row, and lets the version before run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0033_brand_stamp.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run("INSERT INTO workspace (id, name, created_at, storage_allowance_bytes) VALUES (?, 'Old', 1, 1000)", [WS]);
      await db.run("INSERT INTO user (id, workspace_id, email, created_at, status) VALUES (?, ?, 'a@example.com', 1, 'active')", [USR, WS]);
      await db.run("INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", [WS, USR]);
      await db.run("INSERT INTO upload (id, workspace_id, tour_id, manifest, created_at, reserved_bytes) VALUES (?, ?, NULL, '{}', 5, 700)", [UP, WS]);
      const tables = async () => (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name);
      const dump = async () => {
        const out: Record<string, unknown[]> = {};
        for (const t of await tables()) out[t] = await db.all(`SELECT * FROM "${t}" ORDER BY rowid`);
        return out;
      };
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const after = await dump();
      expect(after.direct_put).toEqual([]);
      delete after.direct_put;
      expect(after).toEqual(old);
      const indexes = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'direct_put' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name);
      expect(indexes).toEqual(["direct_put_expiry", "direct_put_key", "direct_put_live", "direct_put_owner", "direct_put_workspace_expiry"]);

      // A row of this version, then the version before goes on: its statements never name the
      // table, and its workspace delete is not held by the row (no reference).
      await db.run(INSERT, good());
      await db.run(INSERT, good({ 0: "put_" + "2".repeat(24), 2: "media", 3: MED, 4: 0, 6: partKey(MED, 0, CLAIM), 9: "video/mp4" }));
      await db.run("UPDATE upload SET closing_at = 9 WHERE id = ? AND workspace_id = ?", [UP, WS]);
      await db.batch([
        { sql: "DELETE FROM upload_step WHERE upload_id IN (SELECT id FROM upload WHERE id = ? AND workspace_id = ?)", params: [UP, WS] },
        { sql: "DELETE FROM upload WHERE id = ? AND workspace_id = ?", params: [UP, WS] },
        { sql: "DELETE FROM membership WHERE user_id = ? AND workspace_id = ?", params: [USR, WS] },
        { sql: "DELETE FROM user WHERE id = ?", params: [USR] },
        { sql: "DELETE FROM workspace WHERE id = ?", params: [WS] },
      ]);
      expect((await db.all("SELECT id FROM direct_put ORDER BY id")).length).toBe(2);
      await db.run("DELETE FROM direct_put");
      expect(await migrate(db, upTo)).toEqual([]);

      // Each column takes what its check allows and nothing else.
      const refused: [string, Row][] = [
        ["an id of another shape", good({ 0: "dp_1" })],
        ["a workspace id of another shape", good({ 1: "ws_1" })],
        ["another kind of owner", good({ 2: "tour" })],
        ["an item's id for an upload", good({ 3: MED })],
        ["an upload's id for an item", good({ 2: "media", 3: UP, 6: partKey(MED, 1, CLAIM) })],
        ["a number past 999", good({ 4: 1000 })],
        ["a claim of another shape", good({ 5: "E".repeat(24) })],
        ["an item's key for an upload", good({ 6: partKey(MED, 1, CLAIM) })],
        ["a key with a character no key has", good({ 6: STEP_KEY.toUpperCase() })],
        ["no bytes", good({ 7: 0 })],
        ["more bytes than a part", good({ 7: 2_000_001 })],
        ["a SHA-256 of another shape", good({ 8: "F".repeat(64) })],
        ["another content type", good({ 9: "text/html" })],
        ["an expiry before its making", good({ 11: 10 })],
        ["landed and claimed at once", good({ 12: 20, 13: "e".repeat(24), 14: 30 })],
        ["landed with no mark", good({ 12: 20 })],
        ["a mark with no landing", good({ 13: "e".repeat(24) })],
        ["a mark of another shape", good({ 12: 20, 13: "E".repeat(24) })],
        ["removed without a claim", good({ 15: 30 })],
        ["a text where a time goes", good({ 12: "soon", 13: "e".repeat(24) })],
      ];
      for (const [what, row] of refused) await expect(db.run(INSERT, row), what).rejects.toThrow(/constraint failed|cannot store/);
      await db.run(INSERT, good());
      await expect(db.run(INSERT, good({ 0: "put_" + "3".repeat(24), 14: 30, 15: 31 })), "the same key twice").rejects.toThrow(/UNIQUE constraint failed: direct_put.key/);
      // One row per owner and number neither landed nor removed: a second live one is refused, and
      // once the first is removed another may follow.
      const other = "a".repeat(23) + "b";
      const second = good({ 0: "put_" + "4".repeat(24), 5: other, 6: claimedStepKey(UP, 1, other, "png") });
      await expect(db.run(INSERT, second), "two live rows of one step").rejects.toThrow(/UNIQUE constraint failed/);
      await db.run("UPDATE direct_put SET deleted_at = 30, removed_at = 31 WHERE id = ?", ["put_" + "1".repeat(24)]);
      await db.run(INSERT, second);

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await db.all("SELECT * FROM direct_put");
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/already exists/);
      expect(await db.all("SELECT * FROM direct_put")).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: one CREATE TABLE, its indexes, and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|ALTER|TRIGGER|VIEW)\b/i);
    expect([...sql.matchAll(/\bCREATE TABLE\b/g)]).toHaveLength(1);
    expect([...sql.matchAll(/\bCREATE (?:UNIQUE )?INDEX\b/g)]).toHaveLength(5);
    expect(sql).not.toMatch(/REFERENCES/);
  });

  it("holds a row's bytes to PART_BYTES, the most one direct write may declare", async () => {
    const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
    const check = /bytes INTEGER NOT NULL CHECK \(bytes BETWEEN 1 AND ([0-9]+)\)/.exec(sql);
    expect(Number(check?.[1])).toBe(PART_BYTES);
  });
});
