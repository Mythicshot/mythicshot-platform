// Migration 0033 (the workspace's own stamp, src/workspace-brand.ts) on a database at 0032, which
// has the brand and a few workspaces (Node only: the shared harness always applies every
// migration to an empty database). Two nullable columns: every row keeps what it had and the new
// columns are null (no stamp, the bottom right corner), the statements of the version before still
// run beside it, which is the roll back (it never names the columns, so it ignores them, and a
// choice made before the roll back is still there going forward again), each column takes only
// what its check allows, and a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STAMP_COLUMNS } from "../src/brand-db.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0033_brand_stamp.sql";
const WS = "ws_" + "a".repeat(24);
const WS2 = "ws_" + "d".repeat(24);
const HASH = "0123456789abcdef".repeat(2);

describe("migration 0033 on an install at 0032", () => {
  it("adds the two columns, null on every row, changes no row, and lets the version before run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0032_brand.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run(
        "INSERT INTO workspace (id, name, created_at, billing_trial, brand_logo_key, brand_logo_type, brand_logo_bytes, brand_logo_width, brand_logo_height, brand_logo_hash, brand_link) VALUES (?, 'Old', 1, 0, ?, 'png', 1234, 300, 60, ?, 'https://www.example.com/')",
        [WS, `brand/${WS}/${HASH}.png`, HASH],
      );
      await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Plain', 2)", [WS2]);
      const dump = () => db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const without = (row: Record<string, unknown>) => {
        const rest = { ...row };
        for (const c of STAMP_COLUMNS) {
          expect(rest[c], c).toBeNull();
          delete rest[c];
        }
        return rest;
      };
      expect((await dump()).map(without)).toEqual(old);

      // A workspace sets its stamp (this build's statement), then the site goes back: the version
      // before never names the columns, so its statements still run and change nothing of them.
      await db.run("UPDATE workspace SET brand_stamp = ?, brand_stamp_corner = ? WHERE id = ?", [1, "tl", WS]);
      await db.run("UPDATE workspace SET brand_logo_key = NULL, brand_logo_type = NULL, brand_logo_bytes = NULL, brand_logo_width = NULL, brand_logo_height = NULL, brand_logo_hash = NULL WHERE id = ? AND brand_logo_key = ?", [WS, `brand/${WS}/${HASH}.png`]);
      await db.run("UPDATE workspace SET brand_link = ?, brand_color_mode = ?, brand_color = ? WHERE id = ?", [null, "own", null, WS2]);
      expect(await migrate(db, upTo)).toEqual([]);
      // The logo's removal left the choice stored; nothing else names it.
      const rows = await db.all<Record<string, unknown>>(`SELECT id, ${STAMP_COLUMNS.join(", ")} FROM workspace ORDER BY id`);
      expect(rows.map((r) => [r.id, ...STAMP_COLUMNS.map((c) => r[c])])).toEqual([
        [WS, 1, "tl"],
        [WS2, null, null],
      ]);

      // Each column takes what its check allows and nothing else; the bottom right corner is null alone.
      for (const [column, value] of [["brand_stamp", 0], ["brand_stamp", 2], ["brand_stamp", "yes"], ["brand_stamp_corner", "br"], ["brand_stamp_corner", "TL"], ["brand_stamp_corner", ""]] as [string, string | number][]) {
        await expect(db.run(`UPDATE workspace SET ${column} = ? WHERE id = ?`, [value, WS2]), `${column} ${String(value)}`).rejects.toThrow(/constraint failed|cannot store/);
      }
      for (const corner of ["tl", "tr", "bl", null]) await db.run("UPDATE workspace SET brand_stamp_corner = ? WHERE id = ?", [corner, WS2]);

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await dump();
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
      expect(await dump()).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: two ADD COLUMNs, nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|TRIGGER|VIEW|CREATE)\b/i);
    for (const c of STAMP_COLUMNS) expect([...sql.matchAll(new RegExp(`\\bALTER TABLE workspace ADD COLUMN ${c}\\b`, "g"))], c).toHaveLength(1);
    expect([...sql.matchAll(/\bALTER TABLE\b/g)]).toHaveLength(STAMP_COLUMNS.length);
    expect(sql).not.toMatch(/NOT NULL|DEFAULT|REFERENCES/);
  });
});
