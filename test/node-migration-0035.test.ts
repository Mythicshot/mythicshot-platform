// Migration 0035 (the shape of the workspace's own stamp, src/workspace-brand.ts) on a database at
// 0034, which has the brand, the own stamp and a few workspaces (Node only: the shared harness
// always applies every migration to an empty database). One column with a default: every row
// keeps what it had and reads 'pill', the statements of the version before still run beside it,
// which is the roll back (it never names the column, so it ignores it, and a shape chosen before
// the roll back is still there going forward again), the column takes only what its check allows,
// and a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SHAPE_COLUMNS } from "../src/brand-db.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0035_stamp_shape.sql";
const WS = "ws_" + "a".repeat(24);
const WS2 = "ws_" + "d".repeat(24);
const HASH = "0123456789abcdef".repeat(2);

describe("migration 0035 on an install at 0034", () => {
  it("adds the one column, 'pill' on every row, changes nothing else, and lets the version before run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0034_direct_put.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run(
        "INSERT INTO workspace (id, name, created_at, billing_trial, brand_logo_key, brand_logo_type, brand_logo_bytes, brand_logo_width, brand_logo_height, brand_logo_hash, brand_link, brand_stamp, brand_stamp_corner) VALUES (?, 'Old', 1, 0, ?, 'png', 1234, 300, 60, ?, 'https://www.example.com/', 1, 'tl')",
        [WS, `brand/${WS}/${HASH}.png`, HASH],
      );
      await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Plain', 2)", [WS2]);
      const dump = () => db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const without = (row: Record<string, unknown>) => {
        const rest = { ...row };
        for (const c of SHAPE_COLUMNS) {
          expect(rest[c], c).toBe("pill");
          delete rest[c];
        }
        return rest;
      };
      expect((await dump()).map(without)).toEqual(old);

      // A workspace sets its shape (this build's statement), then the site goes back: the version
      // before never names the column, so its statements still run and change nothing of it.
      await db.run("UPDATE workspace SET brand_stamp = ?, brand_stamp_corner = ?, brand_stamp_shape = ? WHERE id = ?", [1, "tl", "rectangle", WS]);
      await db.run("UPDATE workspace SET brand_stamp = ?, brand_stamp_corner = ? WHERE id = ?", [null, "bl", WS]);
      await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'New', 3)", ["ws_" + "e".repeat(24)]);
      expect(await migrate(db, upTo)).toEqual([]);
      const rows = await db.all<Record<string, unknown>>("SELECT id, brand_stamp, brand_stamp_corner, brand_stamp_shape FROM workspace ORDER BY id");
      expect(rows.map((r) => [r.id, r.brand_stamp, r.brand_stamp_corner, r.brand_stamp_shape])).toEqual([
        [WS, null, "bl", "rectangle"],
        [WS2, null, null, "pill"],
        ["ws_" + "e".repeat(24), null, null, "pill"],
      ]);

      // The column takes the two shapes and nothing else, null included.
      for (const value of [null, "", "Pill", "RECTANGLE", "round", "rect", 1]) {
        await expect(db.run("UPDATE workspace SET brand_stamp_shape = ? WHERE id = ?", [value, WS2]), String(value)).rejects.toThrow(/constraint failed|cannot store/);
      }
      for (const shape of ["rectangle", "pill"]) await db.run("UPDATE workspace SET brand_stamp_shape = ? WHERE id = ?", [shape, WS2]);

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await dump();
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
      expect(await dump()).toEqual(settled);
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is plain and additive: one ADD COLUMN with its check and default, nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|TRIGGER|VIEW|CREATE)\b/i);
    expect(SHAPE_COLUMNS).toEqual(["brand_stamp_shape"]);
    expect(sql.trim()).toBe("ALTER TABLE workspace ADD COLUMN brand_stamp_shape TEXT NOT NULL DEFAULT 'pill' CHECK (brand_stamp_shape IN ('pill', 'rectangle'));");
    expect(sql).not.toMatch(/REFERENCES/);
  });
});
