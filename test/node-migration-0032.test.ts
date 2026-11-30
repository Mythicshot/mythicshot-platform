// Migration 0032 (the workspace's brand on its shared pages, src/workspace-brand.ts) on a database
// at 0.1.87, which has 0031 and a few workspaces (Node only: the shared harness always applies
// every migration to an empty database). Nine nullable columns and one unique index: every row
// keeps what it had and the new columns are null (no brand), the statements of 0.1.87 still run
// beside it, which is the roll back to 0.1.87 (it never names the columns, so it ignores them,
// and a brand set before the roll back is still there going forward again), each column takes
// only what its check allows, two workspaces cannot share a logo's name, and a second
// application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BRAND_COLUMNS } from "../src/brand-db.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0032_brand.sql";
const WS = "ws_" + "a".repeat(24);
const WS2 = "ws_" + "d".repeat(24);
const WS3 = "ws_" + "e".repeat(24);
const HASH = "0123456789abcdef".repeat(2);
const BRAND = [`brand/${WS3}/${HASH}.png`, "png", 1234, 300, 60, HASH, "https://www.example.com/", "one", "#0f766e"];
const SET_BRAND = `UPDATE workspace SET ${BRAND_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`;

describe("migration 0032 on an install of 0.1.87", () => {
  it("adds the nine columns and the index, null on every row, changes no row, and lets 0.1.87 run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0031_credit_line.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run(
        "INSERT INTO workspace (id, name, created_at, billing_trial, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_period_end, subscription_plan, credit_line_off) VALUES (?, 'Old', 1, 1, 'cus_OLD', 'sub_OLD', 'active', 5, 'yearly', 1)",
        [WS],
      );
      await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, 'Trial', 1, 1)", [WS2]);
      // 0.1.87's own statement for a workspace of a site without billing.
      await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, ?, ?)", [WS3, "Exempt", 2]);
      const dump = () => db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      // Every old column of every row as it was; the new ones null: no brand.
      const without = (row: Record<string, unknown>) => {
        const rest = { ...row };
        for (const c of BRAND_COLUMNS) {
          expect(rest[c], c).toBeNull();
          delete rest[c];
        }
        return rest;
      };
      expect((await dump()).map(without)).toEqual(old);
      const index = await db.all<{ name: string; unique: number }>("SELECT name, \"unique\" FROM pragma_index_list('workspace') WHERE name = 'workspace_brand_logo_hash'");
      expect(index).toEqual([{ name: "workspace_brand_logo_hash", unique: 1 }]);

      // A workspace sets its brand (this build's statement), then the site goes back to 0.1.87,
      // whose statements never name the columns: they still run, and change nothing of them.
      await db.run(SET_BRAND, [...BRAND, WS3]);
      await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, ?, ?, 1)", ["ws_" + "f".repeat(24), "Made by 0.1.87", 3]);
      await db.run("UPDATE workspace SET credit_line_off = ? WHERE id = ? AND credit_line_off IS NOT ?", [null, WS, null]);
      await db.run("UPDATE workspace SET name = ? WHERE id = ?", ["Renamed", WS3]);
      // Forward again: nothing more to apply, and the brand is as it was left.
      expect(await migrate(db, upTo)).toEqual([]);
      const rows = await db.all<Record<string, unknown>>(`SELECT id, ${BRAND_COLUMNS.join(", ")} FROM workspace ORDER BY id`);
      expect(rows.map((r) => [r.id, ...BRAND_COLUMNS.map((c) => r[c])])).toEqual([
        [WS, ...BRAND_COLUMNS.map(() => null)],
        [WS2, ...BRAND_COLUMNS.map(() => null)],
        [WS3, ...BRAND],
        ["ws_" + "f".repeat(24), ...BRAND_COLUMNS.map(() => null)],
      ]);

      // Each column takes what its check allows and nothing else.
      const refused: [string, unknown][] = [
        ["brand_logo_key", "u/x/logo.png"],
        ["brand_logo_key", "brand/A/B.png"],
        ["brand_logo_type", "gif"],
        ["brand_logo_type", "PNG"],
        ["brand_logo_bytes", 0],
        ["brand_logo_bytes", 200_001],
        ["brand_logo_width", 0],
        ["brand_logo_width", 2049],
        ["brand_logo_height", 1025],
        ["brand_logo_hash", HASH.toUpperCase()],
        ["brand_logo_hash", HASH.slice(1)],
        ["brand_logo_hash", HASH.slice(1) + "g"],
        ["brand_link", "http://www.example.com/"],
        ["brand_link", "https://"],
        ["brand_link", "https://" + "a".repeat(1995)],
        ["brand_color_mode", "none"],
        ["brand_color", "#0F766E"],
        ["brand_color", "0f766e"],
        ["brand_color", "#0f766"],
      ];
      for (const [column, value] of refused) {
        await expect(db.run(`UPDATE workspace SET ${column} = ? WHERE id = ?`, [value as string | number, WS]), `${column} ${String(value)}`).rejects.toThrow(/constraint failed|cannot store/);
      }
      for (const [column, value] of [["brand_logo_width", 2048], ["brand_logo_height", 1024], ["brand_logo_bytes", 200_000], ["brand_color_mode", "own"], ["brand_link", "https://a.example/" + "x".repeat(1982)]] as [string, string | number][]) {
        await db.run(`UPDATE workspace SET ${column} = ? WHERE id = ?`, [value, WS]);
        await db.run(`UPDATE workspace SET ${column} = NULL WHERE id = ?`, [WS]);
      }
      // Two workspaces never share a logo's name; many have none.
      await expect(db.run("UPDATE workspace SET brand_logo_hash = ? WHERE id = ?", [HASH, WS])).rejects.toThrow(/UNIQUE constraint failed/);

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await dump();
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
      expect(await dump()).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: nine ADD COLUMNs and one CREATE UNIQUE INDEX, nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|TRIGGER|VIEW)\b/i);
    for (const c of BRAND_COLUMNS) expect([...sql.matchAll(new RegExp(`\\bALTER TABLE workspace ADD COLUMN ${c}\\b`, "g"))], c).toHaveLength(1);
    expect([...sql.matchAll(/\bALTER TABLE\b/g)]).toHaveLength(BRAND_COLUMNS.length);
    expect([...sql.matchAll(/\bCREATE\b/g)]).toHaveLength(1);
    expect(sql).toContain("CREATE UNIQUE INDEX workspace_brand_logo_hash ON workspace (brand_logo_hash);");
    expect(sql).not.toMatch(/NOT NULL|DEFAULT|REFERENCES/);
  });
});
